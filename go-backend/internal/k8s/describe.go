package k8s

import (
	"context"
	"fmt"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
)

// DefaultShells 是容器默认尝试的 shell（与 Node 版 DEFAULT_SHELLS 一致）。
var DefaultShells = []string{"/bin/sh", "/bin/bash"}

// ShellCandidatesOrdered 是 shell 候选顺序（与 Node 版 SHELL_CANDIDATES 一致）。
var ShellCandidatesOrdered = []string{"/bin/sh", "/bin/bash", "/bin/zsh", "/busybox"}

// ProbeShells 探测容器内可用的 shell（只读操作，不改动容器）。
func (m *Client) ProbeShells(cluster Cluster, namespace, pod, container string) ([]string, bool) {
	if namespace == "" {
		namespace = "default"
	}
	// 脚本：逐个检查候选 shell 是否可执行
	script := ""
	for _, bin := range ShellCandidatesOrdered {
		if script != "" {
			script += "; "
		}
		script += fmt.Sprintf("[ -x %s ] && printf '%%s\\n' %s", bin, bin)
	}
	script += "; exit 0"
	stdout, _, err := m.ExecCapture(cluster, namespace, pod, container, []string{"/bin/sh", "-c", script}, 12*time.Second)
	// 非零退出码（例如缺某个候选 shell）时 ExecCapture 也会返回已捕获的 stdout，
	// 因此只要 stdout 有内容就继续解析，不因 err 直接回退。
	if err != nil && strings.TrimSpace(stdout) == "" {
		return append([]string{}, DefaultShells...), false
	}
	found := []string{}
	for _, line := range strings.Split(stdout, "\n") {
		s := strings.TrimSpace(line)
		if strings.HasPrefix(s, "/") {
			found = append(found, s)
		}
	}
	ordered := []string{}
	for _, bin := range ShellCandidatesOrdered {
		for _, f := range found {
			if f == bin {
				ordered = append(ordered, bin)
				break
			}
		}
	}
	if len(ordered) == 0 {
		return append([]string{}, DefaultShells...), true
	}
	return ordered, true
}

// Metrics 读取集群节点/Pod 资源用量（metrics.k8s.io）。
func (m *Client) Metrics(cluster Cluster) (map[string]any, error) {
	cc, err := m.restConfigFor(cluster, cluster.Context)
	if err != nil {
		return nil, err
	}
	nodeUsage := map[string]map[string]any{}
	podUsage := map[string]map[string]any{}
	available := true

	// ---- 节点用量 ----
	if raw, err := m.rawGet(cc, "/apis/metrics.k8s.io/v1beta1/nodes"); err == nil {
		if items, ok := raw["items"].([]any); ok {
			for _, it := range items {
				im, _ := it.(map[string]any)
				meta, _ := im["metadata"].(map[string]any)
				usage, _ := im["usage"].(map[string]any)
				name := fmt.Sprint(meta["name"])
				if name == "" || name == "<nil>" {
					continue
				}
				nodeUsage[name] = map[string]any{
					"cpuM": cpuMillis(fmt.Sprint(usage["cpu"])),
					"mem":  memBytes(fmt.Sprint(usage["memory"])),
				}
			}
		}
	} else {
		available = false
	}

	// ---- Pod 用量 ----
	if raw, err := m.rawGet(cc, "/apis/metrics.k8s.io/v1beta1/pods"); err == nil {
		if items, ok := raw["items"].([]any); ok {
			for _, it := range items {
				im, _ := it.(map[string]any)
				meta, _ := im["metadata"].(map[string]any)
				usage, _ := im["usage"].(map[string]any)
				key := fmt.Sprint(meta["namespace"]) + "/" + fmt.Sprint(meta["name"])
				if strings.HasPrefix(key, "/") || meta["name"] == nil {
					continue
				}
				containers := []map[string]any{}
				if cs, ok := im["containers"].([]any); ok {
					for _, c := range cs {
						cm, _ := c.(map[string]any)
						cu, _ := cm["usage"].(map[string]any)
						containers = append(containers, map[string]any{
							"name": fmt.Sprint(cm["name"]),
							"usage": map[string]any{
								"cpu":    fmt.Sprint(cu["cpu"]),
								"memory": fmt.Sprint(cu["memory"]),
							},
						})
					}
				}
				podUsage[key] = map[string]any{
					"cpuM":       cpuMillis(fmt.Sprint(usage["cpu"])),
					"mem":        memBytes(fmt.Sprint(usage["memory"])),
					"containers": containers,
				}
			}
		}
	}

	return map[string]any{
		"available":   available,
		"nodeUsage":   nodeUsage,
		"podUsage":    podUsage,
		"collectedAt": time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
	}, nil
}

