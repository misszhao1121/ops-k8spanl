package main

import (
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// frontendDir 是前端资源目录（部署目录下的 public/）。
var frontendDir string

// safeAssetPattern 限制可访问的资源路径。
var safeAssetPattern = regexp.MustCompile(`^/[a-zA-Z0-9._/-]+$`)

// initFrontend 定位前端目录。
func initFrontend(dir string) {
	candidates := []string{
		filepath.Join(dir, "public"),
		filepath.Join(dir, "web", "public"),
	}
	for _, c := range candidates {
		if st, err := os.Stat(filepath.Join(c, "index.html")); err == nil && !st.IsDir() {
			frontendDir = c
			return
		}
	}
	// 兜底：源码仓库的 public 目录
	for _, c := range []string{
		"E:/industai/worker_space/gx-k8s-build/public",
		"E:/industai/worker_space/ops-k8spanl-publish/public",
	} {
		if st, err := os.Stat(filepath.Join(c, "index.html")); err == nil && !st.IsDir() {
			frontendDir = c
			return
		}
	}
	frontendDir = filepath.Join(dir, "public")
}

// contentType 返回带 charset 的内容类型。
func contentType(ext string) string {
	switch strings.ToLower(ext) {
	case ".html", ".htm":
		return "text/html; charset=utf-8"
	case ".js", ".mjs":
		return "application/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".json":
		return "application/json; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".ico":
		return "image/x-icon"
	case ".woff":
		return "font/woff"
	case ".woff2":
		return "font/woff2"
	case ".ttf":
		return "font/ttf"
	case ".txt", ".md":
		return "text/plain; charset=utf-8"
	case ".webmanifest":
		return "application/manifest+json"
	default:
		return "application/octet-stream"
	}
}

// StaticHandler 提供前端静态资源（与 Node 版 staticFile 行为一致）。
func StaticHandler(w http.ResponseWriter, req *http.Request) {
	asset := req.URL.Path
	if asset == "/" {
		asset = "/index.html"
	}
	if !safeAssetPattern.MatchString(asset) || strings.Contains(asset, "..") {
		httpapiFail(w, 404, "Not found")
		return
	}
	file := filepath.Clean(filepath.Join(frontendDir, filepath.FromSlash(asset)))
	// 目录穿越防护
	root, err := filepath.Abs(frontendDir)
	if err != nil {
		httpapiFail(w, 404, "Not found")
		return
	}
	abs, err := filepath.Abs(file)
	if err != nil || !strings.HasPrefix(abs, root+string(os.PathSeparator)) {
		httpapiFail(w, 404, "Not found")
		return
	}
	st, err := os.Stat(abs)
	if err != nil || st.IsDir() {
		httpapiFail(w, 404, "页面不存在")
		return
	}
	ext := filepath.Ext(abs)
	ct := contentType(ext)
	if ct == "application/octet-stream" {
		if t := mime.TypeByExtension(ext); t != "" {
			ct = t
		}
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	f, err := os.Open(abs)
	if err != nil {
		httpapiFail(w, 404, "页面不存在")
		return
	}
	defer f.Close()
	w.WriteHeader(200)
	_, _ = io.Copy(w, f)
}

// httpapiFail 输出错误响应（静态资源路径复用）。
func httpapiFail(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_, _ = w.Write([]byte(`{"error":"` + msg + `"}`))
}
