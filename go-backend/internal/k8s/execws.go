package k8s

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gorilla/websocket"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/tools/remotecommand"
)

// execUpgrader 是 exec WebSocket 的升级器。
// 子协议 v4.channel.k8s.io 与 Node 版前端保持一致。
// 注意：即使客户端未声明子协议也要回一个 —— Kubernetes 的
// v4.channel.k8s.io 协议要求服务端确认该子协议，否则 apiserver
// 会拒绝 WebSocket 升级。
var execUpgrader = websocket.Upgrader{
	Subprotocols: []string{"v4.channel.k8s.io"},
	CheckOrigin:  func(r *http.Request) bool { return true },
}

// HandleExecWebSocket 处理 /api/k8s/exec?t=<token> 的 WebSocket 升级。
//
// 协议与 Node 版一致：v4.channel.k8s.io
//   - 客户端 → 服务端：0x01 stdin 数据、0x02 终端尺寸调整
//   - 服务端 → 客户端：0x01 stdout 数据、0x02 stderr 数据、0x03 状态更新
func (m *Client) HandleExecWebSocket(w http.ResponseWriter, req *http.Request, ticket *ExecTicket) {
	if ticket == nil {
		http.Error(w, "invalid or expired ticket", http.StatusUnauthorized)
		return
	}
	cluster := m.store.Find(ticket.ClusterID)
	if cluster == nil {
		http.Error(w, "cluster not found", http.StatusNotFound)
		return
	}
	conn, err := execUpgrader.Upgrade(w, req, nil)
	if err != nil {
		return
	}
	defer conn.Close()

	// 节点模式：会话结束后删除一次性调试 Pod（失败静默，另有孤儿清扫兜底）
	if ticket.Type == "node" && ticket.NodeDebug != nil {
		defer m.DeleteNodeDebugPod(*cluster, ticket.NodeDebug.Namespace, ticket.NodeDebug.Name)
	}

	cs, err := m.ClientSet(*cluster, cluster.Context)
	if err != nil {
		_ = conn.WriteMessage(websocket.TextMessage, []byte("无法连接集群："+err.Error()))
		return
	}
	ns := ticket.Namespace
	if ns == "" {
		ns = "default"
	}
	req2 := cs.CoreV1().RESTClient().Post().
		Resource("pods").
		Name(ticket.Pod).
		Namespace(ns).
		SubResource("exec").
		VersionedParams(&corev1.PodExecOptions{
			Container: ticket.Container,
			Command:   ticket.Command,
			Stdin:     true,
			Stdout:    true,
			Stderr:    true,
			TTY:       ticket.TTY,
		}, scheme.ParameterCodec)

	restCfg, err := m.restConfigFor(*cluster, cluster.Context)
	if err != nil {
		_ = conn.WriteMessage(websocket.TextMessage, []byte("无法连接集群："+err.Error()))
		return
	}
	// 服务端代理执行：用 SPDY executor 连 apiserver，
	// 浏览器侧的 WebSocket 由本进程做协议转换
	spdyExec, err := remotecommand.NewSPDYExecutor(restCfg, "POST", req2.URL())
	if err != nil {
		_ = conn.WriteMessage(websocket.TextMessage, []byte("创建执行器失败："+err.Error()))
		return
	}
	webExec := spdyExec

	// stdin 通道：把 WebSocket 二进制帧转成 stdin 数据
	stdinR, stdinW := io.Pipe()
	// stdout/stderr 通道
	stdoutR, stdoutW := io.Pipe()
	stderrR, stderrW := io.Pipe()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// 终端尺寸队列（初始尺寸 + 后续 resize 帧）
	sizeCh := make(chan remotecommand.TerminalSize, 4)
	sizeCh <- remotecommand.TerminalSize{Width: uint16(ticket.Cols), Height: uint16(ticket.Rows)}

	go func() {
		defer stdinW.Close()
		// 客户端断开（ReadMessage 报错）时必须取消 exec 上下文：
		// 否则交互式 shell 收到 stdin EOF 也不一定退出，StreamWithContext
		// 会一直阻塞，defer 的调试 Pod 清理（节点模式）永远执行不到。
		defer cancel()
		for {
			msgType, data, err := conn.ReadMessage()
			if err != nil {
				return
			}
			switch msgType {
			case websocket.BinaryMessage, websocket.TextMessage:
				// v4.channel.k8s.io：第 1 字节是通道号（0=stdin）
				if len(data) == 0 {
					continue
				}
				switch data[0] {
				case 0: // stdin
					if _, err := stdinW.Write(data[1:]); err != nil {
						return
					}
				case 4: // 终端尺寸调整：{"Cols":100,"Rows":28}
					var size struct {
						Cols int `json:"Cols"`
						Rows int `json:"Rows"`
					}
					if json.Unmarshal(data[1:], &size) == nil && size.Cols > 0 && size.Rows > 0 {
						select {
						case sizeCh <- remotecommand.TerminalSize{Width: uint16(size.Cols), Height: uint16(size.Rows)}:
						default: // 队列满时丢弃旧尺寸，避免阻塞输入
						}
					}
				}
			}
		}
	}()

	go func() {
		buf := make([]byte, 32*1024)
		for {
			n, err := stdoutR.Read(buf)
			if n > 0 {
				frame := append([]byte{1}, buf[:n]...) // 通道 1 = stdout
				_ = conn.WriteMessage(websocket.BinaryMessage, frame)
			}
			if err != nil {
				return
			}
		}
	}()
	go func() {
		buf := make([]byte, 32*1024)
		for {
			n, err := stderrR.Read(buf)
			if n > 0 {
				frame := append([]byte{2}, buf[:n]...) // 通道 2 = stderr
				_ = conn.WriteMessage(websocket.BinaryMessage, frame)
			}
			if err != nil {
				return
			}
		}
	}()

	execErr := webExec.StreamWithContext(ctx, remotecommand.StreamOptions{
		Stdin:             stdinR,
		Stdout:            stdoutW,
		Stderr:            stderrW,
		Tty:               ticket.TTY,
		TerminalSizeQueue: newSizeQueue(sizeCh),
	})
	_ = stdoutW.Close()
	_ = stderrW.Close()
	if execErr != nil {
		msg := fmt.Sprintf("\r\n[会话结束] %v\r\n", execErr)
		_ = conn.WriteMessage(websocket.BinaryMessage, append([]byte{1}, []byte(msg)...))
	}
	time.Sleep(50 * time.Millisecond)
}

// trimShell 去掉 shell 路径中的空白。
func trimShell(s string) string { return strings.TrimSpace(s) }
