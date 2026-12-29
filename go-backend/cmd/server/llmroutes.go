package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"github.com/guanxing/ops/internal/agent"
	"github.com/guanxing/ops/internal/db"
	"github.com/guanxing/ops/internal/llm"
	"github.com/guanxing/ops/internal/skills"
	"github.com/guanxing/ops/internal/store"
)

var llmClient *llm.Client
var skillEng *SkillEngine

// activeProvider 返回当前启用的大模型接口。
func activeProvider() llm.Provider {
	d.Lock()
	rows := d.LLMProviders
	d.Unlock()
	for _, r := range rows {
		if boolOf(r["is_active"]) {
			return llm.ProviderFromRow(r)
		}
	}
	return llm.Provider{}
}

// registerLLMRoutes 注册大模型与 Agent 路由。
func registerLLMRoutes(r *httpapiRouter) {
	// ---- 接口配置 ----
	r.GET("/api/llm/providers", func(c *ctxT) (any, error) {
		d.Lock()
		rows := d.LLMProviders
		d.Unlock()
		out := []map[string]any{}
		for _, row := range rows {
			p := llm.ProviderFromRow(row)
			out = append(out, llm.Sanitize(p))
		}
		return map[string]any{"providers": out}, nil
	})

	r.Perm("platform:settings").POST("/api/llm/providers", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		kind := trim(body["kind"], 20)
		if kind != "builtin" && kind != "openai" && kind != "azure" {
			kind = "openai"
		}
		name := trim(body["name"], 120)
		if name == "" {
			name = "新接口"
		}
		baseURL := trim(body["base_url"], 500)
		model := trim(body["model"], 120)
		if kind != "builtin" {
			if baseURL == "" {
				return nil, badRequest("接口地址必填")
			}
			if model == "" {
				return nil, badRequest("模型名称必填")
			}
		}
		enc := ""
		if kind != "builtin" {
			enc = llmClient.EncryptKey(trim(body["api_key"], 500))
		}
		rec := store.Row{
			"id": makeID("llm"), "name": name, "kind": kind,
			"api_key_encrypted": enc, "base_url": baseURL, "model": model,
			"temperature": boundFloat(body["temperature"], 0, 2, 0.7),
			"timeout_sec": int(boundFloat(body["timeout_sec"], 5, 300, 60)),
			"is_active":   boolOf(body["is_active"]),
			"created_at":  db.NowISO(),
		}
		d.Lock()
		d.LLMProviders = append([]store.Row{rec}, d.LLMProviders...)
		d.Unlock()
		logPlatform("llm", fmt.Sprintf("新增大模型接口 %s（%s）", name, kind))
		d.Persist()
		return llm.Sanitize(llm.ProviderFromRow(rec)), nil
	})

	r.Perm("platform:settings").PATCH("/api/llm/providers/:id", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		id := c.Params["id"]
		d.Lock()
		var target store.Row
		for i := range d.LLMProviders {
			if fmt.Sprint(d.LLMProviders[i]["id"]) == id {
				target = d.LLMProviders[i]
				break
			}
		}
		if target == nil {
			d.Unlock()
			return nil, notFound("接口不存在")
		}
		if v, ok := body["name"]; ok {
			target["name"] = trim(v, 120)
		}
		if v, ok := body["kind"]; ok {
			k := trim(v, 20)
			if k == "builtin" || k == "openai" || k == "azure" {
				target["kind"] = k
			}
		}
		if v, ok := body["base_url"]; ok {
			target["base_url"] = trim(v, 500)
		}
		if v, ok := body["model"]; ok {
			target["model"] = trim(v, 120)
		}
		if v, ok := body["temperature"]; ok {
			target["temperature"] = boundFloat(v, 0, 2, 0.7)
		}
		if v, ok := body["timeout_sec"]; ok {
			target["timeout_sec"] = int(boundFloat(v, 5, 300, 60))
		}
		if v, ok := body["is_active"]; ok {
			target["is_active"] = boolOf(v)
		}
		if key := trim(body["api_key"], 500); key != "" {
			target["api_key_encrypted"] = llmClient.EncryptKey(key)
		}
		if v, ok := body["set_active"]; ok {
			if boolOf(v) {
				for i := range d.LLMProviders {
					d.LLMProviders[i]["is_active"] = false
				}
			}
			target["is_active"] = boolOf(v)
		}
		rec := target
		d.Unlock()
		logPlatform("llm", fmt.Sprintf("更新大模型接口 %v", rec["name"]))
		d.Persist()
		return llm.Sanitize(llm.ProviderFromRow(rec)), nil
	})

	r.Perm("platform:settings").DELETE("/api/llm/providers/:id", func(c *ctxT) (any, error) {
		id := c.Params["id"]
		d.Lock()
		out := d.LLMProviders[:0]
		found := false
		for _, row := range d.LLMProviders {
			if fmt.Sprint(row["id"]) == id {
				found = true
				continue
			}
			out = append(out, row)
		}
		d.LLMProviders = out
		d.Unlock()
		if !found {
			return nil, notFound("接口不存在")
		}
		logPlatform("llm", "删除大模型接口 "+id)
		d.Persist()
		return map[string]any{"ok": true}, nil
	})

	// ---- 连接测试 ----
	r.Perm("platform:settings").POST("/api/llm/providers/:id/test", func(c *ctxT) (any, error) {
		id := c.Params["id"]
		d.Lock()
		var target store.Row
		for i := range d.LLMProviders {
			if fmt.Sprint(d.LLMProviders[i]["id"]) == id {
				target = d.LLMProviders[i]
				break
			}
		}
		d.Unlock()
		if target == nil {
			return nil, notFound("接口不存在")
		}
		p := llm.ProviderFromRow(target)
		if p.Kind == "builtin" {
			return map[string]any{"ok": true, "reply": "内置本地规则接口，无需连接测试。", "provider": p.Name}, nil
		}
		if p.BaseURL == "" {
			return map[string]any{"ok": false, "error": "未配置接口地址", "provider": p.Name}, nil
		}
		if p.Model == "" {
			return map[string]any{"ok": false, "error": "未配置模型名称", "provider": p.Name}, nil
		}
		if p.APIKeyEncrypted == "" {
			return map[string]any{"ok": false, "error": "未配置 API 密钥", "provider": p.Name}, nil
		}
		started := nowTime()
		reply, err := llmClient.ChatComplete(p, []llm.Message{{Role: "user", Content: "连接测试，请只回复：OK"}}, nil)
		if err != nil {
			logPlatform("llm", fmt.Sprintf("连接测试失败 %s：%v", p.Name, err))
			return map[string]any{"ok": false, "error": err.Error(), "provider": p.Name}, nil
		}
		ms := nowTime().Sub(started).Milliseconds()
		logPlatform("llm", fmt.Sprintf("连接测试成功 %s（%dms）", p.Name, ms))
		out := map[string]any{
			"ok": true, "reply": reply, "latency": ms, "provider": p.Name,
		}
		if strings.TrimSpace(reply) == "" {
			out["reply"] = "（模型已响应但未返回正文：连接与鉴权正常；若为推理模型属正常现象）"
			out["empty"] = true
		}
		return out, nil
	})

	// ---- 技能记忆库 ----
	r.GET("/api/llm/skills", func(c *ctxT) (any, error) {
		list := skillEng.all()
		out := []map[string]any{}
		for _, s := range list {
			// 字段名与 Node 版 skillEngine.all() 输出严格一致：
			// createdAt / updatedAt / rate（rate 恒存在，未使用时为 null）
			rate := any(nil)
			if s.UseCount > 0 {
				rate = s.SuccessCount * 100 / s.UseCount
			}
			out = append(out, map[string]any{
				"id": s.ID, "name": s.Name, "description": s.Description,
				"keywords": s.Keywords, "steps": s.Steps,
				"use_count": s.UseCount, "success_count": s.SuccessCount,
				"enabled": s.Enabled, "createdAt": s.CreatedAt, "updatedAt": s.UpdatedAt,
				"rate": rate,
			})
		}
		return map[string]any{"skills": out}, nil
	})

	r.Perm("platform:settings").POST("/api/llm/skills", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		name := trim(body["name"], 120)
		if name == "" {
			return nil, badRequest("技能名称必填")
		}
		var steps []skills.Step
		if v, ok := body["steps"]; ok {
			steps, _ = stepsFromAny(v)
		}
		rec, err := skillEng.Save(name, trim(body["description"], 500), skillKeywords(body["keywords"]), steps)
		if err != nil {
			return nil, badRequest(err.Error())
		}
		return rec, nil
	})

	r.Perm("platform:settings").PATCH("/api/llm/skills/:id", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		rec, err := skillEng.Update(c.Params["id"], body)
		if err != nil {
			return nil, notFound(err.Error())
		}
		return rec, nil
	})

	r.Perm("platform:settings").DELETE("/api/llm/skills/:id", func(c *ctxT) (any, error) {
		if !skillEng.Remove(c.Params["id"]) {
			return nil, notFound("技能不存在")
		}
		return map[string]any{"ok": true}, nil
	})

	r.GET("/api/llm/skills/search", func(c *ctxT) (any, error) {
		q := c.Request.URL.Query().Get("q")
		limit := int(boundFloat(parseFloat(c.Request.URL.Query().Get("limit")), 1, 10, 5))
		matches := skillEng.Search(q, limit)
		out := []map[string]any{}
		for _, m := range matches {
			out = append(out, map[string]any{
				"id": m.Skill.ID, "name": m.Skill.Name, "description": m.Skill.Description,
				"keywords": m.Skill.Keywords, "steps": m.Skill.Steps,
				"score":     float64(int(m.Score*100+0.5)) / 100,
				"use_count": m.Skill.UseCount, "success_count": m.Skill.SuccessCount,
			})
		}
		return map[string]any{"query": q, "matches": out}, nil
	})

	// ---- 问答（非流式） ----
	r.POST("/api/llm/chat", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		q := trim(body["question"], 4000)
		if q == "" {
			return nil, badRequest("问题不能为空")
		}
		p := activeProvider()
		if p.ID == "" || p.Kind == "builtin" {
			return map[string]any{
				"answer": assistantReply(q), "provider": "builtin", "finish_reason": "builtin",
			}, nil
		}
		messages := []llm.Message{
			{Role: "system", Content: fmt.Sprintf("你是一名运维助手，基于以下平台数据作答。当前有 %d 台服务器、%d 项服务监控、%d 条待处理告警。回答要简洁、可操作，优先给出具体命令或检查步骤。", len(d.Servers), len(d.Monitors), countOpenAlerts())},
		}
		messages = append(messages, parseChatHistory(body)...)
		messages = append(messages, llm.Message{Role: "user", Content: q})
		answer, err := llmClient.ChatComplete(p, messages, nil)
		if err != nil {
			logPlatform("llm", fmt.Sprintf("大模型 %s 调用失败：%v", p.Name, err))
			return map[string]any{
				"answer": assistantReply(q), "provider": "builtin",
				"finish_reason": "fallback", "error": err.Error(),
			}, nil
		}
		return map[string]any{"answer": answer, "provider": p.Name, "finish_reason": "stop"}, nil
	})

	// ---- Agent 执行（非流式） ----
	// ---- 流式问答（SSE，与 Node 版 /llm/chat/stream 一致）----
	r.POST("/api/llm/chat/stream", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		q := trim(body["question"], 4000)
		if q == "" {
			return nil, badRequest("问题不能为空")
		}
		w := c.Writer
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("X-Accel-Buffering", "no")
		w.WriteHeader(200)
		flusher, _ := w.(http.Flusher)
		emit := func(payload map[string]any) {
			b, _ := json.Marshal(payload)
			_, _ = fmt.Fprintf(w, "data:%s\n\n", b)
			if flusher != nil {
				flusher.Flush()
			}
		}

		p := activeProvider()
		if p.ID == "" || p.Kind == "builtin" {
			emit(map[string]any{"text": assistantReply(q), "provider": "builtin"})
			return nil, nil
		}
		messages := []llm.Message{
			{Role: "system", Content: fmt.Sprintf("你是一名运维助手，基于平台数据作答。当前有 %d 台服务器、%d 项服务监控、%d 条待处理告警。回答要简洁、可操作，优先给出具体命令或检查步骤。", len(d.Servers), len(d.Monitors), countOpenAlerts())},
		}
		messages = append(messages, parseChatHistory(body)...)
		messages = append(messages, llm.Message{Role: "user", Content: q})
		extra, _ := body["extra"].(map[string]any)
		err = llmClient.Stream(p, messages, extra, "", func(delta string) error {
			emit(map[string]any{"text": delta, "provider": p.Name})
			return nil
		})
		if err != nil {
			logPlatform("llm", fmt.Sprintf("流式问答失败：%v", err))
			emit(map[string]any{"text": "", "error": err.Error(), "provider": "builtin"})
		}
		return nil, nil
	})

	r.POST("/api/llm/agent", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		q := trim(body["question"], 2000)
		if q == "" {
			return nil, badRequest("问题不能为空")
		}
		p := activeProvider()
		if p.ID == "" || p.Kind == "builtin" {
			return map[string]any{
				"answer":        "Agent 执行模式需要先在「大模型配置」接入并启用一个真实大模型接口（当前使用本地规则引擎，无法执行操作）。",
				"steps":         []agent.Step{},
				"provider":      "builtin",
				"finish_reason": "builtin",
			}, nil
		}
		runner := &agent.Runner{Client: llmClient, Provider: p, Deps: agentDeps(c),
			History: parseChatHistory(body)}
		res, err := runner.Run(q, nil)
		if err != nil {
			logPlatform("llm", fmt.Sprintf("Agent 任务异常：%v", err))
			return nil, httpapiErr(502, err.Error())
		}
		logPlatform("llm", fmt.Sprintf("Agent 任务完成（%d 次工具调用，finish=%s）", len(res.Steps), res.FinishReason))
		return res, nil
	})

	// ---- Agent 执行（SSE 流式：逐步推送工具调用） ----
	r.POST("/api/llm/agent/stream", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		q := trim(body["question"], 2000)
		if q == "" {
			return nil, badRequest("问题不能为空")
		}
		p := activeProvider()
		w := c.Writer
		if p.ID == "" || p.Kind == "builtin" {
			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("Cache-Control", "no-cache")
			w.WriteHeader(200)
			payload := map[string]any{
				"type": "finish", "answer": "Agent 执行模式需要先在「大模型配置」接入并启用一个真实大模型接口。",
				"finish_reason": "builtin",
			}
			b, _ := json.Marshal(payload)
			fmt.Fprintf(w, "data:%s\n\n", b)
			return nil, nil
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("X-Accel-Buffering", "no")
		w.WriteHeader(200)
		flusher, _ := w.(http.Flusher)

		runner := &agent.Runner{Client: llmClient, Provider: p, Deps: agentDeps(c),
			History: parseChatHistory(body)}
		var mu = make(chan struct{}, 1)
		mu <- struct{}{}
		onEvent := func(e agent.Event) {
			b, _ := json.Marshal(e)
			<-mu
			fmt.Fprintf(w, "data:%s\n\n", b)
			if flusher != nil {
				flusher.Flush()
			}
			mu <- struct{}{}
		}
		res, err := runner.Run(q, onEvent)
		if err != nil {
			b, _ := json.Marshal(map[string]any{"type": "error", "error": err.Error()})
			fmt.Fprintf(w, "data:%s\n\n", b)
		} else {
			b, _ := json.Marshal(map[string]any{
				"type": "result", "answer": res.Answer, "steps": res.Steps,
				"provider": res.Provider, "finish_reason": res.FinishReason,
				"error": res.Error, "skills": res.Skills,
			})
			fmt.Fprintf(w, "data:%s\n\n", b)
		}
		if flusher != nil {
			flusher.Flush()
		}
		return nil, nil
	})
}

