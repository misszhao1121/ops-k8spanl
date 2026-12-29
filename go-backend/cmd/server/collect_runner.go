package main

// collect_runner.go — 主机采集编排与调度（复刻 Node 版 collector-runner.js + server.js:1120）
//
// 与 collect.go 的区别：
//   collect.go 处理「采集源」（/api/collect/sources，Grafana/Zabbix 数据源，按 src.HostLabel 匹配主机）；
//   本文件处理「主机采集配置」（server.collect，即每台服务器自己的 mode/ssh/interval），
//   这是前端「采集配置」页真正配置的东西，也是 SSH 探测的主路径。
//
// Node 基线对应实现：
//   - collector-runner.js:62-153  runCollection()：按 host 的 collect.mode 分派 SSH / Grafana / Zabbix
//   - collector-runner.js:156-166 applyMetrics()：把探测结果写回主机记录（含 status=online、lastSeen）
//   - collector-runner.js:169-184 pushMetric()/evaluateFleet()：追加指标点
//   - server.js:1120 定时器：COLLECT_ENABLED!=='0' 时每 COLLECT_INTERVAL（默认 60）秒跑一轮

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/guanxing/ops/internal/collector"
	"github.com/guanxing/ops/internal/db"
	"github.com/guanxing/ops/internal/store"
)

// dbNowISO 返回与 Node 版一致的 ISO 时间串。
func dbNowISO() string { return db.NowISO() }

// numOf 读取数值字段（缺省 0）。
func numOf(v any) float64 {
	switch n := v.(type) {
	case float64:
		return n
	case float32:
		return float64(n)
	case int:
		return float64(n)
	case int64:
		return float64(n)
	case json.Number:
		f, _ := n.Float64()
		return f
	case string:
		return parseFloat(n)
	}
	return 0
}

// truncate 截断字符串到 n 个字符（按 rune 计）。
func truncate(s string, n int) string {
	if n <= 0 {
		return ""
	}
	rs := []rune(s)
	if len(rs) <= n {
		return s
	}
	return string(rs[:n])
}

// probeGrafanaHost 从 Grafana 采集单台主机的指标（对应 Node collector-runner.js applyGrafana）。
//
// 与 collect.go 里 collectFromGrafana 的差别：那个按采集源的 HostLabel 广播写回，
// 这个针对某台主机，用主机 IP/名称/hostname 作为 hostLabel 精确查询。
func probeGrafanaHost(src collector.Source, expr, datasource, hostLabel string, s map[string]any) collector.Metrics {
	cfg := collector.GrafanaConfig{
		URL: src.URL, Token: src.Token, Username: src.Username, Password: src.Password,
		Datasource: datasource,
	}
	if cfg.Datasource == "" {
		cfg.Datasource = src.Datasource
	}
	// 未显式指定 hostLabel 时，用主机自身标识回退
	if hostLabel == "" {
		hostLabel = trim(s["ip"], 200)
	}
	series, err := collector.GrafanaQuery(cfg, expr, cfg.Datasource, "value", hostLabel, 0, 0)
	if err != nil {
		return collector.Metrics{OK: false, Error: err.Error()}
	}
	m := collector.Metrics{OK: true}
	// 按指标名归类（对应 Node applyGrafana 的 metric 关键字匹配）
	for _, point := range series {
		if len(point) < 3 {
			continue
		}
		v, ok := point[2].(float64)
		if !ok {
			continue
		}
		name := ""
		if len(point) > 0 {
			if s, isStr := point[0].(string); isStr {
				name = strings.ToLower(s)
			}
		}
		switch {
		case strings.Contains(name, "cpu"):
			m.CPU = v
		case strings.Contains(name, "memory") || strings.Contains(name, "mem"):
			m.Memory = v
		case strings.Contains(name, "disk") || strings.Contains(name, "filesystem"):
			m.Disk = v
		default:
			// 无指标名时按出现顺序回填（兼容单序列场景）
			if m.CPU == 0 {
				m.CPU = v
			} else if m.Memory == 0 {
				m.Memory = v
			} else if m.Disk == 0 {
				m.Disk = v
			}
		}
	}
	if m.CPU == 0 && m.Memory == 0 && m.Disk == 0 {
		return collector.Metrics{OK: false, Error: "未查询到该主机的指标数据"}
	}
	return m
}

