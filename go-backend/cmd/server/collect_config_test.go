package main

// collect_config_test.go — 主机采集配置保存的测试。
//
// 覆盖用户实际踩到的坑：编辑服务器弹窗里配的 SSH 信息（方式、主机、
// 端口、用户、密码、私钥）此前被后端完全忽略，导致「填了密码也连不上」。

import "testing"

func TestNormalizeCollectSSH(t *testing.T) {
	raw := map[string]any{
		"mode":    "ssh",
		"enabled": true,
		"ssh": map[string]any{
			"host":     "10.0.0.5",
			"port":     float64(2222),
			"user":     "ops",
			"password": "s3cret",
			"keyId":    "key_abc",
		},
	}
	got := normalizeCollect(raw)
	if got == nil {
		t.Fatal("normalizeCollect 返回 nil")
	}
	if got["mode"] != "ssh" {
		t.Errorf("mode = %v, want ssh", got["mode"])
	}
	if got["enabled"] != true {
		t.Errorf("enabled = %v, want true", got["enabled"])
	}
	if got["interval"] != 600 {
		t.Errorf("interval = %v, want 600", got["interval"])
	}
	sc, ok := got["ssh"].(map[string]any)
	if !ok {
		t.Fatal("ssh 配置缺失")
	}
	if sc["host"] != "10.0.0.5" {
		t.Errorf("host = %v", sc["host"])
	}
	if sc["port"] != 2222 {
		t.Errorf("port = %v, want 2222", sc["port"])
	}
	if sc["user"] != "ops" {
		t.Errorf("user = %v, want ops", sc["user"])
	}
	if sc["password"] != "s3cret" {
		t.Errorf("password = %v, want s3cret", sc["password"])
	}
	if sc["keyId"] != "key_abc" {
		t.Errorf("keyId = %v, want key_abc", sc["keyId"])
	}
}

func TestNormalizeCollectDefaults(t *testing.T) {
	// 端口缺省 22、用户缺省 root、enabled 缺省启用
	got := normalizeCollect(map[string]any{"mode": "ssh", "ssh": map[string]any{}})
	sc := got["ssh"].(map[string]any)
	if sc["port"] != 22 {
		t.Errorf("端口缺省应为 22: got %v", sc["port"])
	}
	if sc["user"] != "root" {
		t.Errorf("用户缺省应为 root: got %v", sc["user"])
	}
	if got["enabled"] != true {
		t.Errorf("enabled 缺省应为启用: got %v", got["enabled"])
	}
}

func TestNormalizeCollectRejectsBadInput(t *testing.T) {
	if got := normalizeCollect(nil); got != nil {
		t.Errorf("nil 输入应返回 nil: got %v", got)
	}
	if got := normalizeCollect("not-a-map"); got != nil {
		t.Errorf("非 map 输入应返回 nil: got %v", got)
	}
	if got := normalizeCollect(map[string]any{}); got != nil {
		t.Errorf("空 map 应返回 nil: got %v", got)
	}
}

func TestNormalizeCollectUnknownMode(t *testing.T) {
	// 未知模式降级为 agent（被动上报），不主动采集
	got := normalizeCollect(map[string]any{"mode": "weird"})
	if got["mode"] != "agent" {
		t.Errorf("未知模式应降级为 agent: got %v", got["mode"])
	}
}

func TestNormalizeCollectAgentHasNoSSH(t *testing.T) {
	got := normalizeCollect(map[string]any{"mode": "agent"})
	if _, ok := got["ssh"]; ok {
		t.Error("agent 模式不应带 ssh 配置")
	}
}

func TestRedactCollectHidesPassword(t *testing.T) {
	c := map[string]any{
		"mode": "ssh",
		"ssh": map[string]any{
			"host": "10.0.0.5", "user": "root", "password": "s3cret", "keyId": "key_abc",
		},
	}
	out := redactCollect(c)
	sc := out["ssh"].(map[string]any)
	if _, ok := sc["password"]; ok {
		t.Error("脱敏后不应含 password 字段")
	}
	if sc["passwordSet"] != true {
		t.Errorf("passwordSet 应为 true: got %v", sc["passwordSet"])
	}
	// 其他字段保留
	if sc["host"] != "10.0.0.5" || sc["keyId"] != "key_abc" {
		t.Errorf("脱敏不应影响其他字段: %v", sc)
	}
	// 原对象不被修改
	if c["ssh"].(map[string]any)["password"] != "s3cret" {
		t.Error("redactCollect 不应修改入参")
	}
}

func TestRedactCollectNoPassword(t *testing.T) {
	c := map[string]any{"mode": "ssh", "ssh": map[string]any{"host": "10.0.0.5"}}
	out := redactCollect(c)
	sc := out["ssh"].(map[string]any)
	if sc["passwordSet"] != false {
		t.Errorf("无密码时 passwordSet 应为 false: got %v", sc["passwordSet"])
	}
}
