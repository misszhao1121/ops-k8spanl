package k8s

import (
	"sort"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// podView 输出与 Node 版 k8s-api.js podView() 一致的 Pod 结构。
func podView(p corev1.Pod) map[string]any {
	key := p.Namespace + "/" + p.Name
	_ = key

	readyCount := 0
	for _, cs := range p.Status.ContainerStatuses {
		if cs.Ready {
			readyCount++
		}
	}
	containers := []map[string]any{}
	for _, c := range p.Spec.Containers {
		st := corev1.ContainerStatus{}
		for _, s := range p.Status.ContainerStatuses {
			if s.Name == c.Name {
				st = s
				break
			}
		}
		state := "Unknown"
		stateMessage := ""
		startedAt := ""
		finishedAt := ""
		exitCode := ""
		signal := ""
		if st.State.Running != nil {
			state = "Running"
			startedAt = st.State.Running.StartedAt.Time.Format(time.RFC3339)
		} else if st.State.Waiting != nil {
			state = st.State.Waiting.Reason
			stateMessage = trimStr(st.State.Waiting.Message, 300)
		} else if st.State.Terminated != nil {
			state = st.State.Terminated.Reason
			stateMessage = trimStr(st.State.Terminated.Message, 300)
			finishedAt = st.State.Terminated.FinishedAt.Time.Format(time.RFC3339)
			exitCode = ""
			signal = ""
			if st.State.Terminated.ExitCode != 0 {
				exitCode = itoa(int(st.State.Terminated.ExitCode))
			}
			if st.State.Terminated.Signal != 0 {
				signal = itoa(int(st.State.Terminated.Signal))
			}
		}
		ports := []string{}
		for _, p := range c.Ports {
			proto := string(p.Protocol)
			if proto == "" {
				proto = "TCP"
			}
			ports = append(ports, itoa(int(p.ContainerPort))+"/"+proto)
		}
		mounts := []string{}
		for _, v := range c.VolumeMounts {
			mounts = append(mounts, v.Name+"→"+v.MountPath)
		}
		containers = append(containers, map[string]any{
			"name": c.Name, "image": c.Image, "imageID": st.ImageID,
			"ready": st.Ready, "restarts": st.RestartCount,
			"state": state, "stateMessage": stateMessage,
			"startedAt": startedAt, "finishedAt": finishedAt,
			"exitCode": exitCode, "signal": signal,
			"requests":     quantityMap(c.Resources.Requests),
			"limits":       quantityMap(c.Resources.Limits),
			"usage":        map[string]any{"cpuM": 0, "mem": 0},
			"ports":        strings.Join(ports, "、"),
			"volumeMounts": mounts,
			"readiness":    c.ReadinessProbe != nil,
			"liveness":     c.LivenessProbe != nil,
			"startup":      c.StartupProbe != nil,
		})
	}
	initContainers := []map[string]any{}
	for _, c := range p.Spec.InitContainers {
		state := "Running"
		restarts := int32(0)
		for _, s := range p.Status.InitContainerStatuses {
			if s.Name != c.Name {
				continue
			}
			restarts = s.RestartCount
			if s.State.Terminated != nil {
				state = "Completed"
			} else if s.State.Waiting != nil {
				state = s.State.Waiting.Reason
			}
		}
		initContainers = append(initContainers, map[string]any{
			"name": c.Name, "image": c.Image, "state": state, "restarts": restarts,
		})
	}
	volumes := []map[string]any{}
	for _, v := range p.Spec.Volumes {
		detail := ""
		typ := ""
		switch {
		case v.PersistentVolumeClaim != nil:
			typ, detail = "persistentVolumeClaim", v.PersistentVolumeClaim.ClaimName
		case v.ConfigMap != nil:
			typ, detail = "configMap", v.ConfigMap.Name
		case v.Secret != nil:
			typ, detail = "secret", v.Secret.SecretName
		case v.HostPath != nil:
			typ, detail = "hostPath", v.HostPath.Path
		case v.EmptyDir != nil:
			typ, detail = "emptyDir", "(emptyDir)"
		default:
			typ = "other"
		}
		volumes = append(volumes, map[string]any{"name": v.Name, "type": typ, "detail": detail})
	}
	conditions := []map[string]any{}
	for _, c := range p.Status.Conditions {
		conditions = append(conditions, map[string]any{
			"type": string(c.Type), "status": string(c.Status),
			"reason": c.Reason, "message": trimStr(c.Message, 200),
		})
	}
	ownerKind := ""
	ownerName := ""
	if len(p.OwnerReferences) > 0 {
		ownerKind = string(p.OwnerReferences[0].Kind)
		ownerName = p.OwnerReferences[0].Name
	}
	owner := ""
	if ownerName != "" {
		owner = ownerKind + "/" + ownerName
	}
	startTime := ""
	if p.Status.StartTime != nil {
		startTime = p.Status.StartTime.Time.Format(time.RFC3339)
	}
	priority := 0
	if p.Spec.Priority != nil {
		priority = int(*p.Spec.Priority)
	}
	req := podRequests(p)

	return map[string]any{
		"name": p.Name, "namespace": p.Namespace, "uid": string(p.UID),
		"phase": podPhase(p), "rawPhase": string(p.Status.Phase),
		"ready": podReady(p), "readyCount": readyCount, "containerCount": len(p.Spec.Containers),
		"restarts": totalRestarts(p), "node": p.Spec.NodeName,
		"podIP": p.Status.PodIP, "hostIP": p.Status.HostIP,
		"qos": string(p.Status.QOSClass), "priority": priority,
		"serviceAccount": p.Spec.ServiceAccountName,
		"owner":          owner, "ownerKind": ownerKind, "ownerName": ownerName,
		"labels":    p.Labels,
		"createdAt": p.CreationTimestamp.Time.Format(time.RFC3339),
		"age":       ageSeconds(p.CreationTimestamp.Time),
		"startTime": startTime,
		"message":   trimStr(p.Status.Message, 300), "reason": p.Status.Reason,
		"conditions":     conditions,
		"usage":          map[string]any{"cpuM": 0, "mem": 0},
		"requests":       req,
		"containers":     containers,
		"initContainers": initContainers,
		"volumes":        volumes,
	}
}

// podPhase 计算 Pod 的展示状态（与 Node 版 podPhase 一致）。
func podPhase(p corev1.Pod) string {
	switch p.Status.Phase {
	case corev1.PodRunning:
		if p.DeletionTimestamp != nil {
			return "Terminating"
		}
		if !podAllReady(p) {
			return "Running"
		}
		return "Running"
	case corev1.PodPending:
		return "Pending"
	case corev1.PodSucceeded:
		return "Completed"
	case corev1.PodFailed:
		return "Failed"
	case corev1.PodUnknown:
		return "Unknown"
	default:
		return string(p.Status.Phase)
	}
}

func podAllReady(p corev1.Pod) bool {
	if len(p.Status.ContainerStatuses) == 0 {
		return false
	}
	for _, cs := range p.Status.ContainerStatuses {
		if !cs.Ready {
			return false
		}
	}
	return true
}

// podReady 输出 "ready/total" 形式。
func podReady(p corev1.Pod) string {
	ready := 0
	for _, cs := range p.Status.ContainerStatuses {
		if cs.Ready {
			ready++
		}
	}
	return itoa(ready) + "/" + itoa(len(p.Spec.Containers))
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	buf := [20]byte{}
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

func intToAny(n int32) any {
	if n == 0 {
		return ""
	}
	return n
}

// sortStrings 排序辅助。
func sortStrings(list []string) { sort.Strings(list) }

// metav1ObjectMeta 辅助类型引用。
var _ = metav1.ObjectMeta{}
