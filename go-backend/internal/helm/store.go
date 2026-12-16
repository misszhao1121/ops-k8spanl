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

// Store 管理 Helm 仓库与已安装应用。
//
// 与 Node 版一致：仓库存 helm-repos.json，应用存 helm-apps.json（两个文件）。
type Store struct {
	mu        sync.RWMutex
	repoFile  string
	appFile   string
}

// NewStore 创建并加载 Helm 存储。
func NewStore(dataDir string) *Store {
	return &Store{
		repoFile: filepath.Join(dataDir, "helm-repos.json"),
		appFile:  filepath.Join(dataDir, "helm-apps.json"),
	}
}

func (s *Store) loadRepos() []Repo {
	raw, err := os.ReadFile(s.repoFile)
	if err != nil {
		return []Repo{}
	}
	var doc struct {
		Repos []Repo `json:"repos"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return []Repo{}
	}
	if doc.Repos == nil {
		return []Repo{}
	}
	return doc.Repos
}

func (s *Store) saveRepos(repos []Repo) {
	b, err := json.MarshalIndent(map[string]any{"repos": repos}, "", "  ")
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(s.repoFile), 0o755)
	_ = os.WriteFile(s.repoFile, b, 0o600)
}

func (s *Store) loadApps() []App {
	raw, err := os.ReadFile(s.appFile)
	if err != nil {
		return []App{}
	}
	var doc struct {
		Apps []App `json:"apps"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return []App{}
	}
	if doc.Apps == nil {
		return []App{}
	}
	return doc.Apps
}

func (s *Store) saveApps(apps []App) {
	b, err := json.MarshalIndent(map[string]any{"apps": apps}, "", "  ")
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(s.appFile), 0o755)
	_ = os.WriteFile(s.appFile, b, 0o600)
}

// ListRepos 返回仓库列表（不含密码）。
func (s *Store) ListRepos() []Repo {
	s.mu.RLock()
	defer s.mu.RUnlock()
	repos := s.loadRepos()
	out := make([]Repo, 0, len(repos))
	for _, r := range repos {
		r.Password = ""
		out = append(out, r)
	}
	return out
}

// FindRepo 按 ID 查找（含密码）。
func (s *Store) FindRepo(id string) *Repo {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, r := range s.loadRepos() {
		if r.ID == id {
			c := r
			return &c
		}
	}
	return nil
}

// SaveRepo 新增或更新仓库。
func (s *Store) SaveRepo(r Repo) Repo {
	s.mu.Lock()
	defer s.mu.Unlock()
	repos := s.loadRepos()
	for i := range repos {
		if repos[i].ID == r.ID {
			repos[i] = r
			s.saveRepos(repos)
			return r
		}
	}
	repos = append(repos, r)
	s.saveRepos(repos)
	return r
}

// AddRepo 新增仓库（地址重复返回错误）。
func (s *Store) AddRepo(name, url, username, password string) (*Repo, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	repos := s.loadRepos()
	for _, r := range repos {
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
	repos = append(repos, rec)
	s.saveRepos(repos)
	return &rec, nil
}

// RemoveRepo 删除仓库。
func (s *Store) RemoveRepo(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	repos := s.loadRepos()
	out := make([]Repo, 0, len(repos))
	found := false
	for _, r := range repos {
		if r.ID == id {
			found = true
			continue
		}
		out = append(out, r)
	}
	if found {
		s.saveRepos(out)
	}
	return found
}

// ListApps 返回已安装应用。
func (s *Store) ListApps() []App {
	s.mu.RLock()
	defer s.mu.RUnlock()
	apps := s.loadApps()
	out := make([]App, 0, len(apps))
	out = append(out, apps...)
	return out
}

// SaveApp 新增或更新应用。
func (s *Store) SaveApp(a App) App {
	s.mu.Lock()
	defer s.mu.Unlock()
	apps := s.loadApps()
	for i := range apps {
		if apps[i].ID == a.ID {
			apps[i] = a
			s.saveApps(apps)
			return a
		}
	}
	apps = append(apps, a)
	s.saveApps(apps)
	return a
}

// RemoveApp 删除应用。
func (s *Store) RemoveApp(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	apps := s.loadApps()
	out := make([]App, 0, len(apps))
	found := false
	for _, a := range apps {
		if a.ID == id {
			found = true
			continue
		}
		out = append(out, a)
	}
	if found {
		s.saveApps(out)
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
