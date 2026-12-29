package main

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/guanxing/ops/internal/db"
	"github.com/guanxing/ops/internal/httpapi"
)

// registerAgentReportRoutes 注册 Agent HTTP 上报路由（Bearer Token 鉴权）。
func registerAgentReportRoutes(r *httpapiRouter) {
	r.POST("/api/agent/report", func(c *ctxT) (any, error) {
		// Bearer Token 校验（与 Node 版一致：常量时间比较）
		secret := cfg.AgentToken
		authz := c.Request.Header.Get("Authorization")
		actual := ""
		if strings.HasPrefix(authz, "Bearer ") {
			actual = authz[7:]
		}
		if secret == "" || actual == "" || !tokenEqual(actual, secret) {
			return nil, httpapiErr(401, "Agent Token 无效")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		updated, err := updateAgentReport(body)
		if err != nil {
			return nil, badRequest(err.Error())
		}
		return map[string]any{"ok": true, "id": updated["id"], "time": updated["lastSeen"]}, nil
	})

	// GET /api/agents/info?agentId=xxx —— 读取某个 Agent 的实时信息
	r.GET("/api/agents/info", func(c *ctxT) (any, error) {
		agentID := trim(c.Request.URL.Query().Get("agentId"), 64)
		if agentID == "" {
			return nil, badRequest("缺少 agentId")
		}
		agents, pending := readAgentStore()
		var saved map[string]any
		for _, a := range agents {
			if fmt.Sprint(a["agentId"]) == agentID {
				saved = a
				break
			}
		}
		if saved == nil {
			for _, p := range pending {
				if fmt.Sprint(p["agentId"]) == agentID {
					saved = p
					break
				}
			}
		}
		// 在线连接信息
		var live map[string]any
		for _, a := range agentHub.List() {
			if a.AgentID == agentID {
				if b, err := json.Marshal(a); err == nil {
					_ = json.Unmarshal(b, &live)
				}
				break
			}
		}
		if live == nil && saved == nil {
			return nil, notFound("Agent 不存在")
		}
		meta := saved
		if live != nil {
			meta = live
		}
		lastSeen := ""
		if live != nil {
			lastSeen = fmt.Sprint(live["lastSeenAt"])
		} else if saved != nil {
			lastSeen = fmt.Sprint(saved["lastSeenAt"])
		}
		return map[string]any{
			"agentId":    agentID,
			"online":     live != nil,
			"meta":       meta,
			"lastSeenAt": lastSeen,
		}, nil
	})
}

// tokenEqual 常量时间字符串比较。
func tokenEqual(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	var diff byte
	for i := 0; i < len(a); i++ {
		diff |= a[i] ^ b[i]
	}
	return diff == 0
}

// updateAgentReport 处理 Agent HTTP 上报（与 Node 版 updateReport 一致）。
func updateAgentReport(payload map[string]any) (map[string]any, error) {
	id := trim(payload["id"], 64)
	ip := trim(payload["ip"], 64)
	d.Lock()
	defer d.Unlock()

	var target map[string]any
	for _, s := range d.Servers {
		if (id != "" && fmt.Sprint(s["id"]) == id) || (ip != "" && fmt.Sprint(s["ip"]) == ip) {
			target = s
			break
		}
	}
	if target == nil {
		return nil, fmt.Errorf("未找到主机，请先在服务器管理中创建对应 ID 或 IP")
	}

	for _, key := range []string{"cpu", "memory", "disk"} {
		if v, ok := payload[key]; ok {
			def, _ := toFloat(target[key])
			target[key] = httpapi.Bounded(v, 0, 100, def)
		}
	}
	target["status"] = "online"
	target["demo"] = false
	now := nowISO()
	target["lastSeen"] = now
	if v := trim(payload["hostname"], 90); v != "" {
		target["hostname"] = v
	}
	if v := trim(payload["os"], 90); v != "" {
		target["os"] = v
	}

	// 指标曲线
	if d.Metrics == nil {
		d.Metrics = map[string][]db.MetricPoint{}
	}
	point := db.MetricPoint{Time: now}
	point.CPU, _ = toFloat(target["cpu"])
	point.Memory, _ = toFloat(target["memory"])
	point.Disk, _ = toFloat(target["disk"])
	sid := fmt.Sprint(target["id"])
	pts := append(d.Metrics[sid], point)
	if len(pts) > 288 {
		pts = pts[len(pts)-288:]
	}
	d.Metrics[sid] = pts

	// 集群均值曲线
	onlineCPU, onlineMem, onlineDisk, n := 0.0, 0.0, 0.0, 0
	for _, s := range d.Servers {
		if serverStatusOf(toMap(s)) == "online" {
			c, _ := toFloat(s["cpu"])
			m, _ := toFloat(s["memory"])
			dk, _ := toFloat(s["disk"])
			onlineCPU += c
			onlineMem += m
			onlineDisk += dk
			n++
		}
	}
	if n == 0 {
		n = 1
	}
	fleet := d.Metrics["fleet"]
	fleet = append(fleet, db.MetricPoint{
		Time:   now,
		CPU:    round1(onlineCPU / float64(n)),
		Memory: round1(onlineMem / float64(n)),
		Disk:   round1(onlineDisk / float64(n)),
	})
	if len(fleet) > 288 {
		fleet = fleet[len(fleet)-288:]
	}
	d.Metrics["fleet"] = fleet

	// 告警规则自动评估（指标更新后触发，对齐 Node 版 updateReport → evaluateMetrics）
	// 注意：此处持有 d.Lock()，必须走异步入口，否则评估函数内部加锁会死锁。
	evaluateMetricsAsync(target)

	// 更新已保存的 Agent 记录（lastSeenAt）
	agents, pending := readAgentStore()
	for _, a := range agents {
		if fmt.Sprint(a["agentId"]) == id || (ip != "" && fmt.Sprint(a["ip"]) == ip) {
			a["lastSeenAt"] = now
		}
	}
	writeAgentStore(agents, pending)

	// 注意：d.Lock() 持有中，Persist 内部会自己加锁吗？为安全起见在 defer Unlock 前调用
	return target, nil
}

// round1 保留 1 位小数。
func round1(v float64) float64 {
	return float64(int(v*10+0.5)) / 10
}

// toMap 把 store.Row 转成 map[string]any。
func toMap(r map[string]any) map[string]any { return r }
