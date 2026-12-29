package dbconn

import (
	"strings"
	"testing"
)

// TestPostgresEmptyDatabaseDefaults 验证 PostgreSQL 库名留空时回落为 postgres。
//
// 回归背景：lib/pq 在 URL path 为空时会把用户名当作数据库名，
// 导致连接报 database "root" does not exist。
func TestPostgresEmptyDatabaseDefaults(t *testing.T) {
	c := Conn{Kind: KindPostgres, Host: "h", Port: 5432, Username: "root", Password: "p", Database: ""}
	_, dsn, err := c.dsn()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(strings.SplitN(dsn, "?", 2)[0], "/postgres") {
		t.Errorf("库名留空应回落为 postgres，实际 DSN: %s", dsn)
	}

	// 显式指定库名时不应被覆盖
	c.Database = "mydb"
	_, dsn2, err := c.dsn()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(strings.SplitN(dsn2, "?", 2)[0], "/mydb") {
		t.Errorf("显式库名不应被覆盖，实际 DSN: %s", dsn2)
	}
}
