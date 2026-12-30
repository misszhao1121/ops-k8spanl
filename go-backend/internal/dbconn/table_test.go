package dbconn

import (
	"strings"
	"testing"
)

// TestTableDataPaging 验证分页读取、条件过滤与总数统计。
func TestTableDataPaging(t *testing.T) {
	conn := testConn(t)
	m, err := TableData(&conn, "", "users", "", 1, 1)
	if err != nil {
		t.Fatalf("分页读取失败: %v", err)
	}
	if m["total"].(int64) != 2 {
		t.Errorf("total = %v, want 2", m["total"])
	}
	if m["rowCount"].(int) != 1 {
		t.Errorf("第 1 页行数 = %v, want 1", m["rowCount"])
	}
	// 过滤条件
	m2, err := TableData(&conn, "", "users", "name = 'alice'", 1, 50)
	if err != nil {
		t.Fatalf("过滤读取失败: %v", err)
	}
	if m2["total"].(int64) != 1 {
		t.Errorf("过滤后 total = %v, want 1", m2["total"])
	}
	// WHERE 注入防护
	if _, err := TableData(&conn, "", "users", "1=1; DROP TABLE users", 1, 50); err == nil {
		t.Error("WHERE 含分号应被拒绝")
	}
}

// TestTableRowCRUD 验证行增删改（按主键）。
func TestTableRowCRUD(t *testing.T) {
	conn := testConn(t)
	// 插入
	affected, err := InsertRow(&conn, "", "users", map[string]any{"name": "carol", "age": float64(28)})
	if err != nil || affected != 1 {
		t.Fatalf("插入失败: affected=%d err=%v", affected, err)
	}
	// 插入未知字段应被拒绝
	if _, err := InsertRow(&conn, "", "users", map[string]any{"nope": 1}); err == nil {
		t.Error("未知字段应被拒绝")
	}
	// 更新
	affected, err = UpdateRow(&conn, "", "users", map[string]any{"id": float64(3)}, map[string]any{"age": float64(29)})
	if err != nil || affected != 1 {
		t.Fatalf("更新失败: affected=%d err=%v", affected, err)
	}
	res, _ := Query(&conn, "SELECT age FROM users WHERE id = 3")
	if res.Rows[0][0] != int64(29) {
		t.Errorf("更新未生效: %v", res.Rows)
	}
	// 删除
	affected, err = DeleteRow(&conn, "", "users", map[string]any{"id": float64(3)})
	if err != nil || affected != 1 {
		t.Fatalf("删除失败: affected=%d err=%v", affected, err)
	}
	res2, _ := Query(&conn, "SELECT COUNT(*) FROM users")
	if res2.Rows[0][0] != int64(2) {
		t.Errorf("删除后行数 = %v, want 2", res2.Rows[0][0])
	}
	// 无主键拒绝
	if _, err := DeleteRow(&conn, "", "users", map[string]any{}); err == nil {
		t.Error("空主键应被拒绝")
	}
}

// TestTableColumnDDL 验证新增/删除字段的校验与执行。
func TestTableColumnDDL(t *testing.T) {
	conn := testConn(t)
	if err := AddColumn(&conn, "", "users", "email", "TEXT", true, "", ""); err != nil {
		t.Fatalf("新增字段失败: %v", err)
	}
	cols, err := TableColumns(&conn, "", "users")
	if err != nil {
		t.Fatalf("读取字段失败: %v", err)
	}
	list := cols["columns"].([]TableColumn)
	found := false
	for _, c := range list {
		if c.Name == "email" {
			found = true
		}
	}
	if !found {
		t.Errorf("新增字段未生效: %+v", list)
	}
	// 非法标识符与类型应被拒绝
	if err := AddColumn(&conn, "", "users", "bad name", "TEXT", true, "", ""); err == nil {
		t.Error("非法字段名应被拒绝")
	}
	if err := AddColumn(&conn, "", "users", "x", "TEXT; DROP TABLE users", true, "", ""); err == nil {
		t.Error("非法字段类型应被拒绝")
	}
	if err := AddColumn(&conn, "", "users", "x", "TEXT", true, "1; DROP TABLE users", ""); err == nil {
		t.Error("非法默认值应被拒绝")
	}
	// 删除字段
	if err := DropColumn(&conn, "", "users", "email"); err != nil {
		t.Fatalf("删除字段失败: %v", err)
	}
}

// TestTableIndexDDL 验证索引创建/删除。
func TestTableIndexDDL(t *testing.T) {
	conn := testConn(t)
	if err := CreateIndex(&conn, "", "users", "idx_users_name", []string{"name"}, false); err != nil {
		t.Fatalf("创建索引失败: %v", err)
	}
	out, err := Meta(&conn, "indexes", "", "users")
	if err != nil {
		t.Fatalf("读取索引失败: %v", err)
	}
	list := out.(map[string]any)["indexes"].([]IndexInfo)
	found := false
	for _, i := range list {
		if i.Name == "idx_users_name" {
			found = true
		}
	}
	if !found {
		t.Errorf("索引未创建: %+v", list)
	}
	if err := DropIndex(&conn, "", "users", "idx_users_name"); err != nil {
		t.Fatalf("删除索引失败: %v", err)
	}
	// 非法索引名
	if err := CreateIndex(&conn, "", "users", "bad;name", []string{"name"}, false); err == nil {
		t.Error("非法索引名应被拒绝")
	}
	if err := CreateIndex(&conn, "", "users", "idx2", []string{"bad col"}, false); err == nil {
		t.Error("非法索引字段应被拒绝")
	}
}

