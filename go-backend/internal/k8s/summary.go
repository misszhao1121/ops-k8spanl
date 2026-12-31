package k8s

import (
	"context"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
)

// 类型别名
type batchJobList = []batchv1.Job
type batchCronList = []batchv1.CronJob

// 便于调用：把切���转成别名类型
func jobsOf(l []batchv1.Job) batchJobList       { return batchJobList(l) }
func cronsOf(l []batchv1.CronJob) batchCronList { return batchCronList(l) }

// strconvParseInt 解析整数
func strconvParseInt(s string) (int64, error) {
	return strconv.ParseInt(strings.TrimSpace(s), 10, 64)
}

// Summary 输出与 Node 版 k8s-api.js /summary 完全一致的结构。
func (m *Client) Summary(cluster Cluster) (map[string]any, error) {
	cs, err := m.ClientSet(cluster, cluster.Context)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	nodes, _ := cs.CoreV1().Nodes().List(ctx, metav1.ListOptions{Limit: 500})
	nsDoc, _ := cs.CoreV1().Namespaces().List(ctx, metav1.ListOptions{Limit: 500})
	pods, _ := cs.CoreV1().Pods("").List(ctx, metav1.ListOptions{Limit: 3000})
	deps, _ := cs.AppsV1().Deployments("").List(ctx, metav1.ListOptions{Limit: 500})
	sts, _ := cs.AppsV1().StatefulSets("").List(ctx, metav1.ListOptions{Limit: 500})
	dss, _ := cs.AppsV1().DaemonSets("").List(ctx, metav1.ListOptions{Limit: 500})
	repsets, _ := cs.AppsV1().ReplicaSets("").List(ctx, metav1.ListOptions{Limit: 1000})
	jobs, _ := cs.BatchV1().Jobs("").List(ctx, metav1.ListOptions{Limit: 300})
	cron, _ := cs.BatchV1().CronJobs("").List(ctx, metav1.ListOptions{Limit: 300})
	svcs, _ := cs.CoreV1().Services("").List(ctx, metav1.ListOptions{Limit: 2000})
	ings, _ := cs.NetworkingV1().Ingresses("").List(ctx, metav1.ListOptions{Limit: 2000})
	pvcs, _ := cs.CoreV1().PersistentVolumeClaims("").List(ctx, metav1.ListOptions{Limit: 2000})
	scs, _ := cs.StorageV1().StorageClasses().List(ctx, metav1.ListOptions{Limit: 100})
	events, _ := cs.CoreV1().Events("").List(ctx, metav1.ListOptions{Limit: 2000})

	// ---- 节点列表 ----
	cap := map[string]any{"cpuM": int64(0), "mem": int64(0), "allocCpuM": int64(0), "allocMem": int64(0)}
	nodeList := []map[string]any{}
	for _, n := range nodes.Items {
		allocCPU := cpuMillis(n.Status.Allocatable.Cpu().String())
		allocMem := memBytes(n.Status.Allocatable.Memory().String())
		cap["cpuM"] = cap["cpuM"].(int64) + cpuMillis(n.Status.Capacity.Cpu().String())
		cap["mem"] = cap["mem"].(int64) + memBytes(n.Status.Capacity.Memory().String())
		cap["allocCpuM"] = cap["allocCpuM"].(int64) + int64(allocCPU)
		cap["allocMem"] = cap["allocMem"].(int64) + int64(allocMem)

		requested := requestsOfPods(pods.Items, n.Name)
		podCount := 0
		for _, p := range pods.Items {
			if p.Spec.NodeName == n.Name {
				podCount++
			}
		}
		conds := []map[string]any{}
		for _, c := range n.Status.Conditions {
			conds = append(conds, map[string]any{
				"type": string(c.Type), "status": string(c.Status),
				"reason": c.Reason, "message": trimStr(c.Message, 160),
			})
		}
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
		nodeList = append(nodeList, map[string]any{
			"name": n.Name, "status": nodeStatus(n), "roles": roles,
			"unschedulable": n.Spec.Unschedulable,
			"conditions":    conds,
			"addresses":     strings.Join(addrs, " · "),
			"version":       n.Status.NodeInfo.KubeletVersion,
			"os":            n.Status.NodeInfo.OSImage,
			"runtime":       n.Status.NodeInfo.ContainerRuntimeVersion,
			"arch":          n.Status.NodeInfo.Architecture,
			"kernel":        n.Status.NodeInfo.KernelVersion,
			"bootTime":      "",
			"createdAt":     n.CreationTimestamp.Time.Format(time.RFC3339),
			"age":           ageSeconds(n.CreationTimestamp.Time),
			"capacity":      quantityMap(n.Status.Capacity),
			"allocatable":   quantityMap(n.Status.Allocatable),
			"alloc":         map[string]any{"cpuM": allocCPU, "mem": allocMem},
			"usage":         map[string]any{"cpuM": 0, "mem": 0, "cpuPct": 0, "memPct": 0},
			"requested":     map[string]any{"cpuM": requested["cpuM"], "mem": requested["mem"], "cpuPct": 0, "memPct": 0},
			"podCount":      podCount,
			"labels":        n.Labels,
		})
	}

	// ---- Pod 与 phaseCount ----
	phaseCount := map[string]int{}
	nsPods := map[string]int{}
	podRows := []map[string]any{}
	for _, p := range pods.Items {
		phase := string(p.Status.Phase)
		phaseCount[phase]++
		nsPods[p.Namespace]++
		podRows = append(podRows, map[string]any{
			"name": p.Name, "namespace": p.Namespace, "phase": phase,
			"node": p.Spec.NodeName, "ready": podReady(p), "restarts": totalRestarts(p),
			"cpuM": 0, "mem": 0,
		})
	}

	// ---- 请求汇总 ----
	requests := map[string]any{"cpuM": int64(0), "mem": int64(0), "cpuLimitM": int64(0), "memLimit": int64(0)}
	for _, p := range pods.Items {
		r := podRequests(p)
		requests["cpuM"] = requests["cpuM"].(int64) + r["cpuM"].(int64)
		requests["mem"] = requests["mem"].(int64) + r["mem"].(int64)
		requests["cpuLimitM"] = requests["cpuLimitM"].(int64) + r["cpuLimitM"].(int64)
		requests["memLimit"] = requests["memLimit"].(int64) + r["memLimit"].(int64)
	}

	// ---- 命名空间 ----
	nsRows := []map[string]any{}
	for _, n := range nsDoc.Items {
		nsRows = append(nsRows, map[string]any{
			"name": n.Name, "status": string(n.Status.Phase),
			"createdAt": n.CreationTimestamp.Time.Format(time.RFC3339),
			"age":       ageSeconds(n.CreationTimestamp.Time),
			"pods":      nsPods[n.Name],
			"labels":    n.Labels,
		})
	}
	sort.SliceStable(nsRows, func(i, j int) bool {
		return nsRows[i]["pods"].(int) > nsRows[j]["pods"].(int)
	})

	// ---- 工作负载统计 ----
	workloads := []map[string]any{}
	workloads = append(workloads, workloadStat("Deployment", len(deps.Items), abnormalDeployments(deps.Items)))
	workloads = append(workloads, workloadStat("StatefulSet", len(sts.Items), abnormalStatefulSets(sts.Items)))
	workloads = append(workloads, workloadStat("DaemonSet", len(dss.Items), abnormalDaemonSets(dss.Items)))
	workloads = append(workloads, workloadStat("Job", len(jobs.Items), abnormalJobs(jobs.Items)))
	workloads = append(workloads, workloadStat("CronJob", len(cron.Items), abnormalCronJobs(cron.Items)))

	// ---- 事件 ----
	evRows := []map[string]any{}
	warnings := 0
	for _, e := range events.Items {
		if e.Type == "Warning" {
			warnings++
		}
		evRows = append(evRows, map[string]any{
			"type": e.Type, "reason": e.Reason, "message": e.Message,
			"namespace": e.Namespace, "involvedName": e.InvolvedObject.Name,
			"time": e.LastTimestamp.Time.Format(time.RFC3339), "count": e.Count,
		})
	}
	if len(evRows) > 30 {
		evRows = evRows[:30]
	}

	// ---- hotPods（按重启次数排序）----
	hotPods := append([]map[string]any{}, podRows...)
	sort.SliceStable(hotPods, func(i, j int) bool {
		return hotPods[i]["restarts"].(int32) > hotPods[j]["restarts"].(int32)
	})
	if len(hotPods) > 12 {
		hotPods = hotPods[:12]
	}

	podsRunning := 0
	for _, p := range pods.Items {
		if p.Status.Phase == corev1.PodRunning {
			podsRunning++
		}
	}
	podsAbnormal := 0
	for k, v := range phaseCount {
		if k != "Running" && k != "Succeeded" {
			podsAbnormal += v
		}
	}
	nodesReady := 0
	schedDisabled := 0
	for _, n := range nodeList {
		if n["status"] == "Ready" {
			nodesReady++
		}
		if n["unschedulable"] == true {
			schedDisabled++
		}
	}
	pvcsPending := 0
	for _, p := range pvcs.Items {
		if p.Status.Phase != corev1.ClaimBound {
			pvcsPending++
		}
	}

	version := map[string]any{}
	if sv, err := cs.Discovery().ServerVersion(); err == nil {
		version = map[string]any{
			"major": sv.Major, "minor": sv.Minor, "gitVersion": sv.GitVersion,
			"buildDate": sv.BuildDate, "platform": sv.Platform, "goVersion": sv.GoVersion,
		}
	}

	// ---- 命名空间资源分布（KubeSphere 概览的「项目分布」） ----
	nsDist := map[string]map[string]int{}
	for _, p := range pods.Items {
		d := nsDist[p.Namespace]
		if d == nil {
			d = map[string]int{"pods": 0, "deployments": 0, "services": 0, "ingresses": 0, "pvc": 0}
			nsDist[p.Namespace] = d
		}
		d["pods"]++
	}
	for _, d := range deps.Items {
		if x := nsDist[d.Namespace]; x != nil {
			x["deployments"]++
		}
	}
	for _, s := range svcs.Items {
		if x := nsDist[s.Namespace]; x != nil {
			x["services"]++
		}
	}
	for _, g := range ings.Items {
		if x := nsDist[g.Namespace]; x != nil {
			x["ingresses"]++
		}
	}
	for _, p := range pvcs.Items {
		if x := nsDist[p.Namespace]; x != nil {
			x["pvc"]++
		}
	}
	nsDistRows := []map[string]any{}
	for _, n := range nsRows {
		d := nsDist[n["name"].(string)]
		if d == nil {
			d = map[string]int{"pods": 0, "deployments": 0, "services": 0, "ingresses": 0, "pvc": 0}
		}
		nsDistRows = append(nsDistRows, map[string]any{
			"name": n["name"], "pods": d["pods"], "deployments": d["deployments"],
			"services": d["services"], "ingresses": d["ingresses"], "pvc": d["pvc"],
			"status": n["status"], "age": n["age"],
		})
	}
	sort.SliceStable(nsDistRows, func(i, j int) bool {
		return nsDistRows[i]["pods"].(int) > nsDistRows[j]["pods"].(int)
	})
	if len(nsDistRows) > 12 {
		nsDistRows = nsDistRows[:12]
	}

	// ---- 节点角色分布 ----
	roleDist := map[string]int{}
	for _, n := range nodeList {
		roles, _ := n["roles"].([]string)
		if len(roles) == 0 {
			roleDist["worker"]++
			continue
		}
		for _, r := range roles {
			roleDist[r]++
		}
	}
	roleRows := []map[string]any{}
	for r, c := range roleDist {
		roleRows = append(roleRows, map[string]any{"role": r, "count": c})
	}
	sort.SliceStable(roleRows, func(i, j int) bool {
		return roleRows[i]["count"].(int) > roleRows[j]["count"].(int)
	})

	return map[string]any{
		"cluster": map[string]any{
			"id": cluster.ID, "name": cluster.Name, "server": cluster.Server,
			"context": cluster.Context, "namespace": cluster.Namespace,
		},
		"version": version,
		"health": map[string]any{
			"nodes": len(nodeList), "nodesReady": nodesReady,
			"nodesSchedulingDisabled": schedDisabled,
			"pods":                    len(pods.Items), "podsRunning": podsRunning,
			"podsAbnormal": podsAbnormal,
			"namespaces":   len(nsDoc.Items), "services": len(svcs.Items),
			"ingresses": len(ings.Items), "pvcs": len(pvcs.Items),
			"pvcsPending": pvcsPending, "warnings": warnings,
			"metricsAvailable": metricsAvailable(cs), "storageClasses": len(scs.Items),
			"jobs": len(jobs.Items), "cronJobs": len(cron.Items),
			"statefulSets": len(sts.Items), "daemonSets": len(dss.Items),
			"replicaSets": len(repsets.Items),
		},
		"capacity":       cap,
		"requests":       requests,
		"usage":          map[string]any{"cpuM": 0, "mem": 0},
		"nodes":          nodeList,
		"namespaces":     nsRows,
		"workloads":      workloads,
		"phaseCount":     phaseCount,
		"hotPods":        hotPods,
		"events":         evRows,
		"nsDistribution": nsDistRows,
		"nodeRoles":      roleRows,
		"errors": map[string]any{
			"nodes": "", "pods": "", "deployments": "", "ingresses": "",
		},
		"metricsCollectedAt": nil,
		"collectedAt":        time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
	}, nil
}