// probeZabbixHost 从 Zabbix 采集单台主机的指标（对应 Node collector-runner.js applyZabbix）。
// hostid 显式给出时按 hostid 精确匹配，否则按主机名/IP 匹配。
func probeZabbixHost(src collector.Source, hostid string, s map[string]any) collector.Metrics {
	cfg := collector.ZabbixConfig{URL: src.URL, Username: src.Username, Password: src.Password}
	token, err := collector.ZabbixLogin(cfg)
	if err != nil {
		return collector.Metrics{OK: false, Error: err.Error()}
	}
	hosts, err := collector.ZabbixHosts(cfg, token)
	if err != nil {
		return collector.Metrics{OK: false, Error: err.Error()}
	}
	// 定位目标主机：优先 hostid，其次 host 名 / IP / 记录名
	aliases := map[string]bool{}
	for _, k := range []string{"ip", "name", "hostname"} {
		if v := trim(s[k], 200); v != "" {
			aliases[v] = true
			aliases[strings.ToLower(v)] = true
		}
	}
	matched := make([]string, 0, 1)
	for _, h := range hosts {
		hid := fmt.Sprint(h["hostid"])
		if hostid != "" {
			if hid == hostid {
				matched = append(matched, hid)
			}
			continue
		}
		for _, k := range []string{"host", "name"} {
			hv := fmt.Sprint(h[k])
			if hv == "" || hv == "<nil>" {
				continue
			}
			if aliases[hv] || aliases[strings.ToLower(hv)] {
				matched = append(matched, hid)
				break
			}
		}
	}
	if len(matched) == 0 {
		return collector.Metrics{OK: false, Error: "Zabbix 中未找到匹配该主机的主机记录"}
	}
	items, err := collector.ZabbixMetrics(cfg, token, matched, nil)
	if err != nil {
		return collector.Metrics{OK: false, Error: err.Error()}
	}
	m := collector.Metrics{OK: true}
	for _, it := range items {
		v, ok := it["lastvalue"].(float64)
		if !ok {
			continue
		}
		k := strings.ToLower(fmt.Sprint(it["key_"]))
		if k == "<nil>" {
			k = ""
		}
		switch {
		case strings.Contains(k, "cpu"):
			m.CPU = v
		case strings.Contains(k, "memory"):
			m.Memory = v
		case strings.Contains(k, "fs.size") || strings.Contains(k, "disk"):
			// vfs.fs.size[/,pfree] 是空闲百分比，用 100-free 得使用率
			if strings.Contains(k, "pfree") {
				m.Disk = round1(100 - v)
			} else {
				m.Disk = v
			}
		}
	}
	if m.CPU == 0 && m.Memory == 0 && m.Disk == 0 {
		return collector.Metrics{OK: false, Error: "未读取到该主机的指标项"}
	}
	return m
}

// HostCollectResult 是一轮主机采集的汇总（对应 Node 的 lastCollectResult）。
type HostCollectResult struct {
	Probed  int      `json:"probed"`
	Updated int      `json:"updated"`
	Failed  int      `json:"failed"`
	Errors  []string `json:"errors"`
	At      string   `json:"at"`
}

// lastHostCollect 保存最近一轮主机采集结果，供 /api/collect/status 等查询。
var lastHostCollect = struct {
	mu sync.RWMutex
	v  *HostCollectResult
}{}

// setLastHostCollect 记录最近一轮采集结果。
func setLastHostCollect(r *HostCollectResult) {
	lastHostCollect.mu.Lock()
	lastHostCollect.v = r
	lastHostCollect.mu.Unlock()
}

// LastHostCollectResult 返回最近一轮采集结果（可能为 nil）。
func LastHostCollectResult() *HostCollectResult {
	lastHostCollect.mu.RLock()
	defer lastHostCollect.mu.RUnlock()
	return lastHostCollect.v
}

// clampPct 把百分比限制在 0-100。
func clampPct(v float64) float64 {
	if v < 0 {
		return 0
	}
	if v > 100 {
		return 100
	}
	return v
}

// collectModeOf 读取主机的采集方式与配置。
func collectModeOf(s map[string]any) (mode string, enabled bool, cfg map[string]any) {
	c, _ := s["collect"].(map[string]any)
	if c == nil {
		return "", false, nil
	}
	mode = trim(c["mode"], 40)
	// enabled 缺省视为启用（Node: collect.enabled !== false）
	enabled = true
	if v, ok := c["enabled"]; ok && v != nil {
		if b, isBool := v.(bool); isBool {
			enabled = b
		}
	}
	return mode, enabled, c
}

