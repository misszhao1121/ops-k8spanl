package audit

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// TestAuditFlushPersists 验证审计事件在 Flush 后正确落盘且可重新读回。
//
// 回归背景：审计写入曾改为「内存追加 + 后台落盘」，
// 必须保证落盘后事件不丢失、顺序不乱。
func TestAuditFlushPersists(t *testing.T) {
	dir := t.TempDir()
	s := NewStore(dir)

	// 写入 5 条
	for i := 0; i < 5; i++ {
		s.Record(Event{
			Actor: "tester", Action: "测试操作", Category: "platform",
			Result: "success", Message: "第 " + string(rune('A'+i)) + " 条",
		})
	}
	// 未 Flush 前文件可能还不存在或内容不完整
	s.Flush()

	path := filepath.Join(dir, "audit-log.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("Flush 后应生成审计文件: %v", err)
	}
	if len(raw) == 0 {
		t.Fatal("Flush 后审计文件不应为空")
	}

	// 新建 Store 读回（模拟重启后加载）
	s2 := NewStore(dir)
	list := s2.List(ListFilter{Limit: 100})
	events, _ := list["events"].([]Event)
	if len(events) != 5 {
		t.Fatalf("重启后应读回 5 条事件，实际 %d 条", len(events))
	}
	// 最新事件在前
	if events[0].Message != "第 E 条" {
		t.Errorf("最新事件应在最前，实际 %q", events[0].Message)
	}
}

// TestAuditAutoFlush 验证后台落盘器在停止时自动落盘。
func TestAuditAutoFlush(t *testing.T) {
	dir := t.TempDir()
	s := NewStore(dir)
	stop := make(chan struct{})
	s.StartAutoFlush(50*time.Millisecond, stop)

	s.Record(Event{Actor: "t", Action: "A", Category: "platform", Result: "success"})

	// 等待后台落盘
	deadline := time.Now().Add(2 * time.Second)
	ok := false
	for time.Now().Before(deadline) {
		if raw, err := os.ReadFile(filepath.Join(dir, "audit-log.json")); err == nil && len(raw) > 0 {
			ok = true
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	close(stop)
	if !ok {
		t.Fatal("后台落盘器应在超时前写入审计文件")
	}
}

// TestAuditConcurrentRecord 验证并发写入不丢事件、不重复。
func TestAuditConcurrentRecord(t *testing.T) {
	dir := t.TempDir()
	s := NewStore(dir)

	const workers = 8
	const perWorker = 20
	done := make(chan struct{})
	for w := 0; w < workers; w++ {
		go func(w int) {
			defer func() { done <- struct{}{} }()
			for i := 0; i < perWorker; i++ {
				s.Record(Event{
					Actor: "w", Action: "并发测试", Category: "platform", Result: "success",
				})
			}
		}(w)
	}
	for w := 0; w < workers; w++ {
		<-done
	}
	s.Flush()

	s2 := NewStore(dir)
	list := s2.List(ListFilter{Limit: 1000})
	events, _ := list["events"].([]Event)
	want := workers * perWorker
	if len(events) != want {
		t.Errorf("并发写入应保留全部 %d 条事件，实际 %d 条", want, len(events))
	}
	ids := map[string]bool{}
	for _, e := range events {
		if ids[e.ID] {
			t.Errorf("出现重复事件 ID: %s", e.ID)
		}
		ids[e.ID] = true
	}
}
