package sshhub

// auth.go — SSH 密码认证支持（无需 sshpass/plink 等外部工具）。
//
// 背景：Windows OpenSSH 默认 BatchMode=yes 禁用密码交互，Node 版基线
// 因此只支持私钥（注释写明「密码方式需配合 sshpass（Linux）」）。
// 但 OpenSSH 本身提供 SSH_ASKPASS 机制做非交互密码认证：
//   - SSH_ASKPASS 指向一个可执行程序，ssh 用它读取密码
//   - SSH_ASKPASS_REQUIRE=force 强制走 askpass（不依赖终端）
//   - DISPLAY 需非空（Windows 下用 :0 即可）
//
// 本文件生成一个 askpass 辅助脚本（.cmd），把密码经环境变量传入，
// 供 ssh/scp 在需要密码时调用。

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// askpassEnvVar 传递密码的环境变量名。
const askpassEnvVar = "GX_SSH_PASSWORD"

// prepareAskpass 生成 askpass 辅助脚本，返回其路径。
// 仅在配置了密码时调用；返回空串表示无需密码认证。
func (h *Hub) prepareAskpass(password string) (string, error) {
	if password == "" {
		return "", nil
	}
	dir := filepath.Join(h.dataDir, ".ssh-tmp")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", fmt.Errorf("创建 askpass 目录失败：%w", err)
	}
	script := filepath.Join(dir, "askpass.cmd")
	// 脚本内容：输出环境变量里的密码。
	// 密码本身不写进文件，避免明文落盘。
	content := "@echo off\r\necho %" + askpassEnvVar + "%\r\n"
	if err := os.WriteFile(script, []byte(content), 0o600); err != nil {
		return "", fmt.Errorf("写入 askpass 脚本失败：%w", err)
	}
	return script, nil
}

// applyPasswordAuth 把 askpass 相关环境注入 cmd。
// 密码配置存在时：强制 password 认证、关闭公钥，避免 ssh 先尝试公钥失败。
func applyPasswordAuth(cmd *exec.Cmd, password string, askpass string) {
	if password == "" || askpass == "" {
		return
	}
	env := cmd.Env
	if env == nil {
		env = os.Environ()
	}
	cmd.Env = append(env,
		"SSH_ASKPASS="+askpass,
		"SSH_ASKPASS_REQUIRE=force",
		"DISPLAY=:0",
		askpassEnvVar+"="+password,
	)
}

// passwordArgs 返回密码认证时需要追加的 ssh 参数。
// 密码优先：关闭公钥认证，避免 ssh 先试公钥再回退导致多次往返。
func passwordArgs(password string) []string {
	if password == "" {
		return nil
	}
	return []string{
		"-o", "PreferredAuthentications=password",
		"-o", "PubkeyAuthentication=no",
		"-o", "NumberOfPasswordPrompts=1",
	}
}

// hasPassword 判断配置是否含密码。
func hasPassword(password string) bool {
	return strings.TrimSpace(password) != ""
}
