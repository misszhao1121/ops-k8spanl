package k8s

import (
	"fmt"
	"strings"
	"sync"
)

// SearchAcrossClusters 并发查询所有集群，返回合并结果（带 clusterId 标记）。
// 与 Node 版 searchAcrossClusters 语义一致。
func (m *Client) SearchAcrossClusters(cids []string, query string, kinds []string, namespace string, limit int) (map[string]any, error) {
	query = strings.TrimSpace(query)
	kw := strings.ToLower(query)
	if len(kinds) == 0 {
		kinds = []string{"deployments", "pods", "services"}
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	clusters := m.store.List()
	targets := []Cluster{}
	for _, c := range clusters {
		if len(cids) > 0 {
			found := false
			for _, id := range cids {
				if c.ID == id {
					found = true
					break
				}
			}
			if !found {
				continue
			}
		}
		targets = append(targets, c)
	}
	if len(targets) == 0 {
		return map[string]any{"query": query, "kinds": kinds, "total": 0, "results": []any{}, "clusters": 0}, nil
	}

	type hit struct {
		row map[string]any
	}
	mu := sync.Mutex{}
	results := []map[string]any{}
	var wg sync.WaitGroup
	for _, c := range targets {
		for _, kind := range kinds {
			wg.Add(1)
			go func(c Cluster, kind string) {
				defer wg.Done()
				rows, _, err := m.Resources(c, kind, namespace, "", 500)
				if err != nil {
					return
				}
				local := []map[string]any{}
				for _, r := range rows {
					if kw != "" {
						var b strings.Builder
						b.WriteString(fmt.Sprint(r["name"]))
						b.WriteString(" ")
						b.WriteString(fmt.Sprint(r["namespace"]))
						if imgs, ok := r["images"].([]string); ok {
							b.WriteString(strings.Join(imgs, " "))
						}
						if imgs, ok := r["images"].([]any); ok {
							for _, i := range imgs {
								b.WriteString(fmt.Sprint(i))
								b.WriteString(" ")
							}
						}
						if labels, ok := r["labels"].(map[string]string); ok {
							for k, v := range labels {
								b.WriteString(k)
								b.WriteString("=")
								b.WriteString(v)
								b.WriteString(" ")
							}
						}
						if !strings.Contains(strings.ToLower(b.String()), kw) {
							continue
						}
					}
					row := map[string]any{}
					for k, v := range r {
						row[k] = v
					}
					row["clusterId"] = c.ID
					row["clusterName"] = c.Name
					row["kind"] = kind
					local = append(local, row)
				}
				if len(local) > 0 {
					mu.Lock()
					results = append(results, local...)
					mu.Unlock()
				}
			}(c, kind)
		}
	}
	wg.Wait()
	if len(results) > limit {
		results = results[:limit]
	}
	return map[string]any{
		"query": query, "kinds": kinds,
		"total": len(results), "results": results, "clusters": len(targets),
	}, nil
}
