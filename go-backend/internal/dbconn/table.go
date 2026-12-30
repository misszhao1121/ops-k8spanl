package dbconn

// table.go — 表格管理：分页数据、行增删改、字段与索引 DDL、表统计与 DDL 展示。
//
// 与 query.go 的关系：
//   - query.go 负责「执行任意 SQL」；本文件负责「面向单张表的可视化操作」，
//     由服务端拼接语句并使用参数绑定，避免前端拼接 SQL 带来的注入面。
//   - 所有写操作仍走审计（路由层记录）。

import (
	"context"
	"database/sql"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// TableColumn 是表格管理中的字段详情。
type TableColumn struct {
	Name          string `json:"name"`
	Type          string `json:"type"`
	Nullable      bool   `json:"nullable"`
	Default       string `json:"default,omitempty"`
	PrimaryKey    bool   `json:"primaryKey"`
	AutoIncrement bool   `json:"autoIncrement,omitempty"`
	Comment       string `json:"comment,omitempty"`
}

// quoteIdent 按方言给标识符加引号。
func quoteIdent(kind Kind, name string) string {
	switch kind {
	case KindMySQL:
		return "`" + strings.ReplaceAll(name, "`", "``") + "`"
	case KindSQLServer:
		return "[" + strings.ReplaceAll(name, "]", "]]") + "]"
	default:
		return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
	}
}

// qualifiedTable 返回带 schema 前缀的表名。
func qualifiedTable(kind Kind, schema, table string) string {
	if schema == "" {
		return quoteIdent(kind, table)
	}
	return quoteIdent(kind, schema) + "." + quoteIdent(kind, table)
}

// ph 返回第 i 个（从 1 开始）参数占位符。
func ph(kind Kind, i int) string {
	switch kind {
	case KindPostgres:
		return "$" + strconv.Itoa(i)
	case KindSQLServer:
		return "@p" + strconv.Itoa(i)
	case KindOracle:
		return ":" + strconv.Itoa(i)
	default:
		return "?"
	}
}

// normalizeValue 把 JSON 解码后的数值转成驱动更易接受的类型。
func normalizeValue(v any) any {
	switch x := v.(type) {
	case float64:
		if x == float64(int64(x)) {
			return int64(x)
		}
		return x
	case nil:
		return nil
	default:
		return v
	}
}

// tableColumnNames 返回表的字段名集合（用于校验前端传来的字段名）。
func tableColumnNames(ctx context.Context, db *sql.DB, kind Kind, schema, table string) (map[string]bool, error) {
	out := map[string]bool{}
	switch kind {
	case KindMySQL:
		q := "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = ?"
		args := []any{table}
		if schema != "" {
			q += " AND TABLE_SCHEMA = ?"
			args = append(args, schema)
		}
		rows, err := db.QueryContext(ctx, q, args...)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var n string
			if err := rows.Scan(&n); err == nil {
				out[n] = true
			}
		}
	case KindPostgres:
		q := "SELECT column_name FROM information_schema.columns WHERE table_name = $1"
		args := []any{table}
		if schema != "" {
			q += " AND table_schema = $2"
			args = append(args, schema)
		}
		rows, err := db.QueryContext(ctx, q, args...)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var n string
			if err := rows.Scan(&n); err == nil {
				out[n] = true
			}
		}
	case KindSQLite:
		rows, err := db.QueryContext(ctx, "PRAGMA table_info("+quoteIdent(kind, table)+")")
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var cid int
			var name, typ string
			var notnull int
			var dflt sql.NullString
			var pk int
			if err := rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk); err == nil {
				out[name] = true
			}
		}
	default:
		// SQL Server / Oracle：用 listColumns 的通用查询
		cols, err := listColumns(ctx, db, kind, schema, table)
		if err != nil {
			return nil, err
		}
		if m, ok := cols.(map[string]any); ok {
			if list, ok := m["columns"].([]ColumnInfo); ok {
				for _, c := range list {
					out[c.Name] = true
				}
			}
		}
	}
	return out, nil
}

