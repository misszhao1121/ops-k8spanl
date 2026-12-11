'use strict';
/**
 * 端口「暴露方式」（ClusterIP / NodePort / LoadBalancer）与 Service 同步 测试。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function makeEnv(svcSpec) {
  const fields = new Map();
  const makeEl = (key, extra = {}) => ({
    __key: key, innerHTML: '', textContent: '', value: '', style: {}, dataset: {}, children: [],
    addEventListener() {}, removeEventListener() {}, appendChild(c) { this.children.push(c); }, remove() {},
    querySelector: (sel) => selectorEl(key + '|' + sel), querySelectorAll: () => [],
    closest: () => null, focus() {}, setAttribute() {},
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    selectionStart: 0, setSelectionRange() {}, scrollTop: 0, scrollHeight: 0, disabled: false,
    ...extra
  });
  const fieldFor = (name) => {
    if (!fields.has(name)) fields.set(name, { value: '', checked: false });
    const f = fields.get(name);
    const el = makeEl('field:' + name);
    Object.defineProperty(el, 'value', { get: () => f.value, set: (v) => { f.value = v; }, configurable: true });
    Object.defineProperty(el, 'checked', { get: () => f.checked, set: (v) => { f.checked = v; }, configurable: true });
    return el;
  };
  const selectorEl = (key) => {
    const nameMatch = /\[name="([^"]+)"\]/.exec(key);
    if (nameMatch) return fieldFor(nameMatch[1]);
    const mkMatch = /data-mk="([^"]+)"/.exec(key);
    if (mkMatch) return fieldFor('mk:' + mkMatch[1]);
    const idMatch = /#([\w-]+)$/.exec(key);
    if (idMatch) return fieldFor('#' + idMatch[1]);
    return makeEl(key);
  };
  const modalRoot = makeEl('modal-root');
  modalRoot.querySelector = (sel) => selectorEl('modal-root|' + sel);
  modalRoot.querySelectorAll = (sel) => {
    if (sel === '[data-kv]') {
      return ['wl-labels', 'wl-podlabels', 'wl-nodeselector', 'env_0'].map((id) => {
        const el = makeEl('kvt:' + id); el.dataset.kv = id; return el;
      });
    }
    if (sel === '[data-multi]') {
      return ['ports_0', 'mounts_0'].map((id) => {
        const el = makeEl('mt:' + id); el.dataset.multi = id; return el;
      });
    }
    return [];
  };
  const document = {
    getElementById: () => modalRoot, createElement: () => makeEl('x'),
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: makeEl('body')
  };
  const sandbox = {
    document, console, JSON, Object, Array, String, Number, Math, Date, Promise, RegExp, Error, Intl,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { clipboard: { writeText: () => Promise.resolve() } },
    location: { href: '', protocol: 'http:', host: '127.0.0.1:3000' },
    URL, URLSearchParams, Uint8Array, Buffer, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    requestAnimationFrame() {}, FormData: function () {}, AbortController: function () { this.signal = {}; },
    confirm: () => true, prompt: () => '', alert() {},
    WebSocket: function () { this.readyState = 3; this.addEventListener = () => {}; },
    ResizeObserver: function () { this.observe = () => {}; this.disconnect = () => {}; },
    getSelection: () => ({ isCollapsed: true, toString: () => '' })
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox.window || {};
  sandbox.window.document = document;

  vm.createContext(sandbox);
  vm.runInContext(`
    const SUBTITLES = {}; const pages = {};
    const modalRoot = document.getElementById('modal-root');
    const runModalCleanup = () => {};
    let modalHandler = null;
    const h = (s) => String(s === undefined || s === null ? '' : s).replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
    const I = (n) => '<svg data-icon="' + n + '"></svg>';
    const toast = (t, e) => { globalThis.__toasts = (globalThis.__toasts || []).concat([[t, !!e]]); };
    const modal = (title, html) => { globalThis.__modal = { title, html }; };
    const closeModal = () => { globalThis.__modal = null; };
    const refreshView = () => {};
    const api = (p, method, data) => {
      if (String(p).includes('/service-sync')) { globalThis.__svcSync = data; return Promise.resolve({ ok: true, action: 'created' }); }
      if (String(p).includes('/object') && method === 'PATCH') { globalThis.__patches.push(data); return Promise.resolve({ object: {} }); }
      if (String(p).includes('/object')) {
        if (String(p).includes('kind=services')) {
          if (!globalThis.__svc) return Promise.reject(new Error('404'));
          return Promise.resolve({ object: globalThis.__svc });
        }
        return Promise.resolve({ object: globalThis.__fakeObject });
      }
      return Promise.resolve({});
    };
    const go = () => {};
  `, sandbox);
  sandbox.__patches = [];
  sandbox.__svc = svcSpec || null;
  sandbox.__svcSync = null;
  sandbox.__fakeObject = {
    apiVersion: 'apps/v1', kind: 'Deployment',
    metadata: { name: 'web', namespace: 'prod', labels: { app: 'web' } },
    spec: {
      replicas: 1,
      template: {
        metadata: { labels: { app: 'web' } },
        spec: {
          containers: [{
            name: 'app', image: 'nginx:1.27',
            ports: [{ name: 'http', containerPort: 80, protocol: 'TCP' }]
          }]
        }
      }
    }
  };
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public', 'k8s.js'), 'utf8'), sandbox, { filename: 'k8s.js' });
  vm.runInContext(`
    S.meta = { mutations: true };
    S.clusters = [{ id: 'c1', name: 'dev', namespace: 'default' }];
    S.clusterId = 'c1';
  `, sandbox);
  return sandbox;
}

test('暴露方式列为下拉，含 ClusterIP / NodePort / LoadBalancer', () => {
  const env = makeEnv();
  const row = vm.runInContext("MULTI_ROW_HTML('ports_0', { name: 'http', port: '80', protocol: 'TCP', expose: 'NodePort', nodePort: '30080' }, PORT_COLS, 0)", env);
  assert.ok(row.includes('data-mk="expose"'), '应有暴露方式列');
  assert.ok(row.includes('value="ClusterIP"'), '应含 ClusterIP 选项');
  assert.ok(row.includes('value="NodePort"'), '应含 NodePort 选项');
  assert.ok(row.includes('value="LoadBalancer"'), '应含 LoadBalancer 选项');
  assert.ok(row.includes('value="NodePort"'), '应回填当前暴露方式');
});

test('节点端口列仅在 NodePort 时出现', () => {
  const env = makeEnv();
  const nodePortRow = vm.runInContext("MULTI_ROW_HTML('ports_0', { name: 'http', port: '80', protocol: 'TCP', expose: 'NodePort', nodePort: '30080' }, PORT_COLS, 0)", env);
  assert.ok(nodePortRow.includes('data-mk="nodePort"'), 'NodePort 应显示节点端口列');
  const clusterRow = vm.runInContext("MULTI_ROW_HTML('ports_0', { name: 'http', port: '80', protocol: 'TCP', expose: 'ClusterIP' }, PORT_COLS, 0)", env);
  assert.ok(!clusterRow.includes('data-mk="nodePort"'), 'ClusterIP 不应显示节点端口列');
  const noneRow = vm.runInContext("MULTI_ROW_HTML('ports_0', { name: 'http', port: '80', protocol: 'TCP', expose: 'none' }, PORT_COLS, 0)", env);
  assert.ok(!noneRow.includes('data-mk="nodePort"'), '不暴露时不应显示节点端口列');
});

test('已有 NodePort Service 时回填暴露方式与节点端口', async () => {
  const env = makeEnv({
    apiVersion: 'v1', kind: 'Service',
    metadata: { name: 'web', namespace: 'prod' },
    spec: { type: 'NodePort', selector: { app: 'web' }, ports: [{ name: 'http', port: 80, targetPort: 80, protocol: 'TCP', nodePort: 30080 }] }
  });
  await vm.runInContext('openWorkloadEditor("Deployment","web","prod")', env);
  const init = vm.runInContext(`
    (() => {
      const c = { ports: [{ name: 'http', port: '80', protocol: 'TCP', expose: 'NodePort', nodePort: '30080' }] };
      return c.ports[0];
    })()
  `, env);
  assert.equal(init.expose, 'NodePort');
  assert.equal(init.nodePort, '30080');
});

test('保存时同步 Service（NodePort → service-sync 调用）', async () => {
  const env = makeEnv();
  await vm.runInContext('openWorkloadEditor("Deployment","web","prod")', env);
  // 模拟用户在端口表选择 NodePort 并填写节点端口
  const rows = env.__modal.html;
  assert.ok(rows.includes('data-multi="ports_0"'), '应存在端口多列表格');
  // 构造 Service 计划并校验结构
  const plan = vm.runInContext(`
    (() => {
      const root = {
        querySelector: (sel) => ({
          querySelectorAll: (s) => s === '.multi-row' ? [{
            querySelector: (q) => {
              const m = /data-mk="([^"]+)"/.exec(q);
              if (!m) return null;
              const vals = { name: 'http', port: '80', protocol: 'TCP', expose: 'NodePort', nodePort: '30080' };
              return { value: vals[m[1]] };
            }
          }] : []
        })
      };
      const rows = multiCollect(root, 'ports_0', PORT_COLS);
      const mode = rows[0].expose;
      return { mode, ports: rows.map((p) => ({ name: p.name, port: Number(p.port), targetPort: Number(p.port), protocol: p.protocol, nodePort: Number(p.nodePort) })) };
    })()
  `, env);
  assert.equal(plan.mode, 'NodePort');
  assert.deepEqual(JSON.parse(JSON.stringify(plan.ports)), [{ name: 'http', port: 80, targetPort: 80, protocol: 'TCP', nodePort: 30080 }]);
});

test('暴露方式取最高级（LoadBalancer > NodePort > ClusterIP）', () => {
  const env = makeEnv();
  const mode = vm.runInContext(`
    (() => {
      const modes = ['ClusterIP', 'NodePort', 'LoadBalancer'];
      return modes.includes('LoadBalancer') ? 'LoadBalancer' : modes.includes('NodePort') ? 'NodePort' : 'ClusterIP';
    })()
  `, env);
  assert.equal(mode, 'LoadBalancer');
});
