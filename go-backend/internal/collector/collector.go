// Package collector 实现主机指标采集（SSH 探测 / Grafana / Zabbix）。
//
// 与 Node 版 collector.js 行为一致：
//   - SSH 探测：一次性命令输出 CPU/内存/磁盘/OS/主机名（纯 POSIX，兼容 busybox）
//   - Grafana：POST {url}/api/ds/query 取帧数据
//   - Zabbix：JSON-RPC（user.login → host.get → item.get）
package collector

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// SSHConfig 是 SSH 采集配置。
type SSHConfig struct {
	Host           string `json:"host"`
	Port           int    `json:"port"`
	User           string `json:"user"`
	Password       string `json:"password"`
	KeyPath        string `json:"keyPath"`
	KeyContent     string `json:"keyContent"`
	Timeout        int    `json:"timeout"`
	Command        string `json:"command"`
	ConnectTimeout int    `json:"connectTimeout"`
}

// Metrics 是一次采集的结果。
type Metrics struct {
	OK       bool    `json:"ok"`
	Error    string  `json:"error,omitempty"`
	CPU      float64 `json:"cpu"`
	Memory   float64 `json:"memory"`
	Disk     float64 `json:"disk"`
	OS       string  `json:"os"`
	Hostname string  `json:"hostname"`
	Raw      string  `json:"raw,omitempty"`
}

// probeCmd 是探测命令（一次性输出所有指标）。
var probeCmd = strings.Join([]string{
	"LC_ALL=C",
	`cpu=$( (top -bn1 2>/dev/null | awk '/Cpu\(s\)/{print 100-$8; exit}') || (awk '/^cpu /{print 100-$5+$6; exit}' /proc/stat) )`,
	`mem=$( (free 2>/dev/null | awk '/Mem:/{print $3/$2*100}') || (awk '/MemTotal/{t=$2}/MemAvailable/{a=$2}END{print (t-a)/t*100}' /proc/meminfo) )`,
	`disk=$(df -P / 2>/dev/null | awk 'NR==2{gsub("%","",$5); print $5}')`,
	`os=$(uname -sr 2>/dev/null | head -1)`,
	`hn=$(hostname 2>/dev/null | head -1)`,
	`echo "GX|cpu=$cpu|mem=$mem|disk=$disk|os=$os|host=$hn"`,
}, "; ")

