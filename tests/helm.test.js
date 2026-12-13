'use strict';
/**
 * Helm 应用市场测试：仓库管理、Chart 搜索、渲染安装、卸载。
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { createTar } = require('../tar.js');
const { renderTemplate, mergeValues, parseValuesYaml, parseSimpleYaml } = require('../helm.js');
const { freePort } = require('./free-port');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-helm-'));
let repoPort = 0, opsPort = 0, base = '', child = null;

/* ---------- 构造一个假的 Chart 仓库 ---------- */
function makeChartTgz(chartName, version) {
  // createTar 期望的字段是 content（不是 data）
  const files = [
    {
      name: `${chartName}/Chart.yaml`,
      content: Buffer.from(`apiVersion: v2\nname: ${chartName}\nversion: ${version}\nappVersion: "1.0"\ndescription: 测试用 Chart\n`, 'utf8')
    },
    {
      name: `${chartName}/values.yaml`,
      content: Buffer.from('replicaCount: 1\nimage:\n  repository: nginx\n  tag: "1.25"\nservice:\n  port: 80\n', 'utf8')
    },
    {
      name: `${chartName}/templates/deployment.yaml`,
      content: Buffer.from(`apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .Chart.Name }}-web
  labels:
    app: {{ .Chart.Name }}
spec:
  replicas: {{ .Values.replicaCount }}
  template:
    spec:
      containers:
        - name: web
          image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"
`, 'utf8')
    }
  ];
  return zlib.gzipSync(createTar(files));
}

const CHART_NAME = 'demo-app';
const CHART_VERSION = '1.2.3';
const INDEX_YAML = `apiVersion: v1
entries:
  demo-app:
    - apiVersion: v2
      name: demo-app
      version: 1.2.3
      appVersion: "1.0"
      description: 测试用 Chart
      created: "2026-01-01T00:00:00Z"
      home: https://example.com
      keywords:
        - demo
        - test
      maintainers:
        - name: tester
          email: t@example.com
      urls:
        - demo-app-1.2.3.tgz
      digest: abc123
  other-app:
    - apiVersion: v2
      name: other-app
      version: 0.1.0
      description: 另一个 Chart
      urls:
        - other-app-0.1.0.tgz
`;

const fakeRepo = http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  if (p === '/index.yaml') {
    res.writeHead(200, { 'Content-Type': 'application/yaml' });
    return res.end(INDEX_YAML);
  }
  if (p === '/demo-app-1.2.3.tgz') {
    res.writeHead(200, { 'Content-Type': 'application/gzip' });
    return res.end(makeChartTgz(CHART_NAME, CHART_VERSION));
  }
  res.writeHead(404); res.end('not found');
});

after(async () => {
  if (child) child.kill();
  if (fakeRepo.listening) fakeRepo.close();
  await new Promise((r) => setTimeout(r, 300));
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* 忽略 */ }
});

async function boot() {
  if (base) return;
  repoPort = await freePort();
  opsPort = await freePort();
  base = `http://127.0.0.1:${opsPort}`;
  await new Promise((r) => fakeRepo.listen(repoPort, '127.0.0.1', r));
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(opsPort), DEMO_MODE: '0', ADMIN_PASSWORD: 'Admin_Test_Password_123', DATA_DIR: tmp, MONITOR_ENABLED: '0', COLLECT_ENABLED: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (process.env.GX_TRACE) {
    child.stderr.on('data', (c) => process.stderr.write(c));
    child.stdout.on('data', (c) => process.stderr.write(c));
  }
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
  return r.setCookie;
}

/* ==================== 单元测试 ==================== */
test('values.yaml 解析与合并', () => {
  const v = parseValuesYaml('replicaCount: 2\nimage:\n  repository: nginx\n  tag: "1.25"\nenabled: true\n');
  assert.equal(v.replicaCount, 2);
  assert.equal(v.image.repository, 'nginx');
  assert.equal(v.image.tag, '1.25');
  assert.equal(v.enabled, true);
  const merged = mergeValues(v, { replicaCount: 5, image: { tag: '1.26' } });
  assert.equal(merged.replicaCount, 5);
  assert.equal(merged.image.tag, '1.26');
  assert.equal(merged.image.repository, 'nginx', '未覆盖的键应保留');
});

test('模板渲染：替换 Values 与 Chart 内置变量', () => {
  const tpl = 'name: {{ .Chart.Name }}\nreplicas: {{ .Values.replicaCount }}\nimage: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"';
  const out = renderTemplate(tpl, { replicaCount: 3, image: { repository: 'nginx', tag: '1.25' } }, { Name: 'my-app' });
  assert.ok(out.includes('name: my-app'));
  assert.ok(out.includes('replicas: 3'));
  assert.ok(out.includes('image: "nginx:1.25"'));
});

test('index.yaml 解析出 Chart 条目', () => {
  const doc = parseSimpleYaml(INDEX_YAML);
  assert.ok(doc.entries, '应有 entries');
  const list = Array.isArray(doc.entries) ? doc.entries : Object.values(doc.entries).flat();
  const demo = list.find((e) => e.name === 'demo-app');
  assert.ok(demo, '应解析出 demo-app');
  assert.equal(demo.version, '1.2.3');
  assert.equal(demo.appVersion, '1.0');
  assert.ok(demo.urls.includes('demo-app-1.2.3.tgz'));
  assert.deepEqual(demo.keywords, ['demo', 'test']);
});

