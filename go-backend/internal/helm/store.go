package helm

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Store 管理 Helm 仓库与已安装应用（持久化到 helm-store.json）。
type Store struct {
	mu   sync.RWMutex
	file string
	// Repos 仓库列表
	Repos []Repo `json:"repos"`
	// Apps 已安装应用
	Apps []App `json:"apps"`
}

// NewStore 创建并加载 Helm 存储。
func NewStore(dataDir string) *Store {
	s := &Store{file: filepath.Join(dataDir, "helm-store.json")}
	s.load()
	return s
}

func (s *Store) load() {
	raw, err := os.ReadFile(s.file)
	if err != nil {
		return
	}
	var doc struct {
		Repos []Repo `json:"repos"`
		Apps  []App  `json:"apps"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return
	}
	s.Repos = doc.Repos
	s.Apps = doc.Apps
}

func (s *Store) save() {
	b, err := json.MarshalIndent(map[string]any{"repos": s.Repos, "apps": s.Apps}, "", "  ")
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(s.file), 0o755)
	_ = os.WriteFile(s.file, b, 0o600)
}

// ListRepos 返回仓库列表（不含密码）。
func (s *Store) ListRepos() []Repo {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]Repo, 0, len(s.Repos))
	for _, r := range s.Repos {
		r.Password = ""
		out = append(out, r)
	}
	return out
}

// FindRepo 按 ID 查找（含密码）。
func (s *Store) FindRepo(id string) *Repo {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for i := range s.Repos {
		if s.Repos[i].ID == id {
			r := s.Repos[i]
			return &r
		}
	}
	return nil
}

// SaveRepo 新增或更新仓库。
func (s *Store) SaveRepo(r Repo) Repo {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.Repos {
		if s.Repos[i].ID == r.ID {
			s.Repos[i] = r
			s.save()
			return r
		}
	}
	s.Repos = append(s.Repos, r)
	s.save()
	return r
}

// AddRepo 新增仓库（地址重复返回错误）。
func (s *Store) AddRepo(name, url, username, password string) (*Repo, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, r := range s.Repos {
		if r.URL == url {
			return nil, fmt.Errorf("该仓库地址已存在")
		}
	}
	b := make([]byte, 5)
	_, _ = rand.Read(b)
	rec := Repo{
		ID: "helm_" + hex.EncodeToString(b), Name: name, URL: url,
		Username: username, Password: password,
	}
	s.Repos = append(s.Repos, rec)
	s.save()
	return &rec, nil
}

// RemoveRepo 删除仓库。
func (s *Store) RemoveRepo(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Repo, 0, len(s.Repos))
	found := false
	for _, r := range s.Repos {
		if r.ID == id {
			found = true
			continue
		}
		out = append(out, r)
	}
	s.Repos = out
	if found {
		s.save()
	}
	return found
}

// ListApps 返回已安装应用。
func (s *Store) ListApps() []App {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]App, 0, len(s.Apps))
	out = append(out, s.Apps...)
	return out
}

// SaveApp 新增或更新应用。
func (s *Store) SaveApp(a App) App {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.Apps {
		if s.Apps[i].ID == a.ID {
			s.Apps[i] = a
			s.save()
			return a
		}
	}
	s.Apps = append(s.Apps, a)
	s.save()
	return a
}

// RemoveApp 删除应用。
func (s *Store) RemoveApp(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]App, 0, len(s.Apps))
	found := false
	for _, a := range s.Apps {
		if a.ID == id {
			found = true
			continue
		}
		out = append(out, a)
	}
	s.Apps = out
	if found {
		s.save()
	}
	return found
}

// NewID 生成应用 ID。
func NewID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return "app_" + hex.EncodeToString(b)
}

// NowISO 返回当前时间戳。
func NowISO() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z") }

// Trim 清理字符串。
func Trim(v any, n int) string {
	s := strings.TrimSpace(fmt.Sprint(v))
	if n > 0 && len(s) > n {
		return s[:n]
	}
	return s
}
