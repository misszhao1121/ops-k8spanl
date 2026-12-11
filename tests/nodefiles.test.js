'use strict';
/**
 * 节点终端（kubectl debug node 等价）+ Pod 文件管理 测试。
 * 假 apiserver：支持 Pod 创建/读取/删除、exec 升级（chroot 校验）、
 * 文件列表/读取/写入/删除的容器内命令模拟。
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-nodefiles-'));
let opsPort = 0; let apiPort = 0; let base = ''; let KUBECONFIG = '';

/* ---------------------- 假 apiserver ---------------------- */
const createdPods = new Map();   // name -> manifest
const deletedPods = new Set();
const execCalls = [];
// 模拟容器内文件系统（内存）：/ 下的目录树
const fakeFs = new Map([
  ['/', ['etc', 'var', 'tmp', 'home', 'root', 'readme.txt']],
  ['/etc', ['hosts', 'hostname', 'passwd']],
  ['/tmp', ['a.log']],
  ['/home', []],
  ['/var', []],
  ['/root', ['.bashrc']]
]);
const fileData = new Map([
  ['readme.txt', 'hello from node\n'],
  ['/etc/hosts', '127.0.0.1 localhost\n'],
  ['/etc/hostname', 'fake-host\n'],
  ['/etc/passwd', 'root:x:0:0:root:/root:/bin/sh\n'],
  ['/tmp/a.log', 'line1\nline2\n']
]);
const dirOf = (p) => { const parts = p.split('/').filter(Boolean); return parts.length <= 1 ? '/' : '/' + parts.slice(0, -1).join('/'); };
const nameOf = (p) => p.split('/').filter(Boolean).pop() || '/';

