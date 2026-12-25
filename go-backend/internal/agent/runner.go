package agent

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/guanxing/ops/internal/llm"
	"github.com/guanxing/ops/internal/skills"
)

// Deps 是 Agent 依赖的回调集合（由主程序注入）。
type Deps struct {
	// Data 提供平台数据快照（只读）。
	Servers  []map[string]any
	Alerts   []map[string]any
	Monitors []map[string]any

	// RunInspection 触发巡检，返回风险清单。
	RunInspection func() []map[string]any
	// CheckMonitor 对监控立即拨测。
	CheckMonitor func(m map[string]any) map[string]any
	// CreateBackup 创建备份快照。
	CreateBackup func(name string) map[string]any
	// PlatformCall 进程内调用平台 API。
	PlatformCall func(method, path string, body map[string]any) (int, any)
	// AgentExec 在 Agent 节点执行命令。
	AgentExec func(agentID, command string) (int, map[string]any)
	// SSHExec 在 SSH 主机执行命令。
	SSHExec func(serverID, command string) (int, map[string]any)
	// KuboardList 列出 Agent 节点上的 kuboard 资源。
	KuboardList func(agentID string) (int, map[string]any)
	// SearchSkills 检索技能。
	SearchSkills func(query string, limit int) []skills.Match
	// SaveSkill 保存技能。
	SaveSkill func(name, description string, keywords []string, steps []skills.Step) (map[string]any, error)
	// UpdateSkill 更新技能。
	UpdateSkill func(id string, patch map[string]any) (map[string]any, error)
	// MarkSkillUsed 记录技能使用与成功率。
	MarkSkillUsed func(id string, success bool) map[string]any
	// Audit 写审计记录。
	Audit func(action, target, result, message string)
	// Log 写平台日志。
	Log func(format string, args ...any)
}

// Runner 执行 Agent 任务。
type Runner struct {
	Client   *llm.Client
	Provider llm.Provider
	Deps     Deps
	// History 是历史对话（最近 N 轮），在 system 之后、当前问题之前注入，
	// 让模型能理解「它」「刚才」等指代。由主程序从请求体解析。
	History []llm.Message
	// executed 记录已执行的工具调用（供 save_skill 自动提取步骤）。
	executed []Step
	// cache 缓存同轮内重复的工具调用结果。
	cache map[string]cacheEntry
}

// cacheEntry 是一次工具调用的缓存结果。
type cacheEntry struct {
	value any
	err   error
}

// argsKey 由参数生成稳定的缓存键。
func argsKey(args map[string]any) string {
	if len(args) == 0 {
		return ""
	}
	keys := make([]string, 0, len(args))
	for k := range args {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, k+"="+fmt.Sprint(args[k]))
	}
	return strings.Join(parts, "&")
}