func workloadStat(kind string, total int, abnormal []string) map[string]any {
	return map[string]any{"kind": kind, "total": total, "abnormal": abnormal, "error": ""}
}

func abnormalDeployments(list []appsv1.Deployment) []string {
	out := []string{}
	for _, d := range list {
		desired := int32(0)
		if d.Spec.Replicas != nil {
			desired = *d.Spec.Replicas
		}
		if d.Status.ReadyReplicas < desired {
			out = append(out, d.Namespace+"/"+d.Name)
		}
	}
	if len(out) > 15 {
		out = out[:15]
	}
	return out
}

func abnormalStatefulSets(list []appsv1.StatefulSet) []string {
	out := []string{}
	for _, s := range list {
		desired := int32(1)
		if s.Spec.Replicas != nil {
			desired = *s.Spec.Replicas
		}
		if s.Status.ReadyReplicas < desired {
			out = append(out, s.Namespace+"/"+s.Name)
		}
	}
	if len(out) > 15 {
		out = out[:15]
	}
	return out
}

func abnormalDaemonSets(list []appsv1.DaemonSet) []string {
	out := []string{}
	for _, s := range list {
		if s.Status.NumberReady < s.Status.DesiredNumberScheduled {
			out = append(out, s.Namespace+"/"+s.Name)
		}
	}
	if len(out) > 15 {
		out = out[:15]
	}
	return out
}

