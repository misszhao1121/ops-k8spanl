'use strict';
/**
 * 侧边栏二级菜单默认收缩 / 可展开 测试。
 * 覆盖：默认收缩、点击分组展开/收起、当前页所在分组自动展开。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function makeEnv(currentPage = 'overview') {
  const listeners = new Map();
  const makeEl = (key, extra = {}) => ({
    __key: key, innerHTML: '', textContent: '', value: '', style: {}, dataset: {}, children: [],
    addEventListener(event, fn) { if (!listeners.has(key)) listeners.set(key, {}); const b = listeners.get(key); (b[event] = b[event] || []).push(fn); },
    removeEventListener() {}, appendChild(c) { this.children.push(c); }, remove() {},
    querySelector: () => null, querySelectorAll: () => [], closest: () => null, focus() {}, setAttribute() {},
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    selectionStart: 0, setSelectionRange() {}, scrollTop: 0, scrollHeight: 0, disabled: false,
    ...extra
  });
  const root = makeEl('root');
  root.closest = (sel) => {
    // 模拟点击「菜单分组」按钮
    if (sel === '[data-action]') {
      const el = makeEl('menu-btn');
      el.dataset.action = 'menu-toggle';
      el.dataset.group = globalThis.__clickGroup || '';
      return el;
    }
    return null;
  };
  const elements = {};
  const document = {
    getElementById: (id) => (elements[id] = elements[id] || makeEl('#' + id)),
    createElement: () => makeEl('el'), querySelector: () => null, querySelectorAll: () => [],
    addEventListener() {}, body: makeEl('body')
  };
  const sandbox = {
    document, console, JSON, Object, Array, String, Number, Math, Date, Promise, RegExp, Error, Intl,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { clipboard: { writeText: () => Promise.resolve() } },
    location: { href: '', protocol: 'http:', host: '127.0.0.1:3000', reload() {} },
    URL, URLSearchParams, Uint8Array, Buffer, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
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
    const root = document.getElementById('root');
    const modalRoot = document.getElementById('modal-root');
    let currentPage = globalThis.__page;
    let store = { settings: { appName: '观星', company: 'INTELLIGENT OPS' }, servers: [], alerts: [], rules: [], logs: [], backups: [], monitors: [], templates: [], inspections: [], metrics: { fleet: [] } };
    let dashboard = { fleetMetrics: [], alertDistribution: {} };
    const ui = { menuOpen: [] };
    const h = (s) => String(s === undefined || s === null ? '' : s).replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
    const I = (n) => '<svg data-icon="' + n + '"></svg>';
    const toast = () => {};
    const api = () => Promise.resolve({});
    const fmt = (x) => String(x); const fmtFull = (x) => String(x); const ago = (x) => String(x);
    const onlineServers = () => [];
    const chips = () => '';
    const chip = (t) => t;
    const levelBadge = () => ''; const statusTag = () => ''; const phaseTag = () => '';
    const cpuText = () => ''; const memText = () => ''; const drawLine = () => {}; const drawBars = () => {};
    const scrollChat = () => {}; const go = () => {}; const refresh = async () => {}; const schedule = () => {};
    const render = () => { globalThis.__rendered = true; };
    const openModal = () => {};
  `, sandbox);
  sandbox.__page = currentPage;
  // 注入 app.js 的 NAV 与 shell 相关片段（只取 NAV 与分组渲染逻辑，避免整文件依赖）
  const appSrc = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const navMatch = /const NAV=\[[\s\S]*?\];/.exec(appSrc);
  vm.runInContext(navMatch[0] + '\nglobalThis.__NAV = NAV;', sandbox);
  // 复制 shell() 中侧边栏分组渲染部分（用固定边界截取，避免模板字符串里的 ${} 干扰括号配平）
  const startIdx = appSrc.indexOf('NAV.map(group=>{');
  assert.ok(startIdx > 0, '未能定位侧边栏分组渲染代码');
  const endMarker = "</div></div>`}).join('')";
  const endIdx = appSrc.indexOf(endMarker, startIdx);
  assert.ok(endIdx > 0, '未能定位侧边栏分组渲染结束位置');
  const groupRender = appSrc.slice(startIdx, endIdx + endMarker.length);
  vm.runInContext(`
    globalThis.__renderGroups = (currentPage) => ${groupRender};
    globalThis.__ui = ui;
  `, sandbox);  return sandbox;
}

test('二级菜单默认收缩（分组默认不展开）', () => {
  const env = makeEnv('overview');
  const html = vm.runInContext("__renderGroups('servers')", env);
  // servers 属于「态势监控」，该分组因含当前页而展开
  assert.ok(html.includes('data-menu-items="态势监控"'), '当前页所在分组应存在');
  assert.ok(!html.includes('data-menu-items="态势监控" hidden'), '当前页所在分组应自动展开');
  // 其它分组一律收缩
  for (const g of ['容器平台', '镜像管理', '智能运维', '告警分析', '系统管理']) {
    assert.ok(html.includes(`data-menu-items="${g}" hidden`), `${g} 应默认收缩`);
  }
  assert.ok(html.includes('aria-expanded="true"'), '当前页分组 aria-expanded 应为 true');
  assert.ok(html.includes('aria-expanded="false"'), '其它分组 aria-expanded 应为 false');
});

test('当前页在其它分组时，该分组自动展开', () => {
  const env = makeEnv('settings');
  const html = vm.runInContext("__renderGroups('settings')", env);
  assert.ok(html.includes('data-menu-items="系统管理"'), '系统管理分组应存在');
  assert.ok(!html.includes('data-menu-items="系统管理" hidden'), '当前页分组应自动展开');
  assert.ok(html.includes('data-menu-items="态势监控" hidden'), '其它分组应收缩');
});

test('点击分组可展开/收起（状态记录在 ui.menuOpen）', () => {
  const env = makeEnv('overview');
  vm.runInContext("__ui.menuOpen = ['容器平台']", env);
  const html = vm.runInContext("__renderGroups('overview')", env);
  assert.ok(!html.includes('data-menu-items="容器平台" hidden'), '手动展开的分组应展开');
  assert.ok(html.includes('data-menu-items="镜像管理" hidden'), '未展开的分组应收缩');
});

test('每个分组都有折叠按钮与箭头', () => {
  const env = makeEnv('overview');
  const html = vm.runInContext("__renderGroups('overview')", env);
  const groups = (html.match(/data-action="menu-toggle"/g) || []).length;
  assert.ok(groups >= 6, `应有 6 个分组折叠按钮，实际 ${groups}`);
  assert.ok(html.includes('menu-caret'), '应包含展开箭头');
});
