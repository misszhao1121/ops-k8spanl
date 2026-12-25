package dbconn

// dbconn_test.go — 数据库连接与查询的测试。
// 用临时 SQLite 文件验证：CRUD、连接、查询、元数据、写操作。

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testConn(t *testing.T) Conn {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "test.db")
	conn := Conn{ID: "dbc_test", Name: "测试库", Kind: KindSQLite, FilePath: path}
	db, err := conn.Open()
	if err != nil {
		t.Fatalf("打开 SQLite 失败: %v", err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, age INTEGER); CREATE TABLE logs (id INTEGER, msg TEXT);`); err != nil {
		t.Fatalf("建表失败: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO users(name, age) VALUES ('alice', 30), ('bob', 25)`); err != nil {
		t.Fatalf("插入失败: %v", err)
	}
	return conn
}

func TestQuerySelect(t *testing.T) {
	conn := testConn(t)
	res, err := Query(&conn, "SELECT id, name, age FROM users ORDER BY id")
	if err != nil {
		t.Fatalf("查询失败: %v", err)
	}
	if res.RowCount != 2 {
		t.Errorf("行数 = %d, want 2", res.RowCount)
	}
	if len(res.Columns) != 3 {
		t.Errorf("列数 = %d, want 3", len(res.Columns))
	}
	if res.Columns[1].Name != "name" {
		t.Errorf("第2列名 = %s, want name", res.Columns[1].Name)
	}
	if res.Rows[0][1] != "alice" {
		t.Errorf("第一行 name = %v, want alice", res.Rows[0][1])
	}
	if res.IsMutation {
		t.Error("SELECT 不应标记为写操作")
	}
}

func TestQueryMutation(t *testing.T) {
	conn := testConn(t)
	res, err := Query(&conn, "INSERT INTO users(name, age) VALUES ('carol', 28)")
	if err != nil {
		t.Fatalf("写操作失败: %v", err)
	}
	if !res.IsMutation {
		t.Error("INSERT 应标记为写操作")
	}
	// 验证写入生效
	check, _ := Query(&conn, "SELECT COUNT(*) FROM users")
	if len(check.Rows) != 1 || check.Rows[0][0] != int64(3) {
		t.Errorf("写入未生效: %v", check.Rows)
	}
}

func TestQueryRejectsEmptyAndOversized(t *testing.T) {
	conn := testConn(t)
	if _, err := Query(&conn, "  "); err == nil {
		t.Error("空 SQL 应报错")
	}
	long := "SELECT " + string(make([]byte, MaxSQLLen+1))
	if _, err := Query(&conn, long); err == nil {
		t.Error("超长 SQL 应报错")
	}
}

func TestMetaDatabases(t *testing.T) {
	conn := testConn(t)
	out, err := Meta(&conn, "databases", "", "")
	if err != nil {
		t.Fatalf("元数据查询失败: %v", err)
	}
	m := out.(map[string]any)
	dbs := m["databases"].([]string)
	if len(dbs) == 0 || dbs[0] != "main" {
		t.Errorf("SQLite 应返回 main 库: %v", dbs)
	}
}

func TestMetaTables(t *testing.T) {
	conn := testConn(t)
	out, err := Meta(&conn, "tables", "", "")
	if err != nil {
		t.Fatalf("元数据查询失败: %v", err)
	}
	m := out.(map[string]any)
	tables := m["tables"].([]TableInfo)
	if len(tables) != 2 {
		t.Errorf("应有 2 张表: %v", tables)
	}
	names := map[string]bool{}
	for _, tb := range tables {
		names[tb.Name] = true
	}
	if !names["users"] || !names["logs"] {
		t.Errorf("表名不符: %v", names)
	}
}

func TestMetaColumns(t *testing.T) {
	conn := testConn(t)
	out, err := Meta(&conn, "columns", "", "users")
	if err != nil {
		t.Fatalf("元数据查询失败: %v", err)
	}
	m := out.(map[string]any)
	cols := m["columns"].([]ColumnInfo)
	if len(cols) != 3 {
		t.Errorf("应有 3 列: %v", cols)
	}
	if cols[0].Name != "id" || !cols[0].PrimaryKey {
		t.Errorf("id 应为主键: %+v", cols[0])
	}
	if cols[1].Name != "name" || cols[1].Nullable {
		t.Errorf("name 应非空: %+v", cols[1])
	}
}

