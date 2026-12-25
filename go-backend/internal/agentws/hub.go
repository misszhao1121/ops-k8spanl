// Package agentws 实现 Agent WebSocket 通道（服务端侧）。
//
// 协议与 Node 版 agent-ws.js 完全一致：
//   - 连接路径 /api/agent/ws?token=<AGENT_TOKEN>&agentId=<id>
//   - 子协议 gx-agent.v1（纯 JSON 文本帧）
//   - 帧类型：hello / heartbeat / task-result（上行），welcome / ping（下行）
package agentws

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// TaskActions 是 Agent 支持的任务类型。
var TaskActions = map[string]string{
	"exec":           "执行命令",
	"kuboard-list":   "列出 kuboard 资源",
	"kuboard-get":    "读取 kuboard 资源详情",
	"kuboard-apply":  "创建/更新 kuboard 资源",
	"kuboard-delete": "删除 kuboard 资源",
	"kuboard-logs":   "读取 kuboard 资源日志",
	"system-info":    "采集系统信息",
}

// Conn 是一条 Agent 连接。
type Conn struct {
	AgentID     string
	Conn        *websocket.Conn
	ConnectedAt time.Time
	LastSeen    time.Time
	Meta        map[string]any
}

// TaskResult 是 Agent 执行任务的结果。
type TaskResult struct {
	OK       bool   `json:"ok"`
	Stdout   string `json:"stdout"`
	Stderr   string `json:"stderr"`
	ExitCode *int   `json:"exitCode"`
	Data     any    `json:"data"`
}

// Hub 管理 Agent 连接与任务分发。
type Hub struct {
	mu       sync.RWMutex
	conns    map[string]*Conn
	tasks    map[string]chan TaskResult
	token    string
	dataDir  string
	logf     func(string, ...any)
	upgrader websocket.Upgrader
}

// NewHub 创建 Hub。
func NewHub(token, dataDir string, logf func(string, ...any)) *Hub {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	return &Hub{
		conns:   map[string]*Conn{},
		tasks:   map[string]chan TaskResult{},
		token:   token,
		dataDir: dataDir,
		logf:    logf,
		upgrader: websocket.Upgrader{
			Subprotocols: []string{"gx-agent.v1"},
			CheckOrigin:  func(r *http.Request) bool { return true },
		},
	}
}

// TokenConfigured 判断是否配置了 Agent Token。
func (h *Hub) TokenConfigured() bool { return h.token != "" }

// TokenOK 校验 Agent Token（常量时间比较）。
func (h *Hub) TokenOK(token string) bool {
	if h.token == "" || token == "" || len(token) != len(h.token) {
		return false
	}
	var diff byte
	for i := 0; i < len(token); i++ {
		diff |= token[i] ^ h.token[i]
	}
	return diff == 0
}

// HandleUpgrade 处理 Agent 的 WebSocket 升级。
// 返回 true 表示已处理（无论成功与否）。
func (h *Hub) HandleUpgrade(w http.ResponseWriter, req *http.Request) bool {
	u := req.URL
	if u.Path != "/api/agent/ws" {
		return false
	}
	token := u.Query().Get("token")
	agentID := strings.TrimSpace(u.Query().Get("agentId"))
	if !h.TokenConfigured() {
		http.Error(w, "Agent Token not configured", http.StatusServiceUnavailable)
		return true
	}
	if !h.TokenOK(token) {
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return true
	}
	if agentID == "" || !validAgentID(agentID) {
		http.Error(w, "Bad agentId", http.StatusBadRequest)
		return true
	}
	conn, err := h.upgrader.Upgrade(w, req, nil)
	if err != nil {
		return true
	}
	h.register(agentID, conn)
	h.safeSendByID(agentID, map[string]any{
		"type": "welcome", "agentId": agentID, "heartbeatInterval": 30000,
	})

	go func() {
		defer func() {
			h.unregister(agentID)
			_ = conn.Close()
		}()
		for {
			msgType, payload, err := conn.ReadMessage()
			if err != nil {
				return
			}
			if msgType != websocket.TextMessage && msgType != websocket.BinaryMessage {
				continue
			}
			h.handleMessage(agentID, string(payload))
		}
	}()

	// 定期 ping，及时发现半开连接
	go func() {
		t := time.NewTicker(30 * time.Second)
		defer t.Stop()
		for range t.C {
			h.mu.RLock()
			c, ok := h.conns[agentID]
			h.mu.RUnlock()
			if !ok {
				return
			}
			h.safeSend(c, map[string]any{"type": "ping", "at": time.Now().UnixMilli()})
		}
	}()
	return true
}