// SSHProbe 通过 SSH 采集主机指标。
func SSHProbe(cfg SSHConfig) Metrics {
	if cfg.Host == "" {
		return Metrics{OK: false, Error: "缺少主机地址"}
	}
	if cfg.Port == 0 {
		cfg.Port = 22
	}
	if cfg.User == "" {
		cfg.User = "root"
	}
	if cfg.Timeout <= 0 {
		cfg.Timeout = 15000
	}
	if cfg.ConnectTimeout <= 0 {
		cfg.ConnectTimeout = 8000
	}
	cmd := cfg.Command
	if cmd == "" {
		cmd = probeCmd
	}

	args := []string{
		"-o", "BatchMode=no", "-o", "StrictHostKeyChecking=no",
		"-o", fmt.Sprintf("ConnectTimeout=%d", (cfg.ConnectTimeout+999)/1000),
	}
	if cfg.Port != 22 {
		args = append(args, "-p", strconv.Itoa(cfg.Port))
	}
	tempKey := ""
	askpass := ""
	// 密码优先：配置了密码就用密码认证，不使用私钥
	if strings.TrimSpace(cfg.Password) != "" {
		ap, err := prepareAskpass(os.TempDir(), cfg.Password)
		if err != nil {
			return Metrics{OK: false, Error: err.Error()}
		}
		askpass = ap
		args = append(args, passwordArgs(cfg.Password)...)
	} else if cfg.KeyContent != "" {
		b := make([]byte, 8)
		_, _ = rand.Read(b)
		tempKey = filepath.Join(os.TempDir(), "gx-sshkey-"+hex.EncodeToString(b)+".pem")
		content := strings.ReplaceAll(cfg.KeyContent, "\r\n", "\n")
		content = strings.TrimSpace(content) + "\n"
		if err := os.WriteFile(tempKey, []byte(content), 0o600); err != nil {
			return Metrics{OK: false, Error: "写入私钥临时文件失败：" + err.Error()}
		}
		args = append(args, "-i", tempKey)
	} else if cfg.KeyPath != "" {
		args = append(args, "-i", cfg.KeyPath)
	}
	cleanup := func() {
		if tempKey != "" {
			_ = os.Remove(tempKey)
		}
	}
	args = append(args, cfg.User+"@"+cfg.Host, cmd)

	c := exec.Command("ssh", args...)
	c.Env = append(os.Environ(), "LANG=C.UTF-8")
	applyPasswordAuth(c, cfg.Password, askpass)
	var outBuf, errBuf strings.Builder
	c.Stdout = &outBuf
	c.Stderr = &errBuf
	if err := c.Start(); err != nil {
		cleanup()
		msg := err.Error()
		if strings.Contains(msg, "executable file not found") {
			msg = "系统未安装 ssh 客户端，无法使用 SSH 探测"
		}
		return Metrics{OK: false, Error: msg}
	}

	done := make(chan error, 1)
	go func() { done <- c.Wait() }()
	var waitErr error
	select {
	case waitErr = <-done:
	case <-time.After(time.Duration(cfg.Timeout) * time.Millisecond):
		_ = c.Process.Kill()
		<-done
		cleanup()
		return Metrics{OK: false, Error: fmt.Sprintf("SSH 探测超时（%dms）", cfg.Timeout)}
	}
	cleanup()

	out := outBuf.String()
	errOut := errBuf.String()
	if waitErr != nil {
		lines := []string{}
		for _, l := range strings.Split(errOut, "\n") {
			if strings.TrimSpace(l) != "" {
				lines = append(lines, strings.TrimSpace(l))
			}
		}
		msg := ""
		if len(lines) > 0 {
			start := len(lines) - 2
			if start < 0 {
				start = 0
			}
			msg = strings.Join(lines[start:], " ")
		}
		if msg == "" {
			msg = "SSH 退出码错误"
		}
		return Metrics{OK: false, Error: msg}
	}

	line := ""
	for _, l := range strings.Split(out, "\n") {
		l = strings.TrimSpace(l)
		if strings.HasPrefix(l, "GX|") {
			line = l
			break
		}
	}
	if line == "" {
		return Metrics{OK: false, Error: "无法解析探测输出"}
	}
	data := map[string]string{}
	for _, kv := range strings.Split(line[3:], "|") {
		if i := strings.Index(kv, "="); i > 0 {
			data[kv[:i]] = kv[i+1:]
		}
	}
	num := func(v string) (float64, bool) {
		s := strings.TrimSuffix(strings.TrimSpace(v), "%")
		f, err := strconv.ParseFloat(s, 64)
		if err != nil {
			return 0, false
		}
		if f < 0 {
			f = 0
		}
		if f > 100 {
			f = 100
		}
		return f, true
	}
	cpu, cpuOK := num(data["cpu"])
	mem, memOK := num(data["mem"])
	disk, diskOK := num(data["disk"])
	if !cpuOK && !memOK && !diskOK {
		return Metrics{OK: false, Error: "探测结果为空"}
	}
	return Metrics{
		OK: true, CPU: cpu, Memory: mem, Disk: disk,
		OS: data["os"], Hostname: data["host"], Raw: line,
	}
}

// GrafanaConfig 是 Grafana 采集配置。
type GrafanaConfig struct {
	URL        string `json:"url"`
	Token      string `json:"token"`
	Username   string `json:"username"`
	Password   string `json:"password"`
	Datasource string `json:"datasource"`
	Timeout    int    `json:"timeout"`
}

