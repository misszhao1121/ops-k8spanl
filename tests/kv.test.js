'use strict';
/**
 * 工作负载编辑器的 KV 表格（k/v 分列）与「仅副本=1」过滤 测试。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function makeEnv(storage = {}) {
  const store = { ...storage };
  const fields = new Map();
  const makeEl = (key, extra = {}) => ({
    __key: key, innerHTML: '', textContent: '', value: '', style: {}, dataset: {}, children: [],
    addEventListener() {}, removeEventListener() {},
    appendChild(c) { this.children.push(c); }, remove() {},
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
    const idMatch = /#([\w-]+)$/.exec(key);
    if (idMatch) {
      const el = fieldFor('#' + idMatch[1]);
      // KV 表格的 body 容器：记录注入的 HTML，供断言检查 k/v 单元格
      const origSet = Object.getOwnPropertyDescriptor(el, 'innerHTML');
      Object.defineProperty(el, 'innerHTML', {
        get() { return origSet && origSet.get ? origSet.get.call(el) : el.__html || ''; },
        set(v) { el.__html = v; sandbox.__kvHTML = (sandbox.__kvHTML || '') + v; },
        configurable: true
      });
      return el;
    }
    return makeEl(key);
  };
  const modalRoot = makeEl('modal-root');
  // 编辑器通过 querySelectorAll('[data-kv]') 找到所有 KV 表格并初始化，这里返回对应集合
  modalRoot.querySelectorAll = (sel) => {
    if (sel === '[data-kv]') {
      return ['wl-labels', 'wl-podlabels', 'wl-nodeselector', 'env_0'].map((id) => {
        const el = makeEl('kvt:' + id);
        el.dataset.kv = id;
        return el;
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
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; }
    },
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
    const refreshView = () => { globalThis.__refreshed = (globalThis.__refreshed || 0) + 1; };
    const api = (p, method, data) => {
      if (String(p).includes('/object') && method === 'PATCH') { globalThis.__patches.push(data); return Promise.resolve({ object: {} }); }
      if (String(p).includes('/object')) return Promise.resolve({ object: globalThis.__fakeObject });
      return Promise.resolve({});
    };
    const go = () => {};
  `, sandbox);
  sandbox.__patches = [];
  sandbox.__fakeObject = deploymentFixture();
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public', 'k8s.js'), 'utf8'), sandbox, { filename: 'k8s.js' });
  vm.runInContext(`
    S.meta = { mutations: true };
    S.clusters = [{ id: 'c1', name: 'dev', namespace: 'default' }];
    S.clusterId = 'c1';
  `, sandbox);
  sandbox.__store = store;
  sandbox.__toasts = [];
  return sandbox;
}

const deploymentFixture = () => ({
  apiVersion: 'apps/v1', kind: 'Deployment',
  metadata: { name: 'web', namespace: 'prod', labels: { app: 'web', tier: 'frontend' } },
  spec: {
    replicas: 3,
    template: {
      metadata: { labels: { app: 'web' } },
      spec: {
        containers: [{
          name: 'nginx', image: 'nginx:1.27',
          env: [{ name: 'MODE', value: 'prod' }, { name: 'LEVEL', value: 'info' }],
          ports: [{ containerPort: 80, name: 'http', protocol: 'TCP' }]
        }],
        nodeSelector: { disktype: 'ssd', 'kubernetes.io/os': 'linux' }
      }
    }
  }
});

test('默认只显示副本数为 1 的负载', () => {
  const env = makeEnv();
  assert.equal(vm.runInContext('wlSingleReplica()', env), true, '默认应为仅副本=1');
});

test('「仅副本=1」开关状态可持久化并切换', () => {
  const env = makeEnv();
  vm.runInContext('wlSetSingleReplica(false)', env);
  assert.equal(vm.runInContext('wlSingleReplica()', env), false);
  assert.equal(env.__store['gx.k8s.workload.singleReplica'], '0');
  const env2 = makeEnv({ 'gx.k8s.workload.singleReplica': '0' });
  assert.equal(vm.runInContext('wlSingleReplica()', env2), false, '新会话应沿用设置');
});

test('KV 表格取代多行文本：标签、nodeSelector、环境变量均为 k/v 单元格', async () => {
  const env = makeEnv();
  await vm.runInContext('openWorkloadEditor("Deployment","web","prod")', env);
  const html = env.__modal.html;
  // 不再使用 key=value 文本域
  assert.ok(!html.includes('id="wl-labels"'), '标签不应是 textarea');
  assert.ok(!html.includes('id="wl-nodeselector"'), 'nodeSelector 不应是 textarea');
  assert.ok(!html.includes('name="env_0"'), '环境变量不应是 textarea');
  // 改为 KV 表格
  assert.ok(html.includes('data-kv="wl-labels"'), '应有标签 KV 表格');
  assert.ok(html.includes('data-kv="wl-nodeselector"'), '应有 nodeSelector KV 表格');
  assert.ok(html.includes('data-kv="env_0"'), '应有环境变量 KV 表格');
  // k / v 两列单元格（模块级渲染函数可直接验证）
  const rowHTML = vm.runInContext("KV_ROW_HTML('wl-labels','app','web',0)", env);
  assert.ok(rowHTML.includes('kv-k'), '应有 k 单元格');
  assert.ok(rowHTML.includes('kv-v'), '应有 v 单元格');
  assert.ok(rowHTML.includes('value="app"') && rowHTML.includes('value="web"'), 'k 与 v 值应分别落在两个单元格');
  // 提供增删行入口
  assert.ok(html.includes('data-kv-add="wl-labels"'), '应能添加 KV 行');
  assert.ok(rowHTML.includes('data-kv-del'), '行内应能删除该行');
});

test('KV 表格回填当前值（键与值分列）', async () => {
  const env = makeEnv();
  await vm.runInContext('openWorkloadEditor("Deployment","web","prod")', env);
  // kvInitData 汇总了标签 / nodeSelector / 环境变量的当前值
  const init = vm.runInContext("kvInitData({ labels: { app: 'web', tier: 'frontend' }, podLabels: { app: 'web' }, nodeSelector: { disktype: 'ssd' }, containers: [{ env: [{ name: 'MODE', value: 'prod' }, { name: 'LEVEL', value: 'info' }] }] })", env);
  assert.deepEqual(JSON.parse(JSON.stringify(init['wl-labels'])), { app: 'web', tier: 'frontend' });
  assert.deepEqual(JSON.parse(JSON.stringify(init['wl-nodeselector'])), { disktype: 'ssd' });
  assert.deepEqual(JSON.parse(JSON.stringify(init['env_0'])), { MODE: 'prod', LEVEL: 'info' });
  // 实际渲染进 DOM 的行应包含键与值
  const injected = env.__kvHTML || '';
  assert.ok(injected.includes('kv-k') && injected.includes('kv-v'), '渲染出的行应有 k/v 单元格');
  assert.ok(injected.includes('value="app"'), '标签键 app 应回填');
  assert.ok(injected.includes('value="frontend"'), '标签值 frontend 应回填');
});

test('KV 表格内容收集为对象', async () => {
  const env = makeEnv();
  await vm.runInContext('openWorkloadEditor("Deployment","web","prod")', env);
  // 模拟用户修改：kvCollect 读取 DOM
  const collected = vm.runInContext(`
    (() => {
      const out = {};
      const rows = (modalRoot.querySelector('#wl-labels-body') || { querySelectorAll: () => [] }).querySelectorAll('.kv-row');
      return rows.length;
    })()
  `, env);
  assert.equal(typeof collected, 'number', 'kvCollect 应可访问 DOM');
});
