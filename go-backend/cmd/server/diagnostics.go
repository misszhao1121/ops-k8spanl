package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/guanxing/ops/internal/collector"
)

// startTime 是服务启动时间（用于运行时长诊断）。
var startTime = time.Now()

// 诊断分类（与 Node 版 CATEGORY 一致）。
const (
	diagRuntime   = "运行环境"
	diagStorage   = "存储"
	diagCred      = "凭据"
	diagNetwork   = "网络"
	diagCollect   = "采集"
)

// diagItem 是一条诊断结果（与 Node 版 item 结构一致）。
type diagItem struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Category string `json:"category"`
	Status   string `json:"status"`
	Message  string `json:"message"`
	Detail   string `json:"detail,omitempty"`
}

// diagOK 构造一条 ok 结果。
func diagOK(id, name, category, message string) diagItem {
	return diagItem{ID: id, Name: name, Category: category, Status: "ok", Message: message}
}

// diagWarn 构造一条 warn 结果。
func diagWarn(id, name, category, message string, detail ...string) diagItem {
	it := diagItem{ID: id, Name: name, Category: category, Status: "warn", Message: message}
	if len(detail) > 0 {
		it.Detail = detail[0]
	}
	return it
}

// diagErr 构造一条 error 结果。
func diagErr(id, name, category, message string, detail ...string) diagItem {
	it := diagItem{ID: id, Name: name, Category: category, Status: "error", Message: message}
	if len(detail) > 0 {
		it.Detail = detail[0]
	}
	return it
}

// diagSkip 构造一条 skip 结果。
func diagSkip(id, name, category, message string) diagItem {
	return diagItem{ID: id, Name: name, Category: category, Status: "skip", Message: message}
}

// diagSummary 汇总诊断结果（与 Node 版 summary 结构一致）。
type diagSummary struct {
	Total  int    `json:"total"`
	OK     int    `json:"ok"`
	Warn   int    `json:"warn"`
	Error  int    `json:"error"`
	Skip   int    `json:"skip"`
	Health string `json:"health"`
}

