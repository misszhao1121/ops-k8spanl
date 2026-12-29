package db

import (
	"path/filepath"
	"testing"

	"github.com/guanxing/ops/internal/store"
)

// openTestDB 在指定目录打开测试数据库并加载数据。
func openTestDB(t *testing.T, dir string) (*DB, *store.Store, error) {
	t.Helper()
	st, err := store.Open(filepath.Join(dir, "t.db"))
	if err != nil {
		return nil, nil, err
	}
	d, err := New(st)
	if err != nil {
		st.Close()
		return nil, nil, err
	}
	return d, st, nil
}
