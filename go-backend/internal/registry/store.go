package registry

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Store 管理镜像仓库连接（持久化到 registry-credentials.json）。
type Store struct {
	mu       sync.RWMutex
	file     string
	Registry []Conn `json:"registries"`
}

// NewStore 创建并加载仓库连接存储。
func NewStore(dataDir string) *Store {
	s := &Store{file: filepath.Join(dataDir, "registry-credentials.json")}
	s.load()
	return s
}

func (s *Store) load() {
	raw, err := os.ReadFile(s.file)
	if err != nil {
		return
	}
	var doc struct {
		Registries []Conn `json:"registries"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return
	}
	s.Registry = doc.Registries
}

func (s *Store) save() {
	b, err := json.MarshalIndent(map[string]any{"registries": s.Registry}, "", "  ")
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(s.file), 0o755)
	_ = os.WriteFile(s.file, b, 0o600)
}

// List 返回全部连接（不含密码字段，与 Node 版一致）。
func (s *Store) List() []Conn {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]Conn, 0, len(s.Registry))
	for _, c := range s.Registry {
		out = append(out, Conn{
			ID: c.ID, Name: c.Name, URL: c.URL, Username: c.Username,
			Insecure: c.Insecure, TLSInsecure: c.TLSInsecure,
			DefaultRegistry: c.DefaultRegistry, Remark: c.Remark, CreatedAt: c.CreatedAt,
		})
	}
	return out
}

// ListPublic 返回全部连接的公开视图（用于列表接口输出）。
func (s *Store) ListPublic() []map[string]any {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]map[string]any, 0, len(s.Registry))
	for _, c := range s.Registry {
		out = append(out, c.Public())
	}
	return out
}

// Find 按 ID 查找连接（含密码）。
func (s *Store) Find(id string) *Conn {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for i := range s.Registry {
		if s.Registry[i].ID == id {
			c := s.Registry[i]
			return &c
		}
	}
	return nil
}

// FindByName 按名称查找。
func (s *Store) FindByName(name string) *Conn {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for i := range s.Registry {
		if s.Registry[i].Name == name {
			c := s.Registry[i]
			return &c
		}
	}
	return nil
}

// Add 新增连接（同名返回错误）。
func (s *Store) Add(c Conn) (*Conn, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, r := range s.Registry {
		if r.Name == c.Name {
			return nil, fmt.Errorf("同名仓库连接已存在")
		}
	}
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	c.ID = "reg_" + hex.EncodeToString(b)
	c.URL = strings.TrimRight(c.URL, "/")
	c.CreatedAt = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	s.Registry = append(s.Registry, c)
	s.save()
	return &c, nil
}

// Update 更新连接。
func (s *Store) Update(id string, patch map[string]any) (*Conn, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.Registry {
		if s.Registry[i].ID != id {
			continue
		}
		t := &s.Registry[i]
		if v, ok := patch["name"]; ok {
			t.Name = strings.TrimSpace(fmt.Sprint(v))
		}
		if v, ok := patch["url"]; ok {
			t.URL = strings.TrimRight(strings.TrimSpace(fmt.Sprint(v)), "/")
		}
		if v, ok := patch["username"]; ok {
			t.Username = fmt.Sprint(v)
		}
		if v, ok := patch["password"]; ok {
			if p := fmt.Sprint(v); p != "" {
				t.Password = p
			}
		}
		if v, ok := patch["insecure"].(bool); ok {
			t.Insecure = v
		}
		if v, ok := patch["tlsInsecure"].(bool); ok {
			t.TLSInsecure = v
		}
		if v, ok := patch["defaultRegistry"]; ok {
			t.DefaultRegistry = fmt.Sprint(v)
		}
		if v, ok := patch["remark"]; ok {
			t.Remark = fmt.Sprint(v)
		}
		s.save()
		out := *t
		out.Password = ""
		return &out, nil
	}
	return nil, fmt.Errorf("仓库连接不存在")
}

// Remove 删除连接。
func (s *Store) Remove(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Conn, 0, len(s.Registry))
	found := false
	for _, c := range s.Registry {
		if c.ID == id {
			found = true
			continue
		}
		out = append(out, c)
	}
	s.Registry = out
	if found {
		s.save()
	}
	return found
}

// Names 返回按名称排序的连接名。
func (s *Store) Names() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]string, 0, len(s.Registry))
	for _, c := range s.Registry {
		out = append(out, c.Name)
	}
	sort.Strings(out)
	return out
}
