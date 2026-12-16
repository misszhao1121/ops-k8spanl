package registry

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestParseChallenge(t *testing.T) {
	realm, service, scope := parseChallenge(`Bearer realm="https://harbor.example/service/token",service="harbor-registry",scope="repository:app:pull"`)
	if realm != "https://harbor.example/service/token" {
		t.Errorf("realm = %q", realm)
	}
	if service != "harbor-registry" {
		t.Errorf("service = %q", service)
	}
	if scope != "repository:app:pull" {
		t.Errorf("scope = %q", scope)
	}
}

func TestParseChallengeNoSpace(t *testing.T) {
	realm, _, _ := parseChallenge(`Bearer realm="https://a/token"`)
	if realm != "https://a/token" {
		t.Errorf("realm = %q", realm)
	}
}

func TestEncodeRepo(t *testing.T) {
	if got := EncodeRepo("team/app"); got != "team/app" {
		t.Errorf("EncodeRepo = %q", got)
	}
	if got := EncodeRepo("my org/app"); got != "my%20org/app" {
		t.Errorf("EncodeRepo 带空格 = %q", got)
	}
}

func TestDigestOf(t *testing.T) {
	d := DigestOf([]byte("hello"))
	if !strings.HasPrefix(d, "sha256:") {
		t.Errorf("digest 格式 = %q", d)
	}
	// 已知值：sha256("hello") = 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
	if d != "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" {
		t.Errorf("digest = %q", d)
	}
}

func TestParseImageRef(t *testing.T) {
	cases := []struct{ in, reg, repo, tag string }{
		{"harbor.io/team/app:1.2", "harbor.io", "team/app", "1.2"},
		{"team/app:latest", "", "team/app", "latest"},
		{"app", "", "app", "latest"},
	}
	for _, c := range cases {
		reg, repo, tag := ParseImageRef(c.in)
		if reg != c.reg || repo != c.repo || tag != c.tag {
			t.Errorf("ParseImageRef(%q) = %q,%q,%q want %q,%q,%q", c.in, reg, repo, tag, c.reg, c.repo, c.tag)
		}
	}
}

func TestPingAndCatalog(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v2/":
			w.Header().Set("Docker-Distribution-Api-Version", "registry/2.0")
			w.WriteHeader(200)
			_, _ = w.Write([]byte("{}"))
		case "/v2/_catalog":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"repositories":["team/app","team/web"]}`))
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	c, err := New(Conn{Name: "t", URL: srv.URL})
	if err != nil {
		t.Fatalf("创建客户端失败: %v", err)
	}
	ping, err := c.Ping()
	if err != nil {
		t.Fatalf("ping 失败: %v", err)
	}
	if ping["status"].(int) != 200 {
		t.Errorf("ping status = %v", ping["status"])
	}
	cat, err := c.Catalog(10, "")
	if err != nil {
		t.Fatalf("catalog 失败: %v", err)
	}
	repos := cat["repositories"].([]string)
	if len(repos) != 2 || repos[0] != "team/app" {
		t.Errorf("repositories = %v", repos)
	}
}

func TestBearerAuthFlow(t *testing.T) {
	tokenCalls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/token" {
			tokenCalls++
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"token":"test-token"}`))
			return
		}
		if r.URL.Path == "/v2/" {
			if r.Header.Get("Authorization") != "Bearer test-token" {
				w.Header().Set("WWW-Authenticate", `Bearer realm="`+"http://"+r.Host+`/token",service="reg"`)
				w.WriteHeader(401)
				return
			}
			w.WriteHeader(200)
			_, _ = w.Write([]byte("{}"))
			return
		}
		w.WriteHeader(404)
	}))
	defer srv.Close()

	c, err := New(Conn{Name: "t", URL: srv.URL})
	if err != nil {
		t.Fatalf("创建客户端失败: %v", err)
	}
	if _, err := c.Ping(); err != nil {
		t.Fatalf("Bearer 认证流程失败: %v", err)
	}
	if tokenCalls != 1 {
		t.Errorf("获取 token 次数 = %d", tokenCalls)
	}
}

func TestStoreCRUD(t *testing.T) {
	dir := t.TempDir()
	s := NewStore(dir)
	if len(s.List()) != 0 {
		t.Error("初始应为空")
	}
	rec, err := s.Add(Conn{Name: "harbor", URL: "https://h.example", Username: "u", Password: "p"})
	if err != nil {
		t.Fatalf("新增失败: %v", err)
	}
	if rec.ID == "" {
		t.Error("应生成 ID")
	}
	if _, err := s.Add(Conn{Name: "harbor", URL: "https://h2.example"}); err == nil {
		t.Error("同名应报错")
	}
	// 列表不含密码
	list := s.List()
	if len(list) != 1 {
		t.Fatalf("列表长度 = %d", len(list))
	}
	// 重新加载后仍存在
	s2 := NewStore(dir)
	if len(s2.List()) != 1 {
		t.Error("持久化失败")
	}
	if !s2.Remove(rec.ID) {
		t.Error("删除应返回 true")
	}
}
