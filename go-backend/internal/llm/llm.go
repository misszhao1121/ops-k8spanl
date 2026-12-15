// Package llm 实现第三方大模型代理（纯标准库，无第三方依赖）。
//
// 与 Node 版 llm.js 行为保持一致：
//   - 密钥加密：AES-256-GCM（主密钥来自 LLM_MASTER_KEY，未设置则明文）
//   - 地址归一化：容忍带 /v1、/chat/completions、尾部斜杠的粘贴格式
//   - 非流式 / SSE 流式 / function calling（tool_calls）
package llm

import (
	"bufio"
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	defaultTimeout = 60 * time.Second
	maxOutput      = 16 * 1024
)

// Provider 描述一个大模型接口配置。
type Provider struct {
	ID              string  `json:"id"`
	Name            string  `json:"name"`
	Kind            string  `json:"kind"`
	APIKeyEncrypted string  `json:"-"`
	BaseURL         string  `json:"base_url"`
	Model           string  `json:"model"`
	Temperature     float64 `json:"temperature"`
	TimeoutSec      int     `json:"timeout_sec"`
	IsActive        bool    `json:"is_active"`
	CreatedAt       string  `json:"created_at"`
}

// ToolCall 是模型请求的一次工具调用。
//
// OpenAI 协议中 arguments 是 JSON 字符串，但部分网关会直接给对象，
// 这里用自定义 Unmarshal 同时兼容两种形式。
type ToolCall struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

