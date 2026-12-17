package k8s

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"
)

// BatchMetaResult 是一条批量操作的结果。
type BatchMetaResult struct {
	Kind      string `json:"kind"`
	Name      string `json:"name"`
	Namespace string `json:"namespace"`
	OK        bool   `json:"ok"`
	Error     string `json:"error,omitempty"`
}

// BatchMeta 批量修改资源的标签或注解（与 Node 版 /batch-meta 一致）。
func (m *Client) BatchMeta(cluster Cluster, mode string, items []any, patchMap map[string]any, remove []string) (map[string]any, error) {
	if mode != "label" && mode != "annotate" {
		return nil, fmt.Errorf("mode 需为 label 或 annotate")
	}
	if len(items) == 0 {
		return nil, fmt.Errorf("请选择至少一个资源")
	}
	if len(items) > 200 {
		items = items[:200]
	}
	if len(patchMap) == 0 && len(remove) == 0 {
		return nil, fmt.Errorf("没有要修改的内容")
	}
	keyRe := regexp.MustCompile(`^[A-Za-z0-9]([-A-Za-z0-9./_]*[A-Za-z0-9])?$`)
	for k := range patchMap {
		if !keyRe.MatchString(k) {
			return nil, fmt.Errorf("键不合法：%s", k)
		}
	}
	field := "labels"
	if mode == "annotate" {
		field = "annotations"
	}
	// 构造 patch 值
	patch := map[string]any{}
	for k, v := range patchMap {
		if v == nil || fmt.Sprint(v) == "" || fmt.Sprint(v) == "<nil>" {
			patch[k] = nil
			continue
		}
		s := fmt.Sprint(v)
		maxLen := 200
		if mode == "annotate" {
			maxLen = 4000
		}
		if len(s) > maxLen {
			s = s[:maxLen]
		}
		patch[k] = s
	}
	for _, k := range remove {
		if trimStr(k, 120) != "" {
			patch[k] = nil
		}
	}

	results := []BatchMetaResult{}
	for _, it := range items {
		im, ok := it.(map[string]any)
		if !ok {
			continue
		}
		kind := strings.TrimSpace(fmt.Sprint(im["kind"]))
		name := strings.TrimSpace(fmt.Sprint(im["name"]))
		ns := strings.TrimSpace(fmt.Sprint(im["namespace"]))
		if ns == "" || ns == "<nil>" {
			ns = cluster.Namespace
		}
		if ns == "" {
			ns = "default"
		}
		r := BatchMetaResult{Kind: kind, Name: name, Namespace: ns}
		info, gvr, err := m.resolveKind(cluster, kind)
		if err != nil {
			r.Error = err.Error()
			results = append(results, r)
			continue
		}
		var ri = m.dynamicResource(cluster, info, gvr, ns)
		patchBytes, _ := json.Marshal(map[string]any{
			"metadata": map[string]any{field: patch},
		})
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		_, err = ri.Patch(ctx, name, types.MergePatchType, patchBytes, metav1.PatchOptions{})
		cancel()
		if err != nil {
			r.Error = trimStr(err.Error(), 200)
		} else {
			r.OK = true
		}
		results = append(results, r)
	}
	okCount := 0
	for _, r := range results {
		if r.OK {
			okCount++
		}
	}
	return map[string]any{
		"ok": okCount == len(results), "total": len(results),
		"succeeded": okCount, "results": results,
	}, nil
}

// CloneResource 克隆一个工作负载/Service（与 Node 版 /clone 一致）。
func (m *Client) CloneResource(cluster Cluster, kind, name, namespace, newName string, replicas *int, stripLabels bool) (map[string]any, error) {
	if kind == "" {
		kind = "deployments"
	}
	if name == "" {
		return nil, fmt.Errorf("缺少资源名称")
	}
	if newName == "" {
		return nil, fmt.Errorf("请填写新名称")
	}
	if !regexp.MustCompile(`^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$`).MatchString(newName) {
		return nil, fmt.Errorf("新名称需为小写字母、数字、点或短横线")
	}
	if namespace == "" {
		namespace = cluster.Namespace
	}
	if namespace == "" {
		namespace = "default"
	}
	info, gvr, err := m.resolveKind(cluster, kind)
	if err != nil {
		return nil, err
	}
	allowed := map[string]bool{
		"deployments": true, "statefulsets": true, "daemonsets": true,
		"jobs": true, "cronjobs": true, "services": true,
	}
	if !allowed[info.Resource] {
		return nil, fmt.Errorf("暂不支持克隆 %s", info.Kind)
	}
	var ri = m.dynamicResource(cluster, info, gvr, namespace)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// 目标已存在则拒绝
	if _, err := ri.Get(ctx, newName, metav1.GetOptions{}); err == nil {
		return nil, fmt.Errorf("目标 %s 已存在", newName)
	}
	src, err := ri.Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return nil, err
	}
	copy := src.UnstructuredContent()
	// 清理服务端生成的字段
	if meta, ok := copy["metadata"].(map[string]any); ok {
		for _, k := range []string{"uid", "resourceVersion", "generation", "creationTimestamp", "selfLink", "managedFields", "ownerReferences", "finalizers"} {
			delete(meta, k)
		}
		if labels, ok := meta["labels"].(map[string]any); ok {
			delete(labels, "pod-template-hash")
			delete(labels, "controller-revision-hash")
			if stripLabels {
				labels["gx-cloned-from"] = name
			}
		} else {
			meta["labels"] = map[string]any{"gx-cloned-from": name}
		}
		if ann, ok := meta["annotations"].(map[string]any); ok {
			delete(ann, "deployment.kubernetes.io/revision")
			delete(ann, "kubectl.kubernetes.io/last-applied-configuration")
		}
		meta["name"] = newName
		meta["namespace"] = namespace
	}
	delete(copy, "status")
	if spec, ok := copy["spec"].(map[string]any); ok {
		if replicas != nil {
			if _, ok := spec["replicas"]; ok {
				spec["replicas"] = *replicas
			}
		}
		if info.Resource == "services" {
			delete(spec, "clusterIP")
		}
	}
	un := &unstructured.Unstructured{Object: copy}
	created, err := ri.Create(ctx, un, metav1.CreateOptions{})
	if err != nil {
		return nil, fmt.Errorf("克隆失败：%v", err)
	}
	return map[string]any{"ok": true, "object": created.UnstructuredContent()}, nil
}

