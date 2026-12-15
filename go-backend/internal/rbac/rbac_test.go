package rbac

import "testing"

func TestPermMatch(t *testing.T) {
	cases := []struct {
		granted, required string
		want              bool
	}{
		{"*", "platform:settings", true},
		{"*", "anything", true},
		{"platform:audit-read", "platform:audit-read", true},
		{"platform:audit-read", "platform:settings", false},
		{"cluster:*", "cluster:read", true},
		{"k8s:*:*:*", "k8s:core:pods:read", true},
		{"k8s:core:pods:*", "k8s:core:pods:read", true},
		{"k8s:core:pods:*", "k8s:core:pods/exec:create", false}, // 段数不同
		{"k8s:*:*:read", "k8s:core:events:read", true},
		{"", "platform:settings", false},
		{"platform:settings", "", false},
	}
	for _, c := range cases {
		if got := PermMatch(c.granted, c.required); got != c.want {
			t.Errorf("PermMatch(%q,%q)=%v want %v", c.granted, c.required, got, c.want)
		}
	}
}

func TestBuiltinRoles(t *testing.T) {
	roles := BuiltinRoles()
	if len(roles) != 4 {
		t.Fatalf("内置角色应为 4 个，实际 %d", len(roles))
	}
	ids := map[string]bool{}
	for _, r := range roles {
		ids[r.ID] = true
		if !r.Builtin {
			t.Errorf("角色 %s 应标记 builtin", r.ID)
		}
	}
	for _, want := range []string{"role-platform-admin", "role-cluster-admin", "role-developer", "role-viewer"} {
		if !ids[want] {
			t.Errorf("缺少内置角色 %s", want)
		}
	}
}

func TestEffectivePermissionsAndCan(t *testing.T) {
	roles := BuiltinRoles()
	user := &User{ID: "u1", Username: "dev", Roles: []string{"role-developer"}}

	perms := EffectivePermissions(user, roles)
	if len(perms) == 0 {
		t.Fatal("开发者角色应有权限")
	}
	if !Can(user, roles, "platform:servers-write", "") {
		t.Error("开发者应有 platform:servers-write")
	}
	if !Can(user, roles, "k8s:core:pods:read", "") {
		t.Error("开发者应有 k8s:core:pods:read")
	}
	if Can(user, roles, "platform:users-write", "") {
		t.Error("开发者不应有平台用户管理权限")
	}
	// 管理员拥有全部权限
	admin := &User{ID: "a", Username: "admin", Roles: []string{"role-platform-admin"}}
	if !Can(admin, roles, "anything:at:all", "") {
		t.Error("平台管理员应拥有全部权限")
	}
}

func TestAllowedProjects(t *testing.T) {
	roles := BuiltinRoles()
	all := []Project{{ID: "p1", Name: "prod"}, {ID: "p2", Name: "test"}}
	user := &User{ID: "u", Roles: []string{"role-developer"}}
	got := AllowedProjects(user, roles, all)
	if len(got) != len(all) {
		t.Errorf("projects=* 时应返回全部，实际 %d", len(got))
	}
}

func TestHashVerifyPassword(t *testing.T) {
	salt, hash := HashPassword("s3cret-pass", "")
	if salt == "" || hash == "" {
		t.Fatal("应生成 salt 与 hash")
	}
	if !VerifyPassword("s3cret-pass", salt, hash) {
		t.Error("正确密码应校验通过")
	}
	if VerifyPassword("wrong", salt, hash) {
		t.Error("错误密码不应通过")
	}
	// 同一密码不同 salt 应产生不同 hash
	_, hash2 := HashPassword("s3cret-pass", "")
	if hash2 == hash {
		t.Error("不同 salt 应产生不同 hash")
	}
}

func TestStorePersistence(t *testing.T) {
	dir := t.TempDir()
	s := NewStore(dir)
	if len(s.ListRoles()) != 4 {
		t.Errorf("初始应含 4 个内置角色，实际 %d", len(s.ListRoles()))
	}
	u := User{ID: "u1", Username: "alice", DisplayName: "Alice", Enabled: true, Roles: []string{"role-viewer"}}
	s.SaveUser(u)

	s2 := NewStore(dir)
	found := s2.FindUserByName("alice")
	if found == nil {
		t.Fatal("用户应持久化")
	}
	if found.DisplayName != "Alice" {
		t.Errorf("displayName = %q", found.DisplayName)
	}
}
