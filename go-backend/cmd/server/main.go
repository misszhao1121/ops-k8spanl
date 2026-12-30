// 观星运维平台 · Go 版服务端
//
// 目标：与 Node 版（server.js）保持完全一致的 HTTP API 契约与数据结构，
//
//	从而前端无需任何改动即可切换到 Go 版。
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/guanxing/ops/internal/config"
	"github.com/guanxing/ops/internal/db"
	"github.com/guanxing/ops/internal/dbconn"
	"github.com/guanxing/ops/internal/httpapi"
	"github.com/guanxing/ops/internal/llm"
	"github.com/guanxing/ops/internal/rbac"
	"github.com/guanxing/ops/internal/store"
)

var (
	cfg       *config.Config
	d         *db.DB
	auth      *httpapi.Auth
	startedAt = time.Now()
)

func main() {
	dir := resolveDir()
	loaded, err := config.Load(dir)
	if err != nil {
		log.Fatalf("加载配置失败: %v", err)
	}
	cfg = loaded
	if !cfg.DemoMode && len(cfg.AdminPassword) < 12 {
		log.Fatalf("拒绝启动：正式模式（DEMO_MODE=0）要求设置至少 12 位的 ADMIN_PASSWORD")
	}

	if err := os.MkdirAll(cfg.DataDir, 0o755); err != nil {
		log.Fatalf("创建数据目录失败: %v", err)
	}
	dbPath := filepath.Join(cfg.DataDir, "guanxing.db")
	st, err := store.Open(dbPath)
	if err != nil {
		log.Fatalf("打开数据库失败: %v", err)
	}
	defer st.Close()

	d, err = db.New(st)
	if err != nil {
		log.Fatalf("加载数据失败: %v", err)
	}
	log.Printf("[DB] SQLite: %s", dbPath)
	log.Printf("[DB] 已加载数据：服务器 %d，告警 %d，日志 %d",
		len(d.Servers), len(d.Alerts), len(d.Logs))

	auth = httpapi.NewAuth()
	auth.Demo = cfg.DemoMode
	auth.AdminPassword = cfg.AdminPassword
	auth.Verify = verifyUser
	auth.LookupUser = lookupUser

	// 大模型客户端与技能引擎
	llmClient = llm.New(cfg.LLMMasterKey)
	skillEng = &SkillEngine{}

	// 前端静态资源目录
	initFrontend(dir)
	log.Printf("前端资源: %s", frontendDir)

	// RBAC 与审计存储
	initStores(cfg.DataDir)

	// Agent WebSocket Hub
	initAgentHub(cfg.DataDir)

	// SSH 通道
	initSSHHub()

	// 采集存储
	initCollector()

	// 数据库连接存储
	initDatabase()

	// K8S 集群接入
	initK8s()

	// 镜像仓库与 Helm 存储
	initRegistryHelm()

	r := httpapi.NewRouter()
	// Agent 的 call_api 工具需要进程内访问平台路由
	platformRouter = r
	registerRoutes(r)
	registerBusinessRoutes(r)
	registerPlatformRoutes(r)
	registerCollectorRoutes(r)
	registerK8SRoutes(r)
	registerAgentRoutes(r)
	registerAgentReportRoutes(r)
	registerSSHRoutes(r)
	registerExportRoutes(r)
	registerRegistryRoutes(r)
	registerHelmRoutes(r)
	registerLLMRoutes(r)
	registerMissingRoutes(r)
	registerDatabaseRoutes(r)

	// 主机采集定时器（复刻 Node server.js:1120）。
	// 必须在 d 与 collectStore 初始化之后启动；内部先跑一轮让页面立即有数据。
	startCollectScheduler()

	// 过期会话定期清理（避免长时间无人访问时 sessions map 持续增长）
	startSessionJanitor()

	// 后台调度器：监控自动拨测、告警规则兜底评估、定时自动备份
	loadNotifyChannels()
	startSchedulers()

	addr := fmt.Sprintf("%s:%d", cfg.Host, cfg.Port)
	log.Printf("观星 Intelligent Ops [Go 版]")
	log.Printf("地址: http://%s", addr)
	log.Printf("存储: sqlite (%s)", dbPath)

	// 静态资源与 API 分流（与 Node 版一致：/api/ 走路由，其余走静态文件）
	handler := http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if strings.HasPrefix(req.URL.Path, "/api/") {
			r.ServeHTTP(w, req)
			return
		}
		if req.Method != http.MethodGet {
			httpapiFail(w, 405, "Method not allowed")
			return
		}
		StaticHandler(w, req)
	})

	srv := &http.Server{Addr: addr, Handler: securityHeaders(handler)}

	// Agent WebSocket 升级通道（与 Node 版 agent-ws.js 协议一致）
	srv.Handler = http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if agentHub.HandleUpgrade(w, req) {
			return
		}
		if handleK8SExecWebSocket(w, req) {
			return
		}
		if sshHub.HandleUpgrade(w, req) {
			return
		}
		handler.ServeHTTP(w, req)
	})

	// 优雅退出：收到 SIGINT / SIGTERM（Ctrl+C、看门狗重启、计划任务停止）时，
	// 停止接收新请求、等待在途请求完成，并把内存中的审计事件落盘。
	stopAudit := make(chan struct{})
	if auditStore != nil {
		auditStore.StartAutoFlush(3*time.Second, stopAudit)
	}
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	go func() {
		sig := <-sigCh
		log.Printf("[服务] 收到信号 %v，开始优雅退出", sig)
		// 回滚所有未结束的数据库事务，释放持有的数据库连接
		dbconn.RollbackAll()
		// 停止接收新连接
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := srv.Shutdown(ctx); err != nil {
			log.Printf("[服务] 关闭 HTTP 服务超时: %v", err)
		}
		// 落盘审计事件
		close(stopAudit)
		if auditStore != nil {
			auditStore.Flush()
		}
		log.Printf("[服务] 已优雅退出")
	}()

	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("服务异常退出: %v", err)
	}
}

