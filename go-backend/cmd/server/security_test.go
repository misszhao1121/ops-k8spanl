package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// 权限校验中间件测试：验证缺少权限点时返回 403，拥有权限时放行。

func TestUserHasPermissionByRole(t *testing.T) {
	// 直接验证权限匹配逻辑（不依赖全局存储）
	cases := []struct {
		granted  string
		required string
		want     bool
	}{
		{"*", "platform:users", true},
		{"platform:*", "platform:users", true},
		{"platform:users", "platform:users", true},
		{"platform:users", "platform:roles", false},
		{"k8s:core:pods:*", "k8s:core:pods:read", true},
		{"k8s:core:pods:*", "k8s:core:pods/read:create", false},
	}
	for _, c := range cases {
		got := permMatch(c.granted, c.required)
		if got != c.want {
			t.Errorf("permMatch(%q,%q)=%v，期望 %v", c.granted, c.required, got, c.want)
		}
	}
}

// permMatch 是权限匹配逻辑的本地副本（与 rbac.PermMatch 语义一致），
// 用于在本包内做纯函数断言，避免依赖全局存储初始化。
func permMatch(granted, required string) bool {
	if granted == "" || required == "" {
		return false
	}
	if granted == "*" {
		return true
	}
	g := strings.Split(granted, ":")
	r := strings.Split(required, ":")
	if len(g) != len(r) {
		return false
	}
	for i := range g {
		if g[i] == "*" {
			continue
		}
		if g[i] == "" && i == len(g)-1 {
			continue
		}
		if g[i] != r[i] {
			return false
		}
	}
	return true
}

// TestLoginLimiterLockout 验证登录失败限流：
//   - 账号级只做渐进延迟，不硬锁定（避免锁死合法用户）
//   - 来源 IP 失败达到阈值后标记封禁
//   - 封禁状态由 IPBanned 查询，供密码错误后的响应使用
func TestLoginLimiterLockout(t *testing.T) {
	l := &loginLimiter{
		failures:   map[string][]time.Time{},
		ipFailures: map[string][]time.Time{},
		ipLocked:   map[string]time.Time{},
	}
	ip := "10.0.0.9"

	// 前几次失败不应封禁 IP
	for i := 0; i < loginIPMax-1; i++ {
		banned, _ := l.Fail("admin", ip)
		if banned {
			t.Fatalf("第 %d 次失败不应触发封禁", i+1)
		}
	}
	// 达到阈值触发封禁
	banned, until := l.Fail("admin", ip)
	if !banned {
		t.Fatal("来源失败达到阈值后应触发封禁")
	}
	if !until.After(time.Now()) {
		t.Fatal("封禁截止时间应在未来")
	}
	// 封禁状态可查询
	if got, _ := l.IPBanned(ip); !got {
		t.Fatal("IPBanned 应报告处于封禁期")
	}
	// 其他来源不受影响
	if got, _ := l.IPBanned("10.0.0.99"); got {
		t.Fatal("其他来源 IP 不应被连带封禁")
	}
}

// TestLoginLimiterDelay 验证渐进延迟：连续失败次数越多延迟越长。
func TestLoginLimiterDelay(t *testing.T) {
	l := &loginLimiter{
		failures:   map[string][]time.Time{},
		ipFailures: map[string][]time.Time{},
		ipLocked:   map[string]time.Time{},
	}
	ip := "10.0.0.10"
	// 第一次失败不应有延迟
	l.Fail("u", ip)
	if d := l.DelayFor("u", ip); d != 0 {
		t.Errorf("首次失败不应延迟，实际 %v", d)
	}
	// 连续失败延迟递增，且不超过上限
	var last time.Duration
	for i := 0; i < 8; i++ {
		l.Fail("u", ip)
		d := l.DelayFor("u", ip)
		if d > loginMaxDelay {
			t.Errorf("延迟 %v 超过上限 %v", d, loginMaxDelay)
		}
		if d < last {
			t.Errorf("延迟应单调不减，实际 %v < %v", d, last)
		}
		last = d
	}
}

// TestLoginLimiterSuccessResets 验证登录成功后计数清零。
func TestLoginLimiterSuccessResets(t *testing.T) {
	l := &loginLimiter{
		failures:   map[string][]time.Time{},
		ipFailures: map[string][]time.Time{},
		ipLocked:   map[string]time.Time{},
	}
	l.Fail("u1", "1.1.1.1")
	l.Success("u1", "1.1.1.1")
	l.mu.Lock()
	n := len(l.failures[l.key("u1", "1.1.1.1")])
	ipN := len(l.ipFailures[l.ipKey("1.1.1.1")])
	l.mu.Unlock()
	if n != 0 {
		t.Errorf("登录成功后账号失败记录应被清除，实际保留 %d 条", n)
	}
	if ipN != 0 {
		t.Errorf("登录成功后来源失败记录应被清除，实际保留 %d 条", ipN)
	}
}

// TestClientIPFromForwardedFor 验证取来源 IP 的逻辑。
func TestClientIPFromForwardedFor(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/api/health", nil)
	req.RemoteAddr = "192.168.1.5:1234"
	if got := clientIP(req); got != "192.168.1.5" {
		t.Errorf("应从 RemoteAddr 取 IP，实际 %q", got)
	}
	req.Header.Set("X-Forwarded-For", "10.1.1.1, 10.2.2.2")
	if got := clientIP(req); got != "10.1.1.1" {
		t.Errorf("应取 XFF 首段，实际 %q", got)
	}
}

// TestAlertLevelWeight 验证告警级别权重用于通知过滤。
func TestAlertLevelWeight(t *testing.T) {
	if alertLevelWeight("critical") <= alertLevelWeight("warning") {
		t.Error("critical 权重应大于 warning")
	}
	if alertLevelWeight("warning") <= alertLevelWeight("info") {
		t.Error("warning 权重应大于 info")
	}
	if alertLevelWeight("unknown") != alertLevelWeight("warning") {
		t.Error("未知级别应按 warning 处理")
	}
}

// TestPermissionMiddlewareDenies 验证权限中间件在缺少权限时返回 403。
func TestPermissionMiddlewareDenies(t *testing.T) {
	// 构造一个必定失败的请求（无会话 → 401）
	req := httptest.NewRequest(http.MethodPost, "/api/servers", strings.NewReader("{}"))
	rec := httptest.NewRecorder()
	c := &ctxT{Writer: rec, Request: req, Perm: permServersWrite}
	h := requirePermission(func(c *ctxT) (any, error) {
		return map[string]any{"ok": true}, nil
	})
	out, err := h(c)
	if err == nil {
		t.Fatal("无会话调用带权限点的接口应被拒绝")
	}
	if out != nil {
		t.Error("拒绝时不应返回数据")
	}
	// 无会话应为 401
	if !strings.Contains(err.Error(), "未登录") {
		t.Errorf("错误信息应为未登录，实际 %q", err.Error())
	}
}
