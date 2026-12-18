package collector

// auth.go — SSH 密码认证支持（无需 sshpass/plink 等外部工具）。
//
// 背景：采集探测原本用 BatchMode=yes 只支持私钥，配置的密码被完全忽略，
// 导致「填了密码却连不上」。OpenSSH 提供 SSH_ASKPASS 机制做非交互密码
// 认证：SSH_ASKPASS 指向可执行程序、SSH_ASKPASS_REQUIRE=force 强制启用、
// DISPLAY 非空。sshhub 包有同样实现，此处独立一份以免包间耦合。

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// askpassEnvVar 传递密码的环境变量名。
const askpassEnvVar = "GX_SSH_PASSWORD"

// prepareAskpass 生成 askpass 辅助脚本并返回路径。
// 密码不写入文件，仅经环境变量传递，避免明文落盘。
func prepareAskpass(dataDir, password string) (string, error) {
	if strings.TrimSpace(password) == "" {
		return "", nil
	}
	dir := filepath.Join(dataDir, ".ssh-tmp")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", fmt.Errorf("创建 askpass 目录失败：%w", err)
	}
	script := filepath.Join(dir, "askpass.cmd")
	content := "@echo off\r\necho %" + askpassEnvVar + "%\r\n"
	if err := os.WriteFile(script, []byte(content), 0o600); err != nil {
		return "", fmt.Errorf("写入 askpass 脚本失败：%w", err)
	}
	return script, nil
}

// applyPasswordAuth 注入 askpass 环境（密码存在时）。
func applyPasswordAuth(cmd *exec.Cmd, password, askpass string) {
	if strings.TrimSpace(password) == "" || askpass == "" {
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

// passwordArgs 密码认证时的 ssh 参数：强制 password、关闭公钥。
func passwordArgs(password string) []string {
	if strings.TrimSpace(password) == "" {
		return nil
	}
	return []string{
		"-o", "PreferredAuthentications=password",
		"-o", "PubkeyAuthentication=no",
		"-o", "NumberOfPasswordPrompts=1",
	}
}