/* ==================== 接口测试 ==================== */
test('仓库增删与同步', async () => {
  await boot();
  const cookie = await login();
  const add = await api('/api/helm/repos', 'POST', { name: '本地测试仓库', url: `http://127.0.0.1:${repoPort}` }, cookie);
  assert.equal(add.status, 201, add.text);
  const id = add.payload.repo.id;
  // 列表
  const list = await api('/api/helm/repos', 'GET', undefined, cookie);
  assert.equal(list.payload.repos.length, 1);
  // 同步
  const sync = await api(`/api/helm/repos/${id}/sync`, 'POST', {}, cookie);
  assert.equal(sync.status, 200, sync.text);
  assert.equal(sync.payload.count, 2);
  // 重复地址
  const dup = await api('/api/helm/repos', 'POST', { name: '重复', url: `http://127.0.0.1:${repoPort}` }, cookie);
  assert.equal(dup.status, 409);
  // 非法地址
  const bad = await api('/api/helm/repos', 'POST', { name: '非法', url: 'ftp://x' }, cookie);
  assert.equal(bad.status, 400);
  // 删除放到最后一个测试（避免影响后续用例）
});

test('Chart 搜索与详情', async () => {
  await boot();
  const cookie = await login();
  // 复用已有仓库（前面的测试可能已添加）
  const repos = await api('/api/helm/repos', 'GET', undefined, cookie);
  const repoId = repos.payload.repos[0].id;
  const charts = await api('/api/helm/charts', 'GET', undefined, cookie);
  assert.equal(charts.status, 200, charts.text);
  assert.equal(charts.payload.total, 2);
  // 关键字搜索
  const q = await api('/api/helm/charts?q=demo', 'GET', undefined, cookie);
  assert.equal(q.payload.total, 1);
  assert.equal(q.payload.charts[0].name, 'demo-app');
  // 详情：values 与模板
  const detail = await api(`/api/helm/charts/${repoId}/demo-app/1.2.3`, 'GET', undefined, cookie);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.payload.values.replicaCount, 1);
  assert.equal(detail.payload.values.image.repository, 'nginx');
  assert.ok(detail.payload.templates.some((t) => t.name.includes('deployment.yaml')));
});

test('安装应用：渲染清单并记录', async () => {
  await boot();
  const cookie = await login();
  const repos = await api('/api/helm/repos', 'GET', undefined, cookie);
  const repoId = repos.payload.repos[0].id;
  const inst = await api('/api/helm/install', 'POST', {
    repoId, chartName: 'demo-app', version: '1.2.3',
    releaseName: 'demo-prod', namespace: 'prod',
    values: { replicaCount: 4, image: { tag: '1.26' } }
  }, cookie);
  assert.equal(inst.status, 201, inst.text);
  assert.ok(inst.payload.manifests.length >= 1);
  const yaml = inst.payload.manifests.map((m) => m.yaml).join('\n');
  assert.ok(yaml.includes('name: demo-prod-web'), '应使用 Release Name');
  assert.ok(yaml.includes('replicas: 4'), '应使用覆盖后的 values');
  assert.ok(yaml.includes('nginx:1.26'), '应使用覆盖后的镜像 tag');
  // 已安装列表
  const apps = await api('/api/helm/apps', 'GET', undefined, cookie);
  assert.equal(apps.payload.apps.length, 1);
  assert.equal(apps.payload.apps[0].releaseName, 'demo-prod');
  assert.equal(apps.payload.apps[0].namespace, 'prod');
});

test('安装参数校验与卸载', async () => {
  await boot();
  const cookie = await login();
  const repos = await api('/api/helm/repos', 'GET', undefined, cookie);
  const repoId = repos.payload.repos[0].id;
  // 缺 releaseName
  const noName = await api('/api/helm/install', 'POST', { repoId, chartName: 'demo-app' }, cookie);
  assert.equal(noName.status, 400);
  // 非法 releaseName
  const badName = await api('/api/helm/install', 'POST', { repoId, chartName: 'demo-app', releaseName: 'Bad_Name' }, cookie);
  assert.equal(badName.status, 400);
  // 正常安装后卸载
  const inst = await api('/api/helm/install', 'POST', { repoId, chartName: 'demo-app', releaseName: 'tmp-app', namespace: 'default' }, cookie);
  assert.equal(inst.status, 201, inst.text);
  const appId = inst.payload.app.id;
  const del = await api(`/api/helm/apps/${appId}`, 'DELETE', undefined, cookie);
  assert.equal(del.status, 200);
  const apps = await api('/api/helm/apps', 'GET', undefined, cookie);
  assert.ok(!apps.payload.apps.some((a) => a.id === appId));
});

test('删除仓库', async () => {
  await boot();
  const cookie = await login();
  const repos = await api('/api/helm/repos', 'GET', undefined, cookie);
  assert.ok(repos.payload.repos.length >= 1);
  const del = await api(`/api/helm/repos/${repos.payload.repos[0].id}`, 'DELETE', undefined, cookie);
  assert.equal(del.status, 200);
  const after = await api('/api/helm/repos', 'GET', undefined, cookie);
  assert.equal(after.payload.repos.length, 0);
});
