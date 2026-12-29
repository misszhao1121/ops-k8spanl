package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/guanxing/ops/internal/db"
	"github.com/guanxing/ops/internal/store"
)

// registerBusinessRoutes 注册核心业务路由（服务器/监控/告警/规则/模板/巡检/备份/设置）。
func registerBusinessRoutes(r *httpapiRouter) {
	// ---- 服务器 ----
	r.Perm("platform:servers-write").POST("/api/servers", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		name := trim(body["name"], 120)
		ip := trim(body["ip"], 64)
		if name == "" || ip == "" {
			return nil, badRequest("主机名称与 IP 为必填项")
		}
		d.Lock()
		for _, s := range d.Servers {
			if trim(s["ip"], 64) == ip {
				d.Unlock()
				return nil, badRequest("该 IP 地址已存在")
			}
		}
		rec := store.Row{
			"id": makeID("server"), "name": name, "ip": ip,
			"group": trim(body["group"], 60), "type": trim(body["type"], 60),
			"os": trim(body["os"], 60), "status": "offline",
			"cpu": 0, "memory": 0, "disk": 0,
			"lastSeen": db.NowISO(), "demo": false,
			"createdAt": db.NowISO(), "templateId": trim(body["templateId"], 60),
		}
		// 采集配置（采集方式 / SSH 凭据 / 间隔）——前端弹窗会提交 collect，
		// 之前被忽略导致用户配的 SSH 信息从未落库。
		if c := normalizeCollect(body["collect"]); c != nil {
			rec["collect"] = c
		}
		d.Servers = append([]store.Row{rec}, d.Servers...)
		d.Unlock()
		logPlatform("server", "添加服务器 "+name)
		d.Persist()
		recordAuditSimple(c.Request, "新增服务器", auditCatHost, name, "新增服务器 "+name)
		return rec, nil
	})

	r.Perm("platform:servers-write").PATCH("/api/servers/:id", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		id := c.Params["id"]
		d.Lock()
		var target store.Row
		found := false
		for _, s := range d.Servers {
			if fmt.Sprint(s["id"]) == id {
				target = s
				found = true
				break
			}
		}
		if !found {
			d.Unlock()
			return nil, notFound("服务器不存在")
		}
		for _, k := range []string{"name", "ip", "group", "type", "os", "templateId"} {
			if v, ok := body[k]; ok {
				target[k] = trim(v, 120)
			}
		}
		if v, ok := body["status"]; ok {
			s := trim(v, 20)
			if s == "offline" || s == "online" {
				target["status"] = s
			}
		}
		// 采集配置更新（采集方式 / SSH 主机、端口、用户、密码、私钥 / 间隔）
		if raw, ok := body["collect"]; ok && raw != nil {
			if c := normalizeCollect(raw); c != nil {
				// 密码留空表示「不修改」——前端不回显明文密码，留空不能把已存的密码清掉
				if sc, ok := c["ssh"].(map[string]any); ok {
					// 但显式要求清除（clearPassword）时照清
					if clearPwd, _ := sc["clearPassword"].(bool); clearPwd {
						sc["password"] = ""
						delete(sc, "clearPassword")
					} else if trim(sc["password"], 200) == "" {
						if old, ok := target["collect"].(map[string]any); ok {
							if osc, ok := old["ssh"].(map[string]any); ok {
								if keep := trim(osc["password"], 200); keep != "" {
									sc["password"] = keep
								}
							}
						}
					}
				}
				target["collect"] = c
			}
		}
		rec := target
		d.Unlock()
		logPlatform("server", fmt.Sprintf("修改服务器 %v", rec["name"]))
		d.Persist()
		recordAuditSimple(c.Request, "修改服务器", auditCatHost, c.Params["id"], "修改服务器 "+c.Params["id"])
		return rec, nil
	})

	r.Perm("platform:servers-write").DELETE("/api/servers/:id", func(c *ctxT) (any, error) {
		id := c.Params["id"]
		d.Lock()
		out := d.Servers[:0]
		found := false
		for _, s := range d.Servers {
			if fmt.Sprint(s["id"]) == id {
				found = true
				continue
			}
			out = append(out, s)
		}
		d.Servers = out
		d.Unlock()
		if !found {
			return nil, notFound("服务器不存在")
		}
		logPlatform("server", "删除服务器 "+id)
		recordAuditSimple(c.Request, "删除服务器", auditCatHost, id, "删除服务器 "+id)
		d.Persist()
		return map[string]any{"ok": true}, nil
	})

	// ---- 服务监控 ----
	r.Perm("platform:monitors-write").POST("/api/monitors", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		url := trim(body["url"], 500)
		if err := validateMonitorURL(url); err != nil {
			return nil, badRequest(err.Error())
		}
		name := trim(body["name"], 120)
		if name == "" {
			name = "未命名服务"
		}
		rec := store.Row{
			"id": makeID("service"), "name": name, "url": url,
			"interval":       int(boundFloat(body["interval"], 30, 3600, 60)),
			"expectedStatus": int(boundFloat(body["expectedStatus"], 100, 599, 200)),
			"enabled":        true, "status": "unknown", "lastChecked": "",
			"latency": 0, "demo": false, "serverId": trim(body["serverId"], 60),
			"httpStatus": 0, "message": "",
		}
		if v, ok := body["enabled"].(bool); ok {
			rec["enabled"] = v
		}
		d.Lock()
		d.Monitors = append(d.Monitors, rec)
		d.Unlock()
		logPlatform("monitor", "新增服务监控 "+name)
		d.Persist()
		recordAuditSimple(c.Request, "新增服务监控", auditCatHost, name, "新增服务监控 "+name)
		return rec, nil
	})

	r.Perm("platform:monitors-write").POST("/api/monitors/:id/check", func(c *ctxT) (any, error) {
		id := c.Params["id"]
		d.Lock()
		var target store.Row
		found := false
		for _, m := range d.Monitors {
			if fmt.Sprint(m["id"]) == id {
				target = m
				found = true
				break
			}
		}
		d.Unlock()
		if !found {
			return nil, notFound("监控不存在")
		}
		return checkMonitor(target), nil
	})

	r.Perm("platform:monitors-write").PATCH("/api/monitors/:id", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		id := c.Params["id"]
		d.Lock()
		var target store.Row
		found := false
		for _, m := range d.Monitors {
			if fmt.Sprint(m["id"]) == id {
				target = m
				found = true
				break
			}
		}
		if !found {
			d.Unlock()
			return nil, notFound("监控不存在")
		}
		if v, ok := body["url"]; ok {
			u := trim(v, 500)
			if err := validateMonitorURL(u); err != nil {
				d.Unlock()
				return nil, badRequest(err.Error())
			}
			target["url"] = u
		}
		if v, ok := body["name"]; ok {
			target["name"] = trim(v, 120)
		}
		if v, ok := body["serverId"]; ok {
			target["serverId"] = trim(v, 60)
		}
		if v, ok := body["enabled"]; ok {
			target["enabled"] = boolOf(v)
		}
		if v, ok := body["interval"]; ok {
			target["interval"] = int(boundFloat(v, 30, 3600, 60))
		}
		if v, ok := body["expectedStatus"]; ok {
			target["expectedStatus"] = int(boundFloat(v, 100, 599, 200))
		}
		rec := target
		d.Unlock()
		d.Persist()
		recordAuditSimple(c.Request, "修改服务监控", auditCatHost, c.Params["id"], "修改服务监控 "+c.Params["id"])
		return rec, nil
	})

	r.Perm("platform:monitors-write").DELETE("/api/monitors/:id", func(c *ctxT) (any, error) {
		id := c.Params["id"]
		d.Lock()
		out := d.Monitors[:0]
		found := false
		for _, m := range d.Monitors {
			if fmt.Sprint(m["id"]) == id {
				found = true
				continue
			}
			out = append(out, m)
		}
		d.Monitors = out
		d.Unlock()
		if !found {
			return nil, notFound("监控不存在")
		}
		logPlatform("monitor", "删除服务监控 "+id)
		d.Persist()
		recordAuditSimple(c.Request, "删除服务监控", auditCatHost, c.Params["id"], "删除服务监控 "+c.Params["id"])
		return map[string]any{"ok": true}, nil
	})

	// ---- 告警 ----
	r.Perm("platform:alerts-write").POST("/api/alerts", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		title := trim(body["title"], 200)
		if title == "" {
			title = "人工告警"
		}
		level := "warning"
		if l := trim(body["level"], 20); l == "critical" {
			level = "critical"
		}
		rec := store.Row{
			"id": makeID("alert"), "title": title, "message": trim(body["message"], 500),
			"serverId": trim(body["serverId"], 60), "level": level, "status": "open",
			"source": "人工创建", "sourceKey": "", "createdAt": db.NowISO(),
		}
		d.Lock()
		d.Alerts = append([]store.Row{rec}, d.Alerts...)
		d.Unlock()
		logPlatform("alert", "创建人工告警 "+title)
		d.Persist()
		recordAuditSimple(c.Request, "人工创建告警", auditCatHost, title, "人工创建告警："+title)
		return rec, nil
	})

	r.Perm("platform:alerts-write").PATCH("/api/alerts/:id", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		status := trim(body["status"], 20)
		if status != "open" && status != "acknowledged" && status != "resolved" {
			return nil, badRequest("状态无效")
		}
		id := c.Params["id"]
		d.Lock()
		var target store.Row
		found := false
		for _, a := range d.Alerts {
			if fmt.Sprint(a["id"]) == id {
				target = a
				found = true
				break
			}
		}
		if !found {
			d.Unlock()
			return nil, notFound("告警不存在")
		}
		target["status"] = status
		target["updatedAt"] = db.NowISO()
		if status == "resolved" {
			target["resolvedAt"] = db.NowISO()
		}
		rec := target
		d.Unlock()
		logPlatform("alert", fmt.Sprintf("将告警 %v 标记为 %s", rec["title"], status))
		d.Persist()
		return rec, nil
	})

	// ---- 告警规则 ----
	r.Perm("platform:rules-write").POST("/api/rules", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		metric := trim(body["metric"], 20)
		if metric != "cpu" && metric != "memory" && metric != "disk" {
			return nil, badRequest("指标必须是 CPU、内存或磁盘")
		}
		level := "warning"
		if l := trim(body["level"], 20); l == "critical" {
			level = "critical"
		}
		rec := store.Row{
			"id": makeID("rule"), "name": trim(body["name"], 120), "metric": metric,
			"operator": "gte", "threshold": boundFloat(body["threshold"], 1, 100, 90),
			"level": level, "enabled": true,
		}
		if v, ok := body["enabled"].(bool); ok {
			rec["enabled"] = v
		}
		d.Lock()
		d.Rules = append(d.Rules, rec)
		d.Unlock()
		logPlatform("rule", "新增告警规则 "+fmt.Sprint(rec["name"]))
		d.Persist()
		recordAuditSimple(c.Request, "新增告警规则", auditCatHost, fmt.Sprint(rec["name"]), "新增告警规则 "+fmt.Sprint(rec["name"]))
		return rec, nil
	})

	r.Perm("platform:rules-write").PATCH("/api/rules/:id", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		id := c.Params["id"]
		d.Lock()
		var target store.Row
		found := false
		for _, rr := range d.Rules {
			if fmt.Sprint(rr["id"]) == id {
				target = rr
				found = true
				break
			}
		}
		if !found {
			d.Unlock()
			return nil, notFound("规则不存在")
		}
		if v, ok := body["name"]; ok {
			target["name"] = trim(v, 120)
		}
		if v, ok := body["threshold"]; ok {
			target["threshold"] = boundFloat(v, 1, 100, 90)
		}
		if v, ok := body["enabled"]; ok {
			target["enabled"] = boolOf(v)
		}
		if v, ok := body["level"]; ok {
			l := trim(v, 20)
			if l == "warning" || l == "critical" {
				target["level"] = l
			}
		}
		rec := target
		d.Unlock()
		d.Persist()
		recordAuditSimple(c.Request, "修改告警规则", auditCatHost, c.Params["id"], "修改告警规则 "+c.Params["id"])
		return rec, nil
	})

	r.Perm("platform:rules-write").DELETE("/api/rules/:id", func(c *ctxT) (any, error) {
		id := c.Params["id"]
		d.Lock()
		out := d.Rules[:0]
		found := false
		for _, rr := range d.Rules {
			if fmt.Sprint(rr["id"]) == id {
				found = true
				continue
			}
			out = append(out, rr)
		}
		d.Rules = out
		d.Unlock()
		if !found {
			return nil, notFound("规则不存在")
		}
		logPlatform("rule", "删除规则 "+id)
		d.Persist()
		recordAuditSimple(c.Request, "删除告警规则", auditCatHost, c.Params["id"], "删除告警规则 "+c.Params["id"])
		return map[string]any{"ok": true}, nil
	})

	// ---- 监控模板 ----
	r.Perm("platform:templates-write").POST("/api/templates", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		name := trim(body["name"], 120)
		if name == "" {
			name = "新模板"
		}
		rec := store.Row{
			"id": makeID("tpl"), "name": name, "description": trim(body["description"], 300),
			"cpu":       boundFloat(body["cpu"], 1, 100, 80),
			"memory":    boundFloat(body["memory"], 1, 100, 80),
			"disk":      boundFloat(body["disk"], 1, 100, 90),
			"createdAt": db.NowISO(),
		}
		d.Lock()
		d.Templates = append(d.Templates, rec)
		d.Unlock()
		logPlatform("template", "新增监控模板 "+name)
		d.Persist()
		recordAuditSimple(c.Request, "新增监控模板", auditCatHost, name, "新增监控模板 "+name)
		return rec, nil
	})

	r.Perm("platform:templates-write").PATCH("/api/templates/:id", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		id := c.Params["id"]
		d.Lock()
		var target store.Row
		found := false
		for _, t := range d.Templates {
			if fmt.Sprint(t["id"]) == id {
				target = t
				found = true
				break
			}
		}
		if !found {
			d.Unlock()
			return nil, notFound("模板不存在")
		}
		for _, k := range []string{"name", "description"} {
			if v, ok := body[k]; ok {
				target[k] = trim(v, 300)
			}
		}
		for _, k := range []string{"cpu", "memory", "disk"} {
			if v, ok := body[k]; ok {
				target[k] = boundFloat(v, 1, 100, 80)
			}
		}
		rec := target
		d.Unlock()
		d.Persist()
		recordAuditSimple(c.Request, "修改监控模板", auditCatHost, c.Params["id"], "修改监控模板 "+c.Params["id"])
		return rec, nil
	})

	r.Perm("platform:templates-write").DELETE("/api/templates/:id", func(c *ctxT) (any, error) {
		id := c.Params["id"]
		d.Lock()
		var target store.Row
		found := false
		for _, t := range d.Templates {
			if fmt.Sprint(t["id"]) == id {
				target = t
				found = true
				break
			}
		}
		if !found {
			d.Unlock()
			return nil, notFound("模板不存在")
		}
		for _, s := range d.Servers {
			if fmt.Sprint(s["templateId"]) == id {
				d.Unlock()
				return nil, httpapiErr(409, "模板正在被服务器使用")
			}
		}
		out := d.Templates[:0]
		for _, t := range d.Templates {
			if fmt.Sprint(t["id"]) != id {
				out = append(out, t)
			}
		}
		d.Templates = out
		d.Unlock()
		logPlatform("template", "删除模板 "+fmt.Sprint(target["name"]))
		d.Persist()
		recordAuditSimple(c.Request, "删除监控模板", auditCatHost, c.Params["id"], "删除监控模板 "+c.Params["id"])
		return map[string]any{"ok": true}, nil
	})

	// ---- 巡检 ----
	r.Perm("platform:monitors-write").POST("/api/inspections/run", func(c *ctxT) (any, error) {
		findings := runInspection()
		logPlatform("inspection", fmt.Sprintf("触发巡检，发现 %d 个风险项", len(findings)))
		d.Persist()
		return map[string]any{"findings": findings, "time": db.NowISO(), "engine": "rules"}, nil
	})

	// ---- 备份 ----
	r.Perm("platform:backup-write").POST("/api/backups", func(c *ctxT) (any, error) {
		recordAuditSimple(c.Request, "创建备份", auditCatBackup, "backup", "创建运维数据快照")
		return createBackup(""), nil
	})

	r.Perm(permBackupWrite).GET("/api/backups/:id/download", func(c *ctxT) (any, error) {
		id := c.Params["id"]
		d.Lock()
		found := false
		for _, b := range d.Backups {
			if fmt.Sprint(b["id"]) == id {
				found = true
				break
			}
		}
		d.Unlock()
		if !found {
			return nil, notFound("备份不存在")
		}
		file := filepath.Join(cfg.DataDir, "backups", id+".json")
		if _, err := os.Stat(file); err != nil {
			return nil, notFound("备份文件丢失")
		}
		data, err := os.ReadFile(file)
		if err != nil {
			return nil, httpapiErr(500, "备份文件读取失败")
		}
		w := c.Writer
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="guanxing-backup-`+id+`.json"`)
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(200)
		_, _ = w.Write(data)
		return nil, nil
	})

	// ---- 平台设置 ----
	r.Perm("platform:settings").PATCH("/api/settings", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		d.Lock()
		if v, ok := body["appName"]; ok {
			d.Settings["appName"] = trim(v, 40)
			if trim(v, 40) == "" {
				d.Settings["appName"] = "观星"
			}
		}
		if v, ok := body["company"]; ok {
			d.Settings["company"] = trim(v, 80)
		}
		if v, ok := body["autoRefresh"]; ok {
			d.Settings["autoRefresh"] = int(boundFloat(v, 10, 300, 30))
		}
		if v, ok := body["autoRefreshEnabled"]; ok {
			d.Settings["autoRefreshEnabled"] = boolOf(v)
		}
		out := map[string]any{}
		for k, v := range d.Settings {
			if k == "id" {
				continue
			}
			out[k] = v
		}
		d.Unlock()
		logPlatform("settings", "平台设置已更新")
		recordAuditSimple(c.Request, "修改平台设置", auditCatSetting, "settings", "平台设置已更新")
		d.Persist()
		return out, nil
	})
}

// createBackup 创建运维数据快照备份，返回备份元信息。
// 路由（POST /api/backups）与 Agent 的 create_backup 工具共用。
func createBackup(name string) map[string]any {
	id := makeID("backup")
	backupDir := filepath.Join(cfg.DataDir, "backups")
	if err := os.MkdirAll(backupDir, 0o755); err != nil {
		logPlatform("backup", "备份目录创建失败："+err.Error())
		return map[string]any{"ok": false, "error": "备份目录创建失败"}
	}
	label := strings.TrimSpace(name)
	if label == "" {
		label = fmt.Sprintf("运维数据快照 %s", time.Now().Format("2006/01/02 15:04:05"))
	}
	metadata := store.Row{
		"id": id, "createdAt": db.NowISO(),
		"name": label,
		"size": 0,
	}
	d.Lock()
	snapshot := map[string]any{
		"servers": toMaps(d.Servers), "alerts": toMaps(d.Alerts),
		"monitors": toMaps(d.Monitors), "templates": toMaps(d.Templates),
		"rules": toMaps(d.Rules), "settings": d.Settings,
		"meta": map[string]any{"exportedAt": db.NowISO()},
	}
	d.Backups = append([]store.Row{metadata}, d.Backups...)
	d.Unlock()

	dest := filepath.Join(backupDir, id+".json")
	payload, _ := marshalIndent(snapshot)
	if err := os.WriteFile(dest, payload, 0o644); err != nil {
		logPlatform("backup", "备份文件写入失败："+err.Error())
		return map[string]any{"ok": false, "error": "备份文件写入失败"}
	}
	if st, err := os.Stat(dest); err == nil {
		metadata["size"] = st.Size()
	}
	logPlatform("backup", "创建备份 "+id)
	d.Persist()
	return map[string]any{
		"ok": true, "id": id, "name": metadata["name"],
		"createdAt": metadata["createdAt"], "size": metadata["size"],
	}
}
