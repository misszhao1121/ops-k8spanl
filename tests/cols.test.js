'use strict';
/**
 * 工作负载列表「显示列」功能测试。
 * 覆盖：默认全显、勾选后仅显示所选列、名称/操作列必选保留、选择持久化与容错。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function makeEnv(storage = {}) {
  const store = { ...storage };
  const listeners = new Map();
  const fields = new Map();
  const makeEl = (key, extra = {}) => ({
    __key: key, innerHTML: '', textContent: '', value: '', style: {}, dataset: {}, children: [],
    addEventListener(event, fn) {
      if (!listeners.has(key)) listeners.set(key, {});
      const box = listeners.get(key);
      (box[event] = box[event] || []).push(fn);
    },
    removeEventListener() {}, appendChild(c) { this.children.push(c); }, remove() {},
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
    if (idMatch) return fieldFor('#' + idMatch[1]);
    const valMatch = /input\[value="([^"]+)"\]/.exec(key);
    if (valMatch) return fieldFor('value:' + valMatch[1]);
    return makeEl(key);
  };
  const modalRoot = makeEl('modal-root');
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
    const api = () => Promise.resolve({});
    const go = () => {};
  `, sandbox);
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

test('默认显示全部列', () => {
  const env = makeEnv();
  const keys = vm.runInContext('loadWlCols()', env);
  assert.equal(keys.length, 8);
  for (const k of ['name', 'ready', 'replicas', 'images', 'strategy', 'conditions', 'age', 'actions']) {
    assert.ok(keys.includes(k), `默认应包含 ${k}`);
  }
});

test('名称与操作列为必选，持久化后仍保留', () => {
  const env = makeEnv();
  vm.runInContext('saveWlCols(["name","images"])', env);
  const keys = vm.runInContext('loadWlCols()', env);
  assert.ok(keys.includes('name'), '名称列必须保留');
  assert.ok(keys.includes('actions'), '操作列必须保留');
  assert.ok(keys.includes('images'), '已勾选的列应保留');
  assert.ok(!keys.includes('conditions'), '未勾选的列应隐藏');
});

test('列顺序遵循定义顺序，而非勾选顺序', () => {
  const env = makeEnv();
  vm.runInContext('saveWlCols(["actions","ready","name"])', env);
  const keys = vm.runInContext('loadWlCols()', env);
  assert.deepEqual(JSON.parse(JSON.stringify(keys)), ['name', 'ready', 'actions']);
});

test('损坏的存储值回退为默认全显', () => {
  const env = makeEnv({ 'gx.k8s.workload.cols': 'not-json' });
  const keys = vm.runInContext('loadWlCols()', env);
  assert.equal(keys.length, 8, '无法解析时应回退默认');
});

test('未知列名被忽略', () => {
  const env = makeEnv();
  vm.runInContext('saveWlCols(["name","bogus","actions"])', env);
  const keys = vm.runInContext('loadWlCols()', env);
  assert.ok(!keys.includes('bogus'), '未知列应被丢弃');
  assert.equal(keys.length, 2);
});

test('选择被持久化到 localStorage', () => {
  const env = makeEnv();
  vm.runInContext('saveWlCols(["name","replicas","actions"])', env);
  const raw = env.__store['gx.k8s.workload.cols'];
  assert.ok(raw, '应写入 localStorage');
  assert.deepEqual(JSON.parse(raw), ['name', 'replicas', 'actions']);
  // 新环境读取同一存储应得到相同结果
  const env2 = makeEnv({ 'gx.k8s.workload.cols': raw });
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext('loadWlCols()', env2))), ['name', 'replicas', 'actions']);
});

test('列选择弹窗列出所有列且必选列禁用', () => {
  const env = makeEnv();
  vm.runInContext('openColumnPicker()', env);
  const html = env.__modal.html;
  for (const title of ['名称', '就绪', '副本', '镜像', '策略 / 调度', '条件', '运行时长', '操作']) {
    assert.ok(html.includes(title), `弹窗应列出「${title}」`);
  }
  assert.ok(html.includes('disabled'), '必选列应禁用勾选框');
  assert.ok(html.includes('全选') && html.includes('精简'), '应提供快捷操作');
});

test('工作负载列表操作列已精简（不含暂停/镜像/事件/删除）', () => {
  const env = makeEnv();
  const html = vm.runInContext(`
    const meta = { resource: 'deployments', verbs: ['get', 'list', 'delete'] };
    const w = { name: 'web', namespace: 'prod', kind: 'Deployment', replicas: 3 };
    opButtons(meta, w, '', { compact: true });
  `, env);
  assert.ok(html.includes('k8s-describe'), '应保留详情');
  assert.ok(html.includes('k8s-yaml'), '应保留 YAML');
  assert.ok(!html.includes('k8s-events-of'), 'compact 模式不应有事件按钮');
  assert.ok(!html.includes('k8s-delete'), 'compact 模式不应有删除按钮');
});

test('非 compact 模式仍保留事件与删除（其它页面不受影响）', () => {
  const env = makeEnv();
  const html = vm.runInContext(`
    const meta = { resource: 'deployments', verbs: ['get', 'list', 'delete'] };
    opButtons(meta, { name: 'web', namespace: 'prod' });
  `, env);
  assert.ok(html.includes('k8s-events-of'), '普通模式应保留事件');
  assert.ok(html.includes('k8s-delete'), '普通模式应保留删除');
});
