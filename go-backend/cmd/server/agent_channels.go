package main

// agent_channels.go — 运维 Agent 的执行通道接线。
//
// 背景：agent.Deps 里定义了 AgentExec / SSHExec / PlatformCall /
// KuboardList 四个执行通道，但主程序从未注入它们——大模型调用这些
// 工具时只能拿到「通道未启用」，于是 AI 运维助手只会查数据、不会做事。
//
// 本文件按 Node 版 llm-agent.js 的语义接线：
//   - ssh_exec        在 SSH 主机上执行命令（sshHub.Exec）
//   - agent_exec     在 Agent 节点上执行命令（agentHub.Dispatch）
//   - call_api       进程内调用平台 API（走真实路由，权限/审计原样生效）
//   - platform_api_catalog / run_inspection / check_monitor / create_backup
//
// 安全边界与 Node 版一致：危险命令黑名单拦截；call_api 拦截越界路径
// （非 /api、LLM 递归、登录会话等）；写操作写审计。

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"time"

	"github.com/guanxing/ops/internal/agentws"
	"github.com/guanxing/ops/internal/store"
)

// platformRouter 是 call_api 用的平台路由（main 里赋值）。
var platformRouter *httpapiRouter

// sessionCookie 取出请求的会话 Cookie（call_api 复用同一登录身份）。
func sessionCookie(c *ctxT) string {
	if c == nil || c.Request == nil {
		return ""
	}
	return c.Request.Header.Get("Cookie")
}

// platformCall 进程内调用平台 API：伪造 req/res 走一遍真实路由，
// 权限校验、参数校验、审计、K8S 确认机制全部原样生效。
// 身份取自发起对话的登录会话，不提升权限。
func platformCall(method, path string, body map[string]any, cookie string) (int, any) {
	if !strings.HasPrefix(path, "/api/") {
		return 400, map[string]any{"error": "只允许调用 /api/ 开头的接口"}
	}
	// 拦截越界路径：登录会话、LLM 递归、Agent 自身入口
	for _, blocked := range []string{
		"/api/login", "/api/logout", "/api/session",
		"/api/llm/chat", "/api/llm/agent", "/api/llm/agent/stream",
		"/api/llm/providers", "/api/llm/skills",
	} {
		if strings.HasPrefix(path, blocked) {
			return 403, map[string]any{"error": "不允许通过 Agent 调用该接口：" + blocked}
		}
	}
	if platformRouter == nil {
		return 500, map[string]any{"error": "平台路由未就绪"}
	}

	var reader *bytes.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		reader = bytes.NewReader(b)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(strings.ToUpper(method), path, reader)
	req.Header.Set("Content-Type", "application/json")
	if cookie != "" {
		req.Header.Set("Cookie", cookie)
	}
	req.RemoteAddr = "127.0.0.1:0"

	rec := httptest.NewRecorder()
	platformRouter.ServeHTTP(rec, req)

	status := rec.Code
	var out any
	raw := rec.Body.Bytes()
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &out); err != nil {
			// 非 JSON（如 CSV 导出）保留文本
			out = map[string]any{"text": string(raw)}
		}
	}
	return status, out
}

// agentChannels 组装四个执行通道的实现。
func agentChannels(cookie string) (execFn func(agentID, command string) (int, map[string]any),
	sshFn func(serverID, command string) (int, map[string]any),
	callFn func(method, path string, body map[string]any) (int, any),
	kuboardFn func(agentID string) (int, map[string]any)) {

	// 在 Agent 节点执行命令
	execFn = func(agentID, command string) (int, map[string]any) {
		agentID = strings.TrimSpace(agentID)
		if agentID == "" {
			return 400, map[string]any{"error": "缺少 agent_id"}
		}
		// 校验节点存在且在线
		found := false
		for _, a := range readAgentStoreAgents() {
			if fmt.Sprint(a["agentId"]) == agentID {
				found = true
				break
			}
		}
		if !found {
			return 404, map[string]any{"error": "未找到 Agent 节点：" + agentID}
		}
		if !agentOnline(agentID) {
			return 409, map[string]any{"error": "Agent 节点 " + agentID + " 当前不在线，无法执行命令"}
		}
		res, err := agentHub.Dispatch(agentID, "exec", map[string]any{"command": command}, 60*time.Second)
		if err != nil {
			recordAgentAudit("Agent 执行命令", agentID, command, false)
			return 502, map[string]any{"error": err.Error()}
		}
		recordAgentAudit("Agent 执行命令", agentID, command, false)
		return 200, map[string]any{"agent": agentID, "command": command, "result": res}
	}

	// 在 SSH 主机执行命令
	sshFn = func(serverID, command string) (int, map[string]any) {
		serverID = strings.TrimSpace(serverID)
		if serverID == "" {
			return 400, map[string]any{"error": "缺少 server"}
		}
		// 支持按 id / 名称 / IP 定位主机
		d.Lock()
		var target store.Row
		for _, s := range d.Servers {
			if fmt.Sprint(s["id"]) == serverID ||
				fmt.Sprint(s["name"]) == serverID ||
				fmt.Sprint(s["ip"]) == serverID {
				target = s
				break
			}
		}
		d.Unlock()
		if target == nil {
			return 404, map[string]any{"error": "未找到服务器：" + serverID}
		}
		res, err := sshHub.Exec(fmt.Sprint(target["id"]), command, 45*time.Second)
		if err != nil {
			recordAgentAudit("Agent SSH 执行命令", fmt.Sprint(target["name"]), command, true)
			return 502, map[string]any{"error": err.Error()}
		}
		recordAgentAudit("Agent SSH 执行命令", fmt.Sprint(target["name"]), command, false)
		return 200, map[string]any{
			"server": fmt.Sprint(target["name"]), "command": command,
			"code": res.Code, "stdout": res.Stdout, "stderr": res.Stderr,
		}
	}

	// 进程内调用平台 API
	callFn = func(method, path string, body map[string]any) (int, any) {
		status, out := platformCall(method, path, body, cookie)
		recordAgentAudit("Agent 调用平台接口", method+" "+path, "", status >= 400)
		return status, out
	}

	// 列出 Agent 节点上的 kuboard 资源
	kuboardFn = func(agentID string) (int, map[string]any) {
		agentID = strings.TrimSpace(agentID)
		if agentID == "" {
			return 400, map[string]any{"error": "缺少 agent_id"}
		}
		if !agentOnline(agentID) {
			return 409, map[string]any{"error": "Agent 节点 " + agentID + " 当前不在线"}
		}
		res, err := agentHub.Dispatch(agentID, "kuboard-list", map[string]any{}, 60*time.Second)
		if err != nil {
			return 502, map[string]any{"error": err.Error()}
		}
		return 200, map[string]any{"agent": agentID, "result": res}
	}
	return
}

// agentOnline 判断某个 Agent 节点当前是否在线（以 WebSocket hub 的连接为准）。
func agentOnline(agentID string) bool {
	for _, a := range agentHub.List() {
		if a.AgentID == agentID {
			return true
		}
	}
	return false
}

// readAgentStoreAgents 读取已登记的 Agent 节点（不含在线状态）。
func readAgentStoreAgents() []map[string]any {
	agents, _ := readAgentStore()
	return agents
}

// ensure agentws 与 agent 包在编译期被引用（保持与基线一致的依赖面）。
var _ = agentws.TaskActions
var _ = http.StatusOK
