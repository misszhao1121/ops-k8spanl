'use strict';
/**
 * 批量标签/注解编辑 + 克隆工作负载 测试（用假 apiserver）。
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { freePort } = require('./free-port');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-batch-'));
let apiPort = 0, opsPort = 0, base = '', child = null;
const patched = [];     // 记录 PATCH 请求
const created = [];    // 记录 POST 请求

const DEP = {
  apiVersion: 'apps/v1', kind: 'Deployment',
  metadata: { name: 'web', namespace: 'prod', uid: 'u1', resourceVersion: '99', generation: 3, creationTimestamp: '2026-01-01T00:00:00Z', labels: { app: 'web', 'pod-template-hash': 'abc' }, annotations: { 'deployment.kubernetes.io/revision': '3', 'kubectl.kubernetes.io/last-applied-configuration': '{}' } },
  spec: { replicas: 3, selector: { matchLabels: { app: 'web' } }, template: { metadata: { labels: { app: 'web' } }, spec: { containers: [{ name: 'nginx', image: 'nginx:1.27' }] } } },
  status: { replicas: 3, readyReplicas: 3 }
};
const OBJECTS = { 'prod/web': JSON.parse(JSON.stringify(DEP)) };

const fakeApi = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname.replace(/\/+$/, '') || '/';
  const method = req.method;
  let body = '';
  req.on('data', (c) => body += c);
  req.on('end', () => {
    if (p === '/version') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ gitVersion: 'v1.29.3' })); }
    if (p === '/api') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ kind: 'APIVersions', versions: ['v1'] })); }
    if (p === '/api/v1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ kind: 'APIResourceList', groupVersion: 'v1', resources: [{ name: 'pods', kind: 'Pod', namespaced: true, verbs: ['get', 'list'] }] }));
    }
    if (p === '/apis') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ kind: 'APIGroupList', groups: [{ name: 'apps', preferredVersion: { groupVersion: 'apps/v1' } }] }));
    }
    if (p === '/apis/apps/v1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ kind: 'APIResourceList', groupVersion: 'apps/v1', resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true, verbs: ['get', 'list', 'create', 'patch', 'delete'] }] }));
    }
    // GET 单个对象
    const m = p.match(/^\/apis\/apps\/v1\/namespaces\/([^/]+)\/deployments\/([^/]+)$/);
    if (m && method === 'GET') {
      const key = `${m[1]}/${m[2]}`;
      if (!OBJECTS[key]) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ kind: 'Status', code: 404, message: 'not found' })); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(OBJECTS[key]));
    }
    // PATCH
    if (m && method === 'PATCH') {
      patched.push({ key: `${m[1]}/${m[2]}`, body: JSON.parse(body || '{}') });
      const obj = OBJECTS[`${m[1]}/${m[2]}`] || {};
      const md = obj.metadata || (obj.metadata = {});
      if (body.includes('labels')) md.labels = { ...(md.labels || {}), ...(JSON.parse(body).metadata.labels || {}) };
      if (body.includes('annotations')) md.annotations = { ...(md.annotations || {}), ...(JSON.parse(body).metadata.annotations || {}) };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(obj));
    }
    // POST 创建
    if (p === '/apis/apps/v1/namespaces/prod/deployments' && method === 'POST') {
      const obj = JSON.parse(body || '{}');
      created.push(obj);
      OBJECTS[`prod/${obj.metadata?.name}`] = obj;
      res.writeHead(201, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(obj));
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ kind: 'Status', code: 404, message: 'not found: ' + p }));
  });
});

after(async () => {
  if (child) child.kill();
  if (fakeApi.listening) fakeApi.close();
  await new Promise((r) => setTimeout(r, 300));
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* 忽略 */ }
});

async function boot() {
  if (base) return;
  apiPort = await freePort();
  opsPort = await freePort();
  base = `http://127.0.0.1:${opsPort}`;
  await new Promise((r) => fakeApi.listen(apiPort, '127.0.0.1', r));
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(opsPort), DEMO_MODE: '1', DATA_DIR: tmp, MONITOR_ENABLED: '0', COLLECT_ENABLED: '0', K8S_ALLOW_MUTATIONS: '1', K8S_ALLOW_HTTP_CLUSTERS: '1' },
    stdio: 'ignore'
  });
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(base + '/api/health'); if (r.ok) return; } catch { /* 等待 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('服务启动超时');
}
async function api(p, method = 'GET', data) {
  const opt = { method, headers: {} };
  if (data !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(data); }
  const r = await fetch(base + p, opt);
  const text = await r.text();
  let payload = null; try { payload = JSON.parse(text); } catch { /* 忽略 */ }
  return { status: r.status, payload, text };
}
async function setupCluster() {
  // 复用已注册的集群（多次调用不应报「集群已存在」）
  const list = await api('/api/k8s/clusters');
  if (list.payload && list.payload.clusters && list.payload.clusters.length) return list.payload.clusters[0].id;
  const kc = `apiVersion: v1
kind: Config
current-context: fake
clusters:
- name: fake
  cluster:
    server: http://127.0.0.1:${apiPort}
contexts:
- name: fake
  context: { cluster: fake, user: u, namespace: prod }
users:
- name: u
  user: { token: fake-token-123 }
`;
  const added = await api('/api/k8s/clusters', 'POST', { name: 'bt', kubeconfig: kc, namespace: 'prod' });
  assert.ok(added.payload && added.payload.cluster, added.text);
  return added.payload.cluster.id;
}

