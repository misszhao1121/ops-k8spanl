package main

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// 写路由必须绑定权限点——回归保护。
//
// 背景：RBAC 接入时曾遗漏 49 个写路由（K8S / 镜像仓库 / Helm /
// 大模型配置 / 变更审批 / Agent 管理），只读角色因此能执行高危操作。
// 本测试扫描源码，新增写路由若忘记绑定权限点会立刻失败。

// 无需权限点的写路由（公开入口或使用其他认证方式）。
var permExemptWriteRoutes = map[string]string{
	"POST /api/login":            "公开入口",
	"POST /api/logout":           "公开入口",
	"POST /api/agent/report":     "Bearer Token 认证，不依赖浏览器会话",
	"POST /api/llm/chat":         "对话功能，所有登录用户可用",
	"POST /api/llm/chat/stream":  "对话功能，所有登录用户可用",
	"POST /api/llm/agent":        "对话功能，所有登录用户可用",
	"POST /api/llm/agent/stream": "对话功能，所有登录用户可用",
}

// routeRe 匹配路由注册语句。
var routeRe = regexp.MustCompile(`\br\.(GET|POST|PATCH|PUT|DELETE)\("(/api/[^"]*)"`)

// permRe 匹配带权限点的路由注册语句。
// 权限点既可能是字面量（r.Perm("platform:users")），也可能是常量（r.Perm(permUsers)）。
var permRe = regexp.MustCompile(`\br\.Perm\((?:"[^"]+"|[A-Za-z_][\w]*)\)\.(GET|POST|PATCH|PUT|DELETE)\("(/api/[^"]*)"`)

// TestWriteRoutesHavePermission 扫描全部源文件，确保写操作路由都绑定了权限点。
func TestWriteRoutesHavePermission(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatalf("扫描文件失败: %v", err)
	}

	// 已声明带权限点的路由集合
	permitted := map[string]bool{}
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatalf("读取 %s 失败: %v", f, err)
		}
		for _, m := range permRe.FindAllStringSubmatch(string(src), -1) {
			permitted[m[1]+" "+m[2]] = true
		}
	}

	missing := []string{}
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatalf("读取 %s 失败: %v", f, err)
		}
		for _, m := range routeRe.FindAllStringSubmatch(string(src), -1) {
			method, path := m[1], m[2]
			if method == "GET" {
				continue // 只读路由不强制要求权限点
			}
			key := method + " " + path
			if permitted[key] {
				continue
			}
			if _, ok := permExemptWriteRoutes[key]; ok {
				continue
			}
			missing = append(missing, f+": "+key)
		}
	}

	if len(missing) > 0 {
		t.Errorf("以下写路由未绑定权限点（请用 r.Perm(\"...\").METHOD(...) 注册）：\n  %s",
			strings.Join(missing, "\n  "))
	}
}

// sensitiveGetRoutes 必须绑定权限点的只读路由（返回凭据或敏感数据）。
//
// 写路由由 TestWriteRoutesHavePermission 覆盖；
// 这里补上「读」侧的敏感接口——它们的危害不亚于写操作：
//   - kubeconfig 明文导出（含集群凭据）
//   - SSH 私钥列表
//   - 审计日志与平台日志导出
//   - 备份文件下载
var sensitiveGetRoutes = []string{
	"GET /api/k8s/clusters/:id/kubeconfig",
	"GET /api/collect/keys",
	"GET /api/logs/export",
	"GET /api/reports/export",
	"GET /api/audit/events",
	"GET /api/audit/export",
	"GET /api/backups/:id/download",
	"GET /api/database/connections",
	"GET /api/database/connections/:id/meta",
	"GET /api/database/kinds",
}

// TestSensitiveGetRoutesHavePermission 校验敏感只读路由都绑定了权限点。
func TestSensitiveGetRoutesHavePermission(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatalf("扫描文件失败: %v", err)
	}
	permitted := map[string]bool{}
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatalf("读取 %s 失败: %v", f, err)
		}
		for _, m := range permRe.FindAllStringSubmatch(string(src), -1) {
			permitted[m[1]+" "+m[2]] = true
		}
	}
	missing := []string{}
	for _, route := range sensitiveGetRoutes {
		if !permitted[route] {
			missing = append(missing, route)
		}
	}
	if len(missing) > 0 {
		t.Errorf("以下敏感只读路由未绑定权限点：\n  %s", strings.Join(missing, "\n  "))
	}
}

// TestExemptRoutesStillExist 确认豁免清单里的路由没有被改名（改名后需同步豁免说明）。
func TestExemptRoutesStillExist(t *testing.T) {
	files, _ := filepath.Glob("*.go")
	all := ""
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		b, err := os.ReadFile(f)
		if err == nil {
			all += string(b)
		}
	}
	for key := range permExemptWriteRoutes {
		parts := strings.SplitN(key, " ", 2)
		needle := `r.` + parts[0] + `("` + parts[1] + `"`
		if !strings.Contains(all, needle) {
			t.Errorf("豁免清单中的路由已不存在或改名，请同步更新：%s（%s）",
				key, permExemptWriteRoutes[key])
		}
	}
}
