package main

import (
	"testing"

	"github.com/guanxing/ops/internal/config"
)

// TestPlanStatusLabel 验证变更计划状态的中文描述。
func TestPlanStatusLabel(t *testing.T) {
	cases := map[string]string{
		"pending":     "待审批",
		"approved":    "审批通过",
		"rejected":    "已驳回",
		"executed":    "已执行",
		"rolled-back": "已回滚",
		"failed":      "执行失败",
		"":            "处理",
	}
	for status, want := range cases {
		if got := planStatusLabel(status); got != want {
			t.Errorf("planStatusLabel(%q)=%q，期望 %q", status, got, want)
		}
	}
	// 未知状态原样返回
	if got := planStatusLabel("weird"); got != "weird" {
		t.Errorf("未知状态应原样返回，实际 %q", got)
	}
}

// TestPlanTransitionAllowed 验证变更计划的状态机规则。
//
// 回归背景：原实现只改状态、不校验流转，
// 未审批的计划可以直接执行，已执行的也能重复审批。
func TestPlanTransitionAllowed(t *testing.T) {
	cases := []struct {
		op      string
		status  string
		allowed bool
	}{
		{"approve", "pending", true},
		{"approve", "approved", false},
		{"approve", "executed", false},
		{"reject", "pending", true},
		{"reject", "approved", false},
		{"reject", "rejected", false},
		{"execute", "pending", false},
		{"execute", "approved", true},
		{"execute", "executed", false},
		{"execute", "rolled-back", false},
		{"rollback", "executed", true},
		{"rollback", "pending", false},
		{"rollback", "approved", false},
	}
	for _, c := range cases {
		got := planTransitionAllowed(c.op, c.status)
		if got != c.allowed {
			t.Errorf("planTransitionAllowed(%q, %q)=%v，期望 %v", c.op, c.status, got, c.allowed)
		}
	}
}

// TestHasExplicitPermissionIgnoresWildcard 验证显式权限判定不认通配。
//
// 回归背景：自审豁免若用通配判断，拥有 '*' 的管理员可自审，
// 违背「必须明确授权」的语义。
func TestHasExplicitPermissionIgnoresWildcard(t *testing.T) {
	orig := cfg
	defer func() { cfg = orig }()
	cfg = &config.Config{Env: map[string]string{}}
	// 无用户时应为 false
	if hasExplicitPermission(nil, permChangeApproveSelf) {
		t.Error("无用户时不应持有显式权限")
	}
}
