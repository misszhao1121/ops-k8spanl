package llm

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestNormalizeBaseURL(t *testing.T) {
	cases := map[string]string{
		"https://api.moonshot.cn":                     "https://api.moonshot.cn",
		"https://api.moonshot.cn/":                    "https://api.moonshot.cn",
		"https://api.moonshot.cn/v1":                  "https://api.moonshot.cn",
		"https://api.moonshot.cn/v1/":                 "https://api.moonshot.cn",
		"https://api.moonshot.cn/v1/chat/completions": "https://api.moonshot.cn",
		"http://127.0.0.1:19999":                      "http://127.0.0.1:19999",
	}
	for in, want := range cases {
		if got := NormalizeBaseURL(in); got != want {
			t.Errorf("NormalizeBaseURL(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestEncryptDecryptRoundTrip(t *testing.T) {
	// 无主密钥：明文
	c := New("")
	e := c.EncryptKey("sk-plain")
	if e != "sk-plain" {
		t.Fatalf("无主密钥时应明文存储，实际 %q", e)
	}
	got, err := c.DecryptKey(e)
	if err != nil || got != "sk-plain" {
		t.Fatalf("解密失败: %v %q", err, got)
	}

	// 有主密钥：AES-256-GCM
	c2 := New("this-is-a-32-byte-master-key!!!!")
	enc := c2.EncryptKey("sk-secret")
	if enc == "sk-secret" {
		t.Fatal("有主密钥时不应明文")
	}
	if strings.Count(enc, ".") != 2 {
		t.Fatalf("密文格式应为 iv.tag.data，实际 %q", enc)
	}
	got2, err := c2.DecryptKey(enc)
	if err != nil || got2 != "sk-secret" {
		t.Fatalf("解密失败: %v %q", err, got2)
	}

	// 密文被篡改 → 解密失败
	bad := enc[:len(enc)-3] + "000"
	if _, err := c2.DecryptKey(bad); err == nil {
		t.Fatal("篡改后的密文应解密失败")
	}
}

func TestChatWithStubServer(t *testing.T) {
	var gotPath, gotAuth, gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		buf := make([]byte, r.ContentLength)
		r.Body.Read(buf)
		gotBody = string(buf)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []any{map[string]any{
				"message":       map[string]any{"content": "  Stub answer  "},
				"finish_reason": "stop",
			}},
			"usage": map[string]any{"total_tokens": 42},
		})
	}))
	defer srv.Close()

	c := New("")
	p := Provider{
		Kind: "openai", BaseURL: srv.URL, Model: "stub",
		Temperature: 0.7, TimeoutSec: 10,
		APIKeyEncrypted: c.EncryptKey("sk-test"),
	}
	res, err := c.Chat(p, []Message{{Role: "user", Content: "hi"}}, nil, "")
	if err != nil {
		t.Fatalf("调用失败: %v", err)
	}
	if res.Content != "Stub answer" {
		t.Errorf("内容应去掉首尾空白，实际 %q", res.Content)
	}
	if res.FinishReason != "stop" {
		t.Errorf("finish_reason = %q", res.FinishReason)
	}
	if gotPath != "/v1/chat/completions" {
		t.Errorf("路径 = %q", gotPath)
	}
	if gotAuth != "Bearer sk-test" {
		t.Errorf("Authorization = %q", gotAuth)
	}
	if !strings.Contains(gotBody, `"model":"stub"`) {
		t.Errorf("请求体缺 model: %q", gotBody)
	}
}

func TestChatToolCalls(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"","tool_calls":[{"id":"tc1","type":"function","function":{"name":"list_servers","arguments":"{\"status\":\"offline\"}"}}]},"finish_reason":"tool_calls"}]}`))
	}))
	defer srv.Close()

	c := New("")
	p := Provider{Kind: "openai", BaseURL: srv.URL, Model: "m", TimeoutSec: 10}
	res, err := c.Chat(p, []Message{{Role: "user", Content: "hi"}},
		map[string]any{"tools": []any{}, "tool_choice": "auto"}, "")
	if err != nil {
		t.Fatalf("调用失败: %v", err)
	}
	if len(res.ToolCalls) != 1 {
		t.Fatalf("tool_calls 数量 = %d", len(res.ToolCalls))
	}
	if res.ToolCalls[0].Function.Name != "list_servers" {
		t.Errorf("工具名 = %q", res.ToolCalls[0].Function.Name)
	}
	if res.FinishReason != "tool_calls" {
		t.Errorf("finish_reason = %q", res.FinishReason)
	}
}

func TestChatHTTPError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(401)
		_, _ = w.Write([]byte(`{"error":{"message":"Invalid key"}}`))
	}))
	defer srv.Close()

	c := New("")
	p := Provider{Kind: "openai", BaseURL: srv.URL, Model: "m", TimeoutSec: 10}
	_, err := c.Chat(p, []Message{{Role: "user", Content: "hi"}}, nil, "")
	if err == nil {
		t.Fatal("应返回错误")
	}
	if !strings.Contains(err.Error(), "401") {
		t.Errorf("错误信息应含状态码: %v", err)
	}
}

func TestStreamSSE(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"Hello\"}}]}\n\n"))
		_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\" world\"}}]}\n\n"))
		_, _ = w.Write([]byte("data: [DONE]\n\n"))
	}))
	defer srv.Close()

	c := New("")
	p := Provider{Kind: "openai", BaseURL: srv.URL, Model: "m", TimeoutSec: 10}
	buf := &strings.Builder{}
	err := c.Stream(p, []Message{{Role: "user", Content: "hi"}}, nil, "", func(s string) error {
		buf.WriteString(s)
		return nil
	})
	if err != nil {
		t.Fatalf("流式调用失败: %v", err)
	}
	if buf.String() != "Hello world" {
		t.Errorf("流式内容 = %q", buf.String())
	}
}

func TestAzurePath(t *testing.T) {
	var gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path + "?" + r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"ok"}}]}`))
	}))
	defer srv.Close()

	c := New("")
	p := Provider{Kind: "azure", BaseURL: srv.URL, Model: "my-deploy", TimeoutSec: 10}
	_, err := c.Chat(p, []Message{{Role: "user", Content: "hi"}}, nil, "")
	if err != nil {
		t.Fatalf("调用失败: %v", err)
	}
	if !strings.Contains(gotPath, "/openai/deployments/my-deploy/chat/completions") {
		t.Errorf("Azure 路径 = %q", gotPath)
	}
	if !strings.Contains(gotPath, "api-version=") {
		t.Errorf("缺少 api-version: %q", gotPath)
	}
}
