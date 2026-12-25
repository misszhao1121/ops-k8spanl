package k8s

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"sort"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/discovery/cached/memory"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/restmapper"
)

// dynamicFor 创建 dynamic client 与 RESTMapper（用于任意资源的读写）。
func (m *Client) dynamicFor(cluster Cluster) (dynamic.Interface, *restmapper.DeferredDiscoveryRESTMapper, error) {
	cc, err := m.restConfigFor(cluster, cluster.Context)
	if err != nil {
		return nil, nil, err
	}
	dyn, err := dynamic.NewForConfig(cc)
	if err != nil {
		return nil, nil, fmt.Errorf("创建动态客户端失败：%w", err)
	}
	dc, err := discovery.NewDiscoveryClientForConfig(cc)
	if err != nil {
		return nil, nil, fmt.Errorf("创建发现客户端失败：%w", err)
	}
	cached := memory.NewMemCacheClient(dc)
	mapper := restmapper.NewDeferredDiscoveryRESTMapper(cached)
	return dyn, mapper, nil
}

// ResourceInfo 描述一个可操作的资源类型。
type ResourceInfo struct {
	Kind       string   `json:"kind"`
	Resource   string   `json:"resource"`
	Group      string   `json:"group"`
	Version    string   `json:"version"`
	Namespaced bool     `json:"namespaced"`
	Verbs      []string `json:"verbs"`
}

// ResolveKind 把资源名解析为资源信息（供上层路由使用）。
func (m *Client) ResolveKind(cluster Cluster, kind string) (*ResourceInfo, *schema.GroupVersionResource, error) {
	return m.resolveKind(cluster, kind)
}

// resolveKind 把资源名解析为 GVR 与 Kind（与 Node 版 resolveKind 等价）。
func (m *Client) resolveKind(cluster Cluster, kind string) (*ResourceInfo, *schema.GroupVersionResource, error) {
	dyn, _, err := m.dynamicFor(cluster)
	if err != nil {
		return nil, nil, err
	}
	_ = dyn
	kind = strings.TrimSpace(kind)
	if kind == "" {
		kind = "pods"
	}
	// 简写别名
	aliases := map[string]string{
		"pod": "pods", "po": "pods",
		"deploy": "deployments", "deployment": "deployments", "deployments": "deployments",
		"sts": "statefulsets", "statefulset": "statefulsets", "statefulsets": "statefulsets",
		"ds": "daemonsets", "daemonset": "daemonsets", "daemonsets": "daemonsets",
		"rs": "replicasets", "replicaset": "replicasets", "replicasets": "replicasets",
		"svc": "services", "service": "services", "services": "services",
		"ing": "ingresses", "ingress": "ingresses", "ingresses": "ingresses",
		"cm": "configmaps", "configmap": "configmaps", "configmaps": "configmaps",
		"secret": "secrets", "secrets": "secrets",
		"ns": "namespaces", "namespace": "namespaces", "namespaces": "namespaces",
		"no": "nodes", "node": "nodes", "nodes": "nodes",
		"job": "jobs", "jobs": "jobs",
		"cj": "cronjobs", "cronjob": "cronjobs", "cronjobs": "cronjobs",
		"pvc": "persistentvolumeclaims", "persistentvolumeclaims": "persistentvolumeclaims",
		"pv": "persistentvolumes", "persistentvolumes": "persistentvolumes",
		"sc": "storageclasses", "storageclasses": "storageclasses",
		"sa": "serviceaccounts", "serviceaccounts": "serviceaccounts",
		"ep": "endpoints", "endpoints": "endpoints",
		"event": "events", "events": "events",
	}
	if v, ok := aliases[strings.ToLower(kind)]; ok {
		kind = v
	}

	// 从 discovery 直接查 resource → kind / group / version 的映射
	gvr, kindOut, namespaced, err := m.lookupResource(cluster, kind)
	if err != nil {
		return nil, nil, err
	}
	info := &ResourceInfo{
		Kind:       kindOut,
		Resource:   gvr.Resource,
		Group:      gvr.Group,
		Version:    gvr.Version,
		Namespaced: namespaced,
		Verbs:      []string{},
	}
	return info, &gvr, nil
}

