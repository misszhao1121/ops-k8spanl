/**
 * 无浏览器冒烟测试：把 app.js 与 k8s.js 当作经典脚本放进同一个 vm context，
 * 验证两者共存时不会因重复声明/缺失全局而报错，并检查页面注册表完整性。
 */
const fs = require('node:fs');
const vm = require('node:vm');

const noop = () => {};
const makeEl = () => {
  const el = {
    innerHTML: '', textContent: '', value: '', style: {}, dataset: {}, children: [], firstElementChild: null,
    addEventListener: noop, removeEventListener: noop, appendChild: noop, replaceChildren: noop, remove: noop,
    querySelector: () => null, querySelectorAll: () => [], closest: () => null, focus: noop, click: noop,
    getBoundingClientRect: () => ({ width: 0, height: 0 }), setAttribute: noop, classList: { toggle: noop, add: noop, remove: noop },
    selectionStart: 0, setSelectionRange: noop, scrollTop: 0, scrollHeight: 0, disabled: false
  };
  return el;
};
const elements = {};
const document = {
  getElementById: (id) => (elements[id] = elements[id] || makeEl()),
  createElement: () => makeEl(),
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: noop,
  body: makeEl()
};
const sandbox = {
  document,
  window: { K8S: null, scrollTo: noop, devicePixelRatio: 1, addEventListener: noop },
  addEventListener: noop,
  navigator: { clipboard: { writeText: () => Promise.resolve() } },
  localStorage: { store: {}, getItem(k) { return this.store[k] ?? null; }, setItem(k, v) { this.store[k] = String(v); } },
  location: { reload: noop },
  fetch: () => Promise.reject(new Error('no network in smoke test')),
  setTimeout, clearTimeout, setInterval: () => 1, clearInterval: noop, requestAnimationFrame: noop,
  console, URL, URLSearchParams, Blob: function () {}, TextDecoder, Uint8Array, atob: (s) => Buffer.from(s, 'base64').toString('binary'), encodeURIComponent, decodeURIComponent, JSON, Math, Date, Number, String, Object, Array, Promise, Error, RegExp, Buffer, Intl,
  FormData: function () {}, AbortSignal: { timeout: () => new Promise(() => {}) }
};
sandbox.globalThis = sandbox;
sandbox.window.document = document;
vm.createContext(sandbox);

const files = ['public/app.js', 'public/term.js', 'public/k8s.js', 'public/registry.js', 'public/collector-ui.js', 'public/pod-detail.js', 'public/rbac-ui.js', 'public/multicluster-ui.js', 'public/audit-ui.js', 'public/batch-ui.js', 'public/diagnostics-ui.js', 'public/helm-ui.js', 'public/related-ui.js', 'public/agent-ui.js', 'public/ssh-ui.js', 'public/assistant-ui.js', 'public/llm-ui.js', 'public/skill-ui.js'];
for (const f of files) {
  try { vm.runInContext(fs.readFileSync(f, 'utf8'), sandbox, { filename: f }); console.log('LOADED', f); }
  catch (e) { console.error('LOAD FAIL', f, '->', e.message); process.exit(1); }
}

const result = vm.runInContext(`({
  pages: Object.keys(pages),
  navPages: NAV.flatMap(g=>g.items.map(i=>i[0])),
  subtitles: Object.keys(SUBTITLES),
  actions: Object.keys(window.K8S.clicks).length,
  k8sPages: Object.keys(pages).filter(p=>p.startsWith('k8s-')).length
})`, sandbox);
console.log('NAV 页面数:', result.navPages.length, '| pages 注册数:', result.pages.length, '| K8S 页面:', result.k8sPages, '| K8S 动作:', result.actions);
const missingPage = result.navPages.filter((p) => !result.pages.includes(p));
const missingSub = result.navPages.filter((p) => !result.subtitles.includes(p));
console.log('NAV 中缺少渲染函数:', missingPage.length ? missingPage.join(', ') : '无');
console.log('NAV 中缺少副标题:', missingSub.length ? missingSub.join(', ') : '无');
process.exit(missingPage.length || missingSub.length ? 1 : 0);