// Run 执行一次 Agent 任务。
//
// onEvent 非空时逐步推送事件（start / skills / step / finish），用于 SSE 实时展示。
func (r *Runner) Run(question string, onEvent func(Event)) (*Result, error) {
	startedAt := time.Now()
	steps := []Step{}
	r.cache = map[string]cacheEntry{}
	emit := func(e Event) {
		if onEvent != nil {
			onEvent(e)
		}
	}
	emit(Event{Type: "start", Answer: question})

	// ---- 技能检索：命中则注入提示 ----
	var matches []skills.Match
	if r.Deps.SearchSkills != nil {
		matches = r.Deps.SearchSkills(question, 3)
	}
	if len(matches) > 0 {
		list := []map[string]any{}
		for _, m := range matches {
			list = append(list, map[string]any{
				"id": m.Skill.ID, "name": m.Skill.Name,
				"score": round2(m.Score), "use_count": m.Skill.UseCount,
				"success_count": m.Skill.SuccessCount,
			})
		}
		emit(Event{Type: "skills", Skills: list})
	}

	// ---- 构造消息 ----
	online := 0
	for _, s := range r.Deps.Servers {
		if serverOnline(s) {
			online++
		}
	}
	openAlerts := 0
	for _, a := range r.Deps.Alerts {
		if fmt.Sprint(a["status"]) == "open" {
			openAlerts++
		}
	}
	system := SystemPrompt(len(r.Deps.Servers), online, len(r.Deps.Servers)-online,
		openAlerts, len(r.Deps.Monitors), 0, 0)
	if len(matches) > 0 {
		system += skills.RenderHints(matches)
	}

	messages := []llm.Message{
		{Role: "system", Content: system},
	}
	// 历史对话插入到 system 之后、当前问题之前（仅 user/assistant，不含工具消息）
	for _, h := range r.History {
		if (h.Role == "user" || h.Role == "assistant") && strings.TrimSpace(h.Content) != "" {
			messages = append(messages, llm.Message{Role: h.Role, Content: h.Content})
		}
	}
	messages = append(messages, llm.Message{Role: "user", Content: question})

	answer := ""
	finishReason := "stop"
	lastErr := ""

	// ---- 工具调用循环 ----
	for round := 1; round <= MaxRounds; round++ {
		if time.Since(startedAt) > Deadline {
			finishReason = "timeout"
			break
		}
		extra := map[string]any{"tools": Tools(), "tool_choice": "auto"}
		res, err := r.Client.Chat(r.Provider, messages, extra, "")
		if err != nil {
			// 部分网关不支持 tools：去掉 tools 重试一次
			if isToolUnsupported(err) {
				res, err = r.Client.Chat(r.Provider, stripToolMessages(messages), nil, "")
			}
			if err != nil {
				lastErr = err.Error()
				finishReason = "error"
				break
			}
		}

		if len(res.ToolCalls) > 0 {
			messages = append(messages, llm.Message{
				Role: "assistant", Content: res.Content, ToolCalls: res.ToolCalls,
			})
			for _, tc := range res.ToolCalls {
				args := map[string]any{}
				if tc.Function.Arguments != "" {
					_ = json.Unmarshal([]byte(tc.Function.Arguments), &args)
				}
				// 同轮内相同工具+参数的重复调用直接复用结果，避免模型反复拉同一份数据
				cacheKey := tc.Function.Name + "|" + argsKey(args)
				cached, hasCache := r.cache[cacheKey]
				t0 := time.Now()
				var out any
				var toolErr error
				if hasCache {
					out = cached.value
					toolErr = cached.err
				} else {
					out, toolErr = r.execTool(tc.Function.Name, args, &steps)
					r.cache[cacheKey] = cacheEntry{value: out, err: toolErr}
				}
				ms := time.Since(t0).Milliseconds()
				step := Step{Tool: tc.Function.Name, Args: args, MS: ms}
				if toolErr != nil {
					step.Error = toolErr.Error()
				} else {
					// 结果统一存为 JSON 字符串，避免 map 被序列化成 "[object Map]"
					step.Result = toJSONText(out)
				}
				steps = append(steps, step)
				r.executed = append(r.executed, step)
				emit(Event{Type: "step", Step: &step})

				// 审计：命令执行与写接口
				if tc.Function.Name == "agent_exec" || tc.Function.Name == "ssh_exec" {
					target := argStr(args, "agent_id")
					if tc.Function.Name == "ssh_exec" {
						target = argStr(args, "server")
					}
					auditRes := "success"
					if toolErr != nil {
						auditRes = "failed"
					}
					if r.Deps.Audit != nil {
						r.Deps.Audit("llm-agent-exec", target, auditRes, truncate(args["command"], 200))
					}
				}
				if tc.Function.Name == "call_api" && strings.ToUpper(argStr(args, "method")) != "GET" {
					auditRes := "success"
					if toolErr != nil {
						auditRes = "failed"
					}
					if r.Deps.Audit != nil {
						r.Deps.Audit("llm-agent-api", truncate(args["path"], 200), auditRes,
							fmt.Sprintf("%s %v", strings.ToUpper(argStr(args, "method")), truncate(args["path"], 120)))
					}
				}

				// 工具结果回传
				var content string
				if toolErr != nil {
					content = fmt.Sprintf(`{"error":%q}`, toolErr.Error())
				} else {
					content = truncate(out, 2000)
				}
				messages = append(messages, llm.Message{
					Role: "tool", ToolCallID: tc.ID, Content: content,
				})
			}
			continue
		}

		answer = res.Content
		if res.FinishReason != "" {
			finishReason = res.FinishReason
		}
		break
	}

	// ---- 空回答兜底 ----
	if strings.TrimSpace(answer) == "" {
		switch finishReason {
		case "timeout":
			answer = "Agent 执行超时（超过 300 秒），已收集到的操作记录见上方步骤。"
		case "error":
			answer = fmt.Sprintf("Agent 调用大模型失败：%s。已执行的工具操作记录见上方步骤。", lastErr)
		default:
			answer = "Agent 未能给出总结，请查看上方已执行的操作步骤。"
		}
	}

	// ---- 技能统计 ----
	usage := []SkillUsage{}
	if len(matches) > 0 && r.Deps.MarkSkillUsed != nil {
		success := finishReason != "error"
		for _, m := range matches {
			if rec := r.Deps.MarkSkillUsed(m.Skill.ID, success); rec != nil {
				usage = append(usage, SkillUsage{
					ID: fmt.Sprint(rec["id"]), Name: fmt.Sprint(rec["name"]),
					UseCount: intOf(rec["use_count"]), SuccessCount: intOf(rec["success_count"]),
				})
			}
		}
		if r.Deps.Log != nil {
			r.Deps.Log("复用技能 %d 个", len(matches))
		}
	}

	emit(Event{Type: "finish", Answer: answer, Reason: finishReason, Error: lastErr})

	return &Result{
		Answer: answer, Steps: steps, Provider: r.Provider.Name,
		FinishReason: finishReason, Error: lastErr, Skills: usage,
	}, nil
}

