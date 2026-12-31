package k8s

// project.go — 项目（命名空间）视图与资源拓扑。
//
// KubeSphere 以「项目（Project）」为核心组织资源：一个项目即一个命名空间，
// 项目下聚合工作负载、服务、配置、存储、配额与成员。
// 本文件提供按命名空间聚合的概览数据，以及资源之间的拓扑关系。

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// ProjectSummary 返回一个命名空间（项目）的聚合概览。
func (m *Client) ProjectSummary(cluster Cluster, namespace string) (map[string]any, error) {
	if namespace == "" {
		return nil, fmt.Errorf("缺少命名空间")
	}
	cs, err := m.ClientSet(cluster, cluster.Context)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	ns, err := cs.CoreV1().Namespaces().Get(ctx, namespace, metav1.GetOptions{})
	if err != nil {
		return nil, err
	}
	pods, _ := cs.CoreV1().Pods(namespace).List(ctx, metav1.ListOptions{Limit: 2000})
	deps, _ := cs.AppsV1().Deployments(namespace).List(ctx, metav1.ListOptions{Limit: 500})
	sts, _ := cs.AppsV1().StatefulSets(namespace).List(ctx, metav1.ListOptions{Limit: 500})
	dss, _ := cs.AppsV1().DaemonSets(namespace).List(ctx, metav1.ListOptions{Limit: 500})
	jobs, _ := cs.BatchV1().Jobs(namespace).List(ctx, metav1.ListOptions{Limit: 500})
	cron, _ := cs.BatchV1().CronJobs(namespace).List(ctx, metav1.ListOptions{Limit: 500})
	svcs, _ := cs.CoreV1().Services(namespace).List(ctx, metav1.ListOptions{Limit: 500})
	ings, _ := cs.NetworkingV1().Ingresses(namespace).List(ctx, metav1.ListOptions{Limit: 500})
	pvcs, _ := cs.CoreV1().PersistentVolumeClaims(namespace).List(ctx, metav1.ListOptions{Limit: 500})
	cms, _ := cs.CoreV1().ConfigMaps(namespace).List(ctx, metav1.ListOptions{Limit: 1000})
	secs, _ := cs.CoreV1().Secrets(namespace).List(ctx, metav1.ListOptions{Limit: 1000})
	quotas, _ := cs.CoreV1().ResourceQuotas(namespace).List(ctx, metav1.ListOptions{Limit: 100})
	limits, _ := cs.CoreV1().LimitRanges(namespace).List(ctx, metav1.ListOptions{Limit: 100})

	// ---- Pod 统计 ----
	phaseCount := map[string]int{}
	running, abnormal := 0, 0
	var restarts int32
	for _, p := range pods.Items {
		ph := podPhase(p)
		phaseCount[ph]++
		if ph == "Running" {
			running++
		}
		if ph != "Running" && ph != "Succeeded" && ph != "Completed" {
			abnormal++
		}
		restarts += totalRestarts(p)
	}

	// ---- 资源请求 / 限制 ----
	req := map[string]any{"cpuM": int64(0), "mem": int64(0), "cpuLimitM": int64(0), "memLimit": int64(0)}
	for _, p := range pods.Items {
		r := podRequests(p)
		req["cpuM"] = req["cpuM"].(int64) + r["cpuM"].(int64)
		req["mem"] = req["mem"].(int64) + r["mem"].(int64)
		req["cpuLimitM"] = req["cpuLimitM"].(int64) + r["cpuLimitM"].(int64)
		req["memLimit"] = req["memLimit"].(int64) + r["memLimit"].(int64)
	}

	// ---- 工作负载异常 ----
	abnormalDeps := abnormalDeployments(deps.Items)
	abnormalSts := abnormalStatefulSets(sts.Items)
	abnormalDss := abnormalDaemonSets(dss.Items)
	abnormalJobs := abnormalJobs(jobsOf(jobs.Items))
	abnormalCron := abnormalCronJobs(cronsOf(cron.Items))

	// ---- PVC 使用 ----
	pvcBound, pvcPending := 0, 0
	for _, p := range pvcs.Items {
		if p.Status.Phase == corev1.ClaimBound {
			pvcBound++
		} else {
			pvcPending++
		}
	}

	// ---- 配额 ----
	quotaRows := []map[string]any{}
	for _, q := range quotas.Items {
		hard, used := map[string]string{}, map[string]string{}
		for k, v := range q.Status.Hard {
			hard[string(k)] = v.String()
		}
		for k, v := range q.Status.Used {
			used[string(k)] = v.String()
		}
		quotaRows = append(quotaRows, map[string]any{
			"name": q.Name, "hard": hard, "used": used,
			"scopes": q.Spec.Scopes, "createdAt": q.CreationTimestamp.Time.Format(time.RFC3339),
		})
	}
	limitRows := []map[string]any{}
	for _, l := range limits.Items {
		limitRows = append(limitRows, map[string]any{
			"name": l.Name, "limits": l.Spec.Limits,
		})
	}

	// ---- 事件（本命名空间）----
	events, _ := cs.CoreV1().Events(namespace).List(ctx, metav1.ListOptions{Limit: 100})
	warnings := 0
	evRows := []map[string]any{}
	for _, e := range events.Items {
		if e.Type == "Warning" {
			warnings++
		}
		if len(evRows) < 20 {
			evRows = append(evRows, map[string]any{
				"type": e.Type, "reason": e.Reason, "message": trimStr(e.Message, 200),
				"object": e.InvolvedObject.Name, "kind": e.InvolvedObject.Kind,
				"time": e.LastTimestamp.Time.Format(time.RFC3339), "count": e.Count,
			})
		}
	}
	sort.SliceStable(evRows, func(i, j int) bool {
		return fmt.Sprint(evRows[i]["time"]) > fmt.Sprint(evRows[j]["time"])
	})

	workloads := []map[string]any{
		workloadStat("Deployment", len(deps.Items), abnormalDeps),
		workloadStat("StatefulSet", len(sts.Items), abnormalSts),
		workloadStat("DaemonSet", len(dss.Items), abnormalDss),
		workloadStat("Job", len(jobs.Items), abnormalJobs),
		workloadStat("CronJob", len(cron.Items), abnormalCron),
	}

	return map[string]any{
		"namespace": map[string]any{
			"name": ns.Name, "status": string(ns.Status.Phase),
			"labels": ns.Labels, "annotations": ns.Annotations,
			"createdAt": ns.CreationTimestamp.Time.Format(time.RFC3339),
			"age":       ageSeconds(ns.CreationTimestamp.Time),
		},
		"health": map[string]any{
			"pods": len(pods.Items), "podsRunning": running, "podsAbnormal": abnormal,
			"restarts": restarts, "warnings": warnings,
			"workloads":         len(deps.Items) + len(sts.Items) + len(dss.Items) + len(jobs.Items) + len(cron.Items),
			"workloadsAbnormal": len(abnormalDeps) + len(abnormalSts) + len(abnormalDss) + len(abnormalJobs) + len(abnormalCron),
			"services":          len(svcs.Items), "ingresses": len(ings.Items),
			"pvcs": len(pvcs.Items), "pvcBound": pvcBound, "pvcPending": pvcPending,
			"configMaps": len(cms.Items), "secrets": len(secs.Items),
		},
		"requests":    req,
		"workloads":   workloads,
		"phaseCount":  phaseCount,
		"quotas":      quotaRows,
		"limits":      limitRows,
		"events":      evRows,
		"pods":        projectPodRows(pods.Items),
		"collectedAt": time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
	}, nil
}

