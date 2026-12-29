// 后台调度器：把运维闭环的关键动作自动化。
//
// 覆盖三项 Node 版已有但 Go 版缺失的自动化：
//  1. HTTP 监控自动拨测（Node server.js:1118，MONITOR_ENABLED=1 时每 30 秒扫描到期监控）
//  2. 告警规则定时兜底评估（Node 在指标更新时评估，这里额外做周期兜底，防止漏评估）
//  3. 定时自动备份（Node 版无此能力，属于本次增强）
package main

import (
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/guanxing/ops/internal/store"
)

// startSchedulers 启动全部后台调度器。
func startSchedulers() {
	startMonitorScheduler()
	startRuleEvaluationScheduler()
	startBackupScheduler()
}

// startMonitorScheduler 监控自动拨测调度器。
//
// 行为与 Node 版一致：每 30 秒扫描一次，对 enabled 且到期的监控执行 HTTP 拨测。
// 拨测结果更新监控状态，失败时自动生成告警（由 checkMonitor 完成）。
func startMonitorScheduler() {
	if !cfg.MonitorOn {
		return
	}
	go func() {
		// 启动后延迟 5 秒再开始，避免与启动流程争抢数据库
		time.Sleep(5 * time.Second)
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for range ticker.C {
			runDueMonitors()
		}
	}()
	logPlatform("system", "监控自动拨测调度器已启动（每 30 秒扫描）")
}

// runDueMonitors 对到期的监控执行拨测。
func runDueMonitors() {
	d.Lock()
	monitors := toMaps(d.Monitors)
	d.Unlock()

	now := time.Now()
	for _, m := range monitors {
		if enabled, ok := m["enabled"].(bool); ok && !enabled {
			continue
		}
		interval := intOf(m["interval"])
		if interval <= 0 {
			interval = 60
		}
		// 到期判断：从未检查过，或距上次检查已超过 interval 秒
		last := trim(m["lastChecked"], 60)
		if last != "" {
			t, err := time.Parse(time.RFC3339, last)
			if err == nil && now.Sub(t) < time.Duration(interval)*time.Second {
				continue
			}
		}
		row := store.Row{}
		for k, v := range m {
			row[k] = v
		}
		checkMonitor(row)
	}
}

// startRuleEvaluationScheduler 告警规则定时兜底评估。
//
// 正常情况下规则在指标写入时评估（Agent 上报 / 主机采集），
// 这里每 5 分钟兜底扫描一次，确保不漏评估。
func startRuleEvaluationScheduler() {
	go func() {
		time.Sleep(30 * time.Second)
		ticker := time.NewTicker(5 * time.Minute)
		defer ticker.Stop()
		for range ticker.C {
			evaluateAllMetrics()
		}
	}()
	logPlatform("system", "告警规则评估调度器已启动（每 5 分钟兜底）")
}

// startBackupScheduler 定时自动备份调度器。
//
// 备份频率由配置项控制：
//   - BACKUP_INTERVAL_MINUTES：周期（分钟）。未设置时回落到 BACKUP_INTERVAL_HOURS（小时，默认 24）。
//   - 0 表示关闭定时备份（仍可手动备份）。
//
// 同时按 BACKUP_KEEP 保留最近若干份备份（默认 7 份），避免磁盘无限增长。
//
// 行为：启动后先等待 1 分钟让数据库写入稳定，随即执行一次备份，
// 之后按周期执行——避免每次重启都要等满一个周期才产生备份。
func startBackupScheduler() {
	interval := backupInterval()
	if interval <= 0 {
		logPlatform("system", "定时备份已关闭（BACKUP_INTERVAL_MINUTES=0）")
		return
	}
	keep := intOf(cfg.GetOr("BACKUP_KEEP", "7"))
	go func() {
		// 启动后延迟 1 分钟，等数据库写入稳定
		time.Sleep(time.Minute)
		// 首次立即执行一次备份
		runAutoBackup(keep)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for range ticker.C {
			runAutoBackup(keep)
		}
	}()
	logPlatform("system", fmt.Sprintf("定时备份调度器已启动（每 %s，保留 %d 份）", interval, keep))
}

// backupInterval 解析备份周期，返回时长（0 表示关闭）。
//
// 优先取 BACKUP_INTERVAL_MINUTES（分钟级，便于精细控制），
// 否则取 BACKUP_INTERVAL_HOURS（小时级，默认 24）。
func backupInterval() time.Duration {
	if v := cfg.Get("BACKUP_INTERVAL_MINUTES"); v != "" {
		if n := intOf(v); n > 0 {
			return time.Duration(n) * time.Minute
		}
		return 0
	}
	hours := intOf(cfg.GetOr("BACKUP_INTERVAL_HOURS", "24"))
	if hours <= 0 {
		return 0
	}
	return time.Duration(hours) * time.Hour
}

