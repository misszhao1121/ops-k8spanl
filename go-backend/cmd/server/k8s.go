package main

import (
	"fmt"
	"net/http"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/guanxing/ops/internal/k8s"
)

var (
	k8sStore   *k8s.Store
	k8sClient  *k8s.Client
	k8sExecHub *k8s.ExecHub
)

// initK8s 初始化集群存储与客户端。
func initK8s() {
	k8sStore = k8s.NewStore(cfg.DataDir)
	k8sClient = k8s.NewClient(k8sStore, cfg.Get("K8S_ALLOW_HTTP_CLUSTERS") == "1")
	// 带 client，支持节点终端（需创建调试 Pod）
	k8sExecHub = k8s.NewExecHubWithClient(k8sClient)
}

// handleK8SExecWebSocket 处理 K8S 终端的 WebSocket 升级。
func handleK8SExecWebSocket(w http.ResponseWriter, r *http.Request) bool {
	if r.URL.Path != "/api/k8s/exec" {
		return false
	}
	token := r.URL.Query().Get("t")
	if token == "" {
		http.Error(w, "missing token", http.StatusBadRequest)
		return true
	}
	ticket := k8sExecHub.Take(token)
	if ticket == nil {
		http.Error(w, "invalid or expired ticket", http.StatusUnauthorized)
		return true
	}
	k8sClient.HandleExecWebSocket(w, r, ticket)
	return true
}

// mutationsAllowed 平台是否允许 K8S 写操作。
func mutationsAllowed() bool { return cfg.K8SMutations }

// needConfirm 破坏性操作必须确认。
func needConfirm(body map[string]any, msg string) error {
	if !mutationsAllowed() {
		return httpapiErr(403, "平台当前为只读模式（K8S_ALLOW_MUTATIONS=0），该操作已被阻止")
	}
	if body == nil || body["confirm"] != true {
		return httpapiErr(409, msg)
	}
	return nil
}

