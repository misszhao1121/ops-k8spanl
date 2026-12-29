package db

import (
	"fmt"
	"testing"
)

// TestMetricsRetentionOnSave 验证写入时按 scope 裁剪采样点。
//
// 回归背景：内存侧有 288 点限制，但数据库侧原先没有裁剪，
// 每台主机每采集周期都会新增一行，metrics 表会无限增长。
func TestMetricsRetentionOnSave(t *testing.T) {
	dir := t.TempDir()
	d, st, err := openTestDB(t, dir)
	if err != nil {
		t.Fatalf("打开测试数据库失败: %v", err)
	}
	defer st.Close()

	// 写入 500 个采样点
	for i := 0; i < 500; i++ {
		d.Metrics["host_a"] = append(d.Metrics["host_a"], MetricPoint{
			Time: fmt.Sprintf("2026-01-01T00:%02d:%02dZ", i/60, i%60),
			CPU:  float64(i),
		})
	}
	d.Metrics["host_b"] = append(d.Metrics["host_b"], MetricPoint{Time: "2026-01-01T00:00:00Z"})

	if err := d.saveAll(); err != nil {
		t.Fatalf("保存失败: %v", err)
	}

	// 重新加载，检查每个 scope 的点数
	d2, st2, err := openTestDB(t, dir)
	if err != nil {
		t.Fatalf("重新加载失败: %v", err)
	}
	defer st2.Close()

	if got := len(d2.Metrics["host_a"]); got > maxMetricPoints {
		t.Errorf("scope host_a 应被裁剪到 %d 点以内，实际 %d 点", maxMetricPoints, got)
	}
	if got := len(d2.Metrics["host_a"]); got != maxMetricPoints {
		t.Errorf("host_a 应保留 %d 点，实际 %d 点", maxMetricPoints, got)
	}
	// 其他 scope 不受影响
	if got := len(d2.Metrics["host_b"]); got != 1 {
		t.Errorf("host_b 应保留 1 点，实际 %d 点", got)
	}
	// 保留的应是最近的点（按时间排序后取尾部）
	pts := d2.Metrics["host_a"]
	if len(pts) > 0 {
		last := pts[len(pts)-1]
		if last.CPU != 499 {
			t.Errorf("应保留最新的采样点（CPU=499），实际 CPU=%.0f", last.CPU)
		}
	}
}

// TestMetricsRetentionOnLoad 验证加载历史数据时也会裁剪。
func TestMetricsRetentionOnLoad(t *testing.T) {
	dir := t.TempDir()
	d, st, err := openTestDB(t, dir)
	if err != nil {
		t.Fatalf("打开测试数据库失败: %v", err)
	}
	// 故意写入超量点
	for i := 0; i < maxMetricPoints+100; i++ {
		d.Metrics["host_x"] = append(d.Metrics["host_x"], MetricPoint{
			Time: fmt.Sprintf("2026-01-01T%02d:%02d:%02dZ", i/3600, (i/60)%60, i%60),
			CPU:  float64(i),
		})
	}
	if err := d.saveAll(); err != nil {
		t.Fatalf("保存失败: %v", err)
	}
	st.Close()

	// 重新加载：内存中的点数应被裁剪
	d2, st2, err := openTestDB(t, dir)
	if err != nil {
		t.Fatalf("重新加载失败: %v", err)
	}
	defer st2.Close()
	if got := len(d2.Metrics["host_x"]); got > maxMetricPoints {
		t.Errorf("加载时未裁剪，host_x 有 %d 点，超过上限 %d", got, maxMetricPoints)
	}
}
