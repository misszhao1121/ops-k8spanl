'use strict';
/**
 * collector-runner.js — 采集编排：按主机配置调度采集任务并回写指标
 *
 * 主机采集配置（存在 db.servers[i].collect）：
 *   { mode:'ssh'|'agent'|'grafana'|'zabbix', ssh:{host,port,user,password,keyPath,command},
 *     grafana:{sourceId,expr,hostLabel}, zabbix:{sourceId,hostid}, interval, enabled }
 *
 * 优先级：ssh（平台主动探测，非 Agent 首选） > grafana / zabbix（外部系统） > agent（被动上报）
 */
const { sshProbe, grafanaQuery, zabbixHosts, zabbixMetrics } = require('./collector.js');

const round = (v) => Math.round(Number(v) * 10) / 10;

/** 解析 Grafana 查询结果，按主机名归并到指标 */
function applyGrafana(rows, servers, byHost) {
  const hit = new Map();
  for (const r of rows) {
    const key = (r.host || '').split(':')[0];
    if (!key) continue;
    const s = byHost.get(key) || byHost.get(String(r.host || ''));
    if (!s) continue;
    const cur = hit.get(s.id) || { cpu: null, memory: null, disk: null };
    const metric = String(r.metric || '').toLowerCase();
    const v = round(r.value);
    if (metric.includes('cpu')) cur.cpu = v;
    else if (metric.includes('memory') || metric.includes('mem')) cur.memory = v;
    else if (metric.includes('disk') || metric.includes('filesystem')) cur.disk = v;
    hit.set(s.id, cur);
  }
  return hit;
}

/** 解析 Zabbix item 值（百分比 0-100） */
function applyZabbix(rows, byHost, byHostId) {
  const hit = new Map();
  for (const r of rows) {
    // 优先按 hostid 精确匹配（Zabbix 内部 ID 最可靠），再按主机名/IP
    const raw = String(r.host || '');
    const key = raw.split(':')[0];
    const s = (r.hostid && byHostId && byHostId.get(String(r.hostid)))
      || byHost.get(key) || byHost.get(raw) || byHost.get(raw.toLowerCase());
    if (!s) continue;
    const cur = hit.get(s.id) || { cpu: null, memory: null, disk: null };
    const k = String(r.key || '').toLowerCase();
    const v = round(r.value);
    if (k.includes('cpu')) cur.cpu = v;
    else if (k.includes('memory')) cur.memory = v;
    else if (k.includes('fs.size') || k.includes('disk')) {
      // vfs.fs.size[/,pfree] 是百分比（free）；使用 100-free
      cur.disk = k.includes('pfree') ? round(100 - v) : v;
    }
    hit.set(s.id, cur);
  }
  return hit;
}

/**
 * 执行一轮采集。
 * @param {object} opts { db, collectorStore, log, persist, now }
 */
