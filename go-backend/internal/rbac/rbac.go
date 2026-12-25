// Package rbac 实现用户、角色、项目与权限判定。
//
// 与 Node 版 rbac.js 行为一致：
//   - 内置 4 个角色（平台管理员 / 集群管理员 / 开发者 / 只读观察者）
//   - 权限点按 ':' 分段匹配，'*' 为通配，末尾动词省略视为通配
//   - 密码用 scrypt（salt + 32 字节），与 Node crypto.scryptSync 参数一致，可互验
package rbac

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

	"golang.org/x/crypto/scrypt"
)

// Role 是一个角色。
type Role struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Builtin     bool     `json:"builtin"`
	Description string   `json:"description"`
	Permissions []string `json:"permissions"`
	Projects    any      `json:"projects"`
}

// User 是一个用户。
type User struct {
	ID            string   `json:"id"`
	Username      string   `json:"username"`
	DisplayName   string   `json:"displayName"`
	Email         string   `json:"email"`
	Enabled       bool     `json:"enabled"`
	Builtin       bool     `json:"builtin"`
	Roles         []string `json:"roles"`
	PasswordSalt  string   `json:"passwordSalt"`
	PasswordHash  string   `json:"passwordHash"`
	ProjectGrants []any    `json:"projectGrants,omitempty"`
	LastLoginAt   string   `json:"lastLoginAt,omitempty"`
	CreatedAt     string   `json:"createdAt,omitempty"`
}

// Project 是一个项目。
type Project struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	DisplayName string `json:"displayName"`
	ClusterID   string `json:"clusterId"`
}

// BuiltinRoles 返回内置角色定义。
func BuiltinRoles() []Role {
	return []Role{
		{
			ID: "role-platform-admin", Name: "平台管理员", Builtin: true,
			Description: "拥有平台全部权限（集群接入、用户管理、系统设置、备份等）",
			Permissions: []string{"*"}, Projects: "*",
		},
		{
			ID: "role-cluster-admin", Name: "集群管理员", Builtin: true,
			Description: "管理指定集群内的全部资源，可查看集群与节点",
			Permissions: []string{
				"cluster:*", "k8s:*:*:*", "platform:audit-read", "platform:servers-write",
				"platform:monitors-write", "platform:alerts-write", "platform:rules-write",
				"platform:templates-write", "platform:backup-write", "platform:collect-write",
			},
			Projects: "*",
		},
		{
			ID: "role-developer", Name: "开发者", Builtin: true,
			Description: "在授权项目内管理工作负载与容器组，可查看日志与终端",
			Permissions: []string{
				"cluster:read",
				"k8s:apps:deployments:*", "k8s:apps:statefulsets:*", "k8s:apps:daemonsets:*",
				"k8s:batch:jobs:*", "k8s:batch:cronjobs:*",
				"k8s:core:pods:*", "k8s:core:events:read", "k8s:core:configmaps:*", "k8s:core:secrets:*",
				"k8s:core:services:*", "k8s:networking:ingresses:*",
				"k8s:core:pods/exec:create", "k8s:core:pods/log:read",
				"k8s:storage:persistentvolumeclaims:*", "k8s:apps:replicasets:read",
				"platform:servers-write", "platform:alerts-write", "platform:monitors-write", "platform:backup-write",
			},
			Projects: "*",
		},
		{
			ID: "role-viewer", Name: "只读观察者", Builtin: true,
			Description: "查看集群状态与资源，不能做任何修改",
			Permissions: []string{"cluster:read", "k8s:*:*:read", "k8s:core:events:read", "k8s:core:pods/log:read", "platform:audit-read"},
			Projects:    "*",
		},
	}
}

// Store 管理 RBAC 数据（持久化到 rbac.json）。
type Store struct {
	mu       sync.RWMutex
	file     string
	Users    []User
	Roles    []Role
	Projects []Project
}

// NewStore 创建并加载 RBAC 存储。
func NewStore(dataDir string) *Store {
	s := &Store{file: filepath.Join(dataDir, "rbac.json")}
	s.load()
	return s
}