// registerK8SRoutes 注册 K8S 路由。
func registerK8SRoutes(r *httpapiRouter) {
	// ---- 集群管理 ----
	r.GET("/api/k8s/clusters", func(c *ctxT) (any, error) {
		list := k8sStore.List()
		views := []any{}
		for i := range list {
			// 老数据可能没有 server 字段，从 kubeconfig 解析并回写
			k8sStore.EnsureServer(&list[i])
			views = append(views, list[i].View())
		}
		return map[string]any{
			"clusters": views, "mutations": mutationsAllowed(),
			"fileImport":    cfg.Get("K8S_ALLOW_FILE_IMPORT") == "1",
			"exportEnabled": cfg.Get("K8S_ALLOW_EXPORT") == "1",
		}, nil
	})

	r.Perm("cluster:write").POST("/api/k8s/clusters", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		name := trim(body["name"], 120)
		kubeconfig := trim(body["kubeconfig"], 200000)
		if name == "" {
			return nil, badRequest("请填写集群名称")
		}
		if kubeconfig == "" {
			return nil, badRequest("请提供 kubeconfig 内容")
		}
		rec := k8s.Cluster{
			ID: makeID("cluster"), Name: name, Kubeconfig: kubeconfig,
			Namespace: trim(body["namespace"], 120),
			Enabled:   true,
			CreatedAt: nowTime().UTC().Format("2006-01-02T15:04:05.000Z"),
			UpdatedAt: nowTime().UTC().Format("2006-01-02T15:04:05.000Z"),
		}
		// 从 kubeconfig 解析 server 与 context
		if info := parseKubeconfigSummary(kubeconfig); info != nil {
			rec.Server = info.Server
			rec.Context = info.Context
		}
		saved := k8sStore.Save(rec)
		logPlatform("k8s", "接入集群 "+name)
		recordAuditSimple(c.Request, "接入 K8S 集群", auditCatK8s, name, "接入集群 "+name)
		// 接入时立即探测一次并写回连接状态（对齐 Node 版：lastCheck/lastError/lastVersion）
		probe := k8sClient.Probe(k8sStore, saved)
		if probe["healthy"] != true {
			logPlatform("k8s", "接入集群连接失败 "+name+"："+fmt.Sprint(probe["lastError"]))
		}
		// 重新读取，确保返回的视图包含刚写入的探测结果
		latest := k8sStore.Find(saved.ID)
		if latest == nil {
			return map[string]any{"ok": true, "cluster": saved.View()}, nil
		}
		return map[string]any{"ok": true, "cluster": latest.View()}, nil
	})

	r.Perm("cluster:write").PATCH("/api/k8s/clusters/:id", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在或已被移除，请重新选择")
		}
		if v, ok := body["name"]; ok {
			rec.Name = trim(v, 120)
		}
		if v, ok := body["context"]; ok {
			rec.Context = trim(v, 120)
		}
		if v, ok := body["namespace"]; ok {
			rec.Namespace = trim(v, 120)
		}
		if v, ok := body["enabled"].(bool); ok {
			rec.Enabled = v
		}
		if v, ok := body["kubeconfig"]; ok && trim(v, 200000) != "" {
			rec.Kubeconfig = trim(v, 200000)
			if info := parseKubeconfigSummary(rec.Kubeconfig); info != nil {
				rec.Server = info.Server
			}
		}
		rec.UpdatedAt = nowTime().UTC().Format("2006-01-02T15:04:05.000Z")
		saved := k8sStore.Save(*rec)
		logPlatform("k8s", "修改集群配置 "+saved.Name)
		recordAuditSimple(c.Request, "修改 K8S 集群配置", auditCatK8s, saved.Name, "修改集群配置 "+saved.Name)
		return map[string]any{"ok": true, "cluster": saved.View()}, nil
	})

	r.Perm("cluster:write").DELETE("/api/k8s/clusters/:id", func(c *ctxT) (any, error) {
		// 移除集群接入会删除平台内保存的 kubeconfig 凭据，
		// 属于不可逆操作，需显式确认（对齐 Node 基线 k8s-api.js:522）
		body, _ := readJSON(c.Request)
		if body == nil || body["confirm"] != true {
			return nil, httpapiErr(409, "请确认移除该集群接入（仅删除平台内保存的凭据，不会影响集群本身）")
		}
		if !k8sStore.Remove(c.Params["id"]) {
			return nil, notFound("集群不存在")
		}
		logPlatform("k8s", "移除集群 "+c.Params["id"])
		recordAuditSimple(c.Request, "移除 K8S 集群", auditCatK8s, c.Params["id"], "移除集群 "+c.Params["id"])
		return map[string]any{"ok": true}, nil
	})

	r.Perm("cluster:read").POST("/api/k8s/clusters/:id/test", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		// 测试结果写回集群记录（lastCheck / lastError / lastVersion），前端「连接状态」列据此展示
		return k8sClient.Probe(k8sStore, *rec), nil
	})

	r.Perm("platform:settings").GET("/api/k8s/clusters/:id/kubeconfig", func(c *ctxT) (any, error) {
		if cfg.Get("K8S_ALLOW_EXPORT") != "1" {
			return nil, httpapiErr(403, "凭据导出未开启。确认需要后在服务端设置 K8S_ALLOW_EXPORT=1（凭据明文保存在 k8s-clusters.json，也可直接到服务器上取回）。")
		}
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		return map[string]any{"name": rec.Name, "context": rec.Context, "kubeconfig": rec.Kubeconfig}, nil
	})

	// ---- 集群总览 ----
	r.GET("/api/k8s/clusters/:id/summary", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		out, err := k8sClient.Summary(*rec)
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		return out, nil
	})

	// ---- 资源列表 ----
	r.GET("/api/k8s/clusters/:id/resources", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		rows, meta, err := k8sClient.Resources(*rec, queryStr(c, "kind"), queryStr(c, "namespace"), queryStr(c, "field"), queryInt(c, "limit", 500))
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		if meta == nil {
			meta = &k8s.ResourceMeta{}
		}
		// 与 Node 版一致：元信息在顶层，与 rows 平级
		out := map[string]any{
			"rows": rows, "total": meta.Total,
			"kind": meta.Kind, "resource": meta.Resource,
			"group": meta.Group, "version": meta.Version,
			"namespaced": meta.Namespaced, "verbs": meta.Verbs,
			"namespace": meta.Namespace,
			"remaining": meta.Remaining, "continueToken": meta.ContinueToken,
			"metricsAvailable": meta.MetricsAvailable,
			"serverTime":       meta.ServerTime,
			"cachedAt":         meta.CachedAt,
			"stale":            meta.Stale,
		}
		return out, nil
	})

	// ---- 集群事件 ----
	r.GET("/api/k8s/clusters/:id/events", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		events, err := k8sClient.Events(*rec, queryStr(c, "namespace"), queryStr(c, "involvedName"), queryInt(c, "limit", 300))
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		warnings := 0
		for _, e := range events {
			if fmt.Sprint(e["type"]) == "Warning" {
				warnings++
			}
		}
		return map[string]any{"events": events, "total": len(events), "warnings": warnings}, nil
	})

	// ---- 跨集群统一搜索 ----
	r.GET("/api/k8s/search", func(c *ctxT) (any, error) {
		q := c.Request.URL.Query()
		keyword := trim(q.Get("q"), 120)
		kinds := []string{}
		if ks := trim(q.Get("kinds"), 300); ks != "" {
			for _, s := range strings.Split(ks, ",") {
				if t := strings.TrimSpace(s); t != "" {
					kinds = append(kinds, t)
				}
			}
		}
		ns := trim(q.Get("namespace"), 120)
		limit := queryInt(c, "limit", 50)
		out, err := k8sClient.SearchAcrossClusters(nil, keyword, kinds, ns, limit)
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		return out, nil
	})

	// ---- 缓存状态与刷新（Go 版无内存缓存，保持契约兼容）----
	r.GET("/api/k8s/cache", func(c *ctxT) (any, error) {
		out := k8s.CacheStats()
		cl := []map[string]any{}
		for _, c := range k8sStore.List() {
			cl = append(cl, map[string]any{"id": c.ID, "name": c.Name, "server": c.Server})
		}
		ttl := 60000
		out["clusters"] = cl
		out["ttl"] = ttl
		return out, nil
	})
	r.Perm("cluster:read").POST("/api/k8s/cache/refresh", func(c *ctxT) (any, error) {
		clusterID := trim(c.Request.URL.Query().Get("cluster"), 60)
		if clusterID != "" && k8sStore.Find(clusterID) == nil {
			return nil, notFound("集群不存在")
		}
		out, err := k8sClient.RefreshCache(clusterID)
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		logPlatform("k8s", fmt.Sprintf("缓存同步完成：刷新 %v 项，失败 %v 项", out["refreshed"], out["failed"]))
		return out, nil
	})

	// ---- 调试容器（ephemeral containers）----
	r.Perm("k8s:core:pods:*").POST("/api/k8s/clusters/:id/pods/ephemeral", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		if err := needConfirm(body, "注入调试容器属于写操作，请勾选确认后重试"); err != nil {
			return nil, err
		}
		strs := func(v any) []string {
			out := []string{}
			if arr, ok := v.([]any); ok {
				for _, x := range arr {
					s := trim(x, 200)
					if s != "" {
						out = append(out, s)
					}
				}
			}
			return out
		}
		stdin := true
		if v, ok := body["stdin"].(bool); ok {
			stdin = v
		}
		tty, _ := body["tty"].(bool)
		out, err := k8sClient.InjectEphemeral(*rec, trim(body["namespace"], 120), trim(body["pod"], 200),
			trim(body["image"], 200), trim(body["name"], 60), strs(body["command"]), strs(body["target"]), stdin, tty)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		logPlatform("k8s", fmt.Sprintf("注入调试容器 %v → %v", body["pod"], body["name"]))
		return out, nil
	})
	r.GET("/api/k8s/clusters/:id/pods/ephemeral", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		out, err := k8sClient.ListEphemeral(*rec, queryStr(c, "namespace"), queryStr(c, "pod"))
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		return out, nil
	})

	// ---- 批量标签/注解编辑 ----
	r.Perm("k8s:core:pods:*").POST("/api/k8s/clusters/:id/batch-meta", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		mode := trim(body["mode"], 20)
		if mode != "label" && mode != "annotate" {
			return nil, badRequest("mode 需为 label 或 annotate")
		}
		items, _ := body["items"].([]any)
		patchMap, _ := body["patch"].(map[string]any)
		removeAny, _ := body["remove"].([]any)
		remove := []string{}
		for _, r := range removeAny {
			if s := trim(r, 120); s != "" {
				remove = append(remove, s)
			}
		}
		out, err := k8sClient.BatchMeta(*rec, mode, items, patchMap, remove)
		if err != nil {
			return nil, badRequest(err.Error())
		}
		logPlatform("k8s", fmt.Sprintf("批量更新 %s：%v/%v 成功", mode, out["succeeded"], out["total"]))
		return out, nil
	})

	// ---- 克隆工作负载 ----
	r.Perm("cluster:write").POST("/api/k8s/clusters/:id/clone", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		if err := needConfirm(body, "克隆资源属于写操作，请勾选确认后重试"); err != nil {
			return nil, err
		}
		kind := trim(body["kind"], 60)
		name := trim(body["name"], 200)
		newName := trim(body["newName"], 120)
		ns := trim(body["namespace"], 120)
		var replicas *int
		if v, ok := body["replicas"].(float64); ok {
			r := int(v)
			replicas = &r
		}
		stripLabels := true
		if v, ok := body["stripLabels"].(bool); ok {
			stripLabels = v
		}
		out, err := k8sClient.CloneResource(*rec, kind, name, ns, newName, replicas, stripLabels)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		logPlatform("k8s", fmt.Sprintf("克隆 %s %s → %s", kind, name, newName))
		return out, nil
	})

	// ---- 关联资源批量保存 ----
	r.Perm("k8s:core:configmaps:*").POST("/api/k8s/clusters/:id/related-save", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		if err := needConfirm(body, "保存关联资源属于写操作，请勾选确认后重试"); err != nil {
			return nil, err
		}
		items, _ := body["items"].([]any)
		out, err := k8sClient.RelatedSave(*rec, items)
		if err != nil {
			return nil, badRequest(err.Error())
		}
		logPlatform("k8s", fmt.Sprintf("保存关联资源：%v/%v 成功", out["succeeded"], out["total"]))
		return out, nil
	})

	// ---- 跨资源搜索 ----
	r.GET("/api/k8s/clusters/:id/search", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		keyword := queryStr(c, "q")
		if strings.TrimSpace(keyword) == "" {
			return nil, badRequest("请输入搜索关键字")
		}
		out, err := k8sClient.Search(*rec, keyword, queryInt(c, "limit", 300))
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		return out, nil
	})

	// ---- 关联资源（ConfigMap / Secret / Service / PVC）----
	r.GET("/api/k8s/clusters/:id/related", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		kind := queryStr(c, "kind")
		if kind == "" {
			kind = "deployments"
		}
		name := queryStr(c, "name")
		if name == "" {
			return nil, badRequest("缺少 name 参数")
		}
		ns := queryStr(c, "namespace")
		if ns == "" {
			ns = rec.Namespace
		}
		if ns == "" {
			ns = "default"
		}
		out, err := k8sClient.Related(*rec, kind, ns, name)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		return out, nil
	})

	// ---- 资源详情（含关联对象与事件）----
	r.GET("/api/k8s/clusters/:id/describe", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		kind := queryStr(c, "kind")
		name := queryStr(c, "name")
		if kind == "" || name == "" {
			return nil, badRequest("缺少 kind 或 name 参数")
		}
		ns := queryStr(c, "namespace")
		if ns == "" {
			ns = c.Request.URL.Query().Get("namespace")
		}
		out, err := k8sClient.Describe(*rec, kind, ns, name)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		return out, nil
	})

	// ---- 项目（命名空间）聚合概览：KubeSphere 风格「项目视图」 ----
	r.GET("/api/k8s/clusters/:id/project", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		ns := queryStr(c, "namespace")
		if ns == "" {
			return nil, badRequest("缺少 namespace 参数")
		}
		out, err := k8sClient.ProjectSummary(*rec, ns)
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		return out, nil
	})

	// ---- 资源拓扑：节点 → Pod → Service → Ingress ----
	r.GET("/api/k8s/clusters/:id/topology", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		out, err := k8sClient.Topology(*rec, queryStr(c, "namespace"))
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		return out, nil
	})

	// ---- 集群资源用量（metrics.k8s.io）----
	r.GET("/api/k8s/clusters/:id/metrics", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		out, err := k8sClient.Metrics(*rec)
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		return out, nil
	})

	// ---- 探测容器可用 shell ----
	r.GET("/api/k8s/clusters/:id/shells", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		ns := queryStr(c, "namespace")
		if ns == "" {
			ns = rec.Namespace
		}
		if ns == "" {
			ns = "default"
		}
		podName := queryStr(c, "pod")
		container := queryStr(c, "container")
		if podName == "" {
			return nil, badRequest("缺少 pod 参数")
		}
		shells, probed := k8sClient.ProbeShells(*rec, ns, podName, container)
		return map[string]any{
			"namespace": ns, "pod": podName, "container": container,
			"shells": shells, "probed": probed,
			"fallback": k8s.DefaultShells, "tty": true,
		}, nil
	})

	// ---- 子资源读取（status/scale 等）----
	r.GET("/api/k8s/clusters/:id/subresource", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		sub := queryStr(c, "sub")
		if sub == "" {
			sub = "status"
		}
		kind := queryStr(c, "kind")
		name := queryStr(c, "name")
		if kind == "" || name == "" {
			return nil, badRequest("缺少 kind 或 name 参数")
		}
		ns := queryStr(c, "namespace")
		if ns == "" {
			ns = rec.Namespace
		}
		if ns == "" {
			ns = "default"
		}
		out, err := k8sClient.Subresource(*rec, kind, ns, name, sub)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		return out, nil
	})

	// ---- CRD 列表 ----
	r.GET("/api/k8s/clusters/:id/crds", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		crds, err := k8sClient.CRDs(*rec)
		if err != nil {
			// 与 Node 版一致：读取失败时返回空列表 + error 说明
			return map[string]any{"error": err.Error(), "crds": []any{}}, nil
		}
		return map[string]any{"error": "", "crds": crds}, nil
	})

	// ---- 工作负载操作（scale/restart/delete/…）----
	r.Perm("k8s:apps:deployments:*").POST("/api/k8s/clusters/:id/action", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		action := strings.ToLower(trim(body["action"], 40))
		if action == "" {
			return nil, badRequest("缺少 action")
		}
		safeActions := []string{"scale", "restart", "suspend", "pause", "rollback", "revisions", "cordon", "uncordon", "label", "annotate", "image"}
		riskyActions := []string{"drain", "delete", "evict", "create"}
		if contains(safeActions, action) {
			if !mutationsAllowed() {
				return nil, httpapiErr(403, "平台当前为只读模式（K8S_ALLOW_MUTATIONS=0），该操作已被阻止")
			}
		} else if contains(riskyActions, action) {
			if err := needConfirm(body, action+" 属于破坏性操作，请勾选确认后重试"); err != nil {
				return nil, err
			}
		} else {
			return nil, badRequest("不支持的操作：" + action)
		}
		out, err := k8sClient.Action(*rec, action, body)
		if err != nil {
			auditK8s(c.Request, "K8S 操作 "+action, trim(body["name"], 200), trim(body["namespace"], 120), rec.ID, true)
			return nil, httpapiErr(400, err.Error())
		}
		logPlatform("k8s", fmt.Sprintf("%s %v", action, body["name"]))
		auditK8s(c.Request, "K8S 操作 "+action, trim(body["name"], 200), trim(body["namespace"], 120), rec.ID, false)
		return out, nil
	})

	// ---- 资源对象读写 ----
	r.GET("/api/k8s/clusters/:id/object", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		kind := queryStr(c, "kind")
		if kind == "" {
			kind = "pods"
		}
		name := queryStr(c, "name")
		if name == "" {
			return nil, badRequest("缺少 name 参数")
		}
		ns := queryStr(c, "namespace")
		obj, err := k8sClient.GetObject(*rec, kind, ns, name)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		info, _, ierr := k8sClient.ResolveKind(*rec, kind)
		res := map[string]any{"object": obj, "yaml": k8s.ToYAML(obj)}
		if ierr == nil {
			res["kind"] = info.Kind
			res["resource"] = info.Resource
			res["group"] = info.Group
			res["version"] = info.Version
			res["namespaced"] = info.Namespaced
		}
		return res, nil
	})

	r.Perm("k8s:core:configmaps:*").PUT("/api/k8s/clusters/:id/object", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		if err := needConfirm(body, "更新资源属于写操作，请勾选确认后重试"); err != nil {
			return nil, err
		}
		yamlText := trim(body["yaml"], 500000)
		if yamlText == "" {
			return nil, badRequest("缺少 yaml 内容")
		}
		out, err := k8sClient.UpdateObject(*rec, yamlText, trim(body["namespace"], 120))
		if err != nil {
			auditK8s(c.Request, "更新 K8S 资源", "YAML 清单", trim(body["namespace"], 120), rec.ID, true)
			return nil, httpapiErr(400, err.Error())
		}
		logPlatform("k8s", "更新集群资源")
		auditK8s(c.Request, "更新 K8S 资源", "YAML 清单", trim(body["namespace"], 120), rec.ID, false)
		return out, nil
	})

	// ---- 局部修改对象（PATCH，支持 merge / strategic-merge / json-patch）----
	r.Perm("k8s:core:configmaps:*").PATCH("/api/k8s/clusters/:id/object", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		if err := needConfirm(body, "该操作会修改集群对象，请勾选确认后重试"); err != nil {
			return nil, err
		}
		kind := trim(body["kind"], 60)
		if kind == "" {
			kind = "pods"
		}
		name := trim(body["name"], 200)
		if name == "" {
			return nil, badRequest("缺少资源名称")
		}
		patch := body["patch"]
		if patch == nil {
			patch = body["object"]
		}
		if patch == nil {
			return nil, badRequest("缺少 patch 内容")
		}
		ct := trim(body["contentType"], 120)
		if ct == "" {
			ct = "application/merge-patch+json"
		}
		out, err := k8sClient.PatchObject(*rec, kind, trim(body["namespace"], 120), name,
			trim(body["subresource"], 60), patch, ct)
		if err != nil {
			auditK8s(c.Request, "修改 K8S 资源", kind+"/"+name, trim(body["namespace"], 120), rec.ID, true)
			return nil, httpapiErr(400, err.Error())
		}
		logPlatform("k8s", fmt.Sprintf("修改 %s %s/%s", kind, trim(body["namespace"], 120), name))
		auditK8s(c.Request, "修改 K8S 资源", kind+"/"+name, trim(body["namespace"], 120), rec.ID, false)
		return out, nil
	})

	// ---- 同步 Service（创建或更新，供工作负载编辑器「暴露方式」使用）----
	r.Perm("k8s:core:services:*").POST("/api/k8s/clusters/:id/service-sync", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		if err := needConfirm(body, "创建或修改 Service 会影响集群流量，请勾选确认后重试"); err != nil {
			return nil, err
		}
		out, err := k8sClient.SyncService(*rec, body)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		logPlatform("k8s", fmt.Sprintf("同步 Service %v（%v）", body["name"], body["mode"]))
		return out, nil
	})

	r.Perm("k8s:core:configmaps:*").DELETE("/api/k8s/clusters/:id/object", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			body = map[string]any{}
		}
		if err := needConfirm(body, "删除资源属于破坏性操作，请勾选确认后重试"); err != nil {
			return nil, err
		}
		kind := queryStr(c, "kind")
		name := queryStr(c, "name")
		if kind == "" || name == "" {
			return nil, badRequest("缺少 kind 或 name 参数")
		}
		out, err := k8sClient.DeleteObject(*rec, kind, queryStr(c, "namespace"), name, queryStr(c, "propagation"))
		if err != nil {
			auditK8s(c.Request, "删除 K8S 资源", kind+"/"+name, queryStr(c, "namespace"), rec.ID, true)
			return nil, httpapiErr(400, err.Error())
		}
		logPlatform("k8s", fmt.Sprintf("删除资源 %s/%s", kind, name))
		auditK8s(c.Request, "删除 K8S 资源", kind+"/"+name, queryStr(c, "namespace"), rec.ID, false)
		return out, nil
	})

	// ---- Pod 日志 ----
	r.GET("/api/k8s/clusters/:id/logs", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		pod := queryStr(c, "pod")
		if pod == "" {
			return nil, badRequest("缺少 pod 参数")
		}
		prev := queryStr(c, "previous") == "1"
		tail := queryInt(c, "tail", 500)
		text, err := k8sClient.PodLogs(*rec, queryStr(c, "namespace"), pod, queryStr(c, "container"), tail, prev)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		// 与 Node 版一致：pod/namespace/container/lines/bytes/truncated/text
		lines := strings.Split(text, "\n")
		if len(lines) > 0 && lines[len(lines)-1] == "" {
			lines = lines[:len(lines)-1]
		}
		return map[string]any{
			"pod": pod, "namespace": queryStr(c, "namespace"),
			"container": queryStr(c, "container"),
			"lines":     len(lines),
			"bytes":     len(text),
			"truncated": len(lines) >= tail,
			"text":      text,
		}, nil
	})

	// ---- YAML 应用 ----
	r.Perm("k8s:apps:deployments:*").POST("/api/k8s/clusters/:id/apply", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		if err := needConfirm(body, "应用 YAML 属于写操作，请勾选确认后重试"); err != nil {
			return nil, err
		}
		yamlText := trim(body["yaml"], 500000)
		if yamlText == "" {
			return nil, badRequest("缺少 yaml 内容")
		}
		dryRun := body["dryRun"] == true
		out, err := k8sClient.ApplyYAML(*rec, yamlText, trim(body["namespace"], 120), dryRun)
		if err != nil {
			auditK8s(c.Request, "应用 K8S YAML", "YAML 清单", trim(body["namespace"], 120), rec.ID, true)
			return nil, httpapiErr(400, err.Error())
		}
		logPlatform("k8s", fmt.Sprintf("应用 YAML（%d 项）", out["count"]))
		auditK8s(c.Request, "应用 K8S YAML", "YAML 清单", trim(body["namespace"], 120), rec.ID, false)
		return out, nil
	})

	// ---- 原始请求（apiserver 直连）----
	r.Perm("k8s:core:pods:*").POST("/api/k8s/clusters/:id/raw", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		if err := needConfirm(body, "原始请求会直接修改集群资源，请勾选确认后重试"); err != nil {
			return nil, err
		}
		path := trim(body["path"], 1000)
		if path == "" {
			return nil, badRequest("缺少 path")
		}
		method := strings.ToUpper(trim(body["method"], 10))
		if method == "" {
			method = "GET"
		}
		out, err := k8sClient.RawRequest(*rec, path, method, trim(body["body"], 500000), trim(body["contentType"], 100))
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		return out, nil
	})

	// ---- discovery（资源类型列表）----
	r.GET("/api/k8s/clusters/:id/discovery", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		out, err := k8sClient.Discovery(*rec)
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		return out, nil
	})

	// ---- 终端 exec（票据 + WebSocket）----
	r.Perm("k8s:core:pods/exec:create").POST("/api/k8s/clusters/:id/exec-ticket", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		pod := trim(body["pod"], 200)
		node := trim(body["node"], 200)
		if pod == "" && node == "" {
			return nil, badRequest("缺少 pod 或 node 参数")
		}
		ns := trim(body["namespace"], 120)
		if ns == "" {
			ns = rec.Namespace
		}
		if ns == "" {
			ns = "default"
		}
		container := trim(body["container"], 200)
		shell := trim(body["shell"], 100)
		if shell == "" {
			shell = "/bin/sh"
		}
		cols := body["cols"]
		rows := body["rows"]
		cInt, _ := cols.(float64)
		rInt, _ := rows.(float64)
		tty := true
		if v, ok := body["tty"].(bool); ok {
			tty = v
		}
		kind := "pod"
		if node != "" {
			kind = "node"
		}
		// 节点模式会创建一次性特权调试 Pod（挂载宿主机根目录）并等待就绪
		nodeCfg := k8s.NodeDebugConfig{
			Namespace: cfg.Get("K8S_NODE_DEBUG_NAMESPACE"),
			Image:     cfg.Get("K8S_NODE_DEBUG_IMAGE"),
		}
		ticket, err := k8sExecHub.Issue(*rec, kind, ns, pod, container, shell, node, tty, int(cInt), int(rInt), nodeCfg)
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		logPlatform("k8s", fmt.Sprintf("签发终端票据 %s/%s", kind, pod))
		out := map[string]any{
			"token": ticket.Token, "type": ticket.Type,
			"namespace": ticket.Namespace, "pod": ticket.Pod,
			"container": ticket.Container, "shell": ticket.Shell,
			"command": strings.Join(ticket.Command, " "),
			"tty":     ticket.TTY, "cols": ticket.Cols, "rows": ticket.Rows,
			"clusterId": rec.ID,
		}
		if kind == "node" {
			out["nodeName"] = ticket.NodeName
			// 节点模式实际 exec 的是调试 Pod 的 debug 容器（chroot /host）
			out["namespace"] = ticket.Namespace
			out["pod"] = ticket.Pod
			out["container"] = ticket.Container
			out["command"] = strings.Join(ticket.Command, " ")
		}
		return out, nil
	})

	// ---- 容器文件管理 ----
	r.GET("/api/k8s/clusters/:id/files", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		pod := queryStr(c, "pod")
		if pod == "" {
			return nil, badRequest("缺少 pod 参数")
		}
		ns := queryStr(c, "namespace")
		if ns == "" {
			ns = rec.Namespace
		}
		if ns == "" {
			ns = "default"
		}
		container := queryStr(c, "container")
		dir := queryStr(c, "path")
		if dir == "" {
			dir = "/"
		}
		entries, err := k8sClient.ListContainerFiles(*rec, ns, pod, container, dir)
		if err != nil {
			if strings.Contains(err.Error(), "目录不存在") {
				return nil, notFound(err.Error())
			}
			return nil, httpapiErr(502, err.Error())
		}
		logPlatform("k8s", fmt.Sprintf("浏览容器文件 %s/%s/%s:%s（%d 项）", ns, pod, container, dir, len(entries)))
		return map[string]any{
			"namespace": ns, "pod": pod, "container": container,
			"path": dir, "entries": entries, "total": len(entries),
		}, nil
	})

	r.GET("/api/k8s/clusters/:id/files/content", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		pod := queryStr(c, "pod")
		path := queryStr(c, "path")
		if pod == "" || path == "" {
			return nil, badRequest("缺少 pod 或 path 参数")
		}
		ns := queryStr(c, "namespace")
		if ns == "" {
			ns = rec.Namespace
		}
		if ns == "" {
			ns = "default"
		}
		content, size, err := k8sClient.ReadContainerFile(*rec, ns, pod, queryStr(c, "container"), path)
		if err != nil {
			if strings.Contains(err.Error(), "文件不存在") {
				return nil, notFound(err.Error())
			}
			return nil, httpapiErr(502, err.Error())
		}
		return map[string]any{
			"namespace": ns, "pod": pod, "path": path,
			"content": content, "size": size, "encoding": "base64",
		}, nil
	})

	r.Perm("k8s:core:configmaps:*").PUT("/api/k8s/clusters/:id/files/content", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		if err := needConfirm(body, "写入容器文件属于写操作，请勾选确认后重试"); err != nil {
			return nil, err
		}
		pod := trim(body["pod"], 200)
		path := trim(body["path"], 1000)
		content := trim(body["content"], 10000000)
		if pod == "" || path == "" {
			return nil, badRequest("缺少 pod 或 path")
		}
		ns := trim(body["namespace"], 120)
		if ns == "" {
			ns = rec.Namespace
		}
		if ns == "" {
			ns = "default"
		}
		if err := k8sClient.WriteContainerFile(*rec, ns, pod, trim(body["container"], 200), path, content); err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		logPlatform("k8s", fmt.Sprintf("写入容器文件 %s/%s:%s", ns, pod, path))
		return map[string]any{"ok": true, "path": path}, nil
	})

	r.Perm("k8s:core:configmaps:*").POST("/api/k8s/clusters/:id/files/op", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		if err := needConfirm(body, "文件操作会修改容器内容，请勾选确认后重试"); err != nil {
			return nil, err
		}
		pod := trim(body["pod"], 200)
		op := trim(body["op"], 40)
		path := trim(body["path"], 1000)
		if pod == "" || op == "" || path == "" {
			return nil, badRequest("缺少 pod、op 或 path")
		}
		ns := trim(body["namespace"], 120)
		if ns == "" {
			ns = rec.Namespace
		}
		if ns == "" {
			ns = "default"
		}
		out, err := k8sClient.ContainerFileOp(*rec, ns, pod, trim(body["container"], 200), op, path, trim(body["dest"], 1000))
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		logPlatform("k8s", fmt.Sprintf("容器文件操作 %s %s/%s:%s", op, ns, pod, path))
		return out, nil
	})

	// ---- contexts（可用上下文）----
	r.GET("/api/k8s/clusters/:id/contexts", func(c *ctxT) (any, error) {
		rec := k8sStore.Find(c.Params["id"])
		if rec == nil {
			return nil, notFound("集群不存在")
		}
		info, err := k8sClient.KubeconfigInfo(*rec)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		return map[string]any{"contexts": info.Contexts, "current": info.CurrentContext}, nil
	})
}

// contains 判断切片是否包含元素。
func contains(list []string, want string) bool {
	for _, s := range list {
		if s == want {
			return true
		}
	}
	return false
}

// KubeconfigSummary 是 kubeconfig 的摘要信息。
type KubeconfigSummary struct {
	Server  string
	Context string
}

// parseKubeconfigSummary 从 kubeconfig 文本解析 server 与 current-context。
// kubeconfig 通常是 YAML（Rancher 生成），用 yaml.v3 解析。
func parseKubeconfigSummary(kubeconfig string) *KubeconfigSummary {
	var doc map[string]any
	if err := yaml.Unmarshal([]byte(kubeconfig), &doc); err != nil {
		return nil
	}
	out := &KubeconfigSummary{}
	if ctx, ok := doc["current-context"].(string); ok {
		out.Context = ctx
	}
	if clusters, ok := doc["clusters"].([]any); ok {
		for _, c := range clusters {
			cm, ok := c.(map[string]any)
			if !ok {
				continue
			}
			inner, ok := cm["cluster"].(map[string]any)
			if !ok {
				continue
			}
			if s, ok := inner["server"].(string); ok && out.Server == "" {
				out.Server = s
			}
		}
	}
	return out
}