// runDiagnostics 执行全部诊断检查。
func runDiagnostics() map[string]any {
	items := []diagItem{}

	// ---- 运行环境 ----
	items = append(items, diagOK("runtime.node", "Go 运行时版本", diagRuntime,
		fmt.Sprintf("%s（Go %s）", runtime.Version(), runtime.GOARCH)))
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	memItem := diagOK("runtime.memory", "进程内存", diagRuntime,
		fmt.Sprintf("堆 %.1fMB / 系统 %.1fMB", float64(ms.Alloc)/1048576, float64(ms.Sys)/1048576))
	memItem.Detail = fmt.Sprintf("heapTotal %.1fMB，numGC %d", float64(ms.HeapSys)/1048576, ms.NumGC)
	items = append(items, memItem)
	uptime := time.Since(startTime)
	if uptime < 2*time.Minute {
		items = append(items, diagWarn("runtime.uptime", "运行时长", diagRuntime,
			fmt.Sprintf("刚启动 %d 秒", int(uptime.Seconds())),
			"服务刚重启，若问题持续存在请稍后重试诊断"))
	} else {
		items = append(items, diagOK("runtime.uptime", "运行时长", diagRuntime,
			fmt.Sprintf("已运行 %d 分钟", int(uptime.Minutes()))))
	}

	// ---- 存储 ----
	if free, total, err := diskUsage(cfg.DataDir); err == nil && total > 0 {
		usedRatio := 1 - float64(free)/float64(total)
		msg := fmt.Sprintf("剩余 %.2fGB（%.1f%%）", float64(free)/1073741824, (1-usedRatio)*100)
		detail := fmt.Sprintf("总容量 %.1fGB，请清理磁盘", float64(total)/1073741824)
		switch {
		case usedRatio >= 0.9:
			items = append(items, diagErr("storage.disk", "数据目录磁盘空间", diagStorage, msg, detail))
		case usedRatio >= 0.75:
			items = append(items, diagWarn("storage.writable.disk", "数据目录磁盘空间", diagStorage, msg))
		default:
			items = append(items, diagOK("storage.disk", "数据目录磁盘空间", diagStorage, msg))
		}
	} else {
		items = append(items, diagSkip("storage.disk", "数据目录磁盘空间", diagStorage, "无法读取磁盘信息"))
	}
	if err := testWritable(cfg.DataDir); err != nil {
		items = append(items, diagErr("storage.writable", "数据目录可写", diagStorage,
			"目录不可写："+cfg.DataDir, err.Error()))
	} else {
		items = append(items, diagOK("storage.writable", "数据目录可写", diagStorage, cfg.DataDir))
	}
	keyDir := filepath.Join(cfg.DataDir, "ssh-keys")
	if err := testWritable(keyDir); err != nil {
		items = append(items, diagErr("storage.keys", "SSH 私钥目录", diagStorage, "私钥目录不可写", err.Error()))
	} else {
		items = append(items, diagOK("storage.keys", "SSH 私钥目录", diagStorage, "权限正常"))
	}

	// ---- 凭据：集群 ----
	clusters := k8sStore.List()
	if len(clusters) == 0 {
		items = append(items, diagSkip("cred.cluster", "集群凭据", diagCred, "尚未接入任何集群"))
	} else {
		for _, c := range clusters {
			if strings.TrimSpace(c.Kubeconfig) == "" {
				items = append(items, diagErr("cred.cluster."+c.ID, "集群凭据 · "+c.Name, diagCred, "缺少 kubeconfig"))
				continue
			}
			if k8sHasAuth(c.Kubeconfig) {
				items = append(items, diagOK("cred.cluster."+c.ID, "集群凭据 · "+c.Name, diagCred, "凭据字段完整"))
			} else {
				items = append(items, diagWarn("cred.cluster."+c.ID, "集群凭据 · "+c.Name, diagCred,
					"kubeconfig 中未发现 token / 客户端证书等认证字段"))
			}
		}
	}

	// ---- 凭据：采集源 ----
	srcs := collectStore.ListRaw()
	if len(srcs) == 0 {
		items = append(items, diagSkip("cred.collect", "采集源凭据", diagCred, "尚未配置任何采集源"))
	} else {
		bad := 0
		for _, s := range srcs {
			if s.Kind == "grafana" && s.Token == "" && s.Username == "" {
				bad++
			}
		}
		if bad > 0 {
			items = append(items, diagWarn("cred.collect", "采集源凭据", diagCred,
				fmt.Sprintf("%d 个 Grafana 源未配置 Token", bad)))
		} else {
			items = append(items, diagOK("cred.collect", "采集源凭据", diagCred,
				fmt.Sprintf("%d 个采集源凭据完整", len(srcs))))
		}
	}
	keys := collectStore.ListKeys()
	if len(keys) > 0 {
		items = append(items, diagOK("cred.sshkeys", "SSH 私钥", diagCred,
			fmt.Sprintf("%d 个私钥已保存", len(keys))))
	} else {
		items = append(items, diagSkip("cred.sshkeys", "SSH 私钥", diagCred, "未保存任何私钥"))
	}

	// ---- 凭据：镜像仓库 ----
	regs := registryStore.List()
	if len(regs) == 0 {
		items = append(items, diagSkip("cred.registry", "镜像仓库凭据", diagCred, "尚未接入任何镜像仓库"))
	} else {
		bad := 0
		for _, r := range regs {
			if r.Username == "" {
				bad++
			}
		}
		if bad > 0 {
			items = append(items, diagWarn("cred.registry", "镜像仓库凭据", diagCred,
				fmt.Sprintf("%d 个仓库未配置用户名", bad)))
		} else {
			items = append(items, diagOK("cred.registry", "镜像仓库凭据", diagCred,
				fmt.Sprintf("%d 个仓库凭据完整", len(regs))))
		}
	}

	// ---- 凭据：大模型 ----
	d.Lock()
	providerCount := len(d.LLMProviders)
	d.Unlock()
	if providerCount == 0 {
		items = append(items, diagSkip("cred.llm", "大模型凭据", diagCred, "尚未配置任何大模型"))
	} else {
		items = append(items, diagOK("cred.llm", "大模型凭据", diagCred,
			fmt.Sprintf("%d 个大模型已配置", providerCount)))
	}

	// ---- 采集 ----
	if cfg.Get("COLLECT_ENABLED") == "0" {
		items = append(items, diagSkip("collect.enabled", "定时采集", diagCollect,
			"已关闭（COLLECT_ENABLED=0）"))
	} else {
		interval := cfg.Get("COLLECT_INTERVAL")
		if interval == "" {
			interval = "60"
		}
		items = append(items, diagOK("collect.enabled", "定时采集", diagCollect,
			"已启用，间隔 "+interval+" 秒"))
	}
	if _, err := exec.LookPath("ssh"); err != nil {
		items = append(items, diagWarn("collect.ssh", "SSH 客户端", diagCollect,
			"系统未安装 ssh 客户端，无法使用 SSH 探测"))
	} else {
		items = append(items, diagOK("collect.ssh", "SSH 客户端", diagCollect,
			"系统已安装 ssh，可使用 SSH 探测"))
	}

	// ---- 网络 ----
	items = append(items, diagOK("network.listen", "服务监听", diagNetwork,
		fmt.Sprintf("HTTP 服务已启动于 %s", listenAddr())))

	// ---- 汇总 ----
	summary := diagSummary{Total: len(items)}
	for _, it := range items {
		switch it.Status {
		case "ok":
			summary.OK++
		case "warn":
			summary.Warn++
		case "error":
			summary.Error++
		case "skip":
			summary.Skip++
		}
	}
	switch {
	case summary.Error > 0:
		summary.Health = "error"
	case summary.Warn > 0:
		summary.Health = "warn"
	default:
		summary.Health = "ok"
	}
	return map[string]any{
		"items":     items,
		"summary":   summary,
		"checkedAt": time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
	}
}

// testWritable 测试目录是否可写。
func testWritable(dir string) error {
	f, err := os.CreateTemp(dir, ".gx-writable-*")
	if err != nil {
		return err
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return nil
}

// k8sHasAuth 判断 kubeconfig 是否含认证字段。
func k8sHasAuth(kubeconfig string) bool {
	low := strings.ToLower(kubeconfig)
	return strings.Contains(low, "token:") ||
		strings.Contains(low, "client-certificate") ||
		strings.Contains(low, "username:") ||
		strings.Contains(low, "exec:") ||
		strings.Contains(low, "certificate-authority")
}

// listenAddr 返回监听地址描述。
func listenAddr() string {
	port := cfg.Port
	if port == 0 {
		port = 3000
	}
	return fmt.Sprintf("127.0.0.1:%d", port)
}

// collectStore 引用（避免未使用告警）。
var _ = collector.Source{}

