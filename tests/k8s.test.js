'use strict';
/**
 * K8S 模块测试：内置一个假的 kube-apiserver（仅监听 127.0.0.1），
 * 验证集群接入、资源发现、列表归一化、日志、写操作确认门槛与只读开关。
 * 全程不会连接任何真实集群。
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { freeBlock, freePort } = require('./free-port');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-k8s-test-'));
let opsPort = 0;
let apiPort = 0;
let base = '';
const fakeKubeconfig = (port) => `apiVersion: v1
kind: Config
current-context: fake
clusters:
- name: fake
  cluster:
    server: http://127.0.0.1:${port}
contexts:
- name: fake
  context:
    cluster: fake
    user: fake-user
    namespace: default
users:
- name: fake-user
  user:
    token: fake-token-123
`;

/* ----------------------------- 假集群数据 ----------------------------- */
const pods = [
  {
    apiVersion: 'v1', kind: 'Pod', metadata: { name: 'web-7d9-x1', namespace: 'prod', creationTimestamp: new Date(Date.now() - 3600e3).toISOString(), ownerReferences: [{ kind: 'ReplicaSet', name: 'web-7d9' }], labels: { app: 'web' } },
    spec: { nodeName: 'node-a', containers: [{ name: 'app', image: 'nginx:1.27', resources: { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '500m', memory: '512Mi' } }, ports: [{ containerPort: 8080 }] }], volumes: [{ name: 'cfg', configMap: { name: 'web-cfg' } }] },
    status: { phase: 'Running', podIP: '10.42.0.9', hostIP: '10.0.0.11', startTime: new Date().toISOString(), qosClass: 'Burstable', containerStatuses: [{ name: 'app', ready: true, restartCount: 3, image: 'nginx:1.27', state: { running: { startedAt: new Date().toISOString() } } }] }
  },
  {
    apiVersion: 'v1', kind: 'Pod', metadata: { name: 'job-bad-1', namespace: 'batch', creationTimestamp: new Date(Date.now() - 60e3).toISOString() },
    spec: { nodeName: 'node-b', containers: [{ name: 'main', image: 'busybox' }] },
    status: { phase: 'Failed', reason: 'Evicted', message: 'The node was low on resource: ephemeral-storage.' }
  }
];
const nodes = [
  {
    apiVersion: 'v1', kind: 'Node', metadata: { name: 'node-a', creationTimestamp: new Date(Date.now() - 86400e3).toISOString(), labels: { 'node-role.kubernetes.io/control-plane': '' } },
    spec: {}, status: { addresses: [{ type: 'InternalIP', address: '10.0.0.11' }], capacity: { cpu: '8', memory: '16Gi', pods: '110' }, allocatable: { cpu: '7800m', memory: '15Gi', pods: '110' }, nodeInfo: { kubeletVersion: 'v1.37.2+k3s1', osImage: 'Ubuntu 24.04.1 LTS', containerRuntimeVersion: 'containerd://1.7.24', architecture: 'amd64' }, conditions: [{ type: 'Ready', status: 'True' }, { type: 'DiskPressure', status: 'False' }] }
  },
  {
    apiVersion: 'v1', kind: 'Node', metadata: { name: 'node-b', creationTimestamp: new Date(Date.now() - 86400e3).toISOString(), labels: {} },
    spec: { unschedulable: true }, status: { addresses: [{ type: 'InternalIP', address: '10.0.0.12' }], capacity: { cpu: '4', memory: '8Gi', pods: '110' }, allocatable: { cpu: '3900m', memory: '7600Mi', pods: '110' }, nodeInfo: { kubeletVersion: 'v1.37.2+k3s1', osImage: 'Rocky Linux 9.4' }, conditions: [{ type: 'Ready', status: 'False', reason: 'KubeletNotReady' }] }
  }
];
const deployments = [{
  apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web', namespace: 'prod', creationTimestamp: new Date(Date.now() - 7200e3).toISOString(), annotations: { 'deployment.kubernetes.io/revision': '3' } },
  spec: { replicas: 3, strategy: { type: 'RollingUpdate' }, selector: { matchLabels: { app: 'web' } }, template: { spec: { containers: [{ name: 'app', image: 'nginx:1.27' }] } } },
  status: { readyReplicas: 2, replicas: 3, conditions: [{ type: 'Progressing', status: 'True', reason: 'ReplicaSetUpdated', message: 'Scaled up replica set web-7d9' }] }
}];
const replicasets = [
  { metadata: { name: 'web-7d9', namespace: 'prod', annotations: { 'deployment.kubernetes.io/revision': '3' } }, spec: { replicas: 3, template: { spec: { containers: [{ name: 'app', image: 'nginx:1.27' }] } } }, status: { readyReplicas: 2 } },
  { metadata: { name: 'web-6ab', namespace: 'prod', annotations: { 'deployment.kubernetes.io/revision': '2' } }, spec: { replicas: 0, template: { spec: { containers: [{ name: 'app', image: 'nginx:1.25' }] } } }, status: { readyReplicas: 0 } }
];
const events = [{ metadata: { name: 'e1', uid: 'e1' }, type: 'Warning', reason: 'FailedScheduling', message: '0/2 nodes are available: 2 node(s) were unschedulable.', involvedObject: { kind: 'Pod', name: 'job-bad-1', namespace: 'batch' }, lastTimestamp: new Date().toISOString(), count: 5, source: { component: 'default-scheduler' } }];

