'use strict';
/**
 * agent.js — 观星运维平台 Agent（部署在目标节点上）
 *
 * 功能：
 *   - 通过 WebSocket 连接平台，注册并持续上报系统与 kuboard 资源信息
 *   - 接收平台下发的任务：执行命令、管理 kuboard 资源、采集系统信息
 *   - 命令执行有超时与输出长度限制，防止失控
 *
 * 启动方式：
 *   node agent.js --server https://ops.example.com --token <AGENT_TOKEN> --id node-01
 * 环境变量：
 *   GUANXING_SERVER / GUANXING_AGENT_TOKEN / GUANXING_NODE_ID
 */
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

/* ============================ 参数 ============================ */
function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { out[key] = next; i++; }
      else out[key] = true;
    }
  }
  return out;
}
const ARGS = parseArgs(process.argv);
const SERVER = String(ARGS.server || process.env.GUANXING_SERVER || '').replace(/\/+$/, '');
const TOKEN = String(ARGS.token || process.env.GUANXING_AGENT_TOKEN || '');
const NODE_ID = String(ARGS.id || process.env.GUANXING_NODE_ID || `${os.hostname()}-${crypto.randomBytes(2).toString('hex')}`);
const KUBECTL = String(ARGS.kubectl || process.env.GUANXING_KUBECTL || 'kubectl');
const KUBOARD_NS = String(ARGS.kuboardNs || process.env.GUANXING_KUBOARD_NS || 'kuboard');
const CMD_TIMEOUT = Number(ARGS.timeout || 60000);
const MAX_OUTPUT = 256 * 1024;

if (!SERVER || !TOKEN) {
  console.error('用法: node agent.js --server <平台地址> --token <AGENT_TOKEN> [--id <节点ID>]');
  console.error('   或设置环境变量 GUANXING_SERVER / GUANXING_AGENT_TOKEN');
  process.exit(1);
}

/* ============================ 工具 ============================ */
function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

/** 采集系统指标 */
function collectMetrics() {
  const cpus = os.cpus() || [];
  let idle = 0, total = 0;
  for (const c of cpus) {
    for (const k of Object.keys(c.times)) {
      total += c.times[k];
      if (k === 'idle') idle += c.times[k];
    }
  }
  const cpu = total > 0 ? Math.round((1 - idle / total) * 1000) / 10 : 0;
  const memTotal = os.totalmem() || 1;
  const memFree = os.freemem() || 0;
  const mem = Math.round(((memTotal - memFree) / memTotal) * 1000) / 10;
  // 磁盘：优先用 df 统计根分区
  let disk = 0;
  try {
    const df = require('node:child_process').execSync('df -Pk / 2>/dev/null || df -Pk . 2>/dev/null', { encoding: 'utf8', timeout: 5000 });
    const lines = df.trim().split('\n');
    const last = lines[lines.length - 1].split(/\s+/);
    const used = Number(last[4] || 0);
    if (!Number.isNaN(used)) disk = used;
  } catch { /* 忽略 */ }
  const load = os.loadavg();
  let procCount = 0;
  try { procCount = require('node:child_process').execSync('ps -e 2>/dev/null | wc -l', { encoding: 'utf8', timeout: 3000 }).trim(); } catch { /* 忽略 */ }
  return {
    cpu, memory: mem, disk,
    load1: Math.round(load[0] * 100) / 100,
    load5: Math.round(load[1] * 100) / 100,
    load15: Math.round(load[2] * 100) / 100,
    uptime: Math.round(os.uptime()),
    processes: Number(procCount) || 0
  };
}

/** 探测节点上的 kubelet 与 kuboard 资源 */
function probeKubelet() {
  try {
    const out = require('node:child_process').execSync('curl -sk --max-time 5 https://127.0.0.1:10250/healthz 2>/dev/null', { encoding: 'utf8', timeout: 8000 });
    return { healthy: String(out).trim() === 'ok', endpoint: 'https://127.0.0.1:10250' };
  } catch {
    try {
      const out = require('node:child_process').execSync('curl -s --max-time 5 http://127.0.0.1:10248/healthz 2>/dev/null', { encoding: 'utf8', timeout: 8000 });
      return { healthy: String(out).trim() === 'ok', endpoint: 'http://127.0.0.1:10248' };
    } catch { return { healthy: false, endpoint: '' }; }
  }
}

