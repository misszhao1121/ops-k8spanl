'use strict';
/**
 * 终端回归测试：滚动方向与全文导出（曾存在两个 bug：
 *   - 滚动方向反了：scrollTop=0 时显示 0 行回滚，越往上滚越看不到内容
 *   - text() 只导出主屏，1000 行回滚历史全丢
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const TERM = fs.readFileSync(path.join(__dirname, '..', 'public', 'term.js'), 'utf8');

function loadTerm() {
  const sandbox = { console, JSON, Object, Array, String, Number, Math, Date, Promise, RegExp, Error, Intl, Uint8Array, Buffer, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {}, document: {} };
  sandbox.globalThis = sandbox; sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(TERM, sandbox, { filename: 'term.js' });
  return sandbox.window.GxTerm;
}

test('终端文本导出应包含回滚缓冲（从打开到当前）', () => {
  const GxTerm = loadTerm();
  const screen = new GxTerm.TermScreen(80, 30);
  for (let i = 0; i < 500; i++) screen.write(`line ${i}\n`);
  const text = screen.text();
  const lines = text.split('\n').filter((l) => l.trim());
  assert.ok(lines.length > 30, `应导出超过一屏的行数，实际 ${lines.length}`);
  assert.match(lines[0], /^line \d+$/, `首行应为最旧的内容，实际 ${JSON.stringify(lines[0])}`);
  assert.match(lines[lines.length - 1], /line 499$/, `末行应为最新内容，实际 ${JSON.stringify(lines[lines.length - 1])}`);
  assert.ok(lines.some((l) => l.trim().startsWith('line 100')), '应包含中间行 line 100');
  assert.ok(lines.some((l) => l.trim().startsWith('line 300')), '应包含中间行 line 300');
});

test('终端文本导出无回滚时只输出主屏', () => {
  const GxTerm = loadTerm();
  const screen = new GxTerm.TermScreen(50, 10);
  screen.write('hello\n');
  const lines = screen.text().split('\n').filter(Boolean);
  assert.deepEqual(lines, ['hello']);
});

test('终端滚动方向正：scrollTop=0 显示最旧回滚', () => {
  const GxTerm = loadTerm();
  const screen = new GxTerm.TermScreen(80, 30);
  for (let i = 0; i < 500; i++) screen.write(`line ${i}\n`);
  const vpTop = screen.viewportHTML(0);
  assert.ok(vpTop.backShown > 0, `顶部视图应显示回滚行，实际 ${vpTop.backShown}`);
  const firstLine = vpTop.html.split('<div class="t-row">')[1];
  assert.match(firstLine, /line \d+/, `顶部第一行应为最旧内容，实际 ${firstLine.slice(0, 60)}`);
});

test('终端滚动方向正：scrollTop 最大时贴底', () => {
  const GxTerm = loadTerm();
  const screen = new GxTerm.TermScreen(80, 30);
  for (let i = 0; i < 500; i++) screen.write(`line ${i}\n`);
  const vpBottom = screen.viewportHTML(-1);
  assert.equal(vpBottom.backShown, 0, '贴底视图不应显示回滚行');
});

test('终端滚动方向正：向上翻阅增加回滚显示', () => {
  const GxTerm = loadTerm();
  const screen = new GxTerm.TermScreen(80, 30);
  for (let i = 0; i < 500; i++) screen.write(`line ${i}\n`);
  const a = screen.viewportHTML(-1).backShown;
  const b = screen.viewportHTML(100).backShown;
  assert.ok(b > a, `向上翻阅应显示更多回滚行（贴底 ${a} -> 偏移 100 处 ${b}）`);
});

test('终端滚动方向正：向下翻阅减少回滚显示', () => {
  const GxTerm = loadTerm();
  const screen = new GxTerm.TermScreen(80, 30);
  for (let i = 0; i < 500; i++) screen.write(`line ${i}\n`);
  const a = screen.viewportHTML(0).backShown;
  const b = screen.viewportHTML(400).backShown;
  assert.ok(b < a, `向下翻阅应显示更少回滚行（偏移 0 处 ${a} -> 偏移 400 处 ${b}）`);
});