const ROUTES = {
  '/version': { major: '1', minor: '37', gitVersion: 'v1.37.2+k3s1', platform: 'linux/amd64' },
  '/api': { kind: 'APIVersions', versions: ['v1'] },
  '/api/v1': {
    kind: 'APIResourceList', groupVersion: 'v1', resources: [
      { name: 'pods', kind: 'Pod', namespaced: true, verbs: ['get', 'list', 'watch', 'create', 'update', 'patch', 'delete'], shortNames: ['po'] },
      { name: 'nodes', kind: 'Node', namespaced: false, verbs: ['get', 'list', 'patch', 'delete'], shortNames: ['no'] },
      { name: 'namespaces', kind: 'Namespace', namespaced: false, verbs: ['get', 'list', 'create', 'delete'], shortNames: ['ns'] },
      { name: 'services', kind: 'Service', namespaced: true, verbs: ['get', 'list', 'create', 'delete'], shortNames: ['svc'] },
      { name: 'events', kind: 'Event', namespaced: true, verbs: ['get', 'list'], shortNames: ['ev'] },
      { name: 'configmaps', kind: 'ConfigMap', namespaced: true, verbs: ['get', 'list'], shortNames: ['cm'] },
      { name: 'secrets', kind: 'Secret', namespaced: true, verbs: ['get', 'list'] },
      { name: 'persistentvolumeclaims', kind: 'PersistentVolumeClaim', namespaced: true, verbs: ['get', 'list'], shortNames: ['pvc'] },
      { name: 'serviceaccounts', kind: 'ServiceAccount', namespaced: true, verbs: ['get', 'list'] }
    ]
  },
  '/apis': { kind: 'APIGroupList', groups: [{ name: 'apps', preferredVersion: { groupVersion: 'apps/v1' } }, { name: 'metrics.k8s.io', preferredVersion: { groupVersion: 'metrics.k8s.io/v1beta1' } }, { name: 'apiextensions.k8s.io', preferredVersion: { groupVersion: 'apiextensions.k8s.io/v1' } }, { name: 'helm.cattle.io', preferredVersion: { groupVersion: 'helm.cattle.io/v1' } }] },
  '/apis/apps/v1': { kind: 'APIResourceList', groupVersion: 'apps/v1', resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true, verbs: ['get', 'list', 'patch', 'update', 'delete'], shortNames: ['deploy'] }, { name: 'replicasets', kind: 'ReplicaSet', namespaced: true, verbs: ['get', 'list'] }] },
  '/apis/metrics.k8s.io/v1beta1': { kind: 'APIResourceList', groupVersion: 'metrics.k8s.io/v1beta1', resources: [{ name: 'nodes', kind: 'NodeMetrics', namespaced: false, verbs: ['get', 'list'] }, { name: 'pods', kind: 'PodMetrics', namespaced: true, verbs: ['get', 'list'] }] },
  '/apis/apiextensions.k8s.io/v1': { kind: 'APIResourceList', groupVersion: 'apiextensions.k8s.io/v1', resources: [{ name: 'customresourcedefinitions', kind: 'CustomResourceDefinition', namespaced: false, verbs: ['get', 'list'], shortNames: ['crd', 'crds'] }] },
  '/apis/helm.cattle.io/v1': { kind: 'APIResourceList', groupVersion: 'helm.cattle.io/v1', resources: [{ name: 'helmcharts', kind: 'HelmChart', namespaced: true, verbs: ['get', 'list', 'create', 'delete'], shortNames: ['hc'] }] },
  '/api/v1/pods': { kind: 'PodList', metadata: {}, items: pods },
  '/api/v1/namespaces/prod/pods': { kind: 'PodList', metadata: {}, items: [pods[0]] },
  '/api/v1/namespaces/prod/pods/web-7d9-x1': pods[0],
  '/api/v1/namespaces/batch/pods/job-bad-1': pods[1],
  '/api/v1/nodes': { kind: 'NodeList', metadata: {}, items: nodes },
  '/api/v1/nodes/node-a': nodes[0],
  '/api/v1/namespaces': { kind: 'NamespaceList', metadata: {}, items: [{ metadata: { name: 'default', creationTimestamp: new Date().toISOString() }, status: { phase: 'Active' } }, { metadata: { name: 'prod' }, status: { phase: 'Active' } }] },
  '/api/v1/services': { kind: 'ServiceList', metadata: {}, items: [{ apiVersion: 'v1', kind: 'Service', metadata: { name: 'web-svc', namespace: 'prod' }, spec: { type: 'ClusterIP', clusterIP: '10.43.1.2', ports: [{ port: 80, targetPort: 8080, protocol: 'TCP' }], selector: { app: 'web' } } }] },
  '/api/v1/namespaces/prod/services/web-svc': { apiVersion: 'v1', kind: 'Service', metadata: { name: 'web-svc', namespace: 'prod' }, spec: { type: 'ClusterIP', clusterIP: '10.43.1.2', ports: [{ port: 80, targetPort: 8080 }], selector: { app: 'web' } } },
  '/api/v1/namespaces/prod/endpoints/web-svc': { apiVersion: 'v1', kind: 'Endpoints', metadata: { name: 'web-svc', namespace: 'prod' }, subsets: [{ addresses: [{ ip: '10.42.0.9' }], ports: [{ name: 'http', port: 8080 }] }] },
  '/api/v1/events': { kind: 'EventList', metadata: {}, items: events },
  '/api/v1/configmaps': { kind: 'ConfigMapList', metadata: {}, items: [{ metadata: { name: 'web-cfg', namespace: 'prod' }, data: { 'app.yaml': 'a: 1' } }] },
  '/api/v1/namespaces/prod/configmaps/web-cfg': { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'web-cfg', namespace: 'prod' }, data: { 'app.yaml': 'a: 1' } },
  '/api/v1/secrets': { kind: 'SecretList', metadata: {}, items: [{ metadata: { name: 'web-tls', namespace: 'prod' }, type: 'kubernetes.io/tls', data: { 'tls.crt': 'AAA', 'tls.key': 'BBB' } }] },
  '/api/v1/persistentvolumeclaims': { kind: 'PersistentVolumeClaimList', metadata: {}, items: [{ metadata: { name: 'data-0', namespace: 'prod' }, spec: { resources: { requests: { storage: '10Gi' } }, accessModes: ['ReadWriteOnce'], storageClassName: 'local-path' }, status: { phase: 'Pending' } }] },
  // 真实 apiserver 的 List item 不带 kind 字段（kind 只出现在列表级 xxxList 上）。
  // 这里刻意用无 kind 的 item 复现该形态，确保后端能按资源类型推导出 row.kind。
  '/apis/apps/v1/deployments': { kind: 'DeploymentList', metadata: {}, items: deployments.map((d) => ({ metadata: d.metadata, spec: d.spec, status: d.status })) },
  '/apis/apps/v1/namespaces/prod/deployments': { kind: 'DeploymentList', metadata: {}, items: deployments.map((d) => ({ metadata: d.metadata, spec: d.spec, status: d.status })) },
  '/apis/apps/v1/namespaces/prod/deployments/web': deployments[0],
  '/apis/apps/v1/namespaces/prod/deployments/web/scale': { apiVersion: 'apps/v1', kind: 'Scale', metadata: { name: 'web' }, spec: { replicas: 3 } },
  '/apis/apps/v1/namespaces/prod/replicasets': { kind: 'ReplicaSetList', metadata: {}, items: replicasets },
  '/apis/metrics.k8s.io/v1beta1/nodes': { kind: 'NodeMetricsList', items: [{ metadata: { name: 'node-a' }, window: '30s', usage: { cpu: '123456000n', memory: '4Gi' } }, { metadata: { name: 'node-b' }, window: '30s', usage: { cpu: '10m', memory: '500Mi' } }] },
  '/apis/metrics.k8s.io/v1beta1/pods': { kind: 'PodMetricsList', items: [{ metadata: { name: 'web-7d9-x1', namespace: 'prod' }, containers: [{ name: 'app', usage: { cpu: '42m', memory: '96Mi' } }] }] },
  '/apis/apiextensions.k8s.io/v1/customresourcedefinitions': { kind: 'CustomResourceDefinitionList', metadata: {}, items: [{ metadata: { name: 'helmcharts.helm.cattle.io', creationTimestamp: new Date().toISOString() }, spec: { group: 'helm.cattle.io', names: { kind: 'HelmChart', plural: 'helmcharts', shortNames: ['hc'] }, scope: 'Namespaced', versions: [{ name: 'v1', served: true, storage: true }] }, status: { established: true } }] },
  '/apis/helm.cattle.io/v1/helmcharts': { kind: 'HelmChartList', metadata: {}, items: [{ apiVersion: 'helm.cattle.io/v1', kind: 'HelmChart', metadata: { name: 'coredns', namespace: 'kube-system' }, spec: { chart: 'rke2-coredns', targetNamespace: 'kube-system' }, status: { conditions: [{ type: 'Ready', status: 'True' }] } }] },
  '/apis/helm.cattle.io/v1/namespaces/kube-system/helmcharts': { kind: 'HelmChartList', metadata: {}, items: [{ apiVersion: 'helm.cattle.io/v1', kind: 'HelmChart', metadata: { name: 'coredns', namespace: 'kube-system' }, spec: { chart: 'rke2-coredns' }, status: { conditions: [{ type: 'Ready', status: 'True' }] } }] }
};

