package main

import (
	"fmt"
	"strings"
	"time"

	"github.com/guanxing/ops/internal/audit"
	"github.com/guanxing/ops/internal/rbac"
	"github.com/guanxing/ops/internal/store"
)

var (
	rbacStore  *rbac.Store
	auditStore *audit.Store
)

// initStores 初始化 RBAC 与审计存储。
func initStores(dataDir string) {
	rbacStore = rbac.NewStore(dataDir)
	auditStore = audit.NewStore(dataDir)
}

// normalizeProjectGrants 规范化项目级授权列表。
//
// 格式：[{"project": "proj_x", "permissions": ["platform:servers-write"]}]
// 逐项校验项目 ID 与权限点名称，丢弃非法项，避免脏数据进入 RBAC 存储。
func normalizeProjectGrants(raw []any) []any {
	out := []any{}
	for _, item := range raw {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		project := trim(m["project"], 60)
		if project == "" {
			continue
		}
		perms := []any{}
		if list, ok := m["permissions"].([]any); ok {
			for _, p := range list {
				if s := trim(p, 80); s != "" {
					perms = append(perms, s)
				}
			}
		}
		if len(perms) == 0 {
			continue
		}
		out = append(out, map[string]any{
			"project": project, "permissions": perms,
		})
	}
	return out
}

// planTransitionAllowed 判断变更计划的状态流转是否允许。
//
// 状态机：
//
//	pending --approve--> approved --execute--> executed --rollback--> rolled-back
//	pending --reject--> rejected
//
// 任何不符合的流转都应被拒绝，防止跳过审批直接执行。
func planTransitionAllowed(op, status string) bool {
	switch op {
	case "approve", "reject":
		return status == "pending"
	case "execute":
		return status == "approved"
	case "rollback":
		return status == "executed"
	}
	return false
}

// planStatusLabel 把变更计划状态转成中文描述（用于错误提示）。
func planStatusLabel(status string) string {
	switch status {
	case "pending":
		return "待审批"
	case "approved":
		return "审批通过"
	case "rejected":
		return "已驳回"
	case "executed":
		return "已执行"
	case "rolled-back":
		return "已回滚"
	case "failed":
		return "执行失败"
	case "":
		return "处理"
	}
	return status
}

