package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/guanxing/ops/internal/config"
	"github.com/guanxing/ops/internal/httpapi"
)

// TestK8SConfirmGate 验证破坏性操作必须显式确认。
//
// 回归背景：集群移除曾缺少确认闸门（Node 基线 k8s-api.js:522 有），
// 误操作会直接丢失已保存的 kubeconfig 凭据。
func TestK8SConfirmGate(t *testing.T) {
	orig := cfg
	defer func() { cfg = orig }()
	cfg = newTestConfig()
	cfg.K8SMutations = true

	cases := []struct {
		name    string
		body    map[string]any
		wantErr bool
	}{
		{"空 body", map[string]any{}, true},
		{"nil body", nil, true},
		{"confirm 缺失", map[string]any{"x": 1}, true},
		{"confirm 为 false", map[string]any{"confirm": false}, true},
		{"confirm 为字符串", map[string]any{"confirm": "true"}, true},
		{"confirm 为数字", map[string]any{"confirm": 1}, true},
		{"confirm 为 true", map[string]any{"confirm": true}, false},
	}
	for _, c := range cases {
		err := needConfirm(c.body, "请确认移除该集群接入")
		if c.wantErr && err == nil {
			t.Errorf("%s: 应拒绝操作", c.name)
		}
		if !c.wantErr && err != nil {
			t.Errorf("%s: 应允许操作，实际错误: %v", c.name, err)
		}
	}
}

// TestK8SReadOnlyBlocksMutation 验证只读模式下写操作被阻止。
func TestK8SReadOnlyBlocksMutation(t *testing.T) {
	orig := cfg
	defer func() { cfg = orig }()
	cfg = newTestConfig()
	cfg.K8SMutations = false

	err := needConfirm(map[string]any{"confirm": true}, "写操作")
	if err == nil {
		t.Fatal("只读模式下应阻止写操作")
	}
	if !strings.Contains(err.Error(), "只读") {
		t.Errorf("错误信息应说明只读模式，实际 %q", err.Error())
	}
}

// TestClusterDeleteRequiresConfirm 验证集群移除接口要求 confirm。
//
// 走完整路由（ServeHTTP）：未带 confirm 时应返回 409，
// 避免误删集群凭据。
func TestClusterDeleteRequiresConfirm(t *testing.T) {
	orig := cfg
	defer func() { cfg = orig }()
	cfg = newTestConfig()
	cfg.K8SMutations = true

	r := httpapi.NewRouter()
	registerK8SRoutes(r)

	// 未带 confirm → 409
	req := httptest.NewRequest(http.MethodDelete, "/api/k8s/clusters/nonexist", strings.NewReader("{}"))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict {
		t.Errorf("未带 confirm 应返回 409，实际 %d（body=%s）", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "确认") {
		t.Errorf("响应应提示确认，实际 %s", rec.Body.String())
	}
}

// TestConfigPackageImported 确认测试可访问 config 包。
func TestConfigPackageImported(t *testing.T) {
	c := &config.Config{Env: map[string]string{}}
	if c.Env == nil {
		t.Error("Env 不应为 nil")
	}
}
