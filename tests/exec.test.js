'use strict';
/**
 * 进入容器终端（exec）端到端测试：
 *   假 kube-apiserver（含 /bin/sh 探测与回显 shell） → 观星后端 → 浏览器侧 WebSocket。
 *   全程只在 127.0.0.1 上，不接触任何真实集群。
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { wsAccept, channelFrame, channelParse, CHANNEL } = require('../k8s-client');
const { freePort } = require('./free-port');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-exec-test-'));
let opsPort = 0;
let apiPort = 0;
let base = '';
const KUBECONFIG_FOR = (port) => `apiVersion: v1
kind: Config
current-context: fake
clusters:
- name: fake
  cluster:
    server: http://127.0.0.1:${port}
contexts:
- name: fake
  context: { cluster: fake, user: fake-user, namespace: prod }
users:
- name: fake-user
  user: { token: fake-token-123 }
`;
let KUBECONFIG = '';
// 端到端用例用 Node 内置 WebSocket 模拟浏览器，需要 Node 22+；被测后端代码不依赖它。
const HAS_WS = typeof WebSocket === 'function';

/* ------------------------- 假 apiserver（支持 exec） ------------------------- */
const execCalls = [];
const fakeApi = http.createServer((req, res) => { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ kind: 'Status', message: 'not found', code: 404 })); });
fakeApi.on('upgrade', (req, socket) => {
  const url = new URL(req.url, `http://127.0.0.1:${apiPort}`);
  if (req.headers.authorization !== 'Bearer fake-token-123') { socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n'); socket.destroy(); return; }
  const commands = url.searchParams.getAll('command');
  const tty = url.searchParams.get('tty') === 'true';
  const container = url.searchParams.get('container');
  execCalls.push({ path: url.pathname, commands, tty, container });
  const conn = wsAccept(req, socket, ['v4.channel.k8s.io']);
  if (!conn) return;

  // 场景一：shell 探测脚本
  if (commands.length === 3 && commands[1] === '-c') {
    const lines = [];
    if (container !== 'no-shell') for (const bin of ['/bin/sh', '/bin/bash', '/bin/zsh']) if (new RegExp(`-x ${bin}\\b`).test(commands[2])) lines.push(bin);
    setTimeout(() => {
      for (const l of lines) conn.send(channelFrame(CHANNEL.STDOUT, l + '\n'));
      conn.close();
    }, 20);
    return;
  }
  // 场景二：交互 shell，回显输入并模拟提示符
  const shell = commands[0] || '/bin/sh';
  conn.send(channelFrame(CHANNEL.STDOUT, `\x1b[32mroot@fake\x1b[0m:${tty ? '~' : '#'} # `));
  let line = '';
  conn.on('data', (payload) => {
    const { channel, payload: body } = channelParse(payload, false);
    if (channel === CHANNEL.RESIZE) { const s = JSON.parse(body.toString()); conn.send(channelFrame(CHANNEL.STDOUT, `[size ${s.Cols || s.cols}x${s.Rows || s.rows}]`)); return; }
    if (channel !== CHANNEL.STDIN) return;
    for (const ch of body.toString()) {
      if (ch === '\r') {
        conn.send(channelFrame(CHANNEL.STDOUT, `\nyou typed: ${line}\n`));
        if (line === 'exit') { conn.send(channelFrame(CHANNEL.ERROR, JSON.stringify({ kind: 'Status', status: 'Success', reason: 'Completed', message: 'container exited' }))); conn.close(); return; }
        line = '';
        conn.send(channelFrame(CHANNEL.STDOUT, '# '));
        continue;
      }
      if (ch === '\x03') { conn.send(channelFrame(CHANNEL.STDOUT, '\n^C\n# ')); line = ''; continue; }
      if (ch === '\x7f') { line = line.slice(0, -1); continue; }
      line += ch;
    }
  });
});
let child = null;
let started = null;
let closing = false;
const extraServers = [];
function track(server) { extraServers.push(server); return server; }

/** 分配经过 bind 校验的端口并拉起后端与假 apiserver（避开 Windows 动态端口区间）。 */
async function boot() {
  if (started) return started;
  started = (async () => {
    apiPort = await freePort();
    opsPort = await freePort();
    base = `http://127.0.0.1:${opsPort}`;
    KUBECONFIG = KUBECONFIG_FOR(apiPort);
    await new Promise((r) => fakeApi.listen(apiPort, '127.0.0.1', r));
    child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, HOST: '127.0.0.1', PORT: String(opsPort), DEMO_MODE: '1', DATA_DIR: tmp, K8S_ALLOW_HTTP_CLUSTERS: '1', MONITOR_ENABLED: '0' },
      stdio: 'ignore'
    });
    await ready();
  })();
  return started;
}
after(() => {
  closing = true;
  if (child) child.kill();
  for (const s of extraServers) { try { s.close(); } catch { /* 忽略 */ } }
  extraServers.length = 0;
  if (fakeApi.listening) fakeApi.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function ready() { for (let i = 0; i < 120; i++) { try { const r = await fetch(base + '/api/health'); if (r.ok) return; } catch { } await new Promise((r) => setTimeout(r, 100)); } throw new Error('backend did not become ready'); }
async function req(p, method = 'GET', data) {
  const opts = { method, headers: {} };
  if (data !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(data); }
  const r = await fetch(base + p, opts);
  return { status: r.status, payload: await r.json().catch(() => ({})) };
}
let clusterId = '';
async function ensureCluster() {
  if (clusterId) return clusterId;
  await boot();
  const added = await req('/api/k8s/clusters', 'POST', { name: 'exec-fake', kubeconfig: KUBECONFIG });
  assert.equal(added.status, 200, JSON.stringify(added.payload));
  clusterId = added.payload.cluster.id;
  return clusterId;
}

/** 打开一条到观星后端的终端 WebSocket，返回可交互的句柄。 */
function openTerminal(ticket) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/api/k8s/exec?t=${encodeURIComponent(ticket)}`, ['v4.channel.k8s.io']);
  ws.binaryType = 'arraybuffer';
  const chunks = [];
  const waiters = [];
  ws.addEventListener('message', (ev) => {
    const text = Buffer.from(ev.data).toString('utf8');
    chunks.push(text);
    for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i].test(chunks.join(''))) { const w = waiters[i]; waiters.splice(i, 1); w.resolve(chunks.join('')); }
  });
  const wait = (matcher, ms = 6000) => new Promise((resolve, reject) => {
    const test = typeof matcher === 'function' ? matcher : (all) => all.includes(matcher);
    if (test(chunks.join(''))) return resolve(chunks.join(''));
    const w = { test, resolve };
    waiters.push(w);
    setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) { waiters.splice(i, 1); reject(new Error(`等待超时，已收到：${JSON.stringify(chunks.join('').slice(0, 300))}`)); } }, ms);
  });
  return {
    ws, chunks, wait,
    // 浏览器侧同样使用 v4 通道分帧：0=stdin，4=resize(JSON)
    send(data) { ws.send(Buffer.concat([Buffer.from([0]), Buffer.from(String(data), 'utf8')])); },
    resize(width, height) { ws.send(Buffer.concat([Buffer.from([4]), Buffer.from(JSON.stringify({ width, height }), 'utf8')])); },
    close: () => ws.close(),
    opened: new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', () => reject(new Error('WS 连接失败'))); })
  };
}

test('探测容器内可用 shell（按优先级排序）', async () => {
  await ensureCluster();
  const r = await req(`/api/k8s/clusters/${clusterId}/shells?namespace=prod&pod=web-1&container=app`);
  assert.equal(r.status, 200, JSON.stringify(r.payload));
  assert.equal(r.payload.probed, true);
  assert.deepEqual(r.payload.shells, ['/bin/bash', '/bin/sh', '/bin/zsh'], '应按候选优先级排序');
});

test('容器无 shell 时回退到默认候选', async () => {
  await ensureCluster();
  const r = await req(`/api/k8s/clusters/${clusterId}/shells?namespace=prod&pod=web-1&container=no-shell`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.payload.shells, ['/bin/sh', '/bin/bash']);
});

test('票据：非法 shell 被拒绝', async () => {
  await ensureCluster();
  const bad = await req(`/api/k8s/clusters/${clusterId}/exec-ticket`, 'POST', { namespace: 'prod', pod: 'web-1', container: 'app', shell: '/bin/bash; rm -rf /' });
  assert.equal(bad.status, 400);
  assert.match(bad.payload.error, /不允许的 shell/);
  const injection = await req(`/api/k8s/clusters/${clusterId}/exec-ticket`, 'POST', { namespace: 'prod', pod: '../../etc', container: 'app', shell: '/bin/sh' });
  assert.equal(injection.status, 400, 'Pod 名称路径穿越应被拒绝');
});

test('端到端：浏览器 WS ↔ 后端 ↔ 集群，输入输出与 resize', { skip: HAS_WS ? false : '需要 Node 22+ 的全局 WebSocket' }, async () => {
  await ensureCluster();
  const t = await req(`/api/k8s/clusters/${clusterId}/exec-ticket`, 'POST', { namespace: 'prod', pod: 'web-1', container: 'app', shell: '/bin/bash' });
  assert.equal(t.status, 200, JSON.stringify(t.payload));
  assert.equal(t.payload.command, '/bin/bash');
  const term = openTerminal(t.payload.token);
  await term.opened;
  await term.wait('# ');
  // 连接后应立即下发窗口尺寸（等待回显，避免断言抢跑）
  const sized = await term.wait('[size 100x28]');
  assert.match(sized, /\[size 100x28\]/, '连接后应立即下发窗口尺寸');
  term.send('hello world\r');
  const echoed = await term.wait('you typed: hello world');
  assert.match(echoed, /root@fake/);
  term.send('\x03');
  await term.wait('^C');
  term.send('exit\r');
  await term.wait('集群结束会话');
  term.close();
  const call = execCalls.find((c) => c.commands[0] === '/bin/bash');
  assert.ok(call, '应已向集群发起 /bin/bash exec');
  assert.equal(call.tty, true);
  assert.match(call.path, /\/api\/v1\/namespaces\/prod\/pods\/web-1\/exec$/);
});

test('票据一次性：重放被拒绝', { skip: HAS_WS ? false : '需要 Node 22+ 的全局 WebSocket' }, async () => {
  await ensureCluster();
  const t = await req(`/api/k8s/clusters/${clusterId}/exec-ticket`, 'POST', { namespace: 'prod', pod: 'web-1', container: 'app', shell: '/bin/sh' });
  const first = openTerminal(t.payload.token);
  await first.opened;
  await first.wait('# ');
  first.close();
  await new Promise((r) => setTimeout(r, 200));
  const second = openTerminal(t.payload.token);
  await assert.rejects(second.opened, /WS 连接失败/, '同一票据不能二次使用');
});

test('无票据 / 错误票据直接拒绝握手', { skip: HAS_WS ? false : '需要 Node 22+ 的全局 WebSocket' }, async () => {
  await ensureCluster();
  for (const url of [`${base.replace('http', 'ws')}/api/k8s/exec`, `${base.replace('http', 'ws')}/api/k8s/exec?t=deadbeef`]) {
    const outcome = await new Promise((resolve) => {
      const ws = new WebSocket(url, ['v4.channel.k8s.io']);
      ws.addEventListener('open', () => resolve('opened'));
      ws.addEventListener('error', () => resolve('rejected'));
      setTimeout(() => resolve('timeout'), 4000);
    });
    assert.equal(outcome, 'rejected', `${url} 应当被拒绝握手`);
  }
});

test('exec 会话写入审计日志', async () => {
  await ensureCluster();
  const state = await req('/api/state');
  const entry = state.payload.logs.find((l) => l.type === 'k8s' && /进入容器终端/.test(l.message));
  assert.ok(entry, `日志中心应记录进入终端：${state.payload.logs.slice(0, 6).map((l) => l.message).join(' | ')}`);
  assert.match(entry.message, /prod\/web-1\/app/);
});
