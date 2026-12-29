// 告警规则自动评估（对应 Node 版 server.js:364 evaluateMetrics）。
//
// 指标更新后按用户配置的阈值规则生成告警：
//   - 规则指标值 >= 阈值时触发
//   - 同一规则+同一主机只保留一条未关闭告警（sourceKey 去重）
//   - 告警写入后同步触发通知渠道（Webhook）
//
// 锁约定：本文件的函数自行管理 d 的锁。
// 指标写入路径（Agent 上报、主机采集）在持有 d.Lock() 时调用，
// 因此那里必须走异步入口 evaluateMetricsAsync，不能直接调用 evaluateMetrics。
package main

import (
	"fmt"
	"strings"
	"sync/atomic"

	"github.com/guanxing/ops/internal/db"
	"github.com/guanxing/ops/internal/store"
)

// evaluateMetricsAsync 在后台评估某台主机的指标。
//
// 供持有 d.Lock() 的调用方使用：评估放到独立 goroutine 中执行，
// 避免与调用方的临界区形成自锁死锁。
func evaluateMetricsAsync(server store.Row) {
	go evaluateMetrics(server)
}

// evaluateMetrics 按告警规则评估某台主机的指标，必要时生成告警。
//
// 与 Node 版 evaluateMetrics 语义一致：
//   - 只评估 enabled 的规则
//   - 指标值低于阈值不触发
//   - sourceKey = metric:<ruleId>:<serverId>，已存在未关闭告警则跳过
func evaluateMetrics(server store.Row) {
	serverID := trim(server["id"], 60)
	if serverID == "" {
		return
	}
	name := fmt.Sprint(server["name"])
	// 拷贝判定所需字段，避免长时间持锁
	metricVal := map[string]float64{}
	for _, k := range []string{"cpu", "memory", "disk"} {
		if v, ok := toFloat(server[k]); ok {
			metricVal[k] = v
		}
	}
	templateID := trim(server["templateId"], 60)

	d.Lock()
	rules := toMaps(d.Rules)
	templates := toMaps(d.Templates)
	settings := d.Settings
	d.Unlock()

	// 阈值来源：模板优先，其次全局阈值，最后缺省 90
	thresholdFor := func(metric string) float64 {
		for _, t := range templates {
			if templateID != "" && trim(t["id"], 60) == templateID {
				if v, ok := t[metric]; ok {
					if f, ok := toFloat(v); ok {
						return f
					}
				}
			}
		}
		if gt, ok := settings["globalThresholds"].(map[string]any); ok {
			if v, ok := gt[metric]; ok {
				if f, ok := toFloat(v); ok {
					return f
				}
			}
		}
		return 90
	}

	for _, rule := range rules {
		if enabled, ok := rule["enabled"].(bool); ok && !enabled {
			continue
		}
		metric := trim(rule["metric"], 40)
		if metric == "" {
			continue
		}
		val, ok := metricVal[metric]
		if !ok {
			continue
		}
		// 规则自带阈值优先，否则取模板/全局阈值
		threshold := thresholdFor(metric)
		if rv, ok := toFloat(rule["threshold"]); ok && rv > 0 {
			threshold = rv
		}
		if val < threshold {
			continue
		}

		ruleID := trim(rule["id"], 60)
		sourceKey := fmt.Sprintf("metric:%s:%s", ruleID, serverID)
		level := trim(rule["level"], 20)
		if level != "critical" && level != "warning" {
			level = "warning"
		}
		ruleName := trim(rule["name"], 120)

		alert := store.Row{
			"id":        makeID("alert"),
			"serverId":  serverID,
			"title":     fmt.Sprintf("%s %s", name, ruleName),
			"message":   fmt.Sprintf("%s %.0f%% 已达到阈值 %.0f%%", strings.ToUpper(metric), val, threshold),
			"level":     level,
			"status":    "open",
			"source":    "自动告警",
			"sourceKey": sourceKey,
			"createdAt": db.NowISO(),
		}

		// 去重并写入：同一规则同一主机已有未关闭告警则跳过
		d.Lock()
		exists := false
		for _, a := range d.Alerts {
			if trim(a["sourceKey"], 120) == sourceKey && trim(a["status"], 20) == "open" {
				exists = true
				break
			}
		}
		if !exists {
			d.Alerts = append([]store.Row{alert}, d.Alerts...)
		}
		d.Unlock()

		if exists {
			continue
		}
		logPlatform("alert", fmt.Sprintf("%s 触发自动告警：%s", name, ruleName))
		d.Persist()
		// 通知外部渠道（异步，不阻塞采集流程）
		go notifyAlert(alert)
	}
}

// 兜底评估执行计数（原子递增），供健康检查观测调度器是否在工作。
var ruleEvalCount int64

// evaluateAllMetrics 对所有主机执行规则评估（定时兜底，确保不遗漏）。
func evaluateAllMetrics() {
	atomic.AddInt64(&ruleEvalCount, 1)
	d.Lock()
	servers := toMaps(d.Servers)
	d.Unlock()
	for _, s := range servers {
		evaluateMetrics(s)
	}
}

// ruleEvalCountValue 返回兜底评估的执行次数。
func ruleEvalCountValue() int64 {
	return atomic.LoadInt64(&ruleEvalCount)
}