// securityHeaders 与 Node 版一致的安全响应头。
func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Content-Security-Policy",
			"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "+
				"img-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'")
		next.ServeHTTP(w, req)
	})
}

// resolveDir 确定部署目录（存放 .env / data 的位置）。
//
// 优先级：命令行 -dir > 环境变量 GUANXING_DIR > 当前工作目录。
// 部署时建议把可执行文件放在部署目录内，或用 -dir 指定。
func resolveDir() string {
	for i, arg := range os.Args {
		if arg == "-dir" && i+1 < len(os.Args) {
			return os.Args[i+1]
		}
		if strings.HasPrefix(arg, "-dir=") {
			return strings.TrimPrefix(arg, "-dir=")
		}
	}
	if d := os.Getenv("GUANXING_DIR"); d != "" {
		return d
	}
	wd, err := os.Getwd()
	if err != nil {
		return "."
	}
	return wd
}

// verifyUser 由 RBAC 存储校验账号密码（与 Node 版 /api/login 一致）。
// 返回 nil 表示凭证无效；内置管理员（用户名留空）在 Login 里单独处理。
func verifyUser(username, password string) *httpapi.User {
	u := rbacStore.FindUserByName(strings.ToLower(username))
	if u == nil || !u.Enabled || u.PasswordHash == "" {
		return nil
	}
	if !rbac.VerifyPassword(password, u.PasswordSalt, u.PasswordHash) {
		return nil
	}
	// 更新最后登录时间
	u.LastLoginAt = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	rbacStore.SaveUser(*u)
	return &httpapi.User{
		ID: u.ID, Username: u.Username, DisplayName: u.DisplayName,
		Roles: u.Roles, Builtin: u.Builtin,
	}
}

// lookupUser 按 ID 查询用户（供会话恢复身份用）。
func lookupUser(userID string) *httpapi.User {
	u := rbacStore.FindUser(userID)
	// 被禁用或已删除的用户，其既有会话必须立即失效，
	// 否则账号停用后旧会话在有效期内仍可继续访问。
	if u == nil || !u.Enabled {
		return nil
	}
	return &httpapi.User{
		ID: u.ID, Username: u.Username, DisplayName: u.DisplayName,
		Roles: u.Roles, Builtin: u.Builtin,
	}
}

// makeID 生成业务 ID（与 Node 版 makeId 前缀风格一致）。
func makeID(prefix string) string {
	b := make([]byte, 10)
	if _, err := rand.Read(b); err != nil {
		return prefix + "_" + fmt.Sprint(time.Now().UnixNano())
	}
	return prefix + "_" + hex.EncodeToString(b)
}