/** 列出 kuboard 相关资源（通过 kubectl） */
function listKuboardResources(ns) {
  const kubectl = require('node:child_process').execFileSync;
  const results = {};
  const kinds = [
    { key: 'deployments', args: ['-n', ns, 'get', 'deployments', '-o', 'json'] },
    { key: 'services', args: ['-n', ns, 'get', 'services', '-o', 'json'] },
    { key: 'configmaps', args: ['-n', ns, 'get', 'configmaps', '-o', 'json'] },
    { key: 'ingresses', args: ['-n', ns, 'get', 'ingresses', '-o', 'json'] }
  ];
  for (const k of kinds) {
    try {
      const out = kubectl(KUBECTL, k.args, { encoding: 'utf8', timeout: 15000 });
      const doc = JSON.parse(out);
      results[k.key] = (doc.items || []).map((it) => ({
        name: it.metadata && it.metadata.name,
        namespace: it.metadata && it.metadata.namespace,
        kind: it.kind,
        createdAt: it.metadata && it.metadata.creationTimestamp,
        ready: it.status && it.status.readyReplicas !== undefined ? `${it.status.readyReplicas}/${it.spec && it.spec.replicas}` : '',
        image: it.spec && it.spec.template && it.spec.template.spec && it.spec.template.spec.containers
          ? it.spec.template.spec.containers.map((c) => c.image).join(', ') : ''
      }));
    } catch (e) {
      results[k.key] = [];
      results[k.key + '_error'] = String(e.message || '').slice(0, 200);
    }
  }
  return results;
}

/* ============================ 命令执行 ============================ */
function runCommand(command, timeoutMs) {
  return new Promise((resolve) => {
    // Windows 用 cmd.exe，类 Unix 用 /bin/sh
    const isWin = process.platform === 'win32';
    const shell = isWin ? (process.env.COMSPEC || 'cmd.exe') : '/bin/sh';
    const args = isWin ? ['/d', '/s', '/c', command] : ['-c', command];
    const child = spawn(shell, args, { cwd: os.homedir(), env: process.env });
    let stdout = '', stderr = '';
    const cap = (buf, s) => {
      if (buf.length + s.length <= MAX_OUTPUT) return buf + s;
      return buf + s.slice(0, Math.max(0, MAX_OUTPUT - buf.length)) + '\n...（输出已截断）';
    };
    child.stdout.on('data', (d) => { stdout = cap(stdout, d.toString('utf8')); });
    child.stderr.on('data', (d) => { stderr = cap(stderr, d.toString('utf8')); });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
      resolve({ ok: false, stdout, stderr: stderr + '\n（命令执行超时）', exitCode: 124 });
    }, timeoutMs || CMD_TIMEOUT);
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, stdout, stderr: String(e.message), exitCode: 127 }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, stdout, stderr, exitCode: code ?? 0 }); });
  });
}

