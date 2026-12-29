// 鉴权与安全加固。
//
// 本文件实现运维评估中的 P0 安全项：
//  1. RBAC 权限点校验（路由级，对齐 Node 版 requirePerm 语义）
//  2. 被禁用用户的会话立即失效
//  3. 登录失败限流（防暴力破解）
//  4. 登录成功/失败审计
//  5. 过期会话定期清理
package main

import (
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/guanxing/ops/internal/audit"
	"github.com/guanxing/ops/internal/httpapi"
	"github.com/guanxing/ops/internal/rbac"
)

// itoa 把整数转成字符串。
func itoa(n int) string { return strconv.Itoa(n) }

// 权限点常量（与 Node 版 server.js 的 requirePerm 参数保持一致）。
const (
	permUsers          = "platform:users"
	permRoles          = "platform:roles"
	permProjects       = "platform:projects"
	permServersRead    = "platform:servers-read"
	permServersWrite   = "platform:servers-write"
	permMonitorsWrite  = "platform:monitors-write"
	permAlertsWrite    = "platform:alerts-write"
	permRulesWrite     = "platform:rules-write"
	permTemplatesWrite = "platform:templates-write"
	permBackupWrite    = "platform:backup-write"
	permCollectWrite   = "platform:collect-write"
	permSettings       = "platform:settings"
	permClusterRead    = "cluster:read"
	permAuditRead      = "platform:audit-read"
	permChangeApprove  = "platform:change-approve"
	// permChangeApproveSelf 允许审批自己提交的变更计划（默认禁止自审）。
	permChangeApproveSelf = "platform:change-approve-self"
)

// 限流参数。
//
// 设计取舍：账号锁定容易变成拒绝服务（攻击者用错误密码把合法用户锁在门外），
// 因此这里采用「渐进延迟 + 来源 IP 封禁」：
//   - 同一账号连续失败 → 逐次增加响应延迟（1s、2s、4s…上限 15s），拖慢爆破
//   - 同一来源 IP 短时间大量失败 → 封禁该 IP 一段时间
//   - 密码正确时始终放行并清零计数，绝不因失败计数挡住合法用户
const (
	loginFailWindow  = 5 * time.Minute
	loginFailMax     = 5
	loginLockoutTime = 5 * time.Minute
	loginMaxDelay    = 15 * time.Second
	loginIPMax       = 20
)

// loginLimiter 是登录失败限流器。
//
// 账号级：记录连续失败次数，用于计算渐进延迟。
// 来源级：记录同一 IP 的失败次数，达到阈值封禁该 IP。
type loginLimiter struct {
	mu         sync.Mutex
	failures   map[string][]time.Time
	ipFailures map[string][]time.Time
	ipLocked   map[string]time.Time
}

var loginGuard = &loginLimiter{
	failures:   map[string][]time.Time{},
	ipFailures: map[string][]time.Time{},
	ipLocked:   map[string]time.Time{},
}

// key 生成账号级限流键（用户名 + 来源 IP）。
func (l *loginLimiter) key(username, ip string) string {
	return strings.ToLower(username) + "|" + ip
}

// ipKey 生成来源级限流键。
func (l *loginLimiter) ipKey(ip string) string { return "ip|" + ip }

// Allow 判断当前是否允许尝试登录；lockedUntil 返回封禁截止时间。
//
// 仅按来源 IP 判定：账号级失败只影响延迟，不阻断合法用户。
// 注意：封禁只在密码校验失败后生效，正确密码始终可以登录。
func (l *loginLimiter) Allow(username, ip string) (bool, time.Time) {
	ik := l.ipKey(ip)
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	if until, ok := l.ipLocked[ik]; ok {
		if now.Before(until) {
			return false, until
		}
		delete(l.ipLocked, ik)
		delete(l.ipFailures, ik)
	}
	// 清理窗口外的失败记录
	recs := l.ipFailures[ik]
	kept := recs[:0]
	for _, t := range recs {
		if now.Sub(t) < loginFailWindow {
			kept = append(kept, t)
		}
	}
	l.ipFailures[ik] = kept
	return true, time.Time{}
}

// IPBanned 判断该来源 IP 当前是否处于封禁期（用于密码错误后的响应决策）。
func (l *loginLimiter) IPBanned(ip string) (bool, time.Time) {
	ik := l.ipKey(ip)
	l.mu.Lock()
	defer l.mu.Unlock()
	until, ok := l.ipLocked[ik]
	if !ok {
		return false, time.Time{}
	}
	if time.Now().Before(until) {
		return true, until
	}
	delete(l.ipLocked, ik)
	return false, time.Time{}
}

