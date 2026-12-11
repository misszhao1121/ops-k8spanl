'use strict';
/**
 * k8s-client.js — 观星运维平台 · 容器服务模块的 Kubernetes 访问层
 *
 * 设计约束（与项目整体一致）：
 *   1. 零第三方依赖，只用 Node.js 标准库（https / tls / net / crypto / fs）。
 *   2. 自带一个够用的 YAML 子集解析器，用于 kubeconfig 与清单（Manifest）读写。
 *   3. 支持 kubeconfig 的常见认证方式：token、客户端证书、用户名密码、
 *      exec 插件（aws eks / gke-gcloud-auth-plugin / kubelogin 等）、
 *      以及企业内网必需的 HTTPS/HTTP 代理（proxy-url 或环境变量）。
 *   4. 本模块只负责“和 API Server 说话”，不做任何业务校验；
 *      路径白名单、危险动作确认、审计日志都在 k8s-api.js 里处理。
 */
const https = require('node:https');
const http = require('node:http');
const net = require('node:net');
const tls = require('node:tls');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

/* ------------------------------------------------------------------ *
 * 一、YAML 子集（块式映射 / 块式序列 / 流式 [] {} / 引号与基础标量）
 * 足够解析 kubeconfig、kubectl 导出的清单与 `kubectl describe` 风格文本。
 * ------------------------------------------------------------------ */
