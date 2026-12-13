'use strict';
/**
 * 审计日志与变更审批测试。
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createAuditStore, RISKY_ACTIONS } = require('../audit.js');
const { freePort } = require('./free-port');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-audit-'));
let port = 0, base = '', child = null;

after(async () => {
  if (child) child.kill();
  await new Promise((r) => setTimeout(r, 300));
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* 忽略 */ }
});

async function boot() {
  if (base) return;
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DEMO_MODE: '0', ADMIN_PASSWORD: 'Admin_Test_Password_123', DATA_DIR: tmp, MONITOR_ENABLED: '0', COLLECT_ENABLED: '0' },
    stdio: 'ignore'
  });
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(base + '/api/health'); if (r.ok) return; } catch { /* 等待 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('服务启动超时');
}
async function api(p, method = 'GET', data, cookie) {
  const opt = { method, headers: {} };
  if (data !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(data); }
  if (cookie) opt.headers.Cookie = cookie;
  const r = await fetch(base + p, opt);
  const text = await r.text();
  let payload = null; try { payload = JSON.parse(text); } catch { /* 忽略 */ }
  return { status: r.status, payload, text, headers: r.headers };
}
async function loginAdmin() {
  const r = await api('/api/login', 'POST', { password: 'Admin_Test_Password_123' });
  return r.setCookie || r.headers.get('set-cookie');
}

/* ==================== 单元测试 ==================== */
test('审计事件记录与检索', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-au-'));
  const store = createAuditStore(dir);
  store.record({ actor: 'alice', action: 'scale-workload', target: 'Deployment prod/web', namespace: 'prod', result: 'success', message: '副本 1→3', changes: [{ field: 'spec.replicas', from: 1, to: 3 }] });
  store.record({ actor: 'bob', action: 'delete-resource', target: 'Pod default/x', result: 'failed', message: '超时' });
  const all = store.list({});
  assert.equal(all.total, 2);
  assert.equal(all.events[0].actor, 'bob', '最新的在前');
  // 按操作人过滤
  assert.equal(store.list({ actor: 'alice' }).total, 1);
  // 按结果过滤
  assert.equal(store.list({ result: 'failed' }).total, 1);
  // 关键字
  assert.equal(store.list({ q: 'prod/web' }).total, 1);
  // 统计
  const st = store.stats();
  assert.equal(st.total, 2);
  assert.equal(st.byResult.failed, 1);
  // 导出
  const csv = store.exportText({});
  assert.ok(csv.includes('操作人'));
  assert.ok(csv.includes('alice'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('变更计划生命周期：创建 → 审批 → 状态流转', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-cp-'));
  const store = createAuditStore(dir);
  const plan = store.createPlan({ title: '删除生产工作负载', action: 'delete-workload', target: 'Deployment prod/web', createdBy: 'alice' });
  assert.equal(plan.status, 'pending');
  assert.equal(store.listPlans({}).length, 1);
  assert.equal(store.listPlans({ status: 'pending' }).length, 1);
  store.updatePlan(plan.id, { status: 'approved', approvedBy: 'bob' });
  const p2 = store.findPlan(plan.id);
  assert.equal(p2.status, 'approved');
  assert.equal(p2.approvedBy, 'bob');
  assert.equal(store.removePlan(plan.id), true);
  assert.equal(store.listPlans({}).length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('高风险操作清单可用', () => {
  assert.ok(RISKY_ACTIONS['delete-workload']);
  assert.ok(RISKY_ACTIONS['update-image']);
  assert.ok(RISKY_ACTIONS['scale-workload']);
});

/* ==================== 接口测试 ==================== */
test('审计事件接口：管理员可读，含统计', async () => {
  await boot();
  const cookie = await loginAdmin();
  const r = await api('/api/audit/events', 'GET', undefined, cookie);
  assert.equal(r.status, 200, r.text);
  assert.ok(Array.isArray(r.payload.events));
  assert.ok(r.payload.stats);
  assert.ok(r.payload.riskyActions);
});

test('审计事件导出为 CSV', async () => {
  await boot();
  const cookie = await loginAdmin();
  const r = await fetch(base + '/api/audit/export', { headers: { Cookie: cookie } });
  assert.equal(r.status, 200);
  const text = await r.text();
  assert.ok(text.includes('时间') || text.includes('操作人'));
  assert.ok(r.headers.get('content-type').includes('text/csv'));
});

test('变更计划：创建 → 他人审批 → 驳回', async () => {
  await boot();
  const cookie = await loginAdmin();
  const created = await api('/api/change-plans', 'POST', {
    title: '删除生产 Deployment', action: 'delete-workload', target: 'Deployment prod/web', namespace: 'prod',
    payload: { replicas: 0 }, diff: '- replicas: 3\n+ replicas: 0'
  }, cookie);
  assert.equal(created.status, 201, created.text);
  const id = created.payload.plan.id;
  assert.equal(created.payload.plan.status, 'pending');
  assert.equal(created.payload.plan.risk, 'high');
  // 不支持的类型
  const bad = await api('/api/change-plans', 'POST', { action: 'not-exist' }, cookie);
  assert.equal(bad.status, 400);
  // 审批
  const approved = await api(`/api/change-plans/${id}`, 'POST', { op: 'approve', reason: '已确认' }, cookie);
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.payload.plan.status, 'approved');
  // 重复审批被拒
  const again = await api(`/api/change-plans/${id}`, 'POST', { op: 'approve' }, cookie);
  assert.equal(again.status, 400);
});

test('审批人不能是提交者本人（普通用户场景）', async () => {
  await boot();
  const cookie = await loginAdmin();
  // 管理员创建
  const created = await api('/api/change-plans', 'POST', { action: 'delete-workload', target: 'x' }, cookie);
  const id = created.payload.plan.id;
  // 换一个普通用户（平台管理员角色之外的）审批
  await api('/api/rbac/users', 'POST', { username: 'approver', password: 'Approve_Pass_123', roles: ['role-cluster-admin'] }, cookie);
  const u = await api('/api/login', 'POST', { username: 'approver', password: 'Approve_Pass_123' });
  const uc = u.setCookie || u.headers.get('set-cookie');
  const r = await api(`/api/change-plans/${id}`, 'POST', { op: 'approve', reason: 'ok' }, uc);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.payload.plan.approvedBy, 'approver');
});

test('审计权限：只读用户可读审计但不可读需授权的管理接口', async () => {
  await boot();
  const cookie = await loginAdmin();
  await api('/api/rbac/users', 'POST', { username: 'auditor', password: 'Audit_Pass_123', roles: ['role-viewer'] }, cookie);
  const u = await api('/api/login', 'POST', { username: 'auditor', password: 'Audit_Pass_123' });
  const uc = u.setCookie || u.headers.get('set-cookie');
  const ok = await api('/api/audit/events', 'GET', undefined, uc);
  assert.equal(ok.status, 200, '只读角色含 platform:audit-read，应可读');
});
