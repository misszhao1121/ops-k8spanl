package main

import (
	"os"
	"strings"
	"testing"
)

// 敏感路由审计覆盖检查。
//
// 平台的写操作必须留痕，这里用源码扫描的方式做回归保护：
// 新增敏感路由时若忘记加审计，本测试会失败。

// sensitiveRoutes 列出必须有审计覆盖的路由片段。
var sensitiveRoutes = []string{
	// 服务器
	`r.Perm("platform:servers-write").POST("/api/servers"`,
	`r.Perm("platform:servers-write").DELETE("/api/servers/:id"`,
	// 告警与规则
	`r.Perm("platform:alerts-write").POST("/api/alerts"`,
	`r.Perm("platform:rules-write").POST("/api/rules"`,
	`r.Perm("platform:rules-write").DELETE("/api/rules/:id"`,
	// 监控
	`r.Perm("platform:monitors-write").POST("/api/monitors"`,
	`r.Perm("platform:monitors-write").DELETE("/api/monitors/:id"`,
	// 模板
	`r.Perm("platform:templates-write").POST("/api/templates"`,
	`r.Perm("platform:templates-write").DELETE("/api/templates/:id"`,
	// 备份与设置
	`r.Perm("platform:backup-write").POST("/api/backups"`,
	`r.Perm("platform:settings").PATCH("/api/settings"`,
	// RBAC
	`r.Perm("platform:users").POST("/api/rbac/users"`,
	`r.Perm("platform:users").DELETE("/api/rbac/users/:id"`,
	`r.Perm("platform:roles").POST("/api/rbac/roles"`,
	`r.Perm("platform:roles").DELETE("/api/rbac/roles/:id"`,
	`r.Perm("platform:projects").POST("/api/rbac/projects"`,
	`r.Perm("platform:projects").DELETE("/api/rbac/projects/:id"`,
	// 采集
	`r.Perm("platform:collect-write").POST("/api/collect/sources"`,
	`r.Perm("platform:collect-write").DELETE("/api/collect/sources/:id"`,
	`r.Perm("platform:collect-write").POST("/api/collect/keys"`,
	`r.Perm("platform:collect-write").DELETE("/api/collect/keys/:id"`,
	// SSH
	`r.Perm("platform:servers-write").POST("/api/ssh/exec"`,
	`r.Perm("platform:servers-write").POST("/api/ssh/upload"`,
	`r.Perm("platform:servers-write").POST("/api/ssh/download"`,
	`r.Perm("platform:servers-write").POST("/api/ssh/mkdir"`,
	// 数据库
	`r.Perm("platform:servers-write").POST("/api/database/connections"`,
	`r.Perm("platform:servers-write").DELETE("/api/database/connections/:id"`,
	`r.Perm("platform:servers-write").POST("/api/database/connections/:id/query"`,
	// 通知渠道
	`r.Perm("platform:settings").POST("/api/notify/channels"`,
	`r.Perm("platform:settings").DELETE("/api/notify/channels/:id"`,
}

// TestSensitiveRoutesHaveAudit 检查敏感路由所在 handler 内是否包含审计调用。
func TestSensitiveRoutesHaveAudit(t *testing.T) {
	files := map[string]string{
		"business.go": readSource(t, "business.go"),
		"platform.go": readSource(t, "platform.go"),
		"collect.go":  readSource(t, "collect.go"),
		"ssh.go":      readSource(t, "ssh.go"),
		"database.go": readSource(t, "database.go"),
	}
	auditMarkers := []string{"recordAuditSimple(", "recordAudit(", "auditSQL(", "auditSSH(", "auditK8s("}

	missing := []string{}
	for _, route := range sensitiveRoutes {
		found := false
		for _, src := range files {
			idx := strings.Index(src, route)
			if idx < 0 {
				continue
			}
			found = true
			// 取该 handler 块（到下一个顶层 "r." 注册或函数结束）
			block := handlerBlock(src, idx)
			hit := false
			for _, m := range auditMarkers {
				if strings.Contains(block, m) {
					hit = true
					break
				}
			}
			if !hit {
				missing = append(missing, route)
			}
			break
		}
		if !found {
			t.Errorf("未找到敏感路由（可能已改名，请同步更新本测试）：%s", route)
		}
	}
	if len(missing) > 0 {
		t.Errorf("以下敏感路由缺少审计调用：\n  %s", strings.Join(missing, "\n  "))
	}
}

// handlerBlock 取出路由注册处开始的 handler 代码块。
func handlerBlock(src string, start int) string {
	depth := 0
	for i := start; i < len(src); i++ {
		if src[i] == '{' {
			depth++
		} else if src[i] == '}' {
			depth--
			if depth == 0 {
				return src[start : i+1]
			}
		}
	}
	return src[start:]
}

// readSource 读取测试包同目录的源码文件。
func readSource(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(name)
	if err != nil {
		t.Fatalf("读取 %s 失败: %v", name, err)
	}
	return string(b)
}

// TestAuditCategoriesDefined 审计分类常量齐全，避免拼写错误导致分类缺失。
func TestAuditCategoriesDefined(t *testing.T) {
	cats := []string{
		auditCatAuth, auditCatSQL, auditCatSSH, auditCatK8s, auditCatReg,
		auditCatHost, auditCatCollect, auditCatBackup, auditCatRBAC,
		auditCatSetting, auditCatNotify, auditCatAgent,
	}
	seen := map[string]bool{}
	for _, c := range cats {
		if c == "" {
			t.Error("审计分类不应为空")
		}
		if seen[c] {
			t.Errorf("审计分类重复: %s", c)
		}
		seen[c] = true
	}
	if len(seen) < 12 {
		t.Errorf("审计分类数量不足: %d", len(seen))
	}
}
