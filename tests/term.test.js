'use strict';
/**
 * 终端仿真器（public/term.js 的 TermScreen）单元测试。
 * 覆盖：基本打印、延迟换行、CR/LF/BS/TAB、SGR 颜色、光标移动、
 *       ED/EL、插入删除行列、备用屏、OSC 标题、DSR 应答、resize 保留内容。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { TermScreen } = require('../public/term.js');

const line = (t, r = 0) => t.grid[r].map((c) => (c ? c.ch : ' ')).join('').replace(/\s+$/, '');

test('基本打印与行列', () => {
  const t = new TermScreen(20, 5);
  t.write('hello');
  assert.equal(line(t), 'hello');
  assert.equal(t.cx, 5);
  assert.equal(t.cy, 0);
});

test('延迟换行：正好写满一行不滚动，再写一个字符才滚动', () => {
  const t = new TermScreen(10, 4);
  t.write('0123456789');
  assert.equal(t.cy, 0, '写满一行不应立即换行');
  assert.equal(t.cx, 9);
  assert.equal(t.wrapNext, true);
  t.write('A');
  assert.equal(t.cy, 1, '下一个字符才触发滚动');
  assert.equal(line(t, 0), '0123456789');
  assert.equal(line(t, 1), 'A');
});

test('CR 回到行首并覆盖写', () => {
  const t = new TermScreen(10, 4);
  t.write('abc\rXYZ');
  assert.equal(t.cy, 0);
  assert.equal(line(t), 'XYZ');
});

test('CR 取消待换行标记（满行后回写不新增行）', () => {
  const t = new TermScreen(10, 4);
  t.write('0123456789');           // 满一行，wrapNext=true
  t.write('\rZZ');                 // CR 取消延迟换行，留在本行覆盖
  assert.equal(t.cy, 0, 'CR 后不应换行');
  assert.equal(line(t, 0), 'ZZ23456789');
});

test('LF 连续滚动与网格上限（最小 4 行）', () => {
  const t = new TermScreen(10, 4);
  t.write('a\r\nb\r\nc\r\nd\r\ne');
  assert.equal(t.rows, 4);
  assert.deepEqual([line(t, 0), line(t, 1), line(t, 2), line(t, 3)], ['b', 'c', 'd', 'e'], '超出一屏应滚动丢弃最旧行');
});

test('末列的 SGR 不会取消延迟换行', () => {
  const t = new TermScreen(10, 4);
  t.write('0123456789');           // 填满，wrapNext=true
  t.write('\x1b[31m');             // 仅改颜色，不应取消延迟换行
  t.write('A');
  assert.equal(t.cy, 1, '末列后的 SGR 不应阻止滚动');
  assert.equal(line(t, 1), 'A');
});

test('末列后的光标移动会取消延迟换行', () => {
  const t = new TermScreen(10, 4);
  t.write('0123456789');
  t.write('\x1b[1;1H');            // CUP 回到 (0,0)
  assert.equal(t.wrapNext, false);
  t.write('Z');
  assert.equal(t.cy, 0);
  assert.equal(line(t), 'Z123456789');
});

test('BS 后退不删除字符', () => {
  const t = new TermScreen(10, 3);
  t.write('ab\x7f');
  assert.equal(line(t), 'ab');
  assert.equal(t.cx, 1);
});

test('TAB 对齐到 8 列', () => {
  const t = new TermScreen(20, 3);
  t.write('ab\tX');
  assert.equal(line(t), 'ab      X');
});

test('SGR：前景/背景/加粗/反显与重置', () => {
  const t = new TermScreen(20, 3);
  t.write('\x1b[31;1mRED\x1b[0m normal');
  assert.equal(t.grid[0][0].attr.fg, 1);
  assert.equal(t.grid[0][0].attr.bold, 1);
  assert.equal(t.grid[0][3].attr.fg, -1, 'reset 后应回到默认');
  assert.equal(line(t), 'RED normal');
  assert.match(t.lineHTML(0), /class="b f1"/);
});

test('SGR 256 色与真彩不破坏后续文本', () => {
  const t = new TermScreen(20, 3);
  t.write('\x1b[38;5;204mX\x1b[38;2;10;20;30mY\x1b[0mZ');
  assert.equal(line(t), 'XYZ');
  assert.ok(t.grid[0][0].attr.fg >= 0);
});

test('ED / EL 清屏与删行', () => {
  const t = new TermScreen(10, 3);
  t.write('aaa\r\nbbb\r\nccc');
  t.cy = 1; t.cx = 1;
  t.write('\x1b[J');
  assert.equal(line(t, 0), 'aaa');
  assert.equal(line(t, 1), 'b');
  assert.equal(line(t, 2), '');
  t.write('\x1b[2J');
  assert.equal(line(t, 0), '');
});

test('CUP / CUF / CUB / CNL / CPF 光标移动', () => {
  const t = new TermScreen(20, 5);
  t.write('\x1b[3;7H');
  assert.equal(t.cy, 2);
  assert.equal(t.cx, 6);
  t.write('\x1b[2C\x1b[D');
  assert.equal(t.cx, 7);
  t.write('\x1b[1E');
  assert.equal(t.cy, 3);
  assert.equal(t.cx, 0);
  t.write('\x1b[F');
  assert.equal(t.cy, 2);
});

test('IL / DL 插入删除行，ICH / DCH 插入删除字符', () => {
  const t = new TermScreen(10, 4);
  t.write('L0\r\nL1\r\nL2');
  t.cy = 1; t.cx = 0;
  t.write('\x1b[1L');
  assert.deepEqual([line(t, 0), line(t, 1), line(t, 2)], ['L0', '', 'L1']);
  t.write('\x1b[1M');
  assert.deepEqual([line(t, 0), line(t, 1), line(t, 2)], ['L0', 'L1', 'L2']);
  t.cy = 0; t.cx = 1;
  t.write('\x1b[1P');
  assert.equal(line(t, 0), 'L', 'DCH 删除第 1 列的 0');
  t.cx = 1;
  t.write('\x1b[2@');
  assert.equal(line(t, 0).trim(), 'L', 'ICH 在光标处插入空白');
});

test('ECH 擦除字符', () => {
  const t = new TermScreen(10, 2);
  t.write('abcdef');
  t.cx = 2;
  t.write('\x1b[2X');
  assert.equal(line(t), 'ab  ef');
});

test('DEC 私有模式：光标显隐与备用屏', () => {
  const t = new TermScreen(20, 4);
  t.write('visible');
  t.write('\x1b[?25l');
  assert.equal(t.cursorVisible, false);
  t.write('\x1b[?25h');
  assert.equal(t.cursorVisible, true);
  t.write('\x1b[?1049h');
  assert.equal(line(t), '', '进入备用屏应清屏');
});

test('回滚缓冲：滚出的行保留、上限裁剪、备用屏不进缓冲', () => {
  const t = new TermScreen(10, 4);   // 最小 4 行
  t.write('l1\r\nl2\r\nl3\r\nl4\r\nl5\r\nl6');
  // 屏幕 4 行：当前为 l3/l4/l5/l6，l1/l2 应进回滚
  assert.equal(t.scrollback.length, 2);
  assert.equal(t.scrollback[0][0].ch, 'l');
  // 视口渲染包含回滚 + 活动区
  const vp = t.viewportHTML(-1);
  assert.match(vp.html, /l6/);
  assert.equal(vp.backTotal, 2);
  // 上限 1000 行
  const t2 = new TermScreen(10, 4);
  for (let i = 0; i < 1200; i++) t2.write('x' + i + '\r\n');
  assert.ok(t2.scrollback.length <= 1000, `回滚上限应为 1000，实际 ${t2.scrollback.length}`);
  // 备用屏：滚动不进缓冲
  const t3 = new TermScreen(10, 4);
  t3.write('main\r\n');
  const before = t3.scrollback.length;
  t3.write('\x1b[?1049h');
  for (let i = 0; i < 10; i++) t3.write('alt' + i + '\r\n');
  assert.equal(t3.scrollback.length, before, '备用屏滚动不应写回滚');
  // 退出备用屏后恢复主屏，主屏内容仍在
  t3.write('\x1b[?1049l');
  assert.ok(t3.text().includes('main'));
});

test('光标行内渲染：lineHTML 含光标 span 且不破坏转义', () => {
  const t = new TermScreen(20, 3);
  t.write('ab');
  const html = t.lineHTML(0, 0, true);
  assert.match(html, /<span class="t-caret"><\/span>/, '光标应为行内 span');
  assert.match(html, /ab/);
  // 光标关闭时不渲染
  t.cursorVisible = false;
  assert.ok(!t.lineHTML(0, 0, false).includes('t-caret'));
});

test('OSC 设置标题，支持 BEL 与 ST 两种终止', () => {
  const t = new TermScreen(20, 3);
  t.write('\x1b]0;root@host: ~\x07prompt');
  assert.equal(t.title, 'root@host: ~');
  assert.equal(line(t), 'prompt');
  t.write('\x1b]0;second\x1b\\');
  assert.equal(t.title, 'second');
});

test('DSR 6n 上报光标位置', () => {
  const t = new TermScreen(20, 5);
  t.write('\x1b[3;7H\x1b[6n');
  const replies = t.write('\x1b[6n');
  assert.deepEqual(replies, ['\x1b[3;7R']);
});

test('ESC 7/8 保存恢复光标', () => {
  const t = new TermScreen(20, 5);
  t.write('ab');
  t.write('\x1b7\x1b[5;15H');
  assert.equal(t.cx, 14);
  t.write('\x1b8');
  assert.equal(t.cx, 2);
  assert.equal(t.cy, 0);
});

test('未识别的转义序列被安全丢弃', () => {
  const t = new TermScreen(20, 3);
  t.write('\x1b(B\x1b[?9001hok');
  assert.equal(line(t), 'ok');
});

test('resize 保留已有内容并裁剪越界光标', () => {
  const t = new TermScreen(20, 4);
  t.write('keep-me\r\nsecond line');
  t.resize(10, 6);
  assert.equal(line(t, 0), 'keep-me');
  assert.equal(line(t, 1), 'second lin', '变窄应裁剪到新的列宽');
  assert.equal(t.rows, 6);
  assert.equal(t.grid[5].every((c) => c === null), true, '新增行应为空');
});

test('中文与宽字符按单格处理，HTML 转义安全', () => {
  const t = new TermScreen(20, 3);
  t.write('<b>&警告</b>');
  assert.equal(line(t), '<b>&警告</b>');
  assert.match(t.lineHTML(0), /&lt;b&gt;/, '渲染应转义 HTML');
});

test('text() 导出与光标坐标', () => {
  const t = new TermScreen(10, 3);
  t.write('abc\r\ndef');
  assert.equal(t.text(), 'abc\ndef');
  t.write('\x1b[2;4H');
  assert.deepEqual(t.cursorPos(), { x: 3, y: 1 });
});

test('超长输入不卡死（压力）', () => {
  const t = new TermScreen(80, 24);
  const big = 'x'.repeat(200000);
  const start = Date.now();
  t.write(big);
  assert.ok(Date.now() - start < 3000, '200K 字符应在 3s 内处理完');
  assert.equal(t.cy, 23);
});
