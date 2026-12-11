'use strict';
/**
 * WebSocket / exec 通道层的交叉验证：
 *   1. 帧编解码自洽（含 7/16/64 位长度、掩码、分片、控制帧）。
 *   2. 用 Node 内置 WebSocket（独立实现）连到 wsAccept() 起的服务端，验证握手与数据互通。
 *   3. 用 K8sClient.upgrade() 连到模拟的 kube-apiserver exec 端点，验证 v4 通道分帧、
 *      stdin/stdout/stderr/error/resize 与 base64 子协议回退。
 */
const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const net = require('node:net');
const { WsConn, wsAccept, wsFrame, WsParser, K8sClient, channelFrame, channelParse, resizeFrame, CHANNEL, BASE64_PROTOCOL, maskPayload } = require('../k8s-client');

/** 所有测试内启动的服务器，结束后统一关闭，避免事件循环残留。 */
const servers = [];
after(() => { for (const s of servers) closeServer(s); });
function track(server) { servers.push(server); return server; }

// 这几个用例用 Node 内置 WebSocket 作为“独立实现”做交叉验证，需要 Node 22+。
// 被测代码本身不依赖它（客户端为手写 RFC 6455 实现），因此低版本跳过而非失败。
const HAS_GLOBAL_WS = typeof WebSocket === 'function';

/* --------------------------- 1. 帧编解码自洽 --------------------------- */
test('wsFrame/WsParser 覆盖 7/16/64 位长度与掩码', () => {
  const sizes = [0, 1, 125, 126, 65535, 65536, 200000];
  for (const size of sizes) {
    for (const masked of [false, true]) {
      const payload = Buffer.alloc(size, size % 251);
      const raw = wsFrame(payload, 2, masked);
      const frames = [];
      const parser = new WsParser((op, data) => frames.push({ op, data }));
      parser.push(raw);
      assert.equal(frames.length, 1, `size=${size} masked=${masked} 应解析出 1 帧`);
      assert.equal(frames[0].op, 2);
      assert.deepEqual(frames[0].data, payload, `size=${size} masked=${masked} 负载不一致`);
    }
  }
});

test('WsParser 处理半包、粘包与分片', () => {
  const a = wsFrame('hello', 1, true);
  const b = wsFrame('世界', 1, false);
  const frames = [];
  const parser = new WsParser((op, data) => frames.push(data.toString('utf8')));
  // 逐字节喂入模拟半包
  const all = Buffer.concat([a, b]);
  for (let i = 0; i < all.length; i++) parser.push(all.subarray(i, i + 1));
  assert.deepEqual(frames, ['hello', '世界']);

  // 分片：两个延续帧组成一条消息
  const contFrames = [];
  const p2 = new WsParser((op, data) => contFrames.push(data.toString()));
  p2.push(wsFrame('part1', 0x1, false)); // FIN=0
  // 手工构造非 FIN 帧
  const frag1 = Buffer.concat([Buffer.from([0x01, 5]), Buffer.from('part1')]);
  const frag2 = Buffer.concat([Buffer.from([0x80, 5]), Buffer.from('part2')]); // FIN continuation
  const p3 = new WsParser((op, data) => contFrames.push(data.toString()));
  p3.push(frag1); p3.push(frag2);
  assert.equal(contFrames[contFrames.length - 1], 'part1part2');
});

test('掩码异或可逆且不修改原缓冲区', () => {
  const src = Buffer.from('sensitive-payload');
  const copy = Buffer.from(src);
  const key = Buffer.from([1, 2, 3, 4]);
  const masked = maskPayload(src, key);
  assert.deepEqual(src, copy, 'maskPayload 不应修改入参');
  assert.notDeepEqual(masked, src);
  assert.deepEqual(maskPayload(masked, key), src, '两次掩码应还原');
});

