package k8s

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/client-go/dynamic"
)

// PatchObject 用 PATCH 修改任意资源（支持 merge / strategic-merge / json-patch）。
func (m *Client) PatchObject(cluster Cluster, kind, namespace, name, subresource string, patch any, contentType string) (map[string]any, error) {
	dyn, _, err := m.dynamicFor(cluster)
	if err != nil {
		return nil, err
	}
	info, gvr, err := m.resolveKind(cluster, kind)
	if err != nil {
		return nil, err
	}
	base := dyn.Resource(*gvr)
	var ri dynamic.ResourceInterface = base
	if info.Namespaced {
		if namespace == "" {
			namespace = "default"
		}
		ri = base.Namespace(namespace)
	}
	patchBytes, err := json.Marshal(patch)
	if err != nil {
		return nil, fmt.Errorf("PATCH 内容无法序列化：%v", err)
	}
	// 支持的内容类型（与 Node 版 allowedTypes 一致）
	allowed := map[string]types.PatchType{
		"application/merge-patch+json":              types.MergePatchType,
		"application/strategic-merge-patch+json":     types.StrategicMergePatchType,
		"application/json-patch+json":                types.JSONPatchType,
		"application/json":                           types.MergePatchType,
	}
	pt, ok := allowed[contentType]
	if !ok {
		pt = types.MergePatchType
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()

	opts := metav1.PatchOptions{}
	// 注：子资源（status/scale）的 patch 走 ri.Patch 的 opts 不支持 SubResource 字段，
	// 这里统一用普通 PATCH；子资源场景由调用方在 patch 中体现。
	obj, err := ri.Patch(ctx, name, pt, patchBytes, opts)
	if err != nil {
		return nil, fmt.Errorf("修改资源失败：%v", err)
	}
	return map[string]any{"ok": true, "object": obj.UnstructuredContent()}, nil
}

// SyncService 创建或更新 Service（与 Node 版 /service-sync 一致）。
func (m *Client) SyncService(cluster Cluster, body map[string]any) (map[string]any, error) {
	cs, err := m.ClientSet(cluster, cluster.Context)
	if err != nil {
		return nil, err
	}
	name := strings.TrimSpace(fmt.Sprint(body["name"]))
	if name == "" || name == "<nil>" {
		return nil, fmt.Errorf("缺少 Service 名称")
	}
	ns := strings.TrimSpace(fmt.Sprint(body["namespace"]))
	if ns == "" || ns == "<nil>" {
		ns = "default"
	}
	mode := fmt.Sprint(body["mode"])
	switch mode {
	case "ClusterIP", "NodePort", "LoadBalancer":
	default:
		mode = "ClusterIP"
	}
	// selector
	selector := map[string]string{}
	if sel, ok := body["selector"].(map[string]any); ok {
		for k, v := range sel {
			selector[k] = fmt.Sprint(v)
		}
	}
	// ports
	ports := []corev1.ServicePort{}
	if arr, ok := body["ports"].([]any); ok {
		for _, item := range arr {
			pm, ok := item.(map[string]any)
			if !ok {
				continue
			}
			p := corev1.ServicePort{Protocol: corev1.ProtocolTCP}
			if nm := strings.TrimSpace(fmt.Sprint(pm["name"])); nm != "" && nm != "<nil>" {
				p.Name = nm
			}
			portNum := 0
			if v, ok := pm["port"].(float64); ok {
				portNum = int(v)
			}
			if portNum <= 0 {
				portNum = 80
			}
			p.Port = int32(portNum)
			// targetPort：数值或字符串
			if tp, ok := pm["targetPort"]; ok && tp != nil {
				switch t := tp.(type) {
				case float64:
					p.TargetPort = intstrFromInt(int(t))
				case string:
					if strings.TrimSpace(t) != "" {
						if n, ok := parseIntStr(t); ok {
							p.TargetPort = intstrFromInt(n)
						} else {
							p.TargetPort = intstrFromString(t)
						}
					} else {
						p.TargetPort = intstrFromInt(portNum)
					}
				}
			} else {
				p.TargetPort = intstrFromInt(portNum)
			}
			if proto := strings.ToLower(strings.TrimSpace(fmt.Sprint(pm["protocol"]))); proto == "udp" {
				p.Protocol = corev1.ProtocolUDP
			}
			if mode == "NodePort" {
				if np, ok := pm["nodePort"].(float64); ok && np > 0 {
					p.NodePort = int32(np)
				}
			}
			ports = append(ports, p)
		}
	}
	labels := map[string]string{}
	if l, ok := body["labels"].(map[string]any); ok {
		for k, v := range l {
			labels[k] = fmt.Sprint(v)
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	existing, gerr := cs.CoreV1().Services(ns).Get(ctx, name, metav1.GetOptions{})
	if gerr != nil || existing == nil {
		svc := &corev1.Service{
			ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns, Labels: labels},
			Spec: corev1.ServiceSpec{
				Type:     corev1.ServiceType(mode),
				Selector: selector,
				Ports:    ports,
			},
		}
		created, err := cs.CoreV1().Services(ns).Create(ctx, svc, metav1.CreateOptions{})
		if err != nil {
			return nil, fmt.Errorf("创建 Service 失败：%v", err)
		}
		return map[string]any{"ok": true, "action": "created", "object": toMapAny(created)}, nil
	}
	// 已存在：更新 type / ports / selector
	existing.Spec.Type = corev1.ServiceType(mode)
	existing.Spec.Selector = selector
	existing.Spec.Ports = ports
	updated, err := cs.CoreV1().Services(ns).Update(ctx, existing, metav1.UpdateOptions{})
	if err != nil {
		return nil, fmt.Errorf("更新 Service 失败：%v", err)
	}
	return map[string]any{"ok": true, "action": "updated", "object": toMapAny(updated)}, nil
}

// intstrFromInt / intstrFromString 辅助。
func intstrFromInt(v int) intstr.IntOrString { return intstr.FromInt(v) }
func intstrFromString(s string) intstr.IntOrString { return intstr.FromString(s) }

// parseIntStr 解析整数字符串。
func parseIntStr(s string) (int, bool) {
	var n int
	_, err := fmt.Sscanf(strings.TrimSpace(s), "%d", &n)
	return n, err == nil
}

// toMapAny 把对象转成 map（用 json 往返，确保字段名与 API 输出一致）。
func toMapAny(v any) map[string]any {
	b, err := json.Marshal(v)
	if err != nil {
		return map[string]any{}
	}
	out := map[string]any{}
	_ = json.Unmarshal(b, &out)
	return out
}
