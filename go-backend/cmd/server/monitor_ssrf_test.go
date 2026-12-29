package main

import (
	"net"
	"testing"

	"github.com/guanxing/ops/internal/config"
)

// newTestConfig 构造测试用配置（默认不允许私网监控地址）。
func newTestConfig() *config.Config {
	return &config.Config{PrivateMonitors: false, Env: map[string]string{}}
}

// TestIsPrivateIPLiteral 验证私网地址判定覆盖各网段。
//
// 回归背景：原实现遗漏了 CGNAT 段（100.64.0.0/10），
// 该网段常用于 Tailscale 与运营商 NAT，Go 的 IsPrivate 不覆盖。
func TestIsPrivateIPLiteral(t *testing.T) {
	private := []string{
		"127.0.0.1",       // 回环
		"10.0.0.1",        // 私有 A
		"172.16.0.1",      // 私有 B
		"192.168.1.1",     // 私有 C
		"169.254.169.254", // 链路本地（云元数据服务）
		"0.0.0.0",         // 当前网络
		"100.64.0.1",      // CGNAT / Tailscale
		"100.127.255.255", // CGNAT 上界
		"224.0.0.1",       // 组播
		"::1",             // IPv6 回环
		"fe80::1",         // IPv6 链路本地
		"fc00::1",         // IPv6 ULA
		"::ffff:10.0.0.1", // IPv6 映射的私有 IPv4
	}
	for _, s := range private {
		ip := net.ParseIP(s)
		if ip == nil {
			t.Fatalf("测试地址无法解析: %s", s)
		}
		if !isPrivateIPLiteral(ip) {
			t.Errorf("%s 应判定为私网地址", s)
		}
	}

	public := []string{
		"8.8.8.8",
		"1.1.1.1",
		"93.184.216.34",
		"100.63.255.255", // CGNAT 下界之外
		"100.128.0.1",    // CGNAT 上界之外
		"2606:4700::1111",
	}
	for _, s := range public {
		ip := net.ParseIP(s)
		if ip == nil {
			t.Fatalf("测试地址无法解析: %s", s)
		}
		if isPrivateIPLiteral(ip) {
			t.Errorf("%s 不应判定为私网地址", s)
		}
	}
}

// TestIsPrivateIPHostnames 验证主机名形式的私网判定。
func TestIsPrivateIPHostnames(t *testing.T) {
	for _, h := range []string{"localhost", "foo.localhost", "svc.local", "LOCALHOST"} {
		if !isPrivateIP(h) {
			t.Errorf("%s 应判定为私网", h)
		}
	}
	// 域名不在此判定（需 DNS 解析后判断）
	if isPrivateIP("example.com") {
		t.Error("普通域名不应直接判定为私网")
	}
}

// TestHostResolvesToPrivate 验证拨测前的 DNS 解析检查。
func TestHostResolvesToPrivate(t *testing.T) {
	// 字面私网 IP：无需解析即可判定
	priv, err := hostResolvesToPrivate("169.254.169.254")
	if err != nil {
		t.Fatalf("字面 IP 不应报错: %v", err)
	}
	if !priv {
		t.Error("169.254.169.254 应判定为私网（云元数据服务）")
	}

	priv, err = hostResolvesToPrivate("127.0.0.1")
	if err != nil || !priv {
		t.Errorf("127.0.0.1 应判定为私网（err=%v）", err)
	}

	// 公共 DNS：localhost 一定解析到回环
	priv, err = hostResolvesToPrivate("localhost")
	if err != nil {
		t.Skipf("本机 DNS 不可用，跳过: %v", err)
	}
	if !priv {
		t.Error("localhost 应判定为私网")
	}
}

// TestValidateMonitorURLRejectsPrivate 验证创建监控时拒绝私网地址。
func TestValidateMonitorURLRejectsPrivate(t *testing.T) {
	orig := cfg
	defer func() { cfg = orig }()
	cfg = newTestConfig()

	for _, u := range []string{
		"http://127.0.0.1:3000/",
		"http://localhost/",
		"http://10.0.0.5/",
		"http://192.168.1.1/",
		"http://169.254.169.254/latest/meta-data/",
		"http://100.64.0.1/",
	} {
		if err := validateMonitorURL(u); err == nil {
			t.Errorf("%s 应被拒绝（私网地址）", u)
		}
	}

	for _, u := range []string{
		"https://example.com/",
		"http://8.8.8.8/",
	} {
		if err := validateMonitorURL(u); err != nil {
			t.Errorf("%s 应被允许，实际错误: %v", u, err)
		}
	}

	// 协议与凭据校验
	for _, u := range []string{
		"file:///etc/passwd",
		"gopher://example.com/",
		"http://user:pass@example.com/",
		"not-a-url",
	} {
		if err := validateMonitorURL(u); err == nil {
			t.Errorf("%s 应被拒绝", u)
		}
	}
}