/* 流式（inline）集合：[a, b, {c: d}] / {x: 1, y: [2, 3]} */
function parseFlow(text) {
  const s = String(text);
  let i = 0;
  const skip = () => { while (i < s.length && /\s/.test(s[i])) i++; };
  const quoted = () => {
    const q = s[i++]; let out = '';
    while (i < s.length) {
      const ch = s[i++];
      if (ch === '\\' && q === '"' && i < s.length) { const nx = s[i++]; out += ({ n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/' }[nx] ?? '\\' + nx); continue; }
      if (ch === q) { if (s[i] === q && q === "'") { out += q; i++; continue; } break; }
      out += ch;
    }
    return out;
  };
  const plain = () => {
    const start = i;
    while (i < s.length && !',]}'.includes(s[i])) i++;
    return s.slice(start, i).trim();
  };
  const value = () => {
    skip();
    if (s[i] === '[') return seq();
    if (s[i] === '{') return map();
    if (s[i] === '"' || s[i] === "'") return quoted();
    return yamlScalar(plain());
  };
  const seq = () => {
    const out = []; i++; skip();
    if (s[i] === ']') { i++; return out; }
    while (i < s.length) {
      out.push(value()); skip();
      if (s[i] === ',') { i++; continue; }
      if (s[i] === ']') { i++; break; }
      while (i < s.length && s[i] !== ',' && s[i] !== ']') i++;
      if (s[i] === ',') i++; else if (s[i] === ']') { i++; break; }
    }
    return out;
  };
  const map = () => {
    const out = {}; i++; skip();
    if (s[i] === '}') { i++; return out; }
    while (i < s.length) {
      skip();
      let key;
      if (s[i] === '"' || s[i] === "'") key = quoted();
      else { const start = i; while (i < s.length && s[i] !== ':' && s[i] !== ',') i++; key = s.slice(start, i).trim(); }
      skip();
      if (s[i] === ':') { i++; out[key] = value(); } else out[key] = null;
      skip();
      if (s[i] === ',') { i++; continue; }
      if (s[i] === '}') { i++; break; }
      while (i < s.length && s[i] !== ',' && s[i] !== '}') i++;
      if (s[i] === ',') i++; else if (s[i] === '}') { i++; break; }
    }
    return out;
  };
  return value();
}

function yamlScalar(raw) {
  const s = String(raw ?? '').trim();
  if (s === '' || s === '~' || s === 'null' || s === 'Null' || s === 'NULL') return null;
  if (s.startsWith('[') || s.startsWith('{')) { try { return parseFlow(s); } catch { return s; } }
  if (s === 'true' || s === 'True' || s === 'TRUE') return true;
  if (s === 'false' || s === 'False' || s === 'FALSE') return false;
  if (s.startsWith('"') && s.endsWith('"') && s.length > 1) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length > 1) return s.slice(1, -1).replace(/''/g, "'");
  if (/^-?(0|[1-9]\d*)$/.test(s)) { const n = Number(s); return Number.isSafeInteger(n) ? n : s; }
  if (/^[+-]?(\d+\.\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) return Number(s);
  return s;
}

function splitKey(rest) {
  const s = rest.trimStart();
  if (s.startsWith('"') || s.startsWith("'")) {
    const q = s[0]; let i = 1;
    while (i < s.length) { if (s[i] === '\\') { i += 2; continue; } if (s[i] === q) break; i++; }
    const key = yamlScalar(s.slice(0, i + 1));
    const after = s.slice(i + 1).trim();
    return after.startsWith(':') ? { key, rest: after.slice(1) } : null;
  }
  const idx = s.indexOf(':');
  if (idx < 0) return null;
  const maybe = s.slice(idx + 1);
  if (maybe.trim() !== '' && !maybe.startsWith(' ') && !maybe.startsWith('\t')) return null;
  return { key: s.slice(0, idx).trim(), rest: maybe };
}

/** 解析 YAML 文本，返回 JS 对象；多文档时返回数组。 */
function yamlParse(text) {
  const docs = []; let cur = [];
  for (const rawLine of String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.replace(/\t/g, '  ').replace(/[ \t]+$/, '');
    if (/^\s*(#|$)/.test(line)) continue;
    if (/^-{3,}\s*$/.test(line.trim())) { if (cur.length) { docs.push(cur); cur = []; } continue; }
    cur.push(line);
  }
  if (cur.length) docs.push(cur);
  if (!docs.length) return {};
  const parsed = docs.map((lines) => parseBlock(lines, indentOf(lines[0])));
  return parsed.length === 1 ? parsed[0] : parsed;
}

function indentOf(line) { return line.length - line.trimStart().length; }

function stripComment(line) {
  let inS = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inS) { if (c === '\\' && inS === '"') i++; else if (c === inS) inS = null; continue; }
    if (c === '"' || c === "'") { inS = c; continue; }
    if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).trimEnd();
  }
  return line;
}

function parseBlock(lines, indent) {
  while (lines.length && indentOf(lines[0]) < indent) lines.shift();
  if (!lines.length) return null;
  const first = lines[0].slice(indent);
  if (first === '-' || first.startsWith('- ')) return parseSeq(lines, indent);
  return parseMap(lines, indent);
}

function parseMap(lines, indent) {
  const out = {};
  while (lines.length) {
    const line = lines[0];
    const ind = line.length - line.trimStart().length;
    if (ind < indent) break;
    if (ind > indent) throw new Error(`YAML 缩进异常（第 ${lines.length} 行附近）`);
    const body = stripComment(line.slice(indent));
    const pair = splitKey(body);
    if (!pair) throw new Error(`无法解析的 YAML 行：${body.trim()}`);
    lines.shift();
    const valueText = pair.rest.trim();
    if (valueText) { out[pair.key] = yamlScalar(valueText); continue; }
    if (!lines.length) { out[pair.key] = null; continue; }
    const next = lines[0];
    const nextIndent = next.length - next.trimStart().length;
    const nextIsSeq = /^-(\s|$)/.test(next.trimStart());
    if (nextIsSeq && nextIndent >= indent) out[pair.key] = parseSeq(lines, nextIndent);
    else if (nextIndent > indent) out[pair.key] = parseMap(lines, nextIndent);
    else out[pair.key] = null;
  }
  return out;
}

function parseSeq(lines, indent) {
  const out = [];
  while (lines.length) {
    const line = lines[0];
    const ind = line.length - line.trimStart().length;
    if (ind !== indent) break;
    const body = stripComment(line.slice(indent));
    if (!(body === '-' || body.startsWith('- '))) break;
    const inline = body === '-' ? '' : body.slice(2).trim();
    lines.shift();
    if (!inline) {
      if (lines.length && (lines[0].length - lines[0].trimStart().length) > indent) out.push(parseBlock(lines, lines[0].length - lines[0].trimStart().length));
      else out.push(null);
      continue;
    }
    const pair = /^[[{]/.test(inline) ? null : splitKey(inline);
    if (!pair) { out.push(yamlScalar(inline)); continue; }
    // 同一行开始的映射（- key: value），把该行改写为普通映射行后继续解析。
    const childIndent = indent + 2;
    lines.unshift(' '.repeat(childIndent) + inline);
    out.push(parseMap(lines, childIndent));
  }
  return out;
}

/** 序列化 JS 对象为块式 YAML（用于清单编辑、导出）。 */
function yamlStringify(value) {
  const scalar = (v) => {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return String(v);
    const s = String(v);
    if (s === '') return '""';
    if (/^-?\d+(\.\d+)?$/.test(s) || /^(true|false|null|~|yes|no|on|off)$/i.test(s)) return JSON.stringify(s);
    if (/^[\s]|[\s]$/.test(s) || /[\n\r\t]/.test(s) || /: | :$|^[-?][:]|^\s*#| #|[{}[\],&*?|>='"%`@]/.test(s) || /^[:-]/.test(s)) return JSON.stringify(s);
    return s;
  };
  const mapLines = (obj, indent) => {
    const pad = '  '.repeat(indent);
    const out = [];
    for (const [k, v] of Object.entries(obj || {})) {
      const key = /[^\w.\-/]/.test(k) ? JSON.stringify(k) : k;
      if (v && typeof v === 'object') {
        const isArr = Array.isArray(v);
        const child = isArr ? seqLines(v, indent + 1) : Object.keys(v).length ? mapLines(v, indent + 1) : [];
        if (!child.length) { out.push(`${pad}${key}: ${isArr ? '[]' : '{}'}`); continue; }
        out.push(`${pad}${key}:`);
        out.push(...child);
      } else out.push(`${pad}${key}: ${scalar(v)}`);
    }
    return out;
  };
  const seqLines = (arr, indent) => {
    const pad = '  '.repeat(indent);
    const out = [];
    for (const v of arr) {
      if (v && typeof v === 'object') {
        const child = Array.isArray(v) ? seqLines(v, indent + 1) : Object.keys(v).length ? mapLines(v, indent + 1) : [];
        if (!child.length) { out.push(`${pad}- {}`); continue; }
        // 首项与 “- ” 同行，其余保持原缩进，输出 kubectl 风格的紧凑列表。
        out.push(`${pad}- ${child[0].trimStart()}`);
        out.push(...child.slice(1));
      } else out.push(`${pad}- ${scalar(v)}`);
    }
    return out;
  };
  if (value && typeof value === 'object') {
    const lines = Array.isArray(value) ? seqLines(value, 0) : mapLines(value, 0);
    return lines.join('\n') + '\n';
  }
  return scalar(value) + '\n';
}

/* ------------------------------------------------------------------ *
 * 二、kubeconfig 解析
 * ------------------------------------------------------------------ */
const b64 = (buf) => Buffer.from(buf).toString('base64');

function pick(list, name) {
  if (!Array.isArray(list)) return null;
  return list.find((x) => x && x.name === name) || null;
}

/**
 * 解析 kubeconfig 文本，返回“可直接连接”的凭据对象。
 * @returns {{contexts:Array, selected:object}}
 */
function parseKubeconfig(text, baseDir) {
  let doc;
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error('kubeconfig 内容为空');
  try { doc = trimmed.startsWith('{') ? JSON.parse(trimmed) : yamlParse(trimmed); } catch (e) { throw new Error('kubeconfig 解析失败：' + e.message); }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.clusters) || !Array.isArray(doc.users)) throw new Error('不是合法的 kubeconfig（缺少 clusters / users）');
  const root = baseDir || process.env.HOME || os.homedir();
  const contexts = (doc.contexts || []).map((c) => ({ name: c.name, cluster: c.context?.cluster || '', user: c.context?.user || '', namespace: c.context?.namespace || '' }));
  const currentName = doc['current-context'] || contexts[0]?.name || '';
  const result = { apiVersion: doc.apiVersion || 'v1', kind: 'Config', doc, contexts, currentContext: currentName, selected: null };
  result.selected = buildConnection(doc, currentName, root);
  return result;
}

/** 按 context 名称构造连接参数（context 名不存在时回退到第一个）。 */
function buildConnection(doc, contextName, root) {
  const ctxList = doc.contexts || [];
  const ctx = pick(ctxList, contextName) || ctxList[0];
  if (!ctx) throw new Error('kubeconfig 中没有 context');
  const cluster = pick(doc.clusters, ctx.context?.cluster) || (doc.clusters || [])[0];
  const user = pick(doc.users, ctx.context?.user) || (doc.users || [])[0];
  if (!cluster) throw new Error('kubeconfig 中没有 cluster');
  if (!cluster.cluster?.server) throw new Error('cluster.server 缺失');
  const readPem = (inline, file) => {
    if (inline) return String(inline).replace(/\s/g, '');
    if (!file) return '';
    const abs = path.isAbsolute(file) ? file : path.resolve(root, file);
    if (!fs.existsSync(abs)) throw new Error(`引用文件不存在：${abs}`);
    return b64(fs.readFileSync(abs));
  };
  const conn = {
    contextName: ctx.name,
    clusterName: cluster.name,
    userName: user?.name || '',
    server: String(cluster.cluster.server).replace(/\/+$/, ''),
    namespace: ctx.context?.namespace || 'default',
    insecure: cluster.cluster['insecure-skip-tls-verify'] === true,
    tlsServerName: cluster.cluster['tls-server-name'] || '',
    proxy: cluster.cluster['proxy-url'] || '',
    caData: readPem(cluster.cluster['certificate-authority-data'], cluster.cluster['certificate-authority']),
    certData: '', keyData: '', token: '', tokenFile: '', username: '', password: '', exec: null
  };
  const u = (user && user.user) || {};
  conn.certData = readPem(u['client-certificate-data'], u['client-certificate']);
  conn.keyData = readPem(u['client-key-data'], u['client-key']);
  if (u.token) conn.token = String(u.token);
  if (u.tokenFile) conn.tokenFile = path.isAbsolute(u.tokenFile) ? u.tokenFile : path.resolve(root, u.tokenFile);
  if (u.username) conn.username = String(u.username);
  if (u.password) conn.password = String(u.password);
  if (u.exec) conn.exec = u.exec;
  return conn;
}

/** 执行 exec 认证插件，返回临时凭据（token 或客户端证书）。 */
function runExecCredential(conn) {
  const spec = conn.exec;
  if (!spec || !spec.command) return null;
  const args = Array.isArray(spec.args) ? spec.args.slice() : [];
  const env = {};
  for (const item of spec.env || []) if (item && item.name) env[item.name] = String(item.value || '');
  if (spec.provideClusterInfo) {
    env.KUBERNETES_EXEC_INFO = JSON.stringify({
      apiVersion: 'client.authentication.k8s.io/' + (spec.apiVersion || 'v1beta1'),
      kind: 'ExecCredential', spec: { interactive: false, cluster: { server: conn.server, certificateAuthorityData: conn.caData, tlsServerName: conn.tlsServerName || undefined } }
    });
  }
  let out;
  try {
    out = spawnSync(spec.command, args, { env: { ...process.env, ...env }, encoding: 'utf8', timeout: Math.max(1000, Number(spec.timeoutSeconds || 30) * 1000), maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  } catch (e) {
    throw new Error(`执行认证插件 ${spec.command} 失败：${e.message}。若运行环境禁止子进程管道，请改用静态 token 或客户端证书。`);
  }
  if (out.error) throw new Error(`执行认证插件 ${spec.command} 失败：${out.error.message}${out.error.code === 'ENOENT' ? '（未找到该命令，请确认已安装并在 PATH 中）' : out.error.code === 'EPERM' ? '（当前运行环境禁止子进程管道，请改用静态 token 或客户端证书）' : ''}`);
  if (out.status !== 0) throw new Error(`认证插件 ${spec.command} 退出码 ${out.status}：${String(out.stderr || '').slice(0, 400)}`);
  let payload;
  try { payload = JSON.parse(String(out.stdout || '{}')); } catch { throw new Error(`认证插件 ${spec.command} 输出不是合法 JSON`); }
  const st = payload.status || {};
  return { token: st.token || '', certData: st.clientCertificateData || '', keyData: st.clientKeyData || '', expiresAt: st.expirationTimestamp || '' };
}

/* ------------------------------------------------------------------ *
 * 三、代理隧道（企业内网 / 需要出网跳板的集群）
 * ------------------------------------------------------------------ */
function parseProxy(raw) {
  if (!raw) return null;
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`);
    if (!['http:', 'https:', 'socks5:', 'socks:'].includes(u.protocol)) return null;
    return { kind: u.protocol === 'socks5:' || u.protocol === 'socks:' ? 'socks5' : 'http', host: u.hostname, port: Number(u.port || (u.protocol === 'https:' ? 443 : 1080)), auth: u.username ? Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64') : '' };
  } catch { return null; }
}

function envProxy(targetHost) {
  const no = (process.env.NO_PROXY || process.env.no_proxy || '').split(',').map((s) => s.trim()).filter(Boolean);
  const host = String(targetHost).replace(/^\[|\]$/g, '');
  if (no.includes('*')) return '';
  if (no.some((rule) => host === rule || host.endsWith('.' + rule.replace(/^\./, '')))) return '';
  return process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '';
}

/** 通过 HTTP CONNECT 或 SOCKS5 建立到 target 的 TCP 流。 */
function tunnelThrough(proxy, targetHost, targetPort, timeoutMs, done) {
  if (proxy.kind === 'socks5') return socks5Connect(proxy, targetHost, targetPort, timeoutMs, done);
  const socket = net.connect({ host: proxy.host, port: proxy.port });
  const timer = setTimeout(() => { socket.destroy(); done(new Error(`代理 ${proxy.host}:${proxy.port} 连接超时`)); }, timeoutMs);
  let buffer = Buffer.alloc(0); let settled = false;
  socket.on('error', (e) => { if (settled) return; settled = true; clearTimeout(timer); done(e); });
  socket.on('data', (chunk) => {
    if (settled) return;
    buffer = Buffer.concat([buffer, chunk]);
    const at = buffer.indexOf('\r\n\r\n');
    if (at < 0) { if (buffer.length > 65536) { settled = true; clearTimeout(timer); socket.destroy(); done(new Error('代理响应异常')); } return; }
    settled = true; clearTimeout(timer);
    const head = buffer.subarray(0, at).toString('latin1');
    const status = Number(head.split(' ')[1] || 0);
    if (status !== 200) { socket.destroy(); done(new Error(`代理返回 ${head.split(/\r?\n/)[0] || status}`)); return; }
    socket.removeAllListeners('data'); socket.removeAllListeners('error');
    if (buffer.length > at + 4) socket.unshift(buffer.subarray(at + 4));
    done(null, socket);
  });
  socket.on('connect', () => socket.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${proxy.auth ? `Proxy-Authorization: Basic ${proxy.auth}\r\n` : ''}\r\n`));
  if (socket.writable) socket.emit('connect');
}

function socks5Connect(proxy, targetHost, targetPort, timeoutMs, done) {
  const socket = net.connect({ host: proxy.host, port: proxy.port });
  const timer = setTimeout(() => { socket.destroy(); done(new Error(`SOCKS5 代理 ${proxy.host}:${proxy.port} 超时`)); }, timeoutMs);
  let stage = 0; let buffer = Buffer.alloc(0); let settled = false;
  const fail = (e) => { if (settled) return; settled = true; clearTimeout(timer); socket.destroy(); done(e); };
  socket.on('error', fail);
  socket.on('data', (chunk) => {
    if (settled) return;
    buffer = Buffer.concat([buffer, chunk]);
    if (stage === 0) {
      if (buffer.length < 2) return;
      const method = buffer[1];
      if (method === 0xff) return fail(new Error('SOCKS5 代理拒绝了认证方式'));
      if (method === 0x02) {
        buffer = Buffer.from([0x01, 0, 0]);
        socket.write(buffer); buffer = Buffer.alloc(0); stage = 1; return;
      }
      buffer = socks5Request(targetHost, targetPort); socket.write(buffer); buffer = Buffer.alloc(0); stage = 2; return;
    }
    if (stage === 1) {
      if (buffer.length < 2) return;
      if (buffer[1] !== 0) return fail(new Error('SOCKS5 代理认证失败'));
      buffer = socks5Request(targetHost, targetPort); socket.write(buffer); buffer = Buffer.alloc(0); stage = 2; return;
    }
    if (stage === 2) {
      if (buffer.length < 4) return;
      if (buffer[1] !== 0) return fail(new Error(`SOCKS5 隧道建立失败（代码 ${buffer[1]}）`));
      const atype = buffer[3];
      const need = atype === 1 ? 4 : atype === 3 ? buffer[4] + 3 : 16;
      if (buffer.length < 4 + need) return;
      settled = true; clearTimeout(timer);
      socket.removeAllListeners('data'); socket.removeAllListeners('error');
      const rest = buffer.subarray(4 + need);
      if (rest.length) socket.unshift(rest);
      done(null, socket);
    }
  });
  socket.on('connect', () => { socket.write(Buffer.from([0x05, proxy.auth ? 2 : 1, ...(proxy.auth ? [0x02] : [])])); });
  if (socket.writable) socket.emit('connect');
}

function socks5Request(host, port) {
  const portBuf = Buffer.alloc(2); portBuf.writeUInt16BE(Number(port));
  if (net.isIPv4(host)) return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01]), Buffer.from(host.split('.').map((n) => Number(n))), portBuf]);
  if (net.isIPv6(host)) return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x04]), Buffer.from(host.split(':').reduce((acc, part) => { const hex = part ? part.padStart(4, '0') : ''; const words = hex.match(/../g) || []; return acc.concat(words.map((w) => parseInt(w, 16))); }, [])), portBuf]);
  const name = Buffer.from(host, 'utf8');
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, name.length]), name, portBuf]);
}

