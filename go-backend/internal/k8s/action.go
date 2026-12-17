package k8s

import (
	"context"
	"fmt"
	"strings"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
)

// Action 对工作负载执行操作（scale/restart/delete/drain/…）。
func (m *Client) Action(cluster Cluster, action string, body map[string]any) (map[string]any, error) {
	cs, err := m.ClientSet(cluster, cluster.Context)
	if err != nil {
		return nil, err
	}
	kind := strings.ToLower(str(body["kind"]))
	name := strings.TrimSpace(str(body["name"]))
	if name == "" {
		return nil, fmt.Errorf("缺少资源名称")
	}
	ns := strings.TrimSpace(str(body["namespace"]))
	if ns == "" {
		ns = cluster.Namespace
	}
	if ns == "" {
		ns = "default"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	switch action {
	case "scale":
		replicas, ok := toInt(body["replicas"])
		if !ok || replicas < 0 || replicas > 2000 {
			return nil, fmt.Errorf("副本数需为 0~2000 的整数")
		}
		patch := fmt.Sprintf(`{"spec":{"replicas":%d}}`, replicas)
		switch kind {
		case "deployments", "deployment":
			_, err = cs.AppsV1().Deployments(ns).Patch(ctx, name, types.StrategicMergePatchType, []byte(patch), metav1.PatchOptions{})
		case "statefulsets", "statefulset":
			_, err = cs.AppsV1().StatefulSets(ns).Patch(ctx, name, types.StrategicMergePatchType, []byte(patch), metav1.PatchOptions{})
		case "replicasets", "replicaset":
			_, err = cs.AppsV1().ReplicaSets(ns).Patch(ctx, name, types.StrategicMergePatchType, []byte(patch), metav1.PatchOptions{})
		default:
			return nil, fmt.Errorf("%s 不支持调整副本数", kind)
		}
		if err != nil {
			return nil, err
		}
		return map[string]any{"ok": true, "action": action, "message": fmt.Sprintf("已将 %s/%s 副本数调整为 %d", ns, name, replicas)}, nil

	case "restart":
		stamp := time.Now().UTC().Format(time.RFC3339)
		patch := fmt.Sprintf(`{"spec":{"template":{"metadata":{"annotations":{"kubectl.kubernetes.io/restartedAt":"%s"}}}}}`, stamp)
		switch kind {
		case "deployments", "deployment":
			_, err = cs.AppsV1().Deployments(ns).Patch(ctx, name, types.StrategicMergePatchType, []byte(patch), metav1.PatchOptions{})
		case "statefulsets", "statefulset":
			_, err = cs.AppsV1().StatefulSets(ns).Patch(ctx, name, types.StrategicMergePatchType, []byte(patch), metav1.PatchOptions{})
		case "daemonsets", "daemonset":
			_, err = cs.AppsV1().DaemonSets(ns).Patch(ctx, name, types.StrategicMergePatchType, []byte(patch), metav1.PatchOptions{})
		default:
			return nil, fmt.Errorf("%s 不支持滚动重启", kind)
		}
		if err != nil {
			return nil, err
		}
		return map[string]any{"ok": true, "action": action, "message": fmt.Sprintf("已触发 %s/%s 滚动重启", ns, name)}, nil

	case "delete":
		policy := metav1.DeletePropagationBackground
		if p := str(body["propagation"]); p == "Foreground" {
			policy = metav1.DeletePropagationForeground
		}
		switch kind {
		case "pods", "pod":
			err = cs.CoreV1().Pods(ns).Delete(ctx, name, metav1.DeleteOptions{PropagationPolicy: &policy})
		case "deployments", "deployment":
			err = cs.AppsV1().Deployments(ns).Delete(ctx, name, metav1.DeleteOptions{PropagationPolicy: &policy})
		case "statefulsets", "statefulset":
			err = cs.AppsV1().StatefulSets(ns).Delete(ctx, name, metav1.DeleteOptions{PropagationPolicy: &policy})
		case "daemonsets", "daemonset":
			err = cs.AppsV1().DaemonSets(ns).Delete(ctx, name, metav1.DeleteOptions{PropagationPolicy: &policy})
		case "services", "service":
			err = cs.CoreV1().Services(ns).Delete(ctx, name, metav1.DeleteOptions{})
		case "configmaps", "configmap":
			err = cs.CoreV1().ConfigMaps(ns).Delete(ctx, name, metav1.DeleteOptions{})
		case "secrets", "secret":
			err = cs.CoreV1().Secrets(ns).Delete(ctx, name, metav1.DeleteOptions{})
		case "pvc", "persistentvolumeclaims":
			err = cs.CoreV1().PersistentVolumeClaims(ns).Delete(ctx, name, metav1.DeleteOptions{})
		case "nodes", "node":
			err = cs.CoreV1().Nodes().Delete(ctx, name, metav1.DeleteOptions{})
		default:
			return nil, fmt.Errorf("不支持删除的资源类型：%s", kind)
		}
		if err != nil {
			return nil, err
		}
		return map[string]any{"ok": true, "action": action, "message": fmt.Sprintf("已请求删除 %s/%s", ns, name), "status": "删除请求已提交"}, nil

	case "cordon", "uncordon":
		var unschedulable bool
		if action == "cordon" {
			unschedulable = true
		}
		patch := fmt.Sprintf(`{"spec":{"unschedulable":%t}}`, unschedulable)
		_, err = cs.CoreV1().Nodes().Patch(ctx, name, types.StrategicMergePatchType, []byte(patch), metav1.PatchOptions{})
		if err != nil {
			return nil, err
		}
		word := "已标记为不可调度"
		if action == "uncordon" {
			word = "已恢复可调度"
		}
		return map[string]any{"ok": true, "action": action, "message": fmt.Sprintf("节点 %s %s", name, word)}, nil

	case "label", "annotate":
		key := str(body["key"])
		value := str(body["value"])
		if key == "" {
			return nil, fmt.Errorf("缺少 key")
		}
		patchKey := "metadata/labels"
		if action == "annotate" {
			patchKey = "metadata/annotations"
		}
		patch := fmt.Sprintf(`{"%s":{"%s":"%s"}}`, patchKey, key, value)
		switch kind {
		case "pods", "pod":
			_, err = cs.CoreV1().Pods(ns).Patch(ctx, name, types.StrategicMergePatchType, []byte(patch), metav1.PatchOptions{})
		case "deployments", "deployment":
			_, err = cs.AppsV1().Deployments(ns).Patch(ctx, name, types.StrategicMergePatchType, []byte(patch), metav1.PatchOptions{})
		case "nodes", "node":
			_, err = cs.CoreV1().Nodes().Patch(ctx, name, types.StrategicMergePatchType, []byte(patch), metav1.PatchOptions{})
		default:
			return nil, fmt.Errorf("%s 不支持该操作", kind)
		}
		if err != nil {
			return nil, err
		}
		return map[string]any{"ok": true, "action": action, "message": fmt.Sprintf("已更新 %s/%s 的%s", ns, name, patchKey)}, nil

	case "suspend", "pause":
		// Job 的 suspend 字段
		val := "true"
		if action == "pause" {
			val = "true"
		}
		patch := fmt.Sprintf(`{"spec":{"suspend":%s}}`, val)
		_, err = cs.BatchV1().Jobs(ns).Patch(ctx, name, types.StrategicMergePatchType, []byte(patch), metav1.PatchOptions{})
		if err != nil {
			return nil, err
		}
		return map[string]any{"ok": true, "action": action, "message": fmt.Sprintf("已%s %s/%s", action, ns, name)}, nil

	default:
		return nil, fmt.Errorf("不支持的操作：%s", action)
	}
}

func toInt(v any) (int, bool) {
	switch t := v.(type) {
	case float64:
		return int(t), true
	case int:
		return t, true
	case int64:
		return int(t), true
	default:
		return 0, false
	}
}

func str(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
}

// ensure imports used
var _ = appsv1.Deployment{}
var _ = corev1.Pod{}
