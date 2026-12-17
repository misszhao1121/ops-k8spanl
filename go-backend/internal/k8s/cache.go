package k8s

import (
	"context"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// CacheStats 返回缓存状态（Go 版无内存缓存，返回空条目以保持契约兼容）。
func CacheStats() map[string]any {
	return map[string]any{"entries": []any{}}
}

// RefreshCache 刷新缓存（Go 版无缓存，做一次真实拉取以验证连通性）。
// 返回 {ok, refreshed, failed}，与 Node 版一致。
func (m *Client) RefreshCache(clientID string) (map[string]any, error) {
	clusters := m.store.List()
	refreshed := 0
	failed := 0
	for _, c := range clusters {
		if clientID != "" && c.ID != clientID {
			continue
		}
		cs, err := m.ClientSet(c, c.Context)
		if err != nil {
			failed += 4
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		checks := []func() error{
			func() error { _, e := cs.AppsV1().Deployments("").List(ctx, metav1.ListOptions{Limit: 1500}); return e },
			func() error { _, e := cs.CoreV1().Pods("").List(ctx, metav1.ListOptions{Limit: 3000}); return e },
			func() error { _, e := cs.CoreV1().Services("").List(ctx, metav1.ListOptions{Limit: 1500}); return e },
			func() error { _, e := cs.CoreV1().Nodes().List(ctx, metav1.ListOptions{Limit: 1500}); return e },
		}
		for _, fn := range checks {
			if err := fn(); err == nil {
				refreshed++
			} else {
				failed++
			}
		}
		cancel()
	}
	return map[string]any{"ok": true, "refreshed": refreshed, "failed": failed}, nil
}