// pkColumns 返回表的主键列（按主键顺序）。
func pkColumns(ctx context.Context, db *sql.DB, kind Kind, schema, table string) ([]string, error) {
	out := []string{}
	switch kind {
	case KindSQLite:
		rows, err := db.QueryContext(ctx, "PRAGMA table_info("+quoteIdent(kind, table)+")")
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		type pkCol struct {
			ord  int
			name string
		}
		var list []pkCol
		for rows.Next() {
			var cid int
			var name, typ string
			var notnull int
			var dflt sql.NullString
			var pk int
			if err := rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk); err == nil && pk > 0 {
				list = append(list, pkCol{ord: pk, name: name})
			}
		}
		sort.Slice(list, func(i, j int) bool { return list[i].ord < list[j].ord })
		for _, c := range list {
			out = append(out, c.name)
		}
		return out, nil
	case KindMySQL:
		q := "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE WHERE TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY'"
		args := []any{table}
		if schema != "" {
			q += " AND TABLE_SCHEMA = ?"
			args = append(args, schema)
		} else {
			q += " AND TABLE_SCHEMA = DATABASE()"
		}
		q += " ORDER BY ORDINAL_POSITION"
		rows, err := db.QueryContext(ctx, q, args...)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var n string
			if err := rows.Scan(&n); err == nil {
				out = append(out, n)
			}
		}
		return out, nil
	case KindPostgres:
		q := `SELECT kcu.column_name FROM information_schema.table_constraints tc
			JOIN information_schema.key_column_usage kcu
			  ON tc.constraint_name = kcu.constraint_name
			 AND tc.table_schema = kcu.table_schema
			 AND tc.table_name = kcu.table_name
			WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_name = $1`
		args := []any{table}
		if schema != "" {
			q += " AND tc.table_schema = $2"
			args = append(args, schema)
		}
		q += " ORDER BY kcu.ordinal_position"
		rows, err := db.QueryContext(ctx, q, args...)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var n string
			if err := rows.Scan(&n); err == nil {
				out = append(out, n)
			}
		}
		return out, nil
	case KindSQLServer:
		q := `SELECT kcu.COLUMN_NAME FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
			JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
			  ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME AND tc.TABLE_SCHEMA = kcu.TABLE_SCHEMA
			WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY' AND tc.TABLE_NAME = ?`
		args := []any{table}
		if schema != "" {
			q += " AND tc.TABLE_SCHEMA = ?"
			args = append(args, schema)
		}
		q += " ORDER BY kcu.ORDINAL_POSITION"
		rows, err := db.QueryContext(ctx, q, args...)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var n string
			if err := rows.Scan(&n); err == nil {
				out = append(out, n)
			}
		}
		return out, nil
	case KindOracle:
		q := `SELECT cols.column_name FROM all_constraints cons
			JOIN all_cons_columns cols ON cons.constraint_name = cols.constraint_name AND cons.owner = cols.owner
			WHERE cons.constraint_type = 'P' AND cons.table_name = upper(:1)`
		args := []any{table}
		if schema != "" {
			q += " AND cons.owner = upper(:2)"
			args = append(args, schema)
		}
		q += " ORDER BY cols.position"
		rows, err := db.QueryContext(ctx, q, args...)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var n string
			if err := rows.Scan(&n); err == nil {
				out = append(out, n)
			}
		}
		return out, nil
	}
	return out, nil
}

// TableColumns 返回字段详情（含主键标记），供表格管理「字段」页使用。
func TableColumns(conn *Conn, schema, table string) (map[string]any, error) {
	if table == "" {
		return nil, fmt.Errorf("缺少表名")
	}
	db, err := conn.Open()
	if err != nil {
		return nil, err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), QueryTimeout)
	defer cancel()

	raw, err := listColumns(ctx, db, conn.Kind, schema, table)
	if err != nil {
		return nil, err
	}
	pks, err := pkColumns(ctx, db, conn.Kind, schema, table)
	if err != nil {
		return nil, err
	}
	pkSet := map[string]bool{}
	for _, p := range pks {
		pkSet[p] = true
	}
	out := []TableColumn{}
	if m, ok := raw.(map[string]any); ok {
		if list, ok := m["columns"].([]ColumnInfo); ok {
			for _, c := range list {
				tc := TableColumn{Name: c.Name, Type: c.Type, Nullable: c.Nullable,
					Default: c.Default, PrimaryKey: pkSet[c.Name] || c.PrimaryKey, Comment: c.Comment}
				out = append(out, tc)
			}
		}
	}
	return map[string]any{"columns": out, "primaryKey": pks}, nil
}