const calls = { patch: [], put: [], delete: [], post: [] };
let closing = false;
const fakeApi = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${apiPort}`);
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const deny = (code, message) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ kind: 'Status', apiVersion: 'v1', status: 'Failure', message, reason: code === 404 ? 'NotFound' : 'Forbidden', code })); };
  if (req.method !== 'GET' && !['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return deny(405, 'method not allowed');
  if (req.headers.authorization !== 'Bearer fake-token-123') return deny(401, 'Unauthorized');
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    if (raw) { try { body = req.headers['content-type'] === 'application/yaml' ? raw : JSON.parse(raw); } catch { body = raw; } }
    if (p.endsWith('/log')) { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('2026-12-09T10:00:00Z stdout line one\n2026-12-09T10:00:01Z Error: boom\n'); }
    if (p.endsWith('/eviction')) { calls.post.push({ p, body }); res.writeHead(201, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ kind: 'Status', status: 'Success' })); }
    if (req.method === 'GET') {
      if (p === '/api/v1/namespaces/batch/events' || p === '/api/v1/namespaces/prod/events' || p === '/api/v1/events') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ kind: 'EventList', metadata: {}, items: events }));
      }
      const hit = ROUTES[p];
      if (hit === undefined) return deny(404, `the server could not find the requested resource: ${p}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(hit));
    }
    calls[req.method.toLowerCase()].push({ p, body, contentType: req.headers['content-type'] });
    res.writeHead(req.method === 'POST' ? 201 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ kind: 'Status', apiVersion: 'v1', status: 'Success', details: { name: p.split('/').pop() }, object: body }));
  });
});
let child = null;
let started = null;

