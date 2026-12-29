package main

import (
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/guanxing/ops/internal/agent"
	"github.com/guanxing/ops/internal/sshhub"
)

var sshHub *sshhub.Hub

// initSSHHub 初始化 SSH 通道。
func initSSHHub() {
	sshHub = sshhub.New(cfg.DataDir, func() []map[string]any {
		d.Lock()
		defer d.Unlock()
		return toMaps(d.Servers)
	})
}

// sshDownload 是一条临时下载令牌（对应 Node 版 dlMap，5 分钟有效）。
type sshDownload struct {
	Path     string
	Filename string
	Size     int64
	Expires  time.Time
}

// sshDownloadTokens 保存下载令牌并自动清理过期项。
type sshDownloadTokens struct {
	mu sync.Mutex
	m  map[string]sshDownload
}

var downloadTokenStore = &sshDownloadTokens{m: map[string]sshDownload{}}

func (t *sshDownloadTokens) set(id string, rec sshDownload) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := time.Now()
	for k, v := range t.m {
		if now.After(v.Expires) {
			delete(t.m, k)
		}
	}
	t.m[id] = rec
}

func (t *sshDownloadTokens) get(id string) *sshDownload {
	t.mu.Lock()
	defer t.mu.Unlock()
	rec, ok := t.m[id]
	if !ok {
		return nil
	}
	if time.Now().After(rec.Expires) {
		delete(t.m, id)
		return nil
	}
	out := rec
	return &out
}

// registerSSHRoutes 注册 SSH 相关路由。
func registerSSHRoutes(r *httpapiRouter) {
	// 一次性终端票据（与 Node 版 /api/ssh/ticket 一致）
	r.Perm("platform:servers-read").POST("/api/ssh/ticket", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		serverID := trim(body["serverId"], 64)
		if serverID == "" {
			return nil, badRequest("缺少 serverId")
		}
		if sshHub.ReadServerSSH(serverID) == nil {
			return nil, httpapiErr(403, "该主机未配置 SSH 凭据")
		}
		userID := "admin"
		if u := auth.CurrentUser(c.Request); u != nil {
			userID = u.Username
		}
		ticket := sshhub.IssueTicket(serverID, userID)
		return map[string]any{"ok": true, "ticket": ticket}, nil
	})

	r.GET("/api/ssh/stats", func(c *ctxT) (any, error) {
		return sshHub.Stats(), nil
	})

	r.GET("/api/ssh/info", func(c *ctxT) (any, error) {
		serverID := trim(c.Request.URL.Query().Get("serverId"), 64)
		cfg := sshHub.ReadServerSSH(serverID)
		if cfg == nil {
			return map[string]any{"configured": false, "serverId": serverID}, nil
		}
		return map[string]any{
			"configured":  true,
			"serverId":    serverID,
			"host":        cfg.Host,
			"port":        cfg.Port,
			"user":        cfg.User,
			"hasPassword": cfg.Password != "",
			"hasKey":      cfg.KeyID != "" || cfg.KeyPath != "",
			"keys":        sshHub.ListKeys(),
		}, nil
	})

	r.GET("/api/ssh/files", func(c *ctxT) (any, error) {
		q := c.Request.URL.Query()
		serverID := trim(q.Get("serverId"), 64)
		dir := trim(q.Get("dir"), 500)
		if dir == "" {
			dir = "/"
		}
		entries, err := sshHub.ListFiles(serverID, dir)
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		return map[string]any{"serverId": serverID, "dir": dir, "entries": entries}, nil
	})

	r.Perm("platform:servers-write").POST("/api/ssh/mkdir", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		serverID := trim(body["serverId"], 64)
		dir := trim(body["dir"], 500)
		if serverID == "" || dir == "" {
			return nil, badRequest("缺少 serverId 或 dir")
		}
		if err := sshHub.Mkdir(serverID, dir); err != nil {
			auditSSH(c.Request, "SSH 创建目录", serverID, dir, true)
			return nil, httpapiErr(502, err.Error())
		}
		logPlatform("ssh", fmt.Sprintf("远程创建目录 %s", dir))
		auditSSH(c.Request, "SSH 创建目录", serverID, dir, false)
		return map[string]any{"ok": true}, nil
	})

	r.Perm("platform:servers-write").POST("/api/ssh/exec", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		serverID := trim(body["serverId"], 64)
		command := trim(body["command"], 2000)
		if serverID == "" || command == "" {
			return nil, badRequest("缺少 serverId 或 command")
		}
		if agent.IsBlocked(command) {
			return nil, httpapiErr(403, "该命令被安全策略拒绝")
		}
		timeout := 30 * time.Second
		if v, ok := body["timeoutMs"].(float64); ok && v > 0 {
			timeout = time.Duration(v) * time.Millisecond
		}
		res, err := sshHub.Exec(serverID, command, timeout)
		if err != nil {
			auditSSH(c.Request, "SSH 执行命令", serverID, command, true)
			return nil, httpapiErr(502, err.Error())
		}
		logPlatform("ssh", fmt.Sprintf("远程执行命令（%s）：%s", serverID, command))
		auditSSH(c.Request, "SSH 执行命令", serverID, command, false)
		return map[string]any{"ok": true, "result": res}, nil
	})

	r.Perm("platform:servers-write").POST("/api/ssh/download", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		serverID := trim(body["serverId"], 64)
		remotePath := trim(body["path"], 1000)
		if serverID == "" || remotePath == "" {
			return nil, badRequest("缺少 serverId 或 path")
		}
		local, size, err := sshHub.Download(serverID, remotePath)
		if err != nil {
			auditSSH(c.Request, "SSH 下载文件", serverID, remotePath, true)
			return nil, httpapiErr(502, err.Error())
		}
		auditSSH(c.Request, "SSH 下载文件", serverID, remotePath, false)
		// 返回临时下载链接（5 分钟有效），避免把二进制塞进 JSON，
		// 与前端期望的 blobUrl 协议一致（Node 版同此设计）。
		dlID := makeID("dl")
		downloadTokenStore.set(dlID, sshDownload{Path: local, Filename: filepath.Base(remotePath), Size: size, Expires: time.Now().Add(5 * time.Minute)})
		return map[string]any{
			"ok": true, "blobUrl": "/api/ssh/dl/" + dlID, "size": size,
		}, nil
	})

	r.GET("/api/ssh/dl/:id", func(c *ctxT) (any, error) {
		dlID := trim(c.Params["id"], 120)
		rec := downloadTokenStore.get(dlID)
		if rec == nil {
			return nil, notFound("下载链接已过期或不存在")
		}
		if _, err := os.Stat(rec.Path); err != nil {
			return nil, notFound("文件不存在")
		}
		w := c.Writer
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", "attachment; filename=\""+rec.Filename+"\"")
		w.Header().Set("Cache-Control", "no-store")
		// 头先设好，正文与状态码交给 ServeFile（含 If-Modified 等标准处理）
		http.ServeFile(w, c.Request, rec.Path)
		return nil, nil
	})

	r.Perm("platform:servers-write").POST("/api/ssh/upload", func(c *ctxT) (any, error) {
		// 前端以 multipart FormData 上传（serverId / dir / file），
		// 与 Node 版 /api/ssh/upload 协议一致：先落临时文件，再 scp 到远端。
		serverID, localPath, remotePath, err := parseUploadMultipart(c)
		if err != nil {
			return nil, err
		}
		defer os.Remove(localPath)
		if err := sshHub.Upload(serverID, localPath, remotePath); err != nil {
			auditSSH(c.Request, "SSH 上传文件", serverID, remotePath, true)
			return nil, httpapiErr(502, err.Error())
		}
		logPlatform("ssh", fmt.Sprintf("上传文件到 %s:%s", serverID, remotePath))
		auditSSH(c.Request, "SSH 上传文件", serverID, remotePath, false)
		return map[string]any{"ok": true}, nil
	})
}