// lookupResource 在集群的 API 资源列表中查找指定资源。
func (m *Client) lookupResource(cluster Cluster, resource string) (schema.GroupVersionResource, string, bool, error) {
	cc, err := m.restConfigFor(cluster, cluster.Context)
	if err != nil {
		return schema.GroupVersionResource{}, "", false, err
	}
	dc, err := discovery.NewDiscoveryClientForConfig(cc)
	if err != nil {
		return schema.GroupVersionResource{}, "", false, err
	}
	_, lists, err := dc.ServerGroupsAndResources()
	if err != nil && len(lists) == 0 {
		return schema.GroupVersionResource{}, "", false, fmt.Errorf("读取集群资源列表失败：%v", err)
	}
	for _, list := range lists {
		gv, perr := schema.ParseGroupVersion(list.GroupVersion)
		if perr != nil {
			continue
		}
		for _, r := range list.APIResources {
			if strings.Contains(r.Name, "/") {
				continue // 子资源
			}
			if r.Name == resource || r.Kind == resource ||
				strings.EqualFold(r.Kind, strings.TrimSuffix(resource, "s")) {
				return schema.GroupVersionResource{
					Group: gv.Group, Version: gv.Version, Resource: r.Name,
				}, r.Kind, r.Namespaced, nil
			}
		}
	}
	return schema.GroupVersionResource{}, "", false, fmt.Errorf("未知的资源类型：%s", resource)
}

// GetObject 读取任意资源对象。
func (m *Client) GetObject(cluster Cluster, kind, namespace, name string) (map[string]any, error) {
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
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	obj, err := ri.Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("读取资源失败：%v", err)
	}
	return obj.UnstructuredContent(), nil
}