// registerRoutes 注册全部 API。
func registerRoutes(r *httpapi.Router) {
	// ---- 健康与登录 ----
	r.GET("/api/health", func(c *httpapi.Ctx) (any, error) {
		out := healthDetail()
		out["ok"] = true
		out["time"] = db.NowISO()
		return out, nil
	})
	r.GET("/api/session", func(c *httpapi.Ctx) (any, error) {
		u := auth.CurrentUser(c.Request)
		return map[string]any{
			"authenticated": auth.Authorized(c.Request),
			"demo":          cfg.DemoMode,
			"user":          u,
		}, nil
	})
	r.POST("/api/login", func(c *httpapi.Ctx) (any, error) {
		body, err := httpapi.ReadJSON(c.Request)
		if err != nil {
			return nil, httpapi.Errf(400, "JSON 格式错误")
		}
		username := strings.ToLower(httpapi.Trim(body["username"], 60))
		password := httpapi.Trim(body["password"], 200)
		ip := clientIP(c.Request)
		token, user, err := auth.Login(username, password)
		if err != nil {
			// 密码错误才施加惩罚，正确密码始终放行（避免暴力破解变成拒绝服务）
			delay := loginGuard.DelayFor(username, ip)
			if delay > 0 {
				time.Sleep(delay)
			}
			banned, until := loginGuard.Fail(username, ip)
			msg := "用户名或密码错误"
			if banned {
				msg = "登录失败次数过多，来源地址已临时封禁 " + itoa(int(time.Until(until).Seconds())+1) + " 秒"
			}
			recordSecurityAudit(c.Request, "登录失败", "auth", msg, username, "failure")
			if banned {
				return nil, httpapi.Errf(429, msg)
			}
			return nil, err
		}
		loginGuard.Success(username, ip)
		recordSecurityAudit(c.Request, "登录成功", "auth", "用户登录成功", username, "success")
		if token != "" {
			httpapi.SetSessionCookie(c.Writer, token, cfg.Get("COOKIE_SECURE") == "1", int(auth.SessionTTL.Seconds()))
		}
		return map[string]any{"ok": true, "user": user}, nil
	})
	r.POST("/api/logout", func(c *httpapi.Ctx) (any, error) {
		auth.Logout(httpapi.Cookie(c.Request, "gx_session"))
		httpapi.SetSessionCookie(c.Writer, "", cfg.Get("COOKIE_SECURE") == "1", 0)
		return map[string]any{"ok": true}, nil
	})

	// ---- 以下接口需要登录 ----
	r.Use(requireAuth)
	// ---- 以下接口按路由声明的权限点校验 RBAC ----
	r.Use(requirePermission)

	r.GET("/api/state", func(c *httpapi.Ctx) (any, error) {
		return publicState(), nil
	})
	r.GET("/api/dashboard", func(c *httpapi.Ctx) (any, error) {
		return dashboard(), nil
	})

	// ---- 告警规则（写操作，用于验证双版本共享数据库）----
	r.Perm("platform:rules-write").POST("/api/rules", func(c *httpapi.Ctx) (any, error) {
		body, err := httpapi.ReadJSON(c.Request)
		if err != nil {
			return nil, httpapi.Errf(400, "JSON 格式错误")
		}
		rec := store.Row{
			"id":        makeID("rule"),
			"name":      httpapi.Trim(body["name"], 120),
			"metric":    httpapi.Trim(body["metric"], 40),
			"operator":  "gte",
			"threshold": httpapi.Bounded(body["threshold"], 1, 100, 90),
			"level":     "warning",
			"enabled":   true,
		}
		if l := httpapi.Trim(body["level"], 20); l == "critical" || l == "warning" {
			rec["level"] = l
		}
		if v, ok := body["enabled"].(bool); ok {
			rec["enabled"] = v
		}
		if rec["name"] == "" {
			return nil, httpapi.Errf(400, "规则名称必填")
		}
		d.Lock()
		d.Rules = append(d.Rules, rec)
		d.Unlock()
		d.Persist()
		return rec, nil
	})
	r.Perm("platform:rules-write").DELETE("/api/rules/:id", func(c *httpapi.Ctx) (any, error) {
		id := c.Params["id"]
		d.Lock()
		out := d.Rules[:0]
		found := false
		for _, r := range d.Rules {
			if fmt.Sprint(r["id"]) == id {
				found = true
				continue
			}
			out = append(out, r)
		}
		d.Rules = out
		d.Unlock()
		if !found {
			return nil, httpapi.Errf(404, "规则不存在")
		}
		d.Persist()
		return map[string]any{"ok": true}, nil
	})

	// ---- 大模型接口与技能库由 registerLLMRoutes 提供（llmroutes.go）----
}

// requireAuth 拦截未登录请求。
// 例外：/api/agent/report 使用 Bearer Token 认证（Agent 上报，无浏览器会话），
// 由 handler 自己校验 AGENT_TOKEN，因此不能要求 cookie 登录。
func requireAuth(h httpapi.Handler) httpapi.Handler {
	return func(c *httpapi.Ctx) (any, error) {
		if c.Request.URL.Path == "/api/agent/report" {
			return h(c)
		}
		if !auth.Authorized(c.Request) {
			return nil, httpapi.Errf(401, "未登录，请先登录管理后台")
		}
		// 会话有效但用户已被禁用或删除时，视为未登录。
		// 内置管理员会话（s.Admin）没有 RBAC 记录，属于合法身份。
		if !auth.Demo {
			if u, _ := currentUser(c.Request); u == nil && !isBuiltinAdminSession(c.Request) {
				auth.Logout(httpapi.Cookie(c.Request, "gx_session"))
				return nil, httpapi.Errf(401, "账号已被禁用或已删除，请重新登录")
			}
		}
		return h(c)
	}
}