// GrafanaQuery 查询 Grafana 数据源，返回序列。
func GrafanaQuery(cfg GrafanaConfig, expr, datasource, metricName, hostLabel string, from, to int64) ([][]any, error) {
	if cfg.URL == "" {
		return nil, fmt.Errorf("缺少 Grafana 地址")
	}
	if cfg.Timeout <= 0 {
		cfg.Timeout = 15000
	}
	ds := datasource
	if ds == "" {
		ds = cfg.Datasource
	}
	if ds == "" {
		return nil, fmt.Errorf("缺少数据源 UID")
	}
	if from == 0 {
		from = time.Now().Add(-30 * time.Minute).UnixMilli()
	}
	if to == 0 {
		to = time.Now().UnixMilli()
	}
	body := map[string]any{
		"queries": []any{map[string]any{
			"refId":      "A",
			"datasource": map[string]any{"uid": ds},
			"expr":       expr,
			"instant":    true,
			"format":     "time_series",
		}},
		"from": from,
		"to":   to,
	}
	payload, _ := json.Marshal(body)
	req, err := http.NewRequest(http.MethodPost, strings.TrimRight(cfg.URL, "/")+"/api/ds/query", strings.NewReader(string(payload)))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if cfg.Token != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.Token)
	} else if cfg.Username != "" {
		req.SetBasicAuth(cfg.Username, cfg.Password)
	}
	client := &http.Client{Timeout: time.Duration(cfg.Timeout) * time.Millisecond}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("Grafana 返回 %d：%s", resp.StatusCode, truncate(string(raw), 200))
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("解析 Grafana 响应失败")
	}
	// Grafana 返回 data.results（对象，键为 refId）或 data.frames（数组）
	results := []map[string]any{}
	if dm, ok := doc["data"].(map[string]any); ok {
		if rm, ok := dm["results"].(map[string]any); ok {
			for _, item := range rm {
				if m, ok := item.(map[string]any); ok {
					results = append(results, m)
				}
			}
		}
		if fa, ok := dm["frames"].([]any); ok {
			for _, item := range fa {
				if m, ok := item.(map[string]any); ok {
					results = append(results, map[string]any{"frame": m})
				}
			}
		}
	}
	if rm, ok := doc["results"].(map[string]any); ok {
		for _, item := range rm {
			if m, ok := item.(map[string]any); ok {
				results = append(results, m)
			}
		}
	}

	series := [][]any{}
	for _, item := range results {
		fm, ok := item["frame"].(map[string]any)
		if !ok {
			continue
		}
		// 字段名：确定标签列与数值列
		names := []string{}
		if schema, ok := fm["schema"].(map[string]any); ok {
			if fields, ok := schema["fields"].([]any); ok {
				for _, f := range fields {
					if fm2, ok := f.(map[string]any); ok {
						names = append(names, str(fm2["name"]))
					}
				}
			}
		}
		data, _ := fm["data"].(map[string]any)
		values, _ := data["values"].([]any)
		if len(values) == 0 {
			continue
		}
		labelIdx := indexOf(names, "labels")
		if labelIdx < 0 {
			labelIdx = 0
		}
		valueIdx := indexOf(names, "value")
		if valueIdx < 0 {
			if len(values) > 1 {
				valueIdx = len(values) - 1
			} else {
				valueIdx = 0
			}
		}
		labelValues, _ := values[labelIdx].([]any)
		valValues, _ := values[valueIdx].([]any)
		for i := range valValues {
			labels := map[string]any{}
			if i < len(labelValues) {
				if lm, ok := labelValues[i].(map[string]any); ok {
					labels = lm
				}
			}
			host := ""
			for _, key := range []string{hostLabel, "instance", "hostname", "host", "job"} {
				if key == "" {
					continue
				}
				if v, ok := labels[key]; ok {
					host = str(v)
					break
				}
			}
			val, _ := valValues[i].(float64)
			series = append(series, []any{host, str(labels["__name__"]), val})
		}
	}
	return series, nil
}

// indexOf 查找字符串在切片中的位置。
func indexOf(list []string, want string) int {
	for i, s := range list {
		if s == want {
			return i
		}
	}
	return -1
}

// GrafanaDatasources 列出数据源。
func GrafanaDatasources(cfg GrafanaConfig) ([]map[string]any, error) {
	req, err := http.NewRequest(http.MethodGet, strings.TrimRight(cfg.URL, "/")+"/api/datasources", nil)
	if err != nil {
		return nil, err
	}
	if cfg.Token != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.Token)
	} else if cfg.Username != "" {
		req.SetBasicAuth(cfg.Username, cfg.Password)
	}
	client := &http.Client{Timeout: 20 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("Grafana 返回 %d", resp.StatusCode)
	}
	var out []map[string]any
	_ = json.Unmarshal(raw, &out)
	return out, nil
}

// ZabbixConfig 是 Zabbix 采集配置。
type ZabbixConfig struct {
	URL      string `json:"url"`
	Username string `json:"username"`
	Password string `json:"password"`
	Timeout  int    `json:"timeout"`
}

// zabbixRPC 调用 Zabbix JSON-RPC。
func zabbixRPC(cfg ZabbixConfig, method string, params any, id int) (json.RawMessage, error) {
	if cfg.URL == "" {
		return nil, fmt.Errorf("缺少 Zabbix 地址")
	}
	if cfg.Timeout <= 0 {
		cfg.Timeout = 15000
	}
	body := map[string]any{
		"jsonrpc": "2.0", "method": method, "params": params, "id": id,
	}
	payload, _ := json.Marshal(body)
	req, err := http.NewRequest(http.MethodPost, strings.TrimRight(cfg.URL, "/")+"/api_jsonrpc.php", strings.NewReader(string(payload)))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Timeout: time.Duration(cfg.Timeout) * time.Millisecond}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var doc struct {
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("解析 Zabbix 响应失败")
	}
	if doc.Error != nil {
		return nil, fmt.Errorf("Zabbix 错误：%s", doc.Error.Message)
	}
	return doc.Result, nil
}