func abnormalJobs(list batchJobList) []string {
	out := []string{}
	for _, j := range list {
		if j.Status.Failed > 0 {
			out = append(out, j.Namespace+"/"+j.Name)
		}
	}
	if len(out) > 15 {
		out = out[:15]
	}
	return out
}

func abnormalCronJobs(list batchCronList) []string {
	out := []string{}
	for _, j := range list {
		if j.Spec.Suspend != nil && *j.Spec.Suspend {
			continue
		}
		if j.Status.LastScheduleTime == nil {
			out = append(out, j.Namespace+"/"+j.Name)
		}
	}
	if len(out) > 15 {
		out = out[:15]
	}
	return out
}

func quantityMap(res corev1.ResourceList) map[string]any {
	out := map[string]any{}
	for k, v := range res {
		out[string(k)] = v.String()
	}
	return out
}

// requestsOfPods 汇总某节点上 Pod 的资源请求。
func requestsOfPods(pods []corev1.Pod, nodeName string) map[string]any {
	out := map[string]any{"cpuM": int64(0), "mem": int64(0)}
	for _, p := range pods {
		if p.Spec.NodeName != nodeName {
			continue
		}
		r := podRequests(p)
		out["cpuM"] = out["cpuM"].(int64) + r["cpuM"].(int64)
		out["mem"] = out["mem"].(int64) + r["mem"].(int64)
	}
	return out
}

