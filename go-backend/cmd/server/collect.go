package main

import (
	"encoding/base64"
	"fmt"
	"time"

	"github.com/guanxing/ops/internal/collector"
)

var collectStore *collector.Store

// initCollector 初始化采集存储。
func initCollector() {
	collectStore = collector.NewStore(cfg.DataDir)
}

// registerCollectorRoutes 注册采集相关路由。
func registerCollectorRoutes(r *httpapiRouter) {
	r.GET("/api/collect/sources", func(c *ctxT) (any, error) {
		return map[string]any{"sources": collectStore.List()}, nil
	})

	r.Perm("platform:collect-write").POST("/api/collect/sources", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		kind := trim(body["kind"], 30)
		switch kind {
		case "ssh", "grafana", "zabbix":
		default:
			return nil, badRequest("不支持的采集类型")
		}
		name := trim(body["name"], 120)
		if name == "" {
			return nil, badRequest("请填写数据源名称")
		}
		rec := collector.Source{
			ID: makeID("src"), Kind: kind, Name: name,
			URL:        trim(body["url"], 500),
			Username:   trim(body["username"], 120),
			Password:   trim(body["password"], 200),
			Token:      trim(body["token"], 500),
			Datasource: trim(body["datasource"], 120),
			HostLabel:  trim(body["hostLabel"], 120),
			Enabled:    true,
		}
		if v, ok := body["enabled"].(bool); ok {
			rec.Enabled = v
		}
		saved := collectStore.SaveSource(rec)
		out := saved
		out.Password = ""
		out.Token = ""
		logPlatform("collect", "新增采集数据源 "+name)
		recordAuditSimple(c.Request, "新增采集源", auditCatCollect, name, "新增采集源 "+name)
		return map[string]any{"ok": true, "source": out}, nil
	})

	r.Perm("platform:collect-write").DELETE("/api/collect/sources/:id", func(c *ctxT) (any, error) {
		if !collectStore.RemoveSource(c.Params["id"]) {
			return nil, notFound("数据源不存在")
		}
		logPlatform("collect", "删除采集源 "+c.Params["id"])
		recordAuditSimple(c.Request, "删除采集源", auditCatCollect, c.Params["id"], "删除采集源 "+c.Params["id"])
		return map[string]any{"ok": true}, nil
	})

	r.Perm("platform:collect-write").GET("/api/collect/keys", func(c *ctxT) (any, error) {
		return map[string]any{"keys": collectStore.ListKeys()}, nil
	})

	r.Perm("platform:collect-write").POST("/api/collect/keys", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		name := trim(body["name"], 120)
		// 兼容两种入参：粘贴内容走 content，文件上传走 base64（前端
		// collector-ui.js 的两种提交方式）。
		content := trim(body["content"], 20000)
		if content == "" {
			if b64 := trim(body["base64"], 200000); b64 != "" {
				decoded, derr := base64.StdEncoding.DecodeString(b64)
				if derr != nil {
					return nil, badRequest("base64 内容解码失败")
				}
				content = string(decoded)
			}
		}
		if name == "" || content == "" {
			return nil, badRequest("密钥名称与内容必填")
		}
		entry, err := collectStore.SaveKey(name, content, trim(body["type"], 30))
		if err != nil {
			return nil, badRequest(err.Error())
		}
		logPlatform("collect", "新增 SSH 私钥 "+name)
		recordAuditSimple(c.Request, "新增 SSH 私钥", auditCatCollect, name, "新增 SSH 私钥 "+name)
		return map[string]any{"ok": true, "key": map[string]any{
			"id": entry.ID, "name": entry.Name, "type": entry.Type,
			"bits": entry.Bits, "fingerprint": entry.Fingerprint, "createdAt": entry.CreatedAt,
		}}, nil
	})

	r.Perm("platform:collect-write").DELETE("/api/collect/keys/:id", func(c *ctxT) (any, error) {
		if !collectStore.RemoveKey(c.Params["id"]) {
			return nil, notFound("私钥不存在")
		}
		recordAuditSimple(c.Request, "删除 SSH 私钥", auditCatCollect, c.Params["id"], "删除 SSH 私钥 "+c.Params["id"])
		return map[string]any{"ok": true}, nil
	})

	// 立即执行一次采集
	r.Perm("platform:collect-write").POST("/api/collect/run", func(c *ctxT) (any, error) {
		result := runCollection()
		return map[string]any{
			"ok": true, "probed": result.Probed, "updated": result.Updated,
			"failed": result.Failed, "errors": result.Errors, "at": time.Now().UTC().Format(time.RFC3339),
		}, nil
	})

	// Grafana 数据源列表（代理查询，用于配置界面）
	r.GET("/api/collect/sources/grafana/datasources", func(c *ctxT) (any, error) {
		src := collectStore.FindSource(c.Request.URL.Query().Get("id"))
		if src == nil || src.Kind != "grafana" {
			return nil, notFound("Grafana 数据源不存在")
		}
		list, err := collector.GrafanaDatasources(collector.GrafanaConfig{
			URL: src.URL, Token: src.Token, Username: src.Username, Password: src.Password,
		})
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		return map[string]any{"datasources": list}, nil
	})

	// Zabbix 主机列表
	r.GET("/api/collect/sources/zabbix/hosts", func(c *ctxT) (any, error) {
		src := collectStore.FindSource(c.Request.URL.Query().Get("id"))
		if src == nil || src.Kind != "zabbix" {
			return nil, notFound("Zabbix 数据源不存在")
		}
		cfg := collector.ZabbixConfig{URL: src.URL, Username: src.Username, Password: src.Password}
		token, err := collector.ZabbixLogin(cfg)
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		hosts, err := collector.ZabbixHosts(cfg, token)
		if err != nil {
			return nil, httpapiErr(502, err.Error())
		}
		return map[string]any{"hosts": hosts}, nil
	})
}