// TableData 分页读取表数据。
func TableData(conn *Conn, schema, table, where string, page, size int) (map[string]any, error) {
	if table == "" {
		return nil, fmt.Errorf("缺少表名")
	}
	if page < 1 {
		page = 1
	}
	if size <= 0 {
		size = 50
	}
	if size > 200 {
		size = 200
	}
	where = strings.TrimSpace(where)
	where = strings.TrimRight(where, "; ")
	if err := validateWhere(where); err != nil {
		return nil, err
	}
	db, err := conn.Open()
	if err != nil {
		return nil, err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), QueryTimeout)
	defer cancel()

	tbl := qualifiedTable(conn.Kind, schema, table)
	countSQL := "SELECT COUNT(*) FROM " + tbl
	if where != "" {
		countSQL += " WHERE " + where
	}
	var total int64
	if err := db.QueryRowContext(ctx, countSQL).Scan(&total); err != nil {
		return nil, err
	}

	// LIMIT/OFFSET：Oracle 不支持 LIMIT，用 FETCH FIRST（12c+）
	var q string
	offset := (page - 1) * size
	if conn.Kind == KindOracle {
		q = "SELECT * FROM " + tbl
		if where != "" {
			q += " WHERE " + where
		}
		q += fmt.Sprintf(" OFFSET %d ROWS FETCH NEXT %d ROWS ONLY", offset, size)
	} else if conn.Kind == KindSQLServer {
		q = "SELECT * FROM " + tbl
		if where != "" {
			q += " WHERE " + where
		}
		q += fmt.Sprintf(" ORDER BY (SELECT NULL) OFFSET %d ROWS FETCH NEXT %d ROWS ONLY", offset, size)
	} else {
		q = "SELECT * FROM " + tbl
		if where != "" {
			q += " WHERE " + where
		}
		q += fmt.Sprintf(" LIMIT %d OFFSET %d", size, offset)
	}
	start := time.Now()
	res, err := runStatement(ctx, db, q, start)
	if err != nil {
		return nil, err
	}
	pks, _ := pkColumns(ctx, db, conn.Kind, schema, table)
	return map[string]any{
		"columns": res.Columns, "rows": res.Rows, "rowCount": res.RowCount,
		"total": total, "page": page, "size": size, "elapsedMs": res.ElapsedMs,
		"primaryKey": pks,
	}, nil
}

// validateWhere 限制 WHERE 条件不能堆叠语句或夹带注释。
func validateWhere(where string) error {
	if where == "" {
		return nil
	}
	if strings.ContainsAny(where, ";") {
		return fmt.Errorf("WHERE 条件不能包含分号")
	}
	if strings.Contains(where, "--") || strings.Contains(where, "/*") {
		return fmt.Errorf("WHERE 条件不能包含注释")
	}
	if len(where) > 2000 {
		return fmt.Errorf("WHERE 条件过长")
	}
	return nil
}