func validAgentID(s string) bool {
	if len(s) == 0 || len(s) > 64 {
		return false
	}
	for _, r := range s {
		if !(r == '_' || r == '-' || r == '.' ||
			(r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9')) {
			return false
		}
	}
	return true
}

func (h *Hub) register(agentID string, conn *websocket.Conn) {
	h.mu.Lock()
	if old, ok := h.conns[agentID]; ok {
		_ = old.Conn.Close()
	}
	now := time.Now()
	h.conns[agentID] = &Conn{
		AgentID: agentID, Conn: conn, ConnectedAt: now, LastSeen: now,
		Meta: map[string]any{},
	}
	h.mu.Unlock()
	h.logf("agent", "Agent 上线："+agentID)
}

func (h *Hub) unregister(agentID string) {
	h.mu.Lock()
	_, ok := h.conns[agentID]
	delete(h.conns, agentID)
	h.mu.Unlock()
	if ok {
		h.logf("agent", "Agent 离线："+agentID)
	}
}

// safeSend 安全发送（连接可能已关闭）。
func (h *Hub) safeSend(c *Conn, payload any) {
	b, err := json.Marshal(payload)
	if err != nil {
		return
	}
	if c == nil || c.Conn == nil {
		return
	}
	_ = c.Conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	_ = c.Conn.WriteMessage(websocket.TextMessage, b)
}

// safeSendByID 按 Agent ID 发送（连接可能已断开）。
func (h *Hub) safeSendByID(agentID string, payload any) {
	h.mu.RLock()
	c, ok := h.conns[agentID]
	h.mu.RUnlock()
	if !ok {
		return
	}
	h.safeSend(c, payload)
}

// handleMessage 处理 Agent 上行消息。
func (h *Hub) handleMessage(agentID, raw string) {
	var msg map[string]any
	if err := json.Unmarshal([]byte(raw), &msg); err != nil {
		return
	}
	typ := fmt.Sprint(msg["type"])
	h.mu.Lock()
	if c, ok := h.conns[agentID]; ok {
		c.LastSeen = time.Now()
	}
	h.mu.Unlock()

	switch typ {
	case "hello":
		h.mu.Lock()
		if c, ok := h.conns[agentID]; ok {
			c.Meta = map[string]any{
				"agentId":  agentID,
				"hostname": fmt.Sprint(msg["hostname"]),
				"ip":       fmt.Sprint(msg["ip"]),
				"os":       fmt.Sprint(msg["os"]),
				"arch":     fmt.Sprint(msg["arch"]),
				"version":  fmt.Sprint(msg["version"]),
				"kubelet":  msg["kubelet"],
				"kuboard":  msg["kuboard"],
			}
		}
		h.mu.Unlock()
		h.logf("agent", "Agent 握手："+agentID)
	case "heartbeat":
		h.mu.Lock()
		if c, ok := h.conns[agentID]; ok {
			if m, ok := msg["metrics"].(map[string]any); ok {
				c.Meta["metrics"] = m
			}
		}
		h.mu.Unlock()
	case "task-result":
		taskID := fmt.Sprint(msg["taskId"])
		h.mu.Lock()
		ch, ok := h.tasks[taskID]
		if ok {
			delete(h.tasks, taskID)
		}
		h.mu.Unlock()
		if ok {
			res := TaskResult{}
			if v, ok := msg["ok"].(bool); ok {
				res.OK = v
			}
			res.Stdout = fmt.Sprint(msg["stdout"])
			res.Stderr = fmt.Sprint(msg["stderr"])
			if v, ok := msg["exitCode"].(float64); ok {
				code := int(v)
				res.ExitCode = &code
			}
			res.Data = msg["data"]
			select {
			case ch <- res:
			default:
			}
		}
	}
}

// Dispatch 向 Agent 下发任务并等待结果。
func (h *Hub) Dispatch(agentID, action string, payload map[string]any, timeout time.Duration) (*TaskResult, error) {
	h.mu.RLock()
	c, ok := h.conns[agentID]
	h.mu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("Agent 不在线")
	}
	if _, ok := TaskActions[action]; !ok {
		return nil, fmt.Errorf("不支持的任务类型：%s", action)
	}
	if payload == nil {
		payload = map[string]any{}
	}
	taskID := fmt.Sprintf("task_%d", time.Now().UnixNano())
	ch := make(chan TaskResult, 1)
	h.mu.Lock()
	h.tasks[taskID] = ch
	h.mu.Unlock()

	defer func() {
		h.mu.Lock()
		delete(h.tasks, taskID)
		h.mu.Unlock()
	}()

	frame := map[string]any{
		"type": "task", "taskId": taskID, "action": action, "payload": payload,
	}
	b, err := json.Marshal(frame)
	if err != nil {
		return nil, err
	}
	h.mu.RLock()
	conn := c.Conn
	h.mu.RUnlock()
	_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if err := conn.WriteMessage(websocket.TextMessage, b); err != nil {
		return nil, fmt.Errorf("下发任务失败：%v", err)
	}

	select {
	case res := <-ch:
		return &res, nil
	case <-time.After(timeout):
		return nil, fmt.Errorf("任务执行超时")
	}
}

// AgentInfo 是在线 Agent 的摘要。
type AgentInfo struct {
	AgentID     string         `json:"agentId"`
	Hostname    string         `json:"hostname"`
	IP          string         `json:"ip"`
	OS          string         `json:"os"`
	Arch        string         `json:"arch"`
	Version     string         `json:"version"`
	Online      bool           `json:"online"`
	ConnectedAt string         `json:"connectedAt"`
	LastSeenAt  string         `json:"lastSeenAt"`
	Meta        map[string]any `json:"meta"`
}

// List 返回在线 Agent 列表。
func (h *Hub) List() []AgentInfo {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := []AgentInfo{}
	for id, c := range h.conns {
		out = append(out, AgentInfo{
			AgentID:     id,
			Hostname:    fmt.Sprint(c.Meta["hostname"]),
			IP:          fmt.Sprint(c.Meta["ip"]),
			OS:          fmt.Sprint(c.Meta["os"]),
			Arch:        fmt.Sprint(c.Meta["arch"]),
			Version:     fmt.Sprint(c.Meta["version"]),
			Online:      true,
			ConnectedAt: c.ConnectedAt.UTC().Format(time.RFC3339),
			LastSeenAt:  c.LastSeen.UTC().Format(time.RFC3339),
			Meta:        c.Meta,
		})
	}
	return out
}

// Stats 返回通道统计。
func (h *Hub) Stats() map[string]any {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return map[string]any{"connections": len(h.conns), "runningTasks": len(h.tasks)}
}
