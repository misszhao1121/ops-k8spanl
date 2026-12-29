package dbconn

import "testing"

// TestIsMutationMultiStatement 验证多语句中的写操作能被识别。
//
// 回归背景：MySQL 开启 multiStatements 后，
// "SELECT 1; DROP TABLE users" 会被驱动整体执行。
// 原实现只看首条语句的前缀，会把这类语句误判为查询，
// 导致写操作未打标记、审计记录缺失。
func TestIsMutationMultiStatement(t *testing.T) {
	cases := []struct {
		sql  string
		want bool
	}{
		// 单条
		{"SELECT * FROM t", false},
		{"select 1", false},
		{"INSERT INTO t VALUES (1)", true},
		{"  update t set a=1", true},
		{"DELETE FROM t", true},
		{"CREATE TABLE t(a INT)", true},
		{"DROP TABLE t", true},
		{"ALTER TABLE t ADD COLUMN b INT", true},
		{"TRUNCATE TABLE t", true},
		{"REPLACE INTO t VALUES (1)", true},
		{"GRANT ALL ON t TO u", true},
		{"REVOKE ALL ON t FROM u", true},

		// 多语句：写操作藏在后面
		{"SELECT 1; DROP TABLE users", true},
		{"SELECT 1; INSERT INTO t VALUES (1)", true},
		{"SELECT * FROM a; UPDATE t SET x=1", true},
		{"SELECT 1; SELECT 2", false},

		// 前导分号与空白
		{"; SELECT 1", false},
		{"  ;  ; SELECT 1", false},
		{"; DROP TABLE t", true},

		// WITH 子句
		{"WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x", true},
		{"WITH x AS (SELECT 1) SELECT * FROM x", false},

		// 字符串字面量内的关键字不应误判
		{"SELECT 'DROP TABLE t' FROM x", false},
		{"SELECT 'a;b' FROM x", false},
	}
	for _, c := range cases {
		if got := isMutation(c.sql); got != c.want {
			t.Errorf("isMutation(%q)=%v，期望 %v", c.sql, got, c.want)
		}
	}
}

// TestSplitStatements 验证语句拆分忽略字符串内的分号。
func TestSplitStatements(t *testing.T) {
	got := splitStatements("SELECT 'a;b'; DROP TABLE t")
	if len(got) != 2 {
		t.Fatalf("应拆分为 2 条，实际 %d 条: %v", len(got), got)
	}
	if got[0] != "SELECT 'a;b'" {
		t.Errorf("首条应为 SELECT 'a;b'，实际 %q", got[0])
	}
	if got[1] != "DROP TABLE t" {
		t.Errorf("次条应为 DROP TABLE t，实际 %q", got[1])
	}
	// 双引号与反引号
	got = splitStatements(`SELECT "a;b"`)
	if len(got) != 1 {
		t.Errorf("双引号内的分号不应拆分，实际 %d 条", len(got))
	}
}
