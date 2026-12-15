package main

import (
	"fmt"
	"strings"
	"time"

	"github.com/guanxing/ops/internal/db"
	"github.com/guanxing/ops/internal/store"
)

// nowTime 返回当前时间。
func nowTime() time.Time { return time.Now() }

// assistantReply 是本地规则问答（大模型不可用时的回退）。
//
// 与 Node 版 server.js 的 assistantReply 保持同一套规则。
func assistantReply(question string) string {
	q := strings.ToLower(question)
	d.Lock()
	servers := append([]map[string]any{}, toMaps(d.Servers)...)
	alerts := append([]map[string]any{}, toMaps(d.Alerts)...)
	inspections := len(d.Inspections)
	d.Unlock()

	if strings.Contains(q, "离线") || strings.Contains(q, "失联") || strings.Contains(q, "心跳") {
		off := []string{}
		for _, s := range servers {
			if fmt.Sprint(s["status"]) == "offline" {
				off = append(off, fmt.Sprintf("%s (%v)", s["name"], s["ip"]))
			}
		}
		list := "无"
		if len(off) > 0 {
			list = strings.Join(off, "、")
		}
		return fmt.Sprintf("当前有 %d 台离线主机：%s。\n建议检查主机网络、SSH 连通性、Agent 进程及接入令牌。", len(off), list)
	}
	if strings.Contains(q, "磁盘") || strings.Contains(q, "容量") || strings.Contains(q, "存储") {
		high := []string{}
		for _, s := range servers {
			if f, ok := toFloat(s["disk"]); ok && f >= 85 {
				high = append(high, fmt.Sprintf("%s %v%%", s["name"], s["disk"]))
			}
		}
		list := "暂无"
		if len(high) > 0 {
			list = strings.Join(high, "、")
		}
		return fmt.Sprintf("磁盘占用较高的节点：%s。\n建议清理非关键日志，确认文件系统空间和备份归档策略。", list)
	}
	if strings.Contains(q, "告警") || strings.Contains(q, "故障") {
		open := []map[string]any{}
		for _, a := range alerts {
			if fmt.Sprint(a["status"]) == "open" {
				open = append(open, a)
			}
		}
		critical := 0
		for _, a := range open {
			if fmt.Sprint(a["level"]) == "critical" {
				critical++
			}
		}
		titles := []string{}
		for i, a := range open {
			if i >= 4 {
				break
			}
			titles = append(titles, fmt.Sprint(a["title"]))
		}
		list := "无"
		if len(titles) > 0 {
			list = strings.Join(titles, "、")
		}
		return fmt.Sprintf("当前待处理告警 %d 条，其中严重 %d 条。\n优先事件：%s。\n请到“告警中心”确认或标记恢复。", len(open), critical, list)
	}
	if strings.Contains(q, "巡检") || strings.Contains(q, "建议") || strings.Contains(q, "风险") {
		return fmt.Sprintf("当前巡检记录 %d 项。建议依次处理：\n1. 离线节点和业务可用性；\n2. 磁盘阈值超过 90%% 的主机；\n3. 持续 CPU / 内存高负载；\n4. 验证近期备份快照。\n你可以进入“AI 巡检中心”执行新的规则扫描。", inspections)
	}
	online := 0
	for _, s := range servers {
		if fmt.Sprint(s["status"]) != "offline" {
			online++
		}
	}
	return fmt.Sprintf("目前已登记 %d 台服务器，在线 %d 台，待处理告警 %d 条。\n我可以根据当前平台数据回答“离线主机”“磁盘风险”“当前告警”和“巡检建议”等问题。此功能为规则问答，并非接入大模型的生成式 AI。",
		len(servers), online, countOpenAlerts())
}

// toMaps 把行集合转成 map 列表（避免直接暴露内部引用）。
func toMaps(rows []store.Row) []map[string]any {
	out := make([]map[string]any, 0, len(rows))
	for _, r := range rows {
		m := map[string]any{}
		for k, v := range r {
			m[k] = v
		}
		out = append(out, m)
	}
	return out
}

// logErr 记录错误日志。
func logErr(typ string, err error) {
	if err != nil {
		logPlatform(typ, err.Error())
	}
}

// isoNow 便于其他模块引用。
func isoNow() string { return db.NowISO() }
