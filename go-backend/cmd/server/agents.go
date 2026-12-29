package main

import (
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/guanxing/ops/internal/agent"
	"github.com/guanxing/ops/internal/agentws"
)

var agentHub *agentws.Hub

// initAgentHub 初始化 Agent WebSocket Hub。
func initAgentHub(dataDir string) {
	agentHub = agentws.NewHub(cfg.AgentToken, dataDir, func(typ string, args ...any) {
		logPlatform(typ, fmt.Sprint(args...))
	})
}

// agentStoreFile 是已接入 Agent 的持久化文件。
func agentStoreFile() string { return filepath.Join(cfg.DataDir, "agents.json") }

// registerAgentRoutes 注册 Agent 节点管理路由。
func registerAgentRoutes(r *httpapiRouter) {
	r.Perm(permClusterRead).GET("/api/agents", func(c *ctxT) (any, error) {
		agents, pending := readAgentStore()
		online := map[string]bool{}
		for _, a := range agentHub.List() {
			online[a.AgentID] = true
		}
		out := []map[string]any{}
		for _, a := range agents {
			m := map[string]any{}
			for k, v := range a {
				m[k] = v
			}
			m["online"] = online[fmt.Sprint(a["agentId"])]
			out = append(out, m)
		}
		pendingOut := []map[string]any{}
		for _, p := range pending {
			m := map[string]any{}
			for k, v := range p {
				m[k] = v
			}
			pendingOut = append(pendingOut, m)
		}
		stats := map[string]any{
			"online": len(online), "total": len(out),
			"pending": len(pendingOut), "runningTasks": agentHub.Stats()["runningTasks"],
		}
		return map[string]any{
			"agents": out, "pending": pendingOut,
			"stats":           stats,
			"tokenConfigured": agentHub.TokenConfigured(),
			"actions":         agentActions(),
		}, nil
	})

	r.Perm(permClusterRead).GET("/api/agents/pending", func(c *ctxT) (any, error) {
		_, pending := readAgentStore()
		out := []map[string]any{}
		for _, p := range pending {
			m := map[string]any{}
			for k, v := range p {
				m[k] = v
			}
			out = append(out, m)
		}
		return map[string]any{"pending": out}, nil
	})

	r.Perm(permServersWrite).POST("/api/agents/accept", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		agentID := trim(body["agentId"], 64)
		if agentID == "" {
			return nil, badRequest("缺少 agentId")
		}
		agents, pending := readAgentStore()
		var found map[string]any
		for _, p := range pending {
			if fmt.Sprint(p["agentId"]) == agentID {
				found = p
				break
			}
		}
		if found == nil {
			return nil, notFound("未找到待接入的 Agent")
		}
		// 从待确认列表移除
		newPending := []map[string]any{}
		for _, p := range pending {
			if fmt.Sprint(p["agentId"]) != agentID {
				newPending = append(newPending, p)
			}
		}
		pending = newPending
		// 加入已接入列表
		exists := false
		for _, a := range agents {
			if fmt.Sprint(a["agentId"]) == agentID {
				exists = true
				break
			}
		}
		if !exists {
			found["acceptedAt"] = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
			agents = append(agents, found)
		}
		writeAgentStore(agents, pending)
		logPlatform("agent", "接入 Agent "+agentID)
		return map[string]any{"ok": true, "agent": found}, nil
	})

	r.Perm(permServersWrite).DELETE("/api/agents", func(c *ctxT) (any, error) {
		agentID := trim(c.Request.URL.Query().Get("agentId"), 64)
		if agentID == "" {
			return nil, badRequest("缺少 agentId")
		}
		agents, pending := readAgentStore()
		out := []map[string]any{}
		removed := false
		for _, a := range agents {
			if fmt.Sprint(a["agentId"]) == agentID {
				removed = true
				continue
			}
			out = append(out, a)
		}
		agents = out
		writeAgentStore(agents, pending)
		// 同步移除对应服务器
		d.Lock()
		servers := d.Servers[:0]
		for _, s := range d.Servers {
			if fmt.Sprint(s["agentId"]) == agentID {
				continue
			}
			servers = append(servers, s)
		}
		d.Servers = servers
		d.Unlock()
		d.Persist()
		logPlatform("agent", "移除 Agent "+agentID)
		return map[string]any{"ok": true, "removed": removed}, nil
	})

	r.Perm(permServersWrite).POST("/api/agents/task", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		agentID := trim(body["agentId"], 64)
		if agentID == "" {
			return nil, badRequest("缺少 agentId")
		}
		action := trim(body["action"], 40)
		if _, ok := agentws.TaskActions[action]; !ok {
			return nil, badRequest("不支持的任务类型")
		}
		payload, _ := body["payload"].(map[string]any)
		if payload == nil {
			payload = map[string]any{}
		}
		if action == "exec" {
			cmd := trim(payload["command"], 2000)
			if cmd == "" {
				return nil, badRequest("请填写要执行的命令")
			}
			if cmdBlocked(cmd) {
				return nil, httpapiErr(403, "该命令被安全策略拒绝")
			}
		}
		timeout := 120 * time.Second
		if v, ok := body["timeoutMs"].(float64); ok && v > 0 {
			timeout = time.Duration(v) * time.Millisecond
		}
		res, err := agentHub.Dispatch(agentID, action, payload, timeout)
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		return map[string]any{"ok": true, "result": res}, nil
	})
}

// readAgentStore 读取已接入与待确认的 Agent 列表。
func readAgentStore() ([]map[string]any, []map[string]any) {
	raw, err := os.ReadFile(agentStoreFile())
	if err != nil {
		return []map[string]any{}, []map[string]any{}
	}
	var doc struct {
		Agents  []map[string]any `json:"agents"`
		Pending []map[string]any `json:"pending"`
	}
	if err := jsonUnmarshal(raw, &doc); err != nil {
		return []map[string]any{}, []map[string]any{}
	}
	if doc.Agents == nil {
		doc.Agents = []map[string]any{}
	}
	if doc.Pending == nil {
		doc.Pending = []map[string]any{}
	}
	return doc.Agents, doc.Pending
}

// writeAgentStore 写回 Agent 列表。
func writeAgentStore(agents, pending []map[string]any) {
	b, err := marshalIndent(map[string]any{"agents": agents, "pending": pending})
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(agentStoreFile()), 0o755)
	_ = os.WriteFile(agentStoreFile(), b, 0o600)
}

// cmdBlocked 判断命令是否命中危险黑名单。
func cmdBlocked(cmd string) bool {
	return agent.IsBlocked(cmd)
}

// agentActions 返回 Agent 支持的任务动作（与 Node 版 actions 一致）。
func agentActions() map[string]string {
	return map[string]string{
		"exec":           "执行命令",
		"kuboard-list":   "列出 kuboard 资源",
		"kuboard-get":    "读取 kuboard 资源详情",
		"kuboard-apply":  "创建/更新 kuboard 资源",
		"kuboard-delete": "删除 kuboard 资源",
		"kuboard-logs":   "读取 kuboard 资源日志",
		"system-info":    "采集系统信息",
	}
}
