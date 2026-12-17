package k8s

import (
	"context"
	"fmt"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// Related 返回一个工作负载/资源的关联对象（ConfigMap / Secret / Service / PVC）。
// 与 Node 版 /related 的返回结构一致。
func (m *Client) Related(cluster Cluster, kind, namespace, name string) (map[string]any, error) {
	obj, err := m.GetObject(cluster, kind, namespace, name)
	if err != nil {
		return nil, err
	}
	meta, _ := obj["metadata"].(map[string]any)
	ns := fmt.Sprint(meta["namespace"])
	if ns == "" || ns == "<nil>" {
		ns = namespace
	}
	if ns == "" || ns == "<nil>" {
		ns = "default"
	}

	spec, _ := obj["spec"].(map[string]any)

	// 取 podSpec 与 podMeta（兼容 Deployment/StatefulSet/DaemonSet/Job/CronJob）
	podSpec := map[string]any{}
	podMeta := map[string]any{}
	if tmpl, ok := spec["template"].(map[string]any); ok {
		if ps, ok := tmpl["spec"].(map[string]any); ok {
			podSpec = ps
		}
		if pm, ok := tmpl["metadata"].(map[string]any); ok {
			podMeta = pm
		}
	}
	if jt, ok := spec["jobTemplate"].(map[string]any); ok {
		if jts, ok := jt["spec"].(map[string]any); ok {
			if tmpl, ok := jts["template"].(map[string]any); ok {
				if ps, ok := tmpl["spec"].(map[string]any); ok {
					podSpec = ps
				}
				if pm, ok := tmpl["metadata"].(map[string]any); ok {
					podMeta = pm
				}
			}
		}
	}

	// 1) 收集 ConfigMap / Secret 引用
	cmSet := map[string]bool{}
	secSet := map[string]bool{}
	if vols, ok := podSpec["volumes"].([]any); ok {
		for _, v := range vols {
			vm, _ := v.(map[string]any)
			if cm, ok := vm["configMap"].(map[string]any); ok {
				if n := fmt.Sprint(cm["name"]); n != "" && n != "<nil>" {
					cmSet[n] = true
				}
			}
			if sec, ok := vm["secret"].(map[string]any); ok {
				if n := fmt.Sprint(sec["secretName"]); n != "" && n != "<nil>" {
					secSet[n] = true
				}
			}
			if proj, ok := vm["projected"].(map[string]any); ok {
				if srcs, ok := proj["sources"].([]any); ok {
					for _, s := range srcs {
						sm, _ := s.(map[string]any)
						if cm, ok := sm["configMap"].(map[string]any); ok {
							if n := fmt.Sprint(cm["name"]); n != "" && n != "<nil>" {
								cmSet[n] = true
							}
						}
						if sec, ok := sm["secret"].(map[string]any); ok {
							if n := fmt.Sprint(sec["name"]); n != "" && n != "<nil>" {
								secSet[n] = true
							}
						}
					}
				}
			}
		}
	}
	// envFrom / env.valueFrom
	containers := []map[string]any{}
	if cs, ok := podSpec["containers"].([]any); ok {
		for _, c := range cs {
			if cm, ok := c.(map[string]any); ok {
				containers = append(containers, cm)
			}
		}
	}
	if cs, ok := podSpec["initContainers"].([]any); ok {
		for _, c := range cs {
			if cm, ok := c.(map[string]any); ok {
				containers = append(containers, cm)
			}
		}
	}
	for _, c := range containers {
		if ef, ok := c["envFrom"].([]any); ok {
			for _, e := range ef {
				em, _ := e.(map[string]any)
				if cmr, ok := em["configMapRef"].(map[string]any); ok {
					if n := fmt.Sprint(cmr["name"]); n != "" && n != "<nil>" {
						cmSet[n] = true
					}
				}
				if sr, ok := em["secretRef"].(map[string]any); ok {
					if n := fmt.Sprint(sr["name"]); n != "" && n != "<nil>" {
						secSet[n] = true
					}
				}
			}
		}
		if env, ok := c["env"].([]any); ok {
			for _, e := range env {
				em, _ := e.(map[string]any)
				if vf, ok := em["valueFrom"].(map[string]any); ok {
					if ckr, ok := vf["configMapKeyRef"].(map[string]any); ok {
						if n := fmt.Sprint(ckr["name"]); n != "" && n != "<nil>" {
							cmSet[n] = true
						}
					}
					if skr, ok := vf["secretKeyRef"].(map[string]any); ok {
						if n := fmt.Sprint(skr["name"]); n != "" && n != "<nil>" {
							secSet[n] = true
						}
					}
				}
			}
		}
	}

	// 2) Service：按 selector 匹配 pod 标签
	podLabels := map[string]any{}
	if l, ok := podMeta["labels"].(map[string]any); ok {
		podLabels = l
	}
	selector := map[string]any{}
	if sel, ok := spec["selector"].(map[string]any); ok {
		if ml, ok := sel["matchLabels"].(map[string]any); ok {
			selector = ml
		}
	}
	svcCandidates := []map[string]any{}
	cs, err := m.ClientSet(cluster, cluster.Context)
	if err == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		svcs, serr := cs.CoreV1().Services(ns).List(ctx, metav1.ListOptions{})
		cancel()
		if serr == nil {
			for _, s := range svcs.Items {
				if len(s.Spec.Selector) == 0 {
					continue
				}
				hit := true
				for k, v := range s.Spec.Selector {
					lv, ok := podLabels[k]
					if !ok || fmt.Sprint(lv) != v {
						hit = false
						break
					}
				}
				if hit {
					ports := []map[string]any{}
					for _, p := range s.Spec.Ports {
						ports = append(ports, map[string]any{
							"name": p.Name, "port": p.Port,
							"targetPort": p.TargetPort.String(),
							"nodePort":   fmt.Sprint(p.NodePort), "protocol": string(p.Protocol),
						})
					}
					svcCandidates = append(svcCandidates, map[string]any{
						"name": s.Name, "type": string(s.Spec.Type),
						"clusterIP": s.Spec.ClusterIP, "ports": ports,
						"selector": s.Spec.Selector, "labels": s.Labels,
						"createdAt": s.CreationTimestamp.Time.Format("2006-01-02T15:04:05Z"),
					})
				}
			}
		}
	}

	// 3) PVC
	pvcs := []map[string]any{}
	if vols, ok := podSpec["volumes"].([]any); ok {
		for _, v := range vols {
			vm, _ := v.(map[string]any)
			if pvc, ok := vm["persistentVolumeClaim"].(map[string]any); ok {
				cn := fmt.Sprint(pvc["claimName"])
				if cn != "" && cn != "<nil>" {
					ro := false
					if b, ok := pvc["readOnly"].(bool); ok {
						ro = b
					}
					pvcs = append(pvcs, map[string]any{"name": cn, "readOnly": ro})
				}
			}
		}
	}

	// 4) 读取 ConfigMap / Secret 内容
	readCm := func(n string) map[string]any {
		if cs == nil {
			return map[string]any{"name": n, "exists": false, "error": "集群不可用", "data": map[string]any{}}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		cm, err := cs.CoreV1().ConfigMaps(ns).Get(ctx, n, metav1.GetOptions{})
		if err != nil {
			return map[string]any{"name": n, "exists": false, "error": trimStr(err.Error(), 120), "data": map[string]any{}}
		}
		binKeys := []string{}
		for k := range cm.BinaryData {
			binKeys = append(binKeys, k)
		}
		return map[string]any{
			"name": n, "exists": true, "data": cm.Data,
			"binaryData": binKeys, "immutable": cm.Immutable,
			"createdAt": cm.CreationTimestamp.Time.Format("2006-01-02T15:04:05Z"),
		}
	}
	readSecret := func(n string) map[string]any {
		if cs == nil {
			return map[string]any{"name": n, "exists": false, "error": "集群不可用", "data": map[string]any{}}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		s, err := cs.CoreV1().Secrets(ns).Get(ctx, n, metav1.GetOptions{})
		if err != nil {
			return map[string]any{"name": n, "exists": false, "error": trimStr(err.Error(), 120), "data": map[string]any{}}
		}
		decoded := map[string]string{}
		for k, v := range s.Data {
			decoded[k] = string(v)
		}
		return map[string]any{
			"name": n, "exists": true, "type": string(s.Type), "data": decoded,
			"createdAt": s.CreationTimestamp.Time.Format("2006-01-02T15:04:05Z"),
		}
	}

	cmNames := make([]string, 0, len(cmSet))
	for n := range cmSet {
		cmNames = append(cmNames, n)
	}
	secNames := make([]string, 0, len(secSet))
	for n := range secSet {
		secNames = append(secNames, n)
	}
	configMaps := []map[string]any{}
	for _, n := range cmNames {
		configMaps = append(configMaps, readCm(n))
	}
	secrets := []map[string]any{}
	for _, n := range secNames {
		secrets = append(secrets, readSecret(n))
	}

	workloadKind, _ := obj["kind"].(string)
	if workloadKind == "" || workloadKind == "<nil>" {
		workloadKind = strings.TrimSuffix(kind, "s")
	}

	return map[string]any{
		"namespace":  ns,
		"workload":   map[string]any{"kind": workloadKind, "name": name},
		"configMaps": configMaps,
		"secrets":    secrets,
		"services":   svcCandidates,
		"pvcs":       pvcs,
		"podLabels":  podLabels,
		"selector":   selector,
	}, nil
}

// 引用 corev1 保持 import
var _ = corev1.ConfigMap{}
