package k8s

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"log"
	"regexp"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"
)

// 节点调试 Pod 的标识（与 Node 版 k8s-api.js 保持一致，便于共用孤儿清扫）。
const (
	NodeDebugLabel     = "app"
	NodeDebugValue     = "guanxing-node-debug"
	nodeDebugAnnPurp   = "guanxing.io/purpose"
	nodeDebugAnnBy     = "guanxing.io/created-by"
	nodeDebugAnnValue  = "node-terminal"
	nodeDebugAnnByVal  = "观星运维平台"
	nodeDebugContainer = "debug"
	nodeDebugHostMount = "host-root"
	nodeDebugMaxAge    = 2 * time.Hour
	nodeDebugWaitLimit = 60 * time.Second
)

// NodeDebugConfig 是节点调试 Pod 的可配置项（对应 Node 版环境变量）。
type NodeDebugConfig struct {
	Namespace string // K8S_NODE_DEBUG_NAMESPACE
	Image     string // K8S_NODE_DEBUG_IMAGE
}

// 默认值（与 Node 版一致）。
const (
	DefaultNodeDebugImage = "busybox:1.36"
)

// NodeDebugPod 描述一个已就绪的节点调试 Pod。
type NodeDebugPod struct {
	Name      string
	Namespace string
	Image     string
}

var nodeDebugNameRe = regexp.MustCompile(`[^a-z0-9-]`)

// nodeDebugName 生成调试 Pod 名称（gx-node-debug-<node>-<rand>）。
func nodeDebugName(nodeName string) string {
	safe := strings.ToLower(nodeName)
	safe = nodeDebugNameRe.ReplaceAllString(safe, "-")
	if len(safe) > 40 {
		safe = safe[:40]
	}
	safe = strings.Trim(safe, "-")
	if safe == "" {
		safe = "node"
	}
	b := make([]byte, 3)
	_, _ = rand.Read(b)
	return "gx-node-debug-" + safe + "-" + hex.EncodeToString(b)
}

// SweepNodeDebugPods 清理孤儿调试 Pod（平台创建但超过 2 小时仍存在的）。
// 失败静默，不影响主流程。
func (m *Client) SweepNodeDebugPods(cluster Cluster, cfg NodeDebugConfig) {
	ns := nodeDebugNamespace(cluster, cfg)
	cs, err := m.ClientSet(cluster, cluster.Context)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	pods, err := cs.CoreV1().Pods(ns).List(ctx, metav1.ListOptions{
		LabelSelector: NodeDebugLabel + "=" + NodeDebugValue,
	})
	if err != nil {
		return
	}
	now := time.Now()
	for _, pod := range pods.Items {
		// 注意：CreationTimestamp 零值会让 now.Sub() 得到极大的正值，
		// 误判为「超龄」而删掉刚创建的 Pod。必须先判零值。
		if pod.CreationTimestamp.IsZero() {
			continue
		}
		if now.Sub(pod.CreationTimestamp.Time) > nodeDebugMaxAge {
			zero := int64(0)
			_ = cs.CoreV1().Pods(ns).Delete(ctx, pod.Name, metav1.DeleteOptions{GracePeriodSeconds: &zero})
		}
	}
}

// nodeDebugNamespace 解析调试 Pod 所在命名空间。
func nodeDebugNamespace(cluster Cluster, cfg NodeDebugConfig) string {
	if cfg.Namespace != "" {
		return cfg.Namespace
	}
	if cluster.Namespace != "" {
		return cluster.Namespace
	}
	return "default"
}

// nodeDebugImage 解析调试镜像。
func nodeDebugImage(cfg NodeDebugConfig) string {
	if cfg.Image != "" {
		return cfg.Image
	}
	return DefaultNodeDebugImage
}