// intervalOf 读取主机的采集间隔（秒），缺省 600。
func intervalOf(cfg map[string]any) int {
	if cfg == nil {
		return 600
	}
	switch v := cfg["interval"].(type) {
	case float64:
		if v >= 30 {
			return int(v)
		}
	case int:
		if v >= 30 {
			return v
		}
	}
	return 600
}

// sshConfigOf 从主机记录构造 SSH 配置（host/port/user/password/keyId/keyPath/command）。
// 对应 Node collector-runner.js:78-86：host 留空则用服务器 IP，keyId 引用已保存私钥。
func sshConfigOf(s map[string]any, cfg map[string]any, res *HostCollectResult) collector.SSHConfig {
	sc, _ := cfg["ssh"].(map[string]any)
	if sc == nil {
		sc = map[string]any{}
	}
	out := collector.SSHConfig{
		Host:     trim(sc["host"], 200),
		User:     trim(sc["user"], 120),
		Password: trim(sc["password"], 200),
		KeyPath:  trim(sc["keyPath"], 500),
	}
	if out.Host == "" {
		out.Host = trim(s["ip"], 200)
	}
	if p := intOfField(sc["port"], 0); p > 0 {
		out.Port = p
	} else {
		out.Port = 22
	}
	if out.User == "" {
		out.User = "root"
	}
	// 私钥：keyId 引用已保存私钥内容；Node 版优先用内联内容，其次文件路径
	if keyID := trim(sc["keyId"], 120); keyID != "" {
		if content := collectStore.KeyContent(keyID); content != "" {
			out.KeyContent = content
		} else if path := collectStore.KeyPath(keyID); path != "" {
			out.KeyPath = path
		} else if res != nil {
			res.Errors = append(res.Errors,
				fmt.Sprintf("%s: 引用的私钥不存在（%s）", trim(s["name"], 200), keyID))
		}
	}
	return out
}

// applyHostMetrics 把采集到的指标写回主机记录（对应 Node collector-runner.js:156-166）。
//
// 与旧 applyMetrics 的关键区别：这里不要求 HostLabel 匹配，指标直接来自该主机自己的
// collect.ssh 配置，因此是「一对一」写回，不存在匹配失败导致永不更新的问题。
//
// 调用方必须已持有 d 的写锁。
func applyHostMetrics(s map[string]any, m collector.Metrics, at string) {
	s["cpu"] = round1(clampPct(m.CPU))
	s["memory"] = round1(clampPct(m.Memory))
	s["disk"] = round1(clampPct(m.Disk))
	s["status"] = "online"
	s["lastSeen"] = at
	if m.OS != "" {
		s["os"] = truncate(m.OS, 90)
	}
	if m.Hostname != "" {
		s["hostname"] = truncate(m.Hostname, 90)
	}
}

// pushHostMetric 追加单机指标点（对应 Node pushMetric，保留 288 点）。
// 调用方必须已持有 d 的写锁。
func pushHostMetric(d *db.DB, id string, s map[string]any, at string) {
	pt := db.MetricPoint{
		Time:   at,
		CPU:    numOf(s["cpu"]),
		Memory: numOf(s["memory"]),
		Disk:   numOf(s["disk"]),
	}
	if d.Metrics == nil {
		d.Metrics = map[string][]db.MetricPoint{}
	}
	list := append(d.Metrics[id], pt)
	if len(list) > 288 {
		list = list[len(list)-288:]
	}
	d.Metrics[id] = list
}

// evaluateFleetMetrics 汇总在线主机指标（对应 Node evaluateFleet）。
// 调用方必须已持有 d 的写锁。
func evaluateFleetMetrics(d *db.DB, at string) {
	var n int
	var cpu, mem, disk float64
	for _, s := range d.Servers {
		if trim(s["status"], 20) != "online" {
			continue
		}
		n++
		cpu += numOf(s["cpu"])
		mem += numOf(s["memory"])
		disk += numOf(s["disk"])
	}
	den := float64(n)
	if den == 0 {
		den = 1
	}
	pt := db.MetricPoint{Time: at, CPU: round1(cpu / den), Memory: round1(mem / den), Disk: round1(disk / den)}
	if d.Metrics == nil {
		d.Metrics = map[string][]db.MetricPoint{}
	}
	list := append(d.Metrics["fleet"], pt)
	if len(list) > 288 {
		list = list[len(list)-288:]
	}
	d.Metrics["fleet"] = list
}

