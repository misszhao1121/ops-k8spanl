package dbconn

// query.go — SQL 执行、元数据浏览与常用操作。
//
// 安全约束：
//   - 查询结果默认最多返回 MaxRows 行，防止大结果集撑爆 32 位进程内存
//   - SQL 语句限制最大长度，超时由 context 控制
//   - 写操作（INSERT/UPDATE/DELETE/DDL）与查询走同一执行入口，
//     由上层路由根据语句类型决定是否记录审计

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"
)

const (
	// MaxRows 单次查询返回的最大行数。
	MaxRows = 1000
	// MaxSQLLen SQL 语句最大长度。
	MaxSQLLen = 100000
	// QueryTimeout 单条 SQL 执行超时。
	QueryTimeout = 60 * time.Second
)

// Column 是结果集的一列元信息。
type Column struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

// QueryResult 是一次 SQL 执行的结果。
type QueryResult struct {
	Columns      []Column `json:"columns"`
	Rows         [][]any  `json:"rows"`
	RowCount     int      `json:"rowCount"`
	Truncated    bool     `json:"truncated"`
	ElapsedMs    int64    `json:"elapsedMs"`
	Statement    string   `json:"statement"`
	IsMutation   bool     `json:"isMutation"`
	RowsAffected int64    `json:"rowsAffected,omitempty"`
}

// sqlRunner 抽象 *sql.DB 与 *sql.Tx 的公共执行能力，
// 使同一条语句既能在自动提交的短连接上执行，也能在显式事务中执行。
type sqlRunner interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

// validateStatement 校验语句非空且长度在限制内。
func validateStatement(statement string) (string, error) {
	statement = strings.TrimSpace(statement)
	if statement == "" {
		return "", fmt.Errorf("SQL 语句不能为空")
	}
	if len(statement) > MaxSQLLen {
		return "", fmt.Errorf("SQL 语句过长（上限 %d 字符）", MaxSQLLen)
	}
	return statement, nil
}

// Query 执行一条 SQL（查询或写操作统一入口）。
func Query(conn *Conn, statement string) (*QueryResult, error) {
	statement, err := validateStatement(statement)
	if err != nil {
		return nil, err
	}

	db, err := conn.Open()
	if err != nil {
		return nil, err
	}
	defer db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), QueryTimeout)
	defer cancel()

	return runStatement(ctx, db, statement, time.Now())
}