// UnmarshalJSON 兼容 arguments 为字符串或对象两种形态。
func (t *ToolCall) UnmarshalJSON(data []byte) error {
	var raw struct {
		ID       string `json:"id"`
		Type     string `json:"type"`
		Function struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		} `json:"function"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	t.ID = raw.ID
	t.Type = raw.Type
	t.Function.Name = raw.Function.Name
	args := strings.TrimSpace(string(raw.Function.Arguments))
	if args == "" || args == "null" {
		t.Function.Arguments = ""
		return nil
	}
	if args[0] == '{' || args[0] == '[' {
		// 对象/数组形式：再序列化成字符串，保持与协议一致
		t.Function.Arguments = args
		return nil
	}
	// 字符串形式：去掉外层引号并反转义
	var s string
	if err := json.Unmarshal(raw.Function.Arguments, &s); err == nil {
		t.Function.Arguments = s
		return nil
	}
	t.Function.Arguments = args
	return nil
}

// Message 是 OpenAI 格式的一条消息。
type Message struct {
	Role       string     `json:"role"`
	Content    string     `json:"content"`
	ToolCalls  []ToolCall `json:"tool_calls,omitempty"`
	ToolCallID string     `json:"tool_call_id,omitempty"`
}

// ChatResult 是一次模型调用的结果。
type ChatResult struct {
	Content      string     `json:"content"`
	ToolCalls    []ToolCall `json:"tool_calls"`
	FinishReason string     `json:"finish_reason"`
	Usage        any        `json:"usage,omitempty"`
}

// Client 是大模型客户端。
type Client struct {
	HTTP *http.Client
	// MasterKey 从环境变量注入（LLM_MASTER_KEY）
	MasterKey []byte
}

// New 创建客户端。
func New(masterKey string) *Client {
	c := &Client{HTTP: &http.Client{}}
	if len(masterKey) >= 32 {
		c.MasterKey = []byte(masterKey)[:32]
	}
	return c
}

// EncryptKey 加密 API Key。有主密钥时用 AES-256-GCM，否则明文。
func (c *Client) EncryptKey(plaintext string) string {
	if len(c.MasterKey) == 0 {
		return plaintext
	}
	block, err := aes.NewCipher(c.MasterKey)
	if err != nil {
		return plaintext
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return plaintext
	}
	iv := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(iv); err != nil {
		return plaintext
	}
	sealed := gcm.Seal(nil, iv, []byte(plaintext), nil)
	// 格式：iv.hex || tag.hex || ciphertext.hex
	return hex.EncodeToString(iv) + "." +
		hex.EncodeToString(sealed[:gcm.Overhead()]) + "." +
		hex.EncodeToString(sealed[gcm.Overhead():])
}

// DecryptKey 解密 API Key。
func (c *Client) DecryptKey(encrypted string) (string, error) {
	if len(c.MasterKey) == 0 {
		return encrypted, nil
	}
	parts := strings.Split(encrypted, ".")
	if len(parts) != 3 {
		return "", errors.New("密文格式错误")
	}
	iv, err := hex.DecodeString(parts[0])
	if err != nil {
		return "", errors.New("密文格式错误")
	}
	tag, err := hex.DecodeString(parts[1])
	if err != nil {
		return "", errors.New("密文格式错误")
	}
	data, err := hex.DecodeString(parts[2])
	if err != nil {
		return "", errors.New("密文格式错误")
	}
	block, err := aes.NewCipher(c.MasterKey)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	if len(iv) != gcm.NonceSize() {
		return "", errors.New("密文格式错误")
	}
	out, err := gcm.Open(nil, iv, append(tag, data...), nil)
	if err != nil {
		return "", errors.New("密钥解密失败")
	}
	return string(out), nil
}

// NormalizeBaseURL 归一化地址：容忍带 /v1、/chat/completions、尾部斜杠。
func NormalizeBaseURL(base string) string {
	u := strings.TrimRight(strings.TrimSpace(base), "/")
	u = strings.TrimSuffix(u, "/chat/completions")
	u = strings.TrimSuffix(u, "/v1")
	return u
}

// buildRequest 组装请求体。
func buildRequest(p Provider, messages []Message, extra map[string]any) map[string]any {
	body := map[string]any{
		"model":       p.Model,
		"messages":    messages,
		"temperature": p.Temperature,
	}
	if p.Temperature == 0 {
		body["temperature"] = 0.7
	}
	for k, v := range extra {
		body[k] = v
	}
	return body
}

// requestPath 依据类型生成请求路径（Azure 走 deployment 路径 + api-version）。
func requestPath(p Provider, stream bool, apiVersion string) (string, string) {
	if p.Kind == "azure" {
		if apiVersion == "" {
			apiVersion = "2024-02-15"
		}
		q := "api-version=" + url.QueryEscape(apiVersion)
		if stream {
			q += "&stream=true"
		}
		return fmt.Sprintf("/openai/deployments/%s/chat/completions", url.PathEscape(p.Model)), q
	}
	if stream {
		return "/v1/chat/completions", "stream=true"
	}
	return "/v1/chat/completions", ""
}

// Chat 发起一次非流式调用，返回完整 message（含 tool_calls）。
func (c *Client) Chat(p Provider, messages []Message, extra map[string]any, apiVersion string) (*ChatResult, error) {
	key, err := c.DecryptKey(p.APIKeyEncrypted)
	if err != nil {
		return nil, err
	}
	base := NormalizeBaseURL(p.BaseURL)
	u, err := url.Parse(base)
	if err != nil {
		return nil, fmt.Errorf("接口地址无法解析：%v", err)
	}
	reqPath, reqQuery := requestPath(p, false, apiVersion)
	u.Path = reqPath
	if reqQuery != "" {
		u.RawQuery = reqQuery
	}
	payload, err := json.Marshal(buildRequest(p, messages, extra))
	if err != nil {
		return nil, err
	}
	timeout := time.Duration(p.TimeoutSec) * time.Second
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	req, err := http.NewRequest(http.MethodPost, u.String(), bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Accept", "application/json")

	client := &http.Client{Timeout: timeout}
	resp, err := client.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || os.IsTimeout(err) {
			return nil, errors.New("大模型请求超时")
		}
		return nil, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		detail := string(body)
		if len(detail) > 400 {
			detail = detail[:400]
		}
		if detail != "" {
			return nil, fmt.Errorf("大模型返回 %d: %s", resp.StatusCode, detail)
		}
		return nil, fmt.Errorf("大模型返回 %d", resp.StatusCode)
	}

	var doc struct {
		Choices []struct {
			Message struct {
				Content   any        `json:"content"`
				ToolCalls []ToolCall `json:"tool_calls"`
			} `json:"message"`
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
		Usage any `json:"usage"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return nil, errors.New("大模型返回了非 JSON 响应")
	}
	res := &ChatResult{FinishReason: "stop", Usage: doc.Usage}
	if len(doc.Choices) > 0 {
		ch := doc.Choices[0]
		if s, ok := ch.Message.Content.(string); ok {
			res.Content = strings.TrimSpace(s)
		}
		res.ToolCalls = ch.Message.ToolCalls
		if ch.FinishReason != "" {
			res.FinishReason = ch.FinishReason
		}
	}
	return res, nil
}