// EnsureNodeDebugPod 创建（或等待）节点的调试 Pod 并等待其 Running。
// 等价于 kubectl debug node/<name>：特权容器挂载宿主机根目录到 /host。
func (m *Client) EnsureNodeDebugPod(cluster Cluster, nodeName string, cfg NodeDebugConfig) (*NodeDebugPod, error) {
	cs, err := m.ClientSet(cluster, cluster.Context)
	if err != nil {
		return nil, err
	}
	ns := nodeDebugNamespace(cluster, cfg)
	image := nodeDebugImage(cfg)

	// 先清扫孤儿，避免堆积
	m.SweepNodeDebugPods(cluster, cfg)

	name := nodeDebugName(nodeName)
	privileged := true
	hostPID := true
	hostNetwork := true
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: ns,
			Labels: map[string]string{
				NodeDebugLabel: NodeDebugValue,
				"node":         nodeName,
			},
			Annotations: map[string]string{
				nodeDebugAnnPurp: nodeDebugAnnValue,
				nodeDebugAnnBy:   nodeDebugAnnByVal,
			},
		},
		Spec: corev1.PodSpec{
			RestartPolicy: corev1.RestartPolicyNever,
			NodeName:      nodeName,
			HostPID:       hostPID,
			HostNetwork:   hostNetwork,
			Tolerations:   []corev1.Toleration{{Operator: corev1.TolerationOpExists}},
			Containers: []corev1.Container{{
				Name:    nodeDebugContainer,
				Image:   image,
				Command: []string{"/bin/sh", "-c", "sleep 7200"},
				SecurityContext: &corev1.SecurityContext{
					Privileged: &privileged,
				},
				VolumeMounts: []corev1.VolumeMount{{
					Name:      nodeDebugHostMount,
					MountPath: "/host",
				}},
			}},
			Volumes: []corev1.Volume{{
				Name: nodeDebugHostMount,
				VolumeSource: corev1.VolumeSource{
					HostPath: &corev1.HostPathVolumeSource{
						Path: "/",
						Type: hostPathTypePtr(corev1.HostPathDirectory),
					},
				},
			}},
		},
	}

	createCtx, createCancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer createCancel()
	if _, err := cs.CoreV1().Pods(ns).Create(createCtx, pod, metav1.CreateOptions{}); err != nil {
		return nil, fmt.Errorf("创建调试 Pod 失败：%v", err)
	}
	log.Printf("[k8s] 已创建节点调试 Pod %s/%s（节点 %s，镜像 %s）", ns, name, nodeName, image)

	// 等待容器进入 Running（最长 60 秒；拉镜像可能较慢）
	deadline := time.Now().Add(nodeDebugWaitLimit)
	lastPhase := ""
	for time.Now().Before(deadline) {
		time.Sleep(1500 * time.Millisecond)
		getCtx, getCancel := context.WithTimeout(context.Background(), 10*time.Second)
		got, err := cs.CoreV1().Pods(ns).Get(getCtx, name, metav1.GetOptions{})
		getCancel()
		if err != nil || got == nil {
			continue
		}
		lastPhase = string(got.Status.Phase)
		for _, cst := range got.Status.ContainerStatuses {
			if cst.State.Running != nil {
				return &NodeDebugPod{Name: name, Namespace: ns, Image: image}, nil
			}
		}
		if got.Status.Phase == corev1.PodFailed {
			reason := "启动失败"
			if len(got.Status.ContainerStatuses) > 0 {
				if w := got.Status.ContainerStatuses[0].State.Waiting; w != nil && w.Reason != "" {
					reason = w.Reason
				}
			}
			if reason == "启动失败" && got.Status.Reason != "" {
				reason = got.Status.Reason
			}
			return nil, fmt.Errorf("调试 Pod 启动失败（%s）。常见原因：节点无法拉取镜像 %s，可在服务端设置 K8S_NODE_DEBUG_IMAGE 指定节点可达的镜像。", reason, image)
		}
	}
	if lastPhase == "" {
		lastPhase = "未知"
	}
	// 超时也清理掉这个 Pod，避免留下无用资源
	m.DeleteNodeDebugPod(cluster, ns, name)
	return nil, fmt.Errorf("调试 Pod 未能在 %d 秒内进入 Running（当前状态 %s）。可在服务端设置 K8S_NODE_DEBUG_IMAGE 指定节点可拉取的镜像。", int(nodeDebugWaitLimit.Seconds()), lastPhase)
}

// DeleteNodeDebugPod 删除节点调试 Pod（会话结束时调用；失败静默，另有孤儿清扫兜底）。
func (m *Client) DeleteNodeDebugPod(cluster Cluster, namespace, name string) {
	cs, err := m.ClientSet(cluster, cluster.Context)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	zero := int64(0)
	_ = cs.CoreV1().Pods(namespace).Delete(ctx, name, metav1.DeleteOptions{GracePeriodSeconds: &zero})
}

// hostPathTypePtr 返回 HostPathType 指针。
func hostPathTypePtr(t corev1.HostPathType) *corev1.HostPathType { return &t }

// ChrootCommand 返回进入宿主机文件系统所需的命令（与 Node 版一致）。
func ChrootCommand(shell string) []string {
	return []string{"/bin/sh", "-c", "chroot /host " + shell + " || chroot /host /bin/sh"}
}

// 保持 intstr 引用（K8s 资源可能用到）
var _ = intstr.Int
