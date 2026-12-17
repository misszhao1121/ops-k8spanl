package k8s

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
	"k8s.io/client-go/rest"
)

// SplitYAMLDocuments 把多文档 YAML 拆成单个文档（去掉空文档与注释行）。
func SplitYAMLDocuments(text string) ([]string, error) {
	out := []string{}
	lines := strings.Split(text, "\n")
	cur := []string{}
	flush := func() {
		joined := strings.Join(cur, "\n")
		if strings.TrimSpace(stripComments(joined)) != "" {
			out = append(out, joined)
		}
		cur = nil
	}
	for _, line := range lines {
		trimmed := strings.TrimRight(line, "\r")
		if strings.TrimSpace(trimmed) == "---" {
			flush()
			continue
		}
		cur = append(cur, trimmed)
	}
	flush()
	if len(out) == 0 {
		return nil, fmt.Errorf("YAML 内容为空")
	}
	return out, nil
}

// stripComments 去掉整行注释。
func stripComments(text string) string {
	lines := strings.Split(text, "\n")
	out := []string{}
	for _, l := range lines {
		t := strings.TrimSpace(l)
		if strings.HasPrefix(t, "#") {
			continue
		}
		out = append(out, l)
	}
	return strings.Join(out, "\n")
}

// ToYAML 把对象转成 YAML 文本（与 Node 版 yamlStringify 用途一致）。
func ToYAML(obj any) string {
	data, err := json.Marshal(obj)
	if err != nil {
		return ""
	}
	var v any
	if err := json.Unmarshal(data, &v); err != nil {
		return ""
	}
	out, err := yaml.Marshal(v)
	if err != nil {
		return ""
	}
	return string(out)
}

// rawClient 直接调用 apiserver REST 接口。
type rawClient struct {
	cfg *rest.Config
}

func newRawClient(cfg *rest.Config) *rawClient { return &rawClient{cfg: cfg} }

// do 发起一次原始请求并返回解析后的 JSON。
func (c *rawClient) do(method, path, body, contentType string) (map[string]any, error) {
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	u := strings.TrimRight(c.cfg.Host, "/") + path
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, u, reader)
	if err != nil {
		return nil, err
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	} else if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Accept", "application/json")
	if c.cfg.BearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+c.cfg.BearerToken)
	}
	if c.cfg.Username != "" {
		req.SetBasicAuth(c.cfg.Username, c.cfg.Password)
	}
	client := &http.Client{Timeout: 30 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("请求失败：%v", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("请求失败（%d）：%s", resp.StatusCode, trimStr(string(raw), 300))
	}
	out := map[string]any{}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &out)
	}
	return out, nil
}

// ensure context import used
var _ = context.Background
