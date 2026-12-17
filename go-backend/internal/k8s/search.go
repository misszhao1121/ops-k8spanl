package k8s

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// SearchKinds 是跨资源搜索的类型集合（与 Node 版一致）。
var SearchKinds = []string{
	"pods", "deployments", "statefulsets", "daemonsets", "services",
	"ingresses", "configmaps", "secrets", "persistentvolumeclaims",
	"nodes", "namespaces", "jobs", "cronjobs",
}

// Search 跨资源类型按关键字搜索（匹配名称/命名空间/标签/ClusterIP/主机名等）。
func (m *Client) Search(cluster Cluster, keyword string, limit int) (map[string]any, error) {
	keyword = strings.ToLower(strings.TrimSpace(keyword))
	if keyword == "" {
		return nil, fmt.Errorf("请输入搜索关键字")
	}
	if limit <= 0 || limit > 300 {
		limit = 300
	}
	cs, err := m.ClientSet(cluster, cluster.Context)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()

	hits := []map[string]any{}
	denied := []string{}

	// 收集匹配项
	addHit := func(kind, resource, name, namespace, phase, created string, hay string, namespaced bool) {
		if !strings.Contains(hay, keyword) {
			return
		}
		age := int64(0)
		if t, err := time.Parse("2006-01-02T15:04:05Z", created); err == nil {
			age = int64(time.Since(t).Seconds())
		}
		hits = append(hits, map[string]any{
			"kind": kind, "resource": resource, "namespaced": namespaced,
			"name": name, "namespace": namespace, "phase": phase, "age": age,
		})
	}
	hayOf := func(meta map[string]any, extra ...string) string {
		parts := []string{fmt.Sprint(meta["name"]), fmt.Sprint(meta["namespace"]), labelStr(meta["labels"])}
		parts = append(parts, extra...)
		return strings.ToLower(strings.Join(parts, " "))
	}

	// Pods
	if list, lerr := cs.CoreV1().Pods("").List(ctx, metav1.ListOptions{Limit: 1500}); lerr == nil {
		for _, p := range list.Items {
			addHit("Pod", "pods", p.Name, p.Namespace, string(p.Status.Phase), p.CreationTimestamp.Time.Format(time.RFC3339),
				hayOf(map[string]any{"name": p.Name, "namespace": p.Namespace, "labels": p.Labels}, p.Status.PodIP, p.Status.HostIP), true)
		}
	} else if isForbidden(lerr) {
		denied = append(denied, "pods")
	}
	// Deployments
	if list, lerr := cs.AppsV1().Deployments("").List(ctx, metav1.ListOptions{Limit: 1500}); lerr == nil {
		for _, d := range list.Items {
			phase := ""
			addHit("Deployment", "deployments", d.Name, d.Namespace, phase, d.CreationTimestamp.Time.Format(time.RFC3339),
				hayOf(map[string]any{"name": d.Name, "namespace": d.Namespace, "labels": d.Labels}), true)
		}
	} else if isForbidden(lerr) {
		denied = append(denied, "deployments")
	}
	// StatefulSets
	if list, lerr := cs.AppsV1().StatefulSets("").List(ctx, metav1.ListOptions{Limit: 1500}); lerr == nil {
		for _, s := range list.Items {
			addHit("StatefulSet", "statefulsets", s.Name, s.Namespace, "", s.CreationTimestamp.Time.Format(time.RFC3339),
				hayOf(map[string]any{"name": s.Name, "namespace": s.Namespace, "labels": s.Labels}), true)
		}
	} else if isForbidden(lerr) {
		denied = append(denied, "statefulsets")
	}
	// DaemonSets
	if list, lerr := cs.AppsV1().DaemonSets("").List(ctx, metav1.ListOptions{Limit: 1500}); lerr == nil {
		for _, s := range list.Items {
			addHit("DaemonSet", "daemonsets", s.Name, s.Namespace, "", s.CreationTimestamp.Time.Format(time.RFC3339),
				hayOf(map[string]any{"name": s.Name, "namespace": s.Namespace, "labels": s.Labels}), true)
		}
	} else if isForbidden(lerr) {
		denied = append(denied, "daemonsets")
	}
	// Services
	if list, lerr := cs.CoreV1().Services("").List(ctx, metav1.ListOptions{Limit: 1500}); lerr == nil {
		for _, s := range list.Items {
			addHit("Service", "services", s.Name, s.Namespace, "", s.CreationTimestamp.Time.Format(time.RFC3339),
				hayOf(map[string]any{"name": s.Name, "namespace": s.Namespace, "labels": s.Labels}, s.Spec.ClusterIP), true)
		}
	} else if isForbidden(lerr) {
		denied = append(denied, "services")
	}
	// Ingresses
	if list, lerr := cs.NetworkingV1().Ingresses("").List(ctx, metav1.ListOptions{Limit: 1500}); lerr == nil {
		for _, i := range list.Items {
			hosts := []string{}
			for _, r := range i.Spec.Rules {
				hosts = append(hosts, r.Host)
			}
			addHit("Ingress", "ingresses", i.Name, i.Namespace, "", i.CreationTimestamp.Time.Format(time.RFC3339),
				hayOf(map[string]any{"name": i.Name, "namespace": i.Namespace, "labels": i.Labels}, strings.Join(hosts, " ")), true)
		}
	} else if isForbidden(lerr) {
		denied = append(denied, "ingresses")
	}
	// ConfigMaps
	if list, lerr := cs.CoreV1().ConfigMaps("").List(ctx, metav1.ListOptions{Limit: 1500}); lerr == nil {
		for _, c := range list.Items {
			addHit("ConfigMap", "configmaps", c.Name, c.Namespace, "", c.CreationTimestamp.Time.Format(time.RFC3339),
				hayOf(map[string]any{"name": c.Name, "namespace": c.Namespace, "labels": c.Labels}), true)
		}
	} else if isForbidden(lerr) {
		denied = append(denied, "configmaps")
	}
	// Secrets
	if list, lerr := cs.CoreV1().Secrets("").List(ctx, metav1.ListOptions{Limit: 1500}); lerr == nil {
		for _, s := range list.Items {
			addHit("Secret", "secrets", s.Name, s.Namespace, "", s.CreationTimestamp.Time.Format(time.RFC3339),
				hayOf(map[string]any{"name": s.Name, "namespace": s.Namespace, "labels": s.Labels}), true)
		}
	} else if isForbidden(lerr) {
		denied = append(denied, "secrets")
	}
	// PVCs
	if list, lerr := cs.CoreV1().PersistentVolumeClaims("").List(ctx, metav1.ListOptions{Limit: 1500}); lerr == nil {
		for _, p := range list.Items {
			addHit("PersistentVolumeClaim", "persistentvolumeclaims", p.Name, p.Namespace, string(p.Status.Phase), p.CreationTimestamp.Time.Format(time.RFC3339),
				hayOf(map[string]any{"name": p.Name, "namespace": p.Namespace, "labels": p.Labels}), true)
		}
	} else if isForbidden(lerr) {
		denied = append(denied, "persistentvolumeclaims")
	}
	// Nodes
	if list, lerr := cs.CoreV1().Nodes().List(ctx, metav1.ListOptions{Limit: 1500}); lerr == nil {
		for _, n := range list.Items {
			addHit("Node", "nodes", n.Name, "", nodeStatus(n), n.CreationTimestamp.Time.Format(time.RFC3339),
				hayOf(map[string]any{"name": n.Name, "namespace": "", "labels": n.Labels}), false)
		}
	} else if isForbidden(lerr) {
		denied = append(denied, "nodes")
	}
	// Namespaces
	if list, lerr := cs.CoreV1().Namespaces().List(ctx, metav1.ListOptions{Limit: 1500}); lerr == nil {
		for _, n := range list.Items {
			addHit("Namespace", "namespaces", n.Name, "", string(n.Status.Phase), n.CreationTimestamp.Time.Format(time.RFC3339),
				hayOf(map[string]any{"name": n.Name, "namespace": "", "labels": n.Labels}), false)
		}
	} else if isForbidden(lerr) {
		denied = append(denied, "namespaces")
	}
	// Jobs
	if list, lerr := cs.BatchV1().Jobs("").List(ctx, metav1.ListOptions{Limit: 1500}); lerr == nil {
		for _, j := range list.Items {
			addHit("Job", "jobs", j.Name, j.Namespace, "", j.CreationTimestamp.Time.Format(time.RFC3339),
				hayOf(map[string]any{"name": j.Name, "namespace": j.Namespace, "labels": j.Labels}), true)
		}
	} else if isForbidden(lerr) {
		denied = append(denied, "jobs")
	}
	// CronJobs
	if list, lerr := cs.BatchV1().CronJobs("").List(ctx, metav1.ListOptions{Limit: 1500}); lerr == nil {
		for _, j := range list.Items {
			addHit("CronJob", "cronjobs", j.Name, j.Namespace, "", j.CreationTimestamp.Time.Format(time.RFC3339),
				hayOf(map[string]any{"name": j.Name, "namespace": j.Namespace, "labels": j.Labels}), true)
		}
	} else if isForbidden(lerr) {
		denied = append(denied, "cronjobs")
	}

	total := len(hits)
	if len(hits) > limit {
		hits = hits[:limit]
	}
	return map[string]any{
		"keyword": keyword, "hits": hits, "total": total, "denied": denied,
	}, nil
}

// labelStr 把标签 map 转成 "k=v,k=v" 字符串。
func labelStr(v any) string {
	m, ok := v.(map[string]string)
	if !ok {
		return ""
	}
	b, _ := json.Marshal(m)
	return string(bytes.TrimSpace(b))
}

// isForbidden 判断 err 是否为 403。
func isForbidden(err error) bool {
	if err == nil {
		return false
	}
	s := err.Error()
	return strings.Contains(s, "forbidden") || strings.Contains(s, "403")
}
