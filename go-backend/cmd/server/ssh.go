package main

import (
	"fmt"
	"os"
	"path/filepath"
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

// registerSSHRoutes 注册 SSH 相关路由。
func registerSSHRoutes(r *httpapiRouter) {
	// 一次性终端票据（与 Node 版 /api/ssh/ticket 一致）
	r.POST("/api/ssh/ticket", func(c *ctxT) (any, error) {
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
			"configured": true,
			"serverId":   serverID,
			"host":       cfg.Host,
			"port":       cfg.Port,
			"user":       cfg.User,
			"hasPassword": cfg.Password != "",
			"hasKey":     cfg.KeyID != "" || cfg.KeyPath != "",
			"keys":       sshHub.ListKeys(),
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

	r.POST("/api/ssh/mkdir", func(c *ctxT) (any, error) {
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
			return nil, httpapiErr(502, err.Error())
		}
		logPlatform("ssh", fmt.Sprintf("远程创建目录 %s", dir))
		return map[string]any{"ok": true}, nil
	})

	r.POST("/api/ssh/exec", func(c *ctxT) (any, error) {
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
			return nil, httpapiErr(502, err.Error())
		}
		logPlatform("ssh", fmt.Sprintf("远程执行命令（%s）：%s", serverID, command))
		return map[string]any{"ok": true, "result": res}, nil
	})

	r.POST("/api/ssh/download", func(c *ctxT) (any, error) {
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
			return nil, httpapiErr(502, err.Error())
		}
		return map[string]any{
			"ok": true, "path": local, "size": size,
			"filename": filepath.Base(remotePath),
		}, nil
	})

	r.POST("/api/ssh/upload", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		serverID := trim(body["serverId"], 64)
		localPath := trim(body["localPath"], 1000)
		remotePath := trim(body["path"], 1000)
		if serverID == "" || localPath == "" || remotePath == "" {
			return nil, badRequest("缺少 serverId、localPath 或 path")
		}
		if _, err := os.Stat(localPath); err != nil {
			return nil, badRequest("本地文件不存在")
		}
		if err := sshHub.Upload(serverID, localPath, remotePath); err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		logPlatform("ssh", fmt.Sprintf("上传文件到 %s:%s", serverID, remotePath))
		return map[string]any{"ok": true}, nil
	})
}