async function runCollection({ db, collectorStore, log, persist, now = () => new Date().toISOString() }) {
  const servers = db.servers || [];
  const sources = collectorStore.raw();
  const byHost = new Map();
  for (const s of servers) {
    // 多种别名都建索引：IP、主机名、名称，便于外部系统按任一标识回填
    if (s.ip) byHost.set(s.ip, s);
    if (s.hostname) byHost.set(s.hostname, s);
    if (s.name) byHost.set(s.name, s);
    if (s.ip) byHost.set(s.ip.split(':')[0], s);
  }
  const results = { probed: 0, updated: 0, failed: 0, errors: [] };

  // ---------- ① SSH 探测（首选） ----------
  const sshTargets = servers.filter((s) => s.collect && s.collect.mode === 'ssh' && s.collect.enabled !== false);
  await Promise.all(sshTargets.map(async (s) => {
    const sc = s.collect.ssh || {};
    // 私钥：keyId 引用已保存的私钥内容；或直接使用服务器上的私钥路径
    let keyContent = '';
    if (sc.keyId) {
      const k = collectorStore.findKey(sc.keyId);
      if (k) keyContent = k.content;
      else results.errors.push(`${s.name}: 引用的私钥不存在（${sc.keyId}）`);
    }
    const cfg = { ...sc, host: sc.host || s.ip, keyContent };
    const t0 = Date.now();
    const r = await sshProbe(cfg, log);
    results.probed++;
    if (!r.ok) { results.failed++; results.errors.push(`${s.name}: ${r.error}`); return; }
    applyMetrics(s, r, now());
    results.updated++;
  }));

  // ---------- ② Grafana 接入 ----------
  const grafanaServers = servers.filter((s) => s.collect && s.collect.mode === 'grafana' && s.collect.enabled !== false);
  if (grafanaServers.length) {
    const src = sources.find((x) => x.id === (grafanaServers[0].collect.grafana || {}).sourceId);
    if (!src) results.errors.push('Grafana：采集源未配置');
    else {
      try {
        const rows = await grafanaQuery(src, {
          expr: (grafanaServers[0].collect.grafana || {}).expr || src.query || 'up',
          datasource: (grafanaServers[0].collect.grafana || {}).datasource || src.datasource,
          hostLabel: (grafanaServers[0].collect.grafana || {}).hostLabel || src.hostLabel
        });
        const hit = applyGrafana(rows, servers, byHost);
        for (const s of grafanaServers) {
          const m = hit.get(s.id);
          if (!m) { results.errors.push(`${s.name}: Grafana 无匹配数据`); continue; }
          applyMetrics(s, m, now());
          results.updated++;
        }
      } catch (e) { results.failed++; results.errors.push(`Grafana 采集失败：${e.message}`); }
    }
  }

  // ---------- ③ Zabbix 接入 ----------
  const zabbixServers = servers.filter((s) => s.collect && s.collect.mode === 'zabbix' && s.collect.enabled !== false);
  if (zabbixServers.length) {
    const src = sources.find((x) => x.id === (zabbixServers[0].collect.zabbix || {}).sourceId);
    if (!src) results.errors.push('Zabbix：采集源未配置');
    else {
      try {
        const hostids = zabbixServers.map((s) => (s.collect.zabbix || {}).hostid).filter(Boolean);
        const rows = hostids.length ? await zabbixMetrics(src, src.token, hostids) : [];
        // 优先按 hostid 精确匹配（Zabbix 内部 ID 最可靠），再按名称/IP
        const byHostId = new Map();
        for (const s of zabbixServers) {
          const hid = (s.collect.zabbix || {}).hostid;
          if (hid) byHostId.set(String(hid), s);
        }
        const hit = applyZabbix(rows, byHost, byHostId);
        for (const s of zabbixServers) {
          const m = hit.get(s.id);
          if (!m) { results.errors.push(`${s.name}: Zabbix 无匹配数据`); continue; }
          applyMetrics(s, m, now());
          results.updated++;
        }
      } catch (e) { results.failed++; results.errors.push(`Zabbix 采集失败：${e.message}`); }
    }
  }

  // ---------- 指标写入（与 Agent 上报一致的口径） ----------
  for (const s of servers) {
    if (s.collect && (s.collect.mode === 'ssh' || s.collect.mode === 'grafana' || s.collect.mode === 'zabbix') && s.lastSeen && Date.now() - Date.parse(s.lastSeen) < 120000) {
      pushMetric(s, db, now());
    }
  }
  if (results.updated) { evaluateFleet(db, persist); persist(); }
  log('collector', `采集完成：探测 ${results.probed} 台，更新 ${results.updated} 条，失败 ${results.failed} 条`, 'collector');
  return results;
}

/** 应用采集到的指标到主机记录 */
function applyMetrics(s, m, time) {
  for (const key of ['cpu', 'memory', 'disk']) {
    const v = Number(m[key]);
    if (Number.isFinite(v)) s[key] = Math.max(0, Math.min(100, v));
  }
  s.status = 'online';
  s.demo = false;
  s.lastSeen = time;
  if (m.os) s.os = String(m.os).slice(0, 90);
  if (m.hostname) s.hostname = String(m.hostname).slice(0, 90);
}

/** 追加单机指标点（与 updateReport 相同口径，保留 288 点） */
function pushMetric(s, db, time) {
  const point = { time, cpu: s.cpu, memory: s.memory, disk: s.disk };
  if (!db.metrics[s.id]) db.metrics[s.id] = [];
  db.metrics[s.id].push(point);
  db.metrics[s.id] = db.metrics[s.id].slice(-288);
}

/** 汇总机群指标 */
function evaluateFleet(db, persist) {
  const online = (db.servers || []).filter((x) => x.status === 'online');
  const avg = (k) => +(online.reduce((n, x) => n + (Number(x[k]) || 0), 0) / Math.max(1, online.length)).toFixed(1);
  const point = { time: new Date().toISOString(), cpu: avg('cpu'), memory: avg('memory'), disk: avg('disk') };
  if (!db.metrics.fleet) db.metrics.fleet = [];
  db.metrics.fleet.push(point);
  db.metrics.fleet = db.metrics.fleet.slice(-288);
}

module.exports = { runCollection, applyMetrics, pushMetric, evaluateFleet };
