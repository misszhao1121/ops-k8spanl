package main

// collect_runner_test.go — 主机采集编排的纯函数测试。
//
// 覆盖 host 采集最关键的几条判断逻辑：采集方式解析、间隔解析、
// 指标写回口径、以及 SSH 配置组装（host 回退、端口与用户缺省、私钥引用）。

import (
	"testing"

	"github.com/guanxing/ops/internal/collector"
)

func TestCollectModeOf(t *testing.T) {
	cases := []struct {
		name     string
		collect  map[string]any
		wantMode string
		wantEnab bool
	}{
		{"无 collect 字段", nil, "", false},
		{"ssh 启用", map[string]any{"mode": "ssh", "enabled": true}, "ssh", true},
		{"ssh 缺省 enabled（视为启用）", map[string]any{"mode": "ssh"}, "ssh", true},
		{"ssh 显式关闭", map[string]any{"mode": "ssh", "enabled": false}, "ssh", false},
		{"agent 被动模式", map[string]any{"mode": "agent"}, "agent", true},
		{"grafana", map[string]any{"mode": "grafana", "enabled": true}, "grafana", true},
	}
	for _, c := range cases {
		// collectModeOf 从主机记录的 collect 字段读取，测试需构造完整记录
		rec := map[string]any{}
		if c.collect != nil {
			rec["collect"] = c.collect
		}
		mode, enab, _ := collectModeOf(rec)
		if mode != c.wantMode || enab != c.wantEnab {
			t.Errorf("%s: got (mode=%q enab=%v), want (mode=%q enab=%v)",
				c.name, mode, enab, c.wantMode, c.wantEnab)
		}
	}
}

func TestIntervalOf(t *testing.T) {
	if got := intervalOf(map[string]any{"interval": float64(120)}); got != 120 {
		t.Errorf("float64 间隔: got %d, want 120", got)
	}
	if got := intervalOf(map[string]any{"interval": 90}); got != 90 {
		t.Errorf("int 间隔: got %d, want 90", got)
	}
	// 低于下限 30 秒的取缺省 600
	if got := intervalOf(map[string]any{"interval": float64(10)}); got != 600 {
		t.Errorf("过小间隔应回退缺省: got %d, want 600", got)
	}
	// 缺省 600
	if got := intervalOf(nil); got != 600 {
		t.Errorf("缺省间隔: got %d, want 600", got)
	}
}

func TestApplyHostMetrics(t *testing.T) {
	s := map[string]any{"cpu": 0, "memory": 0, "disk": 0, "name": "test"}
	m := collector.Metrics{OK: true, CPU: 12.3456, Memory: 30.111, Disk: 60.666,
		OS: "Linux 6.8", Hostname: "testhost"}
	applyHostMetrics(s, m, "2026-12-17T10:00:00.000Z")

	if v := numOf(s["cpu"]); v != 12.3 {
		t.Errorf("cpu 应保留 1 位小数: got %v, want 12.3", v)
	}
	if v := numOf(s["memory"]); v != 30.1 {
		t.Errorf("memory: got %v, want 30.1", v)
	}
	if v := numOf(s["disk"]); v != 60.7 {
		t.Errorf("disk: got %v, want 60.7", v)
	}
	if s["status"] != "online" {
		t.Errorf("status 应为 online: got %v", s["status"])
	}
	if s["lastSeen"] != "2026-12-17T10:00:00.000Z" {
		t.Errorf("lastSeen 未写入: got %v", s["lastSeen"])
	}
	if s["os"] != "Linux 6.8" {
		t.Errorf("os 未更新: got %v", s["os"])
	}
	if s["hostname"] != "testhost" {
		t.Errorf("hostname 未更新: got %v", s["hostname"])
	}
}

func TestApplyHostMetricsClampsOutOfRange(t *testing.T) {
	// 采集结果越界时需要钳制，避免出现 >100 的百分比
	s := map[string]any{}
	m := collector.Metrics{OK: true, CPU: 150, Memory: -10, Disk: 45.678}
	applyHostMetrics(s, m, "2026-12-17T10:00:00.000Z")

	if v := numOf(s["cpu"]); v != 100 {
		t.Errorf("cpu 超 100 应钳制为 100: got %v", v)
	}
	if v := numOf(s["memory"]); v != 0 {
		t.Errorf("内存负值应钳制为 0: got %v", v)
	}
	if v := numOf(s["disk"]); v != 45.7 {
		t.Errorf("disk: got %v, want 45.7", v)
	}
}

func TestSSHConfigOf(t *testing.T) {
	// host 留空时回退用服务器 IP
	s := map[string]any{"ip": "172.20.54.70", "name": "n"}
	cfg := map[string]any{"ssh": map[string]any{
		"host": "", "user": "root", "port": float64(2222),
	}}
	sc := sshConfigOf(s, cfg, nil)
	if sc.Host != "172.20.54.70" {
		t.Errorf("host 应回退为 IP: got %q", sc.Host)
	}
	if sc.Port != 2222 {
		t.Errorf("端口: got %d, want 2222", sc.Port)
	}
	if sc.User != "root" {
		t.Errorf("用户: got %q, want root", sc.User)
	}
}

func TestSSHConfigOfDefaults(t *testing.T) {
	s := map[string]any{"ip": "10.0.0.1"}
	sc := sshConfigOf(s, map[string]any{}, nil)
	if sc.Host != "10.0.0.1" {
		t.Errorf("host 缺省应回退: got %q", sc.Host)
	}
	if sc.Port != 22 {
		t.Errorf("端口缺省应为 22: got %d", sc.Port)
	}
	if sc.User != "root" {
		t.Errorf("用户缺省应为 root: got %q", sc.User)
	}
}

func TestClampPctAndRound1(t *testing.T) {
	if got := clampPct(-5); got != 0 {
		t.Errorf("clampPct(-5) = %v, want 0", got)
	}
	if got := clampPct(200); got != 100 {
		t.Errorf("clampPct(200) = %v, want 100", got)
	}
	if got := round1(3.456); got != 3.5 {
		t.Errorf("round1(3.456) = %v, want 3.5", got)
	}
	if got := round1(3.454); got != 3.5 {
		t.Errorf("round1 应按四舍五入: got %v", got)
	}
}

func TestTruncateRunes(t *testing.T) {
	// 中文按 rune 截断，不能把多字节字符切一半
	got := truncate("服务器主机名", 4)
	if got != "服务器主" {
		t.Errorf("truncate 中文: got %q, want %q", got, "服务器主")
	}
	if got := truncate("服务器主机名", 3); got != "服务器" {
		t.Errorf("truncate 中文按 rune 计数: got %q, want %q", got, "服务器")
	}
	if got := truncate("short", 10); got != "short" {
		t.Errorf("短字符串不应变: got %q", got)
	}
}

func TestNumOf(t *testing.T) {
	cases := []struct {
		v    any
		want float64
	}{
		{float64(1.5), 1.5},
		{int(3), 3},
		{int64(4), 4},
		{"12.7", 12.7},
		{"not-a-number", 0},
		{nil, 0},
	}
	for _, c := range cases {
		if got := numOf(c.v); got != c.want {
			t.Errorf("numOf(%v) = %v, want %v", c.v, got, c.want)
		}
	}
}