// InsertRow 插入一行（values 仅包含要写入的字段）。
func InsertRow(conn *Conn, schema, table string, values map[string]any) (int64, error) {
	if table == "" {
		return 0, fmt.Errorf("缺少表名")
	}
	if len(values) == 0 {
		return 0, fmt.Errorf("没有要写入的字段")
	}
	db, err := conn.Open()
	if err != nil {
		return 0, err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), QueryTimeout)
	defer cancel()

	known, err := tableColumnNames(ctx, db, conn.Kind, schema, table)
	if err != nil {
		return 0, err
	}
	keys := make([]string, 0, len(values))
	for k := range values {
		if !known[k] {
			return 0, fmt.Errorf("字段不存在：%s", k)
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var q strings.Builder
	q.WriteString("INSERT INTO " + qualifiedTable(conn.Kind, schema, table) + " (")
	args := make([]any, 0, len(keys))
	for i, k := range keys {
		if i > 0 {
			q.WriteString(", ")
		}
		q.WriteString(quoteIdent(conn.Kind, k))
		args = append(args, normalizeValue(values[k]))
	}
	q.WriteString(") VALUES (")
	for i := range keys {
		if i > 0 {
			q.WriteString(", ")
		}
		q.WriteString(ph(conn.Kind, i+1))
	}
	q.WriteString(")")
	r, err := db.ExecContext(ctx, q.String(), args...)
	if err != nil {
		return 0, err
	}
	affected, _ := r.RowsAffected()
	return affected, nil
}

// UpdateRow 按主键更新一行。
func UpdateRow(conn *Conn, schema, table string, pk map[string]any, values map[string]any) (int64, error) {
	if table == "" {
		return 0, fmt.Errorf("缺少表名")
	}
	if len(pk) == 0 {
		return 0, fmt.Errorf("该表没有主键，无法定位要更新的行")
	}
	if len(values) == 0 {
		return 0, fmt.Errorf("没有要更新的字段")
	}
	db, err := conn.Open()
	if err != nil {
		return 0, err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), QueryTimeout)
	defer cancel()

	known, err := tableColumnNames(ctx, db, conn.Kind, schema, table)
	if err != nil {
		return 0, err
	}
	keys := make([]string, 0, len(values))
	for k := range values {
		if !known[k] {
			return 0, fmt.Errorf("字段不存在：%s", k)
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)
	pkKeys := make([]string, 0, len(pk))
	for k := range pk {
		if !known[k] {
			return 0, fmt.Errorf("主键字段不存在：%s", k)
		}
		pkKeys = append(pkKeys, k)
	}
	sort.Strings(pkKeys)

	var q strings.Builder
	q.WriteString("UPDATE " + qualifiedTable(conn.Kind, schema, table) + " SET ")
	args := make([]any, 0, len(keys)+len(pkKeys))
	for i, k := range keys {
		if i > 0 {
			q.WriteString(", ")
		}
		q.WriteString(quoteIdent(conn.Kind, k) + " = " + ph(conn.Kind, len(args)+1))
		args = append(args, normalizeValue(values[k]))
	}
	q.WriteString(" WHERE ")
	for i, k := range pkKeys {
		if i > 0 {
			q.WriteString(" AND ")
		}
		q.WriteString(quoteIdent(conn.Kind, k) + " = " + ph(conn.Kind, len(args)+1))
		args = append(args, normalizeValue(pk[k]))
	}
	r, err := db.ExecContext(ctx, q.String(), args...)
	if err != nil {
		return 0, err
	}
	affected, _ := r.RowsAffected()
	return affected, nil
}

// DeleteRow 按主键删除一行。
func DeleteRow(conn *Conn, schema, table string, pk map[string]any) (int64, error) {
	if table == "" {
		return 0, fmt.Errorf("缺少表名")
	}
	if len(pk) == 0 {
		return 0, fmt.Errorf("该表没有主键，无法定位要删除的行")
	}
	db, err := conn.Open()
	if err != nil {
		return 0, err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), QueryTimeout)
	defer cancel()

	pkKeys := make([]string, 0, len(pk))
	for k := range pk {
		pkKeys = append(pkKeys, k)
	}
	sort.Strings(pkKeys)
	var q strings.Builder
	q.WriteString("DELETE FROM " + qualifiedTable(conn.Kind, schema, table) + " WHERE ")
	args := make([]any, 0, len(pkKeys))
	for i, k := range pkKeys {
		if i > 0 {
			q.WriteString(" AND ")
		}
		q.WriteString(quoteIdent(conn.Kind, k) + " = " + ph(conn.Kind, len(args)+1))
		args = append(args, normalizeValue(pk[k]))
	}
	r, err := db.ExecContext(ctx, q.String(), args...)
	if err != nil {
		return 0, err
	}
	affected, _ := r.RowsAffected()
	return affected, nil
}

// identRe 标识符（允许 Unicode 字母数字与下划线）。
var identRe = regexp.MustCompile(`^[\p{L}_][\p{L}\p{N}_]*$`)

// typeRe 字段类型：允许字母数字、空格、括号与逗号（如 VARCHAR(255)、DECIMAL(10,2)）。
var typeRe = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_ ]*(\([0-9, ]+\))?(\s+UNSIGNED)?$`)

// defaultRe 允许的默认值字面量。
var defaultRe = regexp.MustCompile(`^('([^']|'')*'|-?[0-9]+(\.[0-9]+)?|NULL|TRUE|FALSE|CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME|now\(\)|CURRENT_TIMESTAMP\(\))$`)

func validateIdent(name, what string) error {
	if name == "" {
		return fmt.Errorf("%s不能为空", what)
	}
	if !identRe.MatchString(name) {
		return fmt.Errorf("%s不合法：只允许字母、数字、下划线，且不能以数字开头", what)
	}
	return nil
}