const fakeApi = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  if (req.method === 'POST' && /^\/api\/v1\/namespaces\/[^/]+\/pods$/.test(p)) {
    let body = '';
    req.on('data', (c) => body += c);
    req.on('end', () => {
      const manifest = JSON.parse(body);
      if (manifest.spec?.nodeName === 'bad-node') { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ kind: 'Status', message: 'nodes "bad-node" not found', code: 404 })); }
      createdPods.set(manifest.metadata.name, manifest);
      // 立即 Running
      createdPods.get(manifest.metadata.name).__status = { phase: 'Running', containerStatuses: [{ name: 'debug', state: { running: { startedAt: new Date().toISOString() } }, ready: true }] };
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(manifest));
    });
    return;
  }
  const podGet = p.match(/^\/api\/v1\/namespaces\/([^/]+)\/pods\/([^/]+)$/);
  if (req.method === 'GET' && podGet) {
    const pod = createdPods.get(podGet[2]);
    if (!pod) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ kind: 'Status', message: 'pod not found', code: 404 })); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ...pod, status: pod.__status }));
  }
  if (req.method === 'DELETE' && podGet) { deletedPods.add(podGet[2]); createdPods.delete(podGet[2]); res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ kind: 'Status', status: 'Success' })); }
  if (req.method === 'GET' && p === '/api/v1/nodes') {
    return res.end(JSON.stringify({ kind: 'NodeList', items: [{ metadata: { name: 'good-node' } }, { metadata: { name: 'bad-node' } }] }));
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ kind: 'Status', message: 'not found: ' + p, code: 404 }));
});
fakeApi.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://x');
  if (req.headers.authorization !== 'Bearer fake-token-123') { socket.write('HTTP/1.1 401\r\nContent-Length: 0\r\n\r\n'); socket.destroy(); return; }
  const commands = url.searchParams.getAll('command');
  execCalls.push({ path: url.pathname, commands });
  const conn = wsAccept(req, socket, ['v4.channel.k8s.io']);
  if (!conn) return;

  const isShell = commands[0] && commands[0].endsWith('sh') && !commands.includes('-c');
  const script = commands.includes('-c') ? commands[commands.indexOf('-c') + 1] : '';
  const send = (ch, text) => conn.send(channelFrame(ch, text));
  const sendErr = (msg, code = 1) => { send(CHANNEL.ERROR, JSON.stringify({ kind: 'Status', status: 'Failure', reason: 'NonZeroExitCode', message: msg, code })); conn.close(); };

  // 场景 A：节点调试 shell（chroot /host ...）→ 模拟一个 root shell
  if (/^chroot \/host/.test(script || '')) {
    send(CHANNEL.STDOUT, 'node-root:/# ');
    let line = '';
    conn.on('data', (payload) => {
      const { channel, payload: body } = channelParse(payload, false);
      if (channel === CHANNEL.RESIZE) return;
      if (channel !== CHANNEL.STDIN) return;
      for (const ch of body.toString()) {
        if (ch === '\r') {
          if (line === 'cat /etc/hostname') send(CHANNEL.STDOUT, '\nfake-node-hostname\nnode-root:/# ');
          else if (line === 'uname -r') send(CHANNEL.STDOUT, '\n5.15.0-fake\nnode-root:/# ');
          else if (line === 'exit') { send(CHANNEL.STDOUT, '\nbye\n'); conn.close(); }
          else send(CHANNEL.STDOUT, `\nsh: ${line}: command not found or ran\nnode-root:/# `);
          line = '';
          continue;
        }
        line += ch;
      }
    });
    return;
  }
  // 场景 B：文件列表（ls -1ap）
  if (script.startsWith('ls -1ap')) {
    const m = /^ls -1ap '([^']*)'/.exec(script);
    const dir = m ? m[1] : '/';
    if (!fakeFs.has(dir.replace(/\/$/, '')) && dir !== '/') return sendErr(`ls: ${dir}: No such file or directory`);
    const entries = (fakeFs.get(dir === '/' ? '/' : dir.replace(/\/$/, '')) || []).map((n) => (fakeFs.has(n.startsWith('/') ? n : (dir === '/' ? '/' + n : dir + '/' + n)) ? n + '/' : n));
    for (const e of entries) send(CHANNEL.STDOUT, e + '\n');
    conn.close();
    return;
  }
  // 场景 C：stat 列表
  if (script.startsWith('for f in')) {
    const names = [...script.matchAll(/'([^']*)'/g)].map((mm) => mm[1]).filter((n) => n !== ' ');
    for (const n of names) {
      const real = n;
      if (fakeFs.has(real)) { send(CHANNEL.STDOUT, `directory|4096|1730000000|drwxr-xr-x|${n}\n`); continue; }
      if (fileData.has(real) || fileData.has(nameOf(real))) { send(CHANNEL.STDOUT, `regular file|${(fileData.get(real) || fileData.get(nameOf(real)) || '').length}|1730000001|-rw-r--r--|${n}\n`); continue; }
      send(CHANNEL.STDOUT, `unknown|0|0||${n}\n`);
    }
    conn.close();
    return;
  }
  // 场景 D：读文件（base64 优先）
  const catM = /^base64 '([^']*)'/.exec(script);
  if (catM) {
    const f = catM[1];
    const data = fileData.has(f) ? fileData.get(f) : fileData.get(nameOf(f));
    if (data === undefined) return sendErr(`base64: ${f}: No such file or directory`);
    send(CHANNEL.STDOUT, Buffer.from(data).toString('base64'));
    conn.close();
    return;
  }
  // 场景 E：写文件（base64 -d > file），收集 stdin 直到 EOF
  const writeM = /^base64 -d > '([^']*)'/.exec(script);
  console.log('[fake] writeM?', !!writeM, JSON.stringify(script.slice(0, 90)));
  if (writeM) {
    let b64 = '';
    let stderr = '';
    conn.on('data', (payload) => {
      const { channel, payload: body } = channelParse(payload, false);
      if (channel === CHANNEL.STDIN) {
        const t = body.toString();
        if (t.includes('\x04')) {
          const decoded = Buffer.from(b64.replace(/\s/g, ''), 'base64');
          fileData.set(writeM[1], decoded.toString('utf8'));
          // 若写入新路径，登记到父目录
          const parent = dirOf(writeM[1]);
          if (fakeFs.has(parent) && !fakeFs.get(parent).includes(nameOf(writeM[1]))) fakeFs.get(parent).push(nameOf(writeM[1]));
          setTimeout(() => conn.close(), 30);
        } else b64 += t;
      }
    });
    // 兜底：模拟真实 shell 收到 EOF 即退出，避免产品端等待
    setTimeout(() => { try { conn.close(); } catch { /* 忽略 */ } }, 400);
    return;
  }
  // 场景 F：删除 / mkdir / mv（脚本尾部带 ; echo "EXIT:$?"，因此不能用 $ 锚定路径）
  if (script.startsWith('rm -rf') || script.startsWith('rm -f')) {
    const m = /^rm -f? '([^']*)'/.exec(script);
    const target = m[1];
    const parent = dirOf(target);
    const arr = fakeFs.get(parent);
    if (arr) fakeFs.set(parent, arr.filter((x) => x !== nameOf(target)));
    fileData.delete(target);
    send(CHANNEL.STDOUT, 'EXIT:0');
    conn.close();
    return;
  }
  if (script.startsWith('mkdir -p')) {
    const m = /^mkdir -p '([^']*)'/.exec(script);
    const target = m[1].replace(/\/$/, '');
    fakeFs.set(target, []);
    const parent = dirOf(target);
    if (fakeFs.has(parent) && !fakeFs.get(parent).includes(nameOf(target))) fakeFs.get(parent).push(nameOf(target) + '/');
    send(CHANNEL.STDOUT, 'EXIT:0');
    conn.close();
    return;
  }
  if (script.startsWith('mv ')) {
    const parts = [...script.matchAll(/'([^']*)'/g)].map((mm) => mm[1]);
    const from = parts[0]; const to = parts[1];
    const fromParent = dirOf(from); const toParent = dirOf(to);
    const arr = fakeFs.get(fromParent) || [];
    fakeFs.set(fromParent, arr.filter((x) => x !== nameOf(from)));
    if (fakeFs.has(toParent)) fakeFs.get(toParent).push(nameOf(to));
    if (fileData.has(from)) { fileData.set(to, fileData.get(from)); fileData.delete(from); }
    send(CHANNEL.STDOUT, 'EXIT:0');
    conn.close();
    return;
  }
  if (script.includes('EXIT:$?')) {
    const rmM = /^([\w-]+) /.exec(script);
    send(CHANNEL.STDOUT, 'EXIT:0');
    conn.close();
    return;
  }
  sendErr(`fake apiserver: unhandled exec script: ${script || '(interactive ' + commands.join(' ') + ')'}`);
});

