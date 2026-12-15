package main

import (
	"encoding/json"
	"fmt"
	"time"

	"github.com/guanxing/ops/internal/db"
	"github.com/guanxing/ops/internal/skills"
	"github.com/guanxing/ops/internal/store"
)

// SkillEngine 管理技能记忆库（读写 db.llm_skills）。
type SkillEngine struct{}

// all 返回全部技能（数据库优先，缺省用内置模板）。
func (e *SkillEngine) all() []skills.Skill {
	d.Lock()
	rows := d.LLMSkills
	d.Unlock()
	if len(rows) == 0 {
		return skills.DefaultSkills()
	}
	out := make([]skills.Skill, 0, len(rows))
	for _, r := range rows {
		out = append(out, rowToSkill(r))
	}
	return out
}

// rowToSkill 把数据库行转成技能结构。
func rowToSkill(r store.Row) skills.Skill {
	s := skills.Skill{
		ID:           fmt.Sprint(r["id"]),
		Name:         fmt.Sprint(r["name"]),
		Description:  fmt.Sprint(r["description"]),
		UseCount:     intOf(r["use_count"]),
		SuccessCount: intOf(r["success_count"]),
		Enabled:      true,
		CreatedAt:    firstNonEmpty(r, "created_at", "createdAt"),
		UpdatedAt:    firstNonEmpty(r, "updated_at", "updatedAt"),
	}
	if v, ok := r["enabled"].(bool); ok {
		s.Enabled = v
	}
	if v, ok := r["keywords"].(string); ok {
		s.Keywords = skillKeywords(v)
	} else if arr, ok := r["keywords"].([]any); ok {
		for _, k := range arr {
			s.Keywords = append(s.Keywords, fmt.Sprint(k))
		}
	}
	if v, ok := r["steps"].(string); ok {
		s.Steps = skills.StepsFromJSON(v)
	} else if arr, ok := r["steps"].([]any); ok {
		for _, it := range arr {
			m, ok := it.(map[string]any)
			if !ok {
				continue
			}
			st := skills.Step{Tool: fmt.Sprint(m["tool"]), Args: map[string]any{}}
			if a, ok := m["args"].(map[string]any); ok {
				st.Args = a
			}
			s.Steps = append(s.Steps, st)
		}
	}
	return s
}

// skillKeywords 归一化关键词（兼容数组 / 逗号串 / JSON 字符串）。
func skillKeywords(raw any) []string {
	switch t := raw.(type) {
	case []any:
		out := []string{}
		for _, k := range t {
			ks := trim(k, 40)
			if ks != "" {
				out = append(out, ks)
			}
		}
		return out
	case string:
		s := trim(t, 4000)
		if s == "" {
			return []string{}
		}
		if s[0] == '[' {
			var arr []string
			if err := json.Unmarshal([]byte(s), &arr); err == nil {
				out := []string{}
				for _, k := range arr {
					ks := trim(k, 40)
					if ks != "" {
						out = append(out, ks)
					}
				}
				return out
			}
		}
		out := []string{}
		for _, part := range splitAny(s, ",，;； \t\r\n") {
			p := trim(part, 40)
			if p != "" {
				out = append(out, p)
			}
		}
		return out
	default:
		return []string{}
	}
}

// Search 检索命中技能。
func (e *SkillEngine) Search(query string, limit int) []skills.Match {
	return skills.Search(e.all(), query, limit)
}

// Save 保存技能。
func (e *SkillEngine) Save(name, description string, keywords []string, steps []skills.Step) (map[string]any, error) {
	if name == "" {
		return nil, fmt.Errorf("技能名称必填")
	}
	now := db.NowISO()
	rec := store.Row{
		"id":            makeID("skill"),
		"name":          trim(name, 120),
		"description":   trim(description, 500),
		"keywords":      keywords,
		"steps":         steps,
		"use_count":     0,
		"success_count": 0,
		"enabled":       true,
		"created_at":    now,
		"updated_at":    now,
	}
	d.Lock()
	d.LLMSkills = append([]store.Row{rec}, d.LLMSkills...)
	d.Unlock()
	logPlatform("llm", fmt.Sprintf("新增技能 %s（%d 个关键词）", rec["name"], len(keywords)))
	d.Persist()
	return skillToMap(rec), nil
}