// AddColumn 新增字段。
func AddColumn(conn *Conn, schema, table, name, dataType string, nullable bool, defaultVal, comment string) error {
	if err := validateIdent(table, "表名"); err != nil {
		return err
	}
	if err := validateIdent(name, "字段名"); err != nil {
		return err
	}
	dataType = strings.TrimSpace(dataType)
	if !typeRe.MatchString(dataType) {
		return fmt.Errorf("字段类型不合法：%s", dataType)
	}
	defaultVal = strings.TrimSpace(defaultVal)
	if defaultVal != "" && !defaultRe.MatchString(defaultVal) {
		return fmt.Errorf("默认值不合法（支持数字、单引号字符串、NULL、CURRENT_TIMESTAMP）")
	}
	db, err := conn.Open()
	if err != nil {
		return err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), QueryTimeout)
	defer cancel()

	var q string
	nullClause := ""
	if !nullable {
		nullClause = " NOT NULL"
	}
	defClause := ""
	if defaultVal != "" {
		defClause = " DEFAULT " + defaultVal
	}
	switch conn.Kind {
	case KindMySQL:
		q = "ALTER TABLE " + qualifiedTable(conn.Kind, schema, table) + " ADD COLUMN " + quoteIdent(conn.Kind, name) + " " + dataType + nullClause + defClause
		if comment != "" {
			q += " COMMENT '" + strings.ReplaceAll(comment, "'", "''") + "'"
		}
	case KindOracle:
		q = "ALTER TABLE " + qualifiedTable(conn.Kind, schema, table) + " ADD (" + quoteIdent(conn.Kind, name) + " " + dataType + defClause + nullClause + ")"
	default:
		q = "ALTER TABLE " + qualifiedTable(conn.Kind, schema, table) + " ADD COLUMN " + quoteIdent(conn.Kind, name) + " " + dataType + nullClause + defClause
	}
	if _, err := db.ExecContext(ctx, q); err != nil {
		return err
	}
	if comment != "" && conn.Kind == KindPostgres {
		_, _ = db.ExecContext(ctx, "COMMENT ON COLUMN "+qualifiedTable(conn.Kind, schema, table)+"."+quoteIdent(conn.Kind, name)+" IS '"+strings.ReplaceAll(comment, "'", "''")+"'")
	}
	return nil
}

// DropColumn 删除字段。
func DropColumn(conn *Conn, schema, table, name string) error {
	if err := validateIdent(table, "表名"); err != nil {
		return err
	}
	if err := validateIdent(name, "字段名"); err != nil {
		return err
	}
	db, err := conn.Open()
	if err != nil {
		return err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), QueryTimeout)
	defer cancel()
	var q string
	if conn.Kind == KindOracle {
		q = "ALTER TABLE " + qualifiedTable(conn.Kind, schema, table) + " DROP (" + quoteIdent(conn.Kind, name) + ")"
	} else {
		q = "ALTER TABLE " + qualifiedTable(conn.Kind, schema, table) + " DROP COLUMN " + quoteIdent(conn.Kind, name)
	}
	_, err = db.ExecContext(ctx, q)
	return err
}

// CreateIndex 创建索引。
func CreateIndex(conn *Conn, schema, table, name string, columns []string, unique bool) error {
	if err := validateIdent(table, "表名"); err != nil {
		return err
	}
	if err := validateIdent(name, "索引名"); err != nil {
		return err
	}
	if len(columns) == 0 {
		return fmt.Errorf("请至少选择一个字段")
	}
	for _, c := range columns {
		if err := validateIdent(c, "索引字段"); err != nil {
			return err
		}
	}
	db, err := conn.Open()
	if err != nil {
		return err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), QueryTimeout)
	defer cancel()
	cols := make([]string, 0, len(columns))
	for _, c := range columns {
		cols = append(cols, quoteIdent(conn.Kind, c))
	}
	uniq := ""
	if unique {
		uniq = "UNIQUE "
	}
	var q string
	if conn.Kind == KindSQLite {
		// SQLite 的 CREATE INDEX 不允许表名带 schema 前缀（"main"."t" 会报
		// near "." syntax error）；schema 只能加在索引名上。
		idxName := quoteIdent(conn.Kind, name)
		if schema != "" {
			idxName = quoteIdent(conn.Kind, schema) + "." + idxName
		}
		q = "CREATE " + uniq + "INDEX " + idxName + " ON " + quoteIdent(conn.Kind, table) + " (" + strings.Join(cols, ", ") + ")"
	} else {
		q = "CREATE " + uniq + "INDEX " + quoteIdent(conn.Kind, name) + " ON " + qualifiedTable(conn.Kind, schema, table) + " (" + strings.Join(cols, ", ") + ")"
	}
	_, err = db.ExecContext(ctx, q)
	return err
}