// runHostCollection 执行一轮主机采集（对应 Node collector-runner.js runCollection）。
// 按每台主机的 collect.mode 分派：ssh（首选）/ grafana / zabbix / agent（被动，不主动采集）。
func runHostCollection() *HostCollectResult {
	res := &HostCollectResult{Errors: []string{}, At: dbNowISO()}

	// 快照主机列表，避免持锁做网络 IO
	d.Lock()
	servers := make([]map[string]any, 0, len(d.Servers))
	for _, s := range d.Servers {
		servers = append(servers, s)
	}
	d.Unlock()

	if len(servers) == 0 {
		setLastHostCollect(res)
		return res
	}

	// 并发执行 SSH 探测（每台主机一个 goroutine），结果先收齐再统一写回
	type outcome struct {
		srv  map[string]any
		id   string
		m    collector.Metrics
		ok   bool
		note string
	}
	var mu sync.Mutex
	var wg sync.WaitGroup
	outcomes := make([]outcome, 0, len(servers))

	// 采集源（Grafana / Zabbix）按 sourceId 引用，需要先读一次
	sources := collectStore.ListRaw()
	findSource := func(id string) *collector.Source {
		for i := range sources {
			if sources[i].ID == id {
				return &sources[i]
			}
		}
		return nil
	}

	for _, s := range servers {
		mode, enabled, cfg := collectModeOf(s)
		if !enabled || mode == "" || mode == "agent" {
			continue // agent 模式是被动上报，不主动采集
		}
		id := trim(s["id"], 200)

		switch mode {
		case "ssh":
			wg.Add(1)
			go func(s map[string]any, id string, cfg map[string]any) {
				defer wg.Done()
				sc := sshConfigOf(s, cfg, res)
				// 自定义探测命令（Node: collect.ssh.command），SSHProbe 已支持 cfg.Command
				sc.Command = trim(cfg["command"], 2000)
				if sshc, ok := cfg["ssh"].(map[string]any); ok {
					sc.Command = trim(sshc["command"], 2000)
				}
				m := collector.SSHProbe(sc)
				mu.Lock()
				outcomes = append(outcomes, outcome{srv: s, id: id, m: m, ok: m.OK, note: m.Error})
				mu.Unlock()
			}(s, id, cfg)

		case "grafana":
			wg.Add(1)
			go func(s map[string]any, id string, cfg map[string]any) {
				defer wg.Done()
				g, _ := cfg["grafana"].(map[string]any)
				if g == nil {
					g = map[string]any{}
				}
				src := findSource(trim(g["sourceId"], 200))
				if src == nil {
					mu.Lock()
					outcomes = append(outcomes, outcome{srv: s, id: id, ok: false, note: "采集源未配置"})
					mu.Unlock()
					return
				}
				expr := trim(g["expr"], 2000)
				if expr == "" {
					expr = "up"
				}
				m := probeGrafanaHost(*src, expr, trim(g["datasource"], 200), trim(g["hostLabel"], 200), s)
				mu.Lock()
				outcomes = append(outcomes, outcome{srv: s, id: id, m: m, ok: m.OK, note: m.Error})
				mu.Unlock()
			}(s, id, cfg)

		case "zabbix":
			wg.Add(1)
			go func(s map[string]any, id string, cfg map[string]any) {
				defer wg.Done()
				z, _ := cfg["zabbix"].(map[string]any)
				if z == nil {
					z = map[string]any{}
				}
				src := findSource(trim(z["sourceId"], 200))
				if src == nil {
					mu.Lock()
					outcomes = append(outcomes, outcome{srv: s, id: id, ok: false, note: "采集源未配置"})
					mu.Unlock()
					return
				}
				m := probeZabbixHost(*src, trim(z["hostid"], 200), s)
				mu.Lock()
				outcomes = append(outcomes, outcome{srv: s, id: id, m: m, ok: m.OK, note: m.Error})
				mu.Unlock()
			}(s, id, cfg)
		}
	}
	wg.Wait()

	// 统一写回
	at := dbNowISO()
	d.Lock()
	for _, o := range outcomes {
		res.Probed++
		if !o.ok {
			res.Failed++
			if o.note != "" {
				res.Errors = append(res.Errors, fmt.Sprintf("%s: %s", trim(o.srv["name"], 200), o.note))
			}
			continue
		}
		applyHostMetrics(o.srv, o.m, at)
		res.Updated++
	}
	// 指标点：仅对刚更新过的（lastSeen 在 120 秒内）追加，口径与 Node 一致
	for _, s := range d.Servers {
		mode, _, _ := collectModeOf(s)
		if mode != "ssh" && mode != "grafana" && mode != "zabbix" {
			continue
		}
		ls := trim(s["lastSeen"], 60)
		if ls == "" {
			continue
		}
		t, err := time.Parse(time.RFC3339, ls)
		if err != nil || time.Since(t) >= 120*time.Second {
			continue
		}
		// 每个采集周期只追加一个点：按分钟去重，避免重复刷新页面时重复入点
		id := trim(s["id"], 200)
		last := d.Metrics[id]
		if len(last) > 0 && last[len(last)-1].Time == at {
			continue
		}
		pushHostMetric(d, id, s, at)
	}
	if res.Updated > 0 {
		evaluateFleetMetrics(d, at)
	}
	// 采集到的主机快照，用于锁外做规则评估
	updatedServers := make([]store.Row, 0, len(outcomes))
	for _, o := range outcomes {
		if o.ok {
			row := store.Row{}
			for k, v := range o.srv {
				row[k] = v
			}
			updatedServers = append(updatedServers, row)
		}
	}
	d.Unlock()

	// 告警规则自动评估：必须在解锁后执行，评估函数内部会加锁
	for _, s := range updatedServers {
		evaluateMetrics(s)
	}

	if res.Updated > 0 {
		d.Persist()
	}
	setLastHostCollect(res)
	if res.Probed > 0 {
		logPlatform("collector", fmt.Sprintf("主机采集完成：探测 %d 台，更新 %d 条，失败 %d 条",
			res.Probed, res.Updated, res.Failed))
	}
	return res
}

