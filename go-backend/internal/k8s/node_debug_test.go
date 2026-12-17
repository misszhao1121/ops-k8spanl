package k8s

import (
	"strings"
	"testing"
)

// TestNodeDebugName 验证调试 Pod 名称生成规则（合法 DNS 名、含节点标识、随机后缀）。
func TestNodeDebugName(t *testing.T) {
	cases := []struct{ node, wantPrefix string }{
		{"algo-agent01", "gx-node-debug-algo-agent01-"},
		{"Server-Center", "gx-node-debug-server-center-"},
		{"node_with_underscore", "gx-node-debug-node-with-underscore-"},
		{"", "gx-node-debug-node-"},
	}
	for _, c := range cases {
		got := nodeDebugName(c.node)
		if !strings.HasPrefix(got, c.wantPrefix) {
			t.Errorf("nodeDebugName(%q) = %q, want prefix %q", c.node, got, c.wantPrefix)
		}
		// 必须是合法 DNS 标签：小写字母/数字/连字符，且不以连字符开头结尾
		if got != strings.ToLower(got) {
			t.Errorf("name %q should be lowercase", got)
		}
		if strings.HasPrefix(got, "-") || strings.HasSuffix(got, "-") {
			t.Errorf("name %q must not start/end with hyphen", got)
		}
		if strings.Contains(got, "_") || strings.Contains(got, ".") {
			t.Errorf("name %q contains illegal chars", got)
		}
		// 后缀是 6 位十六进制
		parts := strings.Split(got, "-")
		suffix := parts[len(parts)-1]
		if len(suffix) != 6 {
			t.Errorf("name %q suffix should be 6 hex chars, got %q", got, suffix)
		}
	}
	// 同一节点两次调用应得到不同名称（随机后缀）
	a, b := nodeDebugName("algo-agent01"), nodeDebugName("algo-agent01")
	if a == b {
		t.Errorf("two calls returned identical name %q", a)
	}
}

// TestNodeDebugNameLong 验证超长节点名会被截断到合法长度。
func TestNodeDebugNameLong(t *testing.T) {
	long := strings.Repeat("a", 80)
	got := nodeDebugName(long)
	// gx-node-debug-(40)-(6) + 2 个连字符 = 61 字符上限
	if len(got) > 63 {
		t.Fatalf("name too long for DNS label: %d chars (%q)", len(got), got)
	}
	if !strings.HasPrefix(got, "gx-node-debug-") {
		t.Fatalf("unexpected prefix: %q", got)
	}
}

// TestChrootCommand 验证进入宿主机文件系统的命令（与 Node 版一致）。
func TestChrootCommand(t *testing.T) {
	cmd := ChrootCommand("/bin/bash")
	if len(cmd) != 3 {
		t.Fatalf("expect 3 args, got %d: %v", len(cmd), cmd)
	}
	if cmd[0] != "/bin/sh" || cmd[1] != "-c" {
		t.Fatalf("expect /bin/sh -c, got %v", cmd[:2])
	}
	if !strings.Contains(cmd[2], "chroot /host /bin/bash") {
		t.Fatalf("command should chroot into /host with requested shell: %q", cmd[2])
	}
	// 必须带 fallback，避免宿主机没有该 shell 时无法进入
	if !strings.Contains(cmd[2], "|| chroot /host /bin/sh") {
		t.Fatalf("command should fall back to /bin/sh: %q", cmd[2])
	}
}

// TestNodeDebugNamespaceImage 验证命名空间与镜像的解析优先级（对应环境变量覆盖）。
func TestNodeDebugNamespaceImage(t *testing.T) {
	// 显式配置优先
	cfg := NodeDebugConfig{Namespace: "ops-debug", Image: "registry.local/debug:1.0"}
	c := Cluster{Namespace: "app-ns"}
	if got := nodeDebugNamespace(c, cfg); got != "ops-debug" {
		t.Errorf("namespace should use explicit config, got %q", got)
	}
	if got := nodeDebugImage(cfg); got != "registry.local/debug:1.0" {
		t.Errorf("image should use explicit config, got %q", got)
	}

	// 回退到集群默认命名空间
	cfg2 := NodeDebugConfig{}
	if got := nodeDebugNamespace(Cluster{Namespace: "app-ns"}, cfg2); got != "app-ns" {
		t.Errorf("namespace should fall back to cluster ns, got %q", got)
	}
	// 再回退到 default
	if got := nodeDebugNamespace(Cluster{}, cfg2); got != "default" {
		t.Errorf("namespace should fall back to default, got %q", got)
	}
	// 镜像默认值
	if got := nodeDebugImage(cfg2); got != DefaultNodeDebugImage {
		t.Errorf("image should fall back to %q, got %q", DefaultNodeDebugImage, got)
	}
}