func TestStoreCRUD(t *testing.T) {
	dir := t.TempDir()
	s := NewStore(dir)
	c, err := s.Add(Conn{Name: "本地", Kind: KindSQLite, FilePath: "test.db", Password: "secret"})
	if err != nil {
		t.Fatalf("新增失败: %v", err)
	}
	if c.ID == "" {
		t.Error("应生成 ID")
	}
	// 列表脱敏
	list := s.List()
	if len(list) != 1 {
		t.Fatalf("列表长度 = %d", len(list))
	}
	if _, hasPwd := list[0]["password"]; hasPwd {
		t.Error("列表不应含明文密码")
	}
	if list[0]["hasPassword"] != true {
		t.Error("应标记 hasPassword")
	}
	// Find 含密码
	found := s.Find(c.ID)
	if found == nil || found.Password != "secret" {
		t.Errorf("Find 应返回含密码的连接: %+v", found)
	}
	// 更新空密码保留
	if _, err := s.Update(c.ID, map[string]any{"username": "u1", "password": ""}); err != nil {
		t.Fatalf("更新失败: %v", err)
	}
	if s.Find(c.ID).Password != "secret" {
		t.Error("空密码更新应保留原密码")
	}
	// 删除
	if !s.Remove(c.ID) {
		t.Error("删除失败")
	}
	if s.Find(c.ID) != nil {
		t.Error("删除后不应存在")
	}
}

func TestStorePersistence(t *testing.T) {
	dir := t.TempDir()
	s1 := NewStore(dir)
	if _, err := s1.Add(Conn{Name: "持久化", Kind: KindSQLite, FilePath: "a.db"}); err != nil {
		t.Fatal(err)
	}
	// 重新加载
	s2 := NewStore(dir)
	list := s2.List()
	if len(list) != 1 || list[0]["name"] != "持久化" {
		t.Errorf("持久化失败: %v", list)
	}
	// 确认密码文件不落明文到列表之外（文件本身应存在）
	if _, err := os.Stat(filepath.Join(dir, "db-connections.json")); err != nil {
		t.Errorf("配置文件未生成: %v", err)
	}
}

func TestDSNKinds(t *testing.T) {
	cases := []Conn{
		{Kind: KindMySQL, Host: "h", Port: 3307, Database: "d", Username: "u", Password: "p"},
		{Kind: KindPostgres, Host: "h", Port: 5433, Database: "d", Username: "u", Password: "p"},
		{Kind: KindOracle, Host: "h", Port: 1522, ServiceName: "svc", Username: "u", Password: "p"},
		{Kind: KindSQLServer, Host: "h", Port: 1434, Database: "d", Username: "u", Password: "p"},
		{Kind: KindSQLite, FilePath: "f.db"},
	}
	for _, c := range cases {
		driver, dsn, err := c.dsn()
		if err != nil {
			t.Errorf("%s DSN 失败: %v", c.Kind, err)
			continue
		}
		if driver == "" || dsn == "" {
			t.Errorf("%s DSN 为空", c.Kind)
		}
	}
}

// TestDSNMySQLMultiStatements 前端 SQL 工作台支持用分号分隔多条语句，
// MySQL 驱动必须显式开启 multiStatements。
func TestDSNMySQLMultiStatements(t *testing.T) {
	c := Conn{Kind: KindMySQL, Host: "h", Port: 3306, Database: "d", Username: "u", Password: "p"}
	_, dsn, err := c.dsn()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(dsn, "multiStatements=true") {
		t.Errorf("MySQL DSN 应启用 multiStatements: %s", dsn)
	}
}

// TestDSNPostgresPasswordEscaping 密码含空格/引号/@ 时不能破坏 DSN 解析。
func TestDSNPostgresPasswordEscaping(t *testing.T) {
	c := Conn{Kind: KindPostgres, Host: "h", Port: 5432, Database: "d",
		Username: "u", Password: "p w@ss'word"}
	_, dsn, err := c.dsn()
	if err != nil {
		t.Fatal(err)
	}
	// URL 格式：密码中的特殊字符必须被编码，不能原样出现
	if strings.Contains(dsn, "p w@ss") {
		t.Errorf("PostgreSQL DSN 密码未编码: %s", dsn)
	}
	if !strings.HasPrefix(dsn, "postgres://") {
		t.Errorf("PostgreSQL DSN 应为 URL 格式: %s", dsn)
	}
}

// TestDSNOptionsApplied 额外参数应追加到 DSN。
func TestDSNOptionsApplied(t *testing.T) {
	c := Conn{Kind: KindMySQL, Host: "h", Port: 3306, Database: "d", Username: "u",
		Options: "tls=true; charset=utf8mb4"}
	_, dsn, err := c.dsn()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(dsn, "tls=true") {
		t.Errorf("Options 未应用到 MySQL DSN: %s", dsn)
	}
}

// TestParseOptions 解析 k=v;k=v 形式。
func TestParseOptions(t *testing.T) {
	c := Conn{Options: "sslmode=require; connect_timeout=5;"}
	o := c.parseOptions()
	if o["sslmode"] != "require" || o["connect_timeout"] != "5" {
		t.Errorf("parseOptions 结果错误: %v", o)
	}
}
