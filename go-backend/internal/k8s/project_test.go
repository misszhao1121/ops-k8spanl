package k8s

import (
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// TestNodeRoles 验证节点角色从 node-role.kubernetes.io/ 标签推导。
func TestNodeRoles(t *testing.T) {
	n := corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name: "node-1",
			Labels: map[string]string{
				"node-role.kubernetes.io/control-plane": "",
				"node-role.kubernetes.io/worker":        "",
				"kubernetes.io/hostname":                "node-1",
			},
		},
	}
	roles := nodeRoles(n)
	if len(roles) != 2 {
		t.Fatalf("roles = %v, want 2", roles)
	}
	if roles[0] != "control-plane" || roles[1] != "worker" {
		t.Errorf("roles = %v, want [control-plane worker]", roles)
	}
}

// TestProjectPodRows 验证项目 Pod 行转换与排序。
func TestProjectPodRows(t *testing.T) {
	now := time.Now()
	list := []corev1.Pod{
		{
			ObjectMeta: metav1.ObjectMeta{Name: "web-2", Namespace: "default", CreationTimestamp: metav1.NewTime(now.Add(-time.Hour))},
			Spec:       corev1.PodSpec{NodeName: "node-1", Containers: []corev1.Container{{Name: "app"}}},
			Status: corev1.PodStatus{
				Phase: corev1.PodRunning,
				PodIP: "10.0.0.2",
				Conditions: []corev1.PodCondition{
					{Type: corev1.PodReady, Status: corev1.ConditionTrue},
				},
				ContainerStatuses: []corev1.ContainerStatus{
					{Name: "app", Ready: true, RestartCount: 3, State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}},
				},
			},
		},
		{
			ObjectMeta: metav1.ObjectMeta{Name: "api-1", Namespace: "default", CreationTimestamp: metav1.NewTime(now.Add(-2 * time.Hour))},
			Spec:       corev1.PodSpec{NodeName: "node-2", Containers: []corev1.Container{{Name: "app"}}},
			Status: corev1.PodStatus{
				Phase: corev1.PodPending,
				ContainerStatuses: []corev1.ContainerStatus{
					{Name: "app", Ready: false, RestartCount: 0},
				},
			},
		},
	}
	rows := projectPodRows(list)
	if len(rows) != 2 {
		t.Fatalf("rows = %d, want 2", len(rows))
	}
	// 按名称排序
	if rows[0]["name"] != "api-1" || rows[1]["name"] != "web-2" {
		t.Errorf("排序错误: %v, %v", rows[0]["name"], rows[1]["name"])
	}
	// 字段存在性
	if rows[0]["namespace"] != "default" {
		t.Errorf("namespace = %v", rows[0]["namespace"])
	}
	if rows[0]["node"] != "node-2" {
		t.Errorf("node = %v, want node-2", rows[0]["node"])
	}
	if rows[1]["podIP"] != "10.0.0.2" {
		t.Errorf("podIP = %v", rows[1]["podIP"])
	}
	if rows[1]["restarts"] != int32(3) {
		t.Errorf("restarts = %v, want 3", rows[1]["restarts"])
	}
}
