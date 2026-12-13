'use strict';
/**
 * collector.js — 主机指标采集器
 *
 * 支持四种采集方式：
 *   ssh      SSH 探测（首选，无需在主机安装 Agent）：执行一条命令解析 CPU/内存/磁盘
 *   agent    主机 Agent 主动上报（由 /api/agent/report 接收）
 *   grafana  Grafana → Prometheus 数据源，按查询语句取主机指标
 *   zabbix   Zabbix API，按主机名取 item 值
 *
 * 设计要点：
 *   - SSH 采集优先：配置了 SSH 的主机由平台主动探测，agent 上报作为补充
 *   - 外部系统（Grafana/Zabbix）的凭据保存在服务端 data/collector-credentials.json，
 *     不进入 /api/state 与备份快照
 *   - 所有外部调用都有超时，失败不影响其它主机
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');

const DEFAULTS = {
  ssh: { port: 22, user: 'root', timeout: 15000, command: '' },
  sshProbeInterval: 60000,     // SSH 探测周期（毫秒）
  grafana: { url: '', token: '', datasource: '', timeout: 15000 },
  zabbix: { url: '', token: '', timeout: 15000 }
};

/* ============================ SSH 探测 ============================ */
/**
 * SSH 探测：优先用系统 ssh 命令（Windows 10+ / Linux 均自带 OpenSSH 客户端）。
 * 命令输出解析 CPU%、内存%、磁盘%。
 * 使用 BatchMode=yes 避免交互式密码提示；密码方式需配合 sshpass（Linux）。
 */
function sshProbe(cfg, log) {
  return new Promise((resolve) => {
    const {
      host, port = 22, user = 'root', password = '', keyPath = '', keyContent = '',
      timeout = 15000, command = '', connectTimeout = 8000
    } = cfg || {};
    if (!host) return resolve({ ok: false, error: '缺少主机地址' });

    // 探测命令：一次性输出 CPU/内存/磁盘（纯 POSIX，兼容 busybox）
    const probeCmd = command || [
      'LC_ALL=C',
      'cpu=$( (top -bn1 2>/dev/null | awk \'/Cpu\\(s\\)/{print 100-$8; exit}\') ||',
      '        (awk \'/^cpu /{print 100-$5+$6; exit}\' /proc/stat) )',
      'mem=$( (free 2>/dev/null | awk \'/Mem:/{print $3/$2*100}\') ||',
      '      (awk \'/MemTotal/{t=$2}/MemAvailable/{a=$2}END{print (t-a)/t*100}\' /proc/meminfo) )',
      'disk=$(df -P / 2>/dev/null | awk \'NR==2{gsub("%","",$5); print $5}\')',
      'os=$(uname -sr 2>/dev/null | head -1)',
      'hn=$(hostname 2>/dev/null | head -1)',
      'echo "GX|cpu=$cpu|mem=$mem|disk=$disk|os=$os|host=$hn"'
    ].join('; ');

    const args = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no', '-o', `ConnectTimeout=${Math.ceil(connectTimeout / 1000)}`];
    if (port && Number(port) !== 22) args.push('-p', String(port));
    // 私钥：优先使用已保存的私钥文件；否则把粘贴的私钥内容写入临时文件（用后删除）
    let tempKeyFile = '';
    const useKey = keyContent || keyPath;
    if (useKey) {
      if (keyContent) {
        try {
          tempKeyFile = path.join(os.tmpdir(), `gx-sshkey-${crypto.randomBytes(8).toString('hex')}.pem`);
          fs.writeFileSync(tempKeyFile, String(keyContent).replace(/\r\n/g, '\n').trim() + '\n', { encoding: 'utf8', mode: 0o600 });
          args.push('-i', tempKeyFile);
        } catch (e) {
          return resolve({ ok: false, error: `写入私钥临时文件失败：${e.message}` });
        }
      } else {
        args.push('-i', keyPath);
      }
    }
    args.push(`${user}@${host}`, probeCmd);

    const child = spawn('ssh', args, { windowsHide: true });
    let out = '';
    let err = '';
    let done = false;
    const finish = (r) => {
      if (done) return; done = true;
      try { child.kill(); } catch { /* 忽略 */ }
      if (tempKeyFile) { try { fs.unlinkSync(tempKeyFile); } catch { /* 忽略 */ } }
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, error: `SSH 探测超时（${timeout}ms）` }), timeout);
    child.stdout.on('data', (c) => { out += c.toString(); });
    child.stderr.on('data', (c) => { err += c.toString(); });
    child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, error: e.code === 'ENOENT' ? '系统未安装 ssh 客户端，无法使用 SSH 探测' : e.message }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const msg = (err || '').split('\n').filter(Boolean).slice(-2).join(' ').trim();
        return finish({ ok: false, error: msg || `SSH 退出码 ${code}` });
      }
      const line = out.split('\n').map((s) => s.trim()).find((s) => s.startsWith('GX|'));
      if (!line) return finish({ ok: false, error: '无法解析探测输出' });
      const data = {};
      for (const kv of line.slice(3).split('|')) { const i = kv.indexOf('='); if (i > 0) data[kv.slice(0, i)] = kv.slice(i + 1); }
      const num = (v) => { const n = Number(String(v).replace('%', '').trim()); return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null; };
      const cpu = num(data.cpu); const mem = num(data.mem); const disk = num(data.disk);
      if (cpu === null && mem === null && disk === null) return finish({ ok: false, error: '探测结果为空' });
      finish({
        ok: true,
        cpu, memory: mem, disk,
        os: data.os || '', hostname: data.host || '',
        raw: line
      });
    });
  });
}

