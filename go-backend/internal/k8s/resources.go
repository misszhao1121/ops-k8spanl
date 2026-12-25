package k8s

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apiextensionsclient "k8s.io/apiextensions-apiserver/pkg/client/clientset/clientset"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// ResourceMeta 描述一次资源查询的元信息（与 Node 版 resources 顶层字段一致）。
type ResourceMeta struct {
	Kind             string   `json:"kind"`
	Resource         string   `json:"resource"`
	Group            string   `json:"group"`
	Version          string   `json:"version"`
	Namespaced       bool     `json:"namespaced"`
	Verbs            []string `json:"verbs"`
	Namespace        string   `json:"namespace"`
	Total            int      `json:"total"`
	Remaining        int      `json:"remaining"`
	ContinueToken    string   `json:"continueToken"`
	MetricsAvailable bool     `json:"metricsAvailable"`
	ServerTime       string   `json:"serverTime"`
	CachedAt         int64    `json:"cachedAt"`
	Stale            bool     `json:"stale"`
}

// Resources 列出集群资源（按 kind 过滤），同时返回元信息。
func (m *Client) Resources(cluster Cluster, kind, namespace, field string, limit int) ([]map[string]any, *ResourceMeta, error) {
	cs, err := m.ClientSet(cluster, cluster.Context)
	if err != nil {
		return nil, nil, err
	}
	if limit <= 0 {
		limit = 500
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	opts := metav1.ListOptions{Limit: int64(limit)}
	if field != "" {
		opts.FieldSelector = field
	}
	out := []map[string]any{}

	switch strings.ToLower(kind) {
	case "", "all":
		pods, _ := cs.CoreV1().Pods("").List(ctx, opts)
		for _, p := range pods.Items {
			out = append(out, podRow(p))
		}
		nodes, _ := cs.CoreV1().Nodes().List(ctx, metav1.ListOptions{Limit: int64(limit)})
		for _, n := range nodes.Items {
			out = append(out, nodeRow(n))
		}
	case "pods", "pod":
		pods, err := cs.CoreV1().Pods(namespace).List(ctx, opts)
		if err != nil {
			return nil, nil, err
		}
		for _, p := range pods.Items {
			out = append(out, podRow(p))
		}
	case "deployments", "deployment":
		list, err := cs.AppsV1().Deployments(namespace).List(ctx, opts)
		if err != nil {
			return nil, nil, err
		}
		for _, d := range list.Items {
			out = append(out, workloadRow(d))
		}
	case "statefulsets", "statefulset":
		list, err := cs.AppsV1().StatefulSets(namespace).List(ctx, opts)
		if err != nil {
			return nil, nil, err
		}
		for _, s := range list.Items {
			out = append(out, statefulSetRow(s))
		}
	case "daemonsets", "daemonset":
		list, err := cs.AppsV1().DaemonSets(namespace).List(ctx, opts)
		if err != nil {
			return nil, nil, err
		}
		for _, s := range list.Items {
			out = append(out, daemonSetRow(s))
		}
	case "jobs", "job":
		list, err := cs.BatchV1().Jobs(namespace).List(ctx, opts)
		if err != nil {
			return nil, nil, err
		}
		for _, j := range list.Items {
			out = append(out, jobRow(j))
		}
	case "cronjobs", "cronjob":
		list, err := cs.BatchV1().CronJobs(namespace).List(ctx, opts)
		if err != nil {
			return nil, nil, err
		}
		for _, j := range list.Items {
			out = append(out, cronJobRow(j))
		}
	case "replicasets", "replicaset":
		list, err := cs.AppsV1().ReplicaSets(namespace).List(ctx, opts)
		if err != nil {
			return nil, nil, err
		}
		for _, r := range list.Items {
			out = append(out, map[string]any{
				"name": r.Name, "namespace": r.Namespace,
				"kind": "ReplicaSet", "uid": string(r.UID),
				"ready":      fmt.Sprintf("%d/%d", r.Status.ReadyReplicas, r.Status.Replicas),
				"replicas":   r.Status.Replicas,
				"images":     []string{},
				"createdAt":  r.CreationTimestamp.Time.Format(time.RFC3339),
				"age":        ageSeconds(r.CreationTimestamp.Time),
				"labels":     r.Labels,
				"conditions": []any{},
			})
		}
	case "services", "service":
		list, err := cs.CoreV1().Services(namespace).List(ctx, opts)
		if err != nil {
			return nil, nil, err
		}
		for _, s := range list.Items {
			lb := []string{}
			for _, ing := range s.Status.LoadBalancer.Ingress {
				if ing.IP != "" {
					lb = append(lb, ing.IP)
				} else {
					lb = append(lb, ing.Hostname)
				}
			}
			out = append(out, map[string]any{
				"name": s.Name, "namespace": s.Namespace, "uid": string(s.UID),
				"type":            s.Spec.Type,
				"clusterIP":       s.Spec.ClusterIP,
				"externalName":    s.Spec.ExternalName,
				"externalIPs":     strings.Join(s.Spec.ExternalIPs, ","),
				"loadBalancer":    strings.Join(lb, ","),
				"ports":           serviceEndpoints(s),
				"selector":        labelPairs(s.Spec.Selector),
				"sessionAffinity": s.Spec.SessionAffinity,
				"createdAt":       s.CreationTimestamp.Time.Format(time.RFC3339),
				"age":             ageSeconds(s.CreationTimestamp.Time),
				"labels":          s.Labels,
			})
		}
	case "ingresses", "ingress":
		list, err := cs.NetworkingV1().Ingresses(namespace).List(ctx, opts)
		if err != nil {
			return nil, nil, err
		}
		for _, i := range list.Items {
			hosts := []string{}
			for _, r := range i.Spec.Rules {
				if r.Host != "" {
					hosts = append(hosts, r.Host)
				}
			}
			addrList := []string{}
			for _, x := range i.Status.LoadBalancer.Ingress {
				if x.IP != "" {
					addrList = append(addrList, x.IP)
				} else {
					addrList = append(addrList, x.Hostname)
				}
			}
			rules := []map[string]any{}
			for _, r := range i.Spec.Rules {
				paths := []string{}
				if r.HTTP != nil {
					for _, pp := range r.HTTP.Paths {
						svcName := "default"
						port := ""
						if pp.Backend.Service != nil {
							svcName = pp.Backend.Service.Name
							if pp.Backend.Service.Port.Number != 0 {
								port = itoa(int(pp.Backend.Service.Port.Number))
							} else {
								port = pp.Backend.Service.Port.Name
							}
						}
						p := pp.Path
						if p == "" {
							p = "/"
						}
						paths = append(paths, p+" → "+svcName+":"+port)
					}
				}
				host := r.Host
				if host == "" {
					host = "*"
				}
				rules = append(rules, map[string]any{"host": host, "paths": paths})
			}
			tls := []string{}
			for _, t := range i.Spec.TLS {
				tls = append(tls, strings.Join(t.Hosts, ",")+"→"+t.SecretName)
			}
			className := ""
			if i.Spec.IngressClassName != nil {
				className = *i.Spec.IngressClassName
			}
			out = append(out, map[string]any{
				"name": i.Name, "namespace": i.Namespace, "uid": string(i.UID),
				"class": className, "hosts": hosts,
				"addresses": strings.Join(addrList, ","),
				"rules":     rules, "tls": tls,
				"createdAt": i.CreationTimestamp.Time.Format(time.RFC3339),
				"age":       ageSeconds(i.CreationTimestamp.Time),
			})
		}
	case "configmaps", "configmap":
		list, err := cs.CoreV1().ConfigMaps(namespace).List(ctx, opts)
		if err != nil {
			return nil, nil, err
		}
		for _, cm := range list.Items {
			keyNames := []string{}
			for k := range cm.Data {
				keyNames = append(keyNames, k)
			}
			sort.Strings(keyNames)
			if len(keyNames) > 24 {
				keyNames = keyNames[:24]
			}
			immutable := false
			if cm.Immutable != nil {
				immutable = *cm.Immutable
			}
			b, _ := json.Marshal(cm.Data)
			out = append(out, map[string]any{
				"name": cm.Name, "namespace": cm.Namespace, "uid": string(cm.UID),
				"keys":      len(cm.Data) + len(cm.BinaryData),
				"keyNames":  keyNames,
				"bytes":     len(b),
				"immutable": immutable,
				"createdAt": cm.CreationTimestamp.Time.Format(time.RFC3339),
				"age":       ageSeconds(cm.CreationTimestamp.Time),
				"labels":    cm.Labels,
			})
		}
	case "secrets", "secret":
		list, err := cs.CoreV1().Secrets(namespace).List(ctx, opts)
		if err != nil {
			return nil, nil, err
		}
		for _, s := range list.Items {
			keyNames := []string{}
			for k := range s.Data {
				keyNames = append(keyNames, k)
			}
			sort.Strings(keyNames)
			if len(keyNames) > 24 {
				keyNames = keyNames[:24]
			}
			total := 0
			for _, v := range s.Data {
				total += len(base64.StdEncoding.EncodeToString(v))
			}
			out = append(out, map[string]any{
				"name": s.Name, "namespace": s.Namespace, "uid": string(s.UID),
				"type":      string(s.Type),
				"keys":      len(s.Data),
				"keyNames":  keyNames,
				"bytes":     total,
				"createdAt": s.CreationTimestamp.Time.Format(time.RFC3339),
				"age":       ageSeconds(s.CreationTimestamp.Time),
				"labels":    s.Labels,
			})
		}
	case "namespaces", "namespace":
		list, err := cs.CoreV1().Namespaces().List(ctx, opts)
		if err != nil {
			return nil, nil, err
		}
		for _, n := range list.Items {
			out = append(out, map[string]any{
				"name": n.Name, "uid": string(n.UID),
				"status":    string(n.Status.Phase),
				"createdAt": n.CreationTimestamp.Time.Format(time.RFC3339),
				"age":       ageSeconds(n.CreationTimestamp.Time),
				"labels":    n.Labels,
			})
		}
	case "pvc", "persistentvolumeclaims":
		list, err := cs.CoreV1().PersistentVolumeClaims(namespace).List(ctx, opts)
		if err != nil {
			return nil, nil, err
		}
		for _, p := range list.Items {
			reasons := []string{}
			for _, c := range p.Status.Conditions {
				r := c.Reason
				if r == "" {
					r = c.Message
				}
				reasons = append(reasons, string(c.Type)+":"+r)
			}
			accessModes := []string{}
			for _, m := range p.Spec.AccessModes {
				accessModes = append(accessModes, string(m))
			}
			useModes := []string{}
			for _, m := range p.Status.AccessModes {
				useModes = append(useModes, string(m))
			}
			capacity := ""
			if q, ok := p.Status.Capacity[corev1.ResourceStorage]; ok {
				capacity = q.String()
			}
			want := ""
			if q, ok := p.Spec.Resources.Requests[corev1.ResourceStorage]; ok {
				want = q.String()
			}
			volumeMode := "Filesystem"
			if p.Spec.VolumeMode != nil {
				volumeMode = string(*p.Spec.VolumeMode)
			}
			out = append(out, map[string]any{
				"name": p.Name, "namespace": p.Namespace, "uid": string(p.UID),
				"status":   string(p.Status.Phase),
				"volume":   p.Spec.VolumeName,
				"capacity": capacity, "want": want,
				"accessModes":  strings.Join(accessModes, ","),
				"useModes":     strings.Join(useModes, ","),
				"storageClass": p.Spec.StorageClassName,
				"volumeMode":   volumeMode,
				"selector":     safeLabelPairs(p.Spec.Selector),
				"createdAt":    p.CreationTimestamp.Time.Format(time.RFC3339),
				"age":          ageSeconds(p.CreationTimestamp.Time),
				"reasons":      strings.Join(reasons, "; "),
			})
		}
	case "nodes", "node":
		list, err := cs.CoreV1().Nodes().List(ctx, metav1.ListOptions{Limit: int64(limit)})
		if err != nil {
			return nil, nil, err
		}
		for _, n := range list.Items {
			out = append(out, nodeRow(n))
		}
	case "events", "event":
		evs, err := m.Events(cluster, namespace, "", limit)
		if err != nil {
			return nil, nil, err
		}
		for _, e := range evs {
			out = append(out, e)
		}
	default:
		return nil, nil, fmt.Errorf("不支持的资源类型：%s", kind)
	}
	meta := &ResourceMeta{
		Kind: "", Resource: "", Group: "", Version: "", Namespaced: true,
		Verbs: []string{}, Namespace: namespace, Total: len(out),
		Remaining: 0, ContinueToken: "", MetricsAvailable: false,
		ServerTime: time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
		CachedAt:   time.Now().UnixMilli(), Stale: false,
	}
	if info, _, err := m.resolveKind(cluster, kind); err == nil {
		meta.Kind = info.Kind
		meta.Resource = info.Resource
		meta.Group = info.Group
		meta.Version = info.Version
		meta.Namespaced = info.Namespaced
	}
	// metrics API 可用性（Node 版 summary 也会检测）
	if cs, err := m.ClientSet(cluster, cluster.Context); err == nil {
		meta.MetricsAvailable = metricsAvailable(cs)
	}
	return out, meta, nil
}

func podRow(p corev1.Pod) map[string]any {
	// 与 Node 版 resources 路由一致：不输出 kind / nodeName（前端用 name + node）
	return podView(p)
}

// serviceEndpoints 输出 Service 端口的展示字符串（与 Node 版一致）。
// 格式：name:port→targetPort:nodePort/protocol，多个用中文逗号分隔。
func serviceEndpoints(s corev1.Service) string {
	parts := []string{}
	for _, p := range s.Spec.Ports {
		var b strings.Builder
		if p.Name != "" {
			b.WriteString(p.Name)
			b.WriteString(":")
		}
		b.WriteString(itoa(int(p.Port)))
		target := p.TargetPort.String()
		if target != "" && target != itoa(int(p.Port)) {
			b.WriteString("→")
			b.WriteString(target)
		}
		if p.NodePort != 0 {
			b.WriteString(":")
			b.WriteString(itoa(int(p.NodePort)))
		}
		b.WriteString("/")
		proto := string(p.Protocol)
		if proto == "" {
			proto = "TCP"
		}
		b.WriteString(proto)
		parts = append(parts, b.String())
	}
	return strings.Join(parts, "，")
}

// workloadRow 输出 Deployment 行（与 Node 版 k8s-api.js 的 workload 分支一致）。
// 注意：Node 版只有 completions/parallelism/replicas 在 undefined 时被省略，
// 其余字段总是输出（空字符串或 false），因此这里逐个 delete 可选键。
func workloadRow(d appsv1.Deployment) map[string]any {
	images := []string{}
	for _, c := range d.Spec.Template.Spec.Containers {
		images = append(images, c.Image)
	}
	replicas := int32(0)
	if d.Spec.Replicas != nil {
		replicas = *d.Spec.Replicas
	}
	row := map[string]any{
		"name": d.Name, "namespace": d.Namespace,
		"kind": "Deployment", "uid": string(d.UID),
		"ready":       workloadReady("Deployment", d.Status.ReadyReplicas, replicas),
		"replicas":    d.Status.Replicas,
		"images":      images,
		"strategy":    d.Spec.Strategy.Type,
		"restart":     d.Spec.Template.Spec.RestartPolicy,
		"createdAt":   d.CreationTimestamp.Time.Format(time.RFC3339),
		"age":         ageSeconds(d.CreationTimestamp.Time),
		"labels":      d.Labels,
		"annotations": len(d.Annotations),
		"conditions":  deploymentConditions(d.Status.Conditions),
		"abnormal":    workloadAbnormal("Deployment", d.Status.ReadyReplicas, replicas),
		"schedule":    "", "suspend": false, "lastSchedule": "", "concurrency": "",
		"failed": int32(0), "succeeded": int32(0),
		"revision":       d.Annotations["deployment.kubernetes.io/revision"],
		"paused":         d.Spec.Paused,
		"selector":       safeLabelPairs(d.Spec.Selector),
		"containerCount": len(d.Spec.Template.Spec.Containers),
	}
	delete(row, "completions")
	delete(row, "parallelism")
	return row
}

// statefulSetRow 输出 StatefulSet 行。
func statefulSetRow(s appsv1.StatefulSet) map[string]any {
	images := []string{}
	for _, c := range s.Spec.Template.Spec.Containers {
		images = append(images, c.Image)
	}
	desired := int32(0)
	if s.Spec.Replicas != nil {
		desired = *s.Spec.Replicas
	}
	row := map[string]any{
		"name": s.Name, "namespace": s.Namespace,
		"kind": "StatefulSet", "uid": string(s.UID),
		"ready":       workloadReady("StatefulSet", s.Status.ReadyReplicas, desired),
		"replicas":    s.Status.Replicas,
		"images":      images,
		"strategy":    s.Spec.UpdateStrategy.Type,
		"restart":     s.Spec.Template.Spec.RestartPolicy,
		"createdAt":   s.CreationTimestamp.Time.Format(time.RFC3339),
		"age":         ageSeconds(s.CreationTimestamp.Time),
		"labels":      s.Labels,
		"annotations": len(s.Annotations),
		"conditions":  statefulSetConditions(s.Status.Conditions),
		"abnormal":    workloadAbnormal("StatefulSet", s.Status.ReadyReplicas, desired),
		"schedule":    "", "suspend": false, "lastSchedule": "", "concurrency": "",
		"failed": int32(0), "succeeded": int32(0),
		"revision": "", "paused": false,
		"selector":       safeLabelPairs(s.Spec.Selector),
		"containerCount": len(s.Spec.Template.Spec.Containers),
	}
	delete(row, "completions")
	delete(row, "parallelism")
	return row
}

// daemonSetRow 输出 DaemonSet 行。
func daemonSetRow(s appsv1.DaemonSet) map[string]any {
	images := []string{}
	for _, c := range s.Spec.Template.Spec.Containers {
		images = append(images, c.Image)
	}
	row := map[string]any{
		"name": s.Name, "namespace": s.Namespace,
		"kind": "DaemonSet", "uid": string(s.UID),
		"ready":       workloadReady("DaemonSet", s.Status.NumberReady, s.Status.DesiredNumberScheduled),
		"replicas":    s.Status.DesiredNumberScheduled,
		"images":      images,
		"strategy":    s.Spec.UpdateStrategy.Type,
		"restart":     s.Spec.Template.Spec.RestartPolicy,
		"createdAt":   s.CreationTimestamp.Time.Format(time.RFC3339),
		"age":         ageSeconds(s.CreationTimestamp.Time),
		"labels":      s.Labels,
		"annotations": len(s.Annotations),
		"conditions":  daemonSetConditions(s.Status.Conditions),
		"abnormal":    workloadAbnormal("DaemonSet", s.Status.NumberReady, s.Status.DesiredNumberScheduled),
		"schedule":    "", "suspend": false, "lastSchedule": "", "concurrency": "",
		"failed": int32(0), "succeeded": int32(0),
		"revision": "", "paused": false,
		"selector":       safeLabelPairs(s.Spec.Selector),
		"containerCount": len(s.Spec.Template.Spec.Containers),
	}
	delete(row, "completions")
	delete(row, "parallelism")
	return row
}

// jobRow 输出 Job 行。
func jobRow(j batchv1.Job) map[string]any {
	images := []string{}
	for _, c := range j.Spec.Template.Spec.Containers {
		images = append(images, c.Image)
	}
	suspend := false
	if j.Spec.Suspend != nil {
		suspend = *j.Spec.Suspend
	}
	row := map[string]any{
		"name": j.Name, "namespace": j.Namespace,
		"kind": "Job", "uid": string(j.UID),
		"ready":    jobReady(j),
		"images":   images,
		"strategy": "", "restart": j.Spec.Template.Spec.RestartPolicy,
		"createdAt":   j.CreationTimestamp.Time.Format(time.RFC3339),
		"age":         ageSeconds(j.CreationTimestamp.Time),
		"labels":      j.Labels,
		"annotations": len(j.Annotations),
		"conditions":  jobConditions(j.Status.Conditions),
		"abnormal":    jobAbnormal(j),
		"schedule":    "", "suspend": suspend,
		"lastSchedule": "", "concurrency": "",
		"failed": j.Status.Failed, "succeeded": j.Status.Succeeded,
		"revision": "", "paused": false,
		"selector":       safeLabelPairs(j.Spec.Selector),
		"containerCount": len(j.Spec.Template.Spec.Containers),
	}
	// Job 的 completions/parallelism 是可选字段，为 nil 时省略
	if j.Spec.Completions != nil {
		row["completions"] = *j.Spec.Completions
	}
	if j.Spec.Parallelism != nil {
		row["parallelism"] = *j.Spec.Parallelism
	}
	delete(row, "replicas")
	return row
}

// cronJobRow 输出 CronJob 行。
func cronJobRow(j batchv1.CronJob) map[string]any {
	images := []string{}
	for _, c := range j.Spec.JobTemplate.Spec.Template.Spec.Containers {
		images = append(images, c.Image)
	}
	suspend := false
	if j.Spec.Suspend != nil {
		suspend = *j.Spec.Suspend
	}
	lastSchedule := ""
	if j.Status.LastScheduleTime != nil {
		lastSchedule = j.Status.LastScheduleTime.Time.Format(time.RFC3339)
	}
	row := map[string]any{
		"name": j.Name, "namespace": j.Namespace,
		"kind": "CronJob", "uid": string(j.UID),
		"ready":    "—",
		"images":   images,
		"strategy": "", "restart": j.Spec.JobTemplate.Spec.Template.Spec.RestartPolicy,
		"createdAt":    j.CreationTimestamp.Time.Format(time.RFC3339),
		"age":          ageSeconds(j.CreationTimestamp.Time),
		"labels":       j.Labels,
		"annotations":  len(j.Annotations),
		"conditions":   []map[string]any{},
		"abnormal":     cronJobAbnormal(j),
		"schedule":     j.Spec.Schedule,
		"suspend":      suspend,
		"lastSchedule": lastSchedule,
		"concurrency":  j.Spec.ConcurrencyPolicy,
		"failed":       int32(0), "succeeded": int32(0),
		"revision": "", "paused": false,
		"selector":       "",
		"containerCount": len(j.Spec.JobTemplate.Spec.Template.Spec.Containers),
	}
	delete(row, "completions")
	delete(row, "parallelism")
	delete(row, "replicas")
	return row
}

// workloadReady 返回 "ready/desired" 字符串。
func workloadReady(kind string, ready, desired int32) string {
	if desired <= 0 {
		return "0/0"
	}
	return fmt.Sprintf("%d/%d", ready, desired)
}

// workloadAbnormal 判断工作负载是否异常，异常返回 "namespace/name" 否则空串。
func workloadAbnormal(kind string, ready, desired int32) string {
	if desired <= 0 {
		return ""
	}
	if ready < desired {
		return "abnormal"
	}
	return ""
}

// jobReady Job 的就绪展示。
func jobReady(j batchv1.Job) string {
	desired := int32(len(j.Spec.Template.Spec.Containers))
	if j.Status.Succeeded >= desired {
		return fmt.Sprintf("%d/%d", j.Status.Succeeded, desired)
	}
	return fmt.Sprintf("%d/%d", j.Status.Succeeded, desired)
}

// jobAbnormal Job 异常判断。
func jobAbnormal(j batchv1.Job) string {
	if j.Status.Failed > 0 {
		return "abnormal"
	}
	return ""
}

// cronJobAbnormal CronJob 异常判断。
func cronJobAbnormal(j batchv1.CronJob) string {
	if j.Spec.Suspend != nil && *j.Spec.Suspend {
		return ""
	}
	if j.Status.LastScheduleTime == nil {
		return "abnormal"
	}
	return ""
}

// workloadConditions 转换条件数组（通用：type/status/reason/message/lastTime）。
func workloadConditions(conds []map[string]any) []map[string]any {
	if conds == nil {
		return []map[string]any{}
	}
	return conds
}

// deploymentConditions 转换 Deployment 条件。
func deploymentConditions(conds []appsv1.DeploymentCondition) []map[string]any {
	out := []map[string]any{}
	for _, c := range conds {
		out = append(out, map[string]any{
			"type": string(c.Type), "status": string(c.Status), "reason": c.Reason,
			"message": trimStr(c.Message, 240), "lastTime": c.LastTransitionTime.Time.Format(time.RFC3339),
		})
	}
	return out
}

// statefulSetConditions 转换 StatefulSet 条件。
func statefulSetConditions(conds []appsv1.StatefulSetCondition) []map[string]any {
	out := []map[string]any{}
	for _, c := range conds {
		out = append(out, map[string]any{
			"type": string(c.Type), "status": string(c.Status), "reason": c.Reason,
			"message": trimStr(c.Message, 240), "lastTime": c.LastTransitionTime.Time.Format(time.RFC3339),
		})
	}
	return out
}

// daemonSetConditions 转换 DaemonSet 条件。
func daemonSetConditions(conds []appsv1.DaemonSetCondition) []map[string]any {
	out := []map[string]any{}
	for _, c := range conds {
		out = append(out, map[string]any{
			"type": string(c.Type), "status": string(c.Status), "reason": c.Reason,
			"message": trimStr(c.Message, 240), "lastTime": c.LastTransitionTime.Time.Format(time.RFC3339),
		})
	}
	return out
}

// jobConditions 转换 Job 条件。
func jobConditions(conds []batchv1.JobCondition) []map[string]any {
	out := []map[string]any{}
	for _, c := range conds {
		out = append(out, map[string]any{
			"type": string(c.Type), "status": string(c.Status), "reason": c.Reason,
			"message": trimStr(c.Message, 240), "lastTime": c.LastTransitionTime.Time.Format(time.RFC3339),
		})
	}
	return out
}

// safeLabelPairs 安全读取 LabelSelector 的 matchLabels（Selector 可能为 nil）。
func safeLabelPairs(sel *metav1.LabelSelector) string {
	if sel == nil {
		return ""
	}
	return labelPairs(sel.MatchLabels)
}

// labelPairs 把标签 Map 转成 "k=v,k=v" 逗号连接的字符串（与 Node 版 labelPairs 一致）。
func labelPairs(labels map[string]string) string {
	if len(labels) == 0 {
		return ""
	}
	keys := make([]string, 0, len(labels))
	for k := range labels {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, k+"="+labels[k])
	}
	return strings.Join(parts, ",")
}

