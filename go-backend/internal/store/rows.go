package store

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
)

// Row 是通用行记录（用 map 保持与 Node 版 JSON 输出字段名一致）。
type Row map[string]any

// ScanRows 把查询结果转成 Row 列表，字段名转为驼峰以匹配 Node 版 API 输出。
func ScanRows(rows *sql.Rows) ([]Row, error) {
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	out := []Row{}
	for rows.Next() {
		vals := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		row := Row{}
		for i, c := range cols {
			row[Camel(c)] = normalizeValue(vals[i])
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

func normalizeValue(v any) any {
	switch t := v.(type) {
	case []byte:
		return string(t)
	case int64:
		return float64(t)
	default:
		return v
	}
}

// Select 执行查询并返回行。
func (s *Store) Select(query string, args ...any) ([]Row, error) {
	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	return ScanRows(rows)
}

// SelectOne 查询单行，无结果返回 (nil, nil)。
func (s *Store) SelectOne(query string, args ...any) (Row, error) {
	rows, err := s.Select(query, args...)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	return rows[0], nil
}

// Table 读取整表（按定义排序），并按列语义类型解码（与 Node 版 _rowToObject 一致）。
func (s *Store) Table(name string) ([]Row, error) {
	def, ok := Tables[name]
	if !ok {
		return nil, fmt.Errorf("未知表: %s", name)
	}
	order := ""
	if def.Order != "" {
		order = " ORDER BY " + def.Order
	}
	rows, err := s.Select(fmt.Sprintf("SELECT * FROM %q%s", name, order))
	if err != nil {
		return nil, err
	}
	for i := range rows {
		rows[i] = decodeRowByTable(name, rows[i])
	}
	return rows, nil
}

// TableOne 读取整表的第一行（带类型解码）。
func (s *Store) TableOne(name string) (Row, error) {
	rows, err := s.Table(name)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	return rows[0], nil
}

// decodeRowByTable 按表定义把一行的 json / bool 列解码成语义值。
func decodeRowByTable(table string, r Row) Row {
	def, ok := Tables[table]
	if !ok {
		return r
	}
	for _, c := range def.Cols {
		key := Camel(c.Name)
		if _, exists := r[key]; !exists {
			continue
		}
		switch c.Kind {
		case "json":
			r[key] = decodeJSONCell(r[key])
		case "bool":
			r[key] = truthy(r[key])
		}
	}
	return r
}

// decodeJSONCell 把数据库里的 JSON 文本解码成对象/数组。
// 与 Node 版 _rowToObject 一致：解析失败置 nil（而不是保留损坏的字符串）。
func decodeJSONCell(v any) any {
	s, ok := v.(string)
	if !ok {
		return v // 已是对象/数组
	}
	if strings.TrimSpace(s) == "" {
		return nil
	}
	var out any
	if err := json.Unmarshal([]byte(s), &out); err != nil {
		return nil
	}
	return out
}

// Upsert 按主键同步整表：删除不存在的行、更新已存在的行、插入新行。
// 语义与 Node 版 store.js 的 _syncTable 一致。
func (s *Store) Upsert(name string, rows []Row) error {
	def, ok := Tables[name]
	if !ok {
		return fmt.Errorf("未知表: %s", name)
	}
	if rows == nil {
		rows = []Row{}
	}

	colNames := make([]string, 0, len(def.Cols))
	kinds := make([]string, 0, len(def.Cols))
	for _, c := range def.Cols {
		colNames = append(colNames, c.Name)
		kinds = append(kinds, c.Kind)
	}

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if def.NoID {
		// metrics 无业务主键：整体替换
		if _, err := tx.Exec(fmt.Sprintf("DELETE FROM %q", name)); err != nil {
			return err
		}
		for _, r := range rows {
			vals := make([]any, len(colNames))
			for i, c := range colNames {
				vals[i] = valueForCell(kinds[i], rowValue(r, c))
			}
			ph := make([]string, len(colNames))
			for i := range ph {
				ph[i] = "?"
			}
			q := fmt.Sprintf("INSERT INTO %q (%s) VALUES (%s)",
				name, quoteCols(colNames), strings.Join(ph, ", "))
			if _, err := tx.Exec(q, vals...); err != nil {
				return err
			}
		}
		return tx.Commit()
	}

	// 读取现有主键
	existing := map[string]bool{}
	rowsExisting, err := tx.Query(fmt.Sprintf("SELECT %q FROM %q", def.PK, name))
	if err != nil {
		return err
	}
	for rowsExisting.Next() {
		var pk string
		if err := rowsExisting.Scan(&pk); err != nil {
			rowsExisting.Close()
			return err
		}
		existing[pk] = true
	}
	rowsExisting.Close()

	// 删除已不存在的行
	keep := map[string]bool{}
	for _, r := range rows {
		keep[fmt.Sprint(r[Camel(def.PK)])] = true
	}
	for pk := range existing {
		if !keep[pk] {
			if _, err := tx.Exec(fmt.Sprintf("DELETE FROM %q WHERE %q = ?", name, def.PK), pk); err != nil {
				return err
			}
		}
	}

	// 插入 / 更新
	pkIdx := -1
	for i, c := range colNames {
		if c == def.PK {
			pkIdx = i
			break
		}
	}
	if pkIdx < 0 {
		return fmt.Errorf("表 %s 缺少主键列 %s", name, def.PK)
	}
	for _, r := range rows {
		vals := make([]any, len(colNames))
		for i, c := range colNames {
			vals[i] = valueForCell(kinds[i], rowValue(r, c))
		}
		pkVal := vals[pkIdx]
		pkStr := fmt.Sprint(pkVal)
		if existing[pkStr] {
			setCols := make([]string, 0, len(colNames)-1)
			setVals := make([]any, 0, len(colNames)-1)
			for i, c := range colNames {
				if c == def.PK {
					continue
				}
				setCols = append(setCols, fmt.Sprintf("%q = ?", c))
				setVals = append(setVals, vals[i])
			}
			if len(setCols) == 0 {
				continue
			}
			q := fmt.Sprintf("UPDATE %q SET %s WHERE %q = ?", name, strings.Join(setCols, ", "), def.PK)
			setVals = append(setVals, pkVal)
			if _, err := tx.Exec(q, setVals...); err != nil {
				return err
			}
		} else {
			ph := make([]string, len(colNames))
			for i := range ph {
				ph[i] = "?"
			}
			q := fmt.Sprintf("INSERT INTO %q (%s) VALUES (%s)",
				name, quoteCols(colNames), strings.Join(ph, ", "))
			if _, err := tx.Exec(q, vals...); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}

// rowValue 从行中取值：优先驼峰键，其次蛇形键（兼容两种命名习惯）。
func rowValue(r Row, col string) any {
	if v, ok := r[Camel(col)]; ok {
		return v
	}
	if v, ok := r[col]; ok {
		return v
	}
	return nil
}

func quoteCols(cols []string) string {
	out := make([]string, len(cols))
	for i, c := range cols {
		out[i] = fmt.Sprintf("%q", c)
	}
	return strings.Join(out, ", ")
}

// valueForCell 按列类型转换值，语义与 Node 版 _valueForCell 一致。
func valueForCell(kind string, v any) any {
	switch kind {
	case "json":
		if v == nil {
			return "null"
		}
		b, err := json.Marshal(v)
		if err != nil {
			return "null"
		}
		return string(b)
	case "bool":
		t := truthy(v)
		if t {
			return 1
		}
		return 0
	case "num":
		switch t := v.(type) {
		case nil:
			return 0
		case float64:
			return t
		case int:
			return float64(t)
		case int64:
			return float64(t)
		case json.Number:
			f, _ := t.Float64()
			return f
		case string:
			var f float64
			fmt.Sscanf(t, "%g", &f)
			return f
		default:
			return 0
		}
	default:
		if v == nil {
			return nil
		}
		switch t := v.(type) {
		case string:
			return t
		case bool:
			if t {
				return 1
			}
			return 0
		case float64:
			return fmt.Sprintf("%g", t)
		case int:
			return t
		case int64:
			return t
		default:
			b, err := json.Marshal(v)
			if err != nil {
				return fmt.Sprint(v)
			}
			return string(b)
		}
	}
}

func truthy(v any) bool {
	switch t := v.(type) {
	case nil:
		return false
	case bool:
		return t
	case float64:
		return t != 0
	case int:
		return t != 0
	case int64:
		return t != 0
	case string:
		return t != "" && t != "false" && t != "0"
	default:
		return true
	}
}
