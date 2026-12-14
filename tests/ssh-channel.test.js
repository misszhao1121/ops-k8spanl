'use strict';
/**
 * ssh-channel.test.js — SSH 通道映射（零第三方依赖，用 stub 进程代替真实 ssh）
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { openSSHChannel } = require('../ssh-channel.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-sc-'));
const stub = path.join(tmp, 'stub-ssh.js');
fs.writeFileSync(stub, `'use strict';
// stub ssh：先输出握手行，然后逐行回送 stdin（最多 5 行），最后退出
process.stdout.write('SSH-2.0-stub\\r\\n');
process.stdin.setEncoding('utf8');
let n = 0;
process.stdin.on('data', (d) => {
  if (n++ >= 5) { process.exit(0); return; }
  process.stdout.write('echo:' + d.replace(/\\r\\n$/, '') + '\\r\\n');
});
process.stdin.on('end', () => { process.exit(0); });
process.stdin.resume();
`);

function waitForReady(ch) {
  return new Promise((resolve) => { ch.ee.once('ready', resolve); });
}

after(async () => {
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* 忽略 */ }
});

test('SSH 通道：启动 stub 进程并回送 stdout', async () => {
  const ch = openSSHChannel({ executable: 'node', args: [stub], user: 'root', host: 'localhost', log: () => { /* 忽略 */ } });
  await waitForReady(ch);
  const received = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待超时')), 6000);
    ch.ee.on('data', (d) => { clearTimeout(timer); resolve(d); });
    ch.ee.on('close', () => { clearTimeout(timer); resolve(null); });
    ch.ee.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
  assert.ok(received, '应收到数据');
  assert.equal(received.channel, 1, 'stdout 通道号应为 1');
  assert.match(String(received.payload), /^echo:/, '应收到 stub 回送');
  ch.close();
});

test('SSH 通道：stdin 写入能到达 stub 进程', async () => {
  const ch = openSSHChannel({ executable: 'node', args: [stub], user: 'root', host: 'localhost', log: () => { /* 忽略 */ } });
  await waitForReady(ch);
  ch.send(0, 'hello\n');
  const received = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待超时')), 6000);
    ch.ee.on('data', (d) => { clearTimeout(timer); resolve(d); });
    ch.ee.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
  assert.equal(received.channel, 1);
  assert.ok(String(received.payload).includes('echo:hello'), '应收到 stdin 回送');
  ch.close();
});

test('SSH 通道：close 结束进程', async () => {
  const ch = openSSHChannel({ executable: 'node', args: [stub], user: 'root', host: 'localhost', log: () => { /* 忽略 */ } });
  await waitForReady(ch);
  ch.close();
  const closed = await new Promise((resolve) => {
    ch.ee.on('close', () => resolve(true));
    setTimeout(() => resolve(false), 3000);
  });
  assert.ok(closed, '应触发 close 事件');
});
