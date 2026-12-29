package main

import (
	"fmt"

	"github.com/guanxing/ops/internal/collector"
	"github.com/guanxing/ops/internal/rbac"
)

// registerMissingRoutes 补齐前端依赖但此前遗漏的路由。
func registerMissingRoutes(r *httpapiRouter) {
	// ---- RBAC 用户编辑 / 重置密码 ----
	r.Perm("platform:users").PATCH("/api/rbac/users/:id", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		u := rbacStore.FindUser(c.Params["id"])
		if u == nil {
			return nil, notFound("用户不存在")
		}
		if v, ok := body["displayName"]; ok {
			u.DisplayName = trim(v, 60)
		}
		if v, ok := body["email"]; ok {
			u.Email = trim(v, 120)
		}
		if v, ok := body["enabled"]; ok {
			u.Enabled = boolOf(v)
		}
		if v, ok := body["roles"]; ok {
			if arr, ok := v.([]any); ok {
				u.Roles = []string{}
				for _, x := range arr {
					if s := trim(x, 40); s != "" {
						u.Roles = append(u.Roles, s)
					}
				}
			}
		}
		if v, ok := body["projectGrants"]; ok {
			if arr, ok := v.([]any); ok {
				u.ProjectGrants = normalizeProjectGrants(arr)
			}
		}
		if v, ok := body["password"]; ok {
			pw := fmt.Sprint(v)
			if len(pw) < 8 {
				return nil, badRequest("密码至少 8 位")
			}
			u.PasswordSalt, u.PasswordHash = rbac.HashPassword(pw, "")
		}
		saved := rbacStore.SaveUser(*u)
		logPlatform("rbac", fmt.Sprintf("保存用户 %s", saved.Username))
		return map[string]any{
			"id": saved.ID, "username": saved.Username, "displayName": saved.DisplayName,
			"email": saved.Email, "enabled": saved.Enabled, "roles": saved.Roles,
		}, nil
	})

	// ---- RBAC 角色编辑 ----
	r.Perm("platform:roles").PATCH("/api/rbac/roles/:id", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		role := rbacStore.FindRole(c.Params["id"])
		if role == nil {
			return nil, notFound("角色不存在")
		}
		if v, ok := body["name"]; ok {
			role.Name = trim(v, 60)
		}
		if v, ok := body["description"]; ok {
			role.Description = trim(v, 200)
		}
		if v, ok := body["permissions"]; ok {
			if arr, ok := v.([]any); ok {
				role.Permissions = []string{}
				for _, x := range arr {
					if s := trim(x, 60); s != "" {
						role.Permissions = append(role.Permissions, s)
					}
				}
			}
		}
		if v, ok := body["projects"]; ok {
			if s, ok := v.(string); ok && s == "*" {
				role.Projects = "*"
			} else if arr, ok := v.([]any); ok {
				list := []string{}
				for _, x := range arr {
					if s := trim(x, 120); s != "" {
						list = append(list, s)
					}
				}
				role.Projects = list
			}
		}
		saved := rbacStore.SaveRole(*role)
		logPlatform("rbac", fmt.Sprintf("保存角色 %s", saved.Name))
		return map[string]any{"ok": true, "role": saved}, nil
	})

	// ---- 采集源编辑 ----
	r.Perm("platform:collect-write").PATCH("/api/collect/sources/:id", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		src := collectStore.FindSource(c.Params["id"])
		if src == nil {
			return nil, notFound("采集源不存在")
		}
		// 逐字段更新（保留未提供的字段）
		if v, ok := body["kind"]; ok {
			src.Kind = trim(v, 30)
		}
		if v, ok := body["name"]; ok {
			src.Name = trim(v, 120)
		}
		if v, ok := body["url"]; ok {
			src.URL = trim(v, 500)
		}
		if v, ok := body["username"]; ok {
			src.Username = trim(v, 120)
		}
		if v, ok := body["password"]; ok && trim(v, 200) != "" {
			src.Password = trim(v, 200)
		}
		if v, ok := body["token"]; ok && trim(v, 500) != "" {
			src.Token = trim(v, 500)
		}
		if v, ok := body["datasource"]; ok {
			src.Datasource = trim(v, 120)
		}
		if v, ok := body["hostLabel"]; ok {
			src.HostLabel = trim(v, 120)
		}
		if v, ok := body["enabled"]; ok {
			src.Enabled = boolOf(v)
		}
		saved := collectStore.SaveSource(*src)
		out := saved
		out.Password = ""
		out.Token = ""
		logPlatform("collect", fmt.Sprintf("保存采集源 %s", saved.Name))
		return map[string]any{"ok": true, "source": out}, nil
	})

	// ---- 采集源测试 ----
	r.Perm("platform:collect-write").POST("/api/collect/sources/:id/test", func(c *ctxT) (any, error) {
		src := collectStore.FindSource(c.Params["id"])
		if src == nil {
			return nil, notFound("采集源不存在")
		}
		if src.Kind == "grafana" {
			dss, err := collector.GrafanaDatasources(collector.GrafanaConfig{
				URL: src.URL, Token: src.Token, Username: src.Username, Password: src.Password,
			})
			if err != nil {
				return nil, httpapiErr(502, "采集源测试失败："+err.Error())
			}
			return map[string]any{"ok": true, "kind": "grafana", "datasources": dss}, nil
		}
		if src.Kind == "zabbix" {
			cfg := collector.ZabbixConfig{URL: src.URL, Username: src.Username, Password: src.Password}
			token := src.Token
			if token == "" {
				var err error
				token, err = collector.ZabbixLogin(cfg)
				if err != nil {
					return nil, httpapiErr(502, "采集源测试失败："+err.Error())
				}
			}
			hosts, err := collector.ZabbixHosts(cfg, token)
			if err != nil {
				return nil, httpapiErr(502, "采集源测试失败："+err.Error())
			}
			if len(hosts) > 50 {
				hosts = hosts[:50]
			}
			return map[string]any{"ok": true, "kind": "zabbix", "hosts": hosts, "hostCount": len(hosts)}, nil
		}
		return map[string]any{"ok": true, "kind": src.Kind, "message": "采集源配置已保存，等待定时采集验证"}, nil
	})

	// ---- 服务器 SSH 探测 ----
	r.Perm("platform:servers-write").POST("/api/servers/:id/probe", func(c *ctxT) (any, error) {
		d.Lock()
		var target map[string]any
		for _, s := range d.Servers {
			if fmt.Sprint(s["id"]) == c.Params["id"] {
				target = s
				break
			}
		}
		d.Unlock()
		if target == nil {
			return nil, notFound("主机不存在")
		}
		collect, _ := target["collect"].(map[string]any)
		sc, _ := collect["ssh"].(map[string]any)
		if sc == nil {
			sc = map[string]any{}
		}
		host := trim(sc["host"], 200)
		if host == "" {
			host = trim(target["ip"], 200)
		}
		cfg := collector.SSHConfig{
			Host: host, User: trim(sc["user"], 120), Password: trim(sc["password"], 200),
			KeyPath: trim(sc["keyPath"], 500),
		}
		if port := intOfField(sc["port"], 0); port > 0 {
			cfg.Port = port
		}
		if cfg.Port == 0 {
			cfg.Port = 22
		}
		if cfg.User == "" {
			cfg.User = "root"
		}
		// 自定义探测命令（collect.ssh.command）
		cfg.Command = trim(sc["command"], 2000)
		if keyID := trim(sc["keyId"], 120); keyID != "" {
			if content := collectStore.KeyContent(keyID); content != "" {
				cfg.KeyContent = content
			} else if path := collectStore.KeyPath(keyID); path != "" {
				cfg.KeyPath = path
			}
		}
		res := collector.SSHProbe(cfg)
		if !res.OK {
			return nil, httpapiErr(502, "SSH 探测失败："+res.Error)
		}
		// 探测成功后写回主机记录（修复：原来只返回结果，页面永远显示离线）
		at := dbNowISO()
		d.Lock()
		applyHostMetrics(target, res, at)
		if id := trim(target["id"], 200); id != "" {
			last := d.Metrics[id]
			if len(last) == 0 || last[len(last)-1].Time != at {
				pushHostMetric(d, id, target, at)
			}
		}
		evaluateFleetMetrics(d, at)
		d.Unlock()
		d.Persist()
		logPlatform("collector", fmt.Sprintf("手动探测 %s 成功，指标已写回",
			trim(target["name"], 200)))
		return map[string]any{"ok": true, "cpu": res.CPU, "memory": res.Memory,
			"disk": res.Disk, "os": res.OS, "hostname": res.Hostname, "raw": res.Raw,
			"lastSeen": at}, nil
	})
}
