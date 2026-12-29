// 告警通知渠道（Webhook）。
//
// 运维平台需要在告警产生时主动触达外部系统（企业微信/钉钉/Slack 等）。
// 通过 POST JSON 到配置的 Webhook 地址实现，失败仅记录日志，不影响主流程。
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/guanxing/ops/internal/store"
)

// notifyChannels 保存通知渠道配置（内存 + 落盘于 data 目录）。
type notifyChannel struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Type      string `json:"type"` // webhook
	URL       string `json:"url"`
	Secret    string `json:"secret,omitempty"`
	Enabled   bool   `json:"enabled"`
	MinLevel  string `json:"minLevel"` // info/warning/critical，只通知不低于该级别的告警
	CreatedAt string `json:"createdAt"`
}

var (
	notifyMu       sync.Mutex
	notifyChannels []notifyChannel
	notifyClient   = &http.Client{Timeout: 8 * time.Second}
)

// alertLevelWeight 告警级别权重（用于按 minLevel 过滤）。
func alertLevelWeight(level string) int {
	switch strings.ToLower(level) {
	case "critical":
		return 3
	case "warning":
		return 2
	case "info":
		return 1
	}
	return 2
}

// notifyAlert 把告警推送到所有启用的通知渠道。
func notifyAlert(alert store.Row) {
	level := trim(alert["level"], 20)
	title := fmt.Sprint(alert["title"])
	message := fmt.Sprint(alert["message"])

	notifyMu.Lock()
	channels := make([]notifyChannel, len(notifyChannels))
	copy(channels, notifyChannels)
	notifyMu.Unlock()

	for _, ch := range channels {
		if !ch.Enabled || strings.TrimSpace(ch.URL) == "" {
			continue
		}
		if alertLevelWeight(level) < alertLevelWeight(ch.MinLevel) {
			continue
		}
		if err := sendWebhook(ch, title, message, level); err != nil {
			logPlatform("notify", fmt.Sprintf("通知渠道 %s 推送失败：%v", ch.Name, err))
			continue
		}
		logPlatform("notify", fmt.Sprintf("通知渠道 %s 已推送告警：%s", ch.Name, title))
	}
}

// sendWebhook 向渠道地址发送告警 JSON。
func sendWebhook(ch notifyChannel, title, message, level string) error {
	payload := map[string]any{
		"source":    "观星运维平台",
		"title":     title,
		"message":   message,
		"level":     level,
		"timestamp": time.Now().UTC().Format(time.RFC3339),
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPost, ch.URL, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "GuanXing-Alert/1.0")
	resp, err := notifyClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	return nil
}

// listNotifyChannels 返回通知渠道列表（Secret 脱敏）。
func listNotifyChannels() []map[string]any {
	notifyMu.Lock()
	defer notifyMu.Unlock()
	return notifyChannelsView()
}

// notifyChannelsView 把渠道转换为对外视图（调用方必须已持有 notifyMu）。
func notifyChannelsView() []map[string]any {
	out := []map[string]any{}
	for _, c := range notifyChannels {
		out = append(out, map[string]any{
			"id": c.ID, "name": c.Name, "type": c.Type, "url": c.URL,
			"enabled": c.Enabled, "minLevel": c.MinLevel, "createdAt": c.CreatedAt,
			"hasSecret": c.Secret != "",
		})
	}
	return out
}

// saveNotifyChannel 新增或更新通知渠道。
func saveNotifyChannel(body map[string]any, id string) (map[string]any, error) {
	name := trim(body["name"], 120)
	if name == "" {
		return nil, badRequest("渠道名称必填")
	}
	url := trim(body["url"], 500)
	if url == "" {
		return nil, badRequest("Webhook 地址必填")
	}
	if !strings.HasPrefix(url, "http://") && !strings.HasPrefix(url, "https://") {
		return nil, badRequest("Webhook 地址必须是 http(s):// 开头")
	}
	typ := trim(body["type"], 20)
	if typ == "" {
		typ = "webhook"
	}
	minLevel := trim(body["minLevel"], 20)
	if minLevel == "" {
		minLevel = "warning"
	}
	enabled := true
	if v, ok := body["enabled"].(bool); ok {
		enabled = v
	}
	secret := trim(body["secret"], 300)

	notifyMu.Lock()
	defer notifyMu.Unlock()
	for i := range notifyChannels {
		if notifyChannels[i].ID == id {
			notifyChannels[i].Name = name
			notifyChannels[i].URL = url
			notifyChannels[i].Type = typ
			notifyChannels[i].Enabled = enabled
			notifyChannels[i].MinLevel = minLevel
			if secret != "" {
				notifyChannels[i].Secret = secret
			}
			persistNotifyChannels()
			return notifyChannelsView()[i], nil
		}
	}
	ch := notifyChannel{
		ID: makeID("notify"), Name: name, Type: typ, URL: url, Secret: secret,
		Enabled: enabled, MinLevel: minLevel, CreatedAt: nowISO(),
	}
	notifyChannels = append(notifyChannels, ch)
	persistNotifyChannels()
	return notifyChannelsView()[len(notifyChannels)-1], nil
}

// removeNotifyChannel 删除通知渠道。
func removeNotifyChannel(id string) bool {
	notifyMu.Lock()
	defer notifyMu.Unlock()
	for i := range notifyChannels {
		if notifyChannels[i].ID == id {
			notifyChannels = append(notifyChannels[:i], notifyChannels[i+1:]...)
			persistNotifyChannels()
			return true
		}
	}
	return false
}

// persistNotifyChannels 落盘通知渠道配置。
func persistNotifyChannels() {
	b, err := marshalIndent(notifyChannels)
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(notifyChannelFile()), 0o755)
	_ = os.WriteFile(notifyChannelFile(), b, 0o600)
}

// notifyChannelFile 通知渠道配置文件路径。
func notifyChannelFile() string { return filepath.Join(cfg.DataDir, "notify-channels.json") }

// loadNotifyChannels 启动时加载通知渠道配置。
func loadNotifyChannels() {
	raw, err := os.ReadFile(notifyChannelFile())
	if err != nil {
		return
	}
	var list []notifyChannel
	if err := jsonUnmarshal(raw, &list); err != nil {
		return
	}
	notifyMu.Lock()
	notifyChannels = list
	notifyMu.Unlock()
	logPlatform("notify", fmt.Sprintf("已加载通知渠道 %d 个", len(list)))
}