/* ============================ Grafana 接入 ============================ */
/**
 * Grafana 统一查询接口：POST {url}/api/ds/query
 * body: { queries: [{ refId:'A', datasource:{uid}, expr, instant:true, format:'time_series' }], from, to }
 * 返回 data.frames[].data.values[0] = [time, value] 序列
 */
async function grafanaQuery(cfg, { expr, datasource, from, to, metricName, hostLabel } = {}) {
  const { url, token, timeout = 15000 } = cfg || {};
  if (!url) throw new Error('Grafana 地址未配置');
  const base = String(url).replace(/\/+$/, '');
  const query = {
    queries: [{
      refId: 'A',
      datasource: datasource ? { uid: datasource, type: 'prometheus' } : undefined,
      datasourceId: datasource || undefined,
      expr,
      instant: true,
      format: 'time_series',
      intervalMs: 60000,
      maxDataPoints: 1
    }],
    from: from || 'now-5m',
    to: to || 'now'
  };
  const headers = { 'Content-Type': 'application/json', 'User-Agent': 'GuanXing-Collector/1.0' };
  if (token) headers.Authorization = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(`${base}/api/ds/query`, { method: 'POST', headers, body: JSON.stringify(query), signal: ctl.signal });
    if (!res.ok) throw new Error(`Grafana 返回 ${res.status}：${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    // 解析 frames → 值
    const frames = data.results ? Object.values(data.results) : (data.data && data.data.results ? Object.values(data.data.results) : []);
    const out = [];
    for (const f of frames) {
      if (!f || !f.frame) continue;
      const names = (f.frame.schema && f.frame.schema.fields || []).map((x) => x.name);
      const values = f.frame.data && f.frame.data.values ? f.frame.data.values : [];
      const labelIdx = names.indexOf('labels') >= 0 ? names.indexOf('labels') : 0;
      const valueIdx = names.indexOf('value') >= 0 ? names.indexOf('value') : (values.length > 1 ? values.length - 1 : 0);
      const labelValues = values[labelIdx] || [];
      const valValues = values[valueIdx] || [];
      for (let i = 0; i < valValues.length; i++) {
        const labels = labelValues[i] || {};
        out.push({
          host: labels[hostLabel || 'instance'] || labels.hostname || labels.host || labels.job || '',
          metric: labels.__name__ || metricName || '',
          value: Number(valValues[i])
        });
      }
    }
    return out;
  } finally { clearTimeout(timer); }
}

/** Grafana 数据源列表（用于前端选择） */
async function grafanaDatasources(cfg) {
  const { url, token, timeout = 15000 } = cfg || {};
  if (!url) throw new Error('Grafana 地址未配置');
  const base = String(url).replace(/\/+$/, '');
  const headers = { 'User-Agent': 'GuanXing-Collector/1.0' };
  if (token) headers.Authorization = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(`${base}/api/datasources`, { headers, signal: ctl.signal });
    if (!res.ok) throw new Error(`Grafana 返回 ${res.status}`);
    const list = await res.json();
    return (Array.isArray(list) ? list : []).map((d) => ({ uid: d.uid, name: d.name, type: d.type }));
  } finally { clearTimeout(timer); }
}

/* ============================ Zabbix 接入 ============================ */
/** Zabbix API：JSON-RPC 2.0 */
async function zabbixRpc(cfg, method, params = {}, id = 1) {
  const { url, token, timeout = 15000 } = cfg || {};
  if (!url) throw new Error('Zabbix 地址未配置');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(String(url).replace(/\/+$/, ''), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json-rpc', 'User-Agent': 'GuanXing-Collector/1.0' },
      body: JSON.stringify({ jsonrpc: '2.0', method, params, id }),
      signal: ctl.signal
    });
    if (!res.ok) throw new Error(`Zabbix 返回 ${res.status}`);
    const data = await res.json();
    if (data.error) throw new Error(`Zabbix 错误：${data.error.message || data.error.data || JSON.stringify(data.error)}`);
    return data.result;
  } finally { clearTimeout(timer); }
}

/** 登录获取 token（未配置 token 时） */
async function zabbixLogin(cfg, username, password) {
  const { url } = cfg || {};
  if (!url) throw new Error('Zabbix 地址未配置');
  const res = await fetch(String(url).replace(/\/+$/, ''), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json-rpc' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'user.login', params: { username, password }, id: 1 })
  });
  const data = await res.json();
  if (data.error) throw new Error(`Zabbix 登录失败：${data.error.message}`);
  return data.result;
}

/** 列出主机（host.get） */
async function zabbixHosts(cfg, token) {
  const result = await zabbixRpc(cfg, 'host.get', {
    output: ['hostid', 'host', 'name', 'status'],
    selectInterfaces: ['ip', 'dns', 'useip'],
    filter: { status: 0 }
  }, 1);
  return (result || []).map((h) => ({
    hostid: h.hostid, host: h.host, name: h.name,
    ip: (h.interfaces && h.interfaces[0] && (h.interfaces[0].useip === '1' ? h.interfaces[0].ip : h.interfaces[0].dns)) || ''
  }));
}

/** 取主机指标（item.get → history.get） */
async function zabbixMetrics(cfg, token, hostids, itemKeys = ['system.cpu.util', 'vm.memory.util', 'vfs.fs.size[/,pfree]']) {
  const items = await zabbixRpc(cfg, 'item.get', {
    output: ['itemid', 'key_', 'name', 'value_type', 'hostid'],
    hostids,
    search: { key_: itemKeys },
    selectHosts: ['hostid', 'host', 'name']
  }, 1);
  const out = [];
  for (const it of items || []) {
    const hist = await zabbixRpc(cfg, 'history.get', {
      output: 'extend', history: it.value_type, items: [it.itemid], limit: 1, sortfield: 'clock', sortorder: 'DESC'
    }, 1);
    if (!hist || !hist.length) continue;
    const host = (it.hosts && it.hosts[0] && (it.hosts[0].name || it.hosts[0].host)) || '';
    const hostid = (it.hosts && it.hosts[0] && it.hosts[0].hostid) || '';
    out.push({ host, hostid, key: it.key_, value: Number(hist[0].value) });
  }
  return out;
}

/* ============================ 凭据存储 ============================ */
function createCollectorStore(DATA_DIR) {
  const CRED_FILE = path.join(DATA_DIR, 'collector-credentials.json');
  const read = () => { try { return JSON.parse(fs.readFileSync(CRED_FILE, 'utf8')); } catch { return { sources: [], keys: [] }; } };
  const write = (d) => {
    fs.mkdirSync(path.dirname(CRED_FILE), { recursive: true });
    fs.writeFileSync(CRED_FILE, JSON.stringify(d, null, 2), 'utf8');
    try { fs.chmodSync(CRED_FILE, 0o600); } catch { /* Windows 忽略 */ }
  };
  return {
    credentialFile: CRED_FILE,
    list: () => (read().sources || []).map((s) => ({
      id: s.id, kind: s.kind, name: s.name, url: s.url || '', username: s.username || '',
      datasource: s.datasource || '', tokenSet: !!s.token, passwordSet: !!s.password, createdAt: s.createdAt
    })),
    raw: () => read().sources || [],
    find: (id) => (read().sources || []).find((s) => s.id === id),
    save: (s) => {
      const data = read();
      data.sources = data.sources || [];
      const rec = {
        id: s.id || `col_${crypto.randomBytes(6).toString('hex')}`,
        kind: s.kind, name: s.name, url: s.url || '', username: s.username || '',
        password: s.password || '', token: s.token || '', datasource: s.datasource || '',
        query: s.query || '', hostLabel: s.hostLabel || '', createdAt: s.createdAt || new Date().toISOString()
      };
      const i = data.sources.findIndex((x) => x.id === rec.id);
      if (i >= 0) data.sources[i] = { ...data.sources[i], ...rec }; else data.sources.push(rec);
      write(data);
      return rec;
    },
    remove: (id) => {
      const data = read();
      const before = (data.sources || []).length;
      data.sources = (data.sources || []).filter((s) => s.id !== id);
      write(data);
      return before !== data.sources.length;
    },
    /* ---- SSH 私钥：单独存放，内容不出现在任何 API 响应中 ---- */
    listKeys: () => (read().keys || []).map((k) => ({
      id: k.id, name: k.name, fingerprint: k.fingerprint || '', bits: k.bits || 0, type: k.type || '', createdAt: k.createdAt
    })),
    rawKeys: () => read().keys || [],
    findKey: (id) => (read().keys || []).find((k) => k.id === id),
    /** 保存私钥内容（仅服务端保存；返回不含内容的元信息） */
    saveKey: (name, content) => {
      const text = String(content || '').replace(/\r\n/g, '\n').trim();
      if (!text) throw new Error('私钥内容为空');
      if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) throw new Error('内容不是有效的私钥（缺少 BEGIN PRIVATE KEY 标记）');
      const data = read();
      data.keys = data.keys || [];
      const rec = {
        id: `key_${crypto.randomBytes(6).toString('hex')}`,
        name: name || 'ssh-private-key',
        content: text,
        type: (/-----BEGIN OPENSSH PRIVATE KEY-----/.test(text)) ? 'openssh'
          : (/-----BEGIN RSA PRIVATE KEY-----/.test(text)) ? 'rsa'
            : (/-----BEGIN EC PRIVATE KEY-----/.test(text)) ? 'ec'
              : (/-----BEGIN DSA PRIVATE KEY-----/.test(text)) ? 'dsa' : 'unknown',
        fingerprint: fingerprintOf(text),
        bits: bitsOf(text),
        createdAt: new Date().toISOString()
      };
      data.keys.push(rec);
      write(data);
      // 写到独立文件（0600），供 ssh -i 直接使用
      const file = keyFilePath(DATA_DIR, rec.id);
      try {
        fs.writeFileSync(file, text + '\n', { encoding: 'utf8', mode: 0o600 });
      } catch { /* Windows 下 mode 有限制，忽略 */ }
      return { id: rec.id, name: rec.name, type: rec.type, fingerprint: rec.fingerprint, bits: rec.bits, createdAt: rec.createdAt };
    },
    removeKey: (id) => {
      const data = read();
      const before = (data.keys || []).length;
      data.keys = (data.keys || []).filter((k) => k.id !== id);
      write(data);
      try { fs.unlinkSync(keyFilePath(DATA_DIR, id)); } catch { /* 忽略 */ }
      return before !== data.keys.length;
    },
    keyFilePath: (id) => keyFilePath(DATA_DIR, id)
  };
}

/** 私钥落盘路径（独立目录，权限 0700） */
function keyFilePath(DATA_DIR, id) {
  const dir = path.join(DATA_DIR, 'ssh-keys');
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { /* 忽略 */ }
  return path.join(dir, `${id}.key`);
}

/** 计算私钥指纹（sha256 base64，去掉尾部 '='） */
function fingerprintOf(text) {
  try {
    const crypto2 = require('node:crypto');
    const hash = crypto2.createHash('sha256').update(text).digest('base64').replace(/=+$/, '');
    return 'SHA256:' + hash;
  } catch { return ''; }
}

/** 从 PEM 头部推断密钥位数 */
function bitsOf(text) {
  const m = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?([A-Za-z0-9+/=]{64,})/.exec(text);
  if (!m) return 0;
  const body = m[1].replace(/\s/g, '');
  try {
    const der = Buffer.from(body, 'base64');
    // 粗略估算：RSA 私钥 ASN.1 长度 → 位数
    if (/RSA PRIVATE KEY/.test(text)) {
      const len = der.length;
      const candidates = [1024, 2048, 3072, 4096];
      let best = 0, diff = Infinity;
      for (const b of candidates) { const d = Math.abs(len - b / 4); if (d < diff) { diff = d; best = b; } }
      return best;
    }
    if (/EC PRIVATE KEY/.test(text)) {
      // P-256 私钥约 121 字节 DER
      return der.length >= 150 ? 384 : 256;
    }
    if (/OPENSSH PRIVATE KEY/.test(text)) return 0;   // OpenSSH 格式为 base64 容器，位数未知
    return 0;
  } catch { return 0; }
}

module.exports = {
  sshProbe, grafanaQuery, grafanaDatasources, zabbixRpc, zabbixLogin, zabbixHosts, zabbixMetrics,
  createCollectorStore, DEFAULTS, fingerprintOf, bitsOf
};
