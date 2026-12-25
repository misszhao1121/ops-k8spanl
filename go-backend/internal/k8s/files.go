package k8s

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/tools/remotecommand"
)

// ExecCapture 在容器内执行命令并捕获输出。
func (m *Client) ExecCapture(cluster Cluster, namespace, pod, container string, command []string, timeout time.Duration) (string, string, error) {
	if namespace == "" {
		namespace = "default"
	}
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	cs, err := m.ClientSet(cluster, cluster.Context)
	if err != nil {
		return "", "", err
	}
	req := cs.CoreV1().RESTClient().Post().
		Resource("pods").
		Name(pod).
		Namespace(namespace).
		SubResource("exec").
		VersionedParams(&corev1.PodExecOptions{
			Container: container,
			Command:   command,
			Stdout:    true,
			Stderr:    true,
		}, scheme.ParameterCodec)

	restCfg, err := m.restConfigFor(cluster, cluster.Context)
	if err != nil {
		return "", "", err
	}
	executor, err := remotecommand.NewSPDYExecutor(restCfg, "POST", req.URL())
	if err != nil {
		return "", "", fmt.Errorf("创建执行器失败：%w", err)
	}
	var stdout, stderr bytes.Buffer
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	err = executor.StreamWithContext(ctx, remotecommand.StreamOptions{
		Stdout: &stdout,
		Stderr: &stderr,
		Tty:    false,
	})
	if err != nil {
		return stdout.String(), stderr.String(), fmt.Errorf("执行失败：%w", err)
	}
	return stdout.String(), stderr.String(), nil
}

// shQuote 单引号安全包裹路径（与 Node 版 shq 一致）。
func shQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// SafeContainerPath 校验并归一化容器内绝对路径（与 Node 版 safeContainerPath 一致）。
func SafeContainerPath(raw string) (string, error) {
	if !strings.HasPrefix(raw, "/") {
		return "", fmt.Errorf("路径必须是容器内的绝对路径（以 / 开头）")
	}
	for _, r := range raw {
		if r < 0x20 || r == 0x7f {
			return "", fmt.Errorf("路径包含非法字符")
		}
	}
	parts := []string{}
	for _, seg := range strings.Split(raw, "/") {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			if len(parts) > 0 {
				parts = parts[:len(parts)-1]
			}
			continue
		}
		parts = append(parts, seg)
	}
	return "/" + strings.Join(parts, "/"), nil
}

// FileEntry 是容器内的一个文件/目录。
type FileEntry struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	Kind  string `json:"kind"`
	Size  int64  `json:"size"`
	MTime any    `json:"mtime"`
	Mode  string `json:"mode"`
}

