package db

import (
	"fmt"
	"testing"

	"github.com/guanxing/ops/internal/store"
)

// TestTrimAlertsKeepsOpenAlerts 验证裁剪时优先淘汰已关闭告警，未关闭告警全部保留。
//
// 回归背景：告警集合原先没有任何上限，
// 服务监控失败或规则持续触发时会无限增长。
func TestTrimAlertsKeepsOpenAlerts(t *testing.T) {
	d := &DB{}

	// 100 条已关闭 + 100 条未关闭，共 200 条（未超上限，不应裁剪）
	for i := 0; i < 100; i++ {
		d.Alerts = append(d.Alerts, store.Row{"id": fmt.Sprintf("c_%d", i), "status": "resolved"})
	}
	for i := 0; i < 100; i++ {
		d.Alerts = append(d.Alerts, store.Row{"id": fmt.Sprintf("o_%d", i), "status": "open"})
	}
	d.TrimAlerts()
	if len(d.Alerts) != 200 {
		t.Errorf("未超上限时不应裁剪，实际 %d 条", len(d.Alerts))
	}

	// 超过上限：2000 条已关闭 + 100 条未关闭
	d = &DB{}
	for i := 0; i < maxAlerts; i++ {
		d.Alerts = append(d.Alerts, store.Row{"id": fmt.Sprintf("c_%d", i), "status": "resolved"})
	}
	for i := 0; i < 100; i++ {
		d.Alerts = append(d.Alerts, store.Row{"id": fmt.Sprintf("o_%d", i), "status": "open"})
	}
	d.TrimAlerts()

	openCount, closedCount := 0, 0
	for _, a := range d.Alerts {
		switch fmt.Sprint(a["status"]) {
		case "open", "acknowledged":
			openCount++
		default:
			closedCount++
		}
	}
	if openCount != 100 {
		t.Errorf("未关闭告警必须全部保留，实际保留 %d 条（应为 100）", openCount)
	}
	if len(d.Alerts) > maxAlerts {
		t.Errorf("裁剪后总数应不超过 %d，实际 %d", maxAlerts, len(d.Alerts))
	}
	if closedCount == 0 {
		t.Error("应保留部分已关闭告警")
	}
}

// TestTrimAlertsAllOpen 验证全部未关闭时仍受上限约束（防告警风暴撑爆内存）。
func TestTrimAlertsAllOpen(t *testing.T) {
	d := &DB{}
	for i := 0; i < maxAlerts+500; i++ {
		d.Alerts = append(d.Alerts, store.Row{"id": fmt.Sprintf("o_%d", i), "status": "open"})
	}
	d.TrimAlerts()
	if len(d.Alerts) > maxAlerts {
		t.Errorf("全部未关闭时也应受上限约束，实际 %d 条（上限 %d）", len(d.Alerts), maxAlerts)
	}
	if len(d.Alerts) == 0 {
		t.Error("不应清空全部告警")
	}
}

// TestAlertsRetentionOnSave 验证保存时告警被裁剪并落库。
func TestAlertsRetentionOnSave(t *testing.T) {
	dir := t.TempDir()
	d, st, err := openTestDB(t, dir)
	if err != nil {
		t.Fatalf("打开测试数据库失败: %v", err)
	}
	defer st.Close()

	for i := 0; i < maxAlerts+300; i++ {
		d.Alerts = append(d.Alerts, store.Row{
			"id": fmt.Sprintf("a_%d", i), "status": "resolved", "title": "t",
		})
	}
	if err := d.saveAll(); err != nil {
		t.Fatalf("保存失败: %v", err)
	}

	d2, st2, err := openTestDB(t, dir)
	if err != nil {
		t.Fatalf("重新加载失败: %v", err)
	}
	defer st2.Close()
	if len(d2.Alerts) > maxAlerts {
		t.Errorf("重新加载后告警数应不超过 %d，实际 %d", maxAlerts, len(d2.Alerts))
	}
}
