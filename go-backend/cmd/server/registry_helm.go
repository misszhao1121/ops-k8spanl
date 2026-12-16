package main

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/guanxing/ops/internal/helm"
	"github.com/guanxing/ops/internal/registry"
)

var (
	registryStore *registry.Store
	helmStore     *helm.Store
)

// initRegistryHelm 初始化镜像仓库与 Helm 存储。
func initRegistryHelm() {
	registryStore = registry.NewStore(cfg.DataDir)
	helmStore = helm.NewStore(cfg.DataDir)
}

// registerRegistryRoutes 注册镜像仓库路由。
func registerRegistryRoutes(r *httpapiRouter) {
	r.GET("/api/registry/registries", func(c *ctxT) (any, error) {
		return map[string]any{"registries": registryStore.ListPublic()}, nil
	})

	r.POST("/api/registry/registries", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		name := trim(body["name"], 80)
		rawURL := trim(body["url"], 300)
		if name == "" {
			return nil, badRequest("请填写仓库名称")
		}
		if rawURL == "" {
			return nil, badRequest("请填写仓库地址")
		}
		rec, err := registryStore.Add(registry.Conn{
			Name: name, URL: rawURL,
			Username: trim(body["username"], 120), Password: trim(body["password"], 200),
			Insecure: boolOf(body["insecure"]), TLSInsecure: boolOf(body["tlsInsecure"]),
			DefaultRegistry: trim(body["defaultRegistry"], 200), Remark: trim(body["remark"], 300),
		})
		if err != nil {
			return nil, httpapiErr(409, err.Error())
		}
		logPlatform("registry", fmt.Sprintf("新增镜像仓库连接 %s（%s）", name, rawURL))
		return map[string]any{"ok": true, "registry": rec.Public()}, nil
	})

	r.PUT("/api/registry/registries/:id", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		rec, err := registryStore.Update(c.Params["id"], body)
		if err != nil {
			return nil, notFound(err.Error())
		}
		logPlatform("registry", "修改镜像仓库连接 "+rec.Name)
		return map[string]any{"ok": true, "registry": rec.Public()}, nil
	})

	r.DELETE("/api/registry/registries/:id", func(c *ctxT) (any, error) {
		if !registryStore.Remove(c.Params["id"]) {
			return nil, notFound("仓库连接不存在")
		}
		logPlatform("registry", "删除镜像仓库连接 "+c.Params["id"])
		return map[string]any{"ok": true}, nil
	})

	r.POST("/api/registry/registries/:id/test", func(c *ctxT) (any, error) {
		conn := registryStore.Find(c.Params["id"])
		if conn == nil {
			return nil, notFound("仓库连接不存在")
		}
		client, err := registry.New(*conn)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		ping, err := client.Ping()
		if err != nil {
			return nil, httpapiErr(502, "连接失败："+err.Error())
		}
		repos := []string{}
		if cat, err := client.Catalog(20, ""); err == nil {
			repos = cat["repositories"].([]string)
		}
		return map[string]any{"ok": true, "ping": ping, "repositories": repos, "count": len(repos)}, nil
	})

	r.GET("/api/registry/registries/:id/repos", func(c *ctxT) (any, error) {
		conn := registryStore.Find(c.Params["id"])
		if conn == nil {
			return nil, notFound("仓库连接不存在")
		}
		client, err := registry.New(*conn)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		cat, err := client.Catalog(int(queryInt(c, "n", 100)), queryStr(c, "last"))
		if err != nil {
			// 无列举权限（Harbor 的 pull-only 机器人常见）：降级为空列表 + 提示
			if re, ok := err.(*registry.Error); ok && re.Status == 401 {
				return map[string]any{
					"registry": conn.Name, "repositories": []string{}, "next": "", "listable": false,
					"hint": "当前账号没有「列举仓库目录」权限（Harbor 的 pull-only 机器人常见）。可在下方直接输入仓库路径查看标签与下载镜像。",
				}, nil
			}
			return nil, httpapiErr(502, err.Error())
		}
		repos, _ := cat["repositories"].([]string)
		return map[string]any{
			"registry": conn.Name, "repositories": repos, "next": "", "listable": true, "hint": "",
		}, nil
	})

	r.GET("/api/registry/registries/:id/search", func(c *ctxT) (any, error) {
		conn := registryStore.Find(c.Params["id"])
		if conn == nil {
			return nil, notFound("仓库连接不存在")
		}
		q := strings.TrimSpace(queryStr(c, "q"))
		if q == "" {
			return nil, badRequest("请输入搜索关键字")
		}
		client, err := registry.New(*conn)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		limit := queryInt(c, "limit", 50)
		if limit > 200 {
			limit = 200
		}
		kw := strings.ToLower(q)
		results := []map[string]any{}
		seen := map[string]bool{}

		// ① Harbor Search API
		if list, err := client.HarborSearch(q, limit); err == nil {
			for _, item := range list {
				name := fmt.Sprint(item["name"])
				if name == "" || seen[name] {
					continue
				}
				seen[name] = true
				results = append(results, item)
			}
		}
		// ② catalog 本地过滤（覆盖 search 未命中的情况）
		if len(results) < limit {
			if cat, err := client.Catalog(limit*4, ""); err == nil {
				repos, _ := cat["repositories"].([]string)
				for _, repo := range repos {
					if seen[repo] || !strings.Contains(strings.ToLower(repo), kw) {
						continue
					}
					seen[repo] = true
					results = append(results, map[string]any{
						"name": repo, "project": strings.SplitN(repo, "/", 2)[0],
						"tags": []string{}, "pullCount": nil, "artifactCount": nil, "from": "list",
					})
				}
			}
		}
		// ③ 补标签：只给前 N 个仓库取标签（每个仓库要单独换 scope token，较慢）
		labelLimit := 12
		if len(results) < labelLimit {
			labelLimit = len(results)
		}
		for i := 0; i < labelLimit; i++ {
			if tags, ok := results[i]["tags"].([]string); ok && len(tags) > 0 {
				continue
			}
			name := fmt.Sprint(results[i]["name"])
			if t, err := client.Tags(name, 50, ""); err == nil {
				if list, ok := t["tags"].([]string); ok {
					results[i]["tags"] = list
				}
			}
		}
		// ④ 关键字含 '/' 时按完整仓库路径直接尝试
		if strings.Contains(q, "/") && !seen[q] {
			if t, err := client.Tags(q, 50, ""); err == nil {
				if list, ok := t["tags"].([]string); ok {
					results = append([]map[string]any{{
						"name": q, "project": strings.SplitN(q, "/", 2)[0],
						"tags": list, "pullCount": nil, "artifactCount": nil, "from": "direct-path",
					}}, results...)
				}
			}
		}
		return map[string]any{
			"registry": conn.Name, "query": q, "source": "mixed",
			"repositories": results, "total": len(results),
		}, nil
	})

	r.GET("/api/registry/registries/:id/tags", func(c *ctxT) (any, error) {
		conn := registryStore.Find(c.Params["id"])
		if conn == nil {
			return nil, notFound("仓库连接不存在")
		}
		repo := queryStr(c, "repo")
		if repo == "" {
			return nil, badRequest("缺少 repo 参数")
		}
		client, err := registry.New(*conn)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		res, err := client.Tags(repo, int(queryInt(c, "n", 100)), queryStr(c, "last"))
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		return res, nil
	})

	r.GET("/api/registry/registries/:id/manifest", func(c *ctxT) (any, error) {
		conn := registryStore.Find(c.Params["id"])
		if conn == nil {
			return nil, notFound("仓库连接不存在")
		}
		repo := queryStr(c, "repo")
		ref := queryStr(c, "tag")
		if ref == "" {
			ref = queryStr(c, "reference")
		}
		if repo == "" || ref == "" {
			return nil, badRequest("缺少 repo 或 tag 参数")
		}
		client, err := registry.New(*conn)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		res, err := client.Manifest(repo, ref)
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		return res, nil
	})

	r.GET("/api/registry/registries/:id/pull", func(c *ctxT) (any, error) {
		conn := registryStore.Find(c.Params["id"])
		if conn == nil {
			return nil, notFound("仓库连接不存在")
		}
		repo := queryStr(c, "repo")
		ref := queryStr(c, "reference")
		if repo == "" || ref == "" {
			return nil, badRequest("缺少 repo 或 reference 参数")
		}
		client, err := registry.New(*conn)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		res, err := client.Pull(repo, ref)
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		return res, nil
	})
}

