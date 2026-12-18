package sshhub

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// 帧通道号（与 Node 版 ssh-channel.js 完全一致）：
//
//	0  = shell stdin（浏览器 → ssh）
//	1  = shell stdout（ssh → 浏览器）
//	2  = stderr
//	4  = 控制（resize 等，JSON）
//	25 = 连接已建立（服务端 → 浏览器）
//	26 = 会话结束
//	27 = 通道异常
const (
	chStdin  = 0
	chStdout = 1
	chStderr = 2
	chCtrl   = 4
	chReady  = 25
	chClose  = 26
	chError  = 27
)

// Ticket 是一次性 SSH 终端票据。
type Ticket struct {
	ID        string
	ServerID  string
	UserID    string
	CreatedAt time.Time
	expires   time.Time
}

// sshticketStore 保存一次性票据。
type ticketStore struct {
	mu      sync.Mutex
	tickets map[string]*Ticket
	ttl     time.Duration
}

func newTicketStore() *ticketStore {
	return &ticketStore{tickets: map[string]*Ticket{}, ttl: 2 * time.Minute}
}

func (s *ticketStore) issue(serverID, userID string) string {
	b := make([]byte, 24)
	_, _ = rand.Read(b)
	id := hex.EncodeToString(b)
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	s.tickets[id] = &Ticket{
		ID: id, ServerID: serverID, UserID: userID,
		CreatedAt: now, expires: now.Add(s.ttl),
	}
	// 清理过期票据
	for k, t := range s.tickets {
		if now.After(t.expires) {
			delete(s.tickets, k)
		}
	}
	return id
}

func (s *ticketStore) consume(id string) *Ticket {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tickets[id]
	if !ok {
		return nil
	}
	delete(s.tickets, id)
	if time.Now().After(t.expires) {
		return nil
	}
	return t
}

var ticketStoreInstance = newTicketStore()

// IssueTicket 签发一次性 SSH 终端票据。
func IssueTicket(serverID, userID string) string {
	return ticketStoreInstance.issue(serverID, userID)
}

// ConsumeTicket 取出并消费票据。
func ConsumeTicket(id string) *Ticket {
	return ticketStoreInstance.consume(id)
}

// sshUpgrader 是 SSH 终端的 WebSocket 升级器（不限定子协议，与 Node 版一致）。
var sshUpgrader = websocket.Upgrader{
	CheckOrigin: func(r *http.Request) bool { return true },
}

