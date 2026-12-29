package main

import (
	"fmt"
	"strings"
	"time"
)

// csvEscape 把单个单元格转成 CSV 字段（双引号包裹，内部引号翻倍）。
func csvEscape(v any) string {
	s := ""
	if v != nil {
		s = fmt.Sprint(v)
	}
	return `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
}

// csvRow 拼一行 CSV。
func csvRow(cells []any) string {
	parts := make([]string, len(cells))
	for i, c := range cells {
		parts[i] = csvEscape(c)
	}
	return strings.Join(parts, ",")
}

// parseExportTime 解析导出时间参数（ISO 或 yyyy-MM-dd，纯日期按本地时区当天起止）。
func parseExportTime(v string, endOfDay bool) (time.Time, bool) {
	v = strings.TrimSpace(v)
	if v == "" {
		return time.Time{}, false
	}
	if len(v) == 10 && v[4] == '-' && v[7] == '-' {
		suffix := "T00:00:00"
		if endOfDay {
			suffix = "T23:59:59.999"
		}
		if t, err := time.ParseInLocation("2006-01-02T15:04:05.999", v+suffix, time.Local); err == nil {
			return t, true
		}
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02T15:04:05.999Z07:00", "2006-01-02 15:04:05"} {
		if t, err := time.Parse(layout, v); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

// fmtFullLocal 格式化时间戳为本地时间字符串（与 Node 版 fmtFullLocal 一致）。
func fmtFullLocal(v any) string {
	s := fmt.Sprint(v)
	t, ok := parseAnyTime(s)
	if !ok {
		return s
	}
	return t.Local().Format("2006/1/2 15:04:05")
}

// parseAnyTime 尝试解析各种时间字符串。
func parseAnyTime(s string) (time.Time, bool) {
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02T15:04:05.999Z07:00", "2006-01-02 15:04:05"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

// registerExportRoutes 注册 CSV 导出路由。
func registerExportRoutes(r *httpapiRouter) {
	// ---- 日志导出 ----
	//
	// 平台日志含操作记录与操作者信息，属敏感运维数据，
	// 导出需要 audit-read 权限（与审计日志同级别）。
	r.Perm(permAuditRead).GET("/api/logs/export", func(c *ctxT) (any, error) {
		q := c.Request.URL.Query()
		from, hasFrom := parseExportTime(q.Get("from"), false)
		to, hasTo := parseExportTime(q.Get("to"), true)
		typ := trim(q.Get("type"), 40)

		d.Lock()
		rows := make([][]any, 0, len(d.Logs)+1)
		rows = append(rows, []any{"时间", "类型", "内容", "来源"})
		for _, l := range d.Logs {
			ts := fmt.Sprint(l["time"])
			t, ok := parseAnyTime(ts)
			if hasFrom && ok && t.Before(from) {
				continue
			}
			if hasTo && ok && t.After(to) {
				continue
			}
			lt := fmt.Sprint(l["type"])
			if typ != "" && typ != "all" && lt != typ {
				continue
			}
			rows = append(rows, []any{fmtFullLocal(ts), lt, l["message"], l["actor"]})
		}
		d.Unlock()

		lines := make([]string, len(rows))
		for i, r := range rows {
			lines[i] = csvRow(r)
		}
		csv := "\uFEFF" + strings.Join(lines, "\r\n")
		stamp := time.Now().UTC().Format("2006-01-02-15-04-05")
		w := c.Writer
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="guanxing-logs-`+stamp+`.csv"`)
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(200)
		_, _ = w.Write([]byte(csv))
		return nil, nil
	})

	// ---- 资产报表导出 ----
	// 报告导出是服务器清单（只读数据），用 cluster:read 权限——
	// 与「Agent 节点列表」「K8S 集群列表」等只读视图保持同一级别。
	r.Perm(permClusterRead).GET("/api/reports/export", func(c *ctxT) (any, error) {
		d.Lock()
		servers := make([]map[string]any, 0, len(d.Servers))
		for _, s := range d.Servers {
			m := map[string]any{}
			for k, v := range s {
				m[k] = v
			}
			servers = append(servers, m)
		}
		d.Unlock()

		rows := [][]any{{"名称", "IP", "分组", "状态", "CPU %", "内存 %", "磁盘 %", "最后心跳"}}
		for _, s := range servers {
			rows = append(rows, []any{
				s["name"], s["ip"], s["group"], serverStatusOf(s),
				s["cpu"], s["memory"], s["disk"], strOrEmpty(s["lastSeen"]),
			})
		}
		lines := make([]string, len(rows))
		for i, r := range rows {
			lines[i] = csvRow(r)
		}
		csv := "\uFEFF" + strings.Join(lines, "\r\n")
		w := c.Writer
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="guanxing-servers.csv"`)
		w.WriteHeader(200)
		_, _ = w.Write([]byte(csv))
		return nil, nil
	})
}

// strOrEmpty 把可能为 nil 的值转成字符串（nil → 空串，避免 "<nil>"）。
func strOrEmpty(v any) string {
	if v == nil {
		return ""
	}
	s := fmt.Sprint(v)
	if s == "<nil>" {
		return ""
	}
	return s
}

// serverStatusOf 计算服务器状态（与 Node 版 serverStatus 一致）。
func serverStatusOf(s map[string]any) string {
	status := fmt.Sprint(s["status"])
	if status == "offline" {
		return "offline"
	}
	if ls := fmt.Sprint(s["lastSeen"]); ls != "" && ls != "<nil>" {
		if t, ok := parseAnyTime(ls); ok {
			if time.Since(t) > 180*time.Second {
				return "offline"
			}
		}
	}
	return "online"
}
