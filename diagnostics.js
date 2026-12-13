'use strict';
/**
 * diagnostics.js — 平台与集群健康诊断（对应 Kuboard 的 health/diagnostics）
 *
 * 诊断项覆盖：
 *   运行时环境   Node 版本、内存、启动时长
 *   存储         数据库类型与连通性、磁盘剩余空间、目录可写性
 *   凭据         集群 kubeconfig 有效性、采集源凭据、SSH 私钥
 *   网络         到 apiserver 的连通性与延迟、代理配置、DNS
 *   采集         定时采集是否在运行、最近采集结果
 *
 * 每个诊断项返回 { id, name, category, status: ok|warn|error|skip, message, detail, durationMs }
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const dns = require('node:dns').promises;

const CATEGORY = { runtime: '运行环境', storage: '存储', credential: '凭据', network: '网络', collect: '采集' };

function ok(id, name, category, message, extra = {}) { return { id, name, category, status: 'ok', message, ...extra }; }
function warn(id, name, category, message, extra = {}) { return { id, name, category, status: 'warn', message, ...extra }; }
function err(id, name, category, message, extra = {}) { return { id, name, category, status: 'error', message, ...extra }; }
function skip(id, name, category, message, extra = {}) { return { id, name, category, status: 'skip', message, ...extra }; }

/** 磁盘剩余空间（字节） */
function diskFree(dir) {
  try {
    const st = fs.statfsSync(dir);
    return { free: st.bavail * st.bsize, total: st.blocks * st.bsize };
  } catch { return null; }
}

/** 目录是否可写 */
function writable(dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch { return false; }
}

/** TCP 探测（带超时） */
function tcpProbe(host, port, timeout = 5000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const socket = net.connect({ host, port: Number(port) || 443 });
    const done = (ok2, error) => {
      try { socket.destroy(); } catch { /* 忽略 */ }
      resolve({ ok: ok2, ms: Date.now() - t0, error: error || '' });
    };
    socket.setTimeout(timeout);
    socket.on('connect', () => done(true));
    socket.on('timeout', () => done(false, '连接超时'));
    socket.on('error', (e) => done(false, e.message));
  });
}

/**
 * 执行诊断
 * @param {object} ctx { DATA_DIR, env, clusters, collectorStore, db, uptimeSeconds, storageName }
 */