// runAutoBackup 执行一次自动备份并清理过期备份。
func runAutoBackup(keep int) {
	res := createBackup(fmt.Sprintf("自动备份 %s", time.Now().Format("2006/01/02 15:04:05")))
	if ok, _ := res["ok"].(bool); !ok {
		logPlatform("backup", "自动备份失败："+fmt.Sprint(res["error"]))
		return
	}
	logPlatform("backup", "自动备份完成："+fmt.Sprint(res["id"]))
	pruneOldBackups(keep)
}

// pruneOldBackups 清理超出保留数量的旧备份文件与记录。
func pruneOldBackups(keep int) {
	if keep <= 0 {
		return
	}
	d.Lock()
	backups := make([]store.Row, len(d.Backups))
	copy(backups, d.Backups)
	d.Unlock()

	if len(backups) <= keep {
		return
	}
	backupDir := filepath.Join(cfg.DataDir, "backups")
	removed := 0
	for i := keep; i < len(backups); i++ {
		id := trim(backups[i]["id"], 80)
		if id == "" {
			continue
		}
		_ = os.Remove(filepath.Join(backupDir, id+".json"))
		removed++
	}
	if removed == 0 {
		return
	}
	// 保留最近的 keep 条记录。
	//
	// 注意：不能直接 d.Backups = d.Backups[:keep] —— 截断用的是旧长度，
	// 而 createBackup 会向前插入新记录（append([]Row{...}, d.Backups...)），
	// 并发时会造成新记录被误删或切片越界。这里按 ID 白名单过滤。
	pruneBackupsByID(keep)
	d.Persist()
	logPlatform("backup", fmt.Sprintf("清理过期备份 %d 份", removed))
}

// pruneBackupsByID 只保留最近 keep 份备份记录（按 ID 白名单过滤，避免切片截断的并发问题）。
func pruneBackupsByID(keep int) {
	if keep <= 0 {
		return
	}
	d.Lock()
	defer d.Unlock()
	keepIDs := map[string]bool{}
	for i := 0; i < keep && i < len(d.Backups); i++ {
		if id := trim(d.Backups[i]["id"], 80); id != "" {
			keepIDs[id] = true
		}
	}
	kept := make([]store.Row, 0, len(d.Backups))
	for _, b := range d.Backups {
		id := trim(b["id"], 80)
		if id != "" && !keepIDs[id] {
			continue
		}
		kept = append(kept, b)
	}
	d.Backups = kept
}

// healthDetail 汇总健康检查的附加信息。
//
// 面向外部探针与运维巡检：数据库可用性、磁盘余量、采集与监控状态。
func healthDetail() map[string]any {
	out := map[string]any{
		"uptimeSeconds": int(time.Since(startedAt).Seconds()),
		"version":       buildVersion,
	}
	// 数据库可用性：尝试读一次
	if d != nil {
		d.Lock()
		servers := len(d.Servers)
		alerts := len(d.Alerts)
		d.Unlock()
		out["database"] = map[string]any{
			"ok": true, "servers": servers, "alerts": alerts,
		}
	}
	// 磁盘余量
	if free, total, err := diskUsage(cfg.DataDir); err == nil && total > 0 {
		used := total - free
		out["disk"] = map[string]any{
			"freeBytes":   free,
			"usedBytes":   used,
			"totalBytes":  total,
			"usedPercent": round1(float64(used) / float64(total) * 100),
		}
	}
	// 采集状态
	if last := lastHostCollectResult(); last != nil {
		out["collect"] = last
	}
	// 会话数
	if auth != nil {
		out["sessions"] = auth.SessionCount()
	}
	out["monitorEnabled"] = cfg.MonitorOn
	out["k8sMutations"] = cfg.Get("K8S_ALLOW_MUTATIONS") != "0"
	// 调度器运行状态：便于外部探针确认后台任务是否在正常工作
	out["schedulers"] = map[string]any{
		"monitorSweep":    cfg.MonitorOn,
		"ruleEvaluations": ruleEvalCountValue(),
		"backupInterval":  backupInterval().String(),
		"backupKeep":      intOf(cfg.GetOr("BACKUP_KEEP", "7")),
		"sessionJanitor":  true,
	}
	return out
}

// buildVersion 标记当前构建版本（便于外部巡检识别版本）。
const buildVersion = "go-2026.12"

// lastHostCollectResult 返回最近一次主机采集结果摘要。
func lastHostCollectResult() map[string]any {
	res := LastHostCollectResult()
	if res == nil {
		return nil
	}
	out := map[string]any{
		"probed":  res.Probed,
		"updated": res.Updated,
		"failed":  res.Failed,
		"at":      res.At,
	}
	if len(res.Errors) > 0 {
		out["errors"] = res.Errors
	}
	return out
}