// TestParseIndexColumns 验证从建索引语句解析列名。
func TestParseIndexColumns(t *testing.T) {
	cases := []struct {
		def  string
		want []string
	}{
		{"CREATE INDEX `idx` ON `t` (`name`, `age`)", []string{"name", "age"}},
		{"CREATE UNIQUE INDEX idx2 ON t(name)", []string{"name"}},
		{"CREATE INDEX \"idx3\" ON \"t\" (\"a\")", []string{"a"}},
		{"CREATE INDEX idx4 ON t(name DESC)", []string{"name"}},
		// PostgreSQL 的 indexdef：USING btree (a, b)
		{"CREATE UNIQUE INDEX t_account_i_account ON public.t_account USING btree (f_account_id, f_deleted_at)", []string{"f_account_id", "f_deleted_at"}},
	}
	for _, c := range cases {
		got := parseIndexColumns(c.def)
		if len(got) != len(c.want) {
			t.Errorf("parseIndexColumns(%q) = %v, want %v", c.def, got, c.want)
			continue
		}
		for i := range got {
			if got[i] != c.want[i] {
				t.Errorf("parseIndexColumns(%q)[%d] = %q, want %q", c.def, i, got[i], c.want[i])
			}
		}
	}
}

// TestSQLiteIndexListColumns 验证 SQLite 索引列表包含列名（表格管理索引页需要）。
func TestSQLiteIndexListColumns(t *testing.T) {
	conn := testConn(t)
	if err := CreateIndex(&conn, "", "users", "idx_users_name", []string{"name"}, false); err != nil {
		t.Fatalf("创建索引失败: %v", err)
	}
	out, err := Meta(&conn, "indexes", "", "users")
	if err != nil {
		t.Fatalf("读取索引失败: %v", err)
	}
	list := out.(map[string]any)["indexes"].([]IndexInfo)
	found := false
	for _, i := range list {
		if i.Name == "idx_users_name" {
			found = true
			if len(i.Columns) != 1 || i.Columns[0] != "name" {
				t.Errorf("索引列 = %v, want [name]", i.Columns)
			}
		}
	}
	if !found {
		t.Errorf("未找到索引: %+v", list)
	}
}

// TestSQLiteSchemaPrefixedOps 验证 SQLite 传入 schema（main）时各操作仍可执行。
// 回归：前端把 SQLite 的 schema 固定为 main 传给后端，CREATE INDEX 若把
// schema 加在表名前会报 near "." syntax error。
func TestSQLiteSchemaPrefixedOps(t *testing.T) {
	conn := testConn(t)
	if err := CreateIndex(&conn, "main", "users", "idx_main_name", []string{"name"}, false); err != nil {
		t.Fatalf("带 schema 创建索引失败: %v", err)
	}
	if err := DropIndex(&conn, "main", "users", "idx_main_name"); err != nil {
		t.Fatalf("带 schema 删除索引失败: %v", err)
	}
	if _, err := TableData(&conn, "main", "users", "", 1, 10); err != nil {
		t.Fatalf("带 schema 分页读取失败: %v", err)
	}
	if _, err := TableColumns(&conn, "main", "users"); err != nil {
		t.Fatalf("带 schema 读取字段失败: %v", err)
	}
	if _, err := InsertRow(&conn, "main", "users", map[string]any{"name": "frank", "age": float64(33)}); err != nil {
		t.Fatalf("带 schema 插入失败: %v", err)
	}
	if _, err := UpdateRow(&conn, "main", "users", map[string]any{"id": float64(3)}, map[string]any{"age": float64(34)}); err != nil {
		t.Fatalf("带 schema 更新失败: %v", err)
	}
	if _, err := DeleteRow(&conn, "main", "users", map[string]any{"id": float64(3)}); err != nil {
		t.Fatalf("带 schema 删除失败: %v", err)
	}
	if err := AddColumn(&conn, "main", "users", "note", "TEXT", true, "", ""); err != nil {
		t.Fatalf("带 schema 新增字段失败: %v", err)
	}
	if err := DropColumn(&conn, "main", "users", "note"); err != nil {
		t.Fatalf("带 schema 删除字段失败: %v", err)
	}
	if _, err := TableStats(&conn, "main", "users"); err != nil {
		t.Fatalf("带 schema 读取统计失败: %v", err)
	}
	if _, err := TableDDL(&conn, "main", "users"); err != nil {
		t.Fatalf("带 schema 读取 DDL 失败: %v", err)
	}
}

// TestTableStatsAndDDL 验证统计信息与建表语句。
func TestTableStatsAndDDL(t *testing.T) {
	conn := testConn(t)
	m, err := TableStats(&conn, "", "users")
	if err != nil {
		t.Fatalf("读取统计失败: %v", err)
	}
	if m["rowCount"].(int64) != 2 {
		t.Errorf("rowCount = %v, want 2", m["rowCount"])
	}
	ddl, err := TableDDL(&conn, "", "users")
	if err != nil {
		t.Fatalf("读取 DDL 失败: %v", err)
	}
	if !strings.Contains(strings.ToUpper(ddl), "CREATE TABLE") {
		t.Errorf("DDL 应包含 CREATE TABLE: %s", ddl)
	}
}