// runStatement 在给定执行器（*sql.DB 或 *sql.Tx）上运行单条语句。
func runStatement(ctx context.Context, ex sqlRunner, statement string, start time.Time) (*QueryResult, error) {
	res := &QueryResult{Columns: []Column{}, Rows: [][]any{}, Statement: statement,
		IsMutation: isMutation(statement)}

	if res.IsMutation {
		r, err := ex.ExecContext(ctx, statement)
		if err != nil {
			return nil, err
		}
		if affected, e := r.RowsAffected(); e == nil {
			res.RowsAffected = affected
		}
		res.ElapsedMs = time.Since(start).Milliseconds()
		return res, nil
	}

	rows, err := ex.QueryContext(ctx, statement)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	cols, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	types, _ := rows.ColumnTypes()
	for i, name := range cols {
		c := Column{Name: name}
		if i < len(types) && types[i] != nil {
			c.Type = types[i].DatabaseTypeName()
		}
		res.Columns = append(res.Columns, c)
	}

	for rows.Next() {
		if len(res.Rows) >= MaxRows {
			res.Truncated = true
			break
		}
		raw := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range raw {
			ptrs[i] = &raw[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		res.Rows = append(res.Rows, normalizeRow(raw))
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	res.RowCount = len(res.Rows)
	res.ElapsedMs = time.Since(start).Milliseconds()
	return res, nil
}

// normalizeRow 把驱动返回的字节/数值等转成可 JSON 序列化的值。
func normalizeRow(raw []any) []any {
	out := make([]any, len(raw))
	for i, v := range raw {
		switch x := v.(type) {
		case []byte:
			// 尽量按 UTF-8 文本返回，二进制保留 base64（交给 json 处理）
			s := string(x)
			if isPrintable(s) {
				out[i] = s
			} else {
				out[i] = x
			}
		case time.Time:
			out[i] = x.Format("2006-01-02T15:04:05Z07:00")
		case nil:
			out[i] = nil
		default:
			out[i] = v
		}
	}
	return out
}

func isPrintable(s string) bool {
	for _, r := range s {
		if r < 0x20 && r != '\t' && r != '\n' && r != '\r' {
			return false
		}
	}
	return true
}

// IsMutation 判断 SQL 是否包含写操作（导出供业务层使用）。
//
// 多语句中的写操作同样会被识别——
// MySQL 开启 multiStatements 后，"SELECT 1; DROP TABLE t" 会被整体执行。
func IsMutation(sqlText string) bool { return isMutation(sqlText) }

// isMutation 判断 SQL 是否包含写操作。
//
// 不能只看首条语句：MySQL 开启了 multiStatements 后，
// "SELECT 1; DROP TABLE users" 这类语句会被驱动整体执行，
// 仅按前缀判断会漏判，导致写操作未打标记、审计记录不准确。
//
// 做法：按语句分隔符拆分后逐条判断前缀；
// 另外 WITH ... INSERT/UPDATE/DELETE 也要识别。
func isMutation(sqlText string) bool {
	for _, stmt := range splitStatements(sqlText) {
		if stmtIsMutation(stmt) {
			return true
		}
	}
	return false
}

// stmtIsMutation 判断单条语句是否为写操作。
func stmtIsMutation(stmt string) bool {
	upper := strings.ToUpper(strings.TrimSpace(stmt))
	if upper == "" {
		return false
	}
	for _, kw := range []string{
		"INSERT ", "UPDATE ", "DELETE ", "CREATE ", "ALTER ", "DROP ",
		"TRUNCATE ", "REPLACE ", "GRANT ", "REVOKE ", "MERGE ",
	} {
		if strings.HasPrefix(upper, kw) {
			return true
		}
	}
	// WITH ... INSERT/UPDATE/DELETE/MERGE
	if strings.HasPrefix(upper, "WITH ") {
		for _, kw := range []string{"INSERT ", "UPDATE ", "DELETE ", "MERGE "} {
			if strings.Contains(upper, " "+kw) {
				return true
			}
		}
	}
	return false
}

// splitStatements 按分号拆分多条 SQL（忽略字符串字面量内的分号）。
func splitStatements(sqlText string) []string {
	var out []string
	var cur strings.Builder
	inSingle, inDouble, inBacktick := false, false, false
	for _, r := range sqlText {
		switch {
		case r == '\'' && !inDouble && !inBacktick:
			inSingle = !inSingle
		case r == '"' && !inSingle && !inBacktick:
			inDouble = !inDouble
		case r == '`' && !inSingle && !inDouble:
			inBacktick = !inBacktick
		case r == ';' && !inSingle && !inDouble && !inBacktick:
			if s := strings.TrimSpace(cur.String()); s != "" {
				out = append(out, s)
			}
			cur.Reset()
			continue
		}
		cur.WriteRune(r)
	}
	if s := strings.TrimSpace(cur.String()); s != "" {
		out = append(out, s)
	}
	return out
}

// --- 元数据浏览 ---

// TableInfo 是一张表的信息。
type TableInfo struct {
	Name    string `json:"name"`
	Schema  string `json:"schema,omitempty"`
	Type    string `json:"type"` // TABLE / VIEW
	Rows    int64  `json:"rows,omitempty"`
	Comment string `json:"comment,omitempty"`
}

// ColumnInfo 是一列的信息。
type ColumnInfo struct {
	Name       string `json:"name"`
	Type       string `json:"type"`
	Nullable   bool   `json:"nullable"`
	Default    string `json:"default,omitempty"`
	PrimaryKey bool   `json:"primaryKey"`
	Comment    string `json:"comment,omitempty"`
}

// IndexInfo 是一个索引的信息。
type IndexInfo struct {
	Name    string   `json:"name"`
	Columns []string `json:"columns"`
	Unique  bool     `json:"unique"`
}

// Meta 返回数据库元数据（库/表/列/索引）。
func Meta(conn *Conn, object, schema, table string) (any, error) {
	db, err := conn.Open()
	if err != nil {
		return nil, err
	}
	defer db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), QueryTimeout)
	defer cancel()

	switch object {
	case "databases":
		return listDatabases(ctx, db, conn.Kind)
	case "tables":
		return listTables(ctx, db, conn.Kind, schema)
	case "columns":
		if table == "" {
			return nil, fmt.Errorf("缺少表名")
		}
		return listColumns(ctx, db, conn.Kind, schema, table)
	case "indexes":
		if table == "" {
			return nil, fmt.Errorf("缺少表名")
		}
		return listIndexes(ctx, db, conn.Kind, schema, table)
	default:
		return nil, fmt.Errorf("不支持的元数据对象：%s", object)
	}
}

func listDatabases(ctx context.Context, db *sql.DB, kind Kind) (any, error) {
	var q string
	switch kind {
	case KindMySQL:
		q = "SHOW DATABASES"
	case KindPostgres:
		// 返回当前连接库内的 schema（namespace），而非 pg_database 的库列表。
		//
		// 前端把这一列当作「库/表树」的第一层，点击后以 schema 参数调用
		// listTables（查 pg_tables 的 schemaname）。若返回 pg_database，
		// 点击其他 database 名会在当前库里找同名 schema，结果必然「无表」。
		q = `SELECT nspname FROM pg_namespace
			WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema'
			ORDER BY nspname`
	case KindSQLServer:
		q = "SELECT name FROM sys.databases ORDER BY name"
	case KindOracle:
		q = "SELECT username FROM all_users ORDER BY username"
	case KindSQLite:
		return map[string]any{"databases": []string{"main"}}, nil
	}
	rows, err := db.QueryContext(ctx, q)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err == nil {
			out = append(out, name)
		}
	}
	return map[string]any{"databases": out}, nil
}