// Fail 记录一次登录失败。
//
// 返回值：ipBanned 表示该来源 IP 已被封禁；until 为封禁截止时间。
// 账号级不再硬锁定，只做渐进延迟（见 DelayFor），避免锁死合法用户。
func (l *loginLimiter) Fail(username, ip string) (bool, time.Time) {
	k := l.key(username, ip)
	ik := l.ipKey(ip)
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()

	l.failures[k] = append(l.failures[k], now)
	// 清理窗口外的记录
	kept := l.failures[k][:0]
	for _, t := range l.failures[k] {
		if now.Sub(t) < loginFailWindow {
			kept = append(kept, t)
		}
	}
	l.failures[k] = kept

	l.ipFailures[ik] = append(l.ipFailures[ik], now)
	keptIP := l.ipFailures[ik][:0]
	for _, t := range l.ipFailures[ik] {
		if now.Sub(t) < loginFailWindow {
			keptIP = append(keptIP, t)
		}
	}
	l.ipFailures[ik] = keptIP
	if len(l.ipFailures[ik]) >= loginIPMax {
		until := now.Add(loginLockoutTime)
		l.ipLocked[ik] = until
		return true, until
	}
	return false, time.Time{}
}

// DelayFor 返回本次失败应施加的响应延迟（渐进递增）。
//
// 连续失败越多，延迟越长，最多 15 秒。用于拖慢密码爆破，
// 同时因为正确密码不走这条路径，不会影响正常用户。
func (l *loginLimiter) DelayFor(username, ip string) time.Duration {
	k := l.key(username, ip)
	l.mu.Lock()
	defer l.mu.Unlock()
	n := len(l.failures[k])
	if n <= 1 {
		return 0
	}
	d := time.Duration(1<<uint(n-2)) * time.Second
	if d > loginMaxDelay {
		d = loginMaxDelay
	}
	return d
}

// Success 清除登录失败记录。
func (l *loginLimiter) Success(username, ip string) {
	k := l.key(username, ip)
	ik := l.ipKey(ip)
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.failures, k)
	delete(l.ipFailures, ik)
	delete(l.ipLocked, ik)
}

// clientIP 取请求来源 IP。
//
// 安全要点：X-Forwarded-For / X-Real-IP 是客户端可控的头，
// 无条件采信会让攻击者伪造该头彻底绕过登录限流与 IP 封禁。
// 因此只有配置了 TRUST_PROXY=1（确认前置有可信反向代理）时才采信，
// 且必须是合法 IP 地址；否则一律使用 TCP 连接的来源地址。
func clientIP(req *http.Request) string {
	remote := req.RemoteAddr
	if host, _, err := net.SplitHostPort(remote); err == nil {
		remote = host
	}
	if cfg == nil || !cfg.TrustProxy {
		return remote
	}
	// X-Real-IP 优先（单值，由反代覆盖而非追加）
	if xr := strings.TrimSpace(req.Header.Get("X-Real-IP")); xr != "" {
		if net.ParseIP(xr) != nil {
			return xr
		}
	}
	// X-Forwarded-For：取最左侧（最接近客户端）的一段
	if xff := req.Header.Get("X-Forwarded-For"); xff != "" {
		first := xff
		if i := strings.IndexByte(xff, ','); i > 0 {
			first = xff[:i]
		}
		first = strings.TrimSpace(first)
		if net.ParseIP(first) != nil {
			return first
		}
	}
	return remote
}

// currentUser 返回当前请求的登录用户（含 RBAC 角色信息）。
func currentUser(req *http.Request) (*httpapi.User, *rbac.User) {
	if cfg != nil && cfg.DemoMode {
		return &httpapi.User{ID: "builtin-admin", Username: "admin", DisplayName: "演示管理员",
			Roles: []string{"role-platform-admin"}, Builtin: true}, nil
	}
	if auth == nil {
		return nil, nil
	}
	hu := auth.CurrentUser(req)
	if hu == nil {
		return nil, nil
	}
	ru := rbacStore.FindUser(hu.ID)
	return hu, ru
}