// DropIndex 删除索引。
func DropIndex(conn *Conn, schema, table, name string) error {
	if err := validateIdent(name, "索引名"); err != nil {
		return err
	}
	db, err := conn.Open()
	if err != nil {
		return err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), QueryTimeout)
	defer cancel()
	var q string
	switch conn.Kind {
	case KindMySQL, KindSQLServer:
		q = "DROP INDEX " + quoteIdent(conn.Kind, name) + " ON " + qualifiedTable(conn.Kind, schema, table)
	case KindOracle:
		q = "DROP INDEX " + quoteIdent(conn.Kind, name)
	default:
		if schema != "" {
			q = "DROP INDEX " + quoteIdent(conn.Kind, schema) + "." + quoteIdent(conn.Kind, name)
		} else {
			q = "DROP INDEX " + quoteIdent(conn.Kind, name)
		}
	}
	_, err = db.ExecContext(ctx, q)
	return err
}

// TableStats 返回表统计信息（行数、大小、引擎、注释等，按方言尽力提供）。
func TableStats(conn *Conn, schema, table string) (map[string]any, error) {
	if table == "" {
		return nil, fmt.Errorf("缺少表名")
	}
	db, err := conn.Open()
	if err != nil {
		return nil, err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), QueryTimeout)
	defer cancel()
	out := map[string]any{"table": table, "schema": schema}

	var count int64
	if err := db.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+qualifiedTable(conn.Kind, schema, table)).Scan(&count); err == nil {
		out["rowCount"] = count
	}

	switch conn.Kind {
	case KindMySQL:
		q := "SHOW TABLE STATUS FROM " + quoteIdent(conn.Kind, schema)
		args := []any{}
		if schema == "" {
			q = "SHOW TABLE STATUS"
		}
		q += " LIKE ?"
		args = append(args, table)
		rows, err := db.QueryContext(ctx, q, args...)
		if err == nil {
			defer rows.Close()
			cols, _ := rows.Columns()
			if rows.Next() {
				vals := make([]any, len(cols))
				ptrs := make([]any, len(cols))
				for i := range vals {
					ptrs[i] = &vals[i]
				}
				if err := rows.Scan(ptrs...); err == nil {
					get := func(name string) any {
						for i, c := range cols {
							if strings.EqualFold(c, name) {
								return vals[i]
							}
						}
						return nil
					}
					if v := get("Engine"); v != nil {
						out["engine"] = fmt.Sprint(v)
					}
					if v := get("Collation"); v != nil {
						out["collation"] = fmt.Sprint(v)
					}
					if v := get("Comment"); v != nil {
						out["comment"] = fmt.Sprint(v)
					}
					if v := get("Data_length"); v != nil {
						if n, ok := toInt64(v); ok {
							out["sizeBytes"] = n
							out["sizePretty"] = prettyBytes(n)
						}
					}
					if v := get("Create_time"); v != nil {
						out["createdAt"] = fmt.Sprint(v)
					}
				}
			}
		}
	case KindPostgres:
		q := `SELECT c.reltuples::bigint, pg_total_relation_size(c.oid), obj_description(c.oid)
			FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE c.relname = $1`
		args := []any{table}
		if schema != "" {
			q += " AND n.nspname = $2"
			args = append(args, schema)
		}
		var est int64
		var size int64
		var comment sql.NullString
		if err := db.QueryRowContext(ctx, q, args...).Scan(&est, &size, &comment); err == nil {
			out["estimatedRows"] = est
			out["sizeBytes"] = size
			out["sizePretty"] = prettyBytes(size)
			if comment.Valid {
				out["comment"] = comment.String
			}
		}
	case KindSQLite:
		out["engine"] = "SQLite"
	case KindOracle:
		q := "SELECT num_rows, blocks FROM all_tables WHERE table_name = upper(:1)"
		args := []any{table}
		if schema != "" {
			q += " AND owner = upper(:2)"
			args = append(args, schema)
		}
		var num sql.NullInt64
		var blocks sql.NullInt64
		if err := db.QueryRowContext(ctx, q, args...).Scan(&num, &blocks); err == nil {
			if num.Valid {
				out["estimatedRows"] = num.Int64
			}
			if blocks.Valid {
				out["blocks"] = blocks.Int64
			}
		}
	}
	return out, nil
}