// projectPodRows 把 Pod 列表转为概览用的精简行。
func projectPodRows(list []corev1.Pod) []map[string]any {
	out := make([]map[string]any, 0, len(list))
	for _, p := range list {
		out = append(out, map[string]any{
			"name": p.Name, "namespace": p.Namespace,
			"phase": podPhase(p), "ready": podReady(p),
			"restarts": totalRestarts(p), "node": p.Spec.NodeName,
			"podIP": p.Status.PodIP, "age": ageSeconds(p.CreationTimestamp.Time),
		})
	}
	sort.SliceStable(out, func(i, j int) bool {
		return fmt.Sprint(out[i]["name"]) < fmt.Sprint(out[j]["name"])
	})
	return out
}

// Topology 返回资源拓扑数据。
//
// 节点（Node）→ Pod → Service → Ingress，以及 工作负载 → Pod 的归属关系。
// 用于 Kuboard 风格的「资源拓扑图」：一眼看清流量从 Ingress 经 Service
// 落到哪些 Pod、Pod 跑在哪个节点上。
func (m *Client) Topology(cluster Cluster, namespace string) (map[string]any, error) {
	cs, err := m.ClientSet(cluster, cluster.Context)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	pods, _ := cs.CoreV1().Pods(namespace).List(ctx, metav1.ListOptions{Limit: 3000})
	svcs, _ := cs.CoreV1().Services(namespace).List(ctx, metav1.ListOptions{Limit: 1000})
	ings, _ := cs.NetworkingV1().Ingresses(namespace).List(ctx, metav1.ListOptions{Limit: 500})
	deps, _ := cs.AppsV1().Deployments(namespace).List(ctx, metav1.ListOptions{Limit: 500})
	sts, _ := cs.AppsV1().StatefulSets(namespace).List(ctx, metav1.ListOptions{Limit: 500})
	dss, _ := cs.AppsV1().DaemonSets(namespace).List(ctx, metav1.ListOptions{Limit: 500})
	nodes, _ := cs.CoreV1().Nodes().List(ctx, metav1.ListOptions{Limit: 500})

	nodesOut := []map[string]any{}
	for _, n := range nodes.Items {
		nodesOut = append(nodesOut, map[string]any{
			"id": "node:" + n.Name, "kind": "Node", "name": n.Name,
			"status": nodeStatus(n), "roles": nodeRoles(n),
			"cpuM": cpuMillis(n.Status.Allocatable.Cpu().String()),
			"mem":  memBytes(n.Status.Allocatable.Memory().String()),
		})
	}

	workloadsOut := []map[string]any{}
	workloadOf := map[string]string{} // pod key -> workload id
	addWorkload := func(kind, name string, replicas, ready int32) {
		id := "workload:" + kind + ":" + name
		workloadsOut = append(workloadsOut, map[string]any{
			"id": id, "kind": kind, "name": name,
			"replicas": replicas, "ready": ready,
		})
	}
	for _, d := range deps.Items {
		replicas := int32(0)
		if d.Spec.Replicas != nil {
			replicas = *d.Spec.Replicas
		}
		addWorkload("Deployment", d.Name, replicas, d.Status.ReadyReplicas)
		for _, p := range pods.Items {
			if strings.HasPrefix(p.Name, d.Name+"-") {
				workloadOf[p.Namespace+"/"+p.Name] = "workload:Deployment:" + d.Name
			}
		}
	}
	for _, s := range sts.Items {
		replicas := int32(0)
		if s.Spec.Replicas != nil {
			replicas = *s.Spec.Replicas
		}
		addWorkload("StatefulSet", s.Name, replicas, s.Status.ReadyReplicas)
		for _, p := range pods.Items {
			if strings.HasPrefix(p.Name, s.Name+"-") {
				workloadOf[p.Namespace+"/"+p.Name] = "workload:StatefulSet:" + s.Name
			}
		}
	}
	for _, d := range dss.Items {
		addWorkload("DaemonSet", d.Name, d.Status.DesiredNumberScheduled, d.Status.NumberReady)
		for _, p := range pods.Items {
			if strings.HasPrefix(p.Name, d.Name+"-") {
				workloadOf[p.Namespace+"/"+p.Name] = "workload:DaemonSet:" + d.Name
			}
		}
	}

	podsOut := []map[string]any{}
	edges := []map[string]any{}
	podByIP := map[string]string{}
	for _, p := range pods.Items {
		id := "pod:" + p.Namespace + "/" + p.Name
		podsOut = append(podsOut, map[string]any{
			"id": id, "kind": "Pod", "name": p.Name, "namespace": p.Namespace,
			"phase": podPhase(p), "node": p.Spec.NodeName,
			"podIP": p.Status.PodIP, "restarts": totalRestarts(p),
		})
		if p.Status.PodIP != "" {
			podByIP[p.Status.PodIP] = id
		}
		if wl := workloadOf[p.Namespace+"/"+p.Name]; wl != "" {
			edges = append(edges, map[string]any{"from": wl, "to": id, "type": "owns"})
		}
		if p.Spec.NodeName != "" {
			edges = append(edges, map[string]any{"from": id, "to": "node:" + p.Spec.NodeName, "type": "runsOn"})
		}
	}

	svcsOut := []map[string]any{}
	for _, s := range svcs.Items {
		id := "service:" + s.Namespace + "/" + s.Name
		svcsOut = append(svcsOut, map[string]any{
			"id": id, "kind": "Service", "name": s.Name, "namespace": s.Namespace,
			"type": string(s.Spec.Type), "clusterIP": s.Spec.ClusterIP,
			"ports": serviceEndpoints(s),
		})
		// Service 通过 selector 选中 Pod
		sel := map[string]string{}
		for k, v := range s.Spec.Selector {
			sel[k] = v
		}
		if len(sel) > 0 {
			for _, p := range pods.Items {
				if p.Namespace != s.Namespace {
					continue
				}
				match := true
				for k, v := range sel {
					if p.Labels[k] != v {
						match = false
						break
					}
				}
				if match {
					edges = append(edges, map[string]any{"from": id, "to": "pod:" + p.Namespace + "/" + p.Name, "type": "selects"})
				}
			}
		}
	}

	ingsOut := []map[string]any{}
	for _, ing := range ings.Items {
		id := "ingress:" + ing.Namespace + "/" + ing.Name
		hosts := []string{}
		for _, r := range ing.Spec.Rules {
			if r.Host != "" {
				hosts = append(hosts, r.Host)
			}
		}
		svcNames := []string{}
		for _, r := range ing.Spec.Rules {
			if r.HTTP == nil {
				continue
			}
			for _, p := range r.HTTP.Paths {
				if p.Backend.Service != nil && p.Backend.Service.Name != "" {
					svcNames = append(svcNames, p.Backend.Service.Name)
					edges = append(edges, map[string]any{
						"from": id, "to": "service:" + ing.Namespace + "/" + p.Backend.Service.Name, "type": "routes",
					})
				}
			}
		}
		ingsOut = append(ingsOut, map[string]any{
			"id": id, "kind": "Ingress", "name": ing.Name, "namespace": ing.Namespace,
			"hosts": hosts, "services": svcNames,
		})
	}

	return map[string]any{
		"nodes": nodesOut, "workloads": workloadsOut, "pods": podsOut,
		"services": svcsOut, "ingresses": ingsOut, "edges": edges,
		"namespace":   namespace,
		"collectedAt": time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
	}, nil
}

// nodeRoles 返回节点角色（从 node-role.kubernetes.io/ 标签推导）。
func nodeRoles(n corev1.Node) []string {
	roles := []string{}
	for k := range n.Labels {
		if strings.HasPrefix(k, "node-role.kubernetes.io/") {
			roles = append(roles, strings.TrimPrefix(k, "node-role.kubernetes.io/"))
		}
	}
	sort.Strings(roles)
	return roles
}
