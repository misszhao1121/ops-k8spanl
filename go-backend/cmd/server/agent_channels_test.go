package main

// agent_channels_test.go — Agent 执行通道的测试。
//
// 覆盖：平台 API 进程内调用（call_api 的底层）与越界路径拦截。
// 执行通道本身（ssh_exec / agent_exec）依赖真实主机与 Agent 节点，
// 由端到端测试覆盖。

import (
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/guanxing/ops/internal/httpapi"
)

func TestPlatformCallRejectsNonAPIPath(t *testing.T) {
	status, body := platformCall("GET", "/etc/passwd", nil, "")
	if status != 400 {
		t.Errorf("非 /api 路径应返回 400: got %d", status)
	}
	m, ok := body.(map[string]any)
	if !ok || m["error"] == nil {
		t.Errorf("应返回错误说明: got %v", body)
	}
}

func TestPlatformCallRejectsBlockedPaths(t *testing.T) {
	for _, p := range []string{
		"/api/login", "/api/logout", "/api/session",
		"/api/llm/chat", "/api/llm/agent",
	} {
		status, _ := platformCall("GET", p, nil, "")
		if status != 403 {
			t.Errorf("%s 应被拦截(403): got %d", p, status)
		}
	}
}

func TestPlatformCallRouteNotReady(t *testing.T) {
	// platformRouter 未设置时应返回 500 而不是 panic
	old := platformRouter
	platformRouter = nil
	defer func() { platformRouter = old }()
	status, body := platformCall("GET", "/api/state", nil, "")
	if status != 500 {
		t.Errorf("路由未就绪应返回 500: got %d", status)
	}
	if body == nil {
		t.Error("应返回错误信息")
	}
}

// TestPlatformCallThroughRealRouter 用真实路由验证 GET 调用能拿到数据。
func TestPlatformCallThroughRealRouter(t *testing.T) {
	old := platformRouter
	defer func() { platformRouter = old }()

	r := httpapi.NewRouter()
	r.GET("/api/probe-test", func(c *httpapi.Ctx) (any, error) {
		return map[string]any{"ok": true, "path": c.Request.URL.Path}, nil
	})
	r.POST("/api/probe-test", func(c *httpapi.Ctx) (any, error) {
		return map[string]any{"ok": true, "method": "POST"}, nil
	})
	platformRouter = r

	status, body := platformCall("GET", "/api/probe-test", nil, "")
	if status != 200 {
		t.Fatalf("GET 调用失败: status=%d body=%v", status, body)
	}
	m, ok := body.(map[string]any)
	if !ok || m["ok"] != true {
		t.Errorf("未拿到预期结果: %v", body)
	}
	if !strings.Contains(fmt.Sprint(m["path"]), "/api/probe-test") {
		t.Errorf("path 未透传: %v", m["path"])
	}

	// POST 带 body
	status, body = platformCall("POST", "/api/probe-test", map[string]any{"x": 1}, "")
	if status != 200 {
		t.Fatalf("POST 调用失败: status=%d body=%v", status, body)
	}
}

// TestPlatformCall404 未知路由应返回 404
func TestPlatformCall404(t *testing.T) {
	old := platformRouter
	defer func() { platformRouter = old }()
	r := httpapi.NewRouter()
	r.GET("/api/known", func(c *httpapi.Ctx) (any, error) { return nil, nil })
	platformRouter = r

	status, _ := platformCall("GET", "/api/unknown-path", nil, "")
	if status != 404 {
		t.Errorf("未知路由应返回 404: got %d", status)
	}
}

func TestSessionCookieEmpty(t *testing.T) {
	if got := sessionCookie(nil); got != "" {
		t.Errorf("nil 上下文应返回空 cookie: got %q", got)
	}
}

// 确保 httptest 被使用（防止 import 漂移）
var _ = httptest.NewRequest
