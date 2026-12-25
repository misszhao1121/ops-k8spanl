package agent

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/guanxing/ops/internal/llm"
	"github.com/guanxing/ops/internal/skills"
)

// stubLLM 搭建一个可编排的假大模型：按脚本依次返回响应。
type stubLLM struct {
	mu        sync.Mutex
	responses []string
	calls     int
	lastBody  map[string]any
}

func (s *stubLLM) handler(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	idx := s.calls
	s.calls++
	s.mu.Unlock()
	body := map[string]any{}
	_ = json.NewDecoder(r.Body).Decode(&body)
	s.mu.Lock()
	s.lastBody = body
	s.mu.Unlock()

	resp := "{}"
	if idx < len(s.responses) {
		resp = s.responses[idx]
	} else if len(s.responses) > 0 {
		resp = s.responses[len(s.responses)-1]
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write([]byte(resp))
}

func newRunner(t *testing.T, stub *stubLLM, deps Deps) (*Runner, func()) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(stub.handler))
	c := llm.New("")
	p := llm.Provider{Kind: "openai", BaseURL: srv.URL, Model: "m", Name: "stub", Temperature: 0.7, TimeoutSec: 10}
	return &Runner{Client: c, Provider: p, Deps: deps}, srv.Close
}

func toolCall(id, name string, args map[string]any) string {
	b, _ := json.Marshal(args)
	return `{"choices":[{"message":{"content":"","tool_calls":[{"id":"` + id + `","type":"function","function":{"name":"` + name + `","arguments":` + string(b) + `}}]},"finish_reason":"tool_calls"}]}`
}
func TestToolsDefinitions(t *testing.T) {
	tools := Tools()
	if len(tools) < 15 {
		t.Fatalf("工具数应 ≥15，实际 %d", len(tools))
	}
	names := map[string]bool{}
	for _, tl := range tools {
		names[tl.Function.Name] = true
		if tl.Function.Description == "" || tl.Function.Parameters == nil {
			t.Errorf("工具 %s 定义不完整", tl.Function.Name)
		}
	}
	for _, want := range []string{
		"list_servers", "get_server", "list_alerts", "acknowledge_alert", "resolve_alert",
		"run_inspection", "list_monitors", "check_monitor", "create_backup",
		"agent_exec", "ssh_exec", "agent_kuboard_list", "call_api",
		"platform_api_catalog", "search_skills", "save_skill", "update_skill",
	} {
		if !names[want] {
			t.Errorf("缺少工具 %s", want)
		}
	}
}

func TestBlockedCommands(t *testing.T) {
	for _, c := range []string{"rm -rf /", "sudo shutdown now", "dd if=/dev/zero of=/dev/sda", "mkfs.ext4 /dev/sda"} {
		if !IsBlocked(c) {
			t.Errorf("应拦截危险命令: %q", c)
		}
	}
	for _, c := range []string{"df -h", "systemctl status nginx", "ls -la /var/log"} {
		if IsBlocked(c) {
			t.Errorf("不应拦截正常命令: %q", c)
		}
	}
}

func TestRunPlainAnswer(t *testing.T) {
	stub := &stubLLM{responses: []string{`{"choices":[{"message":{"content":"平台正常"},"finish_reason":"stop"}]}`}}
	r, closeFn := newRunner(t, stub, Deps{})
	defer closeFn()

	res, err := r.Run("平台怎么样", nil)
	if err != nil {
		t.Fatalf("执行失败: %v", err)
	}
	if res.Answer != "平台正常" {
		t.Errorf("回答 = %q", res.Answer)
	}
	if len(res.Steps) != 0 {
		t.Errorf("无工具调用时 steps 应为空，实际 %d", len(res.Steps))
	}
	if res.FinishReason != "stop" {
		t.Errorf("finish_reason = %q", res.FinishReason)
	}
}

func TestRunToolCallLoop(t *testing.T) {
	stub := &stubLLM{responses: []string{
		toolCall("tc1", "list_servers", map[string]any{"status": "offline"}),
		`{"choices":[{"message":{"content":"离线主机是 db-01"},"finish_reason":"stop"}]}`,
	}}
	deps := Deps{Servers: []map[string]any{
		{"id": "s1", "name": "web-01", "ip": "10.0.0.1", "status": "online", "lastSeen": "2026-12-15T10:00:00.000Z"},
		{"id": "s2", "name": "db-01", "ip": "10.0.0.2", "status": "offline", "lastSeen": "2020-01-01T00:00:00.000Z"},
	}}
	r, closeFn := newRunner(t, stub, deps)
	defer closeFn()

	var events []Event
	res, err := r.Run("哪台主机离线", func(e Event) { events = append(events, e) })
	if err != nil {
		t.Fatalf("执行失败: %v", err)
	}
	if len(res.Steps) != 1 {
		t.Fatalf("步骤数 = %d", len(res.Steps))
	}
	if res.Steps[0].Tool != "list_servers" {
		t.Errorf("步骤工具 = %q", res.Steps[0].Tool)
	}
	if !strings.Contains(res.Answer, "db-01") {
		t.Errorf("回答 = %q", res.Answer)
	}
	// 事件：start → step → finish
	if len(events) < 3 {
		t.Fatalf("事件数 = %d", len(events))
	}
	if events[0].Type != "start" {
		t.Errorf("首个事件 = %q", events[0].Type)
	}
	foundStep := false
	for _, e := range events {
		if e.Type == "step" {
			foundStep = true
		}
	}
	if !foundStep {
		t.Error("应发出 step 事件")
	}
	if events[len(events)-1].Type != "finish" {
		t.Errorf("末个事件 = %q", events[len(events)-1].Type)
	}
}

