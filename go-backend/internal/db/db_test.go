package db

import (
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"github.com/guanxing/ops/internal/store"
)

func TestUpsertAndReload(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "t.db")

	st, err := store.Open(path)
	if err != nil {
		t.Fatalf("打开失败: %v", err)
	}
	d, err := New(st)
	if err != nil {
		t.Fatalf("加载失败: %v", err)
	}

	d.Lock()
	d.Rules = append(d.Rules, store.Row{
		"id": "rule_test", "name": "测试规则", "metric": "disk",
		"threshold": 88.0, "level": "warning", "enabled": true,
	})
	d.Unlock()

	if err := d.saveAll(); err != nil {
		t.Fatalf("保存失败: %v", err)
	}

	// 重新打开验证
	st2, err := store.Open(path)
	if err != nil {
		t.Fatalf("重开失败: %v", err)
	}
	d2, err := New(st2)
	if err != nil {
		t.Fatalf("重载失败: %v", err)
	}
	found := false
	for _, r := range d2.Rules {
		if fmt.Sprint(r["id"]) == "rule_test" {
			found = true
		}
	}
	if !found {
		t.Fatalf("规则未落库，当前 rules=%d", len(d2.Rules))
	}
	fmt.Println("OK: 规则已落库，rules =", len(d2.Rules))
	time.Sleep(10 * time.Millisecond)
	_ = st.Close()
	_ = st2.Close()
}
