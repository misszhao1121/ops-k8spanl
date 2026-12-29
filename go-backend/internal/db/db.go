// Package db 实现平台数据模型：在内存中维护全部业务数据，写入时同步到 SQLite。
// 与 Node 版 server.js 的 db 变量 + store.saveAll/load 语义保持一致，
// 因此 Go 版与 Node 版可以直接共用同一个 guanxing.db。
package db

import (
	"encoding/json"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/guanxing/ops/internal/store"
)

// maxMetricPoints 每个采集 scope 保留的采样点上限。
//
// 288 点按 30 秒一采样约对应 2.4 小时，足够前端绘制趋势曲线；
// 同时防止 metrics 表随主机数与运行时长无限增长。
const maxMetricPoints = 288

// maxAlerts 保留的告警记录上限。
//
// 告警在服务监控失败、规则触发时持续产生，若不设上限，
// 长时间运行（或告警风暴）会让内存与数据库无限增长。
// 超出上限时优先丢弃已关闭的历史告警，仍未关闭的告警全部保留。
const maxAlerts = 2000

// TrimAlerts 按上限裁剪告警列表（调用方必须持有锁）。
//
// 策略：
//  1. 已关闭（resolved）的告警优先淘汰
//  2. 若仍超限，按时间从旧到新淘汰，直到不超过上限
//  3. 未关闭（open / acknowledged）的告警不会被自动丢弃
func (d *DB) TrimAlerts() {
	if len(d.Alerts) <= maxAlerts {
		return
	}
	// 第一轮：淘汰已关闭的告警（d.Alerts 最新的在前）
	kept := make([]store.Row, 0, len(d.Alerts))
	removed := 0
	for _, a := range d.Alerts {
		if removed < len(d.Alerts)-maxAlerts && trimAlertStatus(a) != "" && trimAlertStatus(a) != "open" && trimAlertStatus(a) != "acknowledged" {
			removed++
			continue
		}
		kept = append(kept, a)
	}
	d.Alerts = kept
	// 第二轮：仍超限时淘汰最旧的（末尾是最旧）
	if len(d.Alerts) > maxAlerts {
		d.Alerts = d.Alerts[:maxAlerts]
	}
}

// trimAlertStatus 取告警状态字符串。
func trimAlertStatus(a store.Row) string {
	return fmt.Sprint(a["status"])
}

// DB 持有全部业务集合。
type DB struct {
	mu    sync.RWMutex
	st    *store.Store
	dirty bool

	Servers      []store.Row              `json:"servers"`
	Alerts       []store.Row              `json:"alerts"`
	Monitors     []store.Row              `json:"monitors"`
	Templates    []store.Row              `json:"templates"`
	Rules        []store.Row              `json:"rules"`
	Inspections  []store.Row              `json:"inspections"`
	Backups      []store.Row              `json:"backups"`
	Logs         []store.Row              `json:"logs"`
	Settings     store.Row                `json:"settings"`
	Metrics      map[string][]MetricPoint `json:"metrics"`
	LLMProviders []store.Row              `json:"llm_providers"`
	LLMSkills    []store.Row              `json:"llm_skills"`

	Meta map[string]any `json:"meta"`

	persistCh chan struct{}
	done      chan struct{}
}

// MetricPoint 是 fleet 指标采样点。
type MetricPoint struct {
	Time   string  `json:"time"`
	CPU    float64 `json:"cpu"`
	Memory float64 `json:"memory"`
	Disk   float64 `json:"disk"`
}

// New 创建并从 SQLite 加载数据。
func New(st *store.Store) (*DB, error) {
	d := &DB{
		st:        st,
		Metrics:   map[string][]MetricPoint{},
		Meta:      map[string]any{},
		persistCh: make(chan struct{}, 1),
		done:      make(chan struct{}),
	}
	if err := d.load(); err != nil {
		return nil, err
	}
	go d.persistLoop()
	return d, nil
}

