package k8s

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// TestProbePersistsLastCheck 验证连通性探测结果会写回集群记录并持久化。
// 回归背景：Go 版曾漏掉 lastCheck/lastError/lastVersion 的写回，
// 导致前端「连接状态」列永远显示「未测试」。
func TestProbePersistsLastCheck(t *testing.T) {
	dir := t.TempDir()
	store := NewStore(dir)

	// 造一个连不上的集群（server 指向不存在的地址，快速失败）
	c := Cluster{
		ID: "cluster_probe_test", Name: "probe-test",
		Kubeconfig: "apiVersion: v1\nkind: Config\ncurrent-context: tst\n" +
			"clusters:\n- name: tst\n  cluster:\n    server: https://127.0.0.1:1\n" +
			"contexts:\n- name: tst\n  context:\n    cluster: tst\n    user: tst\n" +
			"users:\n- name: tst\n  user:\n    token: dummy\n",
		CreatedAt: time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
	}
	saved := store.Save(c)

	client := NewClient(store, false)
	out := client.Probe(store, saved)

	// 无论成功失败，lastCheck 都必须被写入
	if out["healthy"] == true {
		t.Fatal("unreachable cluster should not be healthy")
	}
	rec := store.Find("cluster_probe_test")
	if rec == nil {
		t.Fatal("cluster lost after probe")
	}
	if rec.LastCheck == nil || rec.LastCheck == "" {
		t.Fatalf("lastCheck not persisted: %+v", rec.LastCheck)
	}
	if rec.LastError == "" {
		t.Fatal("lastError not persisted for failed probe")
	}
	if rec.LastVersion != "" {
		t.Fatalf("lastVersion should be empty for failed probe, got %q", rec.LastVersion)
	}

	// 文件里也必须真的存在这些字段
	raw, err := os.ReadFile(filepath.Join(dir, "k8s-clusters.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Clusters []map[string]any `json:"clusters"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.Clusters) != 1 {
		t.Fatalf("expect 1 cluster in file, got %d", len(doc.Clusters))
	}
	if doc.Clusters[0]["lastCheck"] == nil {
		t.Fatalf("lastCheck missing in persisted json: %+v", doc.Clusters[0])
	}
}

// TestViewReflectsLastCheck 验证脱敏视图会带出连接状态字段（前端依赖它渲染）。
func TestViewReflectsLastCheck(t *testing.T) {
	c := Cluster{
		ID: "cluster_view", Name: "view-test", Server: "https://example.invalid",
		LastCheck: "2026-12-17T08:00:00.000Z", LastVersion: "v1.25.4+k3s1", LastError: "",
	}
	v := c.View()
	if v.LastCheck != c.LastCheck {
		t.Fatalf("View dropped lastCheck: got %+v want %+v", v.LastCheck, c.LastCheck)
	}
	if v.LastVersion != "v1.25.4+k3s1" {
		t.Fatalf("View dropped lastVersion: %q", v.LastVersion)
	}

	// 失败场景：lastError 有值，前端会渲染红色错误标签
	c2 := Cluster{ID: "c2", Name: "n", LastError: "connection refused"}
	v2 := c2.View()
	if v2.LastError != "connection refused" {
		t.Fatalf("View dropped lastError: %q", v2.LastError)
	}
	if v2.LastVersion != "" {
		t.Fatalf("failed cluster should have empty lastVersion, got %q", v2.LastVersion)
	}
}