// registerHelmRoutes 注册 Helm 路由。
func registerHelmRoutes(r *httpapiRouter) {
	r.GET("/api/helm/repos", func(c *ctxT) (any, error) {
		return map[string]any{"repos": helmStore.ListRepos()}, nil
	})

	r.POST("/api/helm/repos", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		name := trim(body["name"], 80)
		rawURL := trim(body["url"], 300)
		if name == "" {
			return nil, badRequest("请填写仓库名称")
		}
		if !strings.HasPrefix(rawURL, "http://") && !strings.HasPrefix(rawURL, "https://") {
			return nil, badRequest("仓库地址需以 http:// 或 https:// 开头")
		}
		rec, err := helmStore.AddRepo(name, rawURL, trim(body["username"], 80), trim(body["password"], 200))
		if err != nil {
			return nil, httpapiErr(409, err.Error())
		}
		logPlatform("helm", fmt.Sprintf("添加 Chart 仓库：%s（%s）", name, rawURL))
		return map[string]any{"ok": true, "repo": map[string]any{"id": rec.ID, "name": rec.Name, "url": rec.URL}}, nil
	})

	r.DELETE("/api/helm/repos/:id", func(c *ctxT) (any, error) {
		repo := helmStore.FindRepo(c.Params["id"])
		if repo == nil {
			return nil, notFound("仓库不存在")
		}
		helmStore.RemoveRepo(c.Params["id"])
		logPlatform("helm", "删除 Chart 仓库："+repo.Name)
		return map[string]any{"ok": true}, nil
	})

	r.POST("/api/helm/repos/:id/sync", func(c *ctxT) (any, error) {
		repo := helmStore.FindRepo(c.Params["id"])
		if repo == nil {
			return nil, notFound("仓库不存在")
		}
		idx, err := helm.FetchIndex(*repo)
		if err != nil {
			repo.LastError = trim(err.Error(), 200)
			helmStore.SaveRepo(*repo)
			return nil, httpapiErr(502, "同步失败："+err.Error())
		}
		repo.ChartCount = idx.Count
		repo.LastSyncAt = helm.NowISO()
		repo.LastError = ""
		helmStore.SaveRepo(*repo)
		logPlatform("helm", fmt.Sprintf("同步 Chart 仓库 %s：%d 个 Chart", repo.Name, idx.Count))
		return map[string]any{"ok": true, "count": idx.Count, "syncedAt": helm.NowISO()}, nil
	})

	r.GET("/api/helm/charts", func(c *ctxT) (any, error) {
		q := strings.ToLower(queryStr(c, "q"))
		repoID := queryStr(c, "repo")
		repos := helmStore.ListRepos()
		targets := repos
		if repoID != "" {
			targets = nil
			for _, rr := range repos {
				if rr.ID == repoID {
					targets = append(targets, rr)
				}
			}
		}
		out := []helm.Chart{}
		errs := []string{}
		for _, repo := range targets {
			full := helmStore.FindRepo(repo.ID)
			if full == nil {
				continue
			}
			idx, err := helm.FetchIndex(*full)
			if err != nil {
				errs = append(errs, fmt.Sprintf("%s: %s", repo.Name, trim(err.Error(), 120)))
				continue
			}
			for _, chart := range idx.Charts {
				if q != "" {
					blob := strings.ToLower(chart.Name + " " + chart.Description + " " + strings.Join(chart.Keywords, " "))
					if !strings.Contains(blob, q) {
						continue
					}
				}
				chart.RepoID = repo.ID
				chart.RepoName = repo.Name
				out = append(out, chart)
			}
		}
		helm.SortCharts(out)
		return map[string]any{"charts": out, "total": len(out), "errors": errs}, nil
	})

	r.GET("/api/helm/charts/:repo/:chart/:version", func(c *ctxT) (any, error) {
		repo := helmStore.FindRepo(c.Params["repo"])
		if repo == nil {
			return nil, notFound("仓库不存在")
		}
		files, err := helm.FetchChartFiles(*repo, c.Params["chart"], c.Params["version"], "")
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		return map[string]any{
			"repo": repo.Name, "chart": c.Params["chart"], "version": c.Params["version"],
			"templates": files.Templates, "values": files.Values, "chartMeta": files.ChartMeta,
		}, nil
	})

	r.GET("/api/helm/apps", func(c *ctxT) (any, error) {
		return map[string]any{"apps": helmStore.ListApps()}, nil
	})
}

// queryStr 读取查询参数。
func queryStr(c *ctxT, key string) string {
	return trim(c.Request.URL.Query().Get(key), 1000)
}

// queryInt 读取整型查询参数。
func queryInt(c *ctxT, key string, def int) int {
	v := c.Request.URL.Query().Get(key)
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return def
	}
	return n
}