// podRequests 汇总单个 Pod 的资源请求与限制。
func podRequests(p corev1.Pod) map[string]any {
	out := map[string]any{"cpuM": int64(0), "mem": int64(0), "cpuLimitM": int64(0), "memLimit": int64(0)}
	for _, c := range p.Spec.Containers {
		if req, ok := c.Resources.Requests[corev1.ResourceCPU]; ok {
			out["cpuM"] = out["cpuM"].(int64) + int64(cpuMillis(req.String()))
		}
		if req, ok := c.Resources.Requests[corev1.ResourceMemory]; ok {
			out["mem"] = out["mem"].(int64) + int64(memBytes(req.String()))
		}
		if lim, ok := c.Resources.Limits[corev1.ResourceCPU]; ok {
			out["cpuLimitM"] = out["cpuLimitM"].(int64) + int64(cpuMillis(lim.String()))
		}
		if lim, ok := c.Resources.Limits[corev1.ResourceMemory]; ok {
			out["memLimit"] = out["memLimit"].(int64) + int64(memBytes(lim.String()))
		}
	}
	return out
}

// cpuMillis 解析 CPU 数量为毫核。
func cpuMillis(q string) int64 {
	q = strings.TrimSpace(q)
	if q == "" {
		return 0
	}
	if v, err := strconvParseInt(q); err == nil {
		return v * 1000
	}
	if i := strings.IndexByte(q, 'm'); i > 0 {
		if v, err := strconvParseInt(q[:i]); err == nil {
			return v
		}
	}
	return 0
}