// execTool 执行单个工具。
func (r *Runner) execTool(name string, args map[string]any, steps *[]Step) (any, error) {
	switch name {
	case "list_servers":
		filter := strings.TrimSpace(argStr(args, "status"))
		if filter == "<nil>" {
			filter = ""
		}
		out := []map[string]any{}
		for _, s := range r.Deps.Servers {
			st := serverOnline(s)
			statusText := "offline"
			if st {
				statusText = "online"
			}
			if filter != "" && filter != "all" && statusText != filter {
				continue
			}
			out = append(out, map[string]any{
				"id": s["id"], "name": s["name"], "ip": s["ip"], "group": s["group"],
				"os": s["os"], "status": statusText, "cpu": s["cpu"], "memory": s["memory"],
				"disk": s["disk"], "agentId": s["agentId"],
			})
		}
		return out, nil

	case "get_server":
		key := argStr(args, "name")
		for _, s := range r.Deps.Servers {
			if fmt.Sprint(s["name"]) == key || fmt.Sprint(s["ip"]) == key || fmt.Sprint(s["id"]) == key {
				return s, nil
			}
		}
		return nil, fmt.Errorf("未找到服务器：%s", key)

	case "list_alerts":
		filter := argStr(args, "status")
		if filter == "" {
			filter = "open"
		}
		out := []map[string]any{}
		for _, a := range r.Deps.Alerts {
			if filter == "all" || fmt.Sprint(a["status"]) == filter {
				out = append(out, map[string]any{
					"id": a["id"], "title": a["title"], "message": a["message"],
					"level": a["level"], "status": a["status"], "source": a["source"], "createdAt": a["createdAt"],
				})
			}
		}
		return out, nil

	case "acknowledge_alert", "resolve_alert":
		act := "acknowledged"
		if name == "resolve_alert" {
			act = "resolved"
		}
		for _, a := range r.Deps.Alerts {
			idMatch := a["id"] != nil && fmt.Sprint(a["id"]) == argStr(args, "alert_id")
			titleMatch := args["title"] != nil && strings.Contains(fmt.Sprint(a["title"]), argStr(args, "title"))
			if idMatch || titleMatch {
				a["status"] = act
				a["updatedAt"] = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
				if act == "resolved" {
					a["resolvedAt"] = a["updatedAt"]
				}
				return map[string]any{"id": a["id"], "title": a["title"], "status": act}, nil
			}
		}
		return nil, fmt.Errorf("未找到该告警，请先调用 list_alerts 确认")

	case "run_inspection":
		if r.Deps.RunInspection == nil {
			return nil, fmt.Errorf("巡检功能未启用")
		}
		return r.Deps.RunInspection(), nil

	case "list_monitors":
		out := []map[string]any{}
		for _, m := range r.Deps.Monitors {
			out = append(out, map[string]any{
				"id": m["id"], "name": m["name"], "url": m["url"], "status": m["status"],
				"enabled": m["enabled"], "latency": m["latency"], "lastChecked": m["lastChecked"], "message": m["message"],
			})
		}
		return out, nil

	case "check_monitor":
		if r.Deps.CheckMonitor == nil {
			return nil, fmt.Errorf("拨测功能未启用")
		}
		key := argStr(args, "name")
		for _, m := range r.Deps.Monitors {
			if fmt.Sprint(m["name"]) == key || fmt.Sprint(m["url"]) == key || fmt.Sprint(m["id"]) == key {
				return r.Deps.CheckMonitor(m), nil
			}
		}
		return nil, fmt.Errorf("未找到该监控：%s", key)

	case "create_backup":
		if r.Deps.CreateBackup == nil {
			return nil, fmt.Errorf("备份功能未启用")
		}
		return r.Deps.CreateBackup(argStr(args, "name")), nil

	case "agent_exec":
		cmd := strings.TrimSpace(argStr(args, "command"))
		if cmd == "" || cmd == "<nil>" {
			return nil, fmt.Errorf("命令不能为空")
		}
		if IsBlocked(cmd) {
			return nil, fmt.Errorf("该命令被安全策略拒绝（危险命令，不允许通过 Agent 执行）")
		}
		if r.Deps.AgentExec == nil {
			return nil, fmt.Errorf("Agent 执行通道未启用")
		}
		code, data := r.Deps.AgentExec(argStr(args, "agent_id"), cmd)
		if code >= 400 {
			return nil, fmt.Errorf("命令执行失败：%v", data["error"])
		}
		return data, nil

	case "ssh_exec":
		cmd := strings.TrimSpace(argStr(args, "command"))
		if cmd == "" || cmd == "<nil>" {
			return nil, fmt.Errorf("命令不能为空")
		}
		if IsBlocked(cmd) {
			return nil, fmt.Errorf("该命令被安全策略拒绝（危险命令，不允许通过 SSH 执行）")
		}
		if r.Deps.SSHExec == nil {
			return nil, fmt.Errorf("SSH 执行通道未启用")
		}
		code, data := r.Deps.SSHExec(argStr(args, "server"), cmd)
		if code >= 400 {
			return nil, fmt.Errorf("SSH 执行失败：%v", data["error"])
		}
		return data, nil

	case "agent_kuboard_list":
		if r.Deps.KuboardList == nil {
			return nil, fmt.Errorf("kuboard 通道未启用")
		}
		code, data := r.Deps.KuboardList(argStr(args, "agent_id"))
		if code >= 400 {
			return nil, fmt.Errorf("kuboard 资源列表获取失败：%v", data["error"])
		}
		return data, nil

	case "platform_api_catalog":
		module := strings.ToLower(argStr(args, "module"))
		list := CatalogByModule(module)
		return map[string]any{
			"total": len(list), "modules": CatalogModules(), "apis": list,
		}, nil

	case "call_api":
		if r.Deps.PlatformCall == nil {
			return nil, fmt.Errorf("平台 API 调用通道未启用")
		}
		method := strings.ToUpper(argStr(args, "method"))
		if method == "" || method == "<NIL>" {
			method = "GET"
		}
		path := argStr(args, "path")
		if !strings.HasPrefix(path, "/api/") || strings.HasPrefix(path, "/api/llm/") {
			return nil, fmt.Errorf("路径必须以 /api/ 开头，且不能调用 /api/llm/*（防止递归）")
		}
		if strings.ContainsAny(path, "\r\n") {
			return nil, fmt.Errorf("路径包含非法字符")
		}
		if matchRegex(path, `^/api/(login|logout|session|agent/report)`) {
			return nil, fmt.Errorf("该路径不允许通过 Agent 调用")
		}
		var body map[string]any
		if b, ok := args["body"].(map[string]any); ok {
			body = b
		}
		code, data := r.Deps.PlatformCall(method, path, body)
		if code >= 400 {
			msg := ""
			if m, ok := data.(map[string]any); ok {
				if e, ok := m["error"].(string); ok {
					msg = e
				} else {
					msg = truncate(m, 300)
				}
			} else {
				msg = truncate(data, 300)
			}
			return nil, fmt.Errorf("HTTP %d：%s", code, msg)
		}
		// summary_fields：只保留指定顶层字段
		if sf, ok := args["summary_fields"].([]any); ok && len(sf) > 0 {
			if m, ok := data.(map[string]any); ok {
				picked := map[string]any{}
				for _, f := range sf {
					k := fmt.Sprint(f)
					if v, ok := m[k]; ok {
						picked[k] = v
					}
				}
				return picked, nil
			}
		}
		return data, nil

	case "search_skills":
		if r.Deps.SearchSkills == nil {
			return nil, fmt.Errorf("技能库未启用")
		}
		limit := intOf(args["limit"])
		if limit <= 0 {
			limit = 3
		}
		matches := r.Deps.SearchSkills(argStr(args, "query"), limit)
		list := []map[string]any{}
		for _, m := range matches {
			list = append(list, map[string]any{
				"id": m.Skill.ID, "name": m.Skill.Name, "description": m.Skill.Description,
				"keywords": m.Skill.Keywords, "steps": m.Skill.Steps,
				"score": round2(m.Score), "use_count": m.Skill.UseCount, "success_count": m.Skill.SuccessCount,
			})
		}
		return map[string]any{"count": len(list), "skills": list}, nil

	case "save_skill":
		if r.Deps.SaveSkill == nil {
			return nil, fmt.Errorf("技能库未启用")
		}
		name := strings.TrimSpace(argStr(args, "name"))
		if name == "" || name == "<nil>" {
			return nil, fmt.Errorf("技能名称不能为空")
		}
		var steps []skills.Step
		if raw, ok := args["steps"].([]any); ok && len(raw) > 0 {
			for _, item := range raw {
				m, ok := item.(map[string]any)
				if !ok {
					continue
				}
				st := skills.Step{Tool: fmt.Sprint(m["tool"]), Args: map[string]any{}}
				if a, ok := m["args"].(map[string]any); ok {
					st.Args = a
				}
				steps = append(steps, st)
			}
		}
		if len(steps) == 0 {
			// 省略 steps 时自动取本次执行轨迹
			steps = skills.ExtractSteps(executedAsAny(r.executed))
		}
		if len(steps) == 0 {
			return nil, fmt.Errorf("没有可保存的步骤（本次任务没有成功的工具调用）")
		}
		var keywords []string
		if raw, ok := args["keywords"].([]any); ok {
			for _, k := range raw {
				keywords = append(keywords, fmt.Sprint(k))
			}
		}
		desc := strings.TrimSpace(argStr(args, "description"))
		if desc == "<nil>" {
			desc = ""
		}
		rec, err := r.Deps.SaveSkill(name, desc, keywords, steps)
		if err != nil {
			return nil, fmt.Errorf("保存技能失败：%v", err)
		}
		return rec, nil

	case "update_skill":
		if r.Deps.UpdateSkill == nil {
			return nil, fmt.Errorf("技能库未启用")
		}
		id := argStr(args, "id")
		patch := map[string]any{}
		for _, k := range []string{"name", "description", "enabled"} {
			if v, ok := args[k]; ok {
				patch[k] = v
			}
		}
		if raw, ok := args["keywords"].([]any); ok {
			patch["keywords"] = raw
		}
		if raw, ok := args["steps"].([]any); ok {
			patch["steps"] = raw
		}
		rec, err := r.Deps.UpdateSkill(id, patch)
		if err != nil {
			return nil, fmt.Errorf("更新技能失败：%v", err)
		}
		return rec, nil
	}
	return nil, fmt.Errorf("未知工具：%s", name)
}

