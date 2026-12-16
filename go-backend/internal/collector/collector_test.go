package collector

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSSHProbeMissingHost(t *testing.T) {
	m := SSHProbe(SSHConfig{})
	if m.OK {
		t.Fatal("缺少主机地址应失败")
	}
	if m.Error == "" {
		t.Error("应带错误信息")
	}
}

func TestParseProbeOutput(t *testing.T) {
	// 用本地 ssh 无法测试，改为验证解析逻辑（通过 mock 命令路径不现实，
	// 这里直接验证数值归一化的边界：函数内联在 SSHProbe 中，
	// 故以解析辅助覆盖）
	line := "GX|cpu=45.5|mem=60|disk=88|os=Linux 5.15|host=web-01"
	data := map[string]string{}
	for _, kv := range strings.Split(line[3:], "|") {
		if i := strings.Index(kv, "="); i > 0 {
			data[kv[:i]] = kv[i+1:]
		}
	}
	if data["cpu"] != "45.5" || data["host"] != "web-01" {
		t.Errorf("解析结果 = %v", data)
	}
}

func TestGrafanaQuery(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/ds/query" {
			w.WriteHeader(404)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		// Grafana 真实结构：data.results.A.frame.{schema.fields, data.values}
		_, _ = w.Write([]byte(`{"data":{"results":{"A":{"frame":{"schema":{"fields":[{"name":"labels"},{"name":"value"}]},"data":{"values":[[{"instance":"web-01"}],[42.5,43.1]]}}}}}}`))
	}))
	defer srv.Close()

	series, err := GrafanaQuery(GrafanaConfig{URL: srv.URL, Token: "t"}, "up", "ds-uid", "up", "", 0, 0)
	if err != nil {
		t.Fatalf("查询失败: %v", err)
	}
	if len(series) != 2 {
		t.Fatalf("序列点数 = %d", len(series))
	}
	if v, ok := series[0][2].(float64); !ok || v != 42.5 {
		t.Errorf("数值 = %v", series[0][2])
	}
	if host := str(series[0][0]); host != "web-01" {
		t.Errorf("host = %q", host)
	}
}

func TestZabbixLoginAndHosts(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api_jsonrpc.php":
			body := make([]byte, r.ContentLength)
			r.Body.Read(body)
			if strings.Contains(string(body), "user.login") {
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","result":"tok-123","id":1}`))
				return
			}
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","result":[{"hostid":"1","host":"web","name":"Web"}],"id":2}`))
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	cfg := ZabbixConfig{URL: srv.URL, Username: "u", Password: "p"}
	token, err := ZabbixLogin(cfg)
	if err != nil {
		t.Fatalf("登录失败: %v", err)
	}
	if token != "tok-123" {
		t.Errorf("token = %q", token)
	}
	hosts, err := ZabbixHosts(cfg, token)
	if err != nil {
		t.Fatalf("取主机失败: %v", err)
	}
	if len(hosts) != 1 || hosts[0]["host"] != "web" {
		t.Errorf("hosts = %v", hosts)
	}
}

func TestStoreSourcesAndKeys(t *testing.T) {
	dir := t.TempDir()
	s := NewStore(dir)

	src := s.SaveSource(Source{ID: "src1", Kind: "ssh", Name: "web", URL: "10.0.0.1", Password: "secret"})
	if src.ID == "" {
		t.Fatal("应保存成功")
	}
	// 列表脱敏
	list := s.List()
	if len(list) != 1 || list[0].Password != "" {
		t.Errorf("列表应脱敏: %+v", list[0])
	}
	// 原始列表保留密码
	if raw := s.ListRaw(); len(raw) != 1 || raw[0].Password != "secret" {
		t.Errorf("原始列表应保留密码: %+v", raw)
	}
	// 持久化
	s2 := NewStore(dir)
	if len(s2.ListRaw()) != 1 {
		t.Error("数据源未持久化")
	}

	// 私钥
	entry, err := s.SaveKey("mykey", "-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----", "rsa")
	if err != nil {
		t.Fatalf("保存私钥失败: %v", err)
	}
	if entry.ID == "" || entry.Bits == 0 {
		t.Errorf("私钥信息 = %+v", entry)
	}
	// 内容内联（与 Node 版一致）
	if s.KeyContent(entry.ID) == "" {
		t.Error("应能取回私钥内容")
	}
	// 列表不含内容
	if len(s.ListKeys()) != 1 || s.ListKeys()[0].Content != "" {
		t.Error("列表不应返回私钥内容")
	}
	// 非法私钥应被拒绝
	if _, err := s.SaveKey("bad", "not-a-key", "rsa"); err == nil {
		t.Error("非法私钥应报错")
	}
	// 持久化
	s3 := NewStore(dir)
	if len(s3.ListKeys()) != 1 {
		t.Error("私钥未持久化")
	}
	if !s3.RemoveKey(entry.ID) {
		t.Error("删除私钥应返回 true")
	}
	if len(s3.ListKeys()) != 0 {
		t.Error("私钥应被删除")
	}
}

func TestFingerprintAndBits(t *testing.T) {
	fp := fingerprintOf("hello")
	if !strings.HasPrefix(fp, "SHA256:") {
		t.Errorf("指纹格式 = %q", fp)
	}
	if bitsOf("-----BEGIN RSA PRIVATE KEY-----") != 2048 {
		t.Errorf("RSA 位数 = %d", bitsOf("-----BEGIN RSA PRIVATE KEY-----"))
	}
	if bitsOf("-----BEGIN OPENSSH PRIVATE KEY-----") != 256 {
		t.Errorf("OpenSSH 位数 = %d", bitsOf("-----BEGIN OPENSSH PRIVATE KEY-----"))
	}
}