// HandleUpgrade 处理 /api/ssh/ws?serverId=...&ticket=... 的 WebSocket 升级。
// 返回 true 表示已处理（无论成功与否）。
func (h *Hub) HandleUpgrade(w http.ResponseWriter, r *http.Request) bool {
	if r.URL.Path != "/api/ssh/ws" {
		return false
	}
	q := r.URL.Query()
	serverID := trim(q.Get("serverId"))
	ticketID := q.Get("ticket")
	t := ConsumeTicket(ticketID)
	if t == nil || t.ServerID != serverID {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return true
	}
	cfg := h.ReadServerSSH(serverID)
	if cfg == nil {
		http.Error(w, "该主机未配置 SSH 凭据，或主机不存在", http.StatusForbidden)
		return true
	}

	conn, err := sshUpgrader.Upgrade(w, r, nil)
	if err != nil {
		return true
	}
	defer conn.Close()

	// 等待前端的首个 resize 控制帧（openSSHTerminal 在 ws open 后立即发送
	// {Cols,Rows}），以网页终端的真实尺寸分配 pty。无 pty 时远端按 80 列
	// 假想宽度排版，网页终端一行 200+ 列，登录横幅与 ls 输出全部错位散架。
	cols, rows := 100, 30
	var pendingInput [][]byte
waitResize:
	for time.Now().Before(time.Now().Add(3 * time.Second)) {
		_ = conn.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		_, data, rerr := conn.ReadMessage()
		if rerr != nil {
			var netErr net.Error
			if errors.As(rerr, &netErr) && netErr.Timeout() {
				continue
			}
			return true // 客户端在等待期间断开
		}
		if len(data) < 1 {
			continue
		}
		switch data[0] {
		case chCtrl:
			var sz struct {
				Cols int `json:"Cols"`
				Rows int `json:"Rows"`
			}
			if json.Unmarshal(data[1:], &sz) == nil {
				if sz.Cols >= 10 && sz.Cols <= 500 {
					cols = sz.Cols
				}
				if sz.Rows >= 4 && sz.Rows <= 200 {
					rows = sz.Rows
				}
				break waitResize
			}
		case chStdin:
			if len(data) > 1 {
				pendingInput = append(pendingInput, data[1:])
			}
		}
	}
	_ = conn.SetReadDeadline(time.Time{})

	// 构建 ssh 参数：-T 替换为 -tt 强制分配 pty，远端 stty 到真实尺寸后
	// exec 登录 shell——输出按真实宽度排版，且有命令回显与提示符。
	args, keyFile, askpass := h.buildArgs(cfg)
	defer h.cleanupKey(keyFile)
	for i, a := range args {
		if a == "-T" {
			args[i] = "-tt"
		}
	}
	remoteCmd := fmt.Sprintf("stty rows %d cols %d 2>/dev/null; exec ${SHELL:-/bin/sh} -l", rows, cols)
	args = append(args, cfg.User+"@"+cfg.Host, remoteCmd)

	cmd := exec.Command("ssh", args...)
	cmd.Env = append(os.Environ(), "SSH_ASKPASS=", "DISPLAY=:0")
	// 配置了密码 → 用 askpass 非交互提供密码（覆盖上面的空 SSH_ASKPASS）
	applyPasswordAuth(cmd, cfg.Password, askpass)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		sendFrame(conn, chError, []byte(err.Error()))
		return true
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		sendFrame(conn, chError, []byte(err.Error()))
		return true
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		sendFrame(conn, chError, []byte(err.Error()))
		return true
	}
	if err := cmd.Start(); err != nil {
		sendFrame(conn, chError, []byte(err.Error()))
		return true
	}
	// 补写等待 resize 期间提前到达的输入
	for _, p := range pendingInput {
		_, _ = stdin.Write(p)
	}
	// 连接已建立
	sendFrame(conn, chReady, nil)

	var writeMu sync.Mutex
	sendData := func(channel byte, payload []byte) {
		writeMu.Lock()
		defer writeMu.Unlock()
		frame := append([]byte{channel}, payload...)
		_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
		_ = conn.WriteMessage(websocket.BinaryMessage, frame)
	}

	// stdout → 浏览器
	go func() {
		buf := make([]byte, 32*1024)
		for {
			n, rerr := stdout.Read(buf)
			if n > 0 {
				sendData(chStdout, buf[:n])
			}
			if rerr != nil {
				return
			}
		}
	}()
	// stderr → 浏览器
	go func() {
		buf := make([]byte, 32*1024)
		for {
			n, rerr := stderr.Read(buf)
			if n > 0 {
				sendData(chStderr, buf[:n])
			}
			if rerr != nil {
				return
			}
		}
	}()
	// 浏览器 → stdin
	go func() {
		for {
			mt, data, rerr := conn.ReadMessage()
			if rerr != nil {
				_ = stdin.Close()
				return
			}
			if mt != websocket.BinaryMessage && mt != websocket.TextMessage {
				continue
			}
			if len(data) < 1 {
				continue
			}
			ch := data[0]
			payload := data[1:]
			switch ch {
			case chStdin:
				if len(payload) > 0 {
					// pty 模式下按终端惯例原样写入：Enter 的 \r 由远端线路规程
					// （ICRNL）转成换行，readline 编辑才能正常工作。
					_, _ = stdin.Write(payload)
				}
			case chCtrl:
				// 控制帧（resize 等）：pty 尺寸在连接时已固定，后续 resize 忽略
			}
		}
	}()

	// 等待进程结束
	waitErr := cmd.Wait()
	_ = stdin.Close()
	if waitErr != nil {
		msg := waitErr.Error()
		if ee, ok := waitErr.(*exec.ExitError); ok && len(ee.Stderr) > 0 {
			msg = string(ee.Stderr)
		}
		sendFrame(conn, chError, []byte(msg))
	} else {
		sendFrame(conn, chClose, nil)
	}
	return true
}

// sendFrame 发送一帧（首字节为通道号）。
func sendFrame(conn *websocket.Conn, channel byte, payload []byte) {
	frame := append([]byte{channel}, payload...)
	_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	_ = conn.WriteMessage(websocket.BinaryMessage, frame)
}

// ensure io import used
var _ = io.EOF
var _ = fmt.Sprint