/* ------------------------------------------------------------------ *
 * 四、WebSocket（RFC 6455）—— 供 kubectl exec / attach 的升级通道使用
 *    Node 内置的 WebSocket 客户端无法传入自定义 CA / 客户端证书 / 代理隧道，
 *    所以这里自行实现编解码与握手。
 * ------------------------------------------------------------------ */
const { EventEmitter } = require('node:events');
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 32 * 1024 * 1024;

/** 对 payload 做 4 字节循环异或（返回副本，不修改入参）。 */
function maskPayload(payload, key) {
  const out = Buffer.from(payload);
  for (let i = 0; i < out.length; i++) out[i] ^= key[i & 3];
  return out;
}

/** 组装一个 FIN 帧。客户端发出的帧必须掩码，服务端发出的必须不掩码。 */
function wsFrame(payload, opcode = 2, masked = false) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = buf.length;
  let header;
  if (len < 126) { header = Buffer.alloc(2); header[1] = len; }
  else if (len < 65536) { header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  header[0] = 0x80 | (opcode & 0x0f);
  if (!masked) return Buffer.concat([header, buf]);
  const key = crypto.randomBytes(4);
  header[1] |= 0x80;
  return Buffer.concat([header, key, maskPayload(buf, key)]);
}

/** 增量帧解析器：处理 7/16/64 位长度、掩码与分片。 */
class WsParser {
  constructor(onFrame) { this.buf = Buffer.alloc(0); this.onFrame = onFrame; this.pending = null; this.pendingOp = 0; }
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0]; const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0; const opcode = b0 & 0x0f; const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f; let off = 2;
      if (len === 126) { if (this.buf.length < off + 2) return; len = this.buf.readUInt16BE(off); off += 2; }
      else if (len === 127) {
        if (this.buf.length < off + 8) return;
        const big = this.buf.readBigUInt64BE(off); off += 8;
        if (big > BigInt(MAX_FRAME)) throw new Error(`WebSocket 帧过大（${big} 字节）`);
        len = Number(big);
      }
      let key = null;
      if (masked) { if (this.buf.length < off + 4) return; key = Buffer.from(this.buf.subarray(off, off + 4)); off += 4; }
      if (this.buf.length < off + len) return;
      let payload = this.buf.subarray(off, off + len);
      payload = key ? maskPayload(payload, key) : Buffer.from(payload);
      this.buf = this.buf.subarray(off + len);
      if (opcode === 0x0) {
        if (!this.pending) throw new Error('WebSocket 收到孤立的延续帧');
        this.pending = Buffer.concat([this.pending, payload]);
      } else if (this.pending) throw new Error('WebSocket 分片帧序异常');
      else { this.pending = payload; this.pendingOp = opcode; }
      if (!fin) continue;
      const data = this.pending; const op = this.pendingOp;
      this.pending = null; this.pendingOp = 0;
      this.onFrame(op, data);
    }
  }
}

