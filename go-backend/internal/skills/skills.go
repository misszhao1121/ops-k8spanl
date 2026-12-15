// Package skills 实现 Agent 技能记忆库。
//
// 与 Node 版 llm-skills.js 行为一致：
//   - 关键词命中 + 成功率加权排序（用过且有效的技能排更前）
//   - 命中技能渲染成提示片段注入 system prompt
//   - 从执行轨迹提取可复用步骤（剔除一次性标识与失败步骤）
//   - 从问题文本猜测运维术语关键词
package skills

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
)

// Skill 是一个运维技能。
type Skill struct {
	ID           string         `json:"id"`
	Name         string         `json:"name"`
	Description  string         `json:"description"`
	Keywords     []string       `json:"keywords"`
	Steps        []Step         `json:"steps"`
	UseCount     int            `json:"use_count"`
	SuccessCount int            `json:"success_count"`
	Enabled      bool           `json:"enabled"`
	CreatedAt    string         `json:"created_at"`
	UpdatedAt    string         `json:"updated_at"`
}

// Step 是技能中的一步（工具名 + 参数）。
type Step struct {
	Tool string         `json:"tool"`
	Args map[string]any `json:"args"`
}

// Match 是一条检索命中结果。
type Match struct {
	Skill Skill
	Score float64
	Hits  int
}

// DefaultSkills 是首次初始化写入的内置技能（与 Node 版一致）。
func DefaultSkills() []Skill {
	return []Skill{
		{
			ID:          "skill_disk_check",
			Name:        "磁盘占用排查",
			Description: "当用户问磁盘/空间/清理时：先查各主机磁盘占用，再对超阈值主机执行 df -h 与 du 定位大目录",
			Keywords:    []string{"磁盘", "空间", "占用", "清理", "disk", "storage", "du", "df"},
			Steps: []Step{
				{Tool: "call_api", Args: map[string]any{"method": "GET", "path": "/api/state", "summary_fields": []string{"servers"}}},
				{Tool: "agent_exec", Args: map[string]any{"command": "df -h"}},
				{Tool: "agent_exec", Args: map[string]any{"command": "du -sh /var/log/* 2>/dev/null | sort -h | tail -10"}},
			},
			Enabled: true,
		},
		{
			ID:          "skill_offline_server",
			Name:        "离线主机排查",
			Description: "当用户问离线/失联/连不上时：查主机状态与最近心跳，再登机检查网络与 Agent 服务",
			Keywords:    []string{"离线", "失联", "心跳", "连不上", "offline", "unreachable"},
			Steps: []Step{
				{Tool: "call_api", Args: map[string]any{"method": "GET", "path": "/api/state", "summary_fields": []string{"servers"}}},
				{Tool: "agent_exec", Args: map[string]any{"command": "systemctl is-active guanxing-agent 2>/dev/null; ping -c2 -W2 <ip>"}},
			},
			Enabled: true,
		},
		{
			ID:          "skill_alert_triage",
			Name:        "告警批量处置",
			Description: "当用户要求处理/确认告警时：先列待处理告警，再逐条确认，最后触发一次巡检复核",
			Keywords:    []string{"告警", "确认", "处理", "恢复", "alert", "ack", "resolve"},
			Steps: []Step{
				{Tool: "call_api", Args: map[string]any{"method": "GET", "path": "/api/state", "summary_fields": []string{"alerts"}}},
				{Tool: "call_api", Args: map[string]any{"method": "PATCH", "path": "/api/alerts/:id", "body": map[string]any{"status": "acknowledged"}}},
				{Tool: "call_api", Args: map[string]any{"method": "POST", "path": "/api/inspections/run"}},
			},
			Enabled: true,
		},
	}
}

// KeywordsOf 归一化关键词（兼容逗号串）。
func KeywordsOf(s Skill) []string {
	out := []string{}
	for _, k := range s.Keywords {
		k = strings.ToLower(strings.TrimSpace(k))
		if k != "" {
			out = append(out, k)
		}
	}
	return out
}

// Search 按关键词命中数与成功率权重排序检索技能。
func Search(list []Skill, query string, limit int) []Match {
	if limit <= 0 {
		limit = 3
	}
	q := strings.ToLower(query)
	scored := []Match{}
	for _, s := range list {
		if !s.Enabled {
			continue
		}
		kws := KeywordsOf(s)
		if len(kws) == 0 {
			continue
		}
		hits := 0
		for _, k := range kws {
			if k == "" {
				continue
			}
			if strings.Contains(q, k) {
				hits += 2
				continue
			}
			// 宽松匹配：中文取前 2 字，英文取前 4 字符
			runes := []rune(k)
			if len(runes) >= 2 && isChinese(runes[0]) && strings.Contains(q, string(runes[:2])) {
				hits++
				continue
			}
			if len(k) >= 4 && strings.Contains(q, k[:4]) {
				hits++
			}
		}
		if hits == 0 {
			continue
		}
		// 成功率权重：未用过给 0.8 基础分；用过按成功率折算，最多 1.5 倍
		rate := 0.8
		if s.UseCount > 0 {
			rate = float64(s.SuccessCount) / float64(s.UseCount)
		}
		weight := 0.6 + min(1.0, rate)*0.9
		scored = append(scored, Match{Skill: s, Score: float64(hits) * weight, Hits: hits})
	}
	sort.SliceStable(scored, func(i, j int) bool { return scored[i].Score > scored[j].Score })
	if len(scored) > limit {
		scored = scored[:limit]
	}
	return scored
}

