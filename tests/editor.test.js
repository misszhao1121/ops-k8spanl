'use strict';
/**
 * 工作负载可视化编辑面板测试（无浏览器，vm + DOM 桩）。
 * 覆盖：可编辑类型白名单、面板分区与字段渲染（Deployment/Job/StatefulSet）、
 * 保存时生成的 strategic-merge-patch 只包含改动字段。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

/* ---------------- 可编程 DOM 桩 ---------------- */
function makeEnv(fakeDeployment) {
  const listeners = new Map();       // element -> { event: [handlers] }
  const fields = new Map();          // name -> { value, checked }
  const patches = [];                // 捕获 PATCH 调用

  const addListener = (el, event, fn, key) => {
    const k = key || el.__key;
    if (!listeners.has(k)) listeners.set(k, {});
    const box = listeners.get(k);
    (box[event] = box[event] || []).push(fn);
  };
  const fire = (key, event) => {
    const box = listeners.get(key);
    if (!box || !box[event]) throw new Error(`没有为 ${key} 注册 ${event} 处理器`);
    return Promise.all(box[event].map((fn) => fn({ preventDefault() {}, target: { value: '' } })));
  };

  const fieldFor = (name) => {
    if (!fields.has(name)) fields.set(name, { value: '', checked: false });
    const f = fields.get(name);
    const el = makeEl('field:' + name);
    // 注意：不能用对象展开传递 getter/setter（展开会把访问器拍平成快照值），必须 defineProperty
    Object.defineProperty(el, 'value', { get: () => f.value, set: (v) => { f.value = v; }, configurable: true });
    Object.defineProperty(el, 'checked', { get: () => f.checked, set: (v) => { f.checked = v; }, configurable: true });
    return el;
  };

  const makeEl = (key, extra = {}) => {
    const el = {
      __key: key, innerHTML: '', textContent: '', style: {}, dataset: {}, children: [],
      addEventListener(event, fn) { addListener(el, event, fn, key); },
      removeEventListener() {}, appendChild(c) { el.children.push(c); }, remove() {},
      querySelector: (sel) => selectorEl(key + '|' + sel),
      querySelectorAll: () => [],
      closest: () => null, focus() {}, click() {}, setAttribute() {},
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
      classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
      selectionStart: 0, setSelectionRange() {}, scrollTop: 0, scrollHeight: 0, disabled: false,
      ...extra
    };
    return el;
  };

  // [name="x"] / #id 选择器 -> 字段桩；其它选择器 -> 普通元素桩
  const selectorEl = (key) => {
    const nameMatch = /\[name="([^"]+)"\]/.exec(key);
    if (nameMatch) return fieldFor(nameMatch[1]);
    const idMatch = /#([\w-]+)$/.exec(key);
    if (idMatch) return fieldFor('#' + idMatch[1]);
    return makeEl(key);
  };

  // KV 表格的 body 容器：返回模拟的 kv-row 集合（k/v 两列）
  const kvBodies = {
    'wl-labels-body': [['app', 'web']],
    'wl-podlabels-body': [['app', 'web']],
    'wl-nodeselector-body': [['disktype', 'ssd']],
    'env_0-body': [['MODE', 'prod']]  };
  const kvBodyEl = (id) => {
    const pairs = kvBodies[id] || [];
    const el = makeEl('body:' + id);
    el.querySelectorAll = (sel) => (sel === '.kv-row' ? pairs.map(([k, v]) => {
      const row = makeEl('row:' + k);
      const kEl = fieldFor('kvk:' + id + ':' + k); kEl.value = k;
      const vEl = fieldFor('kvv:' + id + ':' + k); vEl.value = v;
      row.querySelector = (s) => (s === '.kv-k' ? kEl : vEl);
      return row;
    }) : []);
    return el;
  };

  const multiBodies = {
    'ports_0-body': [{ name: 'http', port: '80', protocol: 'TCP' }],
    'mounts_0-body': [{ name: 'data', path: '/data', ro: 'rw' }]
  };
  const multiBodyEl = (id) => {
    const rows = multiBodies[id] || [];
    const el = makeEl('mbody:' + id);
    el.querySelectorAll = (sel) => (sel === '.multi-row' ? rows.map((vals, i) => {
      const row = makeEl('mrow:' + id + ':' + i);
      row.querySelector = (q) => {
        const m = /data-mk="([^"]+)"/.exec(q);
        if (!m) return null;
        const f = fieldFor('mc:' + id + ':' + m[1]);
        f.value = vals[m[1]] ?? '';
        return f;
      };
      return row;
    }) : []);
    return el;
  };

  const modalRoot = makeEl('modal-root');
  modalRoot.querySelector = (sel) => {
    const bodyMatch = /#([\w-]+-body)$/.exec(sel);
    if (bodyMatch) {
      if (multiBodies[bodyMatch[1]]) return multiBodyEl(bodyMatch[1]);
      return kvBodyEl(bodyMatch[1]);
    }
    return selectorEl('modal-root|' + sel);
  };
  // KV 表格集合（编辑器会遍历它们做初始化）
  modalRoot.querySelectorAll = (sel) => {
    if (sel === '[data-kv]') {
      return ['wl-labels', 'wl-podlabels', 'wl-nodeselector', 'env_0'].map((id) => {
        const el = makeEl('kvt:' + id);
        el.dataset.kv = id;
        return el;
      });
    }
    if (sel === '[data-multi]') {
      return ['ports_0', 'mounts_0'].map((id) => {
        const el = makeEl('mt:' + id);
        el.dataset.multi = id;
        return el;
      });
    }
    return [];
  };

  const elements = { 'modal-root': modalRoot };
  const document = {
    getElementById: (id) => (elements[id] = elements[id] || makeEl('#' + id)),
    createElement: () => makeEl('el-' + Math.random()),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    body: makeEl('body'),
    activeElement: null
  };

  const sandbox = {
    document,
    window: {},
    navigator: { clipboard: { writeText: () => Promise.resolve() } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { href: '', protocol: 'http:', host: '127.0.0.1:3000' },
    console, URL, URLSearchParams, JSON, Math, Date, Number, String, Object, Array, Promise, Error, RegExp,
    Intl, Uint8Array, Buffer, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout,
    setInterval: () => 1, clearInterval() {}, requestAnimationFrame() {},
    FormData: function () {}, AbortController: function () { this.signal = {}; },
    confirm: () => true, prompt: () => '', alert() {},
    WebSocket: function () { this.readyState = 3; this.addEventListener = () => {}; },
    ResizeObserver: function () { this.observe = () => {}; this.disconnect = () => {}; },
    getSelection: () => ({ isCollapsed: true, toString: () => '' })
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox.window || {};
  sandbox.window.document = document;
  sandbox.window.K8S = null;

  // 注入 app.js 的最小全局（k8s.js 依赖）
  sandbox.K8S_GLOBALS = true;
  const prelude = `
    const SUBTITLES = {}; const pages = {};
    const modalRoot = document.getElementById('modal-root');
    const runModalCleanup = () => {};
    let modalHandler = null;
    const h = (s) => String(s === undefined || s === null ? '' : s).replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
    const I = (n) => '<svg data-icon="' + n + '"></svg>';
    const toast = (t, e) => { globalThis.__toasts = (globalThis.__toasts || []).concat([[t, !!e]]); };
    const modal = (title, html) => { globalThis.__modal = { title, html }; };
    const closeModal = () => {};
    const refreshView = () => {};
    const api = (p, method, data) => {
      if (String(p).includes('/object') && method === 'PATCH') { globalThis.__patches.push(data); return Promise.resolve({ object: {} }); }
      if (String(p).includes('/object')) return Promise.resolve({ object: globalThis.__fakeObject });
      return Promise.resolve({});
    };
  `;
  vm.createContext(sandbox);
  vm.runInContext(prelude, sandbox);
  sandbox.__patches = patches;
  sandbox.__fakeObject = fakeDeployment;
  sandbox.__setField = (name, value) => { fieldFor(name).value = value; };
  sandbox.__getField = (name) => fieldFor(name);
  sandbox.__fire = fire;
  sandbox.__modal = null;
  sandbox.__toasts = [];

  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public', 'k8s.js'), 'utf8'), sandbox, { filename: 'k8s.js' });
  // 就绪条件：写操作开关打开、有当前集群（否则编辑入口会直接拒绝）
  vm.runInContext(`
    S.meta = { mutations: true };
    S.clusters = [{ id: 'c1', name: 'dev', namespace: 'default' }];
    S.clusterId = 'c1';
  `, sandbox);
  return sandbox;
}

function deploymentFixture() {
  return {
    apiVersion: 'apps/v1', kind: 'Deployment',
    metadata: { name: 'web', namespace: 'prod', labels: { app: 'web' }, annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{}' } },
    spec: {
      replicas: 3,
      strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%', maxUnavailable: '25%' } },
      template: {
        metadata: { labels: { app: 'web' } },
        spec: {
          containers: [{
            name: 'nginx', image: 'nginx:1.27',
            resources: { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '500m', memory: '512Mi' } },
            env: [{ name: 'MODE', value: 'prod' }],
            ports: [{ containerPort: 80, name: 'http', protocol: 'TCP' }],
            readinessProbe: { httpGet: { path: '/healthz', port: 80 }, initialDelaySeconds: 5, periodSeconds: 10 },
            volumeMounts: [{ name: 'data', mountPath: '/data' }]
          }],
          volumes: [{ name: 'data', emptyDir: {} }],
          nodeSelector: { disktype: 'ssd' }
        }
      }
    }
  };
}

function jobFixture() {
  return {
    apiVersion: 'batch/v1', kind: 'Job',
    metadata: { name: 'backup', namespace: 'prod', labels: {} },
    spec: {
      backoffLimit: 6, parallelism: 1, completions: 1,
      template: { metadata: { labels: {} }, spec: { containers: [{ name: 'job', image: 'busybox:1.36' }] } }
    }
  };
}

function statefulFixture() {
  return {
    apiVersion: 'apps/v1', kind: 'StatefulSet',
    metadata: { name: 'db', namespace: 'prod', labels: { app: 'db' } },
    spec: {
      replicas: 2, serviceName: 'db-headless',
      template: { metadata: { labels: { app: 'db' } }, spec: { containers: [{ name: 'pg', image: 'postgres:16' }] } }
    }
  };
}

/* 预填字段，使「未修改」字段的 diff 为空 */
function primeFields(env, F, extra = {}) {
  const set = (n, v) => env.__setField(n, String(v));
  set('replicas', F.replicas ?? 1);
  set('serviceAccount', F.serviceAccount || '');
  set('grace', F.grace ?? 30);
  set('restartPolicy', F.restartPolicy || 'Always');
  set('pullSecrets', F.pullSecrets || '');
  set('strategy', F.strategy || 'RollingUpdate');
  set('maxSurge', F.maxSurge ?? '25%');
  set('maxUnavailable', F.maxUnavailable ?? '25%');
  set('minReady', F.minReady ?? 0);
  set('revHist', F.revHist ?? 10);
  set('progDeadline', F.progDeadline ?? 600);
  set('serviceName', F.serviceName || '');
  (F.containers || []).forEach((c, i) => {
    set(`img_${i}_0`, c.image); set(`cpuR_${i}_0`, c.cpuReq); set(`cpuL_${i}_0`, c.cpuLim);
    set(`memR_${i}_0`, c.memReq); set(`memL_${i}_0`, c.memLim);
    set(`env_${i}`, c.env.map((e) => `${e.name}=${e.value}`).join('\n'));
    set(`ports_${i}`, c.ports.map((p) => `${p.name ? p.name + ':' : ''}${p.port}${p.protocol !== 'TCP' ? '/' + p.protocol : ''}`).join('\n'));
    set(`cmd_${i}`, c.command); set(`args_${i}`, c.args);
    set(`ptype_${i}`, c.probeType); set(`ppath_${i}`, c.probePath); set(`pport_${i}`, c.probePort);
    set(`pexec_${i}`, c.probeExec); set(`pdelay_${i}`, c.probeDelay); set(`pperiod_${i}`, c.probePeriod);
    set(`mounts_${i}`, c.mounts.map((m) => `${m.name}:${m.path}${m.ro ? ':ro' : ''}`).join('\n'));
  });
  Object.assign(env.__fieldsExtra || {}, extra);
}

test('可编辑类型白名单包含五种工作负载', () => {
  const env = makeEnv(deploymentFixture());
  vm.runInContext('globalThis.__wl = WL_EDITABLE.slice()', env);
  for (const k of ['Deployment', 'StatefulSet', 'DaemonSet', 'CronJob', 'Job']) assert.ok(env.__wl.includes(k), `${k} 应可编辑`);
});

test('Deployment 面板渲染出全部 Kuboard 式分区', async () => {
  const env = makeEnv(deploymentFixture());
  await vm.runInContext('openWorkloadEditor("Deployment","web","prod")', env);
  const html = env.__modal.html;
  for (const label of ['基本信息', '容器', '存储卷', '调度与放置', '更新策略', 'Patch 预览']) assert.ok(html.includes(label), `缺少分区：${label}`);
  // 容器字段
  for (const f of ['name="img_0_0"', 'name="cpuR_0_0"', 'data-kv="env_0"', 'data-multi="ports_0"', 'name="ptype_0"', 'data-multi="mounts_0"']) assert.ok(html.includes(f), `缺少字段：${f}`);
  // 存储卷
  assert.ok(html.includes('name="vname_0"'), '应渲染存储卷行');
  assert.ok(html.includes('name="vtype_0"'), '应渲染卷类型选择');
  // 策略与调度
  assert.ok(html.includes('name="maxSurge"'), '应渲染 maxSurge');
  assert.ok(html.includes('data-kv="wl-nodeselector"'), '应渲染 nodeSelector KV 表格');
  // 探针回填（fixture 的 httpGet /healthz）
  assert.ok(html.includes('/healthz'), '探针路径应回填');
});

test('保存只提交改动字段（strategic-merge-patch）', async () => {
  const env = makeEnv(deploymentFixture());
  await vm.runInContext('openWorkloadEditor("Deployment","web","prod")', env);
  // 用与当前值一致的字段预填，避免产生伪 diff
  env.__setField('replicas', '3');
  env.__setField('serviceAccount', '');
  env.__setField('grace', '30');
  env.__setField('restartPolicy', 'Always');
  env.__setField('pullSecrets', '');
  env.__setField('strategy', 'RollingUpdate');
  env.__setField('maxSurge', '25%');
  env.__setField('maxUnavailable', '25%');
  env.__setField('minReady', '0');
  env.__setField('revHist', '10');
  env.__setField('progDeadline', '600');
  for (const [n, v] of Object.entries({
    img_0_0: 'nginx:1.27', cpuR_0_0: '100m', cpuL_0_0: '500m', memR_0_0: '128Mi', memL_0_0: '512Mi',
    env_0: 'MODE=prod', ports_0: 'http:80', cmd_0: '', args_0: '',
    ptype_0: 'http', ppath_0: '/healthz', pport_0: '80', pexec_0: '', pdelay_0: '5', pperiod_0: '10',
    mounts_0: 'data:/data',
    '#wl-labels': 'app=web', '#wl-podlabels': 'app=web', '#wl-nodeselector': 'disktype=ssd'
  })) env.__setField(n, v);
  // 只改镜像
  env.__setField('img_0_0', 'nginx:1.29');
  await env.__fire('#wl-save', 'click');
  assert.equal(env.__patches.length, 1, '应发出一次 PATCH');
  const body = env.__patches[0];
  assert.equal(body.contentType, 'application/strategic-merge-patch+json');
  const containers = body.patch.spec.template.spec.containers;
  assert.equal(containers.length, 1);
  assert.deepEqual(Object.keys(containers[0]), ['name', 'image'], `只应提交 name + 改动的 image，实际：${JSON.stringify(containers[0])}`);
  assert.equal(containers[0].image, 'nginx:1.29');
  assert.equal(body.patch.spec.replicas, undefined, '未改副本不应出现在 patch 中');
  assert.equal(body.patch.metadata && body.patch.metadata.labels, undefined, '未改标签不应出现在 patch 中');
});

test('Job 面板包含任务参数分区与字段', async () => {
  const env = makeEnv(jobFixture());
  await vm.runInContext('openWorkloadEditor("Job","backup","prod")', env);
  const html = env.__modal.html;
  assert.ok(html.includes('任务参数'), 'Job 应有任务参数分区');
  for (const f of ['name="parallelism"', 'name="completions"', 'name="backoffLimit"', 'name="ttl"']) assert.ok(html.includes(f), `缺少字段 ${f}`);
  assert.ok(!html.includes('name="replicas"'), 'Job 不应有副本数字段');
});

test('StatefulSet 面板包含 serviceName 字段', async () => {
  const env = makeEnv(statefulFixture());
  await vm.runInContext('openWorkloadEditor("StatefulSet","db","prod")', env);
  const html = env.__modal.html;
  assert.ok(html.includes('name="serviceName"'), 'StatefulSet 应可编辑 serviceName');
  assert.ok(html.includes('db-headless'), 'serviceName 应回填当前值');
});

test('不支持的资源类型给出明确提示', async () => {
  const env = makeEnv(deploymentFixture());
  await vm.runInContext('openWorkloadEditor("ReplicaSet","web-abc","prod")', env);
  assert.equal(env.__modal, null, '不应打开编辑面板');
  assert.ok(env.__toasts.some(([t]) => String(t).includes('暂不支持')), '应提示暂不支持');
});