// ChatComplete 发起非流式调用，仅返回正文。
func (c *Client) ChatComplete(p Provider, messages []Message, extra map[string]any) (string, error) {
	r, err := c.Chat(p, messages, extra, "")
	if err != nil {
		return "", err
	}
	return r.Content, nil
}

// Stream 发起 SSE 流式调用，逐段回调增量文本。
// onDelta 收到每个增量文本；返回错误即中断。
func (c *Client) Stream(p Provider, messages []Message, extra map[string]any, apiVersion string, onDelta func(string) error) error {
	key, err := c.DecryptKey(p.APIKeyEncrypted)
	if err != nil {
		return err
	}
	base := NormalizeBaseURL(p.BaseURL)
	u, err := url.Parse(base)
	if err != nil {
		return fmt.Errorf("接口地址无法解析：%v", err)
	}
	reqPath, reqQuery := requestPath(p, true, apiVersion)
	u.Path = reqPath
	if reqQuery != "" {
		u.RawQuery = reqQuery
	}
	payload, err := json.Marshal(buildRequest(p, messages, extra))
	if err != nil {
		return err
	}
	timeout := time.Duration(p.TimeoutSec) * time.Second
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	req, err := http.NewRequest(http.MethodPost, u.String(), bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Accept", "text/event-stream")

	client := &http.Client{Timeout: timeout}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return fmt.Errorf("大模型返回 %d: %s", resp.StatusCode, string(body))
	}

	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			return nil
		}
		var chunk struct {
			Choices []struct {
				Delta struct {
					Content string `json:"content"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			continue // 忽略非 SSE 行
		}
		for _, ch := range chunk.Choices {
			if ch.Delta.Content != "" {
				if err := onDelta(ch.Delta.Content); err != nil {
					return err
				}
			}
		}
	}
	return sc.Err()
}

// Sanitize 去掉密钥字段后的安全视图（字段名与 Node 版 llm.sanitize 一致）。
func Sanitize(p Provider) map[string]any {
	return map[string]any{
		"id": p.ID, "name": p.Name, "kind": p.Kind, "base_url": p.BaseURL,
		"model": p.Model, "temperature": p.Temperature, "timeout_sec": p.TimeoutSec,
		"is_active": p.IsActive, "createdAt": p.CreatedAt,
	}
}

// ParseTimeout 把秒数转成时长（带默认值）。
func ParseTimeout(sec int) time.Duration {
	if sec <= 0 {
		return defaultTimeout
	}
	return time.Duration(sec) * time.Second
}

// Atoi 安全转整型。
func Atoi(s string) int {
	n, _ := strconv.Atoi(s)
	return n
}

// ProviderFromRow 从数据库行构造 Provider。
func ProviderFromRow(row map[string]any) Provider {
	created := str(row["createdAt"])
	if created == "" {
		created = str(row["created_at"])
	}
	return Provider{
		ID:              str(row["id"]),
		Name:            str(row["name"]),
		Kind:            str(row["kind"]),
		APIKeyEncrypted: str(row["api_key_encrypted"]),
		BaseURL:         str(row["base_url"]),
		Model:           str(row["model"]),
		Temperature:     num(row["temperature"]),
		TimeoutSec:      int(num(row["timeout_sec"])),
		IsActive:        boolOf(row["is_active"]),
		CreatedAt:       created,
	}
}

func str(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
}

func num(v any) float64 {
	switch t := v.(type) {
	case float64:
		return t
	case int:
		return float64(t)
	case int64:
		return float64(t)
	default:
		return 0
	}
}

func boolOf(v any) bool {
	switch t := v.(type) {
	case bool:
		return t
	case float64:
		return t != 0
	case int64:
		return t != 0
	case string:
		return t == "true" || t == "1"
	default:
		return false
	}
}
