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
	metricRows := []store.Row{}
	for scope, pts := range d.Metrics {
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
