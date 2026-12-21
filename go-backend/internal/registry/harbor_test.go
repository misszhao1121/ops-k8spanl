package registry

// harbor_test.go — Harbor REST API 客户端测试（mock HTTP 服务）。

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func newMockHarbor(t *testing.T) (*httptest.Server, *Client) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if u, p, ok := r.BasicAuth(); !ok || u != "robot" || p != "secret" {
			w.WriteHeader(401)
			_, _ = w.Write([]byte(`{"errors":[{"message":"unauthorized"}]}`))
			return
		}
		escaped := r.URL.EscapedPath()
		switch {
		case r.URL.Path == "/api/v2.0/projects":
			w.Header().Set("X-Total-Count", "2")
			_, _ = w.Write([]byte(`[
				{"name":"ai","project_id":26,"repo_count":121,"metadata":{"public":"false"}},
				{"name":"ghcr.io","project_id":22,"repo_count":49,"metadata":{"public":"true"}}
			]`))
		case r.URL.Path == "/api/v2.0/projects/ghcr.io/repositories":
			w.Header().Set("X-Total-Count", "1")
			_, _ = w.Write([]byte(`[{"name":"ghcr.io/project-zot/zot","artifact_count":1,"pull_count":14,"update_time":"2026-12-17T09:42:40Z"}]`))
		case strings.Contains(escaped, "/api/v2.0/projects/ghcr.io/repositories/project-zot%2Fzot/artifacts"):
			w.Header().Set("X-Total-Count", "1")
			_, _ = w.Write([]byte(`[{"digest":"sha256:abc","size":57937892,"push_time":"2026-12-17T09:42:40Z","manifest_media_type":"application/vnd.oci.image.index.v1+json","tags":[{"name":"v2.0.2"}],"references":[{"platform":{"os":"linux","architecture":"amd64"}}]}]`))
		default:
			w.WriteHeader(404)
			_, _ = w.Write([]byte(`{"errors":[{"message":"not found"}]}`))
		}
	}))
	c := &Client{
		conn: Conn{URL: srv.URL, Username: "robot", Password: "secret"},
		base: mustParseURL(t, srv.URL),
		http: srv.Client(),
	}
	return srv, c
}

func mustParseURL(t *testing.T, s string) *url.URL {
	t.Helper()
	u, err := url.Parse(s)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

func TestHarborProjects(t *testing.T) {
	srv, c := newMockHarbor(t)
	defer srv.Close()
	list, total, err := c.HarborProjects(1, 100)
	if err != nil {
		t.Fatalf("HarborProjects 失败: %v", err)
	}
	if total != 2 || len(list) != 2 {
		t.Fatalf("应有 2 个项目: total=%d len=%d", total, len(list))
	}
	if list[0]["name"] != "ai" {
		t.Errorf("第一个项目应为 ai: %v", list[0]["name"])
	}
	if list[0]["public"] != false {
		t.Errorf("ai 应为私有项目")
	}
	if list[1]["public"] != true {
		t.Errorf("ghcr.io 应为公开项目")
	}
}

func TestHarborRepos(t *testing.T) {
	srv, c := newMockHarbor(t)
	defer srv.Close()
	repos, total, err := c.HarborRepos("ghcr.io", 1, 100)
	if err != nil {
		t.Fatalf("HarborRepos 失败: %v", err)
	}
	if total != 1 || len(repos) != 1 {
		t.Fatalf("应有 1 个仓库: %v", repos)
	}
	r := repos[0]
	if r["name"] != "project-zot/zot" {
		t.Errorf("repoPath 应去掉项目前缀: %v", r["name"])
	}
	if r["fullName"] != "ghcr.io/project-zot/zot" {
		t.Errorf("fullName 应含项目前缀: %v", r["fullName"])
	}
	if r["project"] != "ghcr.io" {
		t.Errorf("project 字段错误: %v", r["project"])
	}
}

func TestHarborArtifacts(t *testing.T) {
	srv, c := newMockHarbor(t)
	defer srv.Close()
	arts, total, err := c.HarborArtifacts("ghcr.io", "project-zot/zot", 1, 100)
	if err != nil {
		t.Fatalf("HarborArtifacts 失败: %v", err)
	}
	if total != 1 || len(arts) != 1 {
		t.Fatalf("应有 1 个制品: %v", arts)
	}
	a := arts[0]
	if a["digest"] != "sha256:abc" {
		t.Errorf("digest 错误: %v", a["digest"])
	}
	if fmtSprint(a["size"]) != "57937892" {
		t.Errorf("size 错误: %v", a["size"])
	}
	tags, _ := a["tags"].([]string)
	if len(tags) != 1 || tags[0] != "v2.0.2" {
		t.Errorf("tags 错误: %v", a["tags"])
	}
	plats, _ := a["platforms"].([]string)
	if len(plats) != 1 || plats[0] != "linux/amd64" {
		t.Errorf("platforms 错误: %v", a["platforms"])
	}
}

func TestHarborAuthFailure(t *testing.T) {
	srv, c := newMockHarbor(t)
	defer srv.Close()
	c.conn.Password = "wrong"
	if _, _, err := c.HarborProjects(1, 100); err == nil {
		t.Error("错误密码应报错")
	}
}

func TestHarborPing(t *testing.T) {
	srv, c := newMockHarbor(t)
	defer srv.Close()
	// mock 服务没有 /api/v2.0/ping → 404 → HarborPing 返回 false
	if c.HarborPing() {
		t.Error("无 ping 端点时应返回 false")
	}
}

func TestHarborProjectsNotHarbor(t *testing.T) {
	// 通用 Registry v2 服务：/api/v2.0/projects 返回 404 → 报错，路由层转 harbor:false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(404)
		_, _ = w.Write([]byte("not found"))
	}))
	defer srv.Close()
	c := &Client{conn: Conn{URL: srv.URL}, base: mustParseURL(t, srv.URL), http: srv.Client()}
	_, _, err := c.HarborProjects(1, 100)
	if err == nil {
		t.Error("非 Harbor 应返回错误")
	} else if re, ok := err.(*Error); !ok || re.Status != 404 {
		t.Errorf("应返回 404 Error: %v", err)
	}
}

// 辅助：让测试不依赖额外 import 名称冲突
func fmtSprint(v any) string {
	b, _ := json.Marshal(v)
	return strings.Trim(string(b), `"`)
}