// nodeRow 输出与 Node 版 k8s-api.js resources 路由的 nodes 行一致的结构。
func nodeRow(n corev1.Node) map[string]any {
	addrs := []string{}
	for _, a := range n.Status.Addresses {
		addrs = append(addrs, string(a.Type)+" "+a.Address)
	}
	roles := []string{}
	for k := range n.Labels {
		if strings.HasPrefix(k, "node-role.kubernetes.io/") {
			roles = append(roles, strings.TrimPrefix(k, "node-role.kubernetes.io/"))
		}
	}
	sort.Strings(roles)
	conds := []map[string]any{}
	for _, c := range n.Status.Conditions {
		// 与 Node 版一致：只保留非 False 且非 Ready 的条件
		if c.Status == corev1.ConditionFalse || c.Type == corev1.NodeReady {
			continue
		}
		conds = append(conds, map[string]any{
			"type": string(c.Type), "status": string(c.Status), "reason": c.Reason,
		})
	}
	allocCPU := cpuMillis(n.Status.Allocatable.Cpu().String())
	allocMem := memBytes(n.Status.Allocatable.Memory().String())
	return map[string]any{
		"name": n.Name, "status": nodeStatus(n), "roles": roles,
		"unschedulable": n.Spec.Unschedulable,
		"version":       n.Status.NodeInfo.KubeletVersion,
		"os":            n.Status.NodeInfo.OSImage,
		"runtime":       n.Status.NodeInfo.ContainerRuntimeVersion,
		"addresses":     strings.Join(addrs, " · "),
		"capacity":      quantityMap(n.Status.Capacity),
		"allocatable":   quantityMap(n.Status.Allocatable),
		"alloc":         map[string]any{"cpuM": allocCPU, "mem": allocMem},
		"usage":         map[string]any{"cpuM": 0, "mem": 0},
		"age":           ageSeconds(n.CreationTimestamp.Time),
		"labels":        n.Labels,
		"conditions":    conds,
	}
}

