package dbconn

import (
	"testing"
)

// TestTransactionCommitAndRollback 验证显式事务的提交与回滚语义。
//
// 工作台关闭「自动提交」后，语句在同一事务内执行，由用户手动提交/回滚。
func TestTransactionCommitAndRollback(t *testing.T) {
	conn := testConn(t)

	// 回滚：写入不应落库
	tx, err := Begin(&conn)
	if err != nil {
		t.Fatalf("开启事务失败: %v", err)
	}
	if _, err := tx.Query("INSERT INTO users(name, age) VALUES ('carol', 28)"); err != nil {
		t.Fatalf("事务内写入失败: %v", err)
	}
	if !Has(conn.ID) {
		t.Error("事务应处于活跃状态")
	}
	if err := tx.Rollback(); err != nil {
		t.Fatalf("回滚失败: %v", err)
	}
	if Has(conn.ID) {
		t.Error("回滚后事务应被清除")
	}
	res, err := Query(&conn, "SELECT COUNT(*) FROM users")
	if err != nil {
		t.Fatalf("查询失败: %v", err)
	}
	if res.Rows[0][0] != int64(2) {
		t.Errorf("回滚后行数 = %v, want 2（写入不应落库）", res.Rows[0][0])
	}

	// 提交：写入应落库
	tx2, err := Begin(&conn)
	if err != nil {
		t.Fatalf("开启事务失败: %v", err)
	}
	if _, err := tx2.Query("INSERT INTO users(name, age) VALUES ('dave', 40)"); err != nil {
		t.Fatalf("事务内写入失败: %v", err)
	}
	if err := tx2.Commit(); err != nil {
		t.Fatalf("提交失败: %v", err)
	}
	res2, err := Query(&conn, "SELECT COUNT(*) FROM users")
	if err != nil {
		t.Fatalf("查询失败: %v", err)
	}
	if res2.Rows[0][0] != int64(3) {
		t.Errorf("提交后行数 = %v, want 3", res2.Rows[0][0])
	}
}

// TestTransactionAbortOnDelete 验证连接被删除/修改时事务被中止清理。
func TestTransactionAbortOnDelete(t *testing.T) {
	conn := testConn(t)
	tx, err := Begin(&conn)
	if err != nil {
		t.Fatalf("开启事务失败: %v", err)
	}
	if _, err := tx.Query("INSERT INTO users(name, age) VALUES ('eve', 22)"); err != nil {
		t.Fatalf("事务内写入失败: %v", err)
	}
	Abort(conn.ID)
	if Has(conn.ID) {
		t.Error("Abort 后事务应被清除")
	}
	res, err := Query(&conn, "SELECT COUNT(*) FROM users")
	if err != nil {
		t.Fatalf("查询失败: %v", err)
	}
	if res.Rows[0][0] != int64(2) {
		t.Errorf("Abort 后行数 = %v, want 2（未提交的写入不应落库）", res.Rows[0][0])
	}
}