test('批量设置标签：一次更新多个资源', async () => {
  await boot();
  const cid = await setupCluster();
  patched.length = 0;
  const r = await api(`/api/k8s/clusters/${cid}/batch-meta`, 'POST', {
    mode: 'label',
    items: [{ kind: 'deployments', namespace: 'prod', name: 'web' }],
    patch: { 'env': 'prod', 'team': 'ops' }
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.payload.total, 1);
  assert.equal(r.payload.succeeded, 1);
  assert.ok(patched.length === 1);
  const labels = patched[0].body.metadata.labels;
  assert.equal(labels.env, 'prod');
  assert.equal(labels.team, 'ops');
});

test('批量设置注解与删除键', async () => {
  await boot();
  const cid = await setupCluster();
  patched.length = 0;
  const r = await api(`/api/k8s/clusters/${cid}/batch-meta`, 'POST', {
    mode: 'annotate',
    items: [{ kind: 'deployments', namespace: 'prod', name: 'web' }],
    patch: { 'note': 'hello' },
    remove: ['old-key']
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.payload.succeeded, 1);
  const ann = patched[0].body.metadata.annotations;
  assert.equal(ann.note, 'hello');
  assert.equal(ann['old-key'], null, '删除的键值应为 null');
});

test('批量编辑的参数校验', async () => {
  await boot();
  const cid = await setupCluster();
  const noItems = await api(`/api/k8s/clusters/${cid}/batch-meta`, 'POST', { mode: 'label', items: [], patch: { a: 'b' } });
  assert.equal(noItems.status, 400);
  const badMode = await api(`/api/k8s/clusters/${cid}/batch-meta`, 'POST', { mode: 'xxx', items: [{ kind: 'deployments', name: 'web' }], patch: { a: 'b' } });
  assert.equal(badMode.status, 400);
  const noContent = await api(`/api/k8s/clusters/${cid}/batch-meta`, 'POST', { mode: 'label', items: [{ kind: 'deployments', name: 'web' }], patch: {} });
  assert.equal(noContent.status, 400);
  const badKey = await api(`/api/k8s/clusters/${cid}/batch-meta`, 'POST', { mode: 'label', items: [{ kind: 'deployments', name: 'web' }], patch: { 'bad key!': 'v' } });
  assert.equal(badKey.status, 400);
});

test('克隆工作负载：清除服务器字段，改名与来源标记', async () => {
  await boot();
  const cid = await setupCluster();
  created.length = 0;
  const r = await api(`/api/k8s/clusters/${cid}/clone`, 'POST', {
    kind: 'deployments', name: 'web', namespace: 'prod', newName: 'web-copy', replicas: 2
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(created.length, 1);
  const c = created[0];
  assert.equal(c.metadata.name, 'web-copy');
  assert.equal(c.metadata.namespace, 'prod');
  assert.equal(c.metadata.uid, undefined, '不得复制 uid');
  assert.equal(c.metadata.resourceVersion, undefined, '不得复制 resourceVersion');
  assert.equal(c.metadata.generation, undefined);
  assert.equal(c.metadata.creationTimestamp, undefined);
  assert.equal(c.status, undefined, '不得复制 status');
  // 标签：去掉 pod-template-hash，加来源标记
  assert.equal(c.metadata.labels['pod-template-hash'], undefined);
  assert.equal(c.metadata.labels['gx-cloned-from'], 'web');
  // 注解：去掉 revision
  assert.equal(c.metadata.annotations['deployment.kubernetes.io/revision'], undefined);
  // 副本数覆盖
  assert.equal(c.spec.replicas, 2);
  // 模板标签改名（默认改名，保证 selector 与新名称匹配）
  assert.equal(c.spec.template.metadata.labels.app, 'web-copy', '模板标签应同步改名');
});

test('克隆时模板标签可同步改名', async () => {
  await boot();
  const cid = await setupCluster();
  created.length = 0;
  const r = await api(`/api/k8s/clusters/${cid}/clone`, 'POST', {
    kind: 'deployments', name: 'web', namespace: 'prod', newName: 'web2', renameLabels: true
  });
  assert.equal(r.status, 200, r.text);
  const c = created[0];
  assert.equal(c.spec.template.metadata.labels.app, 'web2', '同名标签应改名');
});

test('克隆的名称校验与重名拒绝', async () => {
  await boot();
  const cid = await setupCluster();
  const noName = await api(`/api/k8s/clusters/${cid}/clone`, 'POST', { kind: 'deployments', name: 'web', namespace: 'prod' });
  assert.equal(noName.status, 400);
  const badName = await api(`/api/k8s/clusters/${cid}/clone`, 'POST', { kind: 'deployments', name: 'web', namespace: 'prod', newName: 'Bad_Name' });
  assert.equal(badName.status, 400);
  // 已存在同名 → 409
  const dup = await api(`/api/k8s/clusters/${cid}/clone`, 'POST', { kind: 'deployments', name: 'web', namespace: 'prod', newName: 'web' });
  assert.equal(dup.status, 409, dup.text);
});
