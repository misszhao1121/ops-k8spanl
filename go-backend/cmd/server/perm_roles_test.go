package main

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// TestUsedPermissionsCoveredByBuiltinRoles 验证路由中使用的每个权限点
// 都至少被一个内置角色覆盖（显式持有或 '*' 通配）。
//
// 回归背景：曾给 /api/ssh/ticket 绑定 platform:servers-read，
// 但该权限点没有任何内置角色显式持有——只有平台管理员的 '*' 通配，
// 导致原本应使用 SSH 终端的集群管理员和开发者全部被拒。
//
// 本测试专门检查「非管理员角色」是否有覆盖：
// 平台管理类权限（用户/角色/设置等）仅管理员持有是合理的，
// 但业务功能类权限应被对应角色显式覆盖。
func TestUsedPermissionsCoveredByBuiltinRoles(t *testing.T) {
	sec, err := os.ReadFile("security.go")
	if err != nil {
		t.Fatalf("读取 security.go 失败: %v", err)
	}
	constRe := regexp.MustCompile(`\b(perm[A-Z]\w*)\s*=\s*"([^"]+)"`)
	consts := map[string]string{}
	for _, m := range constRe.FindAllStringSubmatch(string(sec), -1) {
		consts[m[1]] = m[2]
	}

	// 收集路由中使用的权限点及所在文件
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatalf("扫描文件失败: %v", err)
	}
	used := map[string]bool{}
	useRe := regexp.MustCompile(`\br\.Perm\((?:"([^"]+)"|(perm[A-Z]\w*))\)`)
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatalf("读取 %s 失败: %v", f, err)
		}
		for _, m := range useRe.FindAllStringSubmatch(string(b), -1) {
			p := m[1]
			if p == "" {
				p = consts[m[2]]
			}
			if p != "" && p != "*" {
				used[p] = true
			}
		}
	}

	// 读取内置角色权限点
	rb, err := os.ReadFile(filepath.Join("..", "..", "internal", "rbac", "rbac.go"))
	if err != nil {
		t.Fatalf("读取 rbac.go 失败: %v", err)
	}
	roleRe := regexp.MustCompile(`ID: "(role-[^"]+)", Name: "([^"]+)"`)
	marks := roleRe.FindAllStringSubmatchIndex(string(rb), -1)
	rolePerms := map[string]bool{}
	for i, loc := range marks {
		end := len(rb)
		if i+1 < len(marks) {
			end = marks[i+1][0]
		}
		seg := string(rb[loc[0]:end])
		pm := regexp.MustCompile(`Permissions: \[\]string\{([^}]*)\}`).FindStringSubmatch(seg)
		if len(pm) < 2 {
			continue
		}
		for _, p := range strings.Split(pm[1], ",") {
			p = strings.Trim(strings.TrimSpace(p), `"`)
			if p != "" {
				rolePerms[p] = true
			}
		}
	}
	if len(rolePerms) == 0 {
		t.Fatal("未解析到内置角色权限点，请检查 rbac.go 格式")
	}
	if !rolePerms["*"] {
		t.Error("平台管理员应拥有 '*' 通配权限")
	}

	// 仅平台管理员持有的权限点白名单（平台管理类操作，合理）
	adminOnly := map[string]bool{
		"cluster:write":           true,
		"platform:change-approve": true,
		"platform:projects":       true,
		"platform:roles":          true,
		"platform:servers-read":   true,
		"platform:settings":       true,
		"platform:users":          true,
	}

	// 非管理员权限点必须被至少一个非管理员角色显式持有
	uncovered := []string{}
	for p := range used {
		if adminOnly[p] || rolePerms[p] {
			continue
		}
		uncovered = append(uncovered, p)
	}
	if len(uncovered) > 0 {
		t.Errorf("以下权限点未被任何内置角色显式持有（会导致非管理员功能不可用）：\n  %s",
			strings.Join(uncovered, "\n  "))
	}
}

// TestNoUnusedPermConstants 验证权限点常量定义的权限字符串都有路由使用。
func TestNoUnusedPermConstants(t *testing.T) {
	sec, err := os.ReadFile("security.go")
	if err != nil {
		t.Fatalf("读取 security.go 失败: %v", err)
	}
	constRe := regexp.MustCompile(`\b(perm[A-Z]\w*)\s*=\s*"([^"]+)"`)
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatalf("扫描文件失败: %v", err)
	}
	// 汇总所有路由代码中出现的权限字符串（字面量或常量解析值）
	all := ""
	for _, f := range files {
		if f == "security.go" || strings.HasSuffix(f, "_test.go") {
			continue
		}
		b, err := os.ReadFile(f)
		if err == nil {
			all += string(b)
		}
	}
	for _, m := range constRe.FindAllStringSubmatch(string(sec), -1) {
		name, value := m[1], m[2]
		// 常量名被引用，或权限字符串以字面量形式出现在路由中
		if !strings.Contains(all, name) && !strings.Contains(all, `"`+value+`"`) {
			t.Errorf("权限点常量 %s (%s) 未被任何路由使用（死常量）", name, value)
		}
	}
}