func listTables(ctx context.Context, db *sql.DB, kind Kind, schema string) (any, error) {
	var q string
	var args []any
	switch kind {
	case KindMySQL:
		dbName := schema
		if dbName == "" {
			// 用当前库
			q = "SHOW FULL TABLES"
		} else {
			q = "SHOW FULL TABLES FROM `" + escapeIdent(dbName) + "`"
		}
	case KindPostgres:
		q = `SELECT schemaname, tablename, 'TABLE' FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')`
		if schema != "" {
			q += " AND schemaname = $1"
			args = append(args, schema)
		}
		q += " UNION ALL SELECT schemaname, viewname, 'VIEW' FROM pg_views WHERE schemaname NOT IN ('pg_catalog','information_schema')"
		if schema != "" {
			q += " AND schemaname = $1"
		}
		q += " ORDER BY 1,2"
	case KindSQLServer:
		q = "SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES ORDER BY TABLE_SCHEMA, TABLE_NAME"
	case KindOracle:
		q = "SELECT owner, table_name, 'TABLE' FROM all_tables ORDER BY owner, table_name"
	case KindSQLite:
		q = "SELECT name, 'TABLE' FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' UNION ALL SELECT name, 'VIEW' FROM sqlite_master WHERE type='view' ORDER BY name"
	}
	rows, err := db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []TableInfo{}
	for rows.Next() {
		var t TableInfo
		switch kind {
		case KindMySQL:
			var name, typ string
			if err := rows.Scan(&name, &typ); err == nil {
				t.Name = name
				t.Schema = schema
				if strings.Contains(strings.ToLower(typ), "view") {
					t.Type = "VIEW"
				} else {
					t.Type = "TABLE"
				}
			}
		case KindSQLite:
			var name, typ string
			if err := rows.Scan(&name, &typ); err == nil {
				t.Name = name
				t.Type = typ
			}
		default:
			var a, b, c string
			if err := rows.Scan(&a, &b, &c); err == nil {
				t.Schema = a
				t.Name = b
				t.Type = strings.TrimSpace(c)
			}
		}
		if t.Name != "" {
			out = append(out, t)
		}
	}
	return map[string]any{"tables": out}, nil
}

func listColumns(ctx context.Context, db *sql.DB, kind Kind, schema, table string) (any, error) {
	var q string
	var args []any
	switch kind {
	case KindMySQL:
		q = "SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_COMMENT FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = ?"
		args = append(args, table)
		if schema != "" {
			q += " AND TABLE_SCHEMA = ?"
			args = append(args, schema)
		}
		q += " ORDER BY ORDINAL_POSITION"
	case KindPostgres:
		q = `SELECT column_name, data_type, is_nullable, column_default, '' FROM information_schema.columns WHERE table_name = $1`
		args = append(args, table)
		if schema != "" {
			q += " AND table_schema = $2"
			args = append(args, schema)
		}
		q += " ORDER BY ordinal_position"
	case KindSQLServer:
		q = `SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, '' FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = ?`
		args = append(args, table)
		if schema != "" {
			q += " AND TABLE_SCHEMA = ?"
			args = append(args, schema)
		}
		q += " ORDER BY ORDINAL_POSITION"
	case KindOracle:
		q = `SELECT column_name, data_type, nullable, data_default, '' FROM all_tab_columns WHERE table_name = upper(:1)`
		args = append(args, table)
		if schema != "" {
			q += " AND owner = upper(:2)"
			args = append(args, schema)
		}
		q += " ORDER BY column_id"
	case KindSQLite:
		q = "PRAGMA table_info(`" + escapeIdent(table) + "`)"
	}
	rows, err := db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ColumnInfo{}
	for rows.Next() {
		var c ColumnInfo
		switch kind {
		case KindSQLite:
			var cid int
			var name, typ string
			var notnull, pk int
			var dflt sql.NullString
			if err := rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk); err == nil {
				c.Name = name
				c.Type = typ
				c.Nullable = notnull == 0
				c.PrimaryKey = pk > 0
				if dflt.Valid {
					c.Default = dflt.String
				}
			}
		default:
			var nullable, comment string
			var dv sql.NullString
			if err := rows.Scan(&c.Name, &c.Type, &nullable, &dv, &comment); err == nil {
				c.Nullable = strings.EqualFold(nullable, "YES") || nullable == "Y"
				if dv.Valid {
					c.Default = dv.String
				}
				c.Comment = comment
			}
		}
		if c.Name != "" {
			out = append(out, c)
		}
	}
	return map[string]any{"columns": out}, nil
}