func isChinese(r rune) bool { return r >= 0x4e00 && r <= 0x9fa5 }

func min(a, b float64) float64 {
	if a < b {
		return a
	}
	return b
}

// RenderHints 把命中技能渲染成提示片段。
func RenderHints(matches []Match) string {
	if len(matches) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("\n以下是历史沉淀的运维技能（来自本平台过往成功任务）。命中时请优先复用其中的步骤与命令，把变量替换为本次的实际值；技能不适用时可自由调整，但不要偏离安全约束：\n")
	for i, m := range matches {
		s := m.Skill
		fmt.Fprintf(&b, "%d. 【%s】%s\n", i+1, s.Name, s.Description)
		if len(s.Steps) > 0 {
			for j, st := range s.Steps {
				fmt.Fprintf(&b, "   %d. %s%s\n", j+1, st.Tool, formatArgs(st.Args))
			}
		} else {
			b.WriteString("   （无固定步骤，按需判断）\n")
		}
		if s.UseCount > 0 {
			rate := float64(s.SuccessCount) / float64(s.UseCount) * 100
			fmt.Fprintf(&b, "   适用性：历史成功率 %.0f%%（用过 %d 次）\n", rate, s.UseCount)
		} else {
			b.WriteString("   适用性：新技能（尚无使用记录）\n")
		}
	}
	return b.String()
}

func formatArgs(args map[string]any) string {
	if len(args) == 0 {
		return ""
	}
	keys := make([]string, 0, len(args))
	for k := range args {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, fmt.Sprintf("%s=%v", k, args[k]))
	}
	return "(" + strings.Join(parts, ", ") + ")"
}

// ExtractSteps 从执行轨迹提取可复用步骤：剔除失败步骤与一次性标识参数。
func ExtractSteps(steps []any) []Step {
	out := []Step{}
	for _, raw := range steps {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		tool := fmt.Sprint(m["tool"])
		if tool == "" || tool == "<nil>" {
			continue
		}
		if e, ok := m["error"]; ok && e != nil && fmt.Sprint(e) != "" {
			continue
		}
		args := map[string]any{}
		if a, ok := m["args"].(map[string]any); ok {
			for k, v := range a {
				switch k {
				case "id", "agent_id", "alert_id", "server", "name":
					continue // 一次性标识，不写入技能
				}
				args[k] = v
			}
		}
		out = append(out, Step{Tool: tool, Args: args})
		if len(out) >= 6 {
			break
		}
	}
	return out
}

var (
	// Go 的 regexp 不支持 \uXXXX，改用实际中文字符范围。
	cnSeg  = regexp.MustCompile(`[一-龥]+`)
	enWord = regexp.MustCompile(`[a-z][a-z0-9_-]{2,}`)
	stopCN = map[string]bool{"的": true, "了": true, "和": true, "与": true, "请": true, "帮我": true, "我要": true, "我想": true, "怎么": true, "如何": true, "什么": true, "可以": true, "需要": true, "现在": true, "一下": true, "这个": true, "那个": true, "是否": true, "有": true, "在": true}
)

// GuessKeywords 从问题文本猜运维术语关键词。
func GuessKeywords(question string, limit int) []string {
	if limit <= 0 {
		limit = 6
	}
	tokens := []string{}
	for _, seg := range cnSeg.FindAllString(question, -1) {
		r := []rune(seg)
		for l := 2; l <= 4 && l < len(r); l++ {
			for i := 0; i+l <= len(r); i++ {
				w := string(r[i : i+l])
				if !stopCN[w] {
					tokens = append(tokens, w)
				}
			}
		}
	}
	for _, w := range enWord.FindAllString(strings.ToLower(question), -1) {
		if !stopCN[w] {
			tokens = append(tokens, w)
		}
	}
	freq := map[string]int{}
	order := []string{}
	for _, t := range tokens {
		if _, ok := freq[t]; !ok {
			order = append(order, t)
		}
		freq[t]++
	}
	sort.SliceStable(order, func(i, j int) bool {
		if freq[order[i]] != freq[order[j]] {
			return freq[order[i]] > freq[order[j]]
		}
		return len(order[i]) > len(order[j])
	})
	picked := []string{}
	for _, t := range order {
		if len(picked) >= limit {
			break
		}
		covered := false
		for _, p := range picked {
			if strings.Contains(p, t) {
				covered = true
				break
			}
		}
		if !covered {
			picked = append(picked, t)
		}
	}
	return picked
}

// StepsToJSON 序列化步骤（存库用）。
func StepsToJSON(steps []Step) string {
	b, _ := json.Marshal(steps)
	return string(b)
}

// StepsFromJSON 解析步骤。
func StepsFromJSON(s string) []Step {
	if s == "" {
		return []Step{}
	}
	var out []Step
	if err := json.Unmarshal([]byte(s), &out); err != nil {
		return []Step{}
	}
	return out
}