// RelatedSave 批量保存关联资源（ConfigMap/Secret/Service 等）。
func (m *Client) RelatedSave(cluster Cluster, items []any) (map[string]any, error) {
	if len(items) == 0 {
		return nil, fmt.Errorf("没有要保存的关联资源")
	}
	if len(items) > 30 {
		items = items[:30]
	}
	results := []map[string]any{}
	for _, it := range items {
		im, ok := it.(map[string]any)
		if !ok {
			continue
		}
		kind := strings.TrimSpace(fmt.Sprint(im["kind"]))
		name := strings.TrimSpace(fmt.Sprint(im["name"]))
		ns := strings.TrimSpace(fmt.Sprint(im["namespace"]))
		if ns == "" || ns == "<nil>" {
			ns = cluster.Namespace
		}
		if ns == "" {
			ns = "default"
		}
		patch, ok := im["patch"].(map[string]any)
		if !ok || len(patch) == 0 {
			results = append(results, map[string]any{
				"kind": kind, "name": name, "namespace": ns,
				"ok": true, "skipped": true, "message": "无变更",
			})
			continue
		}
		info, gvr, err := m.resolveKind(cluster, kind)
		if err != nil {
			results = append(results, map[string]any{
				"kind": kind, "name": name, "namespace": ns,
				"ok": false, "error": err.Error(),
			})
			continue
		}
		var ri = m.dynamicResource(cluster, info, gvr, ns)
		// ConfigMap/Secret：把被删除的 data 键显式置 null（strategic-merge 不会删缺失键）
		body := patch
		if info.Resource == "configmaps" || info.Resource == "secrets" {
			if newData, ok := patch["data"].(map[string]any); ok {
				ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
				cur, gerr := ri.Get(ctx, name, metav1.GetOptions{})
				cancel()
				if gerr == nil {
					curObj := cur.UnstructuredContent()
					if curData, ok := curObj["data"].(map[string]any); ok {
						merged := map[string]any{}
						for k, v := range newData {
							merged[k] = v
						}
						for k := range curData {
							if _, exists := newData[k]; !exists {
								merged[k] = nil
							}
						}
						body = map[string]any{}
						for k, v := range patch {
							body[k] = v
						}
						body["data"] = merged
					}
				}
			}
		}
		patchBytes, _ := json.Marshal(body)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		_, err = ri.Patch(ctx, name, types.StrategicMergePatchType, patchBytes, metav1.PatchOptions{})
		cancel()
		if err != nil {
			results = append(results, map[string]any{
				"kind": kind, "name": name, "namespace": ns,
				"ok": false, "error": trimStr(err.Error(), 200),
			})
		} else {
			results = append(results, map[string]any{
				"kind": kind, "name": name, "namespace": ns, "ok": true,
			})
		}
	}
	okCount := 0
	for _, r := range results {
		if r["ok"] == true {
			okCount++
		}
	}
	return map[string]any{
		"ok": okCount == len(results), "total": len(results),
		"succeeded": okCount, "results": results,
	}, nil
}

// dynamicResource 获取可操作的 dynamic resource 接口。
// 放在这里是为了避免与其他文件重复定义。
func (m *Client) dynamicResource(cluster Cluster, info *ResourceInfo, gvr *schema.GroupVersionResource, namespace string) dynamic.ResourceInterface {
	// 用 dynamicFor 获取 dynamic client（忽略 mapper）
	dyn, _, err := m.dynamicFor(cluster)
	if err != nil {
		return nil
	}
	base := dyn.Resource(*gvr)
	if info.Namespaced {
		if namespace == "" {
			namespace = "default"
		}
		return base.Namespace(namespace)
	}
	return base
}
