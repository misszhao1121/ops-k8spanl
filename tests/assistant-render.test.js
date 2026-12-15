'use strict';
/**
 * assistant-render.test.js — 实际渲染 assistantPage，捕获 HTML 生成阶段的运行时错误
 * 冒烟脚本只验证模块加载，不执行页面函数；这里用桩数据跑真实渲染路径。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const noop = () => {};
const makeEl = () => ({
  innerHTML: '', textContent: '', value: '', style: {}, dataset: {}, children: [], firstElementChild: null,
  addEventListener: noop, removeEventListener: noop, appendChild: noop, replaceChildren: noop, remove: noop,
  querySelector: () => null, querySelectorAll: () => [], closest: () => null, focus: noop, click: noop,
  getBoundingClientRect: () => ({ width: 0, height: 0 }), setAttribute: noop, classList: { toggle: noop, add: noop, remove: noop },
  selectionStart: 0, setSelectionRange: noop, scrollTop: 0, scrollHeight: 0, disabled: false,
  requestSubmit: noop
});
const elements = {};
const document = {
  getElementById: (id) => (elements[id] = elements[id] || makeEl()),
  createElement: () => makeEl(),
  querySelector: () => null, querySelectorAll: () => [],
  addEventListener: noop, body: makeEl()
};
const sandbox = {
  document,
  window: { K8S: null, scrollTo: noop, devicePixelRatio: 1, addEventListener: noop },
  addEventListener: noop,
  navigator: { clipboard: { writeText: () => Promise.resolve() } },
  localStorage: { store: {}, getItem(k) { return this.store[k] ?? null; }, setItem(k, v) { this.store[k] = String(v); } },
  location: { reload: noop },
  fetch: () => Promise.reject(new Error('no network in render test')),
  setTimeout, clearTimeout, setInterval: () => 1, clearInterval: noop, requestAnimationFrame: noop,
  console, URL, URLSearchParams, Blob: function () {}, TextDecoder, Uint8Array, atob: (s) => Buffer.from(s, 'base64').toString('binary'), encodeURIComponent, decodeURIComponent, JSON, Math, Date, Number, String, Object, Array, Promise, Error, RegExp, Buffer, Intl,
  FormData: function () {}, AbortSignal: { timeout: () => new Promise(() => {}) }
};
sandbox.globalThis = sandbox;
sandbox.window.document = document;
vm.createContext(sandbox);

const files = ['public/app.js', 'public/term.js', 'public/k8s.js', 'public/assistant-ui.js'];
for (const f of files) {
  try { vm.runInContext(fs.readFileSync(f, 'utf8'), sandbox, { filename: f }); }
  catch (e) { console.error('LOAD FAIL', f, '->', e.message); process.exit(1); }
}

// 数据桩通过赋值语句注入：app.js 里 store/dashboard 是 let，赋值可生效
//（顶层 const/let 是词法绑定，直接挂 sandbox 属性不生效）
const storeStub = {
  servers: [
    { id: 's1', name: 'web-01', ip: '10.0.0.1', group: 'g1', os: 'Ubuntu 22.04', status: 'online', cpu: 20, memory: 30, disk: 40, lastSeen: new Date().toISOString() },
    { id: 's2', name: 'db-01', ip: '10.0.0.2', group: 'g1', os: 'CentOS 7', status: 'offline', cpu: 95, memory: 90, disk: 96, lastSeen: '2020-01-01T00:00:00.000Z' }
  ],
  alerts: [{ id: 'a1', title: '磁盘空间不足', message: 'db-01 96%', level: 'critical', status: 'open', source: '自动告警' }],
  monitors: [{ id: 'm1', name: '门户', url: 'http://example.com', status: 'up', enabled: true, latency: 50, lastChecked: '' }],
  templates: [{ id: 't1', name: '默认', description: '', cpu: 80, memory: 80, disk: 90 }],
  rules: [{ id: 'r1', name: '磁盘', metric: 'disk', threshold: 90, level: 'critical', enabled: true }],
  inspections: [{ id: 'i1', serverId: 's2', title: '磁盘风险', severity: 'critical', description: '96%', suggestion: '清理' }],
  backups: [], logs: [], metrics: [],
  settings: { appName: '观星', company: 'OPS', autoRefresh: 30, autoRefreshEnabled: true, globalThresholds: { cpu: 80, memory: 80, disk: 90 } },
  meta: { demo: false, serverTime: new Date().toISOString() }
};
const dashStub = { fleetMetrics: [], alertDistribution: { critical: 1, warning: 0, resolved: 0, acknowledged: 0 } };
const inject = 'store = ' + JSON.stringify(storeStub) + '; dashboard = ' + JSON.stringify(dashStub) + ';';
try { vm.runInContext(inject, sandbox); } catch (e) { console.error('STUB INJECT FAIL', e.message); process.exit(1); }

test('assistantPage 渲染无异常，输出完整结构', async () => {
  const html = await vm.runInContext('assistantPage()', sandbox);
  assert.ok(html && html.length > 100, '渲染输出非空');
  assert.match(html, /class="ai-page"/, '主容器');
  assert.match(html, /chat-panel/, '聊天面板');
  assert.match(html, /id="chat-messages"/, '消息区');
  assert.match(html, /id="chat-input"/, '输入框');
  assert.match(html, /id="agent-mode"/, 'Agent 开关');
  assert.match(html, /class="ai-layout"/, '双栏布局');
  assert.match(html, /ai-side/, '侧栏');
  assert.match(html, /智能建议/, '侧栏建议区');
});

test('Markdown 渲染：表格、代码块、标题、列表', () => {
  const src = '## 概览\n\n**要点**如下：\n\n- 第一条\n- 第二条\n\n`code here`\n\n```bash\ndf -h\n```\n\n| 名称 | IP |\n|---|---|\n| web | 10.0.0.1 |\n';
  const html = vm.runInContext('mdToHtml(' + JSON.stringify(src) + ')', sandbox);
  assert.match(html, /<h4 class="md-h"/, '标题');
  assert.match(html, /<strong>要点<\/strong>/, '粗体');
  assert.match(html, /<ul class="md-list">/, '无序列表');
  assert.match(html, /<pre class="md-pre">/, '代码块');
  assert.match(html, /<table class="md-table">/, '表格');
  assert.match(html, /10\.0\.0\.1/, '表格内容');
});

test('Markdown XSS 安全：脚本与标签被转义', () => {
  const src = '<script>alert(1)</script> & <b>bold</b>';
  const html = vm.runInContext('mdToHtml(' + JSON.stringify(src) + ')', sandbox);
  assert.ok(!html.includes('<script>'), 'script 标签被转义');
  assert.match(html, /&lt;script&gt;/, 'script 以转义形式出现');
  assert.ok(!html.includes('<b>bold</b>'), '注入的 b 标签未被当标签渲染');
});

test('Agent 步骤卡片渲染在消息里', async () => {
  // ui 是 const 但对象可变：向 chat 注入一条带 steps 的 Agent 回答
  vm.runInContext('ui.chat.push({ role:"bot", text:"完成", steps:[{ tool:"call_api", args:{method:"POST"}, result:"ok", ms:50 }] });', sandbox);
  const html = await vm.runInContext('assistantPage()', sandbox);
  assert.match(html, /class="agent-steps"/, '步骤容器');
  assert.match(html, /call_api/, '工具名');
  assert.match(html, /已执行 1 个操作/, '步骤标题');
  assert.match(html, /class="agent-step-ms"/, '耗时');
});

test('技能库页面渲染：关键词为脏数据时不崩溃', async () => {
  // 在同一 context 里追加加载 skill-ui.js（复用已 contextify 的 sandbox）
  for (const f of ['public/llm-ui.js', 'public/skill-ui.js']) {
    try { vm.runInContext(fs.readFileSync(f, 'utf8'), sandbox, { filename: f }); }
    catch (e) { console.error('LOAD FAIL', f, '->', e.message); process.exit(1); }
  }
  // 注入三类脏数据：JSON 字符串 / 逗号串 / 正常数组
  vm.runInContext(`
    SKILL.state.skills = [
      { id:'s1', name:'脏数据A', description:'d', keywords:'["a","b"]', steps:[{tool:'x',args:{}}], use_count:1, success_count:1, enabled:true },
      { id:'s2', name:'脏数据B', description:'d', keywords:'a,b,c', steps:[], use_count:0, success_count:0, enabled:true },
      { id:'s3', name:'正常', description:'d', keywords:['x'], steps:[], use_count:2, success_count:1, enabled:false }
    ];
    api = async (path) => ({ skills: SKILL.state.skills });
  `, sandbox);
  const html = await vm.runInContext('llmSkillsPage()', sandbox);
  assert.ok(html.length > 200, '渲染出内容');
  assert.match(html, /脏数据A/);
  assert.match(html, /kw-tag/, '关键词标签');
  assert.match(html, /未使用/, '未使用状态');
  assert.match(html, /50%/, '成功率计算');
});