/** 分配经过 bind 校验的空闲端口并拉起后端与假集群（避免 Windows 动态端口区间导致的随机抢占）。 */
async function boot() {
  if (started) return started;
  started = (async () => {
    apiPort = await freePort();
    opsPort = await freePort();
    base = `http://127.0.0.1:${opsPort}`;
    await new Promise((r) => fakeApi.listen(apiPort, '127.0.0.1', r));
    child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, HOST: '127.0.0.1', PORT: String(opsPort), DEMO_MODE: '1', DATA_DIR: tmp, K8S_ALLOW_HTTP_CLUSTERS: '1', MONITOR_ENABLED: '0' },
      stdio: ['ignore', fs.openSync(path.join(tmp, 'server.out.log'), 'w'), fs.openSync(path.join(tmp, 'server.err.log'), 'w')]
    });
    child.on('exit', (code) => { if (code && !closing) process.stderr.write(`[test] ops server exited code=${code}\n${serverLog().slice(0, 2000)}\n`); });
    await ready();
  })();
  return started;
}
after(async () => { closing = true; if (child) child.kill(); if (fakeApi.listening) fakeApi.close(); await new Promise((r) => setTimeout(r, 300)); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* Windows 句柄延迟释放，忽略 */ } });
function serverLog() { try { return fs.readFileSync(path.join(tmp, 'server.err.log'), 'utf8').slice(-3000); } catch { return ''; } }

async function ready() { for (let i = 0; i < 120; i++) { try { const r = await fetch(base + '/api/health'); if (r.ok) return; } catch { } await new Promise((r) => setTimeout(r, 100)); } throw new Error('backend did not become ready\n' + serverLog()); }
async function req(p, method = 'GET', data) {
  const opts = { method, headers: {} };
  if (data !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(data); }
  const r = await fetch(base + p, opts);
  const payload = await r.json().catch(() => ({}));
  return { status: r.status, payload };
}
let clusterId = '';
async function ensureCluster() {
  if (clusterId) return clusterId;
  await boot();
  const added = await req('/api/k8s/clusters', 'POST', { name: '假集群', kubeconfig: fakeKubeconfig(apiPort), namespace: 'prod' });
  assert.equal(added.status, 200, JSON.stringify(added.payload));
  clusterId = added.payload.cluster.id;
  return clusterId;
}

test('集群接入：空态、导入、脱敏与错误处理', async () => {
  await boot();
  const empty = await req('/api/k8s/clusters');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.payload.clusters, []);
  assert.equal(empty.payload.mutations, true);
  assert.equal(empty.payload.exportEnabled, false);

  const added = await req('/api/k8s/clusters', 'POST', { name: '假集群', kubeconfig: fakeKubeconfig(apiPort), remark: '测试用', namespace: 'prod' });
  assert.equal(added.status, 200, JSON.stringify(added.payload));
  assert.equal(added.payload.healthy, true, JSON.stringify(added.payload));
  assert.equal(added.payload.cluster.server, `http://127.0.0.1:${apiPort}`);
  assert.equal(added.payload.cluster.auth, 'Bearer Token');
  assert.equal(added.payload.cluster.namespace, 'prod');
  clusterId = added.payload.cluster.id;
  assert.ok(!JSON.stringify(added.payload).includes('fake-token-123'), '接口响应不得回传凭据');

  const state = await req('/api/state');
  assert.ok(!JSON.stringify(state.payload).includes('fake-token-123'), 'store/state 不得包含集群凭据');
  // 数据现在存于 SQLite（guanxing.db）；逐表检查不含凭据
  const { DatabaseSync } = require('node:sqlite');
  const sdb = new DatabaseSync(path.join(tmp, 'guanxing.db'));
  for (const table of ['servers', 'alerts', 'monitors', 'rules', 'templates', 'logs', 'settings']) {
    const dump = JSON.stringify(sdb.prepare(`SELECT * FROM ${table}`).all());
    assert.ok(!dump.includes('fake-token-123'), `${table} 不得包含集群凭据`);
  }
  sdb.close();
  const credsFile = fs.readFileSync(path.join(tmp, 'k8s-clusters.json'), 'utf8');
  assert.ok(credsFile.includes('fake-token-123'), '凭据独立保存在 k8s-clusters.json');

  const dup = await req('/api/k8s/clusters', 'POST', { name: '假集群', kubeconfig: fakeKubeconfig(apiPort) });
  assert.equal(dup.status, 409);
  const bad = await req('/api/k8s/clusters', 'POST', { name: '坏的', kubeconfig: 'not a kubeconfig' });
  assert.equal(bad.status, 400);
  const noName = await req('/api/k8s/clusters', 'POST', { kubeconfig: fakeKubeconfig(apiPort) });
  assert.equal(noName.status, 400);
  const missing = await req('/api/k8s/clusters/nope/summary');
  assert.equal(missing.status, 404);
});