/* ============================ 任务处理 ============================ */
async function handleTask(task) {
  const { taskId, action, payload = {} } = task;
  let result = { ok: false, stdout: '', stderr: '未知任务', exitCode: 1 };
  try {
    if (action === 'exec') {
      result = await runCommand(String(payload.command || ''), Number(payload.timeoutMs) || CMD_TIMEOUT);
    } else if (action === 'kuboard-list') {
      const data = listKuboardResources(payload.namespace || KUBOARD_NS);
      result = { ok: true, stdout: JSON.stringify(data, null, 2), stderr: '', exitCode: 0, data };
    } else if (action === 'kuboard-get') {
      const r = require('node:child_process').execFileSync(KUBECTL, ['-n', payload.namespace || KUBOARD_NS, 'get', payload.kind, payload.name, '-o', 'yaml'], { encoding: 'utf8', timeout: 15000 });
      result = { ok: true, stdout: r, stderr: '', exitCode: 0 };
    } else if (action === 'kuboard-apply') {
      const yaml = String(payload.yaml || '');
      if (!yaml) throw new Error('缺少 YAML 内容');
      const r = require('node:child_process').execFileSync(KUBECTL, ['apply', '-n', payload.namespace || KUBOARD_NS, '-f', '-'], { encoding: 'utf8', timeout: 20000, input: yaml });
      result = { ok: true, stdout: r, stderr: '', exitCode: 0 };
    } else if (action === 'kuboard-delete') {
      const r = require('node:child_process').execFileSync(KUBECTL, ['-n', payload.namespace || KUBOARD_NS, 'delete', payload.kind, payload.name, '--ignore-not-found'], { encoding: 'utf8', timeout: 20000 });
      result = { ok: true, stdout: r, stderr: '', exitCode: 0 };
    } else if (action === 'kuboard-logs') {
      const r = require('node:child_process').execFileSync(KUBECTL, ['-n', payload.namespace || KUBOARD_NS, 'logs', payload.name, '--tail', String(payload.tail || 200), payload.container ? '--container=' + payload.container : ''].filter(Boolean), { encoding: 'utf8', timeout: 20000 });
      result = { ok: true, stdout: r, stderr: '', exitCode: 0 };
    } else if (action === 'system-info') {
      const info = {
        hostname: os.hostname(), os: os.type(), release: os.release(), platform: os.platform(),
        arch: os.arch(), cpus: (os.cpus() || []).length, node: process.version,
        uptime: Math.round(os.uptime()), metrics: collectMetrics(), kubelet: probeKubelet(),
        users: (os.userInfo && os.userInfo().username) || ''
      };
      result = { ok: true, stdout: JSON.stringify(info, null, 2), stderr: '', exitCode: 0, data: info };
    } else {
      result = { ok: false, stdout: '', stderr: `不支持的任务类型：${action}`, exitCode: 2 };
    }
  } catch (e) {
    result = { ok: false, stdout: '', stderr: String(e.message || e), exitCode: 1 };
  }
  send({ type: 'task-result', taskId, ...result });
}

/* ============================ WebSocket 客户端 ============================ */
let ws = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let seq = 0;

function send(obj) {
  if (!ws || ws.destroyed) return false;
  try {
    const payload = Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8');
    // 客户端发往服务端的帧必须掩码
    const mask = crypto.randomBytes(4);
    const len = payload.length;
    let header;
    if (len < 126) header = Buffer.from([0x81, 0x80 | len]);
    else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 0xfe; header.writeUInt16BE(len, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 0xff; header.writeBigUInt64BE(BigInt(len), 2); }
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
    ws.write(Buffer.concat([header, mask, masked]));
    return true;
  } catch { return false; }
}

function wsUrl() {
  const u = new URL(SERVER);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = '/api/agent/ws';
  u.search = `token=${encodeURIComponent(TOKEN)}&agentId=${encodeURIComponent(NODE_ID)}`;
  return u.toString();
}