let child = null;
let started = null;
async function boot() {
  if (started) return started;
  started = (async () => {
    apiPort = await freePort();
    opsPort = await freePort();
    base = `http://127.0.0.1:${opsPort}`;
    KUBECONFIG = `apiVersion: v1
kind: Config
current-context: fake
clusters:
- name: fake
  cluster:
    server: http://127.0.0.1:${apiPort}
contexts:
- name: fake
  context: { cluster: fake, user: fake-user, namespace: prod }
users:
- name: fake-user
  user: { token: fake-token-123 }
`;
    await new Promise((r) => fakeApi.listen(apiPort, '127.0.0.1', r));
    child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, HOST: '127.0.0.1', PORT: String(opsPort), DEMO_MODE: '1', DATA_DIR: tmp, K8S_ALLOW_HTTP_CLUSTERS: '1', MONITOR_ENABLED: '0' },
      stdio: ['ignore', fs.openSync(path.join(tmp, 'o.log'), 'w'), fs.openSync(path.join(tmp, 'e.log'), 'w')]
    });
    child.on('exit', (code) => { if (code && code !== 1) process.stderr.write(`[test] ops server exited code=${code}\n${serverLog()}\n`); });
    await ready();
  })();
  return started;
}
function serverLog() { try { return fs.readFileSync(path.join(tmp, 'e.log'), 'utf8').slice(-2500); } catch { return ''; } }
after(() => { if (child) child.kill(); if (fakeApi.listening) fakeApi.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

async function ready() {
  for (let i = 0; i < 120; i++) { try { const r = await fetch(base + '/api/health'); if (r.ok) return; } catch { } await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('backend not ready');
}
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
  const added = await req('/api/k8s/clusters', 'POST', { name: 'nf', kubeconfig: KUBECONFIG, namespace: 'prod' });
  assert.equal(added.status, 200, JSON.stringify(added.payload));
  clusterId = added.payload.cluster.id;
  return clusterId;
}

function openTerminal(ticket) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/api/k8s/exec?t=${encodeURIComponent(ticket)}`, ['v4.channel.k8s.io']);
  ws.binaryType = 'arraybuffer';
  const chunks = [];
  const waiters = [];
  ws.addEventListener('message', (ev) => {
    chunks.push(Buffer.from(ev.data).toString('utf8'));
    const all = chunks.join('');
    for (let i = waiters.length - 1; i >= 0; i--) if (all.includes(waiters[i].text)) { const w = waiters[i]; waiters.splice(i, 1); w.resolve(all); }
  });
  const opened = new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', () => reject(new Error('WS 失败'))); });
  return {
    ws, chunks, opened,
    wait(text, ms = 6000) { const all = chunks.join(''); if (all.includes(text)) return Promise.resolve(all); return new Promise((resolve, reject) => { const w = { text, resolve }; waiters.push(w); setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) { waiters.splice(i, 1); reject(new Error(`等待「${text}」超时，已有：${JSON.stringify(all.slice(-200))}`)); } }, ms); }); },
    send(t) { ws.send(Buffer.concat([Buffer.from([0]), Buffer.from(t, 'utf8')])); },
    close: () => ws.close()
  };
}

test('节点终端：创建调试 Pod → chroot 宿主机 → 退出即删除', async () => {
  await ensureCluster();
  const t = await req(`/api/k8s/clusters/${clusterId}/exec-ticket`, 'POST', { node: 'good-node', shell: '/bin/sh', cols: 120, rows: 36 });
  assert.equal(t.status, 200, JSON.stringify(t.payload));
  assert.equal(t.payload.token.length, 48);
  // 票据返回时调试 Pod 可能仍在启动（ready promise），等 WS 建立后端才会等待它
  const term = openTerminal(t.payload.token);
  await term.opened;
  const all = await term.wait('node-root:/# ');
  assert.match(all, /node-root:/);
  term.send('cat /etc/hostname\r');
  await term.wait('fake-node-hostname');
  // 校验调试 Pod 的规格：特权 + hostPID + hostPath + 落在 good-node
  const podName = [...createdPods.keys()][0];
  assert.ok(podName, '应已创建调试 Pod');
  const manifest = createdPods.get(podName);
  assert.equal(manifest.spec.nodeName, 'good-node');
  assert.equal(manifest.spec.hostPID, true);
  assert.equal(manifest.spec.containers[0].securityContext.privileged, true);
  assert.equal(manifest.spec.volumes[0].hostPath.path, '/');
  const exec = execCalls.find((c) => c.commands.includes('-c') && String(c.commands[c.commands.indexOf('-c') + 1] || '').startsWith('chroot /host'));
  assert.ok(exec, 'exec 应执行 chroot /host');
  term.send('exit\r');
  await new Promise((r) => setTimeout(r, 400));
  term.close();
  // 会话结束后调试 Pod 应被删除
  for (let i = 0; i < 20; i++) { if (deletedPods.size > 0) break; await new Promise((r) => setTimeout(r, 150)); }
  assert.ok(deletedPods.has(podName), '会话结束后应删除调试 Pod');
});

test('节点不存在时给出明确错误', async () => {
  await ensureCluster();
  const t = await req(`/api/k8s/clusters/${clusterId}/exec-ticket`, 'POST', { node: 'bad-node', shell: '/bin/sh' });
  assert.equal(t.status, 200, '票据可以先签发，错误在建立 WS 时呈现');
  // WS 打开后，调试 Pod 创建失败的信息会以错误文本推送并关闭（也可直接拒绝握手）
  const term = openTerminal(t.payload.token);
  const outcome = await Promise.race([
    term.opened.then(() => 'opened'),
    new Promise((resolve) => { ws_safe(term, 'error', () => resolve('rejected')); }),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 5000))
  ]);
  assert.ok(['opened', 'rejected'].includes(outcome), `意外结果：${outcome}`);
  if (outcome === 'opened') {
    // 打开后应收到失败说明并关闭（错误文本来自 apiserver 的原始消息）
    const all = await term.wait('无法进入容器', 6000).catch(() => '');
    assert.match(all || '', /not found|调试 Pod|失败/);
    term.close();
  }
});
function ws_safe(term, ev, fn) { try { term.ws.addEventListener(ev, fn); } catch { /* 忽略 */ } }

test('文件管理：列出 / 目录（目录在前）', async () => {
  await ensureCluster();
  const r = await req(`/api/k8s/clusters/${clusterId}/files?namespace=prod&pod=web&container=app&path=/`);
  assert.equal(r.status, 200, JSON.stringify(r.payload));
  assert.equal(r.payload.total >= 6, true, JSON.stringify(r.payload));
  const kinds = new Set(r.payload.entries.map((e) => e.kind));
  assert.ok(kinds.has('dir') && kinds.has('file'), '应有目录与文件');
  const first = r.payload.entries[0];
  assert.equal(first.kind, 'dir', '排序应目录在前');
});

test('文件管理：读取文件内容（base64 返回）', async () => {
  await ensureCluster();
  const r = await req(`/api/k8s/clusters/${clusterId}/files/content?namespace=prod&pod=web&container=app&path=${encodeURIComponent('/etc/hosts')}`);
  assert.equal(r.status, 200, JSON.stringify(r.payload));
  const content = Buffer.from(r.payload.content, 'base64').toString();
  assert.match(content, /127\.0\.0\.1 localhost/);
});

test('文件管理：读取不存在文件返回 404', async () => {
  await ensureCluster();
  const r = await req(`/api/k8s/clusters/${clusterId}/files/content?namespace=prod&pod=web&container=app&path=${encodeURIComponent('/nope.txt')}`);
  assert.equal(r.status, 404);
});

test('文件管理：写入 → 读回一致 → 删除', async () => {
  await ensureCluster();
  const content = Buffer.from('写入的中文内容 file-content-42\nbinary\x00\x01\x02 ok').toString('base64');
  const w = await req(`/api/k8s/clusters/${clusterId}/files/content`, 'PUT', { namespace: 'prod', pod: 'web', container: 'app', path: '/tmp/上传.txt', content, confirm: true });
  assert.equal(w.status, 200, JSON.stringify(w.payload));
  assert.equal(w.payload.size, Buffer.from(content, 'base64').length);
  const back = await req(`/api/k8s/clusters/${clusterId}/files/content?namespace=prod&pod=web&container=app&path=${encodeURIComponent('/tmp/上传.txt')}`);
  assert.equal(back.status, 200);
  const roundtrip = Buffer.from(back.payload.content, 'base64').toString('utf8');
  assert.equal(roundtrip, Buffer.from(content, 'base64').toString('utf8'), '写入内容应原样读回');
  const del = await req(`/api/k8s/clusters/${clusterId}/files/op`, 'POST', { namespace: 'prod', pod: 'web', container: 'app', path: '/tmp/上传.txt', op: 'delete-file', confirm: true });
  assert.equal(del.status, 200, JSON.stringify(del.payload));
  const after = await req(`/api/k8s/clusters/${clusterId}/files/content?namespace=prod&pod=web&container=app&path=${encodeURIComponent('/tmp/上传.txt')}`);
  assert.equal(after.status, 404, '删除后应不存在');
});

test('文件管理：路径穿越被拒绝，写操作需确认', async () => {
  await ensureCluster();
  const trav = await req(`/api/k8s/clusters/${clusterId}/files?namespace=prod&pod=web&container=app&path=${encodeURIComponent('/../../etc')}`);
  // 归一化后是 /etc，不是穿越——应 200 且列出 /etc
  assert.equal(trav.status, 200);
  assert.equal(trav.payload.path, '/etc');
  const noConfirm = await req(`/api/k8s/clusters/${clusterId}/files/op`, 'POST', { namespace: 'prod', pod: 'web', container: 'app', path: '/tmp/x', op: 'delete' });
  assert.equal(noConfirm.status, 409, '未确认的删除应 409');
  const rel = await req(`/api/k8s/clusters/${clusterId}/files?namespace=prod&pod=web&container=app&path=etc`);
  assert.equal(rel.status, 400, '相对路径应被拒绝');
});

test('文件管理：mkdir 与 rename', async () => {
  await ensureCluster();
  const mk = await req(`/api/k8s/clusters/${clusterId}/files/op`, 'POST', { namespace: 'prod', pod: 'web', container: 'app', path: '/tmp/新建目录', op: 'mkdir', confirm: true });
  assert.equal(mk.status, 200, JSON.stringify(mk.payload));
  const mv = await req(`/api/k8s/clusters/${clusterId}/files/op`, 'POST', { namespace: 'prod', pod: 'web', container: 'app', path: '/tmp/新建目录', dest: '/tmp/改名目录', op: 'rename', confirm: true });
  assert.equal(mv.status, 200, JSON.stringify(mv.payload));
});