/** 一条已建立的 WebSocket 连接（可同时用作客户端或服务端）。 */
class WsConn extends EventEmitter {
  constructor(socket, { maskOutgoing = false } = {}) {
    super();
    this.socket = socket; this.maskOutgoing = maskOutgoing;
    this.alive = true; this.closedCode = 0;
    this.parser = new WsParser((op, payload) => this._handle(op, payload));
    // 事件缓冲：服务端常把首批输出与 101 响应放在同一个 TCP 包里送达，
    // 而调用方要等 upgrade() 的 Promise 落地后才挂监听，直接 emit 会丢帧。
    this._queue = []; this._queuedBytes = 0;
    this._queueMax = 512; this._queueBytesMax = 4 * 1024 * 1024;
    socket.on('data', (chunk) => { try { this.parser.push(chunk); } catch (e) { this._dispatch('error', [e]); this.close(1002); } });
    socket.on('error', (e) => { this.alive = false; this._dispatch('error', [e]); });
    socket.on('close', () => { this.alive = false; this._dispatch('close', [this.closedCode || 1006]); });
    if (socket.setNoDelay) socket.setNoDelay(true);
  }
  /** 有监听者就立即派发，否则入队，等监听者出现时补发。 */
  _dispatch(event, args) {
    if (this.listenerCount(event) > 0) { this.emit(event, ...args); return; }
    if (this._queue.length >= this._queueMax || this._queuedBytes > this._queueBytesMax) {
      const dropped = this._queue.shift();
      this._queuedBytes -= (dropped.args[0] && dropped.args[0].length) || 1;
    }
    this._queue.push({ event, args });
    this._queuedBytes += (args[0] && args[0].length) || 1;
  }
  addListener(event, listener) {
    super.addListener(event, listener);
    this._maybeFlush(event);
    return this;
  }
  // 注意：EventEmitter.prototype.on 是直接指向基类 addListener 的引用，
  // 只覆写 addListener 不会影响 .on()/.once()，必须一并覆写。
  on(event, listener) { return this.addListener(event, listener); }
  once(event, listener) { super.once(event, listener); this._maybeFlush(event); return this; }
  _maybeFlush(event) {
    if (!this._queue.some((x) => x.event === event)) return;
    const ready = this._queue.filter((x) => x.event === event);
    this._queue = this._queue.filter((x) => x.event !== event);
    this._queuedBytes = this._queue.reduce((n, x) => n + ((x.args[0] && x.args[0].length) || 1), 0);
    // 异步派发，避免在 addListener 调用栈内重入
    setImmediate(() => { for (const item of ready) if (this.listenerCount(item.event)) this.emit(item.event, ...item.args); });
  }
  _handle(opcode, payload) {
    if (opcode === 0x1 || opcode === 0x2) { this._dispatch('data', [payload, opcode]); return; }
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      this.closedCode = code;
      this._dispatch('remoteClose', [code, payload.subarray(2).toString('utf8')]);
      this.close(code);
      return;
    }
    if (opcode === 0x9) { this._send(0xa, payload); return; }
    if (opcode === 0xa) { this._dispatch('pong', [payload]); return; }
    this.close(1003);
  }
  _send(opcode, payload) {
    if (!this.alive) return false;
    try { this.socket.write(wsFrame(payload, opcode, this.maskOutgoing)); return true; } catch { return false; }
  }
  /** 发送二进制数据帧（终端通道数据）。 */
  send(payload) { return this._send(0x2, payload); }
  ping() { return this._send(0x9, Buffer.alloc(0)); }
  close(code = 1000, reason = '') {
    if (!this.alive) return;
    this.alive = false;
    const body = Buffer.alloc(2 + Buffer.byteLength(String(reason || '').slice(0, 100), 'utf8'));
    body.writeUInt16BE(code, 0);
    body.write(String(reason || '').slice(0, 100), 2, 'utf8');
    try { this.socket.write(wsFrame(body, 0x8, this.maskOutgoing)); } catch { /* 已断开 */ }
    try { this.socket.end(); } catch { /* 忽略 */ }
    // end() 只半关闭：若对端不回 Close 帧，socket 会一直挂着并拖住进程事件循环，
    // 因此宽限 100ms 后强制销毁。定时器 unref，不会单独维持进程存活。
    const kill = setTimeout(() => { try { this.socket.destroy(); } catch { /* 忽略 */ } }, 100);
    if (kill.unref) kill.unref();
  }
}