func TestRunSkillInjectionAndCount(t *testing.T) {
	stub := &stubLLM{responses: []string{`{"choices":[{"message":{"content":"done"},"finish_reason":"stop"}]}`}}
	used := []string{}
	deps := Deps{
		SearchSkills: func(q string, limit int) []skills.Match {
			return []skills.Match{{Skill: skills.Skill{ID: "sk1", Name: "磁盘排查", Keywords: []string{"磁盘"}, UseCount: 0, SuccessCount: 0, Enabled: true}, Score: 2}}
		},
		MarkSkillUsed: func(id string, success bool) map[string]any {
			used = append(used, id)
			return map[string]any{"id": id, "name": "磁盘排查", "use_count": 1, "success_count": 1}
		},
	}
	r, closeFn := newRunner(t, stub, deps)
	defer closeFn()

	res, err := r.Run("帮我清理磁盘空间", nil)
	if err != nil {
		t.Fatalf("执行失败: %v", err)
	}
	if len(used) != 1 || used[0] != "sk1" {
		t.Errorf("技能使用统计 = %v", used)
	}
	if len(res.Skills) != 1 {
		t.Errorf("返回技能统计 = %d", len(res.Skills))
	}
	// system prompt 应含技能段
	sys := stub.lastBody["messages"].([]any)[0].(map[string]any)["content"].(string)
	if !strings.Contains(sys, "历史沉淀的运维技能") {
		t.Error("system prompt 应含技能段")
	}
	if !strings.Contains(sys, "磁盘排查") {
		t.Error("system prompt 应含命中技能名")
	}
}

func TestRunDangerousCommandRejected(t *testing.T) {
	stub := &stubLLM{responses: []string{
		toolCall("tc1", "agent_exec", map[string]any{"agent_id": "a1", "command": "rm -rf /"}),
		`{"choices":[{"message":{"content":"危险命令已被拒绝"},"finish_reason":"stop"}]}`,
	}}
	audits := []string{}
	deps := Deps{
		AgentExec: func(agentID, cmd string) (int, map[string]any) {
			t.Error("危险命令不应被执行")
			return 200, map[string]any{}
		},
		Audit: func(action, target, result, message string) {
			audits = append(audits, action+":"+result)
		},
	}
	r, closeFn := newRunner(t, stub, deps)
	defer closeFn()

	res, err := r.Run("清空磁盘", nil)
	if err != nil {
		t.Fatalf("执行失败: %v", err)
	}
	if res.Steps[0].Error == "" {
		t.Error("危险命令步骤应带错误")
	}
	if !strings.Contains(res.Steps[0].Error, "安全策略拒绝") {
		t.Errorf("错误信息 = %q", res.Steps[0].Error)
	}
	if len(audits) != 1 || audits[0] != "llm-agent-exec:failed" {
		t.Errorf("审计 = %v", audits)
	}
}

func TestRunCallApiBlockedPaths(t *testing.T) {
	stub := &stubLLM{responses: []string{
		toolCall("tc1", "call_api", map[string]any{"method": "POST", "path": "/api/login"}),
		`{"choices":[{"message":{"content":"已拒绝"},"finish_reason":"stop"}]}`,
	}}
	called := 0
	deps := Deps{PlatformCall: func(method, path string, body map[string]any) (int, any) {
		called++
		return 200, map[string]any{}
	}}
	r, closeFn := newRunner(t, stub, deps)
	defer closeFn()

	res, err := r.Run("x", nil)
	if err != nil {
		t.Fatalf("执行失败: %v", err)
	}
	if called != 0 {
		t.Error("越界路径不应真正调用平台")
	}
	if res.Steps[0].Error == "" {
		t.Error("应带错误信息")
	}
}

func TestRunLLMErrorFallback(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(503)
		_, _ = w.Write([]byte(`{"error":"unavailable"}`))
	}))
	defer srv.Close()
	c := llm.New("")
	r := &Runner{
		Client:   c,
		Provider: llm.Provider{Kind: "openai", BaseURL: srv.URL, Model: "m", Name: "stub", TimeoutSec: 5},
		Deps:     Deps{},
	}
	res, err := r.Run("随便问", nil)
	if err != nil {
		t.Fatalf("执行失败: %v", err)
	}
	if res.FinishReason != "error" {
		t.Errorf("finish_reason = %q", res.FinishReason)
	}
	if !strings.Contains(res.Answer, "失败") {
		t.Errorf("回答应说明失败: %q", res.Answer)
	}
}

func TestCatalogMatches(t *testing.T) {
	if len(APICatalog) < 40 {
		t.Errorf("API 目录条目偏少: %d", len(APICatalog))
	}
	for _, e := range APICatalog {
		if !strings.HasPrefix(e.Path, "/api/") {
			t.Errorf("目录路径必须以 /api/ 开头: %q", e.Path)
		}
		if e.Method == "" || e.Desc == "" {
			t.Errorf("目录条目缺字段: %+v", e)
		}
	}
	mods := CatalogModules()
	if len(mods) < 10 {
		t.Errorf("模块数偏少: %v", mods)
	}
	k8s := CatalogByModule("k8s")
	if len(k8s) == 0 {
		t.Error("k8s 模块应有条目")
	}
	for _, e := range k8s {
		if e.Module != "k8s" {
			t.Errorf("过滤结果含其他模块: %+v", e)
		}
	}
}
