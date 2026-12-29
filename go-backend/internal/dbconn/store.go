// Package dbconn 实现数据库连接管理、SQL 执行与元数据浏览。
//
// 支持的数据库：MySQL / PostgreSQL / Oracle / SQL Server / SQLite。
// 所有驱动均为纯 Go 实现（无需 CGO / 客户端库），可在 32 位部署环境运行。
//
// 设计要点：
//   - 连接配置持久化在 data/db-connections.json，密码不进入 /api/state
//   - 每次操作按需建立短连接，不维护长连接池（并发低、避免连接泄漏）
//   - SQL 执行统一返回列信息 + 行数据（[][]any），并限制返回行数防止 OOM
//   - 元数据查询（库/表/列/索引）按方言适配
package dbconn

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	// 纯 Go 驱动注册
	_ "github.com/go-sql-driver/mysql"
	_ "github.com/lib/pq"
	_ "github.com/microsoft/go-mssqldb"
	_ "github.com/sijms/go-ora/v2"
	_ "modernc.org/sqlite"
)

// Kind 是数据库类型。
type Kind string

const (
	KindMySQL     Kind = "mysql"
	KindPostgres  Kind = "postgres"
	KindOracle    Kind = "oracle"
	KindSQLServer Kind = "sqlserver"
	KindSQLite    Kind = "sqlite"
)