// agentDeps 组装 Agent 依赖的回调。
func agentDeps(c *ctxT) agent.Deps {
	d.Lock()
	servers := make([]map[string]any, 0, len(d.Servers))
	for _, s := range d.Servers {
		m := map[string]any{}
		for k, v := range s {
			m[k] = v
		}
		servers = append(servers, m)
	}
	alerts := make([]map[string]any, 0, len(d.Alerts))
	for _, a := range d.Alerts {
		m := map[string]any{}
		for k, v := range a {
			m[k] = v
		}
		alerts = append(alerts, m)
	}
	monitors := make([]map[string]any, 0, len(d.Monitors))
	for _, m := range d.Monitors {
		mm := map[string]any{}
		for k, v := range m {
			mm[k] = v
		}
		monitors = append(monitors, mm)
	}
	d.Unlock()

	deps := agent.Deps{
		Servers:  servers,
		Alerts:   alerts,
		Monitors: monitors,
		// 巡检 / 拨测 / 备份（此前未接，工具只能报「未启用」）
		RunInspection: func() []map[string]any {
			return runInspection()
		},
		CheckMonitor: func(m map[string]any) map[string]any {
			row := store.Row{}
			for k, v := range m {
				row[k] = v
			}
			return checkMonitor(row)
		},
		CreateBackup: func(name string) map[string]any {
			return createBackup(name)
		},
		SearchSkills: func(q string, limit int) []skills.Match {
			return skillEng.Search(q, limit)
		},
		SaveSkill: func(name, desc string, keywords []string, steps []skills.Step) (map[string]any, error) {
			return skillEng.Save(name, desc, keywords, steps)
		},
		UpdateSkill: func(id string, patch map[string]any) (map[string]any, error) {
			return skillEng.Update(id, patch)
		},
		MarkSkillUsed: func(id string, success bool) map[string]any {
			return skillEng.MarkUsed(id, success)
		},
		Audit: func(action, target, result, message string) {
			logPlatform("agent", fmt.Sprintf("%s %s %s", action, target, message))
		},
		Log: func(format string, args ...any) {
			logPlatform("llm", fmt.Sprintf(format, args...))
		},
	}

	// 四个执行通道：Agent 命令执行 / SSH 命令执行 / 平台 API 调用 /
	// Agent kuboard 资源列表（此前全部未注入，AI 助手只能查数据不会做事）
	execFn, sshFn, callFn, kuboardFn := agentChannels(sessionCookie(c))
	deps.AgentExec = execFn
	deps.SSHExec = sshFn
	deps.PlatformCall = callFn
	deps.KuboardList = kuboardFn
	return deps
}