// userHasPermission 判断登录用户是否具备某权限点。
//
// 规则（与 Node 版 userCan/permMatch 一致）：
//   - 内置管理员与演示模式拥有全部权限
//   - 角色的 permissions 支持 "*" 与逐段通配
//   - 用户的 projectGrants 可按项目额外授权
func userHasPermission(u *httpapi.User, permission string) bool {
	if permission == "" {
		return true
	}
	if u == nil {
		return false
	}
	if u.Builtin {
		return true
	}
	if cfg != nil && cfg.DemoMode {
		return true
	}
	ru := rbacStore.FindUser(u.ID)
	if ru == nil {
		return false
	}
	if !ru.Enabled {
		return false
	}
	roles := rbacStore.ListRoles()
	// 先按角色权限判断
	if rbac.Can(ru, roles, permission, "") {
		return true
	}
	// 再看项目级授权：用户在某个项目上被单独授予的权限，
	// 在平台级路由上也应生效（否则项目级授权形同虚设）。
	//
	// 逐个授权项目传入，命中任一即放行。
	for _, g := range ru.ProjectGrants {
		gm, ok := g.(map[string]any)
		if !ok {
			continue
		}
		project := fmt.Sprint(gm["project"])
		if project == "" {
			continue
		}
		if rbac.Can(ru, roles, permission, project) {
			return true
		}
	}
	return false
}

// hasExplicitPermission 判断用户是否**显式**持有某权限点。
//
// 与 userHasPermission 的区别：'*' 通配不视为显式持有。
// 用于自审豁免这类「必须明确授权」的判定——
// 即使是拥有全部权限的管理员，默认也不应审批自己提交的变更。
func hasExplicitPermission(u *httpapi.User, permission string) bool {
	if permission == "" || u == nil {
		return false
	}
	if cfg != nil && cfg.DemoMode {
		return true
	}
	ru := rbacStore.FindUser(u.ID)
	if ru == nil || !ru.Enabled {
		return false
	}
	roles := rbacStore.ListRoles()
	// 收集角色权限与项目授权中的权限点，逐个精确匹配
	granted := map[string]bool{}
	for _, rid := range ru.Roles {
		for _, r := range roles {
			if r.ID != rid {
				continue
			}
			for _, p := range r.Permissions {
				granted[p] = true
			}
		}
	}
	for _, g := range ru.ProjectGrants {
		gm, ok := g.(map[string]any)
		if !ok {
			continue
		}
		if list, ok := gm["permissions"].([]any); ok {
			for _, p := range list {
				granted[fmt.Sprint(p)] = true
			}
		}
	}
	for p := range granted {
		// 跳过通配：'*' 与 'platform:*' 不算显式持有具体权限点
		if p == "*" || strings.HasSuffix(p, ":*") {
			continue
		}
		if p == permission {
			return true
		}
	}
	return false
}

// requirePermission 是权限校验中间件：用户缺少路由要求的权限点时返回 403。
func requirePermission(h httpapi.Handler) httpapi.Handler {
	return func(c *httpapi.Ctx) (any, error) {
		if c.Perm == "" {
			return h(c)
		}
		u, _ := currentUser(c.Request)
		if u == nil {
			return nil, httpapi.Errf(401, "未登录，请先登录管理后台")
		}
		if !userHasPermission(u, c.Perm) {
			recordSecurityAudit(c.Request, "权限拒绝", "permission-denied",
				fmtPermMsg(c.Perm), u.Username, "denied")
			return nil, httpapi.Errf(403, "没有权限执行该操作（需要 "+c.Perm+"）")
		}
		c.User = u
		return h(c)
	}
}

// fmtPermMsg 生成权限拒绝的审计描述。
func fmtPermMsg(perm string) string {
	return "缺少权限点：" + perm
}

// recordSecurityAudit 记录安全事件（登录、权限拒绝等）。
func recordSecurityAudit(req *http.Request, action, category, message, actor, result string) {
	if auditStore == nil {
		return
	}
	ip := ""
	if req != nil {
		ip = clientIP(req)
	}
	auditStore.Record(audit.Event{
		Actor:     actor,
		ActorName: actor,
		IP:        ip,
		Action:    action,
		Category:  category,
		Result:    result,
		Message:   message,
	})
}

// startSessionJanitor 定期清理过期会话（对齐 Node 版 server.js:1121 的定时清理）。
//
// Node 版每小时清理一次；Go 版默认 10 分钟一次，避免长时间空转导致 map 增长。
func startSessionJanitor() {
	go func() {
		ticker := time.NewTicker(10 * time.Minute)
		defer ticker.Stop()
		for range ticker.C {
			n := auth.PurgeExpired()
			if n > 0 {
				logJanitor("已清理过期会话 " + itoa(n) + " 个")
			}
		}
	}()
}

// logJanitor 输出后台任务日志。
func logJanitor(msg string) {
	logPlatform("system", msg)
}
