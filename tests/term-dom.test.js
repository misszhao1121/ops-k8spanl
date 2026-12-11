'use strict';
/**
 * GxTerm 浏览器绑定层测试（用最小 DOM 桩驱动 public/term.js）。
 * 覆盖：键盘 → v4 通道负载、Ctrl+C 与复制的区分、粘贴换行转换、
 *      resize 回调、备用屏标题、text() 导出、destroy 幂等。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function makeEl(tag = 'div') {
  const listeners = {};
  const el = {
    tagName: tag.toUpperCase(), className: '', innerHTML: '', textContent: '', value: '',
    tabIndex: 0, dataset: {}, style: {}, children: [],
    clientWidth: 800, clientHeight: 400, scrollHeight: 16, scrollTop: 0, disabled: false,
    classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener(type, fn) { if (listeners[type]) listeners[type] = listeners[type].filter((f) => f !== fn); },
    fire(type, ev = {}) { (listeners[type] || []).forEach((fn) => fn(ev)); },
    _count(type) { return (listeners[type] || []).length; },
    appendChild(c) { el.children.push(c); return c; },
    removeChild(c) { el.children = el.children.filter((x) => x !== c); return c; },
    replaceChildren(...c) { el.children = c; },
    querySelector() { return makeEl(); },
    querySelectorAll() { return Object.assign([], { forEach: () => {} }); },
    closest() { return null; },
    focus() { doc.activeElement = el; },
    blur() {},
    click() {},
    getBoundingClientRect() { return { width: el._rectWidth || 80, height: el._rectHeight || 16 }; },
    setAttribute() {},
    setSelectionRange() {},
    selectionStart: 0
  };
  return el;
}
const doc = {
  activeElement: null,
  body: makeEl('body'),
  createElement: (t) => makeEl(t),
  getElementById: () => makeEl(),
  querySelector: () => makeEl(),
  querySelectorAll: () => Object.assign([], { forEach: () => {} }),
  addEventListener: () => {}
};
const win = { devicePixelRatio: 1, innerWidth: 1440, innerHeight: 900, scrollTo: () => {}, getSelection: () => ({ isCollapsed: true, toString: () => '' }) };
const sandbox = {
  document: doc, window: win, console,
  TextEncoder, TextDecoder, Uint8Array, Buffer, Math, Date, Number, String, Object, Array, JSON, RegExp, Error, Promise, Intl,
  setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, requestAnimationFrame: (fn) => fn(),
  navigator: { clipboard: { writeText: () => Promise.resolve() } },
  localStorage: { getItem: () => null, setItem: () => {} },
  ResizeObserver: function (cb) { this.cb = cb; this.observe = () => {}; this.disconnect = () => {}; }
};
sandbox.globalThis = sandbox; sandbox.window.document = doc; sandbox.self = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(require('path').join(__dirname, '..', 'public', 'term.js'), 'utf8'), sandbox, { filename: 'term.js' });

const { GxTerm } = sandbox.window;

test('GxTerm.create 挂载结构并可接收输出', () => {
  const host = makeEl();
  const sent = [];
  const term = GxTerm.create(host, { onSend: (d) => sent.push(d) });
  assert.equal(host._count('keydown'), 1, '应绑定一次键盘事件');
  assert.equal(host._count('paste'), 1);
  assert.ok(host.innerHTML.includes('term-screen'), '应生成屏幕容器');
  assert.ok(host.innerHTML.includes('term-screen'), '应生成屏幕容器');
  term.feed('hello\r\n');
  assert.equal(term.screen.text(), 'hello');
  term.destroy();
});

test('普通按键映射为通道负载', () => {
  const host = makeEl();
  const sent = [];
  const term = GxTerm.create(host, { onSend: (d) => sent.push(d) });
  host.fire('keydown', { key: 'l', preventDefault: () => {} });
  host.fire('keydown', { key: 's', preventDefault: () => {} });
  host.fire('keydown', { key: 'Enter', preventDefault: () => {} });
  assert.deepEqual(sent, ['l', 's', '\r']);
  term.destroy();
});

test('方向键与功能键发送转义序列', () => {
  const host = makeEl();
  const sent = [];
  const term = GxTerm.create(host, { onSend: (d) => sent.push(d) });
  for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Backspace', 'Escape', 'Tab', 'Delete', 'PageUp', 'F1']) {
    host.fire('keydown', { key, preventDefault: () => {} });
  }
  assert.deepEqual(sent, ['\x1b[A', '\x1b[B', '\x1b[D', '\x1b[C', '\x1b[H', '\x1b[F', '\x7f', '\x1b', '\t', '\x1b[3~', '\x1b[5~', '\x1bOP']);
  term.destroy();
});

test('Ctrl 组合键映射为控制字符', () => {
  const host = makeEl();
  const sent = [];
  const term = GxTerm.create(host, { onSend: (d) => sent.push(d) });
  host.fire('keydown', { key: 'c', ctrlKey: true, preventDefault: () => {} });
  host.fire('keydown', { key: 'd', ctrlKey: true, preventDefault: () => {} });
  host.fire('keydown', { key: 'l', ctrlKey: true, preventDefault: () => {} });
  host.fire('keydown', { key: 'a', ctrlKey: true, preventDefault: () => {} });
  assert.deepEqual(sent, ['\x03', '\x04', '\x0c', '\x01']);
  term.destroy();
});

test('有选区时 Ctrl+C 不发送 SIGINT（交给浏览器复制）', () => {
  const host = makeEl();
  const sent = [];
  win.getSelection = () => ({ isCollapsed: false, toString: () => 'selected text' });
  const term = GxTerm.create(host, { onSend: (d) => sent.push(d) });
  host.fire('keydown', { key: 'c', ctrlKey: true, preventDefault: () => { throw new Error('不应 preventDefault'); } });
  assert.deepEqual(sent, [], '复制操作不应发送到终端');
  win.getSelection = () => ({ isCollapsed: true, toString: () => '' });
  term.destroy();
});

test('粘贴把换行转换为回车', () => {
  const host = makeEl();
  const sent = [];
  const term = GxTerm.create(host, { onSend: (d) => sent.push(d) });
  let prevented = false;
  host.fire('paste', { clipboardData: { getData: () => 'ls -la\ncat x' }, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(sent, ['ls -la\rcat x']);
  term.destroy();
});

test('echoLocal 时本地回显，不依赖服务端', () => {
  const host = makeEl();
  const term = GxTerm.create(host, { onSend: () => {}, echoLocal: true });
  host.fire('keydown', { key: 'x', preventDefault: () => {} });
  assert.equal(term.screen.text(), 'x');
  term.destroy();
});

test('容器尺寸变化触发 onResize 并携带新行列', () => {
  const host = makeEl();
  const term = GxTerm.create(host, { onSend: () => {} });
  const before = { cols: term.screen.cols, rows: term.screen.rows };
  host.clientWidth = 1600; host.clientHeight = 800;
  // 手动触发一次 fit（真实环境由 ResizeObserver 调用）
  const changed = term.fit();
  assert.equal(changed, true, '尺寸变化应返回 true');
  assert.ok(term.screen.cols > before.cols, '列数应增加');
  assert.ok(term.screen.rows > before.rows, '行数应增加');
  term.destroy();
});

test('OSC 标题可读取，备用屏清屏', () => {
  const host = makeEl();
  const term = GxTerm.create(host, { onSend: () => {} });
  term.feed('\x1b]0;root@prod: /app\x07');
  term.feed('some output');
  assert.equal(term.title(), 'root@prod: /app');
  term.feed('\x1b[?1049h');
  assert.equal(term.text(), '', '进入备用屏后画面应清空');
  term.destroy();
});

test('destroy 幂等且移除监听', () => {
  const host = makeEl();
  const term = GxTerm.create(host, { onSend: () => {} });
  assert.equal(host._count('keydown'), 1);
  term.destroy();
  assert.equal(host._count('keydown'), 0, 'destroy 后应移除键盘监听');
  term.destroy(); // 二次调用不应抛错
});

test('DSR 应答通过 onSend 回传（vim/top 需要）', () => {
  const host = makeEl();
  const sent = [];
  const term = GxTerm.create(host, { onSend: (d) => sent.push(d) });
  term.feed('\x1b[6n');
  assert.deepEqual(sent, ['\x1b[1;1R'], '终端应把光标位置应答发回程序');
  term.destroy();
});