// Describe 返回资源的详情与关联对象（与 Node 版 /describe 结构近似）。
func (m *Client) Describe(cluster Cluster, kind, namespace, name string) (map[string]any, error) {
	obj, err := m.GetObject(cluster, kind, namespace, name)
	if err != nil {
		return nil, err
	}
	meta, _ := obj["metadata"].(map[string]any)
	ns := fmt.Sprint(meta["namespace"])
	if ns == "" || ns == "<nil>" {
		ns = namespace
	}

	related := []map[string]any{}

	// 关联事件
	events, _ := m.Events(cluster, ns, name, 100)
	if len(events) > 0 {
		evItems := events
		if len(evItems) > 30 {
			evItems = evItems[:30]
		}
		related = append(related, map[string]any{
			"group": "", "resource": "events", "kind": "Event",
			"items": evItems,
		})
	}

	// Pod → 引用的 volumes（PVC/ConfigMap/Secret）
	if fmt.Sprint(obj["kind"]) == "Pod" || kind == "pods" || kind == "pod" {
		if spec, ok := obj["spec"].(map[string]any); ok {
			if volumes, ok := spec["volumes"].([]any); ok {
				for _, v := range volumes {
					vm, _ := v.(map[string]any)
					var refResource, refName string
					if pvc, ok := vm["persistentVolumeClaim"].(map[string]any); ok {
						refResource, refName = "persistentvolumeclaims", fmt.Sprint(pvc["claimName"])
					} else if cm, ok := vm["configMap"].(map[string]any); ok {
						refResource, refName = "configmaps", fmt.Sprint(cm["name"])
					} else if sec, ok := vm["secret"].(map[string]any); ok {
						refResource, refName = "secrets", fmt.Sprint(sec["secretName"])
					}
					if refResource == "" {
						continue
					}
					if o2, err := m.GetObject(cluster, refResource, ns, refName); err == nil {
						related = append(related, map[string]any{
							"group": "", "resource": refResource, "kind": fmt.Sprint(o2["kind"]), "items": []any{o2},
						})
					}
				}
			}
		}
	}

	return map[string]any{
		"object":  obj,
		"yaml":    ToYAML(obj),
		"related": related,
		"events":  events,
	}, nil
}

// Subresource 读取对象的子资源（status / scale 等）。
func (m *Client) Subresource(cluster Cluster, kind, namespace, name, sub string) (map[string]any, error) {
	dyn, _, err := m.dynamicFor(cluster)
	if err != nil {
		return nil, err
	}
	info, gvr, err := m.resolveKind(cluster, kind)
	if err != nil {
		return nil, err
	}
	var ri dynamic.ResourceInterface = dyn.Resource(*gvr)
	if info.Namespaced {
		if namespace == "" {
			namespace = "default"
		}
		ri = dyn.Resource(*gvr).Namespace(namespace)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	raw, err := ri.Get(ctx, name, metav1.GetOptions{}, sub)
	if err != nil {
		return nil, fmt.Errorf("读取子资源失败：%v", err)
	}
	return map[string]any{
		"sub": sub, "object": raw.UnstructuredContent(),
		"yaml": ToYAML(raw.UnstructuredContent()),
	}, nil
}

// rawGet 从 apiserver 读取原始 JSON（供 metrics 等非结构化接口使用）。
func (m *Client) rawGet(restCfg *rest.Config, path string) (map[string]any, error) {
	client := newRawClient(restCfg)
	return client.do("GET", path, "", "")
}

// 确保 corev1/metav1 import 被使用
var _ = corev1.Pod{}
var _ = metav1.ListOptions{}
