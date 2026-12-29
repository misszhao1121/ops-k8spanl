package main

import (
	"testing"

	"github.com/guanxing/ops/internal/rbac"
)

// TestNormalizeProjectGrants 验证项目级授权的规范化。
//
// 回归背景：创建用户时曾完全忽略 projectGrants 字段，
// 导致项目级授权无法配置（用户权限为空，所有操作 403）。
func TestNormalizeProjectGrants(t *testing.T) {
	raw := []any{
		map[string]any{
			"project":     "proj_a",
			"permissions": []any{"platform:servers-write", "platform:alerts-write"},
		},
		// 非法项：缺少 project
		map[string]any{"permissions": []any{"platform:users"}},
		// 非法项：权限点为空
		map[string]any{"project": "proj_b", "permissions": []any{}},
		// 非法项：不是对象
		"not-an-object",
		// 正常项：单权限
		map[string]any{"project": "proj_c", "permissions": []any{"cluster:read"}},
	}
	out := normalizeProjectGrants(raw)
	if len(out) != 2 {
		t.Fatalf("应保留 2 个合法授权项，实际 %d 个: %+v", len(out), out)
	}
	m0, ok := out[0].(map[string]any)
	if !ok {
		t.Fatal("授权项应为对象")
	}
	if m0["project"] != "proj_a" {
		t.Errorf("项目 ID 应为 proj_a，实际 %v", m0["project"])
	}
	perms, ok := m0["permissions"].([]any)
	if !ok || len(perms) != 2 {
		t.Errorf("应保留 2 个权限点，实际 %v", m0["permissions"])
	}
	// 空输入应返回空切片而非 nil
	if got := normalizeProjectGrants(nil); got == nil {
		t.Error("空输入应返回空切片而非 nil")
	}
}

// TestProjectGrantsGrantPermissions 验证项目级授权能授予权限点。
//
// 回归背景：即使字段保存下来，若权限判断不读 projectGrants，
// 授权仍不会生效。
func TestProjectGrantsGrantPermissions(t *testing.T) {
	user := &rbac.User{
		ID:    "u1",
		Roles: []string{"role-empty"},
		ProjectGrants: []any{
			map[string]any{
				"project":     "proj_a",
				"permissions": []any{"platform:servers-write"},
			},
		},
	}
	roles := []rbac.Role{{ID: "role-empty", Name: "空角色", Permissions: []string{}}}

	if rbac.Can(user, roles, "platform:servers-write", "") {
		t.Error("项目级授权不应在无项目上下文时被授予（避免越权）")
	}
	// 指定项目上下文时应授予
	if !rbac.Can(user, roles, "platform:servers-write", "proj_a") {
		t.Error("指定授权项目时应通过项目级授权获得权限")
	}
	// 其他项目不应获得
	if rbac.Can(user, roles, "platform:servers-write", "proj_other") {
		t.Error("未授权的项目不应获得权限")
	}
}
