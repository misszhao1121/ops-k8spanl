'use strict';
/**
 * 健康诊断测试。
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { runDiagnostics, tcpProbe, diskFree } = require('../diagnostics.js');
const { freePort } = require('./free-port');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-diag-'));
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
  return { status: r.status, payload, text, setCookie: r.headers.get('set-cookie') };
}

test('诊断输出结构完整：每个检查项含状态与分类', async () => {
  const result = await runDiagnostics({ DATA_DIR: tmp, env: {}, clusters: [], uptimeSeconds: 600 });
  assert.ok(Array.isArray(result.items));
  assert.ok(result.items.length > 5, '应有多个检查项');
  for (const it of result.items) {
    assert.ok(it.id, '检查项需有 id');
    assert.ok(it.name, '检查项需有 name');
    assert.ok(it.category, '检查项需有 category');
    assert.ok(['ok', 'warn', 'error', 'skip'].includes(it.status), '状态取值非法: ' + it.status);
    assert.ok(typeof it.message === 'string');
  }
  assert.ok(result.summary);
  assert.equal(result.summary.total, result.items.length);
  assert.ok(result.checkedAt);
});

test('磁盘与可写性检查通过', async () => {
  const result = await runDiagnostics({ DATA_DIR: tmp, env: {}, clusters: [] });
  const writable = result.items.find((i) => i.id === 'storage.writable');
  assert.ok(writable);
  assert.equal(writable.status, 'ok');
  const d = diskFree(tmp);
  assert.ok(d && d.free > 0);
});

test('未接入集群时凭据检查为 skip', async () => {
  const result = await runDiagnostics({ DATA_DIR: tmp, env: {}, clusters: [] });
  const cred = result.items.find((i) => i.id === 'cred.cluster');
  assert.ok(cred);
  assert.equal(cred.status, 'skip');
});

test('kubeconfig 缺少认证字段时给出告警', async () => {
  const result = await runDiagnostics({
    DATA_DIR: tmp, env: {},
    clusters: [{ id: 'c1', name: '测试集群', kubeconfig: 'apiVersion: v1\nkind: Config\nclusters: []\n', server: 'https://example.invalid:6443' }]
  });
  const cred = result.items.find((i) => i.id === 'cred.cluster.c1');
  assert.ok(cred);
  assert.equal(cred.status, 'warn');
});

test('TCP 探针：可达与不可达', async () => {
  // 起一个本地监听再探测
  const net = require('node:net');
  const srv = net.createServer(() => { });
  const p = await freePort();
  await new Promise((r) => srv.listen(p, '127.0.0.1', r));
  const good = await tcpProbe('127.0.0.1', p, 2000);
  assert.equal(good.ok, true);
  srv.close();
  const bad = await tcpProbe('127.0.0.1', 1, 1500);
  assert.equal(bad.ok, false);
  assert.ok(bad.error);
});

test('诊断接口：管理员可访问', async () => {
  await boot();
  const login = await api('/api/login', 'POST', { password: 'Admin_Test_Password_123' });
  const cookie = login.setCookie || login.headers.get('set-cookie');
  const r = await api('/api/diagnostics', 'GET', undefined, cookie);
  assert.equal(r.status, 200, r.text);
  assert.ok(Array.isArray(r.payload.items));
  assert.ok(r.payload.summary);
  assert.ok(r.payload.items.some((i) => i.category === '运行环境'), '应包含运行环境分类');
});
