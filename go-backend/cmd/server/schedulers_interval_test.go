package main

import (
	"testing"
	"time"

	"github.com/guanxing/ops/internal/config"
)

// TestBackupIntervalParsing 验证备份周期的解析规则。
//
// 规则：
//   - BACKUP_INTERVAL_MINUTES 优先（分钟级）
//   - 否则 BACKUP_INTERVAL_HOURS（小时级，默认 24）
//   - 0 表示关闭
func TestBackupIntervalParsing(t *testing.T) {
	orig := cfg
	defer func() { cfg = orig }()

	cases := []struct {
		name string
		env  map[string]string
		want time.Duration
	}{
		{"默认 24 小时", map[string]string{}, 24 * time.Hour},
		{"小时级", map[string]string{"BACKUP_INTERVAL_HOURS": "6"}, 6 * time.Hour},
		{"分钟级优先", map[string]string{
			"BACKUP_INTERVAL_MINUTES": "15",
			"BACKUP_INTERVAL_HOURS":   "24",
		}, 15 * time.Minute},
		{"小时为 0 时关闭", map[string]string{"BACKUP_INTERVAL_HOURS": "0"}, 0},
		{"分钟为 0 时关闭", map[string]string{"BACKUP_INTERVAL_MINUTES": "0"}, 0},
	}
	for _, c := range cases {
		env := map[string]string{}
		for k, v := range c.env {
			env[k] = v
		}
		cfg = &config.Config{Env: env}
		if got := backupInterval(); got != c.want {
			t.Errorf("%s: backupInterval()=%v，期望 %v", c.name, got, c.want)
		}
	}
}