/* ---------------- 2. wsAccept 服务端 ↔ Node 内置 WebSocket 客户端 ---------------- */
test('wsAccept 与 Node 内置 WebSocket 客户端互通', { skip: HAS_GLOBAL_WS ? false : '需要 Node 22+ 的全局 WebSocket' }, async () => {
  assert.equal(typeof WebSocket, 'function', '当前 Node 应内置 WebSocket');
  const server = track(http.createServer((req, res) => { res.writeHead(426); res.end(); }));
  server._conns = []; server._timers = [];
  server.on('upgrade', (req, socket) => {
    const conn = wsAccept(req, socket, ['v4.channel.k8s.io']);
    assert.ok(conn, '握手应成功');
    server._conns.push(conn);
    conn.on('data', (payload) => {
      // 回显并加通道前缀
      conn.send(channelFrame(CHANNEL.STDOUT, 'echo:' + payload.subarray(1).toString()));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const ws = new WebSocket(`ws://127.0.0.1:${port}/exec`, ['v4.channel.k8s.io']);
  ws.binaryType = 'arraybuffer'; // 否则 ev.data 是 Blob，无法直接 Buffer.from
  const got = await new Promise((resolve, reject) => {
    ws.onopen = () => ws.send(channelFrame(CHANNEL.STDIN, 'ping', false));
    ws.onmessage = (ev) => {
      const buf = Buffer.from(ev.data);
      resolve({ channel: buf[0], text: buf.subarray(1).toString() });
    };
    ws.onerror = () => reject(new Error('ws error'));
    setTimeout(() => reject(new Error('内置 WebSocket 未收到回显')), 5000);
  });
  assert.equal(got.channel, CHANNEL.STDOUT);
  assert.equal(got.text, 'echo:ping');
  ws.close();
  await new Promise((r) => setTimeout(r, 50));
  closeServer(server);
});

/* ---------------- 3. K8sClient.upgrade ↔ 模拟 apiserver exec ---------------- */
function makeExecServer({ protocol = 'v4.channel.k8s.io', failStatus = null, requireAuth = 'Bearer t123' } = {}) {
  const log = [];
  const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  server._conns = []; server._timers = [];
  server.on('upgrade', (req, socket, head) => {
    log.push({ url: req.url, auth: req.headers.authorization, proto: req.headers['sec-websocket-protocol'] });
    if (requireAuth && req.headers.authorization !== requireAuth) { socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    if (failStatus) { socket.write(`HTTP/1.1 ${failStatus} Failure\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n`); socket.end(JSON.stringify({ kind: 'Status', message: '集群拒绝了 exec', code: failStatus })); return; }
    const wanted = String(req.headers['sec-websocket-protocol'] || '').split(/\s*,\s*/);
    const chosen = wanted.includes(protocol) ? protocol : wanted[0];
    const isB64 = chosen === BASE64_PROTOCOL;
    const conn = wsAccept(req, socket, [chosen]);
    server._conns.push(conn);
    let stdinData = '';
    conn.on('data', (payload) => {
      const { channel, payload: body } = channelParse(payload, isB64);
      if (channel === CHANNEL.STDIN) stdinData += body.toString();
      if (channel === CHANNEL.RESIZE) {
        const s = JSON.parse(body.toString());
        conn.send(channelFrame(CHANNEL.STDOUT, `resized:${s.Cols || s.cols}x${s.Rows || s.rows}\n`, isB64));
      }
      if (stdinData.includes('@err')) {
        conn.send(channelFrame(CHANNEL.ERROR, JSON.stringify({ kind: 'Status', status: 'Failure', reason: 'NonZeroExitCode', message: 'command terminated with exit code 7', code: 7 }), isB64));
        conn.close();
      }
    });
    conn.send(channelFrame(CHANNEL.STDOUT, 'welcome-to-bash\n', isB64));
    conn.send(channelFrame(CHANNEL.STDERR, 'a-warning\n', isB64));
    const iv = setInterval(() => {
      if (stdinData.includes('\n') && !stdinData.includes('@err')) { conn.send(channelFrame(CHANNEL.STDOUT, `ran: ${stdinData}`, isB64)); stdinData = ''; }
    }, 20);
    iv.unref();
    server._timers.push(iv);
  });
  server.log = log;
  return track(server);
}

/** 供 K8sClient 使用的最小连接描述（假服务器为 http，无需证书）。 */
const conn = { server: '', contextName: 'c', clusterName: 'c', userName: 'u', namespace: 'default', insecure: true, tlsServerName: '', proxy: '', caData: '', certData: '', keyData: '', token: 't123', tokenFile: '', username: '', password: '', exec: null };

/** 关闭监听、断开所有连接并清理定时器，避免测试进程因句柄未释放而挂起。 */
function closeServer(server) {
  for (const t of server._timers || []) clearInterval(t);
  for (const c of server._conns || []) { try { c.close(); } catch { /* 忽略 */ } }
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  server.close();
}

test('resize 帧使用 client-go 的大写字段（回归：小写 width/height 会让 pty 变成 0×0）', () => {
  const frame = resizeFrame(120, 40, false);
  assert.equal(frame[0], CHANNEL.RESIZE);
  const parsed = JSON.parse(frame.subarray(1).toString());
  assert.equal(parsed.Cols, 120);
  assert.equal(parsed.Rows, 40);
  assert.ok('Width' in parsed && 'Height' in parsed, 'client-go TermSizeMessage 含 Width/Height');
  assert.equal(parsed.width, undefined, '不应再出现小写 width');
  assert.equal(parsed.height, undefined, '不应再出现小写 height');
  // base64 子协议下负载是 base64 文本
  const b64 = channelParse(resizeFrame(80, 24, true), true);
  assert.deepEqual(JSON.parse(b64.payload.toString()), { Cols: 80, Rows: 24, Width: 0, Height: 0 });
  // 非法值回退到默认 80×24（绝不能把 0 列发给 pty）
  const tiny = JSON.parse(resizeFrame(0, 0).subarray(1).toString());
  assert.deepEqual([tiny.Cols, tiny.Rows], [80, 24]);
  const huge = JSON.parse(resizeFrame(99999, 99999).subarray(1).toString());
  assert.deepEqual([huge.Cols, huge.Rows], [1000, 500], '超大值应被夹到上限');
});

test('K8sClient.upgrade 走通 v4 通道：stdout/stderr/stdin/resize', async () => {
  const server = makeExecServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  conn.server = `http://127.0.0.1:${server.address().port}/k8s/clusters/c-x`;
  const client = new K8sClient(conn);
  const { conn: ws, protocol } = await client.upgrade('/api/v1/namespaces/prod/pods/web-1/exec?command=%2Fbin%2Fbash&stdin=true&tty=true', ['v4.channel.k8s.io', BASE64_PROTOCOL]);
  assert.equal(protocol, 'v4.channel.k8s.io');
  const out = { stdout: '', stderr: '', errors: [] };
  await new Promise((resolve) => {
    ws.on('data', (payload) => {
      const { channel, payload: body } = channelParse(payload, false);
      if (channel === CHANNEL.STDOUT) out.stdout += body.toString();
      else if (channel === CHANNEL.STDERR) out.stderr += body.toString();
      else if (channel === CHANNEL.ERROR) out.errors.push(body.toString());
      if (out.stdout.includes('welcome') && out.stderr.includes('warning')) {
        ws.send(resizeFrame(120, 40, false));
        ws.send(channelFrame(CHANNEL.STDIN, 'ls\n'));
      }
      if (out.stdout.includes('ran:')) resolve();
      if (out.stdout.includes('resized:')) { /* resize 已生效 */ }
    });
    setTimeout(resolve, 2500);
  });
  assert.match(out.stdout, /welcome-to-bash/);
  assert.match(out.stderr, /a-warning/);
  assert.match(out.stdout, /ran: ls/);
  assert.match(out.stdout, /resized:120x40/);
  assert.match(server.log[0].url, /\/k8s\/clusters\/c-x\/api\/v1.*exec.*command/);
  assert.equal(server.log[0].auth, 'Bearer t123');
  ws.close(); closeServer(server);
});

test('K8sClient.upgrade 支持 base64 子协议回退', async () => {
  const server = makeExecServer({ protocol: BASE64_PROTOCOL });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  conn.server = `http://127.0.0.1:${server.address().port}`;
  const client = new K8sClient(conn);
  const { conn: ws, protocol } = await client.upgrade('/api/v1/namespaces/default/pods/p/exec', [BASE64_PROTOCOL]);
  assert.equal(protocol, BASE64_PROTOCOL);
  // 服务端与客户端都按 base64 子协议编解码：负载必须是 base64 文本
  const got = await new Promise((resolve, reject) => {
    let acc = '';
    ws.on('data', (payload) => {
      const { channel, payload: body } = channelParse(payload, true);
      if (channel === CHANNEL.STDOUT) acc += body.toString();
      if (acc.includes('ran:')) resolve(acc);
    });
    ws.send(channelFrame(CHANNEL.STDIN, 'echo hi\n', true));
    setTimeout(() => reject(new Error(`base64 通道未解码出内容，实际收到：${JSON.stringify(acc)}`)), 2000);
  });
  assert.match(got, /welcome-to-bash/);
  assert.match(got, /ran: echo hi/);
  ws.close(); closeServer(server);
});

test('K8sClient.upgrade 把 apiserver 的 HTTP 拒绝转成带 status 的错误', async () => {
  const server = makeExecServer({ failStatus: 400 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  conn.server = `http://127.0.0.1:${server.address().port}`;
  const client = new K8sClient(conn);
  await assert.rejects(client.upgrade('/api/v1/namespaces/default/pods/p/exec?container=nope'), (e) => {
    assert.equal(e.status, 400);
    assert.match(e.message, /拒绝了 exec/);
    return true;
  });
  closeServer(server);
});

test('K8sClient.upgrade 鉴权失败透传 401', async () => {
  const server = makeExecServer({ requireAuth: 'Bearer other' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  conn.server = `http://127.0.0.1:${server.address().port}`;
  const client = new K8sClient(conn);
  await assert.rejects(client.upgrade('/api/v1/namespaces/default/pods/p/exec'), (e) => { assert.equal(e.status, 401); return true; });
  closeServer(server);
});

test('ERROR 通道携带退出码', async () => {
  const server = makeExecServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  conn.server = `http://127.0.0.1:${server.address().port}`;
  const client = new K8sClient(conn);
  const { conn: ws } = await client.upgrade('/api/v1/namespaces/default/pods/p/exec');
  const err = await new Promise((resolve) => {
    ws.on('data', (payload) => {
      const { channel, payload: body } = channelParse(payload, false);
      if (channel === CHANNEL.STDOUT && body.toString() === '@err') return;
      if (channel === CHANNEL.STDOUT) ws.send(channelFrame(CHANNEL.STDIN, '@err\n'));
      if (channel === CHANNEL.ERROR) resolve(JSON.parse(body.toString()));
    });
    setTimeout(() => ws.send(channelFrame(CHANNEL.STDIN, '@err\n')), 300);
  });
  assert.equal(err.reason, 'NonZeroExitCode');
  assert.equal(err.code, 7);
  ws.close(); closeServer(server);
});
