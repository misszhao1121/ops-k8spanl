'use strict';
/**
 * 端口 / 挂载卷 的多列表格编辑器测试：
 * 每列一个单元格、固定值列渲染为下拉、增删行、结果收集为 K8s 结构。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function makeEnv() {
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
      if (String(p).includes('/object') && method === 'PATCH') { globalThis.__patches.push(data); return Promise.resolve({ object: {} }); }
      if (String(p).includes('/object')) return Promise.resolve({ object: globalThis.__fakeObject });
      return Promise.resolve({});
    };
    const go = () => {};
  `, sandbox);
  sandbox.__patches = [];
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
            ports: [{ name: 'api', containerPort: 9000, protocol: 'TCP' }],
            volumeMounts: [{ name: 'storage', mountPath: '/data/minio', readOnly: false }]
          }],
          volumes: [{ name: 'storage', emptyDir: {} }]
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

test('端口与挂载卷改为多列表格（每列一个单元格）', async () => {
  const env = makeEnv();
  await vm.runInContext('openWorkloadEditor("Deployment","web","prod")', env);
  const html = env.__modal.html;
  assert.ok(!html.includes('name="ports_0"'), '端口不应是 textarea');
  assert.ok(!html.includes('name="mounts_0"'), '挂载卷不应是 textarea');
  assert.ok(html.includes('data-multi="ports_0"'), '应有端口多列表格');
  assert.ok(html.includes('data-multi="mounts_0"'), '应有挂载卷多列表格');
});

test('固定值列渲染为下拉（协议 / 读写）', async () => {
  const env = makeEnv();
  await vm.runInContext('openWorkloadEditor("Deployment","web","prod")', env);
  const portRow = vm.runInContext("MULTI_ROW_HTML('ports_0', { name: 'api', port: '9000', protocol: 'TCP' }, PORT_COLS, 0)", env);
  assert.ok(portRow.includes('<select'), '协议列应为下拉');
  assert.ok(portRow.includes('data-mk="protocol"'), '应带 protocol 字段标识');
  assert.ok(portRow.includes('value="TCP"'), '应回填当前协议');
  assert.ok(portRow.includes('>TCP<'), '下拉应含 TCP 选项');
  assert.ok(portRow.includes('>UDP<') && portRow.includes('>SCTP<'), '下拉应含全部协议');

  const mountRow = vm.runInContext("MULTI_ROW_HTML('mounts_0', { name: 'storage', path: '/data/minio', ro: 'ro' }, MOUNT_COLS, 0)", env);
  assert.ok(mountRow.includes('<select'), '读写列应为下拉');
  assert.ok(mountRow.includes('value="ro"'), '应回填只读状态');
  assert.ok(mountRow.includes('只读'), '应含中文标签');
});

test('多列表格可增删行', async () => {
  const env = makeEnv();
  await vm.runInContext('openWorkloadEditor("Deployment","web","prod")', env);
  const html = env.__modal.html;
  assert.ok(html.includes('data-multi-add="ports_0"'), '应能添加端口行');
  assert.ok(html.includes('data-multi-add="mounts_0"'), '应能添加挂载行');
  const row = vm.runInContext("MULTI_ROW_HTML('ports_0', { name: '', port: '', protocol: 'TCP' }, PORT_COLS, 1)", env);
  assert.ok(row.includes('data-multi-del="ports_0"'), '行内应能删除');
});

test('multiCollect 结果可映射为 K8s ports / volumeMounts 结构', () => {
  const env = makeEnv();
  const result = vm.runInContext(`
    (() => {
      const cols = PORT_COLS;
      const root = {
        querySelector: (sel) => ({
          querySelectorAll: (s) => s === '.multi-row' ? [{
            querySelector: (q) => {
              const m = /data-mk="([^"]+)"/.exec(q);
              if (!m) return null;
              const vals = { name: 'api', port: '9000', protocol: 'UDP' };
              return { value: vals[m[1]] };
            }
          }] : []
        })
      };
      return multiCollect(root, 'ports_0', cols);
    })()
  `, env);
  assert.equal(result.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(result[0])), { name: 'api', port: '9000', protocol: 'UDP', expose: '', nodePort: '' });
});