test('工作负载行必须带 kind（List item 无 kind 字段时按资源类型推导）', async () => {
  await ensureCluster();
  const res = await req(`/api/k8s/clusters/${clusterId}/resources?kind=deployments&namespace=prod`);
  assert.equal(res.status, 200, JSON.stringify(res.payload));
  const rows = res.payload.rows || [];
  assert.ok(rows.length, '应返回 Deployment 行');
  // 前端依据 row.kind 决定显示「编辑/副本/重启/回滚/暂停」等按钮，缺失会导致按钮全部消失
  assert.equal(rows[0].kind, 'Deployment', 'row.kind 应为 Deployment');
  assert.ok(!/List$/.test(rows[0].kind), 'kind 不应是列表类型');
});

test('集群总览：节点、容量、指标与工作负载归一化', async () => {
  await ensureCluster();
  const summary = await req(`/api/k8s/clusters/${clusterId}/summary`);
  assert.equal(summary.status, 200, JSON.stringify(summary.payload));
  assert.equal(summary.payload.version.gitVersion, 'v1.37.2+k3s1');
  const h = summary.payload.health;
  assert.equal(h.nodes, 2);
  assert.equal(h.nodesReady, 1);
  assert.equal(h.nodesSchedulingDisabled, 1);
  assert.equal(h.pods, 2);
  assert.equal(h.namespaces, 2);
  assert.equal(h.services, 1);
  assert.equal(h.pvcsPending, 1);
  assert.equal(h.metricsAvailable, true);
  assert.equal(h.warnings, 1);
  const nodeA = summary.payload.nodes.find((n) => n.name === 'node-a');
  assert.deepEqual(nodeA.roles, ['control-plane']);
  assert.equal(nodeA.usage.cpuM, 123);
  assert.equal(nodeA.alloc.cpuM, 7800);
  assert.ok(nodeA.usage.cpuPct > 0 && nodeA.usage.cpuPct < 100);
  assert.equal(summary.payload.nodes.find((n) => n.name === 'node-b').status, 'NotReady');
  const dep = summary.payload.workloads.find((w) => w.kind === 'Deployment');
  assert.equal(dep.total, 1);
  assert.deepEqual(dep.abnormal, ['prod/web']);
  assert.equal(summary.payload.phaseCount.Evicted, 1);
  assert.ok(summary.payload.requests.cpuM === 100);
});

test('资源列表：Pod / 节点 / 工作负载 / 别名 / 非法类型 / 路径校验', async () => {
  await ensureCluster();
  const list = await req(`/api/k8s/clusters/${clusterId}/resources?kind=pods`);
  assert.equal(list.status, 200, JSON.stringify(list.payload));
  assert.equal(list.payload.kind, 'Pod');
  assert.equal(list.payload.resource, 'pods');
  const evicted = list.payload.rows.find((r) => r.name === 'job-bad-1');
  assert.equal(evicted.phase, 'Evicted');
  const web = list.payload.rows.find((r) => r.name === 'web-7d9-x1');
  assert.equal(web.phase, 'Running');
  assert.equal(web.ready, '1/1');
  assert.equal(web.restarts, 3);
  assert.equal(web.requests.cpuM, 100);
  assert.equal(web.usage.cpuM, 42);
  assert.equal(web.containers[0].image, 'nginx:1.27');
  assert.equal(web.ownerKind, 'ReplicaSet');

  const alias = await req(`/api/k8s/clusters/${clusterId}/resources?kind=po&namespace=prod`);
  assert.equal(alias.payload.rows.length, 1, '别名 po + 命名空间过滤');
  const deploy = await req(`/api/k8s/clusters/${clusterId}/resources?kind=deploy`);
  assert.equal(deploy.payload.rows[0].ready, '2/3');
  assert.equal(deploy.payload.rows[0].abnormal, true);
  assert.deepEqual(deploy.payload.rows[0].images, ['nginx:1.27']);
  const nodeRows = await req(`/api/k8s/clusters/${clusterId}/resources?kind=nodes`);
  assert.equal(nodeRows.payload.rows.length, 2);
  assert.equal(nodeRows.payload.rows[1].unschedulable, true);
  const pvc = await req(`/api/k8s/clusters/${clusterId}/resources?kind=pvc`);
  assert.equal(pvc.payload.rows[0].status, 'Pending');
  const secret = await req(`/api/k8s/clusters/${clusterId}/resources?kind=secrets`);
  assert.equal(secret.payload.rows[0].type, 'kubernetes.io/tls');
  assert.ok(!JSON.stringify(secret.payload).includes('AAA'), 'Secret 列表不应带出数据值');

  const unknown = await req(`/api/k8s/clusters/${clusterId}/resources?kind=nonexistent`);
  assert.equal(unknown.status, 400);
  const injection = await req(`/api/k8s/clusters/${clusterId}/object?kind=pods&name=${encodeURIComponent('../../etc/passwd')}&namespace=prod`);
  assert.equal(injection.status, 400, '路径穿越必须被拒绝');
});