func toInt64(v any) (int64, bool) {
	switch x := v.(type) {
	case int64:
		return x, true
	case int:
		return int64(x), true
	case []byte:
		n, err := strconv.ParseInt(string(x), 10, 64)
		return n, err == nil
	case string:
		n, err := strconv.ParseInt(x, 10, 64)
		return n, err == nil
	case float64:
		return int64(x), true
	}
	return 0, false
}

func prettyBytes(n int64) string {
	const unit = 1024
	if n < unit {
		return fmt.Sprintf("%d B", n)
	}
	div, exp := int64(unit), 0
	for x := n / unit; x >= unit; x /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %cB", float64(n)/float64(div), "KMGTPE"[exp])
}

// TableDDL 返回表的建表语句（SQLite / MySQL 取真实 DDL，其余按元数据构造）。
func TableDDL(conn *Conn, schema, table string) (string, error) {
	if table == "" {
		return "", fmt.Errorf("缺少表名")
	}
	db, err := conn.Open()
	if err != nil {
		return "", err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), QueryTimeout)
	defer cancel()

	switch conn.Kind {
	case KindSQLite:
		var ddl sql.NullString
		if err := db.QueryRowContext(ctx, "SELECT sql FROM sqlite_master WHERE type IN ('table','view') AND name = ?", table).Scan(&ddl); err != nil {
			return "", err
		}
		parts := []string{}
		if ddl.Valid {
			parts = append(parts, ddl.String+";")
		}
		rows, err := db.QueryContext(ctx, "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name = ? AND sql IS NOT NULL", table)
		if err == nil {
			defer rows.Close()
			for rows.Next() {
				var s string
				if rows.Scan(&s) == nil {
					parts = append(parts, s+";")
				}
			}
		}
		return strings.Join(parts, "\n\n"), nil
	case KindMySQL:
		q := "SHOW CREATE TABLE " + qualifiedTable(conn.Kind, schema, table)
		rows, err := db.QueryContext(ctx, q)
		if err != nil {
			return "", err
		}
		defer rows.Close()
		cols, _ := rows.Columns()
		if rows.Next() {
			vals := make([]any, len(cols))
			ptrs := make([]any, len(cols))
			for i := range vals {
				ptrs[i] = &vals[i]
			}
			if err := rows.Scan(ptrs...); err == nil && len(vals) >= 2 {
				if b, ok := vals[1].([]byte); ok {
					return string(b), nil
				}
				return fmt.Sprint(vals[1]), nil
			}
		}
		return "", fmt.Errorf("未获取到建表语句")
	}

	// PostgreSQL / SQL Server / Oracle：按字段与索引元数据构造
	cols, err := TableColumns(conn, schema, table)
	if err != nil {
		return "", err
	}
	var b strings.Builder
	b.WriteString("CREATE TABLE " + qualifiedTable(conn.Kind, schema, table) + " (\n")
	if m, ok := cols["columns"].([]TableColumn); ok {
		pk := []string{}
		for i, c := range m {
			b.WriteString("  " + quoteIdent(conn.Kind, c.Name) + " " + c.Type)
			if !c.Nullable {
				b.WriteString(" NOT NULL")
			}
			if c.Default != "" {
				b.WriteString(" DEFAULT " + c.Default)
			}
			if i < len(m)-1 {
				b.WriteString(",")
			}
			b.WriteString("\n")
			if c.PrimaryKey {
				pk = append(pk, quoteIdent(conn.Kind, c.Name))
			}
		}
		if len(pk) > 0 {
			b.WriteString("  ,PRIMARY KEY (" + strings.Join(pk, ", ") + ")\n")
		}
	}
	b.WriteString(");")

	if conn.Kind == KindPostgres {
		iq := "SELECT indexdef FROM pg_indexes WHERE tablename = $1"
		iargs := []any{table}
		if schema != "" {
			iq += " AND schemaname = $2"
			iargs = append(iargs, schema)
		}
		rows, err := db.QueryContext(ctx, iq, iargs...)
		if err == nil {
			defer rows.Close()
			for rows.Next() {
				var def string
				if rows.Scan(&def) == nil {
					b.WriteString("\n\n" + def + ";")
				}
			}
		}
	}
	return b.String(), nil
}
