// Package config 负责加载 .env 与环境变量，语义与 Node 版 server.js 一致：
// 操作系统环境变量优先于 .env 文件。
package config

import (
	"bufio"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// Config 是运行期配置。
type Config struct {
	Port            int
	Host            string
	DataDir         string
	AdminPassword   string
	DemoMode        bool
	AgentToken      string
	MonitorOn       bool
	K8SMutations    bool
	PrivateMonitors bool
	LLMMasterKey    string
	// TrustProxy 表示前置存在可信反向代理。
	//
	// 仅当为 true 时才采信 X-Forwarded-For / X-Real-IP 头，
	// 否则一律使用 TCP 连接的来源地址，避免客户端伪造头绕过限流。
	TrustProxy bool
	Env        map[string]string
}

// Load 读取 .env 并合并环境变量。
func Load(dir string) (*Config, error) {
	env := map[string]string{}
	f, err := os.Open(filepath.Join(dir, ".env"))
	if err == nil {
		defer f.Close()
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			i := strings.Index(line, "=")
			if i <= 0 {
				continue
			}
			k := strings.TrimSpace(line[:i])
			v := strings.TrimSpace(line[i+1:])
			v = strings.Trim(v, `"'`)
			env[k] = v
		}
	}
	// OS 环境变量优先
	for _, kv := range os.Environ() {
		i := strings.Index(kv, "=")
		if i <= 0 {
			continue
		}
		env[kv[:i]] = kv[i+1:]
	}

	c := &Config{
		Port:            atoi(env["PORT"], 3000),
		Host:            envOr(env, "HOST", "127.0.0.1"),
		DataDir:         envOr(env, "DATA_DIR", "data"),
		AdminPassword:   env["ADMIN_PASSWORD"],
		DemoMode:        env["DEMO_MODE"] != "0",
		AgentToken:      env["AGENT_TOKEN"],
		MonitorOn:       env["MONITOR_ENABLED"] == "1",
		K8SMutations:    env["K8S_ALLOW_MUTATIONS"] != "0",
		PrivateMonitors: env["ALLOW_PRIVATE_MONITORS"] == "1",
		LLMMasterKey:    env["LLM_MASTER_KEY"],
		TrustProxy:      env["TRUST_PROXY"] == "1",
		Env:             env,
	}
	if !filepath.IsAbs(c.DataDir) {
		c.DataDir = filepath.Join(dir, c.DataDir)
	}
	return c, nil
}

// Get 读取单个环境变量。
func (c *Config) Get(k string) string { return c.Env[k] }

// GetOr 读取环境变量并给默认值。
func (c *Config) GetOr(k, def string) string {
	if v, ok := c.Env[k]; ok && v != "" {
		return v
	}
	return def
}

func envOr(m map[string]string, k, def string) string {
	if v, ok := m[k]; ok && v != "" {
		return v
	}
	return def
}

func atoi(s string, def int) int {
	if s == "" {
		return def
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		return def
	}
	return n
}