// Update 更新技能。
func (e *SkillEngine) Update(id string, patch map[string]any) (map[string]any, error) {
	d.Lock()
	var target store.Row
	for i := range d.LLMSkills {
		if fmt.Sprint(d.LLMSkills[i]["id"]) == id {
			target = d.LLMSkills[i]
			break
		}
	}
	if target == nil {
		d.Unlock()
		return nil, fmt.Errorf("技能不存在")
	}
	if v, ok := patch["name"]; ok {
		target["name"] = trim(v, 120)
	}
	if v, ok := patch["description"]; ok {
		target["description"] = trim(v, 500)
	}
	if v, ok := patch["keywords"]; ok {
		target["keywords"] = skillKeywords(v)
	}
	if v, ok := patch["steps"]; ok {
		if steps, err := stepsFromAny(v); err == nil {
			target["steps"] = steps
		}
	}
	if v, ok := patch["enabled"].(bool); ok {
		target["enabled"] = v
	}
	target["updated_at"] = db.NowISO()
	rec := target
	d.Unlock()
	logPlatform("llm", fmt.Sprintf("更新技能 %v", rec["name"]))
	d.Persist()
	return skillToMap(rec), nil
}

// MarkUsed 记录技能使用（成功则 success_count +1）。
func (e *SkillEngine) MarkUsed(id string, success bool) map[string]any {
	d.Lock()
	var target store.Row
	for i := range d.LLMSkills {
		if fmt.Sprint(d.LLMSkills[i]["id"]) == id {
			target = d.LLMSkills[i]
			break
		}
	}
	if target == nil {
		d.Unlock()
		return nil
	}
	target["use_count"] = intOf(target["use_count"]) + 1
	if success {
		target["success_count"] = intOf(target["success_count"]) + 1
	}
	target["updated_at"] = db.NowISO()
	rec := target
	d.Unlock()
	d.Persist()
	return skillToMap(rec)
}

// Remove 删除技能。
func (e *SkillEngine) Remove(id string) bool {
	d.Lock()
	out := d.LLMSkills[:0]
	found := false
	for _, r := range d.LLMSkills {
		if fmt.Sprint(r["id"]) == id {
			found = true
			continue
		}
		out = append(out, r)
	}
	d.LLMSkills = out
	d.Unlock()
	if !found {
		return false
	}
	logPlatform("llm", "删除技能 "+id)
	d.Persist()
	return true
}

// firstNonEmpty 返回第一个非空字段值。
func firstNonEmpty(r store.Row, keys ...string) string {
	for _, k := range keys {
		if v, ok := r[k]; ok {
			s := trim(v, 100)
			if s != "" {
				return s
			}
		}
	}
	return ""
}

// skillToMap 把技能行转成 API 输出（字段名与 Node 版一致：驼峰时间字段 + rate）。
func skillToMap(r store.Row) map[string]any {
	out := map[string]any{}
	for k, v := range r {
		out[k] = v
	}
	// 时间字段统一为驼峰（与 Node 版透传内部键一致）
	if v, ok := r["createdAt"]; ok {
		out["createdAt"] = v
	} else if v, ok := r["created_at"]; ok {
		out["createdAt"] = v
	}
	if v, ok := r["updatedAt"]; ok {
		out["updatedAt"] = v
	} else if v, ok := r["updated_at"]; ok {
		out["updatedAt"] = v
	}
	delete(out, "created_at")
	delete(out, "updated_at")
	uses := intOf(r["use_count"])
	ok := intOf(r["success_count"])
	if uses > 0 {
		out["rate"] = ok * 100 / uses
	} else {
		out["rate"] = nil
	}
	return out
}

// stepsFromAny 把任意形态的步骤参数转成技能步骤。
func stepsFromAny(v any) ([]skills.Step, error) {
	arr, ok := v.([]any)
	if !ok {
		return nil, fmt.Errorf("steps 必须是数组")
	}
	out := []skills.Step{}
	for _, it := range arr {
		m, ok := it.(map[string]any)
		if !ok {
			continue
		}
		st := skills.Step{Tool: fmt.Sprint(m["tool"]), Args: map[string]any{}}
		if a, ok := m["args"].(map[string]any); ok {
			st.Args = a
		}
		out = append(out, st)
	}
	return out, nil
}

// logPlatform 写平台日志。
func logPlatform(typ, message string) {
	d.Lock()
	d.Logs = append([]store.Row{{
		"id": makeID("log"), "time": db.NowISO(), "type": typ,
		"message": trim(message, 600), "actor": "admin",
	}}, d.Logs...)
	if len(d.Logs) > 2000 {
		d.Logs = d.Logs[:2000]
	}
	d.Unlock()
}

// nowISO 兼容包装。
func nowISO() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z") }
