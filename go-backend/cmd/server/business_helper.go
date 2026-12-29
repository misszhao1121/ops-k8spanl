package main

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/guanxing/ops/internal/db"
	"github.com/guanxing/ops/internal/store"
)

// serverOnline 判断主机是否在线（与 Node 版 serverStatus 一致：
// 心跳超过 180 秒未上报即视为离线）。
func serverOnline(s map[string]any) bool {
	if trim(s["status"], 20) == "offline" {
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

// validateMonitorURL 校验监控地址（默认不允许私网地址，与 Node 版一致）。
func validateMonitorURL(raw string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return fmt.Errorf("请输入有效的 HTTP(S) 网址")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return fmt.Errorf("请输入有效的 HTTP(S) 网址")
	}
	if u.User != nil {
		return fmt.Errorf("地址中不能包含用户名或密码")
	}
	if !cfg.PrivateMonitors && isPrivateIP(u.Hostname()) {
		return fmt.Errorf("默认不允许私网地址")
	}
	return nil
}

// isPrivateIP 判断是否为私网/回环地址。
func isPrivateIP(host string) bool {
	if host == "localhost" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") {
		return true
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return false
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() {
		return true
	}
	return ip.IsUnspecified()
}

// checkMonitor 对监控执行一次 HTTP 拨测。
func checkMonitor(m store.Row) map[string]any {
	m["lastChecked"] = db.NowISO()
	m["demo"] = false
	u := trim(m["url"], 500)
	expected := intOf(m["expectedStatus"])
	if expected == 0 {
		expected = 200
	}
	start := time.Now()
	client := &http.Client{Timeout: 5 * time.Second}
	req, err := http.NewRequest(http.MethodGet, u, nil)
	if err != nil {
		m["status"] = "down"
		m["latency"] = 0
		m["message"] = trim(err.Error(), 150)
	} else {
		req.Header.Set("User-Agent", "GuanXing-Monitor/1.0")
		resp, err := client.Do(req)
		if err != nil {
			m["status"] = "down"
			m["latency"] = 0
			m["message"] = trim(err.Error(), 150)
		} else {
			defer resp.Body.Close()
			m["latency"] = time.Since(start).Milliseconds()
			m["httpStatus"] = resp.StatusCode
			if resp.StatusCode == expected {
				m["status"] = "up"
				m["message"] = fmt.Sprintf("HTTP %d", resp.StatusCode)
			} else {
				m["status"] = "down"
				m["message"] = fmt.Sprintf("HTTP %d", resp.StatusCode)
			}
		}
	}
	// 失败时生成告警（与 Node 版一致）
	if trim(m["status"], 20) == "down" {
		sourceKey := fmt.Sprintf("monitor:%v", m["id"])
		var newAlert store.Row
		d.Lock()
		exists := false
		for _, a := range d.Alerts {
			if trim(a["sourceKey"], 120) == sourceKey && trim(a["status"], 20) == "open" {
				exists = true
				break
			}
		}
		if !exists {
			newAlert = store.Row{
				"id": makeID("alert"), "serverId": trim(m["serverId"], 60),
				"title":   fmt.Sprintf("服务异常：%v", m["name"]),
				"message": trim(m["message"], 150),
				"level":   "critical", "status": "open",
				"source": "服务监控", "sourceKey": sourceKey,
				"createdAt": db.NowISO(),
			}
			d.Alerts = append([]store.Row{newAlert}, d.Alerts...)
		}
		d.Unlock()
		if newAlert != nil {
			// 推送到外部通知渠道（异步，不阻塞拨测）
			go notifyAlert(newAlert)
		}
	}
	// 把拨测结果写回存储（m 是副本，必须显式回写，
	// 否则 lastChecked/status/latency 不会更新，调度器会反复拨测同一条）
	monitorID := trim(m["id"], 60)
	if monitorID != "" {
		d.Lock()
		for i := range d.Monitors {
			if trim(d.Monitors[i]["id"], 60) == monitorID {
				for k, v := range m {
					d.Monitors[i][k] = v
				}
				break
			}
		}
		d.Unlock()
	}
	d.Persist()
	out := map[string]any{}
	for k, v := range m {
		out[k] = v
	}
	return out
}

// runInspection 执行一次巡检，生成风险清单（与 Node 版 inspect() 规则一致）。
func runInspection() []map[string]any {
	findings := []map[string]any{}
	d.Lock()
	servers := toMaps(d.Servers)
	templates := toMaps(d.Templates)
	settings := d.Settings
	d.Unlock()

	// 阈值：模板优先，其次全局阈值
	globalThreshold := func(metric string, def float64) float64 {
		if gt, ok := settings["globalThresholds"].(map[string]any); ok {
			if v, ok := gt[metric]; ok {
				if f, ok := toFloat(v); ok {
					return f
				}
			}
		}
		return def
	}
	thresholdFor := func(server map[string]any, metric string) float64 {
		tid := trim(server["templateId"], 60)
		for _, t := range templates {
			if trim(t["id"], 60) == tid && tid != "" {
				if v, ok := t[metric]; ok {
					if f, ok := toFloat(v); ok {
						return f
					}
				}
			}
		}
		return globalThreshold(metric, 90)
	}

	for _, s := range servers {
		name := fmt.Sprint(s["name"])
		if !serverOnline(s) {
			findings = append(findings, map[string]any{
				"id": makeID("risk"), "serverId": s["id"], "title": "节点离线风险",
				"severity":    "critical",
				"description": fmt.Sprintf("%s 心跳超时或已标记离线。", name),
				"suggestion":  "检查网络、电源、防火墙及 Agent 服务。",
				"time":        db.NowISO(),
			})
		}
		for _, metric := range []string{"cpu", "memory", "disk"} {
			val, ok := toFloat(s[metric])
			if !ok {
				continue
			}
			limit := thresholdFor(s, metric)
			if val < limit {
				continue
			}
			label := map[string]string{"cpu": "CPU", "memory": "内存", "disk": "磁盘"}[metric]
			severity := "warning"
			if val >= limit+5 {
				severity = "critical"
			}
			suggestion := map[string]string{
				"disk":   "清理日志、检查大文件并评估磁盘扩容。",
				"cpu":    "定位高 CPU 进程，分析负载和近期发布。",
				"memory": "排查内存泄漏并评估扩容。",
			}[metric]
			findings = append(findings, map[string]any{
				"id": makeID("risk"), "serverId": s["id"],
				"title":       fmt.Sprintf("%s负载偏高", label),
				"severity":    severity,
				"description": fmt.Sprintf("%s 当前 %.0f%%，阈值 %.0f%%。", name, val, limit),
				"suggestion":  suggestion,
				"time":        db.NowISO(),
			})
		}
	}

	// 写回巡检结果（转换为 store.Row 以便落库）
	rows := make([]store.Row, 0, len(findings))
	for _, f := range findings {
		rows = append(rows, store.Row{
			"id": f["id"], "serverId": f["serverId"], "title": f["title"],
			"severity": f["severity"], "description": f["description"],
			"suggestion": f["suggestion"], "time": f["time"],
		})
	}
	d.Lock()
	d.Inspections = rows
	d.Unlock()
	return findings
}

// marshalIndent 序列化（带缩进，便于备份文件阅读）。
func marshalIndent(v any) ([]byte, error) {
	return json.MarshalIndent(v, "", "  ")
}
