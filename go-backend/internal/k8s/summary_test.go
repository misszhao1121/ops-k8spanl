package k8s

import (
	"os"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// TestSummaryDistributionFields 校验 summary 返回的概览增强字段。
//
// 回归背景：概览页新增「项目资源分布」与「节点角色分布」，依赖
// nsDistribution / nodeRoles / health 里的工作负载计数字段。
// Summary 需要真实集群，无法直接单测，这里用源码检查保证字段不丢失。
func TestSummaryDistributionFields(t *testing.T) {
	b, err := os.ReadFile("summary.go")
	if err != nil {
		t.Fatalf("读取 summary.go 失败: %v", err)
	}
	src := string(b)
	for _, key := range []string{
		`"nsDistribution": nsDistRows`,
		`"nodeRoles":      roleRows`,
		`"statefulSets": len(sts.Items)`,
		`"daemonSets": len(dss.Items)`,
		`"jobs": len(jobs.Items)`,
		`"cronJobs": len(cron.Items)`,
		`"replicaSets": len(repsets.Items)`,
	} {
		if !strings.Contains(src, key) {
			t.Errorf("summary.go 缺少字段：%s", key)
		}
	}
}

// TestNodeRolesEmpty 验证无角色标签的节点返回空角色列表。
func TestNodeRolesEmpty(t *testing.T) {
	n := corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-1"}}
	roles := nodeRoles(n)
	if len(roles) != 0 {
		t.Errorf("roles = %v, want 空", roles)
	}
}