// ListObjects 列出任意资源。
func (m *Client) ListObjects(cluster Cluster, kind, namespace string, limit int) ([]map[string]any, error) {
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
	if limit <= 0 {
		limit = 200
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	list, err := ri.List(ctx, metav1.ListOptions{Limit: int64(limit)})
	if err != nil {
		return nil, err
	}
	out := []map[string]any{}
	for _, item := range list.Items {
		out = append(out, item.UnstructuredContent())
	}
	return out, nil
}

// ApplyYAML 用 YAML 内容创建/更新资源（server-side apply 优先，失败回退 create/update）。
func (m *Client) ApplyYAML(cluster Cluster, yamlText, namespace string, dryRun bool) (map[string]any, error) {
	dyn, _, err := m.dynamicFor(cluster)
	if err != nil {
		return nil, err
	}
	docs, err := SplitYAMLDocuments(yamlText)
	if err != nil {
		return nil, err
	}
	results := []map[string]any{}
	for _, doc := range docs {
		obj := &unstructured.Unstructured{}
		if err := yaml.Unmarshal([]byte(doc), &obj.Object); err != nil {
			return nil, fmt.Errorf("解析 YAML 失败：%w", err)
		}
		if obj.GetKind() == "" || obj.GetAPIVersion() == "" {
			continue
		}
		kind := strings.ToLower(obj.GetKind()) + "s"
		info, gvr, err := m.resolveKind(cluster, kind)
		if err != nil {
			// 用 GroupVersionKind 直接尝试
			gv, err := schema.ParseGroupVersion(obj.GetAPIVersion())
			if err != nil {
				return nil, err
			}
			gvr = &schema.GroupVersionResource{Group: gv.Group, Version: gv.Version, Resource: kind}
			info = &ResourceInfo{Kind: obj.GetKind(), Resource: kind, Group: gv.Group, Version: gv.Version, Namespaced: true, Verbs: []string{}}
		}
		ns := namespace
		if ns == "" {
			ns = obj.GetNamespace()
		}
		if ns == "" && info.Namespaced {
			ns = "default"
		}
		var ri dynamic.ResourceInterface = dyn.Resource(*gvr)
		if info.Namespaced {
			ri = dyn.Resource(*gvr).Namespace(ns)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		opts := metav1.CreateOptions{DryRun: []string{}}
		if dryRun {
			opts.DryRun = []string{"All"}
		}
		created, err := ri.Create(ctx, obj, opts)
		if err != nil {
			// 已存在则更新
			existing, gerr := ri.Get(ctx, obj.GetName(), metav1.GetOptions{})
			if gerr != nil {
				cancel()
				return nil, fmt.Errorf("创建资源失败：%v", err)
			}
			obj.SetResourceVersion(existing.GetResourceVersion())
			updated, uerr := ri.Update(ctx, obj, metav1.UpdateOptions{DryRun: opts.DryRun})
			cancel()
			if uerr != nil {
				return nil, fmt.Errorf("更新资源失败：%v", uerr)
			}
			results = append(results, map[string]any{
				"kind": updated.GetKind(), "name": updated.GetName(),
				"namespace": updated.GetNamespace(), "action": "updated",
				"message": fmt.Sprintf("已更新 %s %s/%s", updated.GetKind(), updated.GetNamespace(), updated.GetName()),
			})
			continue
		}
		cancel()
		results = append(results, map[string]any{
			"kind": created.GetKind(), "name": created.GetName(),
			"namespace": created.GetNamespace(), "action": "created",
			"message": fmt.Sprintf("已创建 %s %s/%s", created.GetKind(), created.GetNamespace(), created.GetName()),
		})
	}
	return map[string]any{"results": results, "count": len(results)}, nil
}

// DeleteObject 删除资源。
func (m *Client) DeleteObject(cluster Cluster, kind, namespace, name, propagation string) (map[string]any, error) {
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
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	policy := metav1.DeletePropagationBackground
	if propagation == "Foreground" {
		policy = metav1.DeletePropagationForeground
	}
	if err := ri.Delete(ctx, name, metav1.DeleteOptions{PropagationPolicy: &policy}); err != nil {
		return nil, fmt.Errorf("删除失败：%v", err)
	}
	return map[string]any{
		"ok": true, "status": "删除请求已提交",
		"message": fmt.Sprintf("已请求删除 %s %s/%s", info.Kind, namespace, name),
	}, nil
}

// UpdateObject 用 YAML 覆盖更新资源。
func (m *Client) UpdateObject(cluster Cluster, yamlText, namespace string) (map[string]any, error) {
	dyn, _, err := m.dynamicFor(cluster)
	if err != nil {
		return nil, err
	}
	docs, err := SplitYAMLDocuments(yamlText)
	if err != nil {
		return nil, err
	}
	results := []map[string]any{}
	for _, doc := range docs {
		obj := &unstructured.Unstructured{}
		if err := yaml.Unmarshal([]byte(doc), &obj.Object); err != nil {
			return nil, fmt.Errorf("解析 YAML 失败：%w", err)
		}
		if obj.GetKind() == "" {
			continue
		}
		kind := strings.ToLower(obj.GetKind()) + "s"
		info, gvr, err := m.resolveKind(cluster, kind)
		if err != nil {
			return nil, err
		}
		ns := namespace
		if ns == "" {
			ns = obj.GetNamespace()
		}
		if ns == "" && info.Namespaced {
			ns = "default"
		}
		var ri dynamic.ResourceInterface = dyn.Resource(*gvr)
		if info.Namespaced {
			ri = dyn.Resource(*gvr).Namespace(ns)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		existing, err := ri.Get(ctx, obj.GetName(), metav1.GetOptions{})
		if err != nil {
			cancel()
			return nil, fmt.Errorf("读取现有资源失败：%v", err)
		}
		obj.SetResourceVersion(existing.GetResourceVersion())
		updated, err := ri.Update(ctx, obj, metav1.UpdateOptions{})
		cancel()
		if err != nil {
			return nil, fmt.Errorf("更新失败：%v", err)
		}
		results = append(results, map[string]any{
			"kind": updated.GetKind(), "name": updated.GetName(),
			"namespace": updated.GetNamespace(), "action": "updated",
		})
	}
	return map[string]any{"results": results, "count": len(results)}, nil
}

// ScaleTarget 读取可伸缩资源的副本信息。
func (m *Client) ScaleTarget(cluster Cluster, kind, namespace, name string) (map[string]any, error) {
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
	obj, err := ri.Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return nil, err
	}
	content := obj.UnstructuredContent()
	spec, _ := content["spec"].(map[string]any)
	status, _ := content["status"].(map[string]any)
	replicas := 0
	if v, ok := spec["replicas"].(int64); ok {
		replicas = int(v)
	} else if v, ok := spec["replicas"].(float64); ok {
		replicas = int(v)
	}
	ready := 0
	if v, ok := status["readyReplicas"].(int64); ok {
		ready = int(v)
	}
	return map[string]any{"replicas": replicas, "ready": ready}, nil
}

// ScaleObject 调整副本数。
func (m *Client) ScaleObject(cluster Cluster, kind, namespace, name string, replicas int) (map[string]any, error) {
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
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	patch := []byte(fmt.Sprintf(`{"spec":{"replicas":%d}}`, replicas))
	_, err = ri.Patch(ctx, name, types.StrategicMergePatchType, patch, metav1.PatchOptions{})
	if err != nil {
		return nil, fmt.Errorf("调整副本失败：%v", err)
	}
	return map[string]any{"ok": true, "replicas": replicas, "message": fmt.Sprintf("已将 %s/%s 副本数调整为 %d", namespace, name, replicas)}, nil
}

// PodLogs 读取 Pod 日志。
func (m *Client) PodLogs(cluster Cluster, namespace, pod, container string, tailLines int, previous bool) (string, error) {
	cs, err := m.ClientSet(cluster, cluster.Context)
	if err != nil {
		return "", err
	}
	if namespace == "" {
		namespace = "default"
	}
	if tailLines <= 0 {
		tailLines = 500
	}
	tail := int64(tailLines)
	opts := &corev1.PodLogOptions{
		Container: container,
		TailLines: &tail,
		Previous:  previous,
	}
	req := cs.CoreV1().Pods(namespace).GetLogs(pod, opts)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	stream, err := req.Stream(ctx)
	if err != nil {
		return "", fmt.Errorf("读取日志失败：%v", err)
	}
	defer stream.Close()
	buf, err := io.ReadAll(stream)
	if err != nil {
		return "", fmt.Errorf("读取日志失败：%v", err)
	}
	return string(buf), nil
}

// Discovery 列出集群支持的资源类型（与 Node 版 /discovery 结构一致）。
func (m *Client) Discovery(cluster Cluster) (map[string]any, error) {
	cc, err := m.restConfigFor(cluster, cluster.Context)
	if err != nil {
		return nil, err
	}
	dc, err := discovery.NewDiscoveryClientForConfig(cc)
	if err != nil {
		return nil, err
	}
	_, lists, err := dc.ServerGroupsAndResources()
	if err != nil && len(lists) == 0 {
		return nil, fmt.Errorf("读取集群资源列表失败：%v", err)
	}
	// 按 group 归类（core 组用 "core" 代替空组名）
	groups := map[string][]map[string]any{}
	seen := map[string]bool{}
	for _, list := range lists {
		gv, perr := schema.ParseGroupVersion(list.GroupVersion)
		if perr != nil {
			continue
		}
		for _, r := range list.APIResources {
			if strings.Contains(r.Name, "/") {
				continue // 子资源
			}
			key := gv.Group + "/" + r.Name
			if seen[key] {
				continue
			}
			seen[key] = true
			verbs := []string{}
			for _, v := range r.Verbs {
				verbs = append(verbs, string(v))
			}
			g := gv.Group
			if g == "" {
				g = "core"
			}
			groups[g] = append(groups[g], map[string]any{
				"resource": r.Name, "kind": r.Kind,
				"namespaced": r.Namespaced, "verbs": verbs,
				"version": gv.Version,
			})
		}
	}
	// 每组按 kind 排序
	for g := range groups {
		list := groups[g]
		sort.SliceStable(list, func(i, j int) bool {
			return list[i]["kind"].(string) < list[j]["kind"].(string)
		})
	}
	return map[string]any{
		"groups": groups, "total": len(seen), "groupCount": len(groups),
	}, nil
}

// RawRequest 直接请求 apiserver 路径。
func (m *Client) RawRequest(cluster Cluster, path, method, body, contentType string) (map[string]any, error) {
	cc, err := m.restConfigFor(cluster, cluster.Context)
	if err != nil {
		return nil, err
	}
	client := newRawClient(cc)
	resp, err := client.do(method, path, body, contentType)
	if err != nil {
		return nil, err
	}
	return resp, nil
}

// splitYAMLDocuments 辅助。
func splitYAMLDocuments(text string) ([]string, error) { return SplitYAMLDocuments(text) }

// jsonRoundTrip 辅助（保持 import 使用）。
var _ = json.Marshal
