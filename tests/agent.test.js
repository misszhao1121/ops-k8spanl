'use strict';
/**
 * Agent 接入测试：注册、探测确认接入、任务下发与执行、鉴权与安全。
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { freePort } = require('./free-port');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-agent-'));
let port = 0, base = '', child = null;
const TOKEN = 'agent-token-abcdefghijklmnop';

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
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DEMO_MODE: '0', ADMIN_PASSWORD: 'Admin_Test_Password_123', AGENT_TOKEN: TOKEN, DATA_DIR: tmp, MONITOR_ENABLED: '0', COLLECT_ENABLED: '0' },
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
  return { status: r.status, payload, text, setCookie: r.headers.get('set-cookie') };
}
async function login() {
  const r = await api('/api/login', 'POST', { password: 'Admin_Test_Password_123' });
  return r.setCookie || r.headers.get('set-cookie');
}

/* ==================== 单元测试 ==================== */
test('Agent Hub：Token 校验与任务分发', async () => {
  const { createAgentHub } = require('../agent-hub.js');
  const hub = createAgentHub({ DATA_DIR: tmp, env: { AGENT_TOKEN: TOKEN }, log: () => { } });
  assert.equal(hub.tokenConfigured(), true);
  assert.equal(hub.tokenOk(TOKEN), true);
  assert.equal(hub.tokenOk('wrong'), false);
  assert.equal(hub.tokenOk(''), false);
  // 未连接时下发任务应失败
  await assert.rejects(() => hub.dispatch('a1', 'exec', { command: 'ls' }), /不在线/);
  // 不支持的任务类型
  await assert.rejects(() => hub.dispatch('a1', 'nope', {}), /不在线|不支持/);
});

/* ==================== 接口测试 ==================== */
test('Agent 列表接口：未配置 Token 时给出状态', async () => {
  await boot();
  const cookie = await login();
  const r = await api('/api/agents', 'GET', undefined, cookie);
  assert.equal(r.status, 200, r.text);
  assert.ok(Array.isArray(r.payload.agents));
  assert.ok(Array.isArray(r.payload.pending));
  assert.equal(r.payload.tokenConfigured, true);
  assert.ok(r.payload.actions && r.payload.actions.exec);
});

test('Agent 接入接口：未接入时不能直接下发任务', async () => {
  await boot();
  const cookie = await login();
  const r = await api('/api/agents/task', 'POST', { agentId: 'ghost', action: 'exec', payload: { command: 'ls' } }, cookie);
  assert.equal(r.status, 502);
  assert.match(r.payload.error, /不在线/);
});

test('命令安全策略：危险命令被拒绝', async () => {
  await boot();
  const cookie = await login();
  for (const cmd of ['rm -rf /', 'shutdown -h now', 'dd if=/dev/zero of=/dev/sda']) {
    const r = await api('/api/agents/task', 'POST', { agentId: 'a1', action: 'exec', payload: { command: cmd } }, cookie);
    assert.equal(r.status, 403, `命令应被拒绝: ${cmd}`);
    assert.match(r.payload.error, /安全策略/);
  }
  // 空命令
  const empty = await api('/api/agents/task', 'POST', { agentId: 'a1', action: 'exec', payload: { command: '' } }, cookie);
  assert.equal(empty.status, 400);
});

test('Agent 接入后成为正式主机，可被移除', async () => {
  await boot();
  const cookie = await login();
  // 直接往 hub 的持久化文件里写一条已接入记录（模拟用户确认后的结果）
  const agentsFile = path.join(tmp, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({
    agents: [{ agentId: 'node-01', name: '测试节点', ip: '10.1.1.1', group: 'Agent 节点', os: 'Linux', acceptedAt: new Date().toISOString() }],
    pending: []
  }));
  const list = await api('/api/agents', 'GET', undefined, cookie);
  assert.equal(list.payload.agents.length, 1);
  assert.equal(list.payload.agents[0].name, '测试节点');
  // 移除
  const del = await api('/api/agents?agentId=node-01', 'DELETE', undefined, cookie);
  assert.equal(del.status, 200);
  const after = await api('/api/agents', 'GET', undefined, cookie);
  assert.equal(after.payload.agents.length, 0);
});

test('Agent 连接：真实 WebSocket 握手 → 上报 → 探测列表 → 接入', async () => {
  await boot();
  const cookie = await login();
  const { wsAccept } = require('../k8s-client.js');
  // 用一个最小 WebSocket 客户端连上去
  const { connectAgent } = require('./agent-client-helper.js');
  const conn = await connectAgent(base, TOKEN, 'node-live');
  try {
    // 等待平台登记
    let pending = [];
    for (let i = 0; i < 40; i++) {
      const r = await api('/api/agents', 'GET', undefined, cookie);
      pending = r.payload.pending || [];
      if (pending.length) break;
      await new Promise((x) => setTimeout(x, 100));
    }
    assert.ok(pending.length, '应探测到 Agent');
    const p0 = pending.find((x) => x.agentId === 'node-live');
    assert.ok(p0, '应包含本次连接的 Agent');
    assert.equal(p0.hostname, 'live-host');
    assert.equal(p0.os, 'Linux');
    // 确认接入
    const acc = await api('/api/agents/accept', 'POST', { agentId: 'node-live', name: '在线节点', ip: '10.2.2.2', group: '生产' }, cookie);
    assert.equal(acc.status, 200, acc.text);
    assert.equal(acc.payload.agent.name, '在线节点');
    // 已接入列表
    const list = await api('/api/agents', 'GET', undefined, cookie);
    assert.ok(list.payload.agents.some((a) => a.agentId === 'node-live'));
    // 待确认列表应清空该项
    assert.ok(!(list.payload.pending || []).some((x) => x.agentId === 'node-live'));
  } finally {
    conn.close();
  }
});

test('Agent 任务下发：平台 → Agent → 结果回传', async () => {
  await boot();
  const cookie = await login();
  const { connectAgent } = require('./agent-client-helper.js');
  const conn = await connectAgent(base, TOKEN, 'node-task');
  try {
    for (let i = 0; i < 40; i++) {
      const r = await api('/api/agents', 'GET', undefined, cookie);
      if ((r.payload.pending || []).some((x) => x.agentId === 'node-task')) break;
      await new Promise((x) => setTimeout(x, 100));
    }
    // 下发命令任务
    const t = await api('/api/agents/task', 'POST', { agentId: 'node-task', action: 'exec', payload: { command: 'echo hello-gx' } }, cookie);
    assert.equal(t.status, 200, t.text);
    assert.equal(t.payload.result.ok, true);
    assert.match(t.payload.result.stdout, /hello-gx/);
  } finally {
    conn.close();
  }
});

test('Agent 连接鉴权：Token 错误应被拒绝', async () => {
  await boot();
  const { connectAgent } = require('./agent-client-helper.js');
  await assert.rejects(() => connectAgent(base, 'wrong-token-123456', 'node-bad'), /401|Unauthorized/);
});
