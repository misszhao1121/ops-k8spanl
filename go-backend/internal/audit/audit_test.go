package audit

import (
	"strings"
	"testing"
)

func TestRecordAndList(t *testing.T) {
	dir := t.TempDir()
	s := NewStore(dir)

	e := s.Record(Event{
		Actor: "admin", ActorName: "管理员", Action: "test-action",
		Category: "platform", Target: "obj-1", Result: "success", Message: "测试消息",
	})
	if e.ID == "" || e.Time == "" {
		t.Fatal("事件应自动生成 id 与 time")
	}

	data := s.List(ListFilter{})
	if data["total"].(int) != 1 {
		t.Errorf("total = %v", data["total"])
	}

	// 按 actor 过滤
	data = s.List(ListFilter{Actor: "admin"})
	if data["total"].(int) != 1 {
		t.Errorf("按 actor 过滤 total = %v", data["total"])
	}
	data = s.List(ListFilter{Actor: "nobody"})
	if data["total"].(int) != 0 {
		t.Errorf("不匹配时应为 0，实际 %v", data["total"])
	}

	// 关键字搜索
	data = s.List(ListFilter{Q: "测试"})
	if data["total"].(int) != 1 {
		t.Errorf("关键字搜索 total = %v", data["total"])
	}
}

func TestStats(t *testing.T) {
	dir := t.TempDir()
	s := NewStore(dir)
	s.Record(Event{Actor: "a", Action: "x", Result: "success"})
	s.Record(Event{Actor: "a", Action: "x", Result: "failed"})
	s.Record(Event{Actor: "b", Action: "y", Result: "success"})

	stats := s.Stats()
	if stats["total"].(int) != 3 {
		t.Errorf("total = %v", stats["total"])
	}
	byAction := stats["byAction"].(map[string]int)
	if byAction["x"] != 2 {
		t.Errorf("byAction[x] = %d", byAction["x"])
	}
	byResult := stats["byResult"].(map[string]int)
	if byResult["failed"] != 1 {
		t.Errorf("byResult[failed] = %d", byResult["failed"])
	}
}

func TestExportText(t *testing.T) {
	dir := t.TempDir()
	s := NewStore(dir)
	s.Record(Event{Actor: "admin", ActorName: "管理员", Action: "act", Target: "t1", Result: "success", Message: "含\t制表符"})
	text := s.ExportText(100)
	lines := strings.Split(text, "\n")
	if len(lines) < 2 {
		t.Fatal("应有表头与数据行")
	}
	if !strings.Contains(lines[0], "操作人") {
		t.Errorf("表头 = %q", lines[0])
	}
	// 消息里的制表符应被替换为空格（避免破坏 TSV 列结构）
	if !strings.Contains(lines[1], "含 制表符") {
		t.Errorf("制表符未替换: %q", lines[1])
	}
}

func TestPlanLifecycle(t *testing.T) {
	dir := t.TempDir()
	s := NewStore(dir)

	p := s.CreatePlan(Plan{Title: "删除资源", Action: "delete", Target: "pod/x", CreatedBy: "admin"})
	if p.ID == "" || p.Status != "pending" {
		t.Fatalf("计划创建异常: %+v", p)
	}

	if len(s.ListPlans("")) != 1 {
		t.Error("应列出 1 个计划")
	}
	if len(s.ListPlans("pending")) != 1 {
		t.Error("按状态过滤 pending 应为 1")
	}
	if len(s.ListPlans("approved")) != 0 {
		t.Error("approved 应为 0")
	}

	updated := s.UpdatePlan(p.ID, map[string]any{"status": "approved", "approvedBy": "admin"})
	if updated == nil || updated.Status != "approved" {
		t.Fatalf("更新失败: %+v", updated)
	}

	if s.FindPlan(p.ID) == nil {
		t.Error("应能查到计划")
	}
	if !s.RemovePlan(p.ID) {
		t.Error("删除应返回 true")
	}
	if s.FindPlan(p.ID) != nil {
		t.Error("删除后不应存在")
	}
}

func TestRiskyActions(t *testing.T) {
	if len(RiskyActions) == 0 {
		t.Fatal("应有高风险动作定义")
	}
	if _, ok := RiskyActions["delete"]; !ok {
		t.Error("应包含 delete")
	}
}
