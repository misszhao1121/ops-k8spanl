package registry

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// mockRegistry 是一个最小 Registry v2 实现，行为对齐 Harbor：
//   - 匿名请求 → 401 + WWW-Authenticate Bearer 挑战
//   - 带 Basic 凭据的请求 → 401 但【不带】WWW-Authenticate 头（认证死锁根源）
//   - Bearer token 正确 → 正常处理
type mockRegistry struct {
	mu        sync.Mutex
	username  string
	password  string
	blobs     map[string][]byte
	manifests map[string][]byte
	gotAuth   []string
}

func newMock(user, pass string) *mockRegistry {
	return &mockRegistry{username: user, password: pass, blobs: map[string][]byte{}, manifests: map[string][]byte{}}
}

func (m *mockRegistry) serve(w http.ResponseWriter, r *http.Request, realmHost string) {
	m.mu.Lock()
	defer m.mu.Unlock()

	// token 端点（realm 指向的 /service/token）
	if strings.HasPrefix(r.URL.Path, "/service/token") {
		u, p, ok := r.BasicAuth()
		if !ok || u != m.username || p != m.password {
			w.WriteHeader(http.StatusUnauthorized)
			fmt.Fprint(w, `{"errors":[{"code":"UNAUTHORIZED"}]}`)
			return
		}
		scope := r.URL.Query().Get("scope")
		_ = json.NewEncoder(w).Encode(map[string]any{"token": fmt.Sprintf("mock-token-%s-%s", m.username, scope), "expires_in": 300})
		return
	}

	// 带 Basic → 401 无挑战（Harbor 的 registry 端点行为）
	if _, _, ok := r.BasicAuth(); ok {
		w.WriteHeader(http.StatusUnauthorized)
		fmt.Fprint(w, `{"errors":[{"code":"UNAUTHORIZED","message":"un-recognized request"}]}`)
		return
	}

	// 匿名 → 401 + Bearer 挑战
	if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
		w.Header().Set("WWW-Authenticate", fmt.Sprintf(`Bearer realm="%s/service/token",service="mock-registry",scope="repository:test/img:pull,push"`, realmHost))
		w.WriteHeader(http.StatusUnauthorized)
		fmt.Fprint(w, `{"errors":[{"code":"UNAUTHORIZED"}]}`)
		return
	}

	m.gotAuth = append(m.gotAuth, r.Header.Get("Authorization"))

	// blob 上传
	if strings.HasPrefix(r.URL.Path, "/v2/test/img/blobs/uploads/") {
		body := make([]byte, 8192)
		n, _ := r.Body.Read(body)
		digest := r.URL.Query().Get("digest")
		if digest == "" {
			digest = DigestOf(body[:n])
		}
		m.blobs[digest] = body[:n]
		w.Header().Set("Location", "/v2/test/img/blobs/uploads/session-1")
		w.WriteHeader(http.StatusCreated)
		fmt.Fprint(w, `{"uuid":"session-1"}`)
		return
	}
	// blob HEAD
	if strings.HasPrefix(r.URL.Path, "/v2/test/img/blobs/") && r.Method == http.MethodHead {
		d := strings.TrimPrefix(r.URL.Path, "/v2/test/img/blobs/")
		if _, ok := m.blobs[d]; ok {
			w.WriteHeader(http.StatusOK)
		} else {
			w.WriteHeader(http.StatusNotFound)
		}
		return
	}
	// manifest PUT
	if strings.HasPrefix(r.URL.Path, "/v2/test/img/manifests/") && r.Method == http.MethodPut {
		ref := strings.TrimPrefix(r.URL.Path, "/v2/test/img/manifests/")
		body := make([]byte, 1<<20)
		n, _ := r.Body.Read(body)
		m.manifests[ref] = body[:n]
		w.Header().Set("Docker-Content-Digest", DigestOf(body[:n]))
		w.WriteHeader(http.StatusCreated)
		fmt.Fprint(w, `{"ok":true}`)
		return
	}
	// manifest GET
	if strings.HasPrefix(r.URL.Path, "/v2/test/img/manifests/") {
		ref := strings.TrimPrefix(r.URL.Path, "/v2/test/img/manifests/")
		b, ok := m.manifests[ref]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/vnd.docker.distribution.manifest.v2+json")
		w.Write(b)
		return
	}
	// tags
	if r.URL.Path == "/v2/test/img/tags/list" {
		fmt.Fprint(w, `{"name":"test/img","tags":["latest"]}`)
		return
	}
	w.WriteHeader(http.StatusNotFound)
	fmt.Fprint(w, `{"errors":[{"code":"NOT_FOUND"}]}`)
}

func (m *mockRegistry) authCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.gotAuth)
}

func (m *mockRegistry) firstAuth() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.gotAuth) == 0 {
		return ""
	}
	return m.gotAuth[0]
}

