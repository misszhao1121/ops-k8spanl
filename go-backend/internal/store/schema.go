// Package store 实现观星运维平台的 SQLite 存储层。
//
// 与 Node 版 server/store.js 保持表结构完全一致，因此可以直接读写同一个
// guanxing.db 文件，无需任何数据迁移。
package store

import (
	"database/sql"
	"fmt"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

// ColumnDef 描述一个逻辑列。Kind 为跨引擎语义类型。
type ColumnDef struct {
	Name string
	Kind string // pk | pknum | num | bool | json | str
}

// TableDef 描述一张表。
type TableDef struct {
	Cols      []ColumnDef
	PK        string
	NoID      bool
	Order     string
	Singleton bool
}

// Tables 复刻 Node 版 store.js 的 TABLES 定义。
var Tables = map[string]TableDef{
	"servers": {
		Cols: []ColumnDef{
			{"id", "pk"}, {"name", "str"}, {"ip", "str"}, {"group_name", "str"},
			{"type", "str"}, {"os", "str"}, {"status", "str"}, {"demo", "bool"},
			{"cpu", "num"}, {"memory", "num"}, {"disk", "num"}, {"last_seen", "str"},
			{"template_id", "str"}, {"tags", "json"}, {"created_at", "str"},
			{"hostname", "str"}, {"collect", "json"},
		},
		PK: "id", Order: "created_at DESC",
	},
	"alerts": {
		Cols: []ColumnDef{
			{"id", "pk"}, {"server_id", "str"}, {"title", "str"}, {"message", "str"},
			{"level", "str"}, {"status", "str"}, {"source", "str"}, {"source_key", "str"},
			{"created_at", "str"}, {"updated_at", "str"}, {"resolved_at", "str"},
		},
		PK: "id", Order: "created_at DESC",
	},
	"monitors": {
		Cols: []ColumnDef{
			{"id", "pk"}, {"name", "str"}, {"url", "str"}, {"check_interval", "num"},
			{"expected_status", "num"}, {"enabled", "bool"}, {"status", "str"},
			{"last_checked", "str"}, {"latency", "num"}, {"demo", "bool"},
			{"server_id", "str"}, {"http_status", "num"}, {"message", "str"},
		},
		PK: "id", Order: "id",
	},
	"templates": {
		Cols: []ColumnDef{
			{"id", "pk"}, {"name", "str"}, {"description", "str"},
			{"cpu", "num"}, {"memory", "num"}, {"disk", "num"}, {"created_at", "str"},
		},
		PK: "id", Order: "id",
	},
	"rules": {
		Cols: []ColumnDef{
			{"id", "pk"}, {"name", "str"}, {"metric", "str"}, {"operator", "str"},
			{"threshold", "num"}, {"level", "str"}, {"enabled", "bool"},
		},
		PK: "id", Order: "id",
	},
	"inspections": {
		Cols: []ColumnDef{
			{"id", "pk"}, {"server_id", "str"}, {"title", "str"}, {"severity", "str"},
			{"description", "str"}, {"suggestion", "str"}, {"time", "str"},
		},
		PK: "id", Order: "time DESC",
	},
	"backups": {
		Cols: []ColumnDef{
			{"id", "pk"}, {"created_at", "str"}, {"name", "str"},
			{"size", "num"}, {"payload", "json"},
		},
		PK: "id", Order: "created_at DESC",
	},
	"logs": {
		Cols: []ColumnDef{
			{"id", "pk"}, {"time", "str"}, {"type", "str"}, {"message", "str"}, {"actor", "str"},
		},
		PK: "id", Order: "time DESC",
	},
	"settings": {
		Cols: []ColumnDef{
			{"id", "pknum"}, {"app_name", "str"}, {"auto_refresh", "num"},
			{"auto_refresh_enabled", "bool"}, {"company", "str"}, {"global_thresholds", "json"},
		},
		PK: "id", Singleton: true,
	},
	"metrics": {
		Cols: []ColumnDef{
			{"scope", "str"}, {"time", "str"}, {"cpu", "num"}, {"memory", "num"}, {"disk", "num"},
		},
		// Node 版用 ORDER BY seq（SQLite 的 rowid 别名）；modernc sqlite 不认 seq，
		// 改用 rowid 保持插入顺序一致。
		NoID: true, Order: "rowid",
	},
	"app_meta": {
		Cols: []ColumnDef{{"key", "pk"}, {"value", "str"}},
		PK:   "key",
	},
	"llm_providers": {
		Cols: []ColumnDef{
			{"id", "pk"}, {"name", "str"}, {"kind", "str"}, {"api_key_encrypted", "str"},
			{"base_url", "str"}, {"model", "str"}, {"temperature", "num"},
			{"timeout_sec", "num"}, {"is_active", "bool"}, {"created_at", "str"},
		},
		PK: "id", Order: "created_at DESC",
	},
	"llm_skills": {
		Cols: []ColumnDef{
			{"id", "pk"}, {"name", "str"}, {"description", "str"}, {"keywords", "json"},
			{"steps", "json"}, {"use_count", "num"}, {"success_count", "num"},
			{"enabled", "bool"}, {"created_at", "str"}, {"updated_at", "str"},
		},
		PK: "id", Order: "updated_at DESC",
	},
}

// keyMap 把 Node 版的驼峰字段映射到数据库蛇形列（与 store.js 的 KEYMAP 一致）。
var keyMap = map[string]string{
	"group": "group_name", "templateId": "template_id", "lastSeen": "last_seen",
	"createdAt": "created_at", "updatedAt": "updated_at", "resolvedAt": "resolved_at",
	"sourceKey": "source_key", "serverId": "server_id", "expectedStatus": "expected_status",
	"lastChecked": "last_checked", "httpStatus": "http_status", "interval": "check_interval",
	"autoRefresh": "auto_refresh", "autoRefreshEnabled": "auto_refresh_enabled", "appName": "app_name", "globalThresholds": "global_thresholds",
}

var reverseKey = func() map[string]string {
	m := map[string]string{}
	for k, v := range keyMap {
		m[v] = k
	}
	return m
}()

// Snake 把驼峰字段名转成蛇形列名。
func Snake(k string) string {
	if v, ok := keyMap[k]; ok {
		return v
	}
	var b strings.Builder
	for i, r := range k {
		if r >= 'A' && r <= 'Z' {
			if i > 0 {
				b.WriteByte('_')
			}
			b.WriteRune(r - 'A' + 'a')
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

// Camel 把蛇形列名转回驼峰字段名。
func Camel(c string) string {
	if v, ok := reverseKey[c]; ok {
		return v
	}
	return c
}

// Store 封装 SQLite 连接与串行写入队列。
type Store struct {
	db    *sql.DB
	mu    sync.Mutex
	queue chan func()
	path  string
}

// Open 打开（并在需要时创建）SQLite 数据库。
func Open(path string) (*Store, error) {
	dsn := fmt.Sprintf("file:%s?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)", path)
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("打开数据库失败: %w", err)
	}
	// SQLite 单写者：限制并发连接，避免 database is locked
	db.SetMaxOpenConns(1)
	s := &Store{db: db, path: path, queue: make(chan func(), 64)}
	if err := s.ensureSchema(); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

// ensureSchema 建表并补齐后加的列（Node 版用 ALTER TABLE 迁移，这里保持一致）。
func (s *Store) ensureSchema() error {
	for name, def := range Tables {
		parts := make([]string, 0, len(def.Cols))
		for _, c := range def.Cols {
			parts = append(parts, fmt.Sprintf("%q %s", c.Name, s.sqlType(c.Kind)))
		}
		ddl := fmt.Sprintf("CREATE TABLE IF NOT EXISTS %q (%s)", name, strings.Join(parts, ", "))
		if _, err := s.db.Exec(ddl); err != nil {
			return fmt.Errorf("建表 %s 失败: %w", name, err)
		}
		// 轻量迁移：补齐缺失列
		existing := map[string]bool{}
		rows, err := s.db.Query(fmt.Sprintf("PRAGMA table_info(%q)", name))
		if err != nil {
			return err
		}
		for rows.Next() {
			var cid int
			var cname, ctype string
			var notnull int
			var dflt any
			var pk int
			if err := rows.Scan(&cid, &cname, &ctype, &notnull, &dflt, &pk); err != nil {
				rows.Close()
				return err
			}
			existing[cname] = true
		}
		rows.Close()
		for _, c := range def.Cols {
			if existing[c.Name] {
				continue
			}
			stmt := fmt.Sprintf("ALTER TABLE %q ADD COLUMN %q %s", name, c.Name, s.sqlType(c.Kind))
			if _, err := s.db.Exec(stmt); err != nil {
				return fmt.Errorf("迁移 %s.%s 失败: %w", name, c.Name, err)
			}
		}
	}
	return nil
}

func (s *Store) sqlType(kind string) string {
	switch kind {
	case "pk":
		return "TEXT PRIMARY KEY"
	case "pknum":
		return "INTEGER PRIMARY KEY"
	case "num":
		return "REAL"
	case "bool":
		return "INTEGER"
	case "json":
		return "TEXT"
	default:
		return "TEXT"
	}
}

// DB 暴露底层连接（供只读查询使用）。
func (s *Store) DB() *sql.DB { return s.db }

// Close 关闭连接。
func (s *Store) Close() error { return s.db.Close() }

// NowISO 返回与 Node 版一致的时间格式。
func NowISO() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z") }