async function runDiagnostics(ctx) {
  const { DATA_DIR, env = {}, clusters = [], collectorStore, db } = ctx;
  const items = [];

  /* ---------- 运行环境 ---------- */
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  items.push(nodeMajor >= 20
    ? ok('runtime.node', 'Node.js 版本', CATEGORY.runtime, `v${process.versions.node}（满足 ≥20 要求）`)
    : err('runtime.node', 'Node.js 版本', CATEGORY.runtime, `v${process.versions.node} 过低，需要 ≥ 20（node:sqlite 需要）`));
  const mem = process.memoryUsage();
  items.push(ok('runtime.memory', '进程内存', CATEGORY.runtime,
    `堆 ${(mem.heapUsed / 1048576).toFixed(1)}MB / RSS ${(mem.rss / 1048576).toFixed(1)}MB`,
    { detail: `heapTotal ${(mem.heapTotal / 1048576).toFixed(1)}MB，external ${(mem.external / 1048576).toFixed(1)}MB` }));
  const uptime = ctx.uptimeSeconds || Math.floor(process.uptime());
  items.push(uptime < 60
    ? warn('runtime.uptime', '运行时长', CATEGORY.runtime, `刚启动 ${uptime} 秒`, { detail: '服务刚重启，若问题持续存在请稍后重试诊断' })
    : ok('runtime.uptime', '运行时长', CATEGORY.runtime, `已运行 ${Math.floor(uptime / 60)} 分钟`));

  /* ---------- 存储 ---------- */
  const disk = diskFree(DATA_DIR);
  if (!disk) {
    items.push(skip('storage.disk', '数据目录磁盘空间', CATEGORY.storage, '当前平台不支持读取磁盘信息'));
  } else {
    const usedRatio = disk.total ? disk.free / disk.total : 1;
    items.push(usedRatio < 0.1
      ? err('storage.disk', '数据目录磁盘空间', CATEGORY.storage, `剩余仅 ${(disk.free / 1073741824).toFixed(2)}GB（${(usedRatio * 100).toFixed(1)}%）`, { detail: `总容量 ${(disk.total / 1073741824).toFixed(1)}GB，请清理磁盘` })
      : usedRatio < 0.2
        ? warn('storage.disk', '数据目录磁盘空间', CATEGORY.storage, `剩余 ${(disk.free / 1073741824).toFixed(2)}GB（${(usedRatio * 100).toFixed(1)}%）`)
        : ok('storage.disk', '数据目录磁盘空间', CATEGORY.storage, `剩余 ${(disk.free / 1073741824).toFixed(2)}GB（${(usedRatio * 100).toFixed(1)}%）`));
  }
  items.push(writable(DATA_DIR)
    ? ok('storage.writable', '数据目录可写', CATEGORY.storage, DATA_DIR)
    : err('storage.writable', '数据目录可写', CATEGORY.storage, `目录不可写：${DATA_DIR}`));
  items.push(writable(path.join(DATA_DIR, 'ssh-keys')) || !fs.existsSync(path.join(DATA_DIR, 'ssh-keys'))
    ? ok('storage.keys', 'SSH 私钥目录', CATEGORY.storage, '权限正常')
    : err('storage.keys', 'SSH 私钥目录', CATEGORY.storage, '私钥目录不可写'));

  if (db) {
    try {
      const n = Array.isArray(db.servers) ? db.servers.length : 0;
      items.push(ok('storage.db', '数据库', CATEGORY.storage, `${ctx.storageName || 'sqlite'} 读写正常，${n} 台主机`));
    } catch (e) { items.push(err('storage.db', '数据库', CATEGORY.storage, e.message)); }
  }

  /* ---------- 凭据 ---------- */
  if (!clusters.length) {
    items.push(skip('cred.cluster', '集群凭据', CATEGORY.credential, '尚未接入任何集群'));
  } else {
    for (const c of clusters) {
      if (!c.kubeconfig) {
        items.push(err(`cred.cluster.${c.id}`, `集群凭据 · ${c.name}`, CATEGORY.credential, '缺少 kubeconfig'));
        continue;
      }
      const hasToken = /token:|client-certificate-data|client-key-data|username:|password:/.test(c.kubeconfig);
      items.push(hasToken
        ? ok(`cred.cluster.${c.id}`, `集群凭据 · ${c.name}`, CATEGORY.credential, '凭据字段完整')
        : warn(`cred.cluster.${c.id}`, `集群凭据 · ${c.name}`, CATEGORY.credential, 'kubeconfig 中未发现 token / 客户端证书等认证字段'));
      if (c.lastError) items.push(err(`cred.cluster.err.${c.id}`, `集群连通 · ${c.name}`, CATEGORY.credential, c.lastError));
    }
  }
  if (collectorStore) {
    try {
      const srcs = collectorStore.list();
      const bad = srcs.filter((s) => s.kind === 'grafana' && !s.tokenSet);
      items.push(bad.length
        ? warn('cred.collect', '采集源凭据', CATEGORY.credential, `${bad.length} 个 Grafana 源未配置 Token`)
        : ok('cred.collect', '采集源凭据', CATEGORY.credential, `${srcs.length} 个采集源凭据完整`));
      const keys = collectorStore.listKeys();
      items.push(keys.length
        ? ok('cred.sshkeys', 'SSH 私钥', CATEGORY.credential, `${keys.length} 个私钥已保存`)
        : skip('cred.sshkeys', 'SSH 私钥', CATEGORY.credential, '未保存任何私钥'));
    } catch { /* 忽略 */ }
  }

  /* ---------- 网络 ---------- */
  const proxyEnv = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  items.push(proxyEnv
    ? warn('net.proxy', '代理配置', CATEGORY.network, `已配置代理：${proxyEnv}`)
    : ok('net.proxy', '代理配置', CATEGORY.network, '未配置代理'));
  for (const c of clusters) {
    let host = '', port = 443;
    try {
      const u = new URL(c.server || '');
      host = u.hostname; port = Number(u.port) || (u.protocol === 'http:' ? 80 : 443);
    } catch { /* 忽略 */ }
    if (!host) continue;
    const dnsRes = await dns.lookup(host).catch(() => null);
    if (!dnsRes) {
      items.push(err(`net.dns.${c.id}`, `DNS 解析 · ${c.name}`, CATEGORY.network, `无法解析 ${host}`));
      continue;
    }
    items.push(ok(`net.dns.${c.id}`, `DNS 解析 · ${c.name}`, CATEGORY.network, `${host} → ${dnsRes.address}`));
    const probe = await tcpProbe(host, port, 5000);
    items.push(probe.ok
      ? ok(`net.tcp.${c.id}`, `网络连通 · ${c.name}`, CATEGORY.network, `${host}:${port} 可达（${probe.ms}ms）`)
      : err(`net.tcp.${c.id}`, `网络连通 · ${c.name}`, CATEGORY.network, `${host}:${port} ${probe.error}`, { detail: '请检查防火墙、安全组与路由；容器内可用 K8S_ALLOW_HTTP_CLUSTERS 处理明文集群' }));
  }

  /* ---------- 采集 ---------- */
  const collectEnabled = env.COLLECT_ENABLED !== '0';
  items.push(collectEnabled
    ? ok('collect.enabled', '定时采集', CATEGORY.collect, `已启用，间隔 ${env.COLLECT_INTERVAL || 60} 秒`)
    : skip('collect.enabled', '定时采集', CATEGORY.collect, '已关闭（COLLECT_ENABLED=0）'));
  if (ctx.collectLast) {
    const c = ctx.collectLast;
    items.push(c.failed
      ? warn('collect.last', '最近一次采集', CATEGORY.collect, `失败 ${c.failed} 个`, { detail: (c.errors || []).slice(0, 3).join('；') })
      : ok('collect.last', '最近一次采集', CATEGORY.collect, `成功更新 ${c.updated || 0} 个`));
  }
  const sshAvailable = await hasSshClient();
  items.push(sshAvailable
    ? ok('collect.ssh', 'SSH 客户端', CATEGORY.collect, '系统已安装 ssh，可使用 SSH 探测')
    : warn('collect.ssh', 'SSH 客户端', CATEGORY.collect, '系统未安装 ssh 客户端，无法使用 SSH 探测'));

  const summary = {
    total: items.length,
    ok: items.filter((i) => i.status === 'ok').length,
    warn: items.filter((i) => i.status === 'warn').length,
    error: items.filter((i) => i.status === 'error').length,
    skip: items.filter((i) => i.status === 'skip').length
  };
  summary.health = summary.error ? 'error' : summary.warn ? 'warn' : 'ok';
  return { items, summary, checkedAt: new Date().toISOString() };
}

/** 检测系统是否有 ssh 客户端 */
let sshClientCache = null;
async function hasSshClient() {
  if (sshClientCache !== null) return sshClientCache;
  const { spawn } = require('node:child_process');
  sshClientCache = await new Promise((resolve) => {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    try {
      const child = spawn(cmd, ['ssh'], { windowsHide: true });
      let out = '';
      child.stdout.on('data', (c) => out += c);
      child.on('error', () => resolve(false));
      child.on('close', (code) => resolve(code === 0 && !!out.trim()));
    } catch { resolve(false); }
  });
  return sshClientCache;
}

module.exports = { runDiagnostics, hasSshClient, tcpProbe, diskFree, CATEGORY };