func (m *mockRegistry) hasBlob(digest string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.blobs[digest]
	return ok
}

func (m *mockRegistry) hasManifest(ref string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.manifests[ref]
	return ok
}

func newMockServer(user, pass string) (*httptest.Server, *mockRegistry) {
	m := newMock(user, pass)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m.serve(w, r, "http://"+r.Host)
	}))
	return srv, m
}

func storeConn(urlStr, user, pass string) Conn {
	return Conn{URL: urlStr, Username: user, Password: pass, Insecure: true, TLSInsecure: true}
}

// TestAnonymousAuthFlow 验证：匿名首探 → 401 挑战 → token → 带 Bearer 重试成功。
// 这是 Harbor 类仓库的认证主链路，修复前会死锁在「缺少 WWW-Authenticate 挑战」。
func TestAnonymousAuthFlow(t *testing.T) {
	srv, m := newMockServer("robot", "secret")
	defer srv.Close()

	client, err := New(storeConn(srv.URL, "robot", "secret"))
	if err != nil {
		t.Fatal(err)
	}
	res, err := client.Tags("test/img", 10, "")
	if err != nil {
		t.Fatalf("Tags: %v", err)
	}
	tags, _ := res["tags"].([]string)
	if len(tags) != 1 || tags[0] != "latest" {
		t.Fatalf("unexpected tags: %v", tags)
	}
	// 只应有一次带 Bearer 认证的最终请求（401 重试不算）
	if m.authCount() != 1 {
		t.Fatalf("expect 1 bearer request, got %d", m.authCount())
	}
	if !strings.HasPrefix(m.firstAuth(), "Bearer mock-token-robot-") {
		t.Fatalf("unexpected auth header: %q", m.firstAuth())
	}
}

// TestPushBlobAndManifest 验证完整 push 流程：blob HEAD → 上传 → config → 多层 → manifest。
func TestPushBlobAndManifest(t *testing.T) {
	srv, m := newMockServer("robot", "secret")
	defer srv.Close()

	client, err := New(storeConn(srv.URL, "robot", "secret"))
	if err != nil {
		t.Fatal(err)
	}

	// 1) 上传两层 blob
	layer1 := []byte("layer-one-content")
	layer2 := []byte("layer-two-content")
	d1 := DigestOf(layer1)
	d2 := DigestOf(layer2)
	if _, err := client.Push("test/img", d1, layer1); err != nil {
		t.Fatalf("push layer1: %v", err)
	}
	if _, err := client.Push("test/img", d2, layer2); err != nil {
		t.Fatalf("push layer2: %v", err)
	}
	if !m.hasBlob(d1) || !m.hasBlob(d2) {
		t.Fatal("blobs not uploaded")
	}

	// 2) 上传 config
	config := []byte(`{"architecture":"amd64","rootfs":{"diff_ids":["` + d1 + `"]}}`)
	cd := DigestOf(config)
	if _, err := client.Push("test/img", cd, config); err != nil {
		t.Fatalf("push config: %v", err)
	}
	if !m.hasBlob(cd) {
		t.Fatal("config blob not uploaded")
	}

	// 3) 上传 manifest（tag v1）
	manifest := []byte(`{"schemaVersion":2,"config":{"mediaType":"application/vnd.docker.container.image.v1+json","size":` + fmt.Sprint(len(config)) + `,"digest":"` + cd + `"},"layers":[{"mediaType":"application/vnd.docker.image.rootfs.diff.tar.gzip","size":` + fmt.Sprint(len(layer1)) + `,"digest":"` + d1 + `"}]}`)
	if _, err := client.PutManifest("test/img", "v1", manifest, "application/vnd.docker.distribution.manifest.v2+json"); err != nil {
		t.Fatalf("put manifest: %v", err)
	}
	if !m.hasManifest("v1") {
		t.Fatal("manifest not stored")
	}

	// 4) 回读验证 manifest 内容一致
	got, err := client.Manifest("test/img", "v1")
	if err != nil {
		t.Fatalf("read manifest: %v", err)
	}
	if digest, _ := got["digest"].(string); digest != DigestOf(manifest) {
		t.Fatalf("manifest digest mismatch: %s != %s", digest, DigestOf(manifest))
	}
}

// TestBasicAuthDeadlock 验证 mock 行为正确：带 Basic 的请求必然收到无挑战 401，
// 这正是修复前客户端死锁的根源（客户端必须先匿名单探拿挑战）。
func TestBasicAuthDeadlock(t *testing.T) {
	srv, _ := newMockServer("robot", "secret")
	defer srv.Close()

	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/v2/test/img/tags/list", nil)
	req.SetBasicAuth("robot", "secret")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expect 401 for basic request, got %d", resp.StatusCode)
	}
	if ch := resp.Header.Get("WWW-Authenticate"); ch != "" {
		t.Fatalf("basic 401 must NOT carry challenge, got %q", ch)
	}
}