test('发现、CRD、事件、日志、详情、搜索、指标', async () => {
  await ensureCluster();
  const disc = await req(`/api/k8s/clusters/${clusterId}/discovery`);
  assert.equal(disc.status, 200, JSON.stringify(disc.payload));
  assert.ok(disc.payload.groups.core.some((x) => x.resource === 'pods'));
  assert.ok(disc.payload.groups.apps.some((x) => x.kind === 'Deployment'));

  const crds = await req(`/api/k8s/clusters/${clusterId}/crds`);
  assert.equal(crds.payload.crds[0].kind, 'HelmChart');
  const custom = await req(`/api/k8s/clusters/${clusterId}/resources?kind=helmcharts&namespace=kube-system`);
  assert.equal(custom.status, 200, JSON.stringify(custom.payload));
  assert.equal(custom.payload.rows[0].name, 'coredns');

  const ev = await req(`/api/k8s/clusters/${clusterId}/events`);
  assert.equal(ev.payload.events[0].reason, 'FailedScheduling');
  assert.equal(ev.payload.warnings, 1);

  const logs = await req(`/api/k8s/clusters/${clusterId}/logs?namespace=prod&pod=web-7d9-x1&tail=50`);
  assert.equal(logs.status, 200, JSON.stringify(logs.payload));
  assert.equal(logs.payload.lines, 2);
  assert.match(logs.payload.text, /Error: boom/);

  const detail = await req(`/api/k8s/clusters/${clusterId}/describe?kind=deployment&name=web&namespace=prod`);
  assert.equal(detail.status, 200, JSON.stringify(detail.payload));
  assert.ok(detail.payload.yaml.includes('kind: Deployment'));
  assert.ok(detail.payload.related.some((r) => r.resource === 'replicasets'), 'Deployment 详情应带 ReplicaSet 版本');
  assert.ok(detail.payload.related.some((r) => r.resource === 'events'));

  const svc = await req(`/api/k8s/clusters/${clusterId}/describe?kind=service&name=web-svc&namespace=prod`);
  assert.ok(svc.payload.related.some((r) => r.resource === 'endpoints'), 'Service 详情应带 Endpoints');

  const search = await req(`/api/k8s/clusters/${clusterId}/search?q=web`);
  assert.equal(search.status, 200);
  assert.ok(search.payload.hits.length >= 2, `命中数 ${search.payload.hits.length}`);

  const metrics = await req(`/api/k8s/clusters/${clusterId}/metrics`);
  assert.equal(metrics.status, 200, JSON.stringify(metrics.payload));
  assert.equal(metrics.payload.nodes[0].cpuM, 123);
  assert.equal(metrics.payload.pods[0].cpuM, 42);
});