// ZabbixLogin 登录获取 token。
func ZabbixLogin(cfg ZabbixConfig) (string, error) {
	res, err := zabbixRPC(cfg, "user.login", map[string]any{
		"username": cfg.Username, "password": cfg.Password,
	}, 1)
	if err != nil {
		return "", err
	}
	var token string
	_ = json.Unmarshal(res, &token)
	if token == "" {
		return "", fmt.Errorf("Zabbix 登录未返回 token")
	}
	return token, nil
}

// ZabbixHosts 列出主机。
func ZabbixHosts(cfg ZabbixConfig, token string) ([]map[string]any, error) {
	res, err := zabbixRPC(cfg, "host.get", map[string]any{
		"output": []string{"hostid", "host", "name", "status"},
	}, 2)
	if err != nil {
		return nil, err
	}
	var out []map[string]any
	_ = json.Unmarshal(res, &out)
	return out, nil
}

// ZabbixMetrics 读取主机的 CPU/内存/磁盘指标。
func ZabbixMetrics(cfg ZabbixConfig, token string, hostIDs []string, itemKeys []string) ([]map[string]any, error) {
	if len(itemKeys) == 0 {
		itemKeys = []string{"system.cpu.util", "vm.memory.util", "vfs.fs.size[/,pfree]"}
	}
	res, err := zabbixRPC(cfg, "item.get", map[string]any{
		"output":      []string{"hostid", "key_", "lastvalue", "lastclock", "name"},
		"hostids":     hostIDs,
		"search":      map[string]any{"key_": itemKeys},
		"searchByAny": true,
	}, 3)
	if err != nil {
		return nil, err
	}
	var out []map[string]any
	_ = json.Unmarshal(res, &out)
	return out, nil
}

// Store 管理采集数据源与私钥（持久化到 collect.json）。
type Store struct {
	dir    string
	file   string
	keyDir string
}

// NewStore 创建采集存储。
//
// 凭据文件与 Node 版一致：collector-credentials.json
// （私钥内容在 ssh-keys/ 目录，文件名存于同目录的记录里）
func NewStore(dataDir string) *Store {
	return &Store{
		dir:    dataDir,
		file:   filepath.Join(dataDir, "collector-credentials.json"),
		keyDir: filepath.Join(dataDir, "ssh-keys"),
	}
}

// Source 是一个采集数据源。
type Source struct {
	ID         string `json:"id"`
	Kind       string `json:"kind"`
	Name       string `json:"name"`
	URL        string `json:"url"`
	Username   string `json:"username"`
	Password   string `json:"password"`
	Token      string `json:"token"`
	Datasource string `json:"datasource"`
	HostLabel  string `json:"hostLabel"`
	Enabled    bool   `json:"enabled"`
}

// KeyEntry 是一条私钥。
//
// 与 Node 版一致：私钥内容直接存于凭据文件的 content 字段
// （另有 filename 字段时按文件读取，兼容两种形态）。
type KeyEntry struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Type        string `json:"type"`
	Bits        int    `json:"bits"`
	Fingerprint string `json:"fingerprint"`
	Filename    string `json:"filename,omitempty"`
	Content     string `json:"content,omitempty"`
	CreatedAt   string `json:"createdAt"`
}

type collectFile struct {
	Sources []Source   `json:"sources"`
	Keys    []KeyEntry `json:"keys"`
}

// List 返回全部数据源（密码脱敏）。
func (s *Store) List() []Source {
	doc := s.read()
	out := make([]Source, 0, len(doc.Sources))
	for _, src := range doc.Sources {
		src.Password = ""
		src.Token = ""
		out = append(out, src)
	}
	return out
}

// ListRaw 返回全部数据源（含凭据）。
func (s *Store) ListRaw() []Source { return s.read().Sources }

// FindSource 按 ID 查找（含凭据）。
func (s *Store) FindSource(id string) *Source {
	for _, src := range s.read().Sources {
		if src.ID == id {
			c := src
			return &c
		}
	}
	return nil
}

// SaveSource 新增或更新数据源。
func (s *Store) SaveSource(src Source) Source {
	doc := s.read()
	for i := range doc.Sources {
		if doc.Sources[i].ID == src.ID {
			doc.Sources[i] = src
			s.write(doc)
			return src
		}
	}
	doc.Sources = append(doc.Sources, src)
	s.write(doc)
	return src
}

// RemoveSource 删除数据源。
func (s *Store) RemoveSource(id string) bool {
	doc := s.read()
	out := make([]Source, 0, len(doc.Sources))
	found := false
	for _, src := range doc.Sources {
		if src.ID == id {
			found = true
			continue
		}
		out = append(out, src)
	}
	doc.Sources = out
	if found {
		s.write(doc)
	}
	return found
}

