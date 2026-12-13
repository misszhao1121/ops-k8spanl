'use strict';
/**
 * audit.js — 审计日志与变更审批（参考 Kuboard 的 audit-event / change-plans）
 *
 * 审计日志：记录「谁、在什么时候、对什么对象、做了什么、结果如何」，可检索、可导出。
 * 变更计划：高风险操作先生成计划（带 YAML 差异），经审批（同意/驳回）后由审批人执行；
 *           计划可回滚到执行前的快照。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/** 高风险操作：执行前需要审批 */
const RISKY_ACTIONS = {
  'delete-workload': { title: '删除工作负载', desc: '删除后副本与相关资源不可恢复' },
  'scale-workload': { title: '调整副本数', desc: '缩容会终止正在运行的 Pod' },
  'update-image': { title: '更新镜像', desc: '将触发滚动更新' },
  'update-workload': { title: '修改工作负载', desc: '将触发滚动更新' },
  'delete-namespace': { title: '删除命名空间', desc: '将级联删除命名空间内全部资源' },
  'delete-pvc': { title: '删除持久卷声明', desc: '可能造成数据丢失' },
  'rollback-workload': { title: '回滚工作负载', desc: '将回滚到历史版本' }
};

function createAuditStore(DATA_DIR) {
  const AUDIT_FILE = path.join(DATA_DIR, 'audit-log.json');
  const PLAN_FILE = path.join(DATA_DIR, 'change-plans.json');
  const MAX_EVENTS = 5000;

  const readAudit = () => {
    try { const d = JSON.parse(fs.readFileSync(AUDIT_FILE, 'utf8')); return Array.isArray(d.events) ? d.events : []; }
    catch { return []; }
  };
  const writeAudit = (events) => {
    try {
      fs.mkdirSync(path.dirname(AUDIT_FILE), { recursive: true });
      fs.writeFileSync(AUDIT_FILE, JSON.stringify({ events: events.slice(0, MAX_EVENTS) }, null, 2), 'utf8');
    } catch { /* 忽略 */ }
  };
  const readPlans = () => {
    try { const d = JSON.parse(fs.readFileSync(PLAN_FILE, 'utf8')); return Array.isArray(d.plans) ? d.plans : []; }
    catch { return []; }
  };
  const writePlans = (plans) => {
    try {
      fs.mkdirSync(path.dirname(PLAN_FILE), { recursive: true });
      fs.writeFileSync(PLAN_FILE, JSON.stringify({ plans }, null, 2), 'utf8');
    } catch { /* 忽略 */ }
  };

  return {
    auditFile: AUDIT_FILE,
    planFile: PLAN_FILE,

    /* ---------------- 审计事件 ---------------- */
    record: (e) => {
      const events = readAudit();
      const item = {
        id: e.id || `evt_${crypto.randomBytes(6).toString('hex')}`,
        time: e.time || new Date().toISOString(),
        actor: e.actor || 'admin',
        actorName: e.actorName || '',
        ip: e.ip || '',
        action: e.action || '',
        category: e.category || 'platform',
        target: e.target || '',
        targetKind: e.targetKind || '',
        namespace: e.namespace || '',
        clusterId: e.clusterId || '',
        result: e.result || 'success',
        message: e.message || '',
        detail: e.detail || '',
        changes: e.changes || []
      };
      events.unshift(item);
      writeAudit(events);
      return item;
    },
    list: ({ actor, action, category, result, q, from, to, limit = 200 } = {}) => {
      let events = readAudit();
      if (actor) events = events.filter((e) => e.actor === actor);
      if (action) events = events.filter((e) => e.action === action);
      if (category) events = events.filter((e) => e.category === category);
      if (result) events = events.filter((e) => e.result === result);
      if (q) {
        const kw = String(q).toLowerCase();
        events = events.filter((e) => `${e.actor} ${e.actorName} ${e.action} ${e.target} ${e.message} ${e.namespace}`.toLowerCase().includes(kw));
      }
      if (from) { const t = Date.parse(from); if (!isNaN(t)) events = events.filter((e) => Date.parse(e.time) >= t); }
      if (to) { const t = Date.parse(to); if (!isNaN(t)) events = events.filter((e) => Date.parse(e.time) <= t); }
      return { total: events.length, events: events.slice(0, Math.min(1000, limit)) };
    },
    stats: () => {
      const events = readAudit();
      const byAction = {}, byActor = {}, byResult = { success: 0, failed: 0 };
      for (const e of events) {
        byAction[e.action] = (byAction[e.action] || 0) + 1;
        byActor[e.actor] = (byActor[e.actor] || 0) + 1;
        byResult[e.result] = (byResult[e.result] || 0) + 1;
      }
      return { total: events.length, byAction, byActor, byResult };
    },
    exportText: ({ limit = 1000 } = {}) => {
      const events = readAudit().slice(0, limit);
      const head = '时间\t操作人\t动作\t对象\t命名空间\t结果\t说明';
      const rows = events.map((e) => [e.time, e.actorName || e.actor, e.action, e.target, e.namespace, e.result, (e.message || '').replace(/\t/g, ' ')].join('\t'));
      return [head, ...rows].join('\n');
    },

    /* ---------------- 变更计划 ---------------- */
    createPlan: (p) => {
      const plans = readPlans();
      const item = {
        id: p.id || `plan_${crypto.randomBytes(6).toString('hex')}`,
        title: p.title || '变更计划',
        action: p.action || '',
        target: p.target || '',
        targetKind: p.targetKind || '',
        namespace: p.namespace || '',
        clusterId: p.clusterId || '',
        createdBy: p.createdBy || 'admin',
        createdByName: p.createdByName || '',
        createdAt: new Date().toISOString(),
        status: 'pending',          // pending | approved | rejected | executed | failed | rolled-back
        payload: p.payload || {},  // 执行所需的参数
        snapshot: p.snapshot || null, // 执行前快照（用于回滚）
        diff: p.diff || '',
        risk: p.risk || 'normal',
        approvedBy: '', approvedAt: '', rejectedBy: '', rejectedAt: '', reason: '',
        executedAt: '', error: ''
      };
      plans.unshift(item);
      writePlans(plans);
      return item;
    },
    listPlans: ({ status } = {}) => {
      let plans = readPlans();
      if (status) plans = plans.filter((p) => p.status === status);
      return plans;
    },
    findPlan: (id) => readPlans().find((p) => p.id === id) || null,
    updatePlan: (id, patch) => {
      const plans = readPlans();
      const i = plans.findIndex((p) => p.id === id);
      if (i < 0) return null;
      plans[i] = { ...plans[i], ...patch };
      writePlans(plans);
      return plans[i];
    },
    removePlan: (id) => {
      const plans = readPlans();
      const before = plans.length;
      const out = plans.filter((p) => p.id !== id);
      writePlans(out);
      return out.length !== before;
    }
  };
}

module.exports = { createAuditStore, RISKY_ACTIONS };