// CollectResult 是一次采集的汇总。
type CollectResult struct {
	Probed  int      `json:"probed"`
	Updated int      `json:"updated"`
	Failed  int      `json:"failed"`
	Errors  []string `json:"errors"`
}

// runCollection 执行一次全量采集：按数据源探测并更新主机指标。
func runCollection() CollectResult {
	res := CollectResult{Errors: []string{}}
	for _, src := range collectStore.ListRaw() {
		if !src.Enabled {
			continue
		}
		switch src.Kind {
		case "ssh":
			collectFromSSH(src, &res)
		case "grafana":
			collectFromGrafana(src, &res)
		case "zabbix":
			collectFromZabbix(src, &res)
		}
	}
	return res
}

// collectFromSSH 通过 SSH 探测并更新主机指标。
func collectFromSSH(src collector.Source, res *CollectResult) {
	cfg := collector.SSHConfig{
		Host: src.URL, User: src.Username, Password: src.Password,
	}
	// URL 形如 host:port
	host, port := src.URL, 22
	if h, p, err := splitHostPort(src.URL); err == nil {
		host, port = h, p
	}
	cfg.Host = host
	cfg.Port = port
	if src.Token != "" {
		// token 字段存私钥 id：优先用内容（Node 版内联保存），其次用文件路径
		if content := collectStore.KeyContent(src.Token); content != "" {
			cfg.KeyContent = content
		} else {
			cfg.KeyPath = collectStore.KeyPath(src.Token)
		}
	}
	res.Probed++
	m := collector.SSHProbe(cfg)
	if !m.OK {
		res.Failed++
		res.Errors = append(res.Errors, fmt.Sprintf("%s: %s", src.Name, m.Error))
		return
	}
	applyMetrics(src, m)
	res.Updated++
}