// parseChatHistory 从请求体解析历史对话。
//
// 前端传 {history:[{role:'user'|'assistant', text:'...'}]}，
// 这里转成 llm.Message 并做安全约束：
//   - 只认 user/assistant 角色（忽略 system，避免注入伪造系统提示）
//   - 最多保留 MaxHistoryRounds 轮（16 条消息），防止挤占工具调用空间
//   - 单条截断到 2000 字符
const MaxHistoryRounds = 16

func parseChatHistory(body map[string]any) []llm.Message {
	raw, ok := body["history"].([]any)
	if !ok || len(raw) == 0 {
		return nil
	}
	// 只取最近 N 条
	start := 0
	if len(raw) > MaxHistoryRounds {
		start = len(raw) - MaxHistoryRounds
	}
	out := make([]llm.Message, 0, len(raw)-start)
	for _, item := range raw[start:] {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		role := strings.ToLower(trim(m["role"], 20))
		if role != "user" && role != "assistant" {
			continue
		}
		text := trim(m["text"], 2000)
		if text == "" {
			// 兼容 {content:...} 格式
			text = trim(m["content"], 2000)
		}
		if text == "" {
			continue
		}
		out = append(out, llm.Message{Role: role, Content: text})
	}
	return out
}

// countOpenAlerts 统计待处理告警数。
func countOpenAlerts() int {
	d.Lock()
	defer d.Unlock()
	n := 0
	for _, a := range d.Alerts {
		if fmt.Sprint(a["status"]) == "open" {
			n++
		}
	}
	return n
}