/** 极简 WebSocket 客户端（仅文本帧，服务端→客户端方向不做掩码） */
function connect() {
  const target = new URL(wsUrl());
  const key = crypto.randomBytes(16).toString('base64');
  const transport = target.protocol === 'wss:' ? https : http;
  const headers = {
    Connection: 'Upgrade', Upgrade: 'websocket',
    'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Protocol': 'gx-agent.v1',
    'User-Agent': 'GuanXing-Agent/1.0'
  };
  const req = transport.request({
    hostname: target.hostname, port: target.port || (target.protocol === 'wss:' ? 443 : 80),
    path: target.pathname + target.search, headers, timeout: 20000
  }, (res) => {
    // 未升级：服务端返回了 HTTP 错误
    let body = '';
    res.on('data', (c) => body += c);
    res.on('end', () => {
      log(`握手失败：HTTP ${res.statusCode} ${body.slice(0, 120)}`);
      scheduleReconnect();
    });
  });
  req.on('upgrade', (res, socket) => {
    socket.setNoDelay(true);
    log(`已连接平台：${SERVER}（节点 ${NODE_ID}）`);
    ws = socket;
    socket.on('data', (chunk) => handleFrames(chunk));
    socket.on('close', () => { log('连接断开，5 秒后重连'); ws = null; clearInterval(heartbeatTimer); scheduleReconnect(); });
    socket.on('error', (e) => { log('连接异常：' + e.message); });
    // hello：上报节点信息
    send({
      type: 'hello', agentId: NODE_ID, hostname: os.hostname(), ip: firstIp(),
      os: `${os.type()} ${os.release()}`, arch: os.arch(), version: '1.0.0',
      kubelet: probeKubelet()
    });
    // 心跳
    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      send({ type: 'heartbeat', metrics: collectMetrics(), kubelet: probeKubelet() });
    }, 30000);
  });
  req.on('error', (e) => { log('连接错误：' + e.message); scheduleReconnect(); });
  req.on('timeout', () => { req.destroy(); });
  req.end();
}

function firstIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const n of nets[name] || []) {
      if (n.family === 'IPv4' && !n.internal) return n.address;
    }
  }
  return '';
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, 5000);
}

/* ---- WebSocket 帧解析（服务端→Agent 为未掩码帧） ---- */
let frameBuf = Buffer.alloc(0);
function handleFrames(chunk) {
  frameBuf = Buffer.concat([frameBuf, chunk]);
  while (true) {
    if (frameBuf.length < 2) return;
    const b0 = frameBuf[0], b1 = frameBuf[1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) === 0x80;
    let len = b1 & 0x7f;
    let offset = 2;
    if (len === 126) { if (frameBuf.length < 4) return; len = frameBuf.readUInt16BE(2); offset = 4; }
    else if (len === 127) { if (frameBuf.length < 10) return; len = Number(frameBuf.readBigUInt64BE(2)); offset = 10; }
    let mask = null;
    if (masked) { if (frameBuf.length < offset + 4) return; mask = frameBuf.subarray(offset, offset + 4); offset += 4; }
    if (frameBuf.length < offset + len) return;
    let payload = frameBuf.subarray(offset, offset + len);
    if (mask) { const out = Buffer.alloc(len); for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i % 4]; payload = out; }
    frameBuf = frameBuf.subarray(offset + len);
    if (opcode === 0x8) { try { ws && ws.end(); } catch { /* 忽略 */ } return; }   // close
    if (opcode === 0x9) { sendPing(); continue; }                                  // ping
    if (opcode === 0x1 || opcode === 0x2) { onMessage(payload.toString('utf8')); }
  }
}
function sendPing() {
  if (!ws) return;
  try {
    const payload = Buffer.alloc(0);
    const header = Buffer.from([0x89, 0x80]);
    const mask = crypto.randomBytes(4);
    ws.write(Buffer.concat([header, mask, payload]));
  } catch { /* 忽略 */ }
}

async function onMessage(text) {
  let msg;
  try { msg = JSON.parse(text); } catch { return; }
  if (msg.type === 'welcome') {
    log(`平台已登记本节点：${msg.agentId}`);
  } else if (msg.type === 'ping') {
    // 忽略（平台侧 ping 用于探测连通性）
  } else if (msg.type === 'task') {
    seq++;
    log(`收到任务 #${seq}：${msg.action}`);
    handleTask(msg);
  }
}

/* ============================ 启动 ============================ */
log(`Agent 启动：节点 ${NODE_ID}，平台 ${SERVER}`);
connect();
process.on('SIGINT', () => { log('收到 SIGINT，退出'); try { ws && ws.end(); } catch { /* 忽略 */ } process.exit(0); });
process.on('SIGTERM', () => { log('收到 SIGTERM，退出'); try { ws && ws.end(); } catch { /* 忽略 */ } process.exit(0); });
