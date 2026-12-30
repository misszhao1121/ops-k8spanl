package main

import (
	"fmt"
	"strings"

	"github.com/guanxing/ops/internal/dbconn"
)

var dbConnStore *dbconn.Store

// initDatabase 初始化数据库连接存储。
func initDatabase() {
	dbConnStore = dbconn.NewStore(cfg.DataDir)
}

// registerDatabaseRoutes 注册数据库连接管理相关路由。
func registerDatabaseRoutes(r *httpapiRouter) {
	// 支持的数据库类型
	r.Perm(permServersWrite).GET("/api/database/kinds", func(c *ctxT) (any, error) {
		return map[string]any{"kinds": dbconn.Kinds()}, nil
	})

	// 连接列表（脱敏）
	r.Perm(permServersWrite).GET("/api/database/connections", func(c *ctxT) (any, error) {
		return map[string]any{"connections": dbConnStore.List()}, nil
	})

	// 新增连接
	r.Perm("platform:servers-write").POST("/api/database/connections", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		conn, err := connFromBody(body, "")
		if err != nil {
			return nil, err
		}
		saved, err := dbConnStore.Add(conn)
		if err != nil {
			return nil, httpapiErr(500, err.Error())
		}
		logPlatform("database", fmt.Sprintf("新增数据库连接 %s（%s）", saved.Name, saved.Kind))
		recordAuditSimple(c.Request, "新增数据库连接", auditCatSQL, saved.Name, "新增数据库连接 "+saved.Name)
		return map[string]any{"ok": true, "connection": saved.Public()}, nil
	})

	// 更新连接
	r.Perm("platform:servers-write").PUT("/api/database/connections/:id", func(c *ctxT) (any, error) {
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		updated, err := dbConnStore.Update(c.Params["id"], body)
		if err != nil {
			return nil, notFound(err.Error())
		}
		// 配置变更后旧连接上的事务不再可靠，直接中止
		dbconn.Abort(updated.ID)
		logPlatform("database", "修改数据库连接 "+updated.Name)
		recordAuditSimple(c.Request, "修改数据库连接", auditCatSQL, c.Params["id"], "修改数据库连接 "+c.Params["id"])
		return map[string]any{"ok": true, "connection": updated.Public()}, nil
	})

	// 删除连接
	r.Perm("platform:servers-write").DELETE("/api/database/connections/:id", func(c *ctxT) (any, error) {
		dbconn.Abort(c.Params["id"])
		if !dbConnStore.Remove(c.Params["id"]) {
			return nil, notFound("数据库连接不存在")
		}
		logPlatform("database", "删除数据库连接 "+c.Params["id"])
		recordAuditSimple(c.Request, "删除数据库连接", auditCatSQL, c.Params["id"], "删除数据库连接 "+c.Params["id"])
		return map[string]any{"ok": true}, nil
	})

	// 测试连接
	r.Perm("platform:servers-write").POST("/api/database/connections/:id/test", func(c *ctxT) (any, error) {
		conn := dbConnStore.Find(c.Params["id"])
		if conn == nil {
			return nil, notFound("数据库连接不存在")
		}
		db, err := conn.Open()
		if err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		defer db.Close()
		return map[string]any{"ok": true, "message": "连接成功"}, nil
	})

	// 执行 SQL（查询或写操作）
	r.Perm("platform:servers-write").POST("/api/database/connections/:id/query", func(c *ctxT) (any, error) {
		conn := dbConnStore.Find(c.Params["id"])
		if conn == nil {
			return nil, notFound("数据库连接不存在")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		sqlText := trim(body["sql"], dbconn.MaxSQLLen)
		if sqlText == "" {
			return nil, badRequest("SQL 语句不能为空")
		}
		// 工作台关闭自动提交时，语句在当前事务会话中执行（最后统一提交/回滚）
		var res *dbconn.QueryResult
		if dbconn.Has(conn.ID) {
			res, err = dbconn.Get(conn.ID).Query(sqlText)
		} else {
			res, err = dbconn.Query(conn, sqlText)
		}
		if err != nil {
			auditSQL(c.Request, conn.Name, sqlText, 0, dbconn.IsMutation(sqlText), true)
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		if res.IsMutation {
			logPlatform("database", fmt.Sprintf("执行 SQL（%s）：%s", conn.Name,
				truncateForLog(sqlText, 120)))
		}
		// 审计：所有 SQL 执行都留痕（写操作影响数据面，读操作影响分析面）
		auditSQL(c.Request, conn.Name, sqlText, res.RowCount, res.IsMutation, false)
		return map[string]any{"ok": true, "result": res}, nil
	})

	// 事务控制：工作台关闭「自动提交」时使用
	r.Perm("platform:servers-write").POST("/api/database/connections/:id/tx/begin", func(c *ctxT) (any, error) {
		conn := dbConnStore.Find(c.Params["id"])
		if conn == nil {
			return nil, notFound("数据库连接不存在")
		}
		if _, err := dbconn.Begin(conn); err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		recordAuditSimple(c.Request, "开启事务", auditCatSQL, conn.ID, "数据库事务 BEGIN："+conn.Name)
		return map[string]any{"ok": true}, nil
	})
	r.Perm("platform:servers-write").POST("/api/database/connections/:id/tx/commit", func(c *ctxT) (any, error) {
		conn := dbConnStore.Find(c.Params["id"])
		if conn == nil {
			return nil, notFound("数据库连接不存在")
		}
		t := dbconn.Get(conn.ID)
		if t == nil {
			return map[string]any{"ok": false, "error": "没有进行中的事务"}, nil
		}
		if err := t.Commit(); err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		recordAuditSimple(c.Request, "提交事务", auditCatSQL, conn.ID, "数据库事务 COMMIT："+conn.Name)
		return map[string]any{"ok": true}, nil
	})
	r.Perm("platform:servers-write").POST("/api/database/connections/:id/tx/rollback", func(c *ctxT) (any, error) {
		conn := dbConnStore.Find(c.Params["id"])
		if conn == nil {
			return nil, notFound("数据库连接不存在")
		}
		t := dbconn.Get(conn.ID)
		if t == nil {
			return map[string]any{"ok": false, "error": "没有进行中的事务"}, nil
		}
		_ = t.Rollback()
		recordAuditSimple(c.Request, "回滚事务", auditCatSQL, conn.ID, "数据库事务 ROLLBACK："+conn.Name)
		return map[string]any{"ok": true}, nil
	})

	// ===== 表格管理：分页数据 / 行增删改 / 字段与索引 DDL / 统计 / DDL =====
	// 所有写操作都绑定权限点并记录审计。
	tableScope := func(c *ctxT) (string, string, *dbconn.Conn, error) {
		conn := dbConnStore.Find(c.Params["id"])
		if conn == nil {
			return "", "", nil, notFound("数据库连接不存在")
		}
		return trim(c.Request.URL.Query().Get("schema"), 200), trim(c.Request.URL.Query().Get("table"), 200), conn, nil
	}

	// 表数据（分页）
	r.Perm(permServersWrite).GET("/api/database/connections/:id/table/data", func(c *ctxT) (any, error) {
		schema, table, conn, err := tableScope(c)
		if err != nil {
			return nil, err
		}
		if table == "" {
			return nil, badRequest("缺少 table 参数")
		}
		page := intOfField(c.Request.URL.Query().Get("page"), 1)
		size := intOfField(c.Request.URL.Query().Get("size"), 50)
		where := trim(c.Request.URL.Query().Get("where"), 2000)
		out, err := dbconn.TableData(conn, schema, table, where, page, size)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		return map[string]any{"ok": true, "data": out}, nil
	})

	// 表结构（字段详情 + 主键）
	r.Perm(permServersWrite).GET("/api/database/connections/:id/table/columns", func(c *ctxT) (any, error) {
		schema, table, conn, err := tableScope(c)
		if err != nil {
			return nil, err
		}
		if table == "" {
			return nil, badRequest("缺少 table 参数")
		}
		out, err := dbconn.TableColumns(conn, schema, table)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		return map[string]any{"ok": true, "data": out}, nil
	})

	// 表统计
	r.Perm(permServersWrite).GET("/api/database/connections/:id/table/stats", func(c *ctxT) (any, error) {
		schema, table, conn, err := tableScope(c)
		if err != nil {
			return nil, err
		}
		if table == "" {
			return nil, badRequest("缺少 table 参数")
		}
		out, err := dbconn.TableStats(conn, schema, table)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		return map[string]any{"ok": true, "data": out}, nil
	})

	// 表 DDL
	r.Perm(permServersWrite).GET("/api/database/connections/:id/table/ddl", func(c *ctxT) (any, error) {
		schema, table, conn, err := tableScope(c)
		if err != nil {
			return nil, err
		}
		if table == "" {
			return nil, badRequest("缺少 table 参数")
		}
		ddl, err := dbconn.TableDDL(conn, schema, table)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		return map[string]any{"ok": true, "data": map[string]any{"ddl": ddl}}, nil
	})

	// 插入行
	r.Perm("platform:servers-write").POST("/api/database/connections/:id/table/rows", func(c *ctxT) (any, error) {
		schema, table, conn, err := tableScope(c)
		if err != nil {
			return nil, err
		}
		if table == "" {
			return nil, badRequest("缺少 table 参数")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		vals, _ := body["values"].(map[string]any)
		affected, err := dbconn.InsertRow(conn, schema, table, vals)
		if err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		recordAuditSimple(c.Request, "新增表数据", auditCatSQL, conn.Name+"."+table,
			fmt.Sprintf("表格管理 INSERT %s.%s：影响 %d 行", schema, table, affected))
		return map[string]any{"ok": true, "rowsAffected": affected}, nil
	})

	// 更新行（按主键）
	r.Perm("platform:servers-write").PATCH("/api/database/connections/:id/table/rows", func(c *ctxT) (any, error) {
		schema, table, conn, err := tableScope(c)
		if err != nil {
			return nil, err
		}
		if table == "" {
			return nil, badRequest("缺少 table 参数")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		pk, _ := body["pk"].(map[string]any)
		vals, _ := body["values"].(map[string]any)
		affected, err := dbconn.UpdateRow(conn, schema, table, pk, vals)
		if err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		recordAuditSimple(c.Request, "修改表数据", auditCatSQL, conn.Name+"."+table,
			fmt.Sprintf("表格管理 UPDATE %s.%s：影响 %d 行", schema, table, affected))
		return map[string]any{"ok": true, "rowsAffected": affected}, nil
	})

	// 删除行（按主键）
	r.Perm("platform:servers-write").DELETE("/api/database/connections/:id/table/rows", func(c *ctxT) (any, error) {
		schema, table, conn, err := tableScope(c)
		if err != nil {
			return nil, err
		}
		if table == "" {
			return nil, badRequest("缺少 table 参数")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		pk, _ := body["pk"].(map[string]any)
		affected, err := dbconn.DeleteRow(conn, schema, table, pk)
		if err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		recordAuditSimple(c.Request, "删除表数据", auditCatSQL, conn.Name+"."+table,
			fmt.Sprintf("表格管理 DELETE %s.%s：影响 %d 行", schema, table, affected))
		return map[string]any{"ok": true, "rowsAffected": affected}, nil
	})

	// 新增字段
	r.Perm("platform:servers-write").POST("/api/database/connections/:id/table/columns", func(c *ctxT) (any, error) {
		schema, table, conn, err := tableScope(c)
		if err != nil {
			return nil, err
		}
		if table == "" {
			return nil, badRequest("缺少 table 参数")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		name := trim(body["name"], 100)
		dataType := trim(body["type"], 100)
		nullable, _ := body["nullable"].(bool)
		defaultVal := trim(body["default"], 200)
		comment := trim(body["comment"], 300)
		if err := dbconn.AddColumn(conn, schema, table, name, dataType, nullable, defaultVal, comment); err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		recordAuditSimple(c.Request, "新增字段", auditCatSQL, conn.Name+"."+table,
			fmt.Sprintf("表格管理 ADD COLUMN %s.%s.%s %s", schema, table, name, dataType))
		return map[string]any{"ok": true}, nil
	})

	// 删除字段
	r.Perm("platform:servers-write").DELETE("/api/database/connections/:id/table/columns", func(c *ctxT) (any, error) {
		schema, table, conn, err := tableScope(c)
		if err != nil {
			return nil, err
		}
		if table == "" {
			return nil, badRequest("缺少 table 参数")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		name := trim(body["name"], 100)
		if err := dbconn.DropColumn(conn, schema, table, name); err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		recordAuditSimple(c.Request, "删除字段", auditCatSQL, conn.Name+"."+table,
			fmt.Sprintf("表格管理 DROP COLUMN %s.%s.%s", schema, table, name))
		return map[string]any{"ok": true}, nil
	})

	// 新增索引
	r.Perm("platform:servers-write").POST("/api/database/connections/:id/table/indexes", func(c *ctxT) (any, error) {
		schema, table, conn, err := tableScope(c)
		if err != nil {
			return nil, err
		}
		if table == "" {
			return nil, badRequest("缺少 table 参数")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		name := trim(body["name"], 100)
		colsRaw, _ := body["columns"].([]any)
		cols := make([]string, 0, len(colsRaw))
		for _, v := range colsRaw {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				cols = append(cols, strings.TrimSpace(s))
			}
		}
		unique, _ := body["unique"].(bool)
		if err := dbconn.CreateIndex(conn, schema, table, name, cols, unique); err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		recordAuditSimple(c.Request, "新增索引", auditCatSQL, conn.Name+"."+table,
			fmt.Sprintf("表格管理 CREATE INDEX %s ON %s.%s(%s)", name, schema, table, strings.Join(cols, ",")))
		return map[string]any{"ok": true}, nil
	})

	// 删除索引
	r.Perm("platform:servers-write").DELETE("/api/database/connections/:id/table/indexes", func(c *ctxT) (any, error) {
		schema, table, conn, err := tableScope(c)
		if err != nil {
			return nil, err
		}
		if table == "" {
			return nil, badRequest("缺少 table 参数")
		}
		body, err := readJSON(c.Request)
		if err != nil {
			return nil, badRequest("JSON 格式错误")
		}
		name := trim(body["name"], 100)
		if err := dbconn.DropIndex(conn, schema, table, name); err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		recordAuditSimple(c.Request, "删除索引", auditCatSQL, conn.Name+"."+table,
			fmt.Sprintf("表格管理 DROP INDEX %s", name))
		return map[string]any{"ok": true}, nil
	})

	// 元数据浏览（databases / tables / columns / indexes）
	r.Perm(permServersWrite).GET("/api/database/connections/:id/meta", func(c *ctxT) (any, error) {
		conn := dbConnStore.Find(c.Params["id"])
		if conn == nil {
			return nil, notFound("数据库连接不存在")
		}
		object := trim(c.Request.URL.Query().Get("object"), 40)
		if object == "" {
			return nil, badRequest("缺少 object 参数")
		}
		schema := trim(c.Request.URL.Query().Get("schema"), 200)
		table := trim(c.Request.URL.Query().Get("table"), 200)
		res, err := dbconn.Meta(conn, object, schema, table)
		if err != nil {
			return nil, httpapiErr(400, err.Error())
		}
		return map[string]any{"ok": true, "data": res}, nil
	})
}

// connFromBody 从请求体构造连接配置。
func connFromBody(body map[string]any, id string) (dbconn.Conn, error) {
	name := trim(body["name"], 80)
	if name == "" {
		return dbconn.Conn{}, badRequest("请填写连接名称")
	}
	kind := dbconn.Kind(strings.ToLower(trim(body["kind"], 30)))
	valid := false
	for _, k := range dbconn.Kinds() {
		if string(kind) == fmt.Sprint(k["kind"]) {
			valid = true
			break
		}
	}
	if !valid {
		return dbconn.Conn{}, badRequest("不支持的数据库类型")
	}
	conn := dbconn.Conn{
		ID: id, Name: name, Kind: kind,
		Host:        trim(body["host"], 300),
		Port:        intOfField(body["port"], 0),
		Database:    trim(body["database"], 200),
		Username:    trim(body["username"], 200),
		Password:    trim(body["password"], 500),
		FilePath:    trim(body["filePath"], 500),
		ServiceName: trim(body["serviceName"], 200),
		Options:     trim(body["options"], 500),
		Remark:      trim(body["remark"], 500),
	}
	if kind != dbconn.KindSQLite && conn.Host == "" {
		return dbconn.Conn{}, badRequest("请填写主机地址")
	}
	return conn, nil
}

// truncateForLog 截断日志文本。
func truncateForLog(s string, n int) string {
	s = strings.ReplaceAll(strings.ReplaceAll(s, "\n", " "), "\r", " ")
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
