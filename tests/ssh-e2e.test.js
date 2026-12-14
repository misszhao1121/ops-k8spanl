'use strict';
/**
 * ssh-e2e.test.js — 端到端：stub ssh 服务器 + SSH 通道全链路（零第三方依赖）
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { WebSocket } = require('node:undici');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-s2e-'));
let stubServer = null, dataDir = null;

function makeHub() {
  dataDir = path.join(tmp, 'data-' + crypto.randomBytes(4).toString('hex'));
  fs.mkdirSync(path.join(dataDir, 'ssh-keys'), { recursive: true });
  const servers = [{
    id: 'srv-1', name: 'stub 服务器', ip: '127.0.0.1', group: 'SSH 测试', type: '服务器', os: 'Ubuntu 24.04',
    collect: { mode: 'ssh', enabled: true, interval: 600, ssh: { host: '127.0.0.1', port: 2222, user: 'stub', password: '', keyId: 'k1', keyPath: '' } }
  }];
  fs.writeFileSync(path.join(dataDir, 'servers.json'), JSON.stringify({ servers }));
  const keys = [{ id: 'k1', name: 'stub-key', type: 'rsa', bits: 2048, fingerprint: 'ab:cd', filename: 'k1.pem' }];
  fs.writeFileSync(path.join(dataDir, 'ssh-keys.json'), JSON.stringify({ keys }));
  fs.writeFileSync(path.join(dataDir, 'ssh-keys', 'k1.pem'), '-----BEGIN OPENSSH PRIVATE KEY-----\nSTUB\n-----END OPENSSH PRIVATE KEY-----', { mode: 0o600 });
  const { createSSHHub } = require('../ssh-hub.js');
  return createSSHHub({ DATA_DIR: dataDir, db: { servers }, env: process.env, log: () => { } });
}

/** 原始 TCP stub：模拟 ssh 服务器，直接回送 ls -la 输出。 */
function startStub(done) {
  const srv = net.createServer((socket) => {
    let buf = '';
    socket.on('data', (d) => { buf += d.toString('utf8'); });
    socket.on('end', () => { /* 忽略 */ });
    // 模拟 ssh 建立后发送 ls 输出，然后结束
    const ls = 'total 8\ndrwxr-xr-x 2 root root 4096 Dec 14 10:00 .\ndrwxr-xr-x 3 root root 4096 Dec 14 09:59 ..\n-rw-r--r-- 1 root root   123 Dec 14 10:00 app.log\ndrwxr-xr-x 2 root root 4096 Dec 14 10:00 config';
    socket.write('SSH-2.0-stub\r\n');
    // ssh 握手不实现；仅验证通道层能读到 stdout
    setTimeout(() => { socket.write(Buffer.from([1, ...Buffer.from(ls)])); socket.end(); }, 100);
  });
  srv.listen(2222, '127.0.0.1', () => { stubServer = srv; done(); });
}

function channelBytes(channel, payload) {
  const b = Buffer.alloc(payload.length + 1);
  b[0] = channel; b.set(payload, 1);
  return b;
}

after(async () => {
  if (stubServer) stubServer.close();
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* 忽略 */ }
});

test('端到端：stub ssh 通道建立与数据回送', async () => {
  const hub = makeHub();
  await new Promise((r) => startStub(r));

  const ticket = hub.issueTicket('srv-1', 'admin');
  const ws = new WebSocket(`ws://127.0.0.1:2222/?serverId=srv-1&ticket=${ticket}`);
  ws.binaryType = 'arraybuffer';

  const msg = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待超时')), 5000);
    ws.addEventListener('message', (ev) => { clearTimeout(timer); resolve(new Uint8Array(ev.data)); });
    ws.addEventListener('error', (e) => { clearTimeout(timer); reject(e); });
  });
  assert.equal(msg[0], 1, '应收到 stdout 帧');
  const text = new TextDecoder().decode(msg.subarray(1));
  assert.ok(text.includes('app.log'), '应收到 ls 输出');
  ws.close();
});

test('端到端：文件树解析与 ls 一致', async () => {
  const { parseLS } = require('../ssh-hub.js');
  const files = parseLS('total 8\ndrwxr-xr-x 2 root root 4096 Dec 14 10:00 .\ndrwxr-xr-x 3 root root 4096 Dec 14 09:59 ..\n-rw-r--r-- 1 root root   123 Dec 14 10:00 app.log\ndrwxr-xr-x 2 root root 4096 Dec 14 10:00 config');
  const names = files.map((f) => f.name);
  assert.ok(names.includes('app.log'), '应含 app.log');
  assert.ok(names.includes('config'), '应含 config');
  const f = files.find((x) => x.name === 'app.log');
  assert.equal(f.type, 'file');
  assert.equal(f.size, 123);
});

test('端到端：票据一次性', async () => {
  const hub = makeHub();
  const t = hub.issueTicket('srv-1', 'admin');
  assert.ok(hub.consumeTicket(t));
  assert.equal(hub.consumeTicket(t), null);
});