// serverOnline 判断主机在线状态（与 Node 版一致：心跳超时即离线）。
func serverOnline(s map[string]any) bool {
	if fmt.Sprint(s["status"]) == "offline" {
		return false
	}
	if ls, ok := s["lastSeen"].(string); ok && ls != "" {
		t, err := time.Parse(time.RFC3339, ls)
		if err == nil && time.Since(t) > 180*time.Second {
			return false
		}
	}
	return true
}

// isToolUnsupported 判断错误是否为「不支持 tools / function calling」。
func isToolUnsupported(err error) bool {
	m := err.Error()
	return matchRegex(m, `(?i)tools|tool_calls|function|invalid_request`)
}

// stripToolMessages 去掉带 tool_calls 的消息（回退到纯对话）。
func stripToolMessages(msgs []llm.Message) []llm.Message {
	out := make([]llm.Message, 0, len(msgs))
	for _, m := range msgs {
		if len(m.ToolCalls) > 0 {
			continue
		}
		if m.Role == "tool" {
			continue
		}
		out = append(out, m)
	}
	return out
}

// argStr 读取字符串参数，缺失时返回空串（避免 fmt.Sprint(nil) 得到 "<nil>"）。
func argStr(args map[string]any, key string) string {
	v, ok := args[key]
	if !ok || v == nil {
		return ""
	}
	s := strings.TrimSpace(fmt.Sprint(v))
	if s == "<nil>" {
		return ""
	}
	return s
}

// toJSONText 把工具结果转成 JSON 文本（失败时退回字符串形式）。
func toJSONText(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	b, err := json.Marshal(v)
	if err != nil {
		return fmt.Sprint(v)
	}
	return string(b)
}

func stepsPtr(s []skills.Step) *[]skills.Step { return &s }

// executedAsAny 把执行轨迹转成通用 map 列表（供 ExtractSteps 使用）。
func executedAsAny(steps []Step) []any {
	out := []any{}
	for _, st := range steps {
		m := map[string]any{"tool": st.Tool, "args": st.Args}
		if st.Error != "" {
			m["error"] = st.Error
		}
		out = append(out, m)
	}
	return out
}

func toAnySlice(s *[]skills.Step) []any {
	out := []any{}
	for _, st := range *s {
		out = append(out, map[string]any{"tool": st.Tool, "args": st.Args})
	}
	return out
}

func intOf(v any) int {
	switch t := v.(type) {
	case int:
		return t
	case int64:
		return int(t)
	case float64:
		return int(t)
	case string:
		var n int
		fmt.Sscanf(t, "%d", &n)
		return n
	default:
		return 0
	}
}

func round2(f float64) float64 {
	return float64(int(f*100+0.5)) / 100
}
