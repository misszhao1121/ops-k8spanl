package dbconn

import (
	"os"
	"strings"
	"testing"
)

// TestPostgresMetadataQueries 验证 PostgreSQL 元数据查询的语义一致性。
//
// 回归背景：listDatabases 曾返回 pg_database（数据库实例列表），
// 而 listTables 查的是 pg_tables（当前连接库内的 schema 下的表）。
// 前端把第一层当 schema 传给 listTables，导致点击其他库名时「无表」。
func TestPostgresMetadataQueries(t *testing.T) {
	b, err := os.ReadFile("query.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	dbSec := between(src, "func listDatabases(", "func listTables(")
	pgDB := extractAssignments(dbSec, "KindPostgres")
	if !strings.Contains(pgDB, "pg_namespace") {
		t.Errorf("listDatabases 的 PostgreSQL 分支应查询 pg_namespace，实际: %s", pgDB)
	}
	if strings.Contains(pgDB, "pg_database") {
		t.Errorf("listDatabases 的 PostgreSQL 分支不应返回 pg_database，实际: %s", pgDB)
	}
	tblSec := between(src, "func listTables(", "func listColumns(")
	pgTbl := extractAssignments(tblSec, "KindPostgres")
	if !strings.Contains(pgTbl, "schemaname = $1") {
		t.Errorf("listTables 的 PostgreSQL 分支应按 schemaname 过滤，实际: %s", pgTbl)
	}
	if !strings.Contains(pgTbl, "pg_tables") {
		t.Errorf("listTables 应查询 pg_tables，实际: %s", pgTbl)
	}
}

// extractAssignments 提取指定 case 分支中的所有 q = ... 赋值语句（忽略注释）。
func extractAssignments(src, caseName string) string {
	i := strings.Index(src, "case "+caseName+":")
	if i < 0 {
		return ""
	}
	rest := src[i+len("case "+caseName+":"):]
	end := len(rest)
	for _, marker := range []string{"case ", "default:"} {
		if j := strings.Index(rest, marker); j >= 0 && j < end {
			end = j
		}
	}
	block := rest[:end]
	var out []string
	for _, line := range strings.Split(block, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "q =") || strings.HasPrefix(trimmed, "q +=") ||
			strings.HasPrefix(trimmed, "args =") {
			out = append(out, trimmed)
		}
	}
	return strings.Join(out, "\n")
}

func between(s, start, end string) string {
	i := strings.Index(s, start)
	if i < 0 {
		return ""
	}
	j := strings.Index(s[i:], end)
	if j < 0 {
		return s[i:]
	}
	return s[i : i+j]
}