func listIndexes(ctx context.Context, db *sql.DB, kind Kind, schema, table string) (any, error) {
	var q string
	var args []any
	switch kind {
	case KindMySQL:
		q = "SHOW INDEX FROM `" + escapeIdent(table) + "`"
	case KindPostgres:
		q = `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = $1`
		args = append(args, table)
		if schema != "" {
			q += " AND schemaname = $2"
			args = append(args, schema)
		}
	case KindSQLServer:
		q = `SELECT name FROM sys.indexes WHERE object_id = OBJECT_ID(?) AND name IS NOT NULL`
		args = append(args, table)
	case KindOracle:
		q = `SELECT index_name FROM all_indexes WHERE table_name = upper(:1)`
		args = append(args, table)
	case KindSQLite:
		// 直接查 sqlite_master：一次拿到索引名、唯一性与建索引语句，
		// 从语句里解析列名（避免在 PRAGMA index_list 未关闭时再查 index_info
		// 造成单连接等待）。
		q = "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name"
		args = append(args, table)
	}
	rows, err := db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []IndexInfo{}
	for rows.Next() {
		var idx IndexInfo
		switch kind {
		case KindMySQL:
			// SHOW INDEX 列较多，用通用扫描
			cols, _ := rows.Columns()
			vals := make([]any, len(cols))
			ptrs := make([]any, len(cols))
			for i := range vals {
				ptrs[i] = &vals[i]
			}
			if err := rows.Scan(ptrs...); err == nil {
				get := func(name string) string {
					for j, c := range cols {
						if strings.EqualFold(c, name) && vals[j] != nil {
							return fmt.Sprint(vals[j])
						}
					}
					return ""
				}
				idx.Name = get("Key_name")
				idx.Columns = []string{get("Column_name")}
				idx.Unique = get("Non_unique") == "0"
			}
		case KindPostgres:
			var name, def string
			if err := rows.Scan(&name, &def); err == nil {
				idx.Name = name
				idx.Unique = strings.Contains(strings.ToUpper(def), "UNIQUE")
				// 从定义里解析列名（如 USING btree (f_account_id, f_deleted_at)）
				idx.Columns = parseIndexColumns(def)
			}
		case KindSQLite:
			var name, def string
			if err := rows.Scan(&name, &def); err == nil {
				idx.Name = name
				idx.Unique = strings.Contains(strings.ToUpper(def), "UNIQUE INDEX")
				idx.Columns = parseIndexColumns(def)
			}
		default:
			var name string
			if err := rows.Scan(&name); err == nil {
				idx.Name = name
			}
		}
		if idx.Name != "" {
			out = append(out, idx)
		}
	}
	return map[string]any{"indexes": out}, nil
}

func escapeIdent(s string) string {
	return strings.ReplaceAll(s, "`", "``")
}

// parseIndexColumns 从建索引语句里解析列名，如：
//
//	CREATE INDEX `idx` ON `t` (`name`, `age`)
//
// 返回 ["name", "age"]；解析失败返回空切片。
func parseIndexColumns(def string) []string {
	out := []string{}
	i := strings.LastIndex(def, "(")
	j := strings.LastIndex(def, ")")
	if i < 0 || j <= i {
		return out
	}
	for _, part := range strings.Split(def[i+1:j], ",") {
		c := strings.TrimSpace(part)
		c = strings.Trim(c, "`\"[] ")
		// 去掉排序方向与长度前缀
		if k := strings.IndexAny(c, " ("); k > 0 {
			c = strings.TrimSpace(c[:k])
		}
		if c != "" {
			out = append(out, c)
		}
	}
	return out
}
