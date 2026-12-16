package helm

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

const sampleIndex = `
apiVersion: v1
entries:
  nginx:
    - name: nginx
      version: 1.2.3
      appVersion: "1.25"
      description: High performance web server
      keywords: [web, proxy]
      home: https://nginx.org
      urls: [https://charts.example/nginx-1.2.3.tgz]
      created: "2024-01-01T00:00:00.000Z"
      maintainers:
        - name: nginx-team
    - name: nginx
      version: 1.1.0
      description: Older version
  redis:
    - name: redis
      version: 7.0.0
      description: In-memory data store
`

func TestParseIndex(t *testing.T) {
	charts, err := parseIndex(sampleIndex)
	if err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	if len(charts) != 3 {
		t.Fatalf("chart 数量 = %d", len(charts))
	}
	var nginx *Chart
	for i := range charts {
		if charts[i].Name == "nginx" && charts[i].Version == "1.2.3" {
			nginx = &charts[i]
		}
	}
	if nginx == nil {
		t.Fatal("未找到 nginx 1.2.3")
	}
	if nginx.AppVersion != "1.25" {
		t.Errorf("appVersion = %q", nginx.AppVersion)
	}
	if len(nginx.Keywords) != 2 {
		t.Errorf("keywords = %v", nginx.Keywords)
	}
	if len(nginx.Maintainers) != 1 || nginx.Maintainers[0] != "nginx-team" {
		t.Errorf("maintainers = %v", nginx.Maintainers)
	}
	if nginx.Home != "https://nginx.org" {
		t.Errorf("home = %q", nginx.Home)
	}
}

func TestSortChartsByVersion(t *testing.T) {
	charts := []Chart{
		{Name: "a", Version: "1.1.0"},
		{Name: "b", Version: "1.10.0"},
		{Name: "c", Version: "1.2.0"},
	}
	SortCharts(charts)
	if charts[0].Version != "1.10.0" {
		t.Errorf("排序后首个 = %q", charts[0].Version)
	}
	if charts[1].Version != "1.2.0" {
		t.Errorf("排序后第二个 = %q", charts[1].Version)
	}
}

func TestFetchIndex(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/index.yaml" {
			w.Header().Set("Content-Type", "application/yaml")
			_, _ = w.Write([]byte(sampleIndex))
			return
		}
		w.WriteHeader(404)
	}))
	defer srv.Close()

	idx, err := FetchIndex(Repo{Name: "t", URL: srv.URL})
	if err != nil {
		t.Fatalf("拉取索引失败: %v", err)
	}
	if idx.Count != 3 {
		t.Errorf("count = %d", idx.Count)
	}
	if idx.IndexURL != srv.URL+"/index.yaml" {
		t.Errorf("indexUrl = %q", idx.IndexURL)
	}
}

func TestStoreCRUD(t *testing.T) {
	dir := t.TempDir()
	s := NewStore(dir)
	if len(s.ListRepos()) != 0 {
		t.Error("初始应为空")
	}
	rec, err := s.AddRepo("bitnami", "https://charts.bitnami.com/bitnami", "", "")
	if err != nil {
		t.Fatalf("新增仓库失败: %v", err)
	}
	if rec.ID == "" {
		t.Error("应生成 ID")
	}
	if _, err := s.AddRepo("dup", "https://charts.bitnami.com/bitnami", "", ""); err == nil {
		t.Error("相同地址应报错")
	}
	// 列表不含密码
	s.Repos[0].Password = "secret"
	if s.ListRepos()[0].Password != "" {
		t.Error("列表不应返回密码")
	}
	// 持久化
	s2 := NewStore(dir)
	if len(s2.ListRepos()) != 1 {
		t.Error("仓库未持久化")
	}
	// 应用
	app := s2.SaveApp(App{ID: NewID(), Name: "nginx", Namespace: "default", Chart: "nginx", Version: "1.2.3"})
	if app.ID == "" {
		t.Error("应用应生成 ID")
	}
	if len(s2.ListApps()) != 1 {
		t.Error("应用未保存")
	}
	if !s2.RemoveApp(app.ID) {
		t.Error("删除应用应返回 true")
	}
}
