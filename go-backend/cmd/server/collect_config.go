package main

// collect_config.go — 主机采集配置（server.collect）的规范化与保存。
//
// 背景：前端「添加/编辑服务器」弹窗会提交 collect（采集方式、SSH 主机/
// 端口/用户/密码/私钥、采集间隔），但 POST /api/servers 与
// PATCH /api/servers/:id 之前完全忽略该字段——用户配的 SSH 信息从未
// 落库，于是「填了密码也连不上」。
//
// 密码处理：SSH 密码属于凭据，不应出现在 /api/state 等对外响应里。
// 这里落库时写入 collect.ssh.password，同时在 publicState 组装响应时
// 脱敏（保留 passwordSet 标记，前端据此显示「已设置」）。

import (
	"fmt"
)

// intOfField 读取整数字段，兼容 float64（JSON 解析）与 int（库内存储）两种来源。
// 采集配置里的 port 由 normalizeCollect 写成 int，而从请求体读到的可能是
// float64——只按 float64 断言会静默失败，导致端口回退到 22。
func intOfField(v any, def int) int {
	switch n := v.(type) {
	case int:
		return n
	case int64:
		return int(n)
	case float64:
		return int(n)
	case float32:
		return int(n)
	}
	return def
}

// normalizeCollect 规范化前端提交的采集配置，返回可安全落库的 collect 结构。
// 非法输入返回 nil（表示不更新）。
func normalizeCollect(raw any) map[string]any {
	m, ok := raw.(map[string]any)
	if !ok || len(m) == 0 {
		return nil
	}
	out := map[string]any{}

	mode := trim(m["mode"], 40)
	switch mode {
	case "ssh", "grafana", "zabbix", "agent":
		out["mode"] = mode
	default:
		// 未知模式按 agent 处理（被动上报，不主动采集）
		out["mode"] = "agent"
	}

	// enabled 缺省视为启用
	enabled := true
	if v, ok := m["enabled"].(bool); ok {
		enabled = v
	}
	out["enabled"] = enabled

	// 采集间隔（秒），下限 30，缺省 600
	interval := 600
	switch v := m["interval"].(type) {
	case float64:
		if v >= 30 {
			interval = int(v)
		}
	case int:
		if v >= 30 {
			interval = v
		}
	}
	out["interval"] = interval

	if mode == "ssh" {
		sc, _ := m["ssh"].(map[string]any)
		if sc == nil {
			sc = map[string]any{}
		}
		ssh := map[string]any{
			"host":     trim(sc["host"], 200),
			"port":     22,
			"user":     "root",
			"password": trim(sc["password"], 200),
			"keyId":    trim(sc["keyId"], 120),
			"keyPath":  trim(sc["keyPath"], 500),
			"command":  trim(sc["command"], 2000),
		}
		// 显式清除密码的标记（前端可勾选「清除已设置密码」）
		if clear, ok := sc["clearPassword"].(bool); ok && clear {
			ssh["clearPassword"] = true
		}
		if p := intOfField(sc["port"], 0); p > 0 {
			ssh["port"] = p
		}
		if u := trim(sc["user"], 120); u != "" {
			ssh["user"] = u
		}
		out["ssh"] = ssh
	}

	if mode == "grafana" {
		g, _ := m["grafana"].(map[string]any)
		if g == nil {
			g = map[string]any{}
		}
		out["grafana"] = map[string]any{
			"sourceId":   trim(g["sourceId"], 120),
			"datasource": trim(g["datasource"], 120),
			"expr":       trim(g["expr"], 2000),
			"hostLabel":  trim(g["hostLabel"], 200),
		}
	}

	if mode == "zabbix" {
		z, _ := m["zabbix"].(map[string]any)
		if z == nil {
			z = map[string]any{}
		}
		out["zabbix"] = map[string]any{
			"sourceId": trim(z["sourceId"], 120),
			"hostid":   trim(z["hostid"], 120),
		}
	}

	return out
}

// redactCollect 对外响应中脱敏 SSH 密码：移除明文，保留 passwordSet 标记。
func redactCollect(c map[string]any) map[string]any {
	if c == nil {
		return nil
	}
	out := make(map[string]any, len(c))
	for k, v := range c {
		out[k] = v
	}
	if sc, ok := out["ssh"].(map[string]any); ok {
		red := make(map[string]any, len(sc))
		for k, v := range sc {
			red[k] = v
		}
		pw := trim(red["password"], 200)
		delete(red, "password")
		red["passwordSet"] = pw != ""
		out["ssh"] = red
	}
	return out
}

// describeCollectError 生成采集配置相关的提示（用于日志）。
func describeCollectError(c map[string]any) string {
	if c == nil {
		return ""
	}
	mode := trim(c["mode"], 40)
	sc, _ := c["ssh"].(map[string]any)
	if sc != nil {
		return fmt.Sprintf("mode=%s host=%s user=%s port=%v password=%v keyId=%s",
			mode, trim(sc["host"], 200), trim(sc["user"], 120), sc["port"],
			trim(sc["password"], 200) != "", trim(sc["keyId"], 120))
	}
	return "mode=" + mode
}