// memBytes 解析内存数量为字节。
func memBytes(q string) int64 {
	q = strings.TrimSpace(q)
	if q == "" {
		return 0
	}
	mult := int64(1)
	switch {
	case strings.HasSuffix(q, "Ki"):
		mult = 1024
		q = strings.TrimSuffix(q, "Ki")
	case strings.HasSuffix(q, "Mi"):
		mult = 1024 * 1024
		q = strings.TrimSuffix(q, "Mi")
	case strings.HasSuffix(q, "Gi"):
		mult = 1024 * 1024 * 1024
		q = strings.TrimSuffix(q, "Gi")
	case strings.HasSuffix(q, "Ti"):
		mult = 1024 * 1024 * 1024 * 1024
		q = strings.TrimSuffix(q, "Ti")
	case strings.HasSuffix(q, "K"):
		mult = 1000
		q = strings.TrimSuffix(q, "K")
	case strings.HasSuffix(q, "M"):
		mult = 1000 * 1000
		q = strings.TrimSuffix(q, "M")
	case strings.HasSuffix(q, "G"):
		mult = 1000 * 1000 * 1000
		q = strings.TrimSuffix(q, "G")
	}
	if v, err := strconvParseInt(q); err == nil {
		return v * mult
	}
	return 0
}

// ageSeconds 计算对象年龄（秒）。
func ageSeconds(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return int64(time.Since(t).Seconds())
}

func trimStr(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}

var _ = fmt.Sprint
var _ = networkingv1.Ingress{}

// metricsAvailable 检测集群是否提供 metrics API（动态调用，避免额外依赖）。
func metricsAvailable(cs *kubernetes.Clientset) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	res := cs.Discovery().RESTClient().Get().AbsPath("/apis/metrics.k8s.io/v1beta1/nodes").Do(ctx)
	return res.Error() == nil
}