// ListKeys 返回私钥列表（不含内容，与 Node 版一致）。
func (s *Store) ListKeys() []KeyEntry {
	out := []KeyEntry{}
	for _, k := range s.read().Keys {
		out = append(out, KeyEntry{
			ID: k.ID, Name: k.Name, Type: k.Type, Bits: k.Bits,
			Fingerprint: k.Fingerprint, CreatedAt: k.CreatedAt,
		})
	}
	return out
}

// FindKey 按 ID 查找私钥。
func (s *Store) FindKey(id string) *KeyEntry {
	for _, k := range s.read().Keys {
		if k.ID == id {
			c := k
			return &c
		}
	}
	return nil
}

// SaveKey 保存私钥（内容写入凭据文件，与 Node 版一致）。
// 内容必须含 PRIVATE KEY 标记，否则拒绝。
func (s *Store) SaveKey(name, content, keyType string) (KeyEntry, error) {
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	normalized = strings.TrimSpace(normalized)
	if normalized == "" {
		return KeyEntry{}, fmt.Errorf("私钥内容为空")
	}
	if !strings.Contains(normalized, "PRIVATE KEY-----") {
		return KeyEntry{}, fmt.Errorf("内容不是有效的私钥（缺少 BEGIN PRIVATE KEY 标记）")
	}
	doc := s.read()
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	id := "key_" + hex.EncodeToString(b)
	normalized += "\n"
	entry := KeyEntry{
		ID: id, Name: name, Type: keyType,
		Content:     normalized,
		Bits:        bitsOf(normalized),
		Fingerprint: fingerprintOf(normalized),
		CreatedAt:   time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
	}
	doc.Keys = append(doc.Keys, entry)
	s.write(doc)
	return entry, nil
}

// RemoveKey 删除私钥。
func (s *Store) RemoveKey(id string) bool {
	doc := s.read()
	out := make([]KeyEntry, 0, len(doc.Keys))
	found := false
	for _, k := range doc.Keys {
		if k.ID == id {
			found = true
			if k.Filename != "" {
				_ = os.Remove(filepath.Join(s.keyDir, k.Filename))
			}
			continue
		}
		out = append(out, k)
	}
	doc.Keys = out
	if found {
		s.write(doc)
	}
	return found
}

// KeyPath 返回私钥文件路径（仅当记录带 filename 时有效）。
func (s *Store) KeyPath(id string) string {
	k := s.FindKey(id)
	if k == nil || k.Filename == "" {
		return ""
	}
	return filepath.Join(s.keyDir, k.Filename)
}

// KeyContent 返回私钥内容（内联 content 或从 filename 读取）。
func (s *Store) KeyContent(id string) string {
	k := s.FindKey(id)
	if k == nil {
		return ""
	}
	if k.Content != "" {
		return k.Content
	}
	if k.Filename != "" {
		if b, err := os.ReadFile(filepath.Join(s.keyDir, k.Filename)); err == nil {
			return string(b)
		}
	}
	return ""
}

func (s *Store) read() collectFile {
	doc := collectFile{Sources: []Source{}, Keys: []KeyEntry{}}
	raw, err := os.ReadFile(s.file)
	if err != nil {
		return doc
	}
	_ = json.Unmarshal(raw, &doc)
	if doc.Sources == nil {
		doc.Sources = []Source{}
	}
	if doc.Keys == nil {
		doc.Keys = []KeyEntry{}
	}
	return doc
}

func (s *Store) write(doc collectFile) {
	b, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return
	}
	_ = os.MkdirAll(s.dir, 0o755)
	_ = os.WriteFile(s.file, b, 0o600)
}

// fingerprintOf 计算私钥指纹（sha256 前 16 字节 hex）。
func fingerprintOf(text string) string {
	sum := sha256.Sum256([]byte(text))
	return "SHA256:" + hex.EncodeToString(sum[:])[:16]
}

// bitsOf 从私钥头部估算位数。
func bitsOf(text string) int {
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if strings.Contains(line, "PRIVATE KEY") {
			if strings.Contains(line, "RSA PRIVATE KEY") {
				return 2048
			}
			return 256
		}
	}
	return 0
}

// PublicKeyURL 把 URL 安全拼接。
func PublicKeyURL(base, path string) string {
	u, err := url.Parse(base)
	if err != nil {
		return base
	}
	u.Path = strings.TrimRight(u.Path, "/") + path
	return u.String()
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}

// str 把任意值转成字符串。
func str(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
}
