'use strict';
/**
 * 容器组详情与调试容器（ephemeral container）测试。
 * 用假 apiserver 验证：注入调试容器、列出调试容器、版本校验、重名拒绝。
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { freePort } = require('./free-port');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-poddetail-'));
let apiPort = 0, opsPort = 0, base = '', child = null;
let version = 'v1.29.3';
const ephemeralCalls = [];
let patchCount = 0;

/* ---------- 假 apiserver ---------- */
const POD_OBJ = {
  apiVersion: 'v1', kind: 'Pod',
  metadata: { name: 'web-1', namespace: 'prod', uid: 'p1', labels: { app: 'web' } },
  spec: {
    nodeName: 'node-a',
    containers: [{ name: 'nginx', image: 'nginx:1.27', resources: { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '500m', memory: '512Mi' } }, ports: [{ name: 'http', containerPort: 80, protocol: 'TCP' }] }],
    volumes: [{ name: 'data', emptyDir: {} }, { name: 'cfg', configMap: { name: 'app-cfg' } }]
  },
  status: {
    phase: 'Running', podIP: '10.244.1.5', qosClass: 'Burstable',
    containerStatuses: [{ name: 'nginx', ready: true, restartCount: 2, imageID: 'docker://abc', state: { running: { startedAt: '2026-01-01T00:00:00Z' } } }],
    ephemeralContainerStatuses: []
  }
};

const fakeApi = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname.replace(/\/+$/, '') || '/';
  if (process.env.GX_TRACE) console.log('[fake]', req.method, p, 'version=' + version);
  if (p === '/version') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ gitVersion: version, major: '1', minor: '29' })); }
  // 资源发现（供 resolveKind 使用）
  if (p === '/api') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ kind: 'APIVersions', versions: ['v1'] })); }
  if (p === '/api/v1') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      kind: 'APIResourceList', groupVersion: 'v1',
      resources: [
        { name: 'pods', kind: 'Pod', namespaced: true, verbs: ['get', 'list', 'watch', 'create', 'update', 'patch', 'delete'] },
        { name: 'pods/ephemeralcontainers', kind: 'Pod', namespaced: true, verbs: ['get', 'patch'] }
      ]
    }));
  }
  if (p === '/api/v1/namespaces/prod/pods/web-1') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(POD_OBJ));
  }
  if (p === '/api/v1/namespaces/prod/pods/web-1/ephemeralcontainers') {
    let body = '';
    req.on('data', (c) => body += c);
    req.on('end', () => {
      patchCount++;
      ephemeralCalls.push(JSON.parse(body || '{}'));
      // 模拟注入成功：写回 pod 对象
      const eph = (JSON.parse(body || '{}').spec || {}).ephemeralContainers || [];
      POD_OBJ.spec.ephemeralContainers = (POD_OBJ.spec.ephemeralContainers || []).concat(eph);
      POD_OBJ.status.ephemeralContainerStatuses = (POD_OBJ.status.ephemeralContainerStatuses || []).concat(
        eph.map((c) => ({ name: c.name, ready: true, state: { running: { startedAt: '2026-01-01T00:00:00Z' } } }))
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(POD_OBJ));
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ kind: 'Status', code: 404, message: 'not found: ' + p }));
});
fakeApi.on('upgrade', (req, socket) => { socket.write('HTTP/1.1 400\r\nContent-Length: 0\r\n\r\n'); socket.destroy(); });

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