// collectDueHosts 判断是否有到期的采集任务（用于定时器避免空转）。
func collectDueHosts() bool {
	d.Lock()
	defer d.Unlock()
	for _, s := range d.Servers {
		mode, enabled, cfg := collectModeOf(s)
		if !enabled || mode == "" || mode == "agent" {
			continue
		}
		if mode != "ssh" && mode != "grafana" && mode != "zabbix" {
			continue
		}
		// 从未采集过，或已超过间隔
		ls := trim(s["lastSeen"], 60)
		if ls == "" {
			return true
		}
		t, err := time.Parse(time.RFC3339, ls)
		if err != nil {
			return true
		}
		if time.Since(t) >= time.Duration(intervalOf(cfg))*time.Second {
			return true
		}
	}
	return false
}

// startCollectScheduler 启动主机采集定时器（对应 Node server.js:1120）。
//
// 环境变量：
//
//	COLLECT_ENABLED=0  关闭自动采集
//	COLLECT_INTERVAL   调度间隔秒数，默认 60（Node 用 Math.max(30, value||60)）
func startCollectScheduler() {
	if cfg.Get("COLLECT_ENABLED") == "0" {
		logPlatform("collector", "自动采集已关闭（COLLECT_ENABLED=0）")
		return
	}
	interval := 60
	if v := cfg.Get("COLLECT_INTERVAL"); v != "" {
		if n, err := parseIntSafe(v); err == nil && n >= 30 {
			interval = n
		}
	}
	logPlatform("collector", fmt.Sprintf("自动采集已启动：每 %d 秒检查一次", interval))

	go func() {
		// 启动后先跑一轮，让页面立刻有数据（不必等一个完整间隔）
		if collectDueHosts() {
			runHostCollection()
		}
		tk := time.NewTicker(time.Duration(interval) * time.Second)
		defer tk.Stop()
		for range tk.C {
			if !collectDueHosts() {
				continue
			}
			func() {
				defer func() {
					if r := recover(); r != nil {
						logPlatform("collector", fmt.Sprintf("采集异常：%v", r))
					}
				}()
				runHostCollection()
			}()
		}
	}()
}

// parseIntSafe 解析整数。
func parseIntSafe(s string) (int, error) {
	var n int
	_, err := fmt.Sscanf(strings.TrimSpace(s), "%d", &n)
	return n, err
}

// sortedMetricTimes 便于测试：返回指标点时间序列。
func sortedMetricTimes(points []db.MetricPoint) []string {
	out := make([]string, len(points))
	for i, p := range points {
		out[i] = p.Time
	}
	sort.Strings(out)
	return out
}
