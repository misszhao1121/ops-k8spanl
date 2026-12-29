package httpapi

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Session 是一次登录会话。
type Session struct {
	UserID  string
	Admin   bool
	Expires int64
}

// Auth 管理会话与登录。
type Auth struct {
	mu       sync.RWMutex
	sessions map[string]Session
	// Verify 用户名密码校验（由主程序注入，读取 RBAC 存储）
	Verify func(username, password string) *User
	// LookupUser 按用户 ID 查询用户（由主程序注入，用于恢复会话身份）
	LookupUser func(userID string) *User
	// AdminPassword 内置管理员口令
	AdminPassword string
	// Demo 演示模式下免登录
	Demo bool
	// SessionTTL 会话有效期
	SessionTTL time.Duration
}

// NewAuth 创建认证器。
func NewAuth() *Auth {
	return &Auth{
		sessions:   map[string]Session{},
		SessionTTL: 24 * time.Hour,
	}
}

// Login 校验账号口令并签发会话令牌。
func (a *Auth) Login(username, password string) (string, *User, error) {
	if a.Demo {
		return "", &User{ID: "demo", Username: "demo", DisplayName: "演示用户", Builtin: true}, nil
	}
	var user *User
	if username != "" {
		user = a.Verify(username, password)
	}
	if user == nil && username == "" {
		// 内置管理员：直接用 ADMIN_PASSWORD
		pass := a.AdminPassword
		if len(pass) >= 12 && subtle.ConstantTimeCompare([]byte(pass), []byte(password)) == 1 {
			user = &User{
				ID: "builtin-admin", Username: "admin", DisplayName: "平台管理员",
				Roles: []string{"role-platform-admin"}, Builtin: true,
			}
		}
	}
	if user == nil {
		return "", nil, Errf(http.StatusUnauthorized, "用户名或密码错误")
	}
	token := randomHex(32)
	a.mu.Lock()
	a.sessions[token] = Session{
		UserID:  user.ID,
		Admin:   user.Builtin,
		Expires: time.Now().Add(a.SessionTTL).UnixMilli(),
	}
	a.mu.Unlock()
	return token, user, nil
}

// Logout 注销会话。
func (a *Auth) Logout(token string) {
	a.mu.Lock()
	delete(a.sessions, token)
	a.mu.Unlock()
}

// PurgeExpired 清理所有已过期会话，返回清理数量。
//
// 惰性清理（SessionOf 内删除）只在会话被再次访问时生效，
// 长期无人访问时 map 会持续增长，因此需要后台定时清理。
func (a *Auth) PurgeExpired() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now().UnixMilli()
	n := 0
	for token, s := range a.sessions {
		if s.Expires > 0 && s.Expires < now {
			delete(a.sessions, token)
			n++
		}
	}
	return n
}

// SessionCount 返回当前会话数（用于健康检查与监控）。
func (a *Auth) SessionCount() int {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return len(a.sessions)
}

// SessionOf 解析会话。
func (a *Auth) SessionOf(token string) (Session, bool) {
	a.mu.RLock()
	s, ok := a.sessions[token]
	a.mu.RUnlock()
	if !ok {
		return Session{}, false
	}
	if s.Expires > 0 && s.Expires < time.Now().UnixMilli() {
		a.Logout(token)
		return Session{}, false
	}
	return s, true
}

// Authorized 判断请求是否已登录。
func (a *Auth) Authorized(req *http.Request) bool {
	if a.Demo {
		return true
	}
	_, ok := a.SessionOf(Cookie(req, "gx_session"))
	return ok
}

// CurrentUser 返回当前登录用户（演示模式返回内置管理员）。
func (a *Auth) CurrentUser(req *http.Request) *User {
	if a.Demo {
		return &User{ID: "builtin-admin", Username: "admin", DisplayName: "平台管理员", Roles: []string{"role-platform-admin"}, Builtin: true}
	}
	s, ok := a.SessionOf(Cookie(req, "gx_session"))
	if !ok {
		return nil
	}
	if s.Admin || s.UserID == "" {
		return &User{ID: "builtin-admin", Username: "admin", DisplayName: "平台管理员", Roles: []string{"role-platform-admin"}, Builtin: true}
	}
	if a.LookupUser != nil {
		if u := a.LookupUser(s.UserID); u != nil {
			return u
		}
	}
	return nil
}

// SetSessionCookie 写出会话 Cookie。
func SetSessionCookie(w http.ResponseWriter, token string, secure bool, maxAge int) {
	sameSite := "Strict"
	attrs := "Path=/; HttpOnly; SameSite=" + sameSite
	if secure {
		attrs += "; Secure"
	}
	if maxAge > 0 {
		attrs += "; Max-Age=" + itoa(maxAge)
	} else {
		attrs += "; Max-Age=0"
	}
	http.SetCookie(w, &http.Cookie{Name: "gx_session", Value: token, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode, MaxAge: maxAge, Secure: secure})
}

// randomHex 生成随机十六进制串。
func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return hex.EncodeToString([]byte(time.Now().Format(time.RFC3339Nano)))
	}
	return hex.EncodeToString(b)
}

func itoa(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

// Trim 清洗字符串并限制长度（与 Node 版 clean() 语义一致）。
func Trim(v any, max int) string {
	s := strings.TrimSpace(toStr(v))
	if max > 0 && len([]rune(s)) > max {
		s = string([]rune(s)[:max])
	}
	return s
}

func toStr(v any) string {
	switch t := v.(type) {
	case nil:
		return ""
	case string:
		return t
	case float64:
		b, _ := json.Marshal(t)
		return strings.TrimSuffix(string(b), ".0")
	case bool:
		if t {
			return "true"
		}
		return "false"
	default:
		b, _ := json.Marshal(t)
		return string(b)
	}
}

// Bounded 限制数值范围（与 Node 版 bounded() 语义一致）。
func Bounded(v any, min, max, def float64) float64 {
	f, ok := toFloat(v)
	if !ok {
		return def
	}
	if f < min {
		return min
	}
	if f > max {
		return max
	}
	return f
}

func toFloat(v any) (float64, bool) {
	switch t := v.(type) {
	case float64:
		return t, true
	case int:
		return float64(t), true
	case int64:
		return float64(t), true
	case json.Number:
		f, err := t.Float64()
		return f, err == nil
	default:
		return 0, false
	}
}
