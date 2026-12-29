package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/url"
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

	r.Perm("platform:settings").POST("/api/registry/registries", func(c *ctxT) (any, error) {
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

	r.Perm("platform:settings").PUT("/api/registry/registries/:id", func(c *ctxT) (any, error) {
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

	r.Perm("platform:settings").DELETE("/api/registry/registries/:id", func(c *ctxT) (any, error) {
		if !registryStore.Remove(c.Params["id"]) {
			return nil, notFound("仓库连接不存在")
		}
		logPlatform("registry", "删除镜像仓库连接 "+c.Params["id"])
		return map[string]any{"ok": true}, nil
	})

	r.Perm("platform:settings").POST("/api/registry/registries/:id/test", func(c *ctxT) (any, error) {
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

	// ---- Harbor 式分级浏览：项目 → 仓库 → 标签 ----

	// 列出 Harbor 项目（自动展示所有仓库的第一层）。
	// 非 Harbor 仓库返回 harbor:false，前端回退到 Registry v2 catalog。
	r.GET("/api/registry/registries/:id/harbor/projects", func(c *ctxT) (any, error) {
		conn := registryStore.Find(c.Params["id"])
		if conn == nil {
			return nil, notFound("仓库连接不存在")
		}
		client, err := registry.New(*conn)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		page := queryInt(c, "page", 1)
		pageSize := queryInt(c, "pageSize", 100)
		projects, total, err := client.HarborProjects(page, pageSize)
		if err != nil {
			// 不是 Harbor（404）或无权限（401/403）→ 告诉前端降级，不当作错误
			return map[string]any{
				"ok": true, "harbor": false,
				"reason": err.Error(), "projects": []map[string]any{}, "total": 0,
			}, nil
		}
		return map[string]any{"ok": true, "harbor": true, "projects": projects, "total": total, "page": page}, nil
	})

	// 列出项目下的仓库。
	r.GET("/api/registry/registries/:id/harbor/repos", func(c *ctxT) (any, error) {
		conn := registryStore.Find(c.Params["id"])
		if conn == nil {
			return nil, notFound("仓库连接不存在")
		}
		project := queryStr(c, "project")
		if project == "" {
			return nil, badRequest("缺少 project 参数")
		}
		client, err := registry.New(*conn)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		page := queryInt(c, "page", 1)
		pageSize := queryInt(c, "pageSize", 100)
		repos, total, err := client.HarborRepos(project, page, pageSize)
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		return map[string]any{"ok": true, "project": project, "repositories": repos, "total": total, "page": page}, nil
	})

	// 列出仓库的标签（合并 Registry v2 全部标签 + Harbor 制品元数据）。
	//
	// v2 的 tags/list 对代理项目能列出上游全部标签（未缓存的也能按需拉取），
	// Harbor 的 artifacts 提供已缓存制品的大小/摘要/平台/推送时间；
	// 两者按标签名合并：已缓存的有完整元数据，未缓存的标 cached:false。
	r.GET("/api/registry/registries/:id/harbor/tags", func(c *ctxT) (any, error) {
		conn := registryStore.Find(c.Params["id"])
		if conn == nil {
			return nil, notFound("仓库连接不存在")
		}
		project := queryStr(c, "project")
		repoPath := queryStr(c, "repo")
		if project == "" || repoPath == "" {
			return nil, badRequest("缺少 project 或 repo 参数")
		}
		full := repoPath
		if !strings.HasPrefix(full, project+"/") {
			full = project + "/" + repoPath
		}
		client, err := registry.New(*conn)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}

		// ① Registry v2 全部标签
		allTags := []string{}
		if t, err := client.Tags(full, 500, ""); err == nil {
			if list, ok := t["tags"].([]string); ok {
				allTags = list
			}
		}

		// ② Harbor 制品元数据（已缓存制品）
		type artMeta struct {
			digest    string
			size      any
			pushTime  string
			mediaType string
			platforms []string
		}
		meta := map[string]artMeta{}
		if arts, _, err := client.HarborArtifacts(project, repoPath, 1, 100); err == nil {
			for _, a := range arts {
				am := artMeta{
					digest:    fmt.Sprint(a["digest"]),
					size:      a["size"],
					pushTime:  fmt.Sprint(a["pushTime"]),
					mediaType: fmt.Sprint(a["mediaType"]),
				}
				if ps, ok := a["platforms"].([]string); ok {
					am.platforms = ps
				}
				if ts, ok := a["tags"].([]string); ok {
					for _, tg := range ts {
						meta[tg] = am
					}
				}
			}
		}

		out := make([]map[string]any, 0, len(allTags)+4)
		seen := map[string]bool{}
		for _, tag := range allTags {
			if seen[tag] {
				continue
			}
			seen[tag] = true
			item := map[string]any{"name": tag, "cached": false}
			if m, ok := meta[tag]; ok {
				item["digest"] = m.digest
				item["size"] = m.size
				item["pushTime"] = m.pushTime
				item["mediaType"] = m.mediaType
				item["platforms"] = m.platforms
				item["cached"] = true
			}
			out = append(out, item)
		}
		// 已缓存但 v2 标签列表里没有的（例如上游已删标签但 Harbor 仍缓存）
		for tag, m := range meta {
			if seen[tag] {
				continue
			}
			out = append(out, map[string]any{
				"name": tag, "cached": true, "digest": m.digest, "size": m.size,
				"pushTime": m.pushTime, "mediaType": m.mediaType, "platforms": m.platforms,
			})
		}
		return map[string]any{
			"ok": true, "project": project, "repo": repoPath, "fullName": full,
			"tags": out, "total": len(out),
		}, nil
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
		// 前端（public/registry.js）与 Node 版基线都用 tag 传标签；
		// 同时兼容 reference，避免旧调用方 400。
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
		// 导出为 docker-archive（tar）并直接以二进制流返回，
		// 前端用 res.blob() 落盘，可用 docker load 导入。
		res, err := client.ExportImage(repo, ref, queryStr(c, "platform"))
		if err != nil {
			return nil, httpapiErr(502, "下载镜像失败："+err.Error())
		}
		// 层内容落临时文件，用完必须清理（避免占满磁盘）
		defer res.Cleanup()
		w := c.Writer
		w.Header().Set("Content-Type", "application/x-tar")
		w.Header().Set("Content-Disposition",
			`attachment; filename*=UTF-8''`+url.PathEscape(res.Filename))
		w.Header().Set("Cache-Control", "no-store")
		// 流式输出：边生成 tar 边写响应，不把整份归档驻留内存。
		// 不用 Content-Length（大小需完整生成才知道），由 chunked 传输编码承载。
		w.WriteHeader(200)
		var written int64
		cw := &countingWriter{w: w}
		if werr := res.WriteArchive(cw); werr != nil {
			// 头已发出，无法再改状态码；记录日志便于排查
			logPlatform("registry", fmt.Sprintf("镜像 %s 流式写出中断：%v", res.Reference, werr))
			return nil, nil
		}
		written = cw.n
		logPlatform("registry", fmt.Sprintf("镜像 %s 下载完成（%.1f MB，%d 层%s）",
			res.Reference, float64(written)/1048576, res.LayerCount,
			func() string {
				if res.Platform != "" {
					return "，平台 " + res.Platform
				}
				return ""
			}()))
		return nil, nil
	})

	// ---- 上传镜像（push：解析 docker-archive，逐层推 blob + config + manifest）----
	r.Perm("platform:backup-write").POST("/api/registry/registries/:id/push", func(c *ctxT) (any, error) {
		conn := registryStore.Find(c.Params["id"])
		if conn == nil {
			return nil, notFound("仓库连接不存在")
		}
		conf := queryStr(c, "confirm")
		if conf != "1" && conf != "true" {
			return nil, httpapiErr(409, "上传镜像会写入仓库，请勾选确认后重试")
		}
		repo := strings.TrimSpace(queryStr(c, "repo"))
		if repo == "" {
			return nil, badRequest("缺少目标仓库 repo")
		}
		tag := strings.TrimSpace(queryStr(c, "tag"))
		if tag == "" {
			tag = "latest"
		}
		var repoTags []string
		for _, s := range strings.Split(queryStr(c, "repoTags"), ",") {
			if s = strings.TrimSpace(s); s != "" {
				repoTags = append(repoTags, s)
			}
		}

		payload, err := io.ReadAll(io.LimitReader(c.Request.Body, 2<<30)) // 2GB 上限
		if err != nil {
			return nil, httpapiErr(413, "读取镜像内容失败："+err.Error())
		}
		if len(payload) == 0 {
			return nil, badRequest("缺少镜像内容")
		}

		images, _, err := registry.ParseDockerArchive(payload)
		if err != nil {
			return nil, httpapiErr(400, "不是有效的镜像归档："+err.Error())
		}
		image := images[0]
		useTags := repoTags
		if len(useTags) == 0 {
			if len(image.RepoTags) > 0 {
				useTags = image.RepoTags
			} else {
				useTags = []string{repo + ":" + tag}
			}
		}

		client, err := registry.New(*conn)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}

		// 1) 推送各层 blob
		layerCount := 0
		for _, layer := range image.Layers {
			digest := registry.DigestOf(layer.Content)
			if _, err := client.Push(repo, digest, layer.Content); err != nil {
				return nil, httpapiErr(502, "层上传失败："+err.Error())
			}
			layerCount++
		}
		// 2) 推送镜像配置
		configDigest := registry.DigestOf(image.Config)
		if _, err := client.Push(repo, configDigest, image.Config); err != nil {
			return nil, httpapiErr(502, "镜像配置上传失败："+err.Error())
		}
		// 3) 组装并推送 manifest
		manifest := map[string]any{
			"schemaVersion": 2,
			"mediaType":     "application/vnd.docker.distribution.manifest.v2+json",
			"config": map[string]any{
				"mediaType": "application/vnd.docker.container.image.v1+json",
				"size":      len(image.Config),
				"digest":    configDigest,
			},
			"layers": []map[string]any{},
		}
		layersMeta := []map[string]any{}
		for _, layer := range image.Layers {
			layersMeta = append(layersMeta, map[string]any{
				"mediaType": "application/vnd.docker.image.rootfs.diff.tar.gzip",
				"size":      len(layer.Content),
				"digest":    registry.DigestOf(layer.Content),
			})
		}
		manifest["layers"] = layersMeta
		mb, err := json.Marshal(manifest)
		if err != nil {
			return nil, httpapiErr(500, "manifest 序列化失败："+err.Error())
		}
		for _, t := range useTags {
			ref := t
			if i := strings.LastIndex(t, ":"); i > 0 {
				ref = t[i+1:]
			}
			if _, err := client.PutManifest(repo, ref, mb, "application/vnd.docker.distribution.manifest.v2+json"); err != nil {
				return nil, httpapiErr(502, "manifest 上传失败："+err.Error())
			}
		}
		recordAuditSimple(c.Request, "推送镜像", auditCatReg, repo, "推送镜像到 "+repo+":"+strings.Join(useTags, ","))
		return map[string]any{
			"ok": true, "repo": repo, "tags": useTags,
			"layers": layerCount, "configDigest": configDigest,
		}, nil
	})
}

// registerHelmRoutes 注册 Helm 路由。
func registerHelmRoutes(r *httpapiRouter) {
	r.GET("/api/helm/repos", func(c *ctxT) (any, error) {
		return map[string]any{"repos": helmStore.ListRepos()}, nil
	})

	r.Perm("platform:settings").POST("/api/helm/repos", func(c *ctxT) (any, error) {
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

	r.Perm("platform:settings").DELETE("/api/helm/repos/:id", func(c *ctxT) (any, error) {
		repo := helmStore.FindRepo(c.Params["id"])
		if repo == nil {
			return nil, notFound("仓库不存在")
		}
		helmStore.RemoveRepo(c.Params["id"])
		logPlatform("helm", "删除 Chart 仓库："+repo.Name)
		return map[string]any{"ok": true}, nil
	})

	r.Perm("platform:settings").POST("/api/helm/repos/:id/sync", func(c *ctxT) (any, error) {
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

	// ---- 安装 / 升级 Helm 应用（渲染模板 → apply 到集群）----
	r.Perm("k8s:apps:deployments:*").POST("/api/helm/install", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		repoID := trim(body["repoId"], 60)
		chartName := trim(body["chartName"], 120)
		version := trim(body["version"], 60)
		releaseName := trim(body["releaseName"], 60)
		namespace := trim(body["namespace"], 120)
		clusterID := trim(body["clusterId"], 60)
		if namespace == "" {
			namespace = "default"
		}
		if repoID == "" || chartName == "" {
			return nil, badRequest("请选择 Chart")
		}
		if releaseName == "" {
			return nil, badRequest("请填写应用名称（Release Name）")
		}
		// 名称校验：小写字母、数字与短横线
		for _, r := range releaseName {
			if !((r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-') {
				return nil, badRequest("应用名称需为小写字母、数字与短横线")
			}
		}
		repo := helmStore.FindRepo(repoID)
		if repo == nil {
			return nil, notFound("仓库不存在")
		}

		// 先取索引找到匹配的 Chart 版本
		idx, err := helm.FetchIndex(*repo)
		if err != nil {
			return nil, httpapiErr(502, "下载 Chart 失败："+err.Error())
		}
		var entry *helm.Chart
		for i := range idx.Charts {
			if idx.Charts[i].Name == chartName && (version == "" || idx.Charts[i].Version == version) {
				entry = &idx.Charts[i]
				break
			}
		}
		if entry == nil {
			for i := range idx.Charts {
				if idx.Charts[i].Name == chartName {
					entry = &idx.Charts[i]
					break
				}
			}
		}
		if entry == nil {
			return nil, notFound("Chart 不存在")
		}
		chartURL := ""
		if len(entry.URLs) > 0 {
			chartURL = entry.URLs[0]
		}
		files, err := helm.FetchChartFiles(*repo, entry.Name, entry.Version, chartURL)
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}

		// 合并 values
		userValues, _ := body["values"].(map[string]any)
		values := helm.MergeValues(files.Values, userValues)
		builtins := map[string]any{
			"Name": releaseName, "Version": entry.Version,
			"AppVersion": entry.AppVersion, "Namespace": namespace,
		}

		// 渲染 templates → 清单
		manifestList := []helm.AppManifest{}
		for name, text := range files.Templates {
			if !strings.HasSuffix(name, ".yaml") && !strings.HasSuffix(name, ".yml") {
				continue
			}
			rendered := helm.RenderTemplate(text, values, builtins)
			// 拆分多文档 YAML
			for _, doc := range splitYAMLDocs(rendered) {
				trimmed := strings.TrimSpace(doc)
				if trimmed == "" {
					continue
				}
				// 只保留有 kind 的清单
				if !hasKindLine(trimmed) {
					continue
				}
				manifestList = append(manifestList, helm.AppManifest{File: name, YAML: trimmed})
			}
		}
		if len(manifestList) == 0 {
			return nil, badRequest("该 Chart 未渲染出可用的 K8s 清单（模板可能使用了平台不支持的语法）")
		}

		// 保存应用记录
		app := helm.App{
			ID: helm.NewID(), Name: releaseName, ReleaseName: releaseName,
			ChartName: entry.Name, ChartVersion: entry.Version,
			Namespace: namespace, Chart: entry.Name, Version: entry.Version,
			RepoID: repoID, RepoName: repo.Name, ClusterID: clusterID,
			Values: values, Manifests: manifestList, Status: "installed",
			InstalledAt: helm.NowISO(), CreatedAt: helm.NowISO(), UpdatedAt: helm.NowISO(),
		}
		helmStore.SaveApp(app)
		logPlatform("helm", fmt.Sprintf("安装应用 %s（%s %s）到命名空间 %s", releaseName, entry.Name, entry.Version, namespace))
		recordAudit(c.Request, auditEvent{Action: "安装 Helm 应用", Category: auditCatK8s,
			Target: releaseName, TargetKind: "helm-release", Namespace: namespace, ClusterID: clusterID,
			Result: auditOK, Message: "安装 Chart " + chartName + " 为 " + releaseName})
		return map[string]any{"ok": true, "app": app, "manifests": manifestList}, nil
	})

	r.Perm("k8s:apps:deployments:*").DELETE("/api/helm/apps/:id", func(c *ctxT) (any, error) {
		app := helmStore.ListApps()
		var target *helm.App
		for i := range app {
			if app[i].ID == c.Params["id"] {
				target = &app[i]
				break
			}
		}
		if target == nil {
			return nil, notFound("应用不存在")
		}
		helmStore.RemoveApp(target.ID)
		logPlatform("helm", "卸载应用 "+target.Name)
		return map[string]any{"ok": true}, nil
	})
}

// splitYAMLDocs 按 --- 拆分多文档 YAML。
func splitYAMLDocs(text string) []string {
	lines := strings.Split(text, "\n")
	out := []string{}
	cur := []string{}
	for _, l := range lines {
		if strings.TrimSpace(l) == "---" {
			out = append(out, strings.Join(cur, "\n"))
			cur = nil
			continue
		}
		cur = append(cur, l)
	}
	if len(cur) > 0 {
		out = append(out, strings.Join(cur, "\n"))
	}
	return out
}

// hasKindLine 判断 YAML 文本是否含 kind: 行。
func hasKindLine(text string) bool {
	for _, l := range strings.Split(text, "\n") {
		if strings.HasPrefix(strings.TrimSpace(l), "kind:") {
			return true
		}
	}
	return false
}

// queryStr 读取查询参数。
// countingWriter 统计已写出的字节数（用于日志中的实际大小）。
type countingWriter struct {
	w io.Writer
	n int64
}

func (cw *countingWriter) Write(p []byte) (int, error) {
	n, err := cw.w.Write(p)
	cw.n += int64(n)
	return n, err
}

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