func nodeReady(n corev1.Node) string {
	ready := 0
	total := 0
	for _, c := range n.Status.Conditions {
		if c.Type == corev1.NodeReady {
			total = 1
			if c.Status == corev1.ConditionTrue {
				ready = 1
			}
		}
	}
	return fmt.Sprintf("%d/%d", ready, total)
}

// Events 读取集群事件。
func (m *Client) Events(cluster Cluster, namespace, involvedName string, limit int) ([]map[string]any, error) {
	cs, err := m.ClientSet(cluster, cluster.Context)
	if err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = 300
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	opts := metav1.ListOptions{Limit: int64(limit)}
	if involvedName != "" {
		opts.FieldSelector = "involvedObject.name=" + involvedName
	}
	list, err := cs.CoreV1().Events("").List(ctx, opts)
	if err != nil {
		return nil, err
	}
	out := []map[string]any{}
	warnings := 0
	for _, e := range list.Items {
		if e.Type == "Warning" {
			warnings++
		}
		out = append(out, map[string]any{
			"type": e.Type, "reason": e.Reason, "message": e.Message,
			"namespace": e.Namespace, "involvedName": e.InvolvedObject.Name,
			"time":  e.LastTimestamp.Time.Format(time.RFC3339),
			"count": e.Count,
		})
	}
	_ = warnings
	return out, nil
}

