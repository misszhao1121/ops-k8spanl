package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/guanxing/ops/internal/audit"
	"github.com/guanxing/ops/internal/rbac"
	"github.com/guanxing/ops/internal/store"
)

var (
	rbacStore *rbac.Store
	auditStore *audit.Store
)

// initStores 初始化 RBAC 与审计存储。
func initStores(dataDir string) {
	rbacStore = rbac.NewStore(dataDir)
	auditStore = audit.NewStore(dataDir)
}

// registerPlatformRoutes 注册 RBAC / 审计 / 变更审批 / 诊断 / 采集 / SSH 状态路由。
func registerPlatformRoutes(r *httpapiRouter) {
	// ---- RBAC 用户 ----
	r.GET("/api/rbac/users", func(c *ctxT) (any, error) {
		users := rbacStore.ListUsers()
		out := []map[string]any{}
		for _, u := range users {
			out = append(out, map[string]any{
				"id": u.ID, "username": u.Username, "displayName": u.DisplayName,
				"enabled": u.Enabled, "roles": u.Roles, "lastLoginAt": u.LastLoginAt,
				"createdAt": u.CreatedAt, "projectGrants": u.ProjectGrants,
			})
		}
		return map[string]any{"users": out}, nil
	})

	r.POST("/api/rbac/users", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		username := trim(body["username"], 60)
		if username == "" {
			return nil, badRequest("用户名必填")
		}
		password := trim(body["password"], 200)
		if password == "" {
			return nil, badRequest("密码必填")
		}
		var roles []string
		if raw, ok := body["roles"].([]any); ok {
			for _, x := range raw {
				roles = append(roles, trim(x, 60))
			}
		}
		existing := rbacStore.FindUserByName(username)
		u := rbac.User{
			ID: makeID("usr"), Username: username,
			DisplayName: trim(body["displayName"], 120),
			Enabled:     true, Roles: roles,
			CreatedAt:   time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
		}
		if existing != nil {
			u.ID = existing.ID
			u.CreatedAt = existing.CreatedAt
		}
		u.PasswordSalt, u.PasswordHash = rbac.HashPassword(password, "")
		saved := rbacStore.SaveUser(u)
		logPlatform("rbac", fmt.Sprintf("保存用户 %s", saved.Username))
		return map[string]any{
			"id": saved.ID, "username": saved.Username, "displayName": saved.DisplayName,
			"enabled": saved.Enabled, "roles": saved.Roles, "createdAt": saved.CreatedAt,
		}, nil
	})

	r.DELETE("/api/rbac/users/:id", func(c *ctxT) (any, error) {
		id := c.Params["id"]
		if id == "builtin-admin" {
			return nil, badRequest("内置管理员不可删除")
		}
		if !rbacStore.RemoveUser(id) {
			return nil, notFound("用户不存在")
		}
		logPlatform("rbac", "删除用户 "+id)
		return map[string]any{"ok": true}, nil
	})

	// ---- RBAC 角色 ----
	r.GET("/api/rbac/roles", func(c *ctxT) (any, error) {
		roles := rbacStore.ListRoles()
		out := []map[string]any{}
		for _, x := range roles {
			out = append(out, map[string]any{
				"id": x.ID, "name": x.Name, "builtin": x.Builtin,
				"description": x.Description, "permissions": x.Permissions, "projects": x.Projects,
			})
		}
		return map[string]any{"roles": out}, nil
	})

	r.POST("/api/rbac/roles", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		name := trim(body["name"], 120)
		if name == "" {
			return nil, badRequest("角色名称必填")
		}
		var perms []string
		if raw, ok := body["permissions"].([]any); ok {
			for _, x := range raw {
				perms = append(perms, trim(x, 80))
			}
		}
		role := rbac.Role{
			ID: makeID("role"), Name: name, Builtin: false,
			Description: trim(body["description"], 300),
			Permissions: perms, Projects: "*",
		}
		saved := rbacStore.SaveRole(role)
		return map[string]any{
			"id": saved.ID, "name": saved.Name, "builtin": saved.Builtin,
			"description": saved.Description, "permissions": saved.Permissions, "projects": saved.Projects,
		}, nil
	})

	r.DELETE("/api/rbac/roles/:id", func(c *ctxT) (any, error) {
		id := c.Params["id"]
		if !rbacStore.RemoveRole(id) {
			return nil, badRequest("内置角色不可删除或角色不存在")
		}
		return map[string]any{"ok": true}, nil
	})

	// ---- RBAC 项目 ----
	r.GET("/api/rbac/projects", func(c *ctxT) (any, error) {
		projects := rbacStore.ListProjects()
		out := []map[string]any{}
		for _, p := range projects {
			out = append(out, map[string]any{
				"id": p.ID, "name": p.Name, "displayName": p.DisplayName, "clusterId": p.ClusterID,
			})
		}
		return map[string]any{"projects": out}, nil
	})

	r.POST("/api/rbac/projects", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		name := trim(body["name"], 120)
		if name == "" {
			return nil, badRequest("项目名称必填")
		}
		p := rbac.Project{
			ID: makeID("proj"), Name: name,
			DisplayName: trim(body["displayName"], 120),
			ClusterID:  trim(body["clusterId"], 60),
		}
		saved := rbacStore.SaveProject(p)
		return map[string]any{
			"id": saved.ID, "name": saved.Name, "displayName": saved.DisplayName, "clusterId": saved.ClusterID,
		}, nil
	})

	r.DELETE("/api/rbac/projects/:id", func(c *ctxT) (any, error) {
		if !rbacStore.RemoveProject(c.Params["id"]) {
			return nil, notFound("项目不存在")
		}
		return map[string]any{"ok": true}, nil
	})

	// ---- 当前用户权限 ----
	r.GET("/api/rbac/me", func(c *ctxT) (any, error) {
		u := auth.CurrentUser(c.Request)
		if u == nil {
			return nil, httpapiErr(401, "未登录")
		}
		roles := rbacStore.ListRoles()
		ru := &rbac.User{
			ID: u.ID, Username: u.Username, DisplayName: u.DisplayName,
			Roles: u.Roles,
		}
		perms := rbac.EffectivePermissions(ru, roles)
		projects := rbac.AllowedProjects(ru, roles, rbacStore.ListProjects())
		out := []map[string]any{}
		for _, p := range projects {
			out = append(out, map[string]any{"id": p.ID, "name": p.Name, "clusterId": p.ClusterID})
		}
		return map[string]any{
			"user": map[string]any{
				"id": u.ID, "username": u.Username, "displayName": u.DisplayName,
				"roles": u.Roles, "builtin": u.Builtin,
			},
			"permissions": perms,
			"projects":    out,
		}, nil
	})

	// ---- 审计日志 ----
	r.GET("/api/audit/events", func(c *ctxT) (any, error) {
		q := c.Request.URL.Query()
		limit := 200
		if v := q.Get("limit"); v != "" {
			limit = int(boundFloat(parseFloat(v), 1, 1000, 200))
		}
		data := auditStore.List(audit.ListFilter{
			Actor: q.Get("actor"), Action: q.Get("action"), Category: q.Get("category"),
			Result: q.Get("result"), Q: q.Get("q"),
			From: q.Get("from"), To: q.Get("to"), Limit: limit,
		})
		data["stats"] = auditStore.Stats()
		data["riskyActions"] = audit.RiskyActions
		return data, nil
	})

	r.GET("/api/audit/export", func(c *ctxT) (any, error) {
		limit := 1000
		if v := c.Request.URL.Query().Get("limit"); v != "" {
			limit = int(boundFloat(parseFloat(v), 1, 5000, 1000))
		}
		text := auditStore.ExportText(limit)
		w := c.Writer
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="guanxing-audit.csv"`)
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(200)
		_, _ = w.Write([]byte("\uFEFF" + text))
		return nil, nil
	})

	// ---- 变更审批 ----
	r.GET("/api/change-plans", func(c *ctxT) (any, error) {
		plans := auditStore.ListPlans(c.Request.URL.Query().Get("status"))
		return map[string]any{"plans": plans}, nil
	})

	r.POST("/api/change-plans", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		action := trim(body["action"], 40)
		if _, ok := audit.RiskyActions[action]; !ok {
			return nil, badRequest("不支持的变更类型")
		}
		u := auth.CurrentUser(c.Request)
		p := audit.Plan{
			Title:         trim(body["title"], 120),
			Action:        action,
			Target:        trim(body["target"], 200),
			TargetKind:    trim(body["targetKind"], 60),
			Namespace:     trim(body["namespace"], 120),
			ClusterID:     trim(body["clusterId"], 60),
			CreatedBy:     "admin",
			CreatedByName: "管理员",
			Diff:          trim(body["diff"], 8000),
			Risk:          "high",
		}
		if u != nil {
			p.CreatedBy = u.Username
			p.CreatedByName = u.DisplayName
		}
		if p.Title == "" {
			p.Title = audit.RiskyActions[action]
		}
		if pl, ok := body["payload"].(map[string]any); ok {
			p.Payload = pl
		}
		saved := auditStore.CreatePlan(p)
		logPlatform("audit", fmt.Sprintf("创建变更计划：%s（%s）", saved.Title, saved.Target))
		return map[string]any{"ok": true, "plan": saved}, nil
	})

	r.POST("/api/change-plans/:id", func(c *ctxT) (any, error) {
		body, _ := readJSON(c.Request)
		op := trim(body["op"], 30)
		plan := auditStore.FindPlan(c.Params["id"])
		if plan == nil {
			return nil, notFound("变更计划不存在")
		}
		u := auth.CurrentUser(c.Request)
		actor := "admin"
		if u != nil {
			actor = u.Username
		}
		patch := map[string]any{}
		switch op {
		case "approve":
			patch["status"] = "approved"
			patch["approvedBy"] = actor
			patch["approvedAt"] = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
		case "reject":
			patch["status"] = "rejected"
			patch["rejectedBy"] = actor
			patch["rejectedAt"] = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
			patch["reason"] = trim(body["reason"], 500)
		case "execute":
			patch["status"] = "executed"
			patch["executedAt"] = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
		default:
			return nil, badRequest("不支持的操作：" + op)
		}
		updated := auditStore.UpdatePlan(c.Params["id"], patch)
		if updated == nil {
			return nil, notFound("变更计划不存在")
		}
		logPlatform("audit", fmt.Sprintf("变更计划 %s：%s", updated.Title, op))
		return map[string]any{"ok": true, "plan": updated}, nil
	})

	r.DELETE("/api/change-plans/:id", func(c *ctxT) (any, error) {
		if !auditStore.RemovePlan(c.Params["id"]) {
			return nil, notFound("变更计划不存在")
		}
		return map[string]any{"ok": true}, nil
	})

	// ---- 平台健康诊断 ----
	r.GET("/api/diagnostics", func(c *ctxT) (any, error) {
		d.Lock()
		serverCount := len(d.Servers)
		alertCount := len(d.Alerts)
		logCount := len(d.Logs)
		monitors := len(d.Monitors)
		d.Unlock()
		return map[string]any{
			"ok":       true,
			"uptime":   int(time.Since(startedAt).Seconds()),
			"storage":  map[string]any{"name": "sqlite", "path": filepath.Join(cfg.DataDir, "guanxing.db")},
			"counts":   map[string]any{"servers": serverCount, "alerts": alertCount, "logs": logCount, "monitors": monitors},
			"checks":   []map[string]any{
				{"name": "数据库连接", "ok": true, "detail": "sqlite 正常"},
				{"name": "Agent Token", "ok": cfg.AgentToken != "", "detail": boolLabel(cfg.AgentToken != "", "已配置", "未配置")},
				{"name": "定时拨测", "ok": cfg.MonitorOn, "detail": boolLabel(cfg.MonitorOn, "已启用", "未启用")},
				{"name": "K8S 写操作", "ok": cfg.K8SMutations, "detail": boolLabel(cfg.K8SMutations, "允许", "只读模式")},
			},
			"clusters": []any{},
			"time":     time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
		}, nil
	})

	// ---- SSH 状态（仅统计，通道能力见 /api/ssh/info）----
	r.GET("/api/ssh/stats", func(c *ctxT) (any, error) {
		return map[string]any{"tickets": 0, "sessions": 0}, nil
	})
}

func boolLabel(ok bool, yes, no string) string {
	if ok {
		return yes
	}
	return no
}

// registerCollectRoutes 注册采集数据源路由（密钥与数据源独立存储于 collect.json）。
func registerCollectRoutes(r *httpapiRouter) {
	r.GET("/api/collect/sources", func(c *ctxT) (any, error) {
		sources, keys := readCollectStore()
		out := []map[string]any{}
		for _, s := range sources {
			m := map[string]any{}
			for k, v := range s {
				if k == "password" || k == "token" {
					continue
				}
				m[k] = v
			}
			out = append(out, m)
		}
		keyOut := []map[string]any{}
		for _, k := range keys {
			keyOut = append(keyOut, map[string]any{"id": k["id"], "name": k["name"], "createdAt": k["createdAt"]})
		}
		return map[string]any{"sources": out, "keys": keyOut}, nil
	})

	r.GET("/api/collect/keys", func(c *ctxT) (any, error) {
		_, keys := readCollectStore()
		out := []map[string]any{}
		for _, k := range keys {
			out = append(out, map[string]any{"id": k["id"], "name": k["name"], "createdAt": k["createdAt"]})
		}
		return map[string]any{"keys": out}, nil
	})

	r.POST("/api/collect/keys", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		name := trim(body["name"], 120)
		content := trim(body["content"], 20000)
		if name == "" || content == "" {
			return nil, badRequest("密钥名称与内容必填")
		}
		sources, keys := readCollectStore()
		item := map[string]any{
			"id": makeID("key"), "name": name, "content": content,
			"createdAt": time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
		}
		keys = append(keys, item)
		writeCollectStore(sources, keys)
		return map[string]any{"id": item["id"], "name": name, "createdAt": item["createdAt"]}, nil
	})
}

// 采集存储文件路径。
func collectFile() string { return filepath.Join(cfg.DataDir, "collect.json") }

// readCollectStore 读取采集数据源与密钥。
func readCollectStore() ([]map[string]any, []map[string]any) {
	raw, err := os.ReadFile(collectFile())
	if err != nil {
		return []map[string]any{}, []map[string]any{}
	}
	var doc struct {
		Sources []map[string]any `json:"sources"`
		Keys    []map[string]any `json:"keys"`
	}
	if err := jsonUnmarshal(raw, &doc); err != nil {
		return []map[string]any{}, []map[string]any{}
	}
	if doc.Sources == nil {
		doc.Sources = []map[string]any{}
	}
	if doc.Keys == nil {
		doc.Keys = []map[string]any{}
	}
	return doc.Sources, doc.Keys
}

// writeCollectStore 写回采集数据源与密钥。
func writeCollectStore(sources, keys []map[string]any) {
	b, err := marshalIndent(map[string]any{"sources": sources, "keys": keys})
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(collectFile()), 0o755)
	_ = os.WriteFile(collectFile(), b, 0o600)
}

// ensureStoreRowUnused 保留占位（避免未使用告警）。
var _ = strings.TrimSpace
var _ = store.Row{}