/** 服务端握手：校验 key 并回 101，返回 WsConn。 */
function wsAccept(req, socket, protocols = []) {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') { socket.destroy(); return null; }
  const wanted = String(req.headers['sec-websocket-protocol'] || '').split(/\s*,\s*/).filter(Boolean);
  const chosen = protocols.find((p) => wanted.includes(p)) || '';
  const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${chosen ? `Sec-WebSocket-Protocol: ${chosen}\r\n` : ''}\r\n`);
  return new WsConn(socket, { maskOutgoing: false, expectMask: true });
}

/** 以明文/HTTP 方式拒绝一次升级请求（保留鉴权语义）。 */
function wsReject(socket, status, message) {
  try {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.end();
  } catch { /* 忽略 */ }
}

/* ------------------------------------------------------------------ *
 * 五、K8sClient
 * ------------------------------------------------------------------ */
class K8sClient {
  /** @param {object} conn buildConnection() 的输出 */
  constructor(conn) {
    if (!conn || !conn.server) throw new Error('缺少集群连接信息');
    this.conn = conn;
    const u = new URL(conn.server);
    this.host = u.hostname;
    this.port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    this.secure = u.protocol !== 'http:';
    this.prefix = u.pathname.replace(/\/+$/, '');
    this._execCache = null;
  }

  /** 返回用于 TLS 的选项（CA / 客户端证书 / SNI 重写）。 */
  tlsOptions() {
    const exec = this._execCredential();
    const opts = { servername: this.conn.tlsServerName || this.host };
    if (this.conn.insecure) opts.rejectUnauthorized = false;
    else if (this.conn.caData) opts.ca = [Buffer.from(this.conn.caData, 'base64')];
    const cert = exec?.certData || this.conn.certData;
    const key = exec?.keyData || this.conn.keyData;
    if (cert && key) { opts.cert = Buffer.from(cert, 'base64'); opts.key = Buffer.from(key, 'base64'); }
    return opts;
  }

  _execCredential() {
    if (!this.conn.exec) return null;
    const now = Date.now();
    if (this._execCache && (!this._execCache.expiresAt || Date.parse(this._execCache.expiresAt) - now > 60000)) return this._execCache;
    this._execCache = runExecCredential(this.conn);
    return this._execCache;
  }

  authHeaders() {
    const exec = this._execCredential();
    const token = exec?.token || this.conn.token || (this.conn.tokenFile && fs.existsSync(this.conn.tokenFile) ? String(fs.readFileSync(this.conn.tokenFile, 'utf8')).trim() : '');
    if (token) return { Authorization: `Bearer ${token}` };
    if (this.conn.username && this.conn.password) return { Authorization: 'Basic ' + Buffer.from(`${this.conn.username}:${this.conn.password}`).toString('base64') };
    return {};
  }

  /**
   * 发起一次 API 请求。
   * @param {string} apiPath 以 / 开头的 API 路径（含前缀由本方法处理）
   * @param {object} options { method, body, raw, timeout, stream }
   */
  request(apiPath, options = {}) {
    return new Promise((resolve, reject) => {
      const method = (options.method || 'GET').toUpperCase();
      let payload = null;
      if (options.body !== undefined && options.body !== null) {
        payload = Buffer.from(typeof options.body === 'string' ? options.body : JSON.stringify(options.body), 'utf8');
      }
      const target = this.prefix + apiPath;
      const headers = { Accept: options.raw ? '*/*' : 'application/json', 'User-Agent': 'GuanXing-Ops/1.0 k8s-client', ...this.authHeaders() };
      if (payload) { headers['Content-Type'] = options.contentType || 'application/json'; headers['Content-Length'] = payload.length; }
      const baseOptions = { host: this.host, port: this.port, path: target, method, headers, timeout: Math.max(1000, Number(options.timeout || 15000)) };
      if (this.secure) Object.assign(baseOptions, this.tlsOptions());
      const proxyRaw = this.conn.proxy || (this.secure ? envProxy(this.host) : '');
      const proxy = parseProxy(proxyRaw);

      let settled = false;
      const transport = this.secure ? https : http;
      const onResponse = (res) => {
        if (options.stream) return resolve(res);
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 200 && res.statusCode < 300) {
            if (options.raw) return resolve({ status: res.statusCode, headers: res.headers, text });
            try { resolve(JSON.parse(text || '{}')); } catch { resolve({ _raw: text, _status: res.statusCode }); }
            return;
          }
          let message = `HTTP ${res.statusCode}`; let reason = '';
          try { const j = JSON.parse(text); message = j.message || j.reason || message; reason = j.reason || ''; } catch { message = `${message} ${text.slice(0, 200)}`; }
          const err = new Error(message || reason); err.status = res.statusCode; err.reason = reason; reject(err);
        });
      };
      const onError = (e) => { if (settled) return; settled = true; reject(e); };
      const attach = (req) => {
        req.on('response', onResponse);
        req.on('timeout', () => { req.destroy(new Error(`请求超时（${baseOptions.timeout}ms）：${target}`)); });
        req.on('error', onError);
        if (payload) req.write(payload);
        req.end();
      };

      if (this.secure && proxy) {
        tunnelThrough(proxy, this.host, this.port, baseOptions.timeout, (tunnelErr, socket) => {
          if (settled) return;
          if (tunnelErr) { settled = true; return reject(tunnelErr); }
          const req = https.request({ ...baseOptions, createConnection: () => tls.connect({ socket, servername: baseOptions.servername, rejectUnauthorized: baseOptions.rejectUnauthorized !== false, ca: baseOptions.ca, cert: baseOptions.cert, key: baseOptions.key }) }, () => {});
          attach(req);
        });
        return;
      }
      const req = transport.request(baseOptions, () => {});
      attach(req);
    });
  }

  /** 订阅 watch 事件流；返回 { stop }。 */
  watch(apiPath, onEvent, options = {}) {
    let stream = null; let stopped = false;
    const sep = apiPath.includes('?') ? '&' : '?';
    this.request(`${apiPath}${sep}watch=1${options.resourceVersion ? `&resourceVersion=${encodeURIComponent(options.resourceVersion)}` : ''}`, { stream: true, timeout: options.timeout || 60000 })
      .then((res) => {
        if (stopped) return res.destroy();
        stream = res;
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buffer += chunk;
          let at;
          while ((at = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, at).trim(); buffer = buffer.slice(at + 1);
            if (!line) continue;
            try { onEvent(JSON.parse(line)); } catch { /* 忽略半包 */ }
          }
        });
        res.on('end', () => { if (!stopped && options.onClose) options.onClose(); });
        res.on('error', () => { if (!stopped && options.onClose) options.onClose(); });
      })
      .catch((e) => { if (!stopped && options.onError) options.onError(e); });
    return { stop() { stopped = true; if (stream) stream.destroy(); } };
  }

  /**
   * 升级为 WebSocket（kubectl exec / attach 通道）。
   * @param {string} apiPath 例如 /api/v1/namespaces/x/pods/y/exec?command=...
   * @param {string[]} protocols 期望的子协议，按顺序协商
   * @returns {Promise<{conn:WsConn, protocol:string}>}
   */
  upgrade(apiPath, protocols = ['v4.channel.k8s.io'], options = {}) {
    return new Promise((resolve, reject) => {
      const target = this.prefix + apiPath;
      const u = new URL(this.conn.server);
      const headers = {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Protocol': protocols.join(', '),
        Host: u.host,
        'User-Agent': 'GuanXing-Ops/1.0 k8s-exec',
        ...this.authHeaders()
      };
      const requestLine = `GET ${target} HTTP/1.1\r\n` + Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n';
      const expect = protocols.find((p) => p.endsWith('channel.k8s.io')) || protocols[0];

      let settled = false;
      const fail = (e) => { if (settled) return; settled = true; reject(e); };
      const onSocketReady = (socket) => {
        let buffer = Buffer.alloc(0);
        const timer = setTimeout(() => { try { socket.destroy(); } catch { /* 忽略 */ } fail(new Error(`WebSocket 握手超时（${options.timeout || 20000}ms）：${target.slice(0, 90)}`)); }, options.timeout || 20000);
        const onData = (chunk) => {
          if (settled) return;
          buffer = Buffer.concat([buffer, chunk]);
          const at = buffer.indexOf('\r\n\r\n');
          if (at < 0) { if (buffer.length > 65536) { clearTimeout(timer); socket.destroy(); fail(new Error('WebSocket 握手响应异常（过大）')); } return; }
          const head = buffer.subarray(0, at).toString('latin1');
          const statusLine = head.split('\r\n')[0] || '';
          const status = Number(statusLine.split(' ')[1] || 0);
          if (status !== 101) {
            clearTimeout(timer); socket.destroy();
            const body = buffer.subarray(at + 4).toString('utf8');
            let message = body.slice(0, 200);
            try { const j = JSON.parse(body); message = j.message || j.reason || message; } catch { /* 保留原文 */ }
            const err = new Error(message || `WebSocket 握手失败 HTTP ${status}`); err.status = status;
            fail(err);
            return;
          }
          const chosen = /sec-websocket-protocol:\s*([^\r\n]+)/i.exec(head);
          const protocol = (chosen && chosen[1].trim().split(',')[0]) || expect;
          clearTimeout(timer);
          socket.removeListener('data', onData);
          if (buffer.length > at + 4) socket.unshift(buffer.subarray(at + 4));
          settled = true;
          resolve({ conn: new WsConn(socket, { maskOutgoing: true }), protocol });
        };
        socket.on('data', onData);
        socket.on('error', (e) => { clearTimeout(timer); fail(e); });
        socket.write(requestLine);
      };

      const proxyRaw = this.conn.proxy || (this.secure ? envProxy(this.host) : '');
      const proxy = parseProxy(proxyRaw);
      if (this.secure && proxy) {
        tunnelThrough(proxy, this.host, this.port, options.timeout || 20000, (tunnelErr, raw) => {
          if (tunnelErr) return fail(tunnelErr);
          // tlsOptions() 已包含 servername / CA / 客户端证书 / rejectUnauthorized
          onSocketReady(tls.connect({ socket: raw, ...this.tlsOptions() }));
        });
        return;
      }
      if (this.secure) {
        const socket = tls.connect({ host: this.host, port: this.port, ...this.tlsOptions() });
        socket.once('secureConnect', () => onSocketReady(socket));
        socket.once('error', fail);
        return;
      }
      const socket = net.connect({ host: this.host, port: this.port });
      socket.once('connect', () => onSocketReady(socket));
      socket.once('error', fail);
    });
  }
}

/* ------------------------------------------------------------------ *
 * 六、kubectl exec 通道分帧（channel 前缀字节）
 *    0=stdin 1=stdout 2=stderr 3=error(JSON Status) 4=resize(JSON)
 * ------------------------------------------------------------------ */
const CHANNEL = { STDIN: 0, STDOUT: 1, STDERR: 2, ERROR: 3, RESIZE: 4 };
const BASE64_PROTOCOL = 'base64.channel.k8s.io';

/** 给负载加上通道字节；isBase64 时负载按 base64 文本封装。 */
function channelFrame(channel, payload, isBase64) {
  let body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  if (isBase64) body = Buffer.from(body.toString('base64'), 'utf8');
  return Buffer.concat([Buffer.from([channel & 0xff]), body]);
}

/** 解析一个数据帧 → { channel, payload }；isBase64 时把 base64 文本解码回原文。 */
function channelParse(buffer, isBase64) {
  if (!buffer || !buffer.length) return { channel: -1, payload: Buffer.alloc(0) };
  const channel = buffer[0];
  let payload = buffer.subarray(1);
  if (isBase64) {
    try {
      const decoded = Buffer.from(payload.toString('utf8').trim(), 'base64');
      // 非法 base64 时 Node 会静默截断；解码结果为空而原文非空则视为非 base64，保留原始字节。
      payload = decoded.length || !payload.length ? decoded : payload;
    } catch { /* 保留原始字节 */ }
  }
  return { channel, payload };
}

/** 构造 resize 帧。client-go 的 TermSizeMessage 使用大写 Cols/Rows/Width/Height，
 *  小写键会被 apiserver 解析成 0×0 导致 pty 每字符换行、行编辑回显错乱。 */
const resizeFrame = (cols, rows, isBase64) => {
  const Cols = Math.max(1, Math.min(1000, Number(cols) || 80));
  const Rows = Math.max(1, Math.min(500, Number(rows) || 24));
  return channelFrame(CHANNEL.RESIZE, JSON.stringify({ Cols, Rows, Width: 0, Height: 0 }), isBase64);
};


module.exports = { K8sClient, parseKubeconfig, buildConnection, yamlParse, yamlStringify, yamlScalar, parseProxy, envProxy, wsFrame, WsParser, maskPayload, WsConn, wsAccept, wsReject, maskPayload, channelFrame, channelParse, resizeFrame, CHANNEL, BASE64_PROTOCOL };