// ListContainerFiles 列出容器内目录内容（与 Node 版 /files 一致）。
func (m *Client) ListContainerFiles(cluster Cluster, namespace, pod, container, dir string) ([]FileEntry, error) {
	if namespace == "" {
		namespace = "default"
	}
	safeDir, err := SafeContainerPath(dir)
	if err != nil {
		return nil, err
	}
	// ls -1ap：目录带尾斜杠
	script := fmt.Sprintf("ls -1ap %s 2>/dev/null; exit 0", shQuote(safeDir))
	stdout, stderr, err := m.ExecCapture(cluster, namespace, pod, container, []string{"/bin/sh", "-c", script}, 15*time.Second)
	if err != nil {
		return nil, fmt.Errorf("容器内命令执行失败：%v", err)
	}
	if strings.Contains(stderr, "No such file") || strings.Contains(stderr, "not found") {
		return nil, fmt.Errorf("目录不存在：%s", safeDir)
	}
	names := []string{}
	for _, s := range strings.Split(stdout, "\n") {
		s = strings.TrimSpace(s)
		if s == "" || s == "./" || s == "../" {
			continue
		}
		names = append(names, s)
	}
	// 逐项 stat
	quoted := make([]string, 0, len(names))
	for _, n := range names {
		full := safeDir
		if safeDir == "/" {
			full = "/" + n
		} else {
			full = strings.TrimRight(safeDir, "/") + "/" + n
		}
		quoted = append(quoted, shQuote(full))
	}
	statMap := map[string]FileEntry{}
	if len(quoted) > 0 {
		statScript := fmt.Sprintf("for f in %s; do stat -c '%%F|%%s|%%Y|%%A|%%n' \"$f\" 2>/dev/null || echo \"unknown|0|0||$f\"; done; exit 0", strings.Join(quoted, " "))
		if sOut, _, err := m.ExecCapture(cluster, namespace, pod, container, []string{"/bin/sh", "-c", statScript}, 25*time.Second); err == nil {
			for _, line := range strings.Split(sOut, "\n") {
				parts := strings.Split(line, "|")
				if len(parts) < 5 {
					continue
				}
				kindStr := strings.ToLower(parts[0])
				kind := "other"
				switch {
				case strings.Contains(kindStr, "directory"):
					kind = "dir"
				case strings.Contains(kindStr, "link"):
					kind = "symlink"
				case strings.Contains(kindStr, "regular"):
					kind = "file"
				}
				var size int64
				fmt.Sscanf(parts[1], "%d", &size)
				var mtimeSec int64
				fmt.Sscanf(parts[2], "%d", &mtimeSec)
				var mtime any
				if mtimeSec > 0 {
					mtime = time.Unix(mtimeSec, 0).UTC().Format(time.RFC3339)
				}
				key := strings.TrimRight(strings.Join(parts[4:], "|"), "/")
				statMap[key] = FileEntry{
					Kind: kind, Size: size, MTime: mtime, Mode: parts[3],
				}
			}
		}
	}
	rows := []FileEntry{}
	for _, name := range names {
		isDir := strings.HasSuffix(name, "/")
		bare := strings.TrimSuffix(name, "/")
		fullPath := "/" + bare
		if safeDir != "/" {
			fullPath = strings.TrimRight(safeDir, "/") + "/" + bare
		}
		st, ok := statMap[bare]
		if !ok {
			st, ok = statMap[fullPath]
		}
		if !ok {
			kind := "file"
			if isDir {
				kind = "dir"
			}
			st = FileEntry{Kind: kind}
		}
		if isDir {
			st.Kind = "dir"
		}
		rows = append(rows, FileEntry{
			Name: bare, Path: fullPath, Kind: st.Kind,
			Size: st.Size, MTime: st.MTime, Mode: st.Mode,
		})
	}
	// 目录优先、名称排序
	for i := 0; i < len(rows); i++ {
		for j := i + 1; j < len(rows); j++ {
			a, b := rows[i], rows[j]
			ad, bd := a.Kind == "dir", b.Kind == "dir"
			if (bd && !ad) || (ad == bd && b.Name < a.Name) {
				rows[i], rows[j] = rows[j], rows[i]
			}
		}
	}
	return rows, nil
}

// ReadContainerFile 读取容器内文件内容（base64 编码返回，二进制安全）。
func (m *Client) ReadContainerFile(cluster Cluster, namespace, pod, container, path string) (string, int64, error) {
	safePath, err := SafeContainerPath(path)
	if err != nil {
		return "", 0, err
	}
	script := fmt.Sprintf("base64 %s 2>/dev/null || base64 -w0 %s 2>/dev/null; exit 0", shQuote(safePath), shQuote(safePath))
	stdout, stderr, err := m.ExecCapture(cluster, namespace, pod, container, []string{"/bin/sh", "-c", script}, 25*time.Second)
	if err != nil {
		return "", 0, fmt.Errorf("读取文件失败：%v", err)
	}
	if strings.TrimSpace(stdout) == "" {
		if strings.Contains(stderr, "No such file") {
			return "", 0, fmt.Errorf("文件不存在：%s", safePath)
		}
		return "", 0, fmt.Errorf("读取文件失败")
	}
	enc := strings.Join(strings.Fields(stdout), "")
	data, err := base64.StdEncoding.DecodeString(enc)
	if err != nil {
		return "", 0, fmt.Errorf("解码文件内容失败")
	}
	return base64.StdEncoding.EncodeToString(data), int64(len(data)), nil
}

