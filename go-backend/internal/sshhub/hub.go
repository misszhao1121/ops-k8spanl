// Package sshhub 实现 SSH 终端与文件管理通道。
//
// 与 Node 版 ssh-hub.js 行为一致：复用系统 ssh/scp/sftp 可执行文件，
// 私钥从 ssh-keys 目录读取并落临时文件，执行后清理。
package sshhub

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// Config 是一台主机的 SSH 配置。
type Config struct {
	Host     string
	Port     int
	User     string
	Password string
	KeyID    string
	KeyPath  string
}

// Hub 管理 SSH 连接。
type Hub struct {
	dataDir string
	// GetServers 返回当前服务器列表（由主程序注入）。
	GetServers func() []map[string]any
}

// New 创建 SSH Hub。
func New(dataDir string, getServers func() []map[string]any) *Hub {
	return &Hub{dataDir: dataDir, GetServers: getServers}
}

// ReadServerSSH 读取主机的 SSH 配置（无配置返回 nil）。
func (h *Hub) ReadServerSSH(serverID string) *Config {
	var servers []map[string]any
	if h.GetServers != nil {
		servers = h.GetServers()
	}
	var target map[string]any
	for _, s := range servers {
		if fmt.Sprint(s["id"]) == serverID {
			target = s
			break
		}
	}
	if target == nil {
		// 回退到 servers.json
		raw, err := os.ReadFile(filepath.Join(h.dataDir, "servers.json"))
		if err != nil {
			return nil
		}
		var doc struct {
			Servers []map[string]any `json:"servers"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			return nil
		}
		for _, s := range doc.Servers {
			if fmt.Sprint(s["id"]) == serverID {
				target = s
				break
			}
		}
	}
	if target == nil {
		return nil
	}
	collect, _ := target["collect"].(map[string]any)
	if collect == nil {
		return nil
	}
	if fmt.Sprint(collect["mode"]) != "ssh" {
		return nil
	}
	ssh, _ := collect["ssh"].(map[string]any)
	if ssh == nil {
		return nil
	}
	host := trim(ssh["host"])
	if host == "" {
		host = trim(target["ip"])
	}
	port := 22
	// 端口可能是 int（库内存储）或 float64（JSON 解析），两种都要认
	if p, ok := ssh["port"].(int); ok && p > 0 {
		port = p
	} else if p, ok := ssh["port"].(float64); ok && p > 0 {
		port = int(p)
	}
	user := trim(ssh["user"])
	if user == "" {
		user = "root"
	}
	return &Config{
		Host: host, Port: port, User: user,
		Password: fmt.Sprint(ssh["password"]),
		KeyID:    trim(ssh["keyId"]),
		KeyPath:  trim(ssh["keyPath"]),
	}
}

func trim(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return strings.TrimSpace(s)
	}
	return strings.TrimSpace(fmt.Sprint(v))
}

// ListKeys 列出私钥（不含内容）。
func (h *Hub) ListKeys() []map[string]any {
	out := []map[string]any{}
	raw, err := os.ReadFile(filepath.Join(h.dataDir, "ssh-keys.json"))
	if err != nil {
		return out
	}
	var doc struct {
		Keys []map[string]any `json:"keys"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return out
	}
	for _, k := range doc.Keys {
		out = append(out, map[string]any{
			"id": k["id"], "name": k["name"], "type": k["type"],
			"bits": k["bits"], "fingerprint": k["fingerprint"],
		})
	}
	return out
}

// ReadKeyContent 读取私钥内容。
//
// 私钥实际由 collector.Store 管理（collector-credentials.json，内容内联在
// Content 字段，或存于 ssh-keys/ 目录以 Filename 命名）。早期实现读
// ssh-keys.json——那个文件不存在，导致终端/文件管理全部 Permission denied。
func (h *Hub) ReadKeyContent(keyID string) string {
	raw, err := os.ReadFile(filepath.Join(h.dataDir, "collector-credentials.json"))
	if err != nil {
		return ""
	}
	var doc struct {
		Keys []map[string]any `json:"keys"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return ""
	}
	for _, k := range doc.Keys {
		if fmt.Sprint(k["id"]) != keyID {
			continue
		}
		// 优先内联内容（collector.Store.SaveKey 保存的方式）
		if content := trim(k["content"]); content != "" {
			return content
		}
		// 回退：按 filename 从 ssh-keys 目录读取
		if name := trim(k["filename"]); name != "" {
			if b, err := os.ReadFile(filepath.Join(h.dataDir, "ssh-keys", name)); err == nil {
				return string(b)
			}
		}
		return ""
	}
	return ""
}

// buildArgs 构建 ssh 参数（含凭据），返回参数、需清理的临时私钥路径与 askpass 脚本路径。
//
// 密码优先于私钥：配置了密码时不带 -i，并强制 password 认证。
func (h *Hub) buildArgs(cfg *Config) ([]string, string, string) {
	args := []string{
		"-o", "BatchMode=no", "-o", "ConnectTimeout=10",
		"-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=3",
		"-o", "UserKnownHostsFile=NUL", "-o", "StrictHostKeyChecking=no",
		"-o", "LogLevel=ERROR", "-T", "-p", fmt.Sprint(cfg.Port),
	}
	keyFile := ""
	askpass := ""
	// 配置了密码 → 走密码认证，不使用私钥
	if hasPassword(cfg.Password) {
		if ap, err := h.prepareAskpass(cfg.Password); err == nil {
			askpass = ap
			args = append(args, passwordArgs(cfg.Password)...)
		}
	} else if cfg.KeyPath != "" {
		if _, err := os.Stat(cfg.KeyPath); err == nil {
			keyFile = cfg.KeyPath
		}
	}
	if keyFile == "" && cfg.KeyID != "" && !hasPassword(cfg.Password) {
		content := h.ReadKeyContent(cfg.KeyID)
		if content != "" {
			// 与 collector.SSHProbe 同一规范化：CRLF→LF、去首尾空白、补结尾换行。
			// JSON 里存的私钥若带 \r\n 或缺结尾换行，OpenSSH 报 invalid format。
			content = strings.ReplaceAll(content, "\r\n", "\n")
			content = strings.TrimSpace(content) + "\n"
			sum := sha256.Sum256([]byte(cfg.KeyID))
			tmp := filepath.Join(h.dataDir, ".ssh-tmp", hex.EncodeToString(sum[:])+".pem")
			if err := os.MkdirAll(filepath.Dir(tmp), 0o700); err == nil {
				if err := os.WriteFile(tmp, []byte(content), 0o600); err == nil {
					// Windows 上 OpenSSH 检查 NTFS ACL：0o600 的 POSIX 权限位
					// 不会移除继承的 Users 读权限，会报 UNPROTECTED PRIVATE KEY FILE。
					if restrictFileACL(tmp) == nil {
						keyFile = tmp
					}
				}
			}
		}
	}
	if keyFile != "" {
		args = append(args, "-i", keyFile)
	}
	return args, keyFile, askpass
}

// buildScpArgs 构建 scp 参数。scp 的端口选项是大写 -P（小写 -p 是
// "保留文件时间"），直接复用 buildArgs 会把参数解析错位导致认证失败，
// 这里显式转换。
func (h *Hub) buildScpArgs(cfg *Config) ([]string, string, string) {
	args, keyFile, askpass := h.buildArgs(cfg)
	for i, a := range args {
		if a == "-p" {
			args[i] = "-P"
		}
	}
	return args, keyFile, askpass
}

// restrictFileACL 收紧文件 ACL（Windows）：禁用继承，只保留当前用户与 SYSTEM。
// OpenSSH 要求私钥文件不能被其他用户读取，POSIX 权限位在 NTFS 上不生效。
func restrictFileACL(path string) error {
	if runtime.GOOS != "windows" {
		return nil
	}
	user := os.Getenv("USERNAME")
	if user == "" {
		return fmt.Errorf("USERNAME 环境变量为空")
	}
	// /inheritance:r 移除继承的 ACE；/grant:r 只授予指定用户
	cmd := exec.Command("icacls", path, "/inheritance:r",
		"/grant:r", user+":F", "/grant:r", "SYSTEM:F")
	var stderr strings.Builder
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("icacls: %s", strings.TrimSpace(stderr.String()))
	}
	return nil
}

// cleanupKey 清理临时私钥。
func (h *Hub) cleanupKey(keyFile string) {
	if keyFile == "" || !strings.HasPrefix(keyFile, h.dataDir) {
		return
	}
	_ = os.Remove(keyFile)
}

// Result 是一次命令执行的结果。
type Result struct {
	Code   int    `json:"code"`
	Stdout string `json:"stdout"`
	Stderr string `json:"stderr"`
}

// Exec 在远程主机执行一条命令（一次性、非交互）。
func (h *Hub) Exec(serverID, command string, timeout time.Duration) (*Result, error) {
	cfg := h.ReadServerSSH(serverID)
	if cfg == nil {
		return nil, fmt.Errorf("该主机未配置 SSH 凭据，无法执行命令")
	}
	if len(command) > 2000 {
		return nil, fmt.Errorf("命令过长（上限 2000 字符）")
	}
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	if timeout > 60*time.Second {
		timeout = 60 * time.Second
	}
	args, keyFile, askpass := h.buildArgs(cfg)
	defer h.cleanupKey(keyFile)

	cmd := exec.Command("ssh", append(args, cfg.User+"@"+cfg.Host, command)...)
	var stdout, stderr strings.Builder
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	cmd.Env = append(os.Environ(), "LANG=C.UTF-8")
	applyPasswordAuth(cmd, cfg.Password, askpass)

	if err := cmd.Start(); err != nil {
		return nil, err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case <-time.After(timeout):
		_ = cmd.Process.Kill()
		<-done
		return &Result{Code: -1, Stdout: stdout.String(), Stderr: "命令执行超时"}, nil
	case err := <-done:
		code := 0
		if cmd.ProcessState != nil {
			code = cmd.ProcessState.ExitCode()
		}
		if err != nil && code == 0 {
			code = -1
		}
		return &Result{
			Code:   code,
			Stdout: truncate(stdout.String(), 8192),
			Stderr: truncate(stderr.String(), 4096),
		}, nil
	}
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}

// FileEntry 是远程目录中的一个条目。
type FileEntry struct {
	Name  string `json:"name"`
	Size  int64  `json:"size"`
	IsDir bool   `json:"isDir"`
	Mode  string `json:"mode"`
	Time  string `json:"time"`
}

// ListFiles 列出远程目录内容。
func (h *Hub) ListFiles(serverID, dir string) ([]FileEntry, error) {
	cfg := h.ReadServerSSH(serverID)
	if cfg == nil {
		return nil, fmt.Errorf("该主机未配置 SSH 凭据")
	}
	if dir == "" {
		dir = "/"
	}
	args, keyFile, askpass := h.buildArgs(cfg)
	defer h.cleanupKey(keyFile)

	cmd := exec.Command("ssh", append(args, cfg.User+"@"+cfg.Host, "ls -la --time-style=long-iso "+shellQuote(dir))...)
	applyPasswordAuth(cmd, cfg.Password, askpass)
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("列出目录失败")
	}
	return ParseLS(string(out)), nil
}

// shellQuote 转义路径（单引号包裹，内部单引号转义）。
func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// ParseLS 解析 ls -la 输出（与 Node 版 parseLS 行为一致）。
func ParseLS(text string) []FileEntry {
	out := []FileEntry{}
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimRight(line, "\r")
		if strings.TrimSpace(line) == "" || strings.HasPrefix(line, "total ") {
			continue
		}
		// 形如：drwxr-xr-x 1 root root 4096 2024-12-14 10:00 name
		fields := strings.Fields(line)
		if len(fields) < 6 {
			continue
		}
		perm := fields[0]
		// 跳过 . 与 ..
		name := fields[len(fields)-1]
		if name == "." || name == ".." {
			continue
		}
		size := int64(0)
		for _, f := range fields {
			if n, err := parseInt64(f); err == nil {
				size = n
				break
			}
		}
		e := FileEntry{Name: name, Size: size, IsDir: strings.HasPrefix(perm, "d"), Mode: perm}
		if len(fields) >= 7 {
			e.Time = fields[len(fields)-3] + " " + fields[len(fields)-2]
		}
		out = append(out, e)
	}
	return out
}

func parseInt64(s string) (int64, error) {
	return strconv.ParseInt(s, 10, 64)
}

// randomHex 生成随机十六进制串。
func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return strconv.FormatInt(time.Now().UnixNano(), 16)
	}
	return hex.EncodeToString(b)
}

// Mkdir 在远程主机创建目录。
func (h *Hub) Mkdir(serverID, dir string) error {
	cfg := h.ReadServerSSH(serverID)
	if cfg == nil {
		return fmt.Errorf("该主机未配置 SSH 凭据")
	}
	args, keyFile, askpass := h.buildArgs(cfg)
	defer h.cleanupKey(keyFile)

	cmd := exec.Command("ssh", append(args, cfg.User+"@"+cfg.Host, "mkdir", "-p", dir)...)
	applyPasswordAuth(cmd, cfg.Password, askpass)
	var stderr strings.Builder
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = "mkdir 失败"
		}
		return fmt.Errorf("%s", msg)
	}
	return nil
}

// Download 把远程文件下载到本地目录，返回本地路径与大小。
func (h *Hub) Download(serverID, remotePath string) (string, int64, error) {
	cfg := h.ReadServerSSH(serverID)
	if cfg == nil {
		return "", 0, fmt.Errorf("该主机未配置 SSH 凭据")
	}
	args, keyFile, askpass := h.buildScpArgs(cfg)
	defer h.cleanupKey(keyFile)

	dir := filepath.Join(h.dataDir, "ssh-downloads")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", 0, err
	}
	local := filepath.Join(dir, randomHex(12)+"-"+filepath.Base(remotePath))
	cmd := exec.Command("scp", append(args, cfg.User+"@"+cfg.Host+":"+remotePath, local)...)
	applyPasswordAuth(cmd, cfg.Password, askpass)
	var stderr strings.Builder
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		_ = os.Remove(local)
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = "scp 失败"
		}
		return "", 0, fmt.Errorf("%s", msg)
	}
	st, err := os.Stat(local)
	if err != nil {
		return "", 0, err
	}
	return local, st.Size(), nil
}

// Upload 把本地文件上传到远程路径。
func (h *Hub) Upload(serverID, localPath, remotePath string) error {
	cfg := h.ReadServerSSH(serverID)
	if cfg == nil {
		return fmt.Errorf("该主机未配置 SSH 凭据")
	}
	args, keyFile, askpass := h.buildScpArgs(cfg)
	defer h.cleanupKey(keyFile)

	cmd := exec.Command("scp", append(args, localPath, cfg.User+"@"+cfg.Host+":"+remotePath)...)
	applyPasswordAuth(cmd, cfg.Password, askpass)
	var stderr strings.Builder
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = "scp 上传失败"
		}
		return fmt.Errorf("%s", msg)
	}
	return nil
}

// Stats 返回通道统计。
func (h *Hub) Stats() map[string]any {
	return map[string]any{"tickets": 0, "sessions": 0}
}