// CRDs 列出自定义资源定义（与 Node 版 /crds 结构一致）。
func (m *Client) CRDs(cluster Cluster) ([]map[string]any, error) {
	restCfg, err := m.restConfigFor(cluster, cluster.Context)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	extClient, err := apiextensionsclient.NewForConfig(restCfg)
	if err != nil {
		return []map[string]any{}, nil
	}
	list, err := extClient.ApiextensionsV1().CustomResourceDefinitions().List(ctx, metav1.ListOptions{Limit: 600})
	if err != nil {
		// 集群可能未开启 apiextensions，返回空列表而非报错
		return []map[string]any{}, nil
	}
	out := []map[string]any{}
	for _, c := range list.Items {
		shortNames := []string{}
		if c.Spec.Names.ShortNames != nil {
			shortNames = c.Spec.Names.ShortNames
		}
		versions := []string{}
		stored := ""
		for _, v := range c.Spec.Versions {
			if v.Served {
				versions = append(versions, v.Name)
			}
			if v.Storage {
				stored = v.Name
			}
		}
		conds := []string{}
		for _, x := range c.Status.Conditions {
			conds = append(conds, string(x.Type)+"="+string(x.Status))
		}
		scope := string(c.Spec.Scope)
		if scope == "" {
			scope = "Namespaced"
		}
		out = append(out, map[string]any{
			"name": c.Name, "group": c.Spec.Group,
			"kind": c.Spec.Names.Kind, "plural": c.Spec.Names.Plural,
			"singular":      c.Spec.Names.Singular,
			"shortNames":    strings.Join(shortNames, ","),
			"scope":         scope,
			"version":       strings.Join(versions, ","),
			"storedVersion": stored,
			"conditions":    conds,
			"createdAt":     c.CreationTimestamp.Time.Format(time.RFC3339),
			"age":           ageSeconds(c.CreationTimestamp.Time),
		})
	}
	sort.SliceStable(out, func(i, j int) bool {
		return fmt.Sprint(out[i]["group"])+fmt.Sprint(out[i]["kind"]) <
			fmt.Sprint(out[j]["group"])+fmt.Sprint(out[j]["kind"])
	})
	return out, nil
}
