'use strict';
/**
 * 工作负载关联资源（ConfigMap / Secret / Service / PVC）联动编辑测试。
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { freePort } = require('./free-port');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-related-'));
let apiPort = 0, opsPort = 0, base = '', child = null;

const patched = [];   // { path, body }
const created = [];   // { path, body }

const DEPLOY = {
  apiVersion: 'apps/v1', kind: 'Deployment',
  metadata: { name: 'web', namespace: 'prod', uid: 'u1', labels: { app: 'web' } },
  spec: {
    replicas: 2,
    selector: { matchLabels: { app: 'web' } },
    template: {
      metadata: { labels: { app: 'web' } },
      spec: {
        containers: [{
          name: 'nginx', image: 'nginx:1.27',
          envFrom: [{ configMapRef: { name: 'app-cfg' } }, { secretRef: { name: 'app-secret' } }],
          env: [{ name: 'K', valueFrom: { configMapKeyRef: { name: 'app-cfg', key: 'k' } } }]
        }],
        volumes: [
          { name: 'cfg', configMap: { name: 'app-cfg' } },
          { name: 'sec', secret: { secretName: 'app-secret' } },
          { name: 'data', persistentVolumeClaim: { claimName: 'data-pvc' } }
        ]
      }
    }
  },
  status: { replicas: 2, readyReplicas: 2 }
};
const CONFIGMAPS = {
  'app-cfg': { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'app-cfg', namespace: 'prod' }, data: { k: 'v1', logLevel: 'info' } }
};
const SECRETS = {
  'app-secret': { apiVersion: 'v1', kind: 'Secret', metadata: { name: 'app-secret', namespace: 'prod' }, type: 'Opaque', data: { pwd: Buffer.from('s3cret').toString('base64') } }
};
const SERVICES = {
  'web-svc': { apiVersion: 'v1', kind: 'Service', metadata: { name: 'web-svc', namespace: 'prod', labels: { tier: 'front' } }, spec: { type: 'ClusterIP', clusterIP: '10.96.0.10', selector: { app: 'web' }, ports: [{ name: 'http', port: 80, targetPort: 8080, protocol: 'TCP' }] } },
  'other-svc': { apiVersion: 'v1', kind: 'Service', metadata: { name: 'other-svc', namespace: 'prod' }, spec: { type: 'ClusterIP', selector: { app: 'other' }, ports: [{ port: 80 }] } }
};

const fakeApi = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname.replace(/\/+$/, '') || '/';
  const method = req.method;
  let body = '';
  req.on('data', (c) => body += c);
  req.on('end', () => {
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (p === '/version') return json(200, { gitVersion: 'v1.29.3' });
    if (p === '/api') return json(200, { kind: 'APIVersions', versions: ['v1'] });
    if (p === '/apis') return json(200, { kind: 'APIGroupList', groups: [{ name: 'apps', preferredVersion: { groupVersion: 'apps/v1' } }] });
    if (p === '/api/v1') {
      return json(200, { kind: 'APIResourceList', groupVersion: 'v1', resources: [
        { name: 'configmaps', kind: 'ConfigMap', namespaced: true, verbs: ['get', 'list', 'patch', 'create'] },
        { name: 'secrets', kind: 'Secret', namespaced: true, verbs: ['get', 'list', 'patch', 'create'] },
        { name: 'services', kind: 'Service', namespaced: true, verbs: ['get', 'list', 'patch', 'create'] },
        { name: 'persistentvolumeclaims', kind: 'PersistentVolumeClaim', namespaced: true, verbs: ['get', 'list'] }
      ] });
    }
    if (p === '/apis/apps/v1') {
      return json(200, { kind: 'APIResourceList', groupVersion: 'apps/v1', resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true, verbs: ['get', 'list', 'patch'] }] });
    }
    // Deployment
    if (p === '/apis/apps/v1/namespaces/prod/deployments/web') {
      if (method === 'GET') return json(200, DEPLOY);
      if (method === 'PATCH') { patched.push({ path: p, body: JSON.parse(body || '{}') }); return json(200, DEPLOY); }
    }
    // ConfigMaps 列表与单个
    if (p === '/api/v1/namespaces/prod/configmaps') {
      return json(200, { kind: 'ConfigMapList', items: Object.values(CONFIGMAPS) });
    }
    const cmM = p.match(/^\/api\/v1\/namespaces\/prod\/configmaps\/([^/]+)$/);
    if (cmM) {
      if (method === 'GET') {
        const o = CONFIGMAPS[cmM[1]];
        return o ? json(200, o) : json(404, { message: 'not found' });
      }
      if (method === 'PATCH') { patched.push({ path: p, body: JSON.parse(body || '{}') }); return json(200, CONFIGMAPS[cmM[1]] || {}); }
    }
    // Secrets
    const secM = p.match(/^\/api\/v1\/namespaces\/prod\/secrets\/([^/]+)$/);
    if (secM) {
      if (method === 'GET') {
        const o = SECRETS[secM[1]];
        return o ? json(200, o) : json(404, { message: 'not found' });
      }
      if (method === 'PATCH') { patched.push({ path: p, body: JSON.parse(body || '{}') }); return json(200, SECRETS[secM[1]] || {}); }
    }
    // Services 列表
    if (p === '/api/v1/namespaces/prod/services') {
      return json(200, { kind: 'ServiceList', items: Object.values(SERVICES) });
    }
    const svcM = p.match(/^\/api\/v1\/namespaces\/prod\/services\/([^/]+)$/);
    if (svcM && method === 'PATCH') { patched.push({ path: p, body: JSON.parse(body || '{}') }); return json(200, SERVICES[svcM[1]] || {}); }
    // 创建
    if (method === 'POST' && /^\/api\/v1\/namespaces\/prod\/(configmaps|secrets)$/.test(p)) {
      const o = JSON.parse(body || '{}');
      created.push({ path: p, body: o });
      return json(201, o);
    }
    return json(404, { kind: 'Status', code: 404, message: 'not found: ' + p });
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
  const added = await api('/api/k8s/clusters', 'POST', { name: 'rel', kubeconfig: kc, namespace: 'prod' });
  assert.ok(added.payload && added.payload.cluster, added.text);
  return added.payload.cluster.id;
}

test('读取关联资源：ConfigMap / Secret / Service / PVC', async () => {
  await boot();
  const cid = await setupCluster();
  const r = await api(`/api/k8s/clusters/${cid}/related?kind=deployments&name=web&namespace=prod`);
  assert.equal(r.status, 200, r.text);
  const d = r.payload;
  // ConfigMap：来自 volume / envFrom / env.valueFrom（去重）
  assert.equal(d.configMaps.length, 1);
  assert.equal(d.configMaps[0].name, 'app-cfg');
  assert.equal(d.configMaps[0].exists, true);
  assert.equal(d.configMaps[0].data.k, 'v1');
  assert.equal(d.configMaps[0].data.logLevel, 'info');
  // Secret：base64 解码为明文
  assert.equal(d.secrets.length, 1);
  assert.equal(d.secrets[0].name, 'app-secret');
  assert.equal(d.secrets[0].data.pwd, 's3cret', 'Secret 应解码为明文');
  // Service：按 selector 匹配 Pod 标签（other-svc 不匹配）
  assert.equal(d.services.length, 1);
  assert.equal(d.services[0].name, 'web-svc');
  assert.equal(d.services[0].type, 'ClusterIP');
  assert.equal(d.services[0].ports[0].port, 80);
  // PVC
  assert.equal(d.pvcs.length, 1);
  assert.equal(d.pvcs[0].name, 'data-pvc');
});

test('关联资源批量保存：更新 ConfigMap / Secret / Service', async () => {
  await boot();
  const cid = await setupCluster();
  patched.length = 0;
  const r = await api(`/api/k8s/clusters/${cid}/related-save`, 'POST', {
    items: [
      { kind: 'configmaps', name: 'app-cfg', namespace: 'prod', patch: { data: { k: 'v2' } } },
      { kind: 'secrets', name: 'app-secret', namespace: 'prod', patch: { data: { pwd: Buffer.from('new').toString('base64') } } },
      { kind: 'services', name: 'web-svc', namespace: 'prod', patch: { spec: { type: 'NodePort', ports: [{ name: 'http', port: 80, targetPort: 8080, nodePort: 30080, protocol: 'TCP' }] } } }
    ]
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.payload.total, 3);
  assert.equal(r.payload.succeeded, 3);
  assert.equal(r.payload.ok, true);
  assert.equal(patched.length, 3);
  const cm = patched.find((x) => x.path.includes('/configmaps/'));
  assert.equal(cm.body.data.k, 'v2');
  const sec = patched.find((x) => x.path.includes('/secrets/'));
  assert.equal(sec.body.data.pwd, Buffer.from('new').toString('base64'));
  const svc = patched.find((x) => x.path.includes('/services/'));
  assert.equal(svc.body.spec.type, 'NodePort');
  assert.equal(svc.body.spec.ports[0].nodePort, 30080);
});

test('关联资源保存：不存在的资源自动创建', async () => {
  await boot();
  const cid = await setupCluster();
  created.length = 0;
  const r = await api(`/api/k8s/clusters/${cid}/related-save`, 'POST', {
    items: [
      { kind: 'configmaps', name: 'new-cm', namespace: 'prod', create: true, patch: { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'new-cm' }, data: { a: '1' } } }
    ]
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.payload.succeeded, 1);
});

test('关联资源保存：跳过无变更项', async () => {
  await boot();
  const cid = await setupCluster();
  patched.length = 0;
  const r = await api(`/api/k8s/clusters/${cid}/related-save`, 'POST', {
    items: [{ kind: 'configmaps', name: 'app-cfg', namespace: 'prod', patch: {} }]
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.payload.succeeded, 1);
  assert.equal(patched.length, 0, '无变更不应发起 PATCH');
});

test('关联资源保存：删除的键会被显式置 null（否则 merge-patch 删不掉）', async () => {
  await boot();
  const cid = await setupCluster();
  patched.length = 0;
  // 当前 ConfigMap 有 k / logLevel；只提交 k → logLevel 应被置 null
  const r = await api(`/api/k8s/clusters/${cid}/related-save`, 'POST', {
    items: [{ kind: 'configmaps', name: 'app-cfg', namespace: 'prod', patch: { data: { k: 'v9' } } }]
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.payload.succeeded, 1);
  const cm = patched.find((x) => x.path.includes('/configmaps/'));
  assert.ok(cm, '应发起 PATCH');
  assert.equal(cm.body.data.k, 'v9');
  assert.equal(cm.body.data.logLevel, null, '被删除的键应为 null');
});

test('关联资源保存：参数校验', async () => {
  await boot();
  const cid = await setupCluster();
  const empty = await api(`/api/k8s/clusters/${cid}/related-save`, 'POST', { items: [] });
  assert.equal(empty.status, 400);
  const badName = await api(`/api/k8s/clusters/${cid}/related-save`, 'POST', { items: [{ kind: 'configmaps', name: 'bad/name', patch: { data: {} } }] });
  assert.equal(badName.status, 400);
});