// load 从 SQLite 读取全部表。
func (d *DB) load() error {
	read := func(name string) ([]store.Row, error) { return d.st.Table(name) }
	var err error
	if d.Servers, err = read("servers"); err != nil {
		return err
	}
	if d.Alerts, err = read("alerts"); err != nil {
		return err
	}
	if d.Monitors, err = read("monitors"); err != nil {
		return err
	}
	if d.Templates, err = read("templates"); err != nil {
		return err
	}
	if d.Rules, err = read("rules"); err != nil {
		return err
	}
	if d.Inspections, err = read("inspections"); err != nil {
		return err
	}
	if d.Backups, err = read("backups"); err != nil {
		return err
	}
	if d.Logs, err = read("logs"); err != nil {
		return err
	}
	if d.LLMProviders, err = read("llm_providers"); err != nil {
		return err
	}
	if d.LLMSkills, err = read("llm_skills"); err != nil {
		return err
	}

	settings, err := d.st.TableOne("settings")
	if err != nil {
		return err
	}
	if settings == nil {
		settings = store.Row{"id": 1}
	}
	d.Settings = settings

	// metrics：scope → 采样点
	metricRows, err := d.st.Table("metrics")
	if err != nil {
		return err
	}
	for _, r := range metricRows {
		scope := fmt.Sprint(r["scope"])
		if scope == "" {
			scope = "fleet"
		}
		d.Metrics[scope] = append(d.Metrics[scope], MetricPoint{
			Time:   fmt.Sprint(r["time"]),
			CPU:    numOf(r["cpu"]),
			Memory: numOf(r["memory"]),
			Disk:   numOf(r["disk"]),
		})
	}
	for scope := range d.Metrics {
		pts := d.Metrics[scope]
		// 加载时裁剪：历史遗留的超量采样点不必进内存
		if len(pts) > maxMetricPoints {
			pts = pts[len(pts)-maxMetricPoints:]
			d.Metrics[scope] = pts
		}
		for i := 0; i < len(pts); i++ {
			for j := i + 1; j < len(pts); j++ {
				if pts[j].Time < pts[i].Time {
					pts[i], pts[j] = pts[j], pts[i]
				}
			}
		}
	}

	// app_meta
	metaRows, err := d.st.Table("app_meta")
	if err != nil {
		return err
	}
	for _, r := range metaRows {
		k := fmt.Sprint(r["key"])
		v := fmt.Sprint(r["value"])
		var parsed any
		if err := json.Unmarshal([]byte(v), &parsed); err == nil {
			d.Meta[k] = parsed
		} else {
			d.Meta[k] = v
		}
	}
	return nil
}

func numOf(v any) float64 {
	switch t := v.(type) {
	case float64:
		return t
	case int64:
		return float64(t)
	case int:
		return float64(t)
	case nil:
		return 0
	default:
		return 0
	}
}

// Persist 请求异步落盘（与 Node 版 persist() 的行为一致）。
func (d *DB) Persist() {
	select {
	case d.persistCh <- struct{}{}:
	default:
	}
}

// persistLoop 串行执行写盘，避免并发写 SQLite。
func (d *DB) persistLoop() {
	for range d.persistCh {
		if err := d.saveAll(); err != nil {
			log.Printf("[DB] 写入失败: %v", err)
		}
	}
}

// saveAll 把全部集合同步到 SQLite。
func (d *DB) saveAll() error {
	d.mu.Lock()
	defer d.mu.Unlock()

	// 告警保留策略：内存与数据库同时收敛，避免告警风暴撑爆存储。
	// 已关闭的历史告警优先淘汰，未关闭的告警全部保留。
	d.TrimAlerts()

	tables := map[string][]store.Row{
		"servers": d.Servers, "alerts": d.Alerts, "monitors": d.Monitors,
		"templates": d.Templates, "rules": d.Rules, "inspections": d.Inspections,
		"backups": d.Backups, "logs": d.Logs,
		"llm_providers": d.LLMProviders, "llm_skills": d.LLMSkills,
	}
	for name, rows := range tables {
		if err := d.st.Upsert(name, rows); err != nil {
			return fmt.Errorf("同步 %s 失败: %w", name, err)
		}
	}
	settings := d.Settings
	if settings == nil {
		settings = store.Row{}
	}
	if _, ok := settings["id"]; !ok {
		settings["id"] = 1
	}
	if err := d.st.Upsert("settings", []store.Row{settings}); err != nil {
		return err
	}

	// metrics：整体替换
	//
	// 保留策略：内存侧每个 scope 只保留最近 maxMetricPoints 个点，
	// 但数据库侧必须独立裁剪——否则历史采样点会无限累积
	// （scope 数量随接入主机数增长，每台主机每周期新增一行）。
	metricRows := []store.Row{}
	for scope, pts := range d.Metrics {
		if len(pts) > maxMetricPoints {
			pts = pts[len(pts)-maxMetricPoints:]
		}
		for _, p := range pts {
			metricRows = append(metricRows, store.Row{
				"scope": scope, "time": p.Time,
				"cpu": p.CPU, "memory": p.Memory, "disk": p.Disk,
			})
		}
	}
	if err := d.st.Upsert("metrics", metricRows); err != nil {
		return err
	}

	// app_meta
	metaRows := []store.Row{}
	for k, v := range d.Meta {
		var s string
		switch t := v.(type) {
		case string:
			s = t
		default:
			b, _ := json.Marshal(v)
			s = string(b)
		}
		metaRows = append(metaRows, store.Row{"key": k, "value": s})
	}
	if err := d.st.Upsert("app_meta", metaRows); err != nil {
		return err
	}
	return nil
}

// NowISO 返回当前时间戳。
func NowISO() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z") }

// Lock/Unlock 暴露数据互斥锁，供业务层安全修改集合。
func (d *DB) Lock()   { d.mu.Lock() }
func (d *DB) Unlock() { d.mu.Unlock() }