// collectFromGrafana 通过 Grafana 查询指标。
func collectFromGrafana(src collector.Source, res *CollectResult) {
	res.Probed++
	cfg := collector.GrafanaConfig{
		URL: src.URL, Token: src.Token, Username: src.Username, Password: src.Password,
		Datasource: src.Datasource,
	}
	expr := src.HostLabel
	if expr == "" {
		expr = "up"
	}
	series, err := collector.GrafanaQuery(cfg, expr, src.Datasource, "up", src.HostLabel, 0, 0)
	if err != nil {
		res.Failed++
		res.Errors = append(res.Errors, fmt.Sprintf("%s: %v", src.Name, err))
		return
	}
	m := collector.Metrics{OK: true}
	for _, point := range series {
		if len(point) < 3 {
			continue
		}
		v, _ := point[2].(float64)
		if m.CPU == 0 {
			m.CPU = v
		} else if m.Memory == 0 {
			m.Memory = v
		} else if m.Disk == 0 {
			m.Disk = v
		}
	}
	applyMetrics(src, m)
	res.Updated++
}

// collectFromZabbix 通过 Zabbix 读取指标。
func collectFromZabbix(src collector.Source, res *CollectResult) {
	res.Probed++
	cfg := collector.ZabbixConfig{URL: src.URL, Username: src.Username, Password: src.Password}
	token, err := collector.ZabbixLogin(cfg)
	if err != nil {
		res.Failed++
		res.Errors = append(res.Errors, fmt.Sprintf("%s: %v", src.Name, err))
		return
	}
	hosts, err := collector.ZabbixHosts(cfg, token)
	if err != nil {
		res.Failed++
		res.Errors = append(res.Errors, fmt.Sprintf("%s: %v", src.Name, err))
		return
	}
	ids := make([]string, 0, len(hosts))
	for _, h := range hosts {
		ids = append(ids, fmt.Sprint(h["hostid"]))
	}
	items, err := collector.ZabbixMetrics(cfg, token, ids, nil)
	if err != nil {
		res.Failed++
		res.Errors = append(res.Errors, fmt.Sprintf("%s: %v", src.Name, err))
		return
	}
	m := collector.Metrics{OK: true}
	for _, it := range items {
		v, ok := it["lastvalue"].(float64)
		if !ok {
			continue
		}
		switch fmt.Sprint(it["key_"]) {
		case "system.cpu.util":
			m.CPU = v
		case "vm.memory.util":
			m.Memory = v
		default:
			if m.Disk == 0 {
				m.Disk = v
			}
		}
	}
	applyMetrics(src, m)
	res.Updated++
}

// applyMetrics 把采集到的指标写回对应主机。
func applyMetrics(src collector.Source, m collector.Metrics) {
	d.Lock()
	defer d.Unlock()
	for _, s := range d.Servers {
		if src.HostLabel != "" && fmt.Sprint(s["ip"]) != src.HostLabel && fmt.Sprint(s["name"]) != src.HostLabel {
			continue
		}
		if src.HostLabel == "" {
			continue
		}
		s["cpu"] = m.CPU
		s["memory"] = m.Memory
		s["disk"] = m.Disk
		s["lastSeen"] = nowTime().UTC().Format("2006-01-02T15:04:05.000Z")
		if m.OS != "" {
			s["os"] = m.OS
		}
		if m.Hostname != "" {
			s["hostname"] = m.Hostname
		}
	}
}

// splitHostPort 拆分 host:port。
func splitHostPort(s string) (string, int, error) {
	i := lastIndexByte(s, ':')
	if i < 0 {
		return s, 22, nil
	}
	port := 22
	fmt.Sscanf(s[i+1:], "%d", &port)
	return s[:i], port, nil
}

// lastIndexByte 返回字节最后出现的位置。
func lastIndexByte(s string, b byte) int {
	for i := len(s) - 1; i >= 0; i-- {
		if s[i] == b {
			return i
		}
	}
	return -1
}