test('注入调试容器：成功写入 ephemeralContainers 子资源', async () => {
  await boot();
  // 先注册集群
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
  const added = await api('/api/k8s/clusters', 'POST', { name: 'pd', kubeconfig: kc, namespace: 'prod' });
  assert.equal(added.status, 200, added.text);
  const cid = added.payload.cluster.id;

  const inj = await api(`/api/k8s/clusters/${cid}/pods/ephemeral`, 'POST', {
    namespace: 'prod', pod: 'web-1', image: 'busybox:1.36', name: 'debugger',
    command: ['/bin/sh'], target: ['nginx'], stdin: true, tty: true
  });
  assert.equal(inj.status, 200, inj.text);
  assert.equal(inj.payload.ok, true);
  assert.equal(inj.payload.container.name, 'debugger');
  assert.equal(inj.payload.container.image, 'busybox:1.36');
  assert.equal(inj.payload.container.targetContainerName, 'nginx');
  // 实际写入了 apiserver
  assert.equal(ephemeralCalls.length, 1);
  const eph = ephemeralCalls[0].spec.ephemeralContainers;
  assert.equal(eph.length, 1);
  assert.equal(eph[0].name, 'debugger');
  assert.equal(eph[0].image, 'busybox:1.36');
  assert.deepEqual(eph[0].command, ['/bin/sh']);

  // 列出调试容器
  const list = await api(`/api/k8s/clusters/${cid}/pods/ephemeral?namespace=prod&pod=web-1`);
  assert.equal(list.status, 200, list.text);
  assert.equal(list.payload.containers.length, 1);
  assert.equal(list.payload.containers[0].name, 'debugger');
  assert.equal(list.payload.containers[0].state, 'Running');
});

test('同名调试容器重复注入被拒绝', async () => {
  await boot();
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
  const added = await api('/api/k8s/clusters', 'POST', { name: 'pd2', kubeconfig: kc, namespace: 'prod' });
  const cid = added.payload.cluster.id;
  // 先注入一个
  await api(`/api/k8s/clusters/${cid}/pods/ephemeral`, 'POST', { namespace: 'prod', pod: 'web-1', image: 'busybox:1.36', name: 'dup', command: ['/bin/sh'] });
  // 再注入同名
  const again = await api(`/api/k8s/clusters/${cid}/pods/ephemeral`, 'POST', { namespace: 'prod', pod: 'web-1', image: 'busybox:1.36', name: 'dup', command: ['/bin/sh'] });
  assert.equal(again.status, 409);
  assert.match(again.payload.error, /已有同名调试容器/);
});

test('缺少镜像或容器名非法时给出明确错误', async () => {
  await boot();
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
  const added = await api('/api/k8s/clusters', 'POST', { name: 'pd3', kubeconfig: kc, namespace: 'prod' });
  const cid = added.payload.cluster.id;
  const noImage = await api(`/api/k8s/clusters/${cid}/pods/ephemeral`, 'POST', { namespace: 'prod', pod: 'web-1', name: 'x' });
  assert.equal(noImage.status, 400);
  assert.match(noImage.payload.error, /调试镜像/);
  const badName = await api(`/api/k8s/clusters/${cid}/pods/ephemeral`, 'POST', { namespace: 'prod', pod: 'web-1', image: 'busybox', name: 'bad name!' });
  assert.equal(badName.status, 400);
  assert.match(badName.payload.error, /名称不合法/);
});

test('集群版本低于 1.23 时拒绝注入', async () => {
  await boot();
  version = 'v1.20.5';
  try {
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
    const added = await api('/api/k8s/clusters', 'POST', { name: 'pd4', kubeconfig: kc, namespace: 'prod' });
    const cid = added.payload.cluster.id;
    const r = await api(`/api/k8s/clusters/${cid}/pods/ephemeral`, 'POST', { namespace: 'prod', pod: 'web-1', image: 'busybox', name: 'old' });
    assert.equal(r.status, 400);
    assert.match(r.payload.error, /版本|1\.23/);
  } finally { version = 'v1.29.3'; }
});

test('Pod 资源用量汇总（requests/limits）可获取', async () => {
  await boot();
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
  const added = await api('/api/k8s/clusters', 'POST', { name: 'pd5', kubeconfig: kc, namespace: 'prod' });
  const cid = added.payload.cluster.id;
  const r = await api(`/api/k8s/clusters/${cid}/object?kind=pods&name=web-1&namespace=prod`);
  assert.equal(r.status, 200, r.text);
  const obj = r.payload.object;
  assert.equal(obj.kind, 'Pod');
  assert.equal(obj.spec.containers[0].resources.requests.cpu, '100m');
  assert.equal(obj.spec.volumes.length, 2);
  assert.equal(obj.spec.volumes[1].configMap.name, 'app-cfg');
});
