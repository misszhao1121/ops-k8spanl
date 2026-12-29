package main

import (
	"fmt"
	"sync"
	"testing"

	"github.com/guanxing/ops/internal/db"
	"github.com/guanxing/ops/internal/store"
)

// TestPruneOldBackupsConcurrent 验证备份清理与新建并发时不丢记录。
//
// 回归场景：原实现用 d.Backups = d.Backups[:keep] 截断切片，
// 而 createBackup 会向前插入新记录（append([]Row{...}, d.Backups...)），
// 并发时新记录会被误删或切片越界。
func TestPruneOldBackupsConcurrent(t *testing.T) {
	orig := d
	defer func() { d = orig }()

	// 构造 10 份备份
	d = &db.DB{}
	for i := 0; i < 10; i++ {
		d.Backups = append(d.Backups, store.Row{
			"id": fmt.Sprintf("bk_%02d", i), "name": "b", "size": 1,
		})
	}
	keep := 3
	// 并发：一边不断新建备份，一边执行清理
	var wg sync.WaitGroup
	stop := make(chan struct{})
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 50; i++ {
			// 模拟 createBackup 的前插操作
			d.Lock()
			d.Backups = append([]store.Row{{
				"id": fmt.Sprintf("new_%02d", i), "name": "n", "size": 1,
			}}, d.Backups...)
			d.Unlock()
		}
		close(stop)
	}()

	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
			}
			// 复用清理逻辑：按 ID 白名单保留最近 keep 份
			pruneBackupsByID(keep)
		}
	}()
	wg.Wait()

	// 校验：数据一致，无越界 panic，且清理后备份数量合理
	d.Lock()
	total := len(d.Backups)
	ids := map[string]bool{}
	dup := false
	for _, b := range d.Backups {
		id := fmt.Sprint(b["id"])
		if ids[id] {
			dup = true
		}
		ids[id] = true
	}
	d.Unlock()

	if dup {
		t.Error("清理后出现重复的备份记录")
	}
	if total == 0 {
		t.Error("清理不应清空全部备份记录")
	}
	// 新建的备份不应全部消失（保留逻辑按 ID 白名单，new_* 在保留窗口内）
	newCnt := 0
	for id := range ids {
		if len(id) > 4 && id[:4] == "new_" {
			newCnt++
		}
	}
	if newCnt == 0 {
		t.Error("新建的备份记录不应被清理掉")
	}
}
