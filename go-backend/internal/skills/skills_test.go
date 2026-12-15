package skills

import (
	"strings"
	"testing"
)

func TestDefaultSkills(t *testing.T) {
	list := DefaultSkills()
	if len(list) < 3 {
		t.Fatalf("内置技能应至少 3 个，实际 %d", len(list))
	}
	for _, s := range list {
		if s.ID == "" || s.Name == "" || s.Description == "" {
			t.Errorf("技能必备字段缺失: %+v", s)
		}
		if len(s.Steps) == 0 {
			t.Errorf("技能 %s 无步骤", s.Name)
		}
		if len(KeywordsOf(s)) == 0 {
			t.Errorf("技能 %s 无关键词", s.Name)
		}
	}
}

func TestSearchHitsDisk(t *testing.T) {
	list := DefaultSkills()
	hits := Search(list, "帮我看看服务器的磁盘占用情况，需要清理空间", 3)
	if len(hits) == 0 {
		t.Fatal("应命中至少一个技能")
	}
	if hits[0].Skill.ID != "skill_disk_check" {
		t.Errorf("首选技能 = %q", hits[0].Skill.ID)
	}
}

func TestSearchHitsOffline(t *testing.T) {
	hits := Search(DefaultSkills(), "哪台服务器离线了", 3)
	found := false
	for _, h := range hits {
		if h.Skill.ID == "skill_offline_server" {
			found = true
		}
	}
	if !found {
		t.Error("应命中离线主机排查技能")
	}
}

func TestSearchNoHit(t *testing.T) {
	if hits := Search(DefaultSkills(), "你好", 3); len(hits) != 0 {
		t.Errorf("无关问题不应命中，实际 %d", len(hits))
	}
}

func TestSearchSuccessRateWeighting(t *testing.T) {
	list := []Skill{
		{ID: "a", Name: "A", Keywords: []string{"部署"}, Enabled: true, UseCount: 10, SuccessCount: 10},
		{ID: "b", Name: "B", Keywords: []string{"部署"}, Enabled: true, UseCount: 10, SuccessCount: 1},
	}
	hits := Search(list, "部署发布", 2)
	if len(hits) != 2 {
		t.Fatalf("应返回 2 条，实际 %d", len(hits))
	}
	if hits[0].Skill.ID != "a" {
		t.Errorf("高成功率技能应排前，实际 %q", hits[0].Skill.ID)
	}
}

func TestSearchDisabledSkipped(t *testing.T) {
	list := []Skill{{ID: "a", Name: "A", Keywords: []string{"磁盘"}, Enabled: false, UseCount: 1, SuccessCount: 1}}
	if hits := Search(list, "磁盘占用", 3); len(hits) != 0 {
		t.Errorf("停用技能不应参与匹配，实际 %d", len(hits))
	}
}

func TestRenderHints(t *testing.T) {
	hits := Search(DefaultSkills(), "磁盘清理", 1)
	hint := RenderHints(hits)
	if !strings.Contains(hint, "磁盘占用排查") {
		t.Error("提示应含技能名")
	}
	if !strings.Contains(hint, "agent_exec") {
		t.Error("提示应含步骤工具")
	}
	if !strings.Contains(hint, "历史沉淀的运维技能") {
		t.Error("提示应有引导语")
	}
	if RenderHints(nil) != "" {
		t.Error("无命中时应返回空串")
	}
}

func TestExtractSteps(t *testing.T) {
	steps := []any{
		map[string]any{"tool": "call_api", "args": map[string]any{"method": "GET", "path": "/api/state"}},
		map[string]any{"tool": "agent_exec", "args": map[string]any{"agent_id": "a1", "command": "df -h"}},
		map[string]any{"tool": "agent_exec", "args": map[string]any{"command": "bad"}, "error": "失败"},
	}
	out := ExtractSteps(steps)
	if len(out) != 2 {
		t.Fatalf("失败步骤应剔除，实际 %d", len(out))
	}
	if out[0].Tool != "call_api" {
		t.Errorf("首个步骤 = %q", out[0].Tool)
	}
	if _, ok := out[1].Args["agent_id"]; ok {
		t.Error("一次性标识 agent_id 应被剔除")
	}
	if out[1].Args["command"] != "df -h" {
		t.Errorf("命令参数丢失: %v", out[1].Args)
	}
}

func TestGuessKeywords(t *testing.T) {
	kw := GuessKeywords("帮我清理服务器的磁盘空间", 6)
	if len(kw) == 0 {
		t.Fatal("应猜出关键词")
	}
	joined := strings.Join(kw, ",")
	if !strings.Contains(joined, "磁盘") && !strings.Contains(joined, "空间") && !strings.Contains(joined, "清理") {
		t.Errorf("关键词应含运维术语: %v", kw)
	}
}

func TestGuessKeywordsEnglish(t *testing.T) {
	kw := GuessKeywords("please restart the nginx service", 6)
	joined := strings.Join(kw, ",")
	if !strings.Contains(joined, "nginx") && !strings.Contains(joined, "restart") {
		t.Errorf("应提取英文术语: %v", kw)
	}
}
