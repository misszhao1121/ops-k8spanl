package k8s

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/remotecommand"
)

// ShellCandidates 是允许的 shell（与 Node 版 SHELL_CANDIDATES 一致）。
var ShellCandidates = [][]string{
	{"/bin/sh"},
	{"/bin/bash"},
	{"/bin/zsh"},
	{"/busybox", "sh"},
}

// ExecTicket 是一次终端会话的票据。
type ExecTicket struct {
	Token     string
	ClusterID string
	Type      string // pod / node
	Namespace string
	Pod       string
	Container string
	Shell     string
	Command   []string
	TTY       bool
	Cols      int
	Rows      int
	NodeName  string
	CreatedAt time.Time

	// NodeDebug 是节点模式下已就绪的调试 Pod（pod 模式为 nil）。
	// 会话结束（WebSocket 关闭）后需调用 DeleteNodeDebugPod 清理。
	NodeDebug *NodeDebugPod
}

// ExecHub 管理 exec 票据与 WebSocket 升级。
type ExecHub struct {
	mu      sync.Mutex
	tickets map[string]*ExecTicket
	ttl     time.Duration
	// client 用于节点模式下创建调试 Pod
	client *Client
}

// NewExecHub 创建 exec 票据管理器。
func NewExecHub() *ExecHub {
	return &ExecHub{tickets: map[string]*ExecTicket{}, ttl: 5 * time.Minute}
}

// NewExecHubWithClient 创建带集群客户端的票据管理器（支持节点终端）。
func NewExecHubWithClient(client *Client) *ExecHub {
	return &ExecHub{tickets: map[string]*ExecTicket{}, ttl: 5 * time.Minute, client: client}
}

// prepareNodeDebugPod 为节点模式创建调试 Pod。
func (h *ExecHub) prepareNodeDebugPod(cluster Cluster, nodeName string, cfg NodeDebugConfig) (*NodeDebugPod, error) {
	if h.client == nil {
		return nil, fmt.Errorf("节点终端未启用（服务端未初始化集群客户端）")
	}
	return h.client.EnsureNodeDebugPod(cluster, nodeName, cfg)
}

// Issue 签发 exec 票据。
// 节点模式（kind=node）会先创建一次性特权调试 Pod 并等待就绪（可能数十秒），
// 成功后 ticket.NodeDebug 记录该 Pod，WebSocket 侧 exec 进调试容器再 chroot /host。
func (h *ExecHub) Issue(cluster Cluster, kind, namespace, pod, container, shell, nodeName string, tty bool, cols, rows int, nodeCfg NodeDebugConfig) (*ExecTicket, error) {
	if cols < 20 {
		cols = 20
	}
	if cols > 500 {
		cols = 500
	}
	if rows < 8 {
		rows = 8
	}
	if rows > 200 {
		rows = 200
	}
	shell = strings.TrimSpace(shell)
	if shell == "" {
		shell = "/bin/sh"
	}
	var command []string
	found := false
	for _, cand := range ShellCandidates {
		if cand[0] == shell {
			command = cand
			found = true
			break
		}
	}
	if !found {
		allowed := []string{}
		for _, c := range ShellCandidates {
			allowed = append(allowed, c[0])
		}
		return nil, fmt.Errorf("不允许的 shell：%s（仅支持 %s）", shell, strings.Join(allowed, " / "))
	}
	b := make([]byte, 24)
	_, _ = rand.Read(b)
	token := hex.EncodeToString(b)
	ticket := &ExecTicket{
		Token: token, ClusterID: cluster.ID, Type: kind,
		Namespace: namespace, Pod: pod, Container: container,
		Shell: shell, Command: command, TTY: tty,
		Cols: cols, Rows: rows, NodeName: nodeName,
		CreatedAt: time.Now(),
	}

	// 节点模式：创建调试 Pod 并等待就绪，把 Pod 信息写进票据
	if kind == "node" {
		if nodeName == "" {
			return nil, fmt.Errorf("缺少节点名称")
		}
		// 节点模式下 exec 的目标是调试容器，命令改为 chroot 到宿主机
		debugPod, err := h.prepareNodeDebugPod(cluster, nodeName, nodeCfg)
		if err != nil {
			return nil, err
		}
		ticket.NodeDebug = debugPod
		ticket.Namespace = debugPod.Namespace
		ticket.Pod = debugPod.Name
		ticket.Container = nodeDebugContainer
		ticket.Command = ChrootCommand(shell)
	}

	h.mu.Lock()
	h.tickets[token] = ticket
	// 清理过期票据
	for k, v := range h.tickets {
		if time.Since(v.CreatedAt) > h.ttl {
			delete(h.tickets, k)
		}
	}
	if len(h.tickets) > 200 {
		for k, v := range h.tickets {
			if time.Since(v.CreatedAt) > h.ttl {
				delete(h.tickets, k)
			}
		}
	}
	h.mu.Unlock()
	return ticket, nil
}

// Take 取出并删除票据（一次性使用）。
func (h *ExecHub) Take(token string) *ExecTicket {
	h.mu.Lock()
	defer h.mu.Unlock()
	t, ok := h.tickets[token]
	if !ok {
		return nil
	}
	if time.Since(t.CreatedAt) > h.ttl {
		delete(h.tickets, token)
		return nil
	}
	delete(h.tickets, token)
	return t
}

// ExecStream 执行容器内命令并把输入输出接到流上（Pod 模式）。
func (m *Client) ExecStream(cluster Cluster, ticket *ExecTicket, stdin io.Reader, stdout, stderr io.Writer, resize <-chan remotecommand.TerminalSize) error {
	cs, err := m.ClientSet(cluster, cluster.Context)
	if err != nil {
		return err
	}
	ns := ticket.Namespace
	if ns == "" {
		ns = "default"
	}
	req := cs.CoreV1().RESTClient().Post().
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

	restCfg, err := m.restConfigForSync(cluster)
	if err != nil {
		return err
	}
	executor, err := remotecommand.NewSPDYExecutor(restCfg, "POST", req.URL())
	if err != nil {
		return fmt.Errorf("创建执行器失败：%w", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	err = executor.StreamWithContext(ctx, remotecommand.StreamOptions{
		Stdin:             stdin,
		Stdout:            stdout,
		Stderr:            stderr,
		Tty:               ticket.TTY,
		TerminalSizeQueue: newSizeQueue(resize),
	})
	if err != nil {
		return fmt.Errorf("执行失败：%w", err)
	}
	return nil
}

// sizeQueue 把 <-chan TerminalSize 适配成 remotecommand.TerminalSizeQueue。
type sizeQueue struct {
	ch <-chan remotecommand.TerminalSize
}

func newSizeQueue(ch <-chan remotecommand.TerminalSize) remotecommand.TerminalSizeQueue {
	return &sizeQueue{ch: ch}
}

func (q *sizeQueue) Next() *remotecommand.TerminalSize {
	size, ok := <-q.ch
	if !ok {
		return nil
	}
	return &size
}

// restConfigForSync 返回 REST 配置（供 exec 使用）。
func (m *Client) restConfigForSync(cluster Cluster) (*rest.Config, error) {
	return m.restConfigFor(cluster, cluster.Context)
}

// runtime 引用（保持 import）
var _ = runtime.Object(nil)

// metav1 引用（保持 import）
var _ = metav1.ListOptions{}