// isBuiltinAdminSession 判断当前会话是否属于内置管理员。
func isBuiltinAdminSession(req *http.Request) bool {
	if auth == nil {
		return false
	}
	s, ok := auth.SessionOf(httpapi.Cookie(req, "gx_session"))
	return ok && s.Admin
}

// publicState 组装 /api/state 响应（字段名与 Node 版一致）。
func publicState() map[string]any {
	settings := map[string]any{}
	for k, v := range d.Settings {
		if k == "id" {
			continue
		}
		settings[k] = v
	}
	metrics := map[string][]db.MetricPoint{}
	for k, v := range d.Metrics {
		metrics[k] = v
	}
	version := 1
	if v, ok := d.Meta["version"].(float64); ok {
		version = int(v)
	}
	createdAt := ""
	if v, ok := d.Meta["createdAt"].(string); ok {
		createdAt = v
	}
	clusters := k8sClusterViews()
	// 服务器记录里的 SSH 密码属于凭据，对外响应脱敏（保留 passwordSet 标记）
	servers := make([]store.Row, 0, len(d.Servers))
	for _, s := range d.Servers {
		row := make(store.Row, len(s))
		for k, v := range s {
			row[k] = v
		}
		if c, ok := row["collect"].(map[string]any); ok {
			row["collect"] = redactCollect(c)
		}
		servers = append(servers, row)
	}
	return map[string]any{
		"servers":       servers,
		"alerts":        d.Alerts,
		"monitors":      d.Monitors,
		"templates":     d.Templates,
		"rules":         d.Rules,
		"inspections":   d.Inspections,
		"backups":       d.Backups,
		"logs":          d.Logs,
		"settings":      settings,
		"metrics":       metrics,
		"llm_providers": d.LLMProviders,
		"llm_skills":    d.LLMSkills,
		"version":       version,
		"createdAt":     createdAt,
		"k8sClusters":   clusters,
		"meta": map[string]any{
			"demo":            cfg.DemoMode,
			"uptimeSeconds":   int(time.Since(startedAt).Seconds()),
			"agentConfigured": cfg.AgentToken != "",
			"monitorEnabled":  cfg.MonitorOn,
			"k8sMutations":    cfg.K8SMutations,
			"storage":         "sqlite",
			"serverTime":      db.NowISO(),
		},
	}
}

// k8sClusterViews 读取集群凭据文件并脱敏（与 Node 版 k8s.list() 同源）。
func k8sClusterViews() []map[string]any {
	out := []map[string]any{}
	raw, err := os.ReadFile(filepath.Join(cfg.DataDir, "k8s-clusters.json"))
	if err != nil {
		return out
	}
	var doc struct {
		Clusters []map[string]any `json:"clusters"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return out
	}
	for _, c := range doc.Clusters {
		view := map[string]any{}
		for k, v := range c {
			switch k {
			case "kubeconfig", "password", "token", "secret":
				view[k] = ""
			default:
				view[k] = v
			}
		}
		out = append(out, view)
	}
	return out
}

// dashboard 组装 /api/dashboard 响应。
func dashboard() map[string]any {
	open := []store.Row{}
	for _, a := range d.Alerts {
		if fmt.Sprint(a["status"]) == "open" {
			open = append(open, a)
		}
	}
	critical, warning, resolved, acknowledged := 0, 0, 0, 0
	for _, a := range d.Alerts {
		switch fmt.Sprint(a["status"]) {
		case "open":
			if fmt.Sprint(a["level"]) == "critical" {
				critical++
			} else {
				warning++
			}
		case "resolved":
			resolved++
		case "acknowledged":
			acknowledged++
		}
	}
	return map[string]any{
		"serverCount":    len(d.Servers),
		"online":         0,
		"offline":        len(d.Servers),
		"serviceCount":   len(d.Monitors),
		"serviceEnabled": 0,
		"serviceHealthy": 0,
		"openAlerts":     len(open),
		"criticalAlerts": critical,
		"warningAlerts":  warning,
		"riskCount":      0,
		"summaryHealth":  100,
		"lastEvents":     d.Logs,
		"highLoad":       []store.Row{},
		"alerts":         open,
		"inspections":    d.Inspections,
		"alertDistribution": map[string]any{
			"critical": critical, "warning": warning,
			"resolved": resolved, "acknowledged": acknowledged,
		},
	}
}