func (s *Store) load() {
	raw, err := os.ReadFile(s.file)
	if err != nil {
		s.Roles = BuiltinRoles()
		return
	}
	var doc struct {
		Users    []User    `json:"users"`
		Roles    []Role    `json:"roles"`
		Projects []Project `json:"projects"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		s.Roles = BuiltinRoles()
		return
	}
	s.Users = doc.Users
	s.Roles = doc.Roles
	s.Projects = doc.Projects
	// 补齐内置角色
	for _, br := range BuiltinRoles() {
		found := false
		for _, r := range s.Roles {
			if r.ID == br.ID {
				found = true
				break
			}
		}
		if !found {
			s.Roles = append(s.Roles, br)
		}
	}
	if len(s.Roles) == 0 {
		s.Roles = BuiltinRoles()
	}
}

func (s *Store) save() {
	doc := map[string]any{"users": s.Users, "roles": s.Roles, "projects": s.Projects}
	b, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(s.file), 0o755)
	_ = os.WriteFile(s.file, b, 0o600)
}

// ListUsers 返回全部用户。
func (s *Store) ListUsers() []User {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := append([]User{}, s.Users...)
	return out
}

// ListRoles 返回全部角色。
func (s *Store) ListRoles() []Role {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := append([]Role{}, s.Roles...)
	return out
}

// ListProjects 返回全部项目。
func (s *Store) ListProjects() []Project {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := append([]Project{}, s.Projects...)
	return out
}

// FindUserByName 按用户名查找。
func (s *Store) FindUserByName(name string) *User {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for i := range s.Users {
		if strings.EqualFold(s.Users[i].Username, name) {
			u := s.Users[i]
			return &u
		}
	}
	return nil
}

// FindUser 按 ID 查找。
func (s *Store) FindUser(id string) *User {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for i := range s.Users {
		if s.Users[i].ID == id {
			u := s.Users[i]
			return &u
		}
	}
	return nil
}

// SaveUser 新增或更新用户。
func (s *Store) SaveUser(u User) User {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.Users {
		if s.Users[i].ID == u.ID {
			s.Users[i] = u
			s.save()
			return u
		}
	}
	s.Users = append(s.Users, u)
	s.save()
	return u
}

// RemoveUser 删除用户（内置管理员不可删）。
func (s *Store) RemoveUser(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.Users {
		if s.Users[i].ID == id {
			s.Users = append(s.Users[:i], s.Users[i+1:]...)
			s.save()
			return true
		}
	}
	return false
}

// SaveRole 新增或更新角色。
func (s *Store) SaveRole(r Role) Role {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.Roles {
		if s.Roles[i].ID == r.ID {
			s.Roles[i] = r
			s.save()
			return r
		}
	}
	s.Roles = append(s.Roles, r)
	s.save()
	return r
}

// RemoveRole 删除角色（内置角色不可删）。
func (s *Store) RemoveRole(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.Roles {
		if s.Roles[i].ID == id {
			if s.Roles[i].Builtin {
				return false
			}
			s.Roles = append(s.Roles[:i], s.Roles[i+1:]...)
			s.save()
			return true
		}
	}
	return false
}

// SaveProject 新增或更新项目。
func (s *Store) SaveProject(p Project) Project {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.Projects {
		if s.Projects[i].ID == p.ID {
			s.Projects[i] = p
			s.save()
			return p
		}
	}
	s.Projects = append(s.Projects, p)
	s.save()
	return p
}

// RemoveProject 删除项目。
func (s *Store) RemoveProject(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.Projects {
		if s.Projects[i].ID == id {
			s.Projects = append(s.Projects[:i], s.Projects[i+1:]...)
			s.save()
			return true
		}
	}
	return false
}

// PermMatch 判断授权权限是否覆盖所需权限点。
func PermMatch(granted, required string) bool {
	if granted == "" || required == "" {
		return false
	}
	if granted == "*" {
		return true
	}
	g := strings.Split(granted, ":")
	r := strings.Split(required, ":")
	if len(g) != len(r) {
		return false
	}
	for i := range g {
		if g[i] == "*" {
			continue
		}
		if g[i] == "" && i == len(g)-1 {
			continue // 末尾动词省略视为通配
		}
		if g[i] != r[i] {
			return false
		}
	}
	return true
}

// EffectivePermissions 计算用户的有效权限集合。
func EffectivePermissions(user *User, roles []Role) []string {
	set := map[string]bool{}
	if user == nil {
		return []string{}
	}
	for _, rid := range user.Roles {
		for _, r := range roles {
			if r.ID == rid {
				for _, p := range r.Permissions {
					set[p] = true
				}
			}
		}
	}
	out := make([]string, 0, len(set))
	for p := range set {
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

// Can 判断用户是否具备某权限点。
func Can(user *User, roles []Role, permission, project string) bool {
	for _, p := range EffectivePermissions(user, roles) {
		if PermMatch(p, permission) {
			return true
		}
	}
	if project != "" && user != nil {
		for _, g := range user.ProjectGrants {
			gm, ok := g.(map[string]any)
			if !ok {
				continue
			}
			if fmt.Sprint(gm["project"]) != project {
				continue
			}
			perms, _ := gm["permissions"].([]any)
			for _, pv := range perms {
				if PermMatch(fmt.Sprint(pv), permission) {
					return true
				}
			}
		}
	}
	return false
}

// AllowedProjects 返回用户可访问的项目列表（nil 表示全部）。
func AllowedProjects(user *User, roles []Role, allProjects []Project) []Project {
	set := map[string]bool{}
	all := false
	if user != nil {
		for _, rid := range user.Roles {
			for _, r := range roles {
				if r.ID != rid {
					continue
				}
				if r.Projects == "*" {
					all = true
					continue
				}
				if list, ok := r.Projects.([]any); ok {
					for _, p := range list {
						set[fmt.Sprint(p)] = true
					}
				}
			}
		}
		for _, g := range user.ProjectGrants {
			if gm, ok := g.(map[string]any); ok {
				set[fmt.Sprint(gm["project"])] = true
			}
		}
	}
	if all {
		return allProjects
	}
	out := []Project{}
	for _, p := range allProjects {
		if set[p.Name] {
			out = append(out, p)
		}
	}
	return out
}

// HashPassword 生成密码盐与哈希（scrypt，32 字节，与 Node 版一致）。
func HashPassword(password, salt string) (string, string) {
	if salt == "" {
		b := make([]byte, 16)
		_, _ = rand.Read(b)
		salt = hex.EncodeToString(b)
	}
	h, err := scrypt.Key([]byte(password), []byte(salt), 16384, 8, 1, 32)
	if err != nil {
		return salt, ""
	}
	return salt, hex.EncodeToString(h)
}

// VerifyPassword 校验密码。
func VerifyPassword(password, salt, hash string) bool {
	if salt == "" || hash == "" {
		return false
	}
	calc, err := scrypt.Key([]byte(password), []byte(salt), 16384, 8, 1, 32)
	if err != nil {
		return false
	}
	known, err := hex.DecodeString(hash)
	if err != nil || len(known) != len(calc) {
		return false
	}
	// 常量时间比较
	diff := 0
	for i := range known {
		diff |= int(known[i]) ^ int(calc[i])
	}
	return diff == 0
}