test('写操作：确认门槛、动作、清单与调试台', async () => {
  await ensureCluster();
  const unconfirmed = await req(`/api/k8s/clusters/${clusterId}/action`, 'POST', { action: 'drain', kind: 'nodes', name: 'node-b' });
  assert.equal(unconfirmed.status, 409, '破坏性操作未确认应返回 409');
  const patchDenied = await req(`/api/k8s/clusters/${clusterId}/object`, 'PATCH', { kind: 'pods', name: 'web-7d9-x1', namespace: 'prod', patch: { metadata: { labels: { a: 'b' } } } });
  assert.equal(patchDenied.status, 409, 'PATCH 未确认应返回 409');
  const deleteDenied = await req(`/api/k8s/clusters/${clusterId}/object?kind=pods&name=web-7d9-x1&namespace=prod`, 'DELETE', {});
  assert.equal(deleteDenied.status, 409, 'DELETE 未确认应返回 409');
  const applyDenied = await req(`/api/k8s/clusters/${clusterId}/apply`, 'POST', { yaml: 'apiVersion: v1\nkind: Namespace\nmetadata:\n  name: x\n' });
  assert.equal(applyDenied.status, 409);

  const scale = await req(`/api/k8s/clusters/${clusterId}/action`, 'POST', { action: 'scale', kind: 'deployments', name: 'web', namespace: 'prod', replicas: 5 });
  assert.equal(scale.status, 200, JSON.stringify(scale.payload));
  assert.match(scale.payload.message, /副本数调整为 5/);
  const badScale = await req(`/api/k8s/clusters/${clusterId}/action`, 'POST', { action: 'scale', kind: 'deployments', name: 'web', namespace: 'prod', replicas: 99999 });
  assert.equal(badScale.status, 400);
  const restart = await req(`/api/k8s/clusters/${clusterId}/action`, 'POST', { action: 'restart', kind: 'deployments', name: 'web', namespace: 'prod' });
  assert.equal(restart.status, 200, JSON.stringify(restart.payload));
  const revisions = await req(`/api/k8s/clusters/${clusterId}/action`, 'POST', { action: 'revisions', kind: 'deployments', name: 'web', namespace: 'prod' });
  assert.equal(revisions.payload.currentRevision, 3);
  assert.equal(revisions.payload.revisions[0].revision, 3);
  const rollback = await req(`/api/k8s/clusters/${clusterId}/action`, 'POST', { action: 'rollback', kind: 'deployments', name: 'web', namespace: 'prod', revision: 2 });
  assert.equal(rollback.status, 200, JSON.stringify(rollback.payload));
  assert.match(rollback.payload.message, /revision 2/);
  const cordon = await req(`/api/k8s/clusters/${clusterId}/action`, 'POST', { action: 'cordon', kind: 'nodes', name: 'node-a' });
  assert.equal(cordon.status, 200, JSON.stringify(cordon.payload));
  const label = await req(`/api/k8s/clusters/${clusterId}/action`, 'POST', { action: 'label', kind: 'nodes', name: 'node-a', labels: { 'ops/guanxing': 'managed' } });
  assert.equal(label.status, 200, JSON.stringify(label.payload));
  const image = await req(`/api/k8s/clusters/${clusterId}/action`, 'POST', { action: 'image', kind: 'deployments', name: 'web', namespace: 'prod', image: 'nginx:1.28' });
  assert.equal(image.status, 200, JSON.stringify(image.payload));
  const drain = await req(`/api/k8s/clusters/${clusterId}/action`, 'POST', { action: 'drain', kind: 'nodes', name: 'node-b', confirm: true });
  assert.equal(drain.status, 200, JSON.stringify(drain.payload));
  const del = await req(`/api/k8s/clusters/${clusterId}/object?kind=pods&name=job-bad-1&namespace=batch`, 'DELETE', { confirm: true });
  assert.equal(del.status, 200, JSON.stringify(del.payload));
  const apply = await req(`/api/k8s/clusters/${clusterId}/apply`, 'POST', { confirm: true, namespace: 'prod', yaml: 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  replicas: 2\n' });
  assert.equal(apply.status, 200, JSON.stringify(apply.payload));
  assert.equal(apply.payload.results[0].action, 'configured', '已存在对象应走 PUT');
  const raw = await req(`/api/k8s/clusters/${clusterId}/raw`, 'POST', { path: '/api/v1/nodes' });
  assert.equal(raw.status, 200);
  assert.equal(raw.payload.ok, true);
  const rawBad = await req(`/api/k8s/clusters/${clusterId}/raw`, 'POST', { path: '../etc/passwd' });
  assert.equal(rawBad.status, 400);
  const rawToken = await req(`/api/k8s/clusters/${clusterId}/raw`, 'POST', { path: '/api/v1/namespaces/default/serviceaccounts/x/token' });
  assert.equal(rawToken.status, 400, '禁止通过调试台签发 ServiceAccount Token');

  const logs = await req('/api/state');
  assert.ok(logs.payload.logs.some((l) => l.type === 'k8s' && /滚动重启|副本数/.test(l.message)), 'K8S 操作应写入平台日志中心');
});

test('回归：https 集群在未设置 K8S_ALLOW_HTTP_CLUSTERS 时必须可用', async () => {
  // 用户实际场景：Rancher 的 https 地址 + 默认 .env（没有 K8S_ALLOW_HTTP_CLUSTERS）。
  // 旧实现用 /^https:$/ 去 test 整个 URL，导致任何集群都被误判为“不是 HTTPS”。
  await boot();
  const httpsPort = await freePort();
  const httpsBase = `http://127.0.0.1:${httpsPort}`;
  const httpsTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-k8s-https-'));
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, HOST: '127.0.0.1', PORT: String(httpsPort), DEMO_MODE: '1', DATA_DIR: httpsTmp, MONITOR_ENABLED: '0' }, stdio: ['ignore', fs.openSync(path.join(httpsTmp, 'o.log'), 'w'), fs.openSync(path.join(httpsTmp, 'e.log'), 'w')] });
  try {
    for (let i = 0; i < 120; i++) { try { const r = await fetch(httpsBase + '/api/health'); if (r.ok) break; } catch { } await new Promise((r) => setTimeout(r, 100)); }
    // kubeconfig 生成器：可指定任意 server，用于覆盖协议判定的每个分支
    const kubeconfigFor = (server, opts = {}) => `apiVersion: v1
kind: Config
current-context: t
clusters:
- name: t
  cluster:
    server: ${server}
${opts.insecure ? '    insecure-skip-tls-verify: true\n' : ''}contexts:
- name: t
  context: { cluster: t, user: u }
users:
- name: u
  user: { token: fake-token-123 }
`;
    const add = await (await fetch(httpsBase + '/api/k8s/clusters', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'https-cluster', kubeconfig: kubeconfigFor(`https://127.0.0.1:${apiPort}`, { insecure: true }), test: false }) })).json();
    assert.ok(add.cluster?.id, 'ADD1: ' + JSON.stringify(add));
    assert.equal(add.cluster.protocol, 'https:');
    assert.equal(add.cluster.plainHttp, false);
    // 关键断言：不得出现“集群地址不是 HTTPS”。这里 TLS 因对端是 http 而握手失败（400），
    // 但请求确实到达了协议判定之后的连接阶段，说明协议门没有误拦 https。
    const list = await fetch(httpsBase + `/api/k8s/clusters/${add.cluster.id}/resources?kind=pods`);
    const body = await list.text();
    assert.ok(!/不是 HTTPS/.test(body), `https 集群被误拦：${body.slice(0, 200)}`);
    assert.ok(list.status !== 403, `https 集群不应返回 403：${body.slice(0, 200)}`);

    // 反向：http:// 地址在默认配置下仍应被拦截
    const add2 = await (await fetch(httpsBase + '/api/k8s/clusters', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'http-cluster', kubeconfig: kubeconfigFor(`http://127.0.0.1:${apiPort}`), test: false }) })).json();
    assert.ok(add2.cluster?.id, 'ADD2: ' + JSON.stringify(add2));
    assert.equal(add2.cluster.plainHttp, true);
    const blocked = await fetch(httpsBase + `/api/k8s/clusters/${add2.cluster.id}/resources?kind=pods`);
    assert.equal(blocked.status, 403, 'http 集群默认应被拦截');
    assert.match(await blocked.text(), /http:\/\/ 明文/);

    // 垃圾地址给出明确报错，而不是笼统的“不是 HTTPS”
    const add3 = await (await fetch(httpsBase + '/api/k8s/clusters', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'junk', kubeconfig: kubeconfigFor('not-a-url', { insecure: true }), test: false }) })).json();
    assert.ok(add3.cluster?.id, 'ADD3: ' + JSON.stringify(add3));
    const junkRes = await fetch(httpsBase + `/api/k8s/clusters/${add3.cluster.id}/resources?kind=pods`);
    assert.equal(junkRes.status, 400);
    assert.match(await junkRes.text(), /无法解析|协议不支持/);
  } finally { proc.kill(); await new Promise((r) => setTimeout(r, 300)); try { fs.rmSync(httpsTmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* 忽略 */ } }
});

