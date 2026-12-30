package dbconn

// tx.go — SQL 工作台的显式事务支持。
//
// 工作台支持「自动提交」开关：关闭时，同一个连接上的连续语句需要放在
// 同一个事务里执行，最后由用户提交或回滚。
//
// 实现：以连接 ID 为键在内存中维护事务会话（*sql.DB 持有的一条长连接 +
// *sql.Tx）。服务器退出时统一回滚清理，避免残留占用连接。

import (
	"context"
	"database/sql"
	"fmt"
	"sync"
	"time"
)

// Transaction 是一个连接上未结束的事务会话。
type Transaction struct {
	Conn Conn
	db   *sql.DB
	tx   *sql.Tx
	mu   sync.Mutex // 串行化同一会话上的语句执行
}

// txStore 按连接 ID 管理事务会话。
type txStore struct {
	mu       sync.Mutex
	sessions map[string]*Transaction
}

var txs = &txStore{sessions: map[string]*Transaction{}}

// Begin 在指定连接上开启事务。若已有事务会先回滚再重开。
func Begin(conn *Conn) (*Transaction, error) {
	if conn == nil {
		return nil, fmt.Errorf("数据库连接不存在")
	}
	db, err := conn.Open()
	if err != nil {
		return nil, err
	}
	tx, err := db.BeginTx(context.Background(), nil)
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	txs.mu.Lock()
	old := txs.sessions[conn.ID]
	if old != nil {
		txs.mu.Unlock()
		_ = old.Close()
		txs.mu.Lock()
	}
	t := &Transaction{Conn: *conn, db: db, tx: tx}
	txs.sessions[conn.ID] = t
	txs.mu.Unlock()
	return t, nil
}

// Query 在事务内执行一条语句。
func (t *Transaction) Query(statement string) (*QueryResult, error) {
	statement, err := validateStatement(statement)
	if err != nil {
		return nil, err
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), QueryTimeout)
	defer cancel()
	return runStatement(ctx, t.tx, statement, time.Now())
}

// Commit 提交事务并释放连接。
func (t *Transaction) Commit() error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if err := t.tx.Commit(); err != nil {
		_ = t.db.Close()
		return err
	}
	_ = t.db.Close()
	txs.mu.Lock()
	if txs.sessions[t.Conn.ID] == t {
		delete(txs.sessions, t.Conn.ID)
	}
	txs.mu.Unlock()
	return nil
}

// Rollback 回滚事务并释放连接（提交/回滚/会话销毁都用此路径收尾）。
func (t *Transaction) Rollback() error {
	t.mu.Lock()
	defer t.mu.Unlock()
	err := t.tx.Rollback()
	_ = t.db.Close()
	txs.mu.Lock()
	if txs.sessions[t.Conn.ID] == t {
		delete(txs.sessions, t.Conn.ID)
	}
	txs.mu.Unlock()
	return err
}

// Close 释放事务持有的连接（幂等，用于服务器退出时清理）。
func (t *Transaction) Close() error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.tx != nil {
		if err := t.tx.Rollback(); err != nil {
			return err
		}
		t.tx = nil
	}
	if t.db != nil {
		_ = t.db.Close()
		t.db = nil
	}
	txs.mu.Lock()
	if txs.sessions[t.Conn.ID] == t {
		delete(txs.sessions, t.Conn.ID)
	}
	txs.mu.Unlock()
	return nil
}

// Get 返回连接上正在执行的事务（无则返回 nil）。
func Get(connID string) *Transaction {
	txs.mu.Lock()
	defer txs.mu.Unlock()
	return txs.sessions[connID]
}

// Has 判断连接上是否有活跃事务。
func Has(connID string) bool {
	txs.mu.Lock()
	defer txs.mu.Unlock()
	return txs.sessions[connID] != nil
}

// RollbackAll 回滚所有未结束的事务（服务器退出时调用）。
func RollbackAll() {
	txs.mu.Lock()
	pending := make([]*Transaction, 0, len(txs.sessions))
	for id, t := range txs.sessions {
		pending = append(pending, t)
		delete(txs.sessions, id)
	}
	txs.mu.Unlock()
	for _, t := range pending {
		_ = t.Close()
	}
}

// Abort 回滚指定连接上的事务（连接被删除/修改时调用）。
func Abort(connID string) {
	txs.mu.Lock()
	t := txs.sessions[connID]
	if t != nil {
		delete(txs.sessions, connID)
	}
	txs.mu.Unlock()
	if t != nil {
		_ = t.Close()
	}
}