// parseUploadMultipart 解析 multipart 表单（前端 ssh-ui.js 的上传协议：
// serverId / dir / file）。文件落临时目录后返回本地路径，供 scp 上传。
func parseUploadMultipart(c *ctxT) (serverID, localPath, remotePath string, err error) {
	if err := c.Request.ParseMultipartForm(16 << 20); err != nil {
		return "", "", "", badRequest("表单解析失败")
	}
	serverID = trim(c.Request.FormValue("serverId"), 64)
	remotePath = trim(c.Request.FormValue("dir"), 2000)
	if serverID == "" || remotePath == "" {
		return "", "", "", badRequest("缺少 serverId 或 dir")
	}
	f, header, ferr := c.Request.FormFile("file")
	if ferr != nil {
		return "", "", "", badRequest("缺少上传文件")
	}
	defer f.Close()
	// 文件名剥离路径部分，防止 ../ 注入
	name := path.Base(strings.ReplaceAll(header.Filename, "\\", "/"))
	if name == "." || name == "/" || name == "" {
		return "", "", "", badRequest("文件名无效")
	}
	dir := filepath.Join(cfg.DataDir, ".ssh-uploads")
	if mkErr := os.MkdirAll(dir, 0o755); mkErr != nil {
		return "", "", "", httpapiErr(500, "无法创建临时目录："+mkErr.Error())
	}
	tmp, mkErr := os.CreateTemp(dir, "upload-*.tmp")
	if mkErr != nil {
		return "", "", "", httpapiErr(500, "无法创建临时文件："+mkErr.Error())
	}
	localPath = tmp.Name()
	defer tmp.Close()
	if _, cpErr := io.Copy(tmp, f); cpErr != nil {
		_ = os.Remove(localPath)
		return "", "", "", badRequest("读取上传文件失败")
	}
	if strings.HasSuffix(remotePath, "/") {
		remotePath = remotePath + name
	} else {
		remotePath = remotePath + "/" + name
	}
	return serverID, localPath, remotePath, nil
}