test('只读开关、导出限制与备份净化', async () => {
  await boot();
  const roPort = await freePort();
  const roBase = `http://127.0.0.1:${roPort}`;
  const roTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-k8s-ro-'));
  const ro = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, HOST: '127.0.0.1', PORT: String(roPort), DEMO_MODE: '1', DATA_DIR: roTmp, K8S_ALLOW_HTTP_CLUSTERS: '1', K8S_ALLOW_MUTATIONS: '0' }, stdio: 'ignore' });
  try {
    for (let i = 0; i < 120; i++) { try { const r = await fetch(roBase + '/api/health'); if (r.ok) break; } catch { } await new Promise((r) => setTimeout(r, 100)); }
    const c = await (await fetch(roBase + '/api/k8s/clusters', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'ro', kubeconfig: fakeKubeconfig(apiPort) }) })).json();
    assert.ok(c.cluster?.id, JSON.stringify(c));
    const id = c.cluster.id;
    const list = await fetch(roBase + `/api/k8s/clusters/${id}/resources?kind=pods`);
    assert.equal(list.status, 200, '只读模式仍可查看资源');
    const blocked = await fetch(roBase + `/api/k8s/clusters/${id}/action`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'scale', kind: 'deployments', name: 'web', namespace: 'prod', replicas: 1 }) });
    assert.equal(blocked.status, 403, '只读模式应阻止扩缩容');
    const blockedApply = await fetch(roBase + `/api/k8s/clusters/${id}/apply`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true, yaml: 'apiVersion: v1\nkind: Namespace\nmetadata:\n  name: x\n' }) });
    assert.equal(blockedApply.status, 403);
    const exportDenied = await fetch(roBase + `/api/k8s/clusters/${id}/kubeconfig`);
    assert.equal(exportDenied.status, 403, '凭据导出默认关闭');
    // 只读模式必须同时封住「进入容器终端」——exec 可以在容器内执行任意命令，
    // 若放行就等于绕过只读开关直接改文件系统。
    const shellsDenied = await fetch(roBase + `/api/k8s/clusters/${id}/shells?namespace=prod&pod=web-7d9-x1&container=app`);
    assert.equal(shellsDenied.status, 403, '只读模式应阻止 shell 探测');
    assert.match(await shellsDenied.text(), /只读模式/);
    const ticketDenied = await fetch(roBase + `/api/k8s/clusters/${id}/exec-ticket`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ namespace: 'prod', pod: 'web-7d9-x1', container: 'app', shell: '/bin/sh' }) });
    assert.equal(ticketDenied.status, 403, '只读模式不应签发 exec 票据');
    const backup = await (await fetch(roBase + '/api/backups', { method: 'POST' })).json();
    const dl = await (await fetch(roBase + `/api/backups/${backup.id}/download`)).text();
    assert.ok(!dl.includes('fake-token-123'), '备份快照不得包含集群凭据');
    const state = await (await fetch(roBase + '/api/state')).text();
    assert.ok(!state.includes('fake-token-123'), 'state 不得包含集群凭据');
    assert.ok(state.includes('k8sClusters'), 'state 应包含集群数量提示');
  } finally { ro.kill(); await new Promise((r) => setTimeout(r, 300)); try { fs.rmSync(roTmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* 忽略 */ } }
});
