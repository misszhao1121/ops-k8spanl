// 敏感操作审计覆盖。
//
// 目标：把平台上具有实际影响面的操作全部记入审计库，
// 便于事后追责与合规检查。覆盖范围：
//
//   - SQL 执行（数据库工作台）
//   - SSH 远程命令与文件传输
//   - K8S 资源变更（apply / delete / scale / exec 等）
//   - 镜像推送、Helm 安装
//   - 服务器增删改、采集源与私钥变更
//   - 备份创建、通知渠道变更
//   - 用户 / 角色 / 项目变更
package main

import (
	"fmt"
	"net/http"
	"strings"

	"github.com/guanxing/ops/internal/audit"
	"github.com/guanxing/ops/internal/httpapi"
)

// 审计分类。
const (
	auditCatAuth    = "auth"
	auditCatSQL     = "sql"
	auditCatSSH     = "ssh"
	auditCatK8s     = "k8s"
	auditCatReg     = "registry"
	auditCatHost    = "host"
	auditCatCollect = "collect"
	auditCatBackup  = "backup"
	auditCatRBAC    = "rbac"
	auditCatSetting = "setting"
	auditCatNotify  = "notify"
	auditCatAgent   = "agent"
)

// 审计结果。
const (
	auditOK      = "success"
	auditFailed  = "failure"
	auditDenied  = "denied"
	auditPending = "pending"
)

// auditActor 返回当前请求的操作者标识（用户名，无则为 admin）。
func auditActor(req *http.Request) string {
	if req == nil {
		return "system"
	}
	if u, _ := currentUser(req); u != nil && u.Username != "" {
		return u.Username
	}
	if s, ok := auth.SessionOf(httpapi.Cookie(req, "gx_session")); ok && s.Admin {
		return "admin"
	}
	return "anonymous"
}

// auditEvent 描述一次待记录的操作。
type auditEvent struct {
	Action     string
	Category   string
	Target     string
	TargetKind string
	Result     string
	Message    string
	Detail     string
	Namespace  string
	ClusterID  string
	Changes    []any
}

// recordAudit 记录一条审计事件。
func recordAudit(req *http.Request, ev auditEvent) {
	if auditStore == nil {
		return
	}
	if ev.Result == "" {
		ev.Result = auditOK
	}
	ip := ""
	if req != nil {
		ip = clientIP(req)
	}
	auditStore.Record(audit.Event{
		Actor:      auditActor(req),
		ActorName:  auditActor(req),
		IP:         ip,
		Action:     ev.Action,
		Category:   ev.Category,
		Target:     ev.Target,
		TargetKind: ev.TargetKind,
		Namespace:  ev.Namespace,
		ClusterID:  ev.ClusterID,
		Result:     ev.Result,
		Message:    ev.Message,
		Detail:     ev.Detail,
		Changes:    ev.Changes,
	})
}

// recordAuditSimple 记录一条简单审计事件（带描述）。
func recordAuditSimple(req *http.Request, action, category, target, message string) {
	recordAudit(req, auditEvent{
		Action: action, Category: category, Target: target,
		Result: auditOK, Message: message,
	})
}

// auditSQL 记录 SQL 执行审计。
//
// SQL 正文可能包含敏感信息，只记录前 200 字符摘要，
// 完整语句由日志（platform log）另行保留。
// isWrite 用于区分写操作（多语句中的写操作同样会被识别）。
func auditSQL(req *http.Request, connName, sql string, rowCount int, isWrite, failed bool) {
	summary := strings.TrimSpace(sql)
	if len(summary) > 200 {
		summary = summary[:200] + "…"
	}
	res := auditOK
	msg := fmt.Sprintf("执行 SQL（%s）：%s", connName, summary)
	kind := "查询"
	if isWrite {
		kind = "写操作"
		msg = fmt.Sprintf("执行 %s SQL（%s）：%s", kind, connName, summary)
	}
	if failed {
		res = auditFailed
		msg = fmt.Sprintf("SQL 执行失败（%s）：%s", connName, summary)
	}
	recordAudit(req, auditEvent{
		Action: "SQL " + kind, Category: auditCatSQL,
		Target: connName, TargetKind: "database",
		Result: res, Message: msg,
		Detail: fmt.Sprintf("影响行数 %d", rowCount),
	})
}

// auditSSH 记录 SSH 远程操作审计。
func auditSSH(req *http.Request, action, server, command string, failed bool) {
	summary := strings.TrimSpace(command)
	if len(summary) > 200 {
		summary = summary[:200] + "…"
	}
	res := auditOK
	msg := fmt.Sprintf("%s：%s", action, summary)
	if failed {
		res = auditFailed
	}
	recordAudit(req, auditEvent{
		Action: action, Category: auditCatSSH,
		Target: server, TargetKind: "ssh",
		Result: res, Message: msg,
	})
}

// auditK8s 记录 K8S 资源变更审计。
func auditK8s(req *http.Request, action, target, namespace, clusterID string, failed bool) {
	res := auditOK
	if failed {
		res = auditFailed
	}
	recordAudit(req, auditEvent{
		Action: action, Category: auditCatK8s,
		Target: target, TargetKind: "k8s-resource",
		Namespace: namespace, ClusterID: clusterID,
		Result: res, Message: fmt.Sprintf("%s %s", action, target),
	})
}

// recordAgentAudit 记录 AI Agent 工具调用审计。
//
// Agent 的操作由大模型驱动，风险不可控，必须留痕：
// 记录调用动作、目标节点/命令摘要与执行结果。
func recordAgentAudit(action, target, command string, failed bool) {
	if auditStore == nil {
		return
	}
	res := auditOK
	if failed {
		res = auditFailed
	}
	msg := action + "：" + target
	if command != "" {
		summary := strings.TrimSpace(command)
		if len(summary) > 200 {
			summary = summary[:200] + "…"
		}
		msg = action + "：" + target + " → " + summary
	}
	auditStore.Record(audit.Event{
		Actor:      "ai-agent",
		ActorName:  "AI Agent",
		Action:     action,
		Category:   auditCatAgent,
		Target:     target,
		TargetKind: "agent-tool",
		Result:     res,
		Message:    msg,
	})
}