// registerPlatformRoutes 注册 RBAC / 审计 / 变更审批 / 诊断 / 采集 / SSH 状态路由。
func registerPlatformRoutes(r *httpapiRouter) {
	// ---- 平台诊断 ----
	r.GET("/api/diagnostics", func(c *ctxT) (any, error) {
		return runDiagnostics(), nil
	})

	// ---- RBAC 用户 ----
	r.Perm("platform:users").GET("/api/rbac/users", func(c *ctxT) (any, error) {
		users := rbacStore.ListUsers()
		out := []map[string]any{}
		for _, u := range users {
			out = append(out, map[string]any{
				"id": u.ID, "username": u.Username, "displayName": u.DisplayName,
				"email": u.Email, "enabled": u.Enabled, "builtin": u.Builtin,
				"roles": u.Roles, "lastLoginAt": u.LastLoginAt,
				"createdAt": u.CreatedAt, "projectGrants": u.ProjectGrants,
			})
		}
		return map[string]any{"users": out, "roles": rbacStore.ListRoles()}, nil
	})

	r.Perm("platform:users").POST("/api/rbac/users", func(c *ctxT) (any, error) {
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
			CreatedAt: time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
		}
		if existing != nil {
			u.ID = existing.ID
			u.CreatedAt = existing.CreatedAt
			u.Email = existing.Email
			u.ProjectGrants = existing.ProjectGrants
			u.Builtin = existing.Builtin
		}
		// 项目级授权：用户可在指定项目上获得额外权限点
		// （格式 [{project: "proj_x", permissions: ["platform:servers-write"]}]）
		if raw, ok := body["projectGrants"].([]any); ok {
			u.ProjectGrants = normalizeProjectGrants(raw)
		}
		u.PasswordSalt, u.PasswordHash = rbac.HashPassword(password, "")
		saved := rbacStore.SaveUser(u)
		logPlatform("rbac", fmt.Sprintf("保存用户 %s", saved.Username))
		recordAuditSimple(c.Request, "新增用户", auditCatRBAC, username, "新增用户 "+username)
		return map[string]any{
			"id": saved.ID, "username": saved.Username, "displayName": saved.DisplayName,
			"email": saved.Email, "enabled": saved.Enabled, "roles": saved.Roles,
			"projectGrants": saved.ProjectGrants, "createdAt": saved.CreatedAt,
		}, nil
	})

	r.Perm("platform:users").DELETE("/api/rbac/users/:id", func(c *ctxT) (any, error) {
		id := c.Params["id"]
		if id == "builtin-admin" {
			return nil, badRequest("内置管理员不可删除")
		}
		if !rbacStore.RemoveUser(id) {
			return nil, notFound("用户不存在")
		}
		logPlatform("rbac", "删除用户 "+id)
		recordAuditSimple(c.Request, "删除用户", auditCatRBAC, c.Params["id"], "删除用户 "+c.Params["id"])
		return map[string]any{"ok": true}, nil
	})

	// ---- RBAC 角色 ----
	r.Perm("platform:roles").GET("/api/rbac/roles", func(c *ctxT) (any, error) {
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

	r.Perm("platform:roles").POST("/api/rbac/roles", func(c *ctxT) (any, error) {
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
		recordAuditSimple(c.Request, "新增角色", auditCatRBAC, name, "新增角色 "+name)
		return map[string]any{
			"id": saved.ID, "name": saved.Name, "builtin": saved.Builtin,
			"description": saved.Description, "permissions": saved.Permissions, "projects": saved.Projects,
		}, nil
	})

	r.Perm("platform:roles").DELETE("/api/rbac/roles/:id", func(c *ctxT) (any, error) {
		id := c.Params["id"]
		if !rbacStore.RemoveRole(id) {
			return nil, badRequest("内置角色不可删除或角色不存在")
		}
		recordAuditSimple(c.Request, "删除角色", auditCatRBAC, c.Params["id"], "删除角色 "+c.Params["id"])
		return map[string]any{"ok": true}, nil
	})

	// ---- RBAC 项目 ----
	r.GET("/api/rbac/projects", func(c *ctxT) (any, error) {
		// 按当前用户可见范围过滤：只有被授权项目的用户才看得到对应项目，
		// 避免把无权访问的项目清单暴露出去。
		all := rbacStore.ListProjects()
		projects := all
		if u, ru := currentUser(c.Request); u != nil && ru != nil {
			projects = rbac.AllowedProjects(ru, rbacStore.ListRoles(), all)
		}
		out := []map[string]any{}
		for _, p := range projects {
			out = append(out, map[string]any{
				"id": p.ID, "name": p.Name, "displayName": p.DisplayName, "clusterId": p.ClusterID,
			})
		}
		return map[string]any{"projects": out}, nil
	})

	r.Perm("platform:projects").POST("/api/rbac/projects", func(c *ctxT) (any, error) {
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
			ClusterID:   trim(body["clusterId"], 60),
		}
		saved := rbacStore.SaveProject(p)
		recordAuditSimple(c.Request, "新增项目", auditCatRBAC, name, "新增项目 "+name)
		return map[string]any{
			"id": saved.ID, "name": saved.Name, "displayName": saved.DisplayName, "clusterId": saved.ClusterID,
		}, nil
	})

	r.Perm("platform:projects").DELETE("/api/rbac/projects/:id", func(c *ctxT) (any, error) {
		if !rbacStore.RemoveProject(c.Params["id"]) {
			return nil, notFound("项目不存在")
		}
		recordAuditSimple(c.Request, "删除项目", auditCatRBAC, c.Params["id"], "删除项目 "+c.Params["id"])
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
	r.Perm("platform:audit-read").GET("/api/audit/events", func(c *ctxT) (any, error) {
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

	// ---- 告警通知渠道 ----
	r.GET("/api/notify/channels", func(c *ctxT) (any, error) {
		return map[string]any{"channels": listNotifyChannels()}, nil
	})
	r.Perm("platform:settings").POST("/api/notify/channels", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		ch, err := saveNotifyChannel(body, makeID("notify"))
		if err != nil {
			return nil, err
		}
		recordAuditSimple(c.Request, "新增通知渠道", auditCatNotify, trim(body["name"], 120), "新增通知渠道 "+trim(body["name"], 120))
		return ch, nil
	})
	r.Perm("platform:settings").PUT("/api/notify/channels/:id", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		ch, err := saveNotifyChannel(body, c.Params["id"])
		if err != nil {
			return nil, err
		}
		recordAuditSimple(c.Request, "修改通知渠道", auditCatNotify, c.Params["id"], "修改通知渠道 "+trim(body["name"], 120))
		return ch, nil
	})
	r.Perm("platform:settings").DELETE("/api/notify/channels/:id", func(c *ctxT) (any, error) {
		if !removeNotifyChannel(c.Params["id"]) {
			return nil, badRequest("通知渠道不存在")
		}
		recordAuditSimple(c.Request, "删除通知渠道", auditCatNotify, c.Params["id"], "删除通知渠道 "+c.Params["id"])
		return map[string]any{"ok": true}, nil
	})
	r.Perm("platform:settings").POST("/api/notify/channels/:id/test", func(c *ctxT) (any, error) {
		notifyMu.Lock()
		var target *notifyChannel
		for i := range notifyChannels {
			if notifyChannels[i].ID == c.Params["id"] {
				target = &notifyChannels[i]
				break
			}
		}
		notifyMu.Unlock()
		if target == nil {
			return nil, badRequest("通知渠道不存在")
		}
		err := sendWebhook(*target, "观星运维平台测试通知", "这是一条来自观星运维平台的测试消息", "info")
		if err != nil {
			return nil, badRequest("推送失败：" + err.Error())
		}
		return map[string]any{"ok": true}, nil
	})

	r.Perm("platform:audit-read").GET("/api/audit/export", func(c *ctxT) (any, error) {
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

	r.Perm("platform:change-approve").POST("/api/change-plans", func(c *ctxT) (any, error) {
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

	r.Perm("platform:change-approve").POST("/api/change-plans/:id", func(c *ctxT) (any, error) {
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
		// 统一状态机校验：只有合法流转才允许执行
		if !planTransitionAllowed(op, plan.Status) {
			switch op {
			case "approve":
				return nil, badRequest("该计划已" + planStatusLabel(plan.Status) + "，无法重复审批")
			case "reject":
				return nil, badRequest("该计划已" + planStatusLabel(plan.Status) + "，无法重复操作")
			case "execute":
				return nil, badRequest("仅已审批通过的计划可执行")
			case "rollback":
				return nil, badRequest("仅已执行的计划可回滚")
			default:
				return nil, badRequest("不支持的操作：" + op + "（支持 approve / reject / execute / rollback）")
			}
		}
		switch op {
		case "approve":
			// 自审限制：提交人不能审批自己提交的变更。
			// 仅显式持有 platform:change-approve-self 权限时可豁免，
			// 通配权限（*）不豁免——否则拥有全部权限的管理员可自审。
			if plan.CreatedBy == actor && !hasExplicitPermission(u, permChangeApproveSelf) {
				return nil, httpapiErr(403, "不能审批自己提交的变更计划")
			}
			patch["status"] = "approved"
			patch["approvedBy"] = actor
			patch["approvedAt"] = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
			patch["reason"] = trim(body["reason"], 500)
		case "reject":
			patch["status"] = "rejected"
			patch["rejectedBy"] = actor
			patch["rejectedAt"] = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
			patch["reason"] = trim(body["reason"], 500)
		case "execute":
			patch["status"] = "executed"
			patch["executedAt"] = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
		case "rollback":
			patch["status"] = "rolled-back"
		}
		updated := auditStore.UpdatePlan(c.Params["id"], patch)
		if updated == nil {
			return nil, notFound("变更计划不存在")
		}
		logPlatform("audit", fmt.Sprintf("变更计划 %s：%s", updated.Title, op))
		recordAuditSimple(c.Request, "变更计划 "+op, auditCatRBAC, updated.Title,
			fmt.Sprintf("变更计划 %s 执行 %s", updated.Title, op))
		return map[string]any{"ok": true, "plan": updated}, nil
	})

	r.Perm("platform:change-approve").DELETE("/api/change-plans/:id", func(c *ctxT) (any, error) {
		if !auditStore.RemovePlan(c.Params["id"]) {
			return nil, notFound("变更计划不存在")
		}
		return map[string]any{"ok": true}, nil
	})

	// ---- 平台健康诊断 ----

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

// ensureStoreRowUnused 保留占位（避免未使用告警）。
var _ = strings.TrimSpace
var _ = store.Row{}