// WriteContainerFile 写入容器内文件（内容为 base64）。
func (m *Client) WriteContainerFile(cluster Cluster, namespace, pod, container, path, contentB64 string) error {
	safePath, err := SafeContainerPath(path)
	if err != nil {
		return err
	}
	data, err := base64.StdEncoding.DecodeString(strings.TrimSpace(contentB64))
	if err != nil {
		return fmt.Errorf("文件内容不是合法的 base64")
	}
	// 通过 stdin 管道写入，避免命令行长度限制
	script := fmt.Sprintf("cat > %s", shQuote(safePath))
	stdinR, stdinW := io.Pipe()
	var stdout, stderr bytes.Buffer
	go func() {
		_, _ = stdinW.Write(data)
		_ = stdinW.Close()
	}()
	cs, err := m.ClientSet(cluster, cluster.Context)
	if err != nil {
		return err
	}
	req := cs.CoreV1().RESTClient().Post().
		Resource("pods").
		Name(pod).
		Namespace(namespace).
		SubResource("exec").
		VersionedParams(&corev1.PodExecOptions{
			Container: container,
			Command:   []string{"/bin/sh", "-c", script},
			Stdin:     true,
			Stdout:    true,
			Stderr:    true,
		}, scheme.ParameterCodec)
	restCfg, err := m.restConfigFor(cluster, cluster.Context)
	if err != nil {
		return err
	}
	executor, err := remotecommand.NewSPDYExecutor(restCfg, "POST", req.URL())
	if err != nil {
		return fmt.Errorf("创建执行器失败：%w", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	err = executor.StreamWithContext(ctx, remotecommand.StreamOptions{
		Stdin: stdinR, Stdout: &stdout, Stderr: &stderr, Tty: false,
	})
	if err != nil {
		return fmt.Errorf("写入文件失败：%v %s", err, stderr.String())
	}
	return nil
}

// ContainerFileOp 在容器内执行文件操作（mkdir / rm / mv / cp / upload / download）。
func (m *Client) ContainerFileOp(cluster Cluster, namespace, pod, container, op, path, dest string) (map[string]any, error) {
	safePath, err := SafeContainerPath(path)
	if err != nil {
		return nil, err
	}
	var script string
	switch op {
	case "mkdir":
		script = fmt.Sprintf("mkdir -p %s", shQuote(safePath))
	case "rm":
		script = fmt.Sprintf("rm -rf %s", shQuote(safePath))
	case "touch":
		script = fmt.Sprintf("touch %s", shQuote(safePath))
	case "mv", "rename":
		safeDest, err := SafeContainerPath(dest)
		if err != nil {
			return nil, err
		}
		script = fmt.Sprintf("mv %s %s", shQuote(safePath), shQuote(safeDest))
	case "cp", "copy":
		safeDest, err := SafeContainerPath(dest)
		if err != nil {
			return nil, err
		}
		script = fmt.Sprintf("cp -a %s %s", shQuote(safePath), shQuote(safeDest))
	default:
		return nil, fmt.Errorf("不支持的操作：%s", op)
	}
	script += "; exit 0"
	_, stderr, err := m.ExecCapture(cluster, namespace, pod, container, []string{"/bin/sh", "-c", script}, 25*time.Second)
	if err != nil {
		return nil, fmt.Errorf("操作失败：%v", err)
	}
	msg := strings.TrimSpace(stderr)
	if msg != "" {
		return nil, fmt.Errorf("%s", msg)
	}
	return map[string]any{"ok": true, "op": op, "path": safePath, "message": "操作成功"}, nil
}