// Conn 是一条数据库连接配置。
type Conn struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Kind     Kind   `json:"kind"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	Database string `json:"database"`
	Username string `json:"username"`
	Password string `json:"password"`
	// SQLite 用文件路径代替 host/port/database
	FilePath string `json:"filePath,omitempty"`
	// Oracle 的 Service Name / SID
	ServiceName string `json:"serviceName,omitempty"`
	// 额外参数（如 SSL mode、charset），格式 k=v;k=v
	Options   string `json:"options,omitempty"`
	Remark    string `json:"remark,omitempty"`
	CreatedAt string `json:"createdAt"`
}

// Public 返回脱敏后的连接信息（密码不对外）。
func (c Conn) Public() map[string]any {
	return map[string]any{
		"id": c.ID, "name": c.Name, "kind": string(c.Kind),
		"host": c.Host, "port": c.Port, "database": c.Database,
		"username": c.Username, "hasPassword": c.Password != "",
		"filePath": c.FilePath, "serviceName": c.ServiceName,
		"options": c.Options, "remark": c.Remark, "createdAt": c.CreatedAt,
	}
}

// parseOptions 解析「k=v;k=v」形式的额外参数。
func (c Conn) parseOptions() map[string]string {
	out := map[string]string{}
	for _, part := range strings.Split(c.Options, ";") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		if i := strings.Index(part, "="); i > 0 {
			out[strings.TrimSpace(part[:i])] = strings.TrimSpace(part[i+1:])
		}
	}
	return out
}

// dsn 构造驱动 DSN。
//
//   - MySQL 启用 multiStatements（前端 SQL 工作台支持用分号分隔多条语句）
//   - PostgreSQL 用 URL 格式，密码/用户名经 URL 编码，含空格或特殊字符也不会解析错位
//   - Options 字段「k=v;k=v」追加为驱动参数
func (c Conn) dsn() (driver string, dsn string, err error) {
	opts := c.parseOptions()
	switch c.Kind {
	case KindMySQL:
		driver = "mysql"
		port := c.Port
		if port == 0 {
			port = 3306
		}
		params := url.Values{}
		params.Set("charset", "utf8mb4")
		params.Set("parseTime", "true")
		params.Set("loc", "Local")
		params.Set("timeout", "10s")
		params.Set("multiStatements", "true")
		for k, v := range opts {
			params.Set(k, v)
		}
		dsn = fmt.Sprintf("%s:%s@tcp(%s:%d)/%s?%s",
			c.Username, c.Password, c.Host, port, c.Database, params.Encode())
	case KindPostgres:
		driver = "postgres"
		port := c.Port
		if port == 0 {
			port = 5432
		}
		// 库名留空时 lib/pq 会把用户名当库名（常见报错 database "root" does not exist）。
		// PostgreSQL 的默认库是 postgres，这里显式回落，避免连接失败。
		dbName := c.Database
		if strings.TrimSpace(dbName) == "" {
			dbName = "postgres"
		}
		u := url.URL{
			Scheme: "postgres",
			User:   url.UserPassword(c.Username, c.Password),
			Host:   fmt.Sprintf("%s:%d", c.Host, port),
			Path:   dbName,
		}
		params := url.Values{}
		params.Set("sslmode", "disable")
		params.Set("connect_timeout", "10")
		for k, v := range opts {
			params.Set(k, v)
		}
		u.RawQuery = params.Encode()
		dsn = u.String()
	case KindOracle:
		driver = "oracle"
		port := c.Port
		if port == 0 {
			port = 1521
		}
		svc := c.ServiceName
		if svc == "" {
			svc = c.Database
		}
		if svc == "" {
			return "", "", fmt.Errorf("Oracle 连接需要填写服务名（Service Name）")
		}
		u := url.URL{
			Scheme: "oracle",
			User:   url.UserPassword(c.Username, c.Password),
			Host:   fmt.Sprintf("%s:%d", c.Host, port),
			Path:   svc,
		}
		params := url.Values{}
		params.Set("CONNECT_TIMEOUT", "10")
		for k, v := range opts {
			params.Set(k, v)
		}
		u.RawQuery = params.Encode()
		dsn = u.String()
	case KindSQLServer:
		driver = "sqlserver"
		port := c.Port
		if port == 0 {
			port = 1433
		}
		u := url.URL{
			Scheme: "sqlserver",
			User:   url.UserPassword(c.Username, c.Password),
			Host:   fmt.Sprintf("%s:%d", c.Host, port),
		}
		params := url.Values{}
		params.Set("database", c.Database)
		params.Set("connection timeout", "10")
		params.Set("encrypt", "disable")
		for k, v := range opts {
			params.Set(k, v)
		}
		u.RawQuery = params.Encode()
		dsn = u.String()
	case KindSQLite:
		driver = "sqlite"
		if strings.TrimSpace(c.FilePath) == "" {
			return "", "", fmt.Errorf("SQLite 连接需要填写数据库文件路径")
		}
		dsn = c.FilePath
	default:
		return "", "", fmt.Errorf("不支持的数据库类型：%s", c.Kind)
	}
	return driver, dsn, nil
}

// Open 建立一次短连接。调用方负责 Close。
func (c Conn) Open() (*sql.DB, error) {
	driver, dsn, err := c.dsn()
	if err != nil {
		return nil, err
	}
	db, err := sql.Open(driver, dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(30 * time.Second)
	if err := db.Ping(); err != nil {
		_ = db.Close()
		return nil, err
	}
	return db, nil
}

// Store 管理连接配置的持久化。
type Store struct {
	mu   sync.RWMutex
	dir  string
	file string
	db   []Conn
}

// NewStore 创建连接存储。
func NewStore(dataDir string) *Store {
	s := &Store{dir: dataDir, file: filepath.Join(dataDir, "db-connections.json")}
	s.load()
	return s
}

func (s *Store) load() {
	raw, err := os.ReadFile(s.file)
	if err != nil {
		return
	}
	var doc struct {
		Connections []Conn `json:"connections"`
	}
	if json.Unmarshal(raw, &doc) == nil {
		s.db = doc.Connections
	}
}

func (s *Store) save() error {
	if err := os.MkdirAll(s.dir, 0o755); err != nil {
		return err
	}
	b, err := json.MarshalIndent(map[string]any{"connections": s.db}, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.file + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.file)
}

// List 返回全部连接（脱敏）。
func (s *Store) List() []map[string]any {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]map[string]any, 0, len(s.db))
	for _, c := range s.db {
		out = append(out, c.Public())
	}
	return out
}

// Find 返回原始连接（含密码，仅供内部使用）。
func (s *Store) Find(id string) *Conn {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for i := range s.db {
		if s.db[i].ID == id {
			c := s.db[i]
			return &c
		}
	}
	return nil
}

// Add 新增连接。
func (s *Store) Add(c Conn) (Conn, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c.ID = makeID("dbc")
	c.CreatedAt = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	s.db = append([]Conn{c}, s.db...)
	if err := s.save(); err != nil {
		s.db = s.db[1:]
		return Conn{}, err
	}
	return c, nil
}

// Update 更新连接。空密码表示保持不变。
func (s *Store) Update(id string, patch map[string]any) (Conn, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.db {
		if s.db[i].ID != id {
			continue
		}
		c := s.db[i]
		old := c
		applyPatch(&c, patch)
		if c.Password == "" {
			c.Password = old.Password
		}
		s.db[i] = c
		if err := s.save(); err != nil {
			s.db[i] = old
			return Conn{}, err
		}
		return c, nil
	}
	return Conn{}, fmt.Errorf("连接不存在")
}

// Remove 删除连接。
func (s *Store) Remove(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.db {
		if s.db[i].ID == id {
			old := s.db
			s.db = append(s.db[:i], s.db[i+1:]...)
			if err := s.save(); err != nil {
				s.db = old
				return false
			}
			return true
		}
	}
	return false
}

func applyPatch(c *Conn, patch map[string]any) {
	get := func(k string) string {
		if v, ok := patch[k]; ok && v != nil {
			return fmt.Sprint(v)
		}
		return ""
	}
	if v := get("name"); v != "" {
		c.Name = v
	}
	if v := get("kind"); v != "" {
		c.Kind = Kind(strings.ToLower(v))
	}
	if v, ok := patch["port"]; ok {
		c.Port = atoi(fmt.Sprint(v))
	}
	for k, dst := range map[string]*string{
		"host": &c.Host, "database": &c.Database, "username": &c.Username,
		"password": &c.Password, "filePath": &c.FilePath,
		"serviceName": &c.ServiceName, "options": &c.Options, "remark": &c.Remark,
	} {
		if v, ok := patch[k]; ok && v != nil {
			*dst = fmt.Sprint(v)
		}
	}
}

func makeID(prefix string) string {
	return fmt.Sprintf("%s_%d", prefix, time.Now().UnixNano())
}

func atoi(s string) int {
	n := 0
	for _, r := range s {
		if r < '0' || r > '9' {
			break
		}
		n = n*10 + int(r-'0')
	}
	return n
}

// Kinds 返回支持的数据库类型列表。
func Kinds() []map[string]any {
	return []map[string]any{
		{"kind": string(KindMySQL), "label": "MySQL", "defaultPort": 3306},
		{"kind": string(KindPostgres), "label": "PostgreSQL", "defaultPort": 5432},
		{"kind": string(KindOracle), "label": "Oracle", "defaultPort": 1521},
		{"kind": string(KindSQLServer), "label": "SQL Server", "defaultPort": 1433},
		{"kind": string(KindSQLite), "label": "SQLite", "defaultPort": 0},
	}
}

// SortedKindNames 返回排序后的类型名（供测试/展示）。
func SortedKindNames() []string {
	out := []string{}
	for _, k := range Kinds() {
		out = append(out, fmt.Sprint(k["kind"]))
	}
	sort.Strings(out)
	return out
}
