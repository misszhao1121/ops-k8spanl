'use strict';
/**
 * PostgreSQL storage layer for Guanxing Intelligent Ops.
 *
 * Two interchangeable drivers, same SQL / same schema:
 *   DB_DRIVER=pglite (default) -> embedded PostgreSQL (WASM), data in DATA_DIR/pgdata
 *   DB_DRIVER=pg               -> real PostgreSQL service via DATABASE_URL
 *
 * All business data lives in relational tables. JSON columns are only used for
 * tags / threshold maps / backup snapshots. Time columns are ISO-8601 TEXT so
 * both drivers return identical shapes.
 */
const fs = require('node:fs');
const path = require('node:path');

const iso = () => new Date().toISOString();

// ---------- schema ----------
const JSON_COLS = new Set(['tags', 'global_thresholds', 'payload']);
const KEYMAP = {
  group: 'group_name',
  templateId: 'template_id',
  lastSeen: 'last_seen',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
  resolvedAt: 'resolved_at',
  sourceKey: 'source_key',
  serverId: 'server_id',
  expectedStatus: 'expected_status',
  lastChecked: 'last_checked',
  httpStatus: 'http_status',
  interval: 'check_interval',
  autoRefresh: 'auto_refresh',
  appName: 'app_name',
  globalThresholds: 'global_thresholds'
};
const REVERSE = Object.fromEntries(Object.entries(KEYMAP).map(([k, v]) => [v, k]));
const snake = (k) => KEYMAP[k] || String(k).replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
const camel = (c) => REVERSE[c] || c;

const TABLES = {
  servers: {
    cols: {
      id: 'TEXT PRIMARY KEY', name: 'TEXT', ip: 'TEXT', group_name: 'TEXT',
      type: 'TEXT', os: 'TEXT', status: 'TEXT', demo: 'BOOLEAN DEFAULT FALSE',
      cpu: 'DOUBLE PRECISION DEFAULT 0', memory: 'DOUBLE PRECISION DEFAULT 0',
      disk: 'DOUBLE PRECISION DEFAULT 0', last_seen: 'TEXT', template_id: 'TEXT',
      tags: 'JSONB', created_at: 'TEXT', hostname: 'TEXT'
    },
    newestFirst: true
  },
  alerts: {
    cols: {
      id: 'TEXT PRIMARY KEY', server_id: 'TEXT', title: 'TEXT', message: 'TEXT',
      level: 'TEXT', status: 'TEXT', source: 'TEXT', source_key: 'TEXT',
      created_at: 'TEXT', updated_at: 'TEXT', resolved_at: 'TEXT'
    },
    newestFirst: true
  },
  monitors: {
    cols: {
      id: 'TEXT PRIMARY KEY', name: 'TEXT', url: 'TEXT', check_interval: 'INTEGER',
      expected_status: 'INTEGER', enabled: 'BOOLEAN', status: 'TEXT',
      last_checked: 'TEXT', latency: 'INTEGER', demo: 'BOOLEAN DEFAULT FALSE',
      server_id: 'TEXT', http_status: 'INTEGER', message: 'TEXT'
    }
  },
  templates: {
    cols: {
      id: 'TEXT PRIMARY KEY', name: 'TEXT', description: 'TEXT',
      cpu: 'DOUBLE PRECISION', memory: 'DOUBLE PRECISION', disk: 'DOUBLE PRECISION',
      created_at: 'TEXT'
    }
  },
  rules: {
    cols: {
      id: 'TEXT PRIMARY KEY', name: 'TEXT', metric: 'TEXT', operator: 'TEXT',
      threshold: 'DOUBLE PRECISION', level: 'TEXT', enabled: 'BOOLEAN'
    }
  },
  inspections: {
    cols: {
      id: 'TEXT PRIMARY KEY', server_id: 'TEXT', title: 'TEXT', severity: 'TEXT',
      description: 'TEXT', suggestion: 'TEXT', time: 'TEXT'
    }
  },
  backups: {
    cols: {
      id: 'TEXT PRIMARY KEY', created_at: 'TEXT', name: 'TEXT',
      size: 'BIGINT', payload: 'JSONB'
    },
    newestFirst: true
  },
  logs: {
    cols: { id: 'TEXT PRIMARY KEY', time: 'TEXT', type: 'TEXT', message: 'TEXT', actor: 'TEXT' },
    newestFirst: true
  },
  settings: {
    cols: {
      id: 'INTEGER PRIMARY KEY', app_name: 'TEXT', auto_refresh: 'INTEGER',
      company: 'TEXT', global_thresholds: 'JSONB'
    },
    singleton: true
  },
  metrics: {
    cols: {
      scope: 'TEXT', time: 'TEXT', cpu: 'DOUBLE PRECISION',
      memory: 'DOUBLE PRECISION', disk: 'DOUBLE PRECISION'
    },
    noId: true
  },
  app_meta: {
    cols: { key: 'TEXT PRIMARY KEY', value: 'TEXT' }
  }
};

const DEFAULT_SETTINGS = {
  appName: '观星', autoRefresh: 30, company: 'INTELLIGENT OPS',
  globalThresholds: { cpu: 80, memory: 80, disk: 90 }
};

// ---------- driver ----------
let driver = null;       // { query(sql, params) -> {rows}, close() }
let driverName = 'pglite';

async function createDriver() {
  const name = (process.env.DB_DRIVER || 'pglite').toLowerCase();
  driverName = name;
  if (name === 'pg') {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DB_DRIVER=pg 时必须设置 DATABASE_URL');
    const { Pool } = require('pg');
    const pool = new Pool({
      connectionString: url,
      ssl: process.env.PGSSL === '1' ? { rejectUnauthorized: false } : undefined,
      max: 4
    });
    const probe = await pool.query('SELECT current_database() AS db, version() AS v');
    console.log(`[DB] PostgreSQL: ${probe.rows[0].db}`);
    return { query: (sql, params) => pool.query(sql, params), close: () => pool.end() };
  }
  const { PGlite } = await import('@electric-sql/pglite');
  const dataDir = path.resolve(process.env.PGDATA_DIR || path.join(process.env.DATA_DIR || 'data', 'pgdata'));
  fs.mkdirSync(path.dirname(dataDir), { recursive: true });
  const pg = new PGlite(dataDir);
  await pg.waitReady;
  console.log(`[DB] PGlite (embedded PostgreSQL): ${dataDir}`);
  return { query: (sql, params) => pg.query(sql, params), close: () => pg.close() };
}

async function query(sql, params = []) {
  if (!driver) throw new Error('storage not initialized');
  return driver.query(sql, params);
}

async function init() {
  driver = await createDriver();
  for (const [table, def] of Object.entries(TABLES)) {
    const parts = Object.entries(def.cols).map(([c, t]) => `"${c}" ${t}`);
    if (!def.singleton && !def.noId) parts.unshift('seq BIGSERIAL');
    if (def.noId) parts.unshift('seq BIGSERIAL');
    await query(`CREATE TABLE IF NOT EXISTS "${table}" (${parts.join(', ')})`);
  }
  await query('CREATE INDEX IF NOT EXISTS idx_metrics_scope ON "metrics" (scope, seq)');
  await query('CREATE INDEX IF NOT EXISTS idx_alerts_status ON "alerts" (status)');
  await query('CREATE INDEX IF NOT EXISTS idx_logs_time ON "logs" (time DESC)');
  const s = await get('settings', 1);
  if (!s) await query(
    'INSERT INTO "settings" ("id","app_name","auto_refresh","company","global_thresholds") VALUES (1,$1,$2,$3,$4::jsonb)',
    [DEFAULT_SETTINGS.appName, DEFAULT_SETTINGS.autoRefresh, DEFAULT_SETTINGS.company, JSON.stringify(DEFAULT_SETTINGS.globalThresholds)]
  );
  await setMeta('version', '1', true);
  await setMeta('createdAt', iso(), true);
  if (process.env.SEED_DEMO === '1' && !(await getMeta('seeded'))) {
    await seedDemo();
    await setMeta('seeded', '1');
  }
  return driverName;
}

// ---------- low level helpers ----------
function parseJson(v) {
  if (v === null || v === undefined || typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return v; }
}
function rowToObject(table, row) {
  const out = {};
  for (const [col, raw] of Object.entries(row)) {
    if (col === 'seq' || col === 'id' && TABLES[table].singleton) continue;
    out[camel(col)] = JSON_COLS.has(col) ? parseJson(raw) : raw;
  }
  return out;
}
function encode(table, key, value) {
  const col = snake(key);
  if (!TABLES[table].cols[col]) return null;
  let v = value === undefined ? null : value;
  if (JSON_COLS.has(col)) v = v === null ? null : (typeof v === 'string' ? v : JSON.stringify(v));
  return { col, v, cast: JSON_COLS.has(col) ? '::jsonb' : '' };
}

async function all(table, where = '', params = []) {
  const def = TABLES[table];
  const order = def.noId ? 'seq ASC' : (def.newestFirst ? 'seq DESC' : 'seq ASC');
  const r = await query(`SELECT * FROM "${table}" ${where} ORDER BY ${order}`, params);
  return r.rows.map((row) => rowToObject(table, row));
}
async function get(table, id) {
  const r = await query(`SELECT * FROM "${table}" WHERE "id"=$1`, [id]);
  return r.rows.length ? rowToObject(table, r.rows[0]) : null;
}
async function findBy(table, col, value) {
  const r = await query(`SELECT * FROM "${table}" WHERE "${col}"=$1 LIMIT 1`, [value]);
  return r.rows.length ? rowToObject(table, r.rows[0]) : null;
}
async function insert(table, obj) {
  const entries = Object.entries(obj).map(([k, v]) => encode(table, k, v)).filter(Boolean);
  if (!entries.length) return obj;
  const cols = entries.map((e) => `"${e.col}"`).join(', ');
  const ph = entries.map((e, i) => `$${i + 1}${e.cast}`).join(', ');
  await query(`INSERT INTO "${table}" (${cols}) VALUES (${ph})`, entries.map((e) => e.v));
  return obj;
}
async function patch(table, id, changes) {
  const entries = Object.entries(changes).map(([k, v]) => encode(table, k, v)).filter(Boolean);
  if (!entries.length) return get(table, id);
  const sets = entries.map((e, i) => `"${e.col}"=$${i + 1}${e.cast}`).join(', ');
  const vals = entries.map((e) => e.v);
  await query(`UPDATE "${table}" SET ${sets} WHERE "id"=$${vals.length + 1}`, [...vals, id]);
  return get(table, id);
}
async function patchWhere(table, whereCol, whereVal, changes) {
  const entries = Object.entries(changes).map(([k, v]) => encode(table, k, v)).filter(Boolean);
  if (!entries.length) return;
  const sets = entries.map((e, i) => `"${e.col}"=$${i + 1}${e.cast}`).join(', ');
  const vals = entries.map((e) => e.v);
  await query(`UPDATE "${table}" SET ${sets} WHERE "${whereCol}"=$${vals.length + 1}`, [...vals, whereVal]);
}
async function remove(table, id) {
  const r = await query(`DELETE FROM "${table}" WHERE "id"=$1`, [id]);
  return (r.rowCount || 0) > 0;
}
async function removeWhere(table, col, value) {
  await query(`DELETE FROM "${table}" WHERE "${col}"=$1`, [value]);
}
async function replaceAll(table, rows) {
  await query(`DELETE FROM "${table}"`);
  for (const row of rows) await insert(table, row);
}
async function getMeta(key) {
  const r = await query('SELECT value FROM "app_meta" WHERE "key"=$1', [key]);
  return r.rows.length ? r.rows[0].value : null;
}
async function setMeta(key, value, insertOnly = false) {
  if (insertOnly) {
    await query('INSERT INTO "app_meta" ("key","value") VALUES ($1,$2) ON CONFLICT ("key") DO NOTHING', [key, value]);
  } else {
    await query('INSERT INTO "app_meta" ("key","value") VALUES ($1,$2) ON CONFLICT ("key") DO UPDATE SET value=EXCLUDED.value', [key, value]);
  }
}
async function addMetric(scope, point) {
  await query(
    'INSERT INTO "metrics" ("scope","time","cpu","memory","disk") VALUES ($1,$2,$3,$4,$5)',
    [scope, point.time, point.cpu, point.memory, point.disk]
  );
  await query(
    'DELETE FROM "metrics" WHERE "scope"=$1 AND "seq" NOT IN (SELECT "seq" FROM "metrics" WHERE "scope"=$1 ORDER BY "seq" DESC LIMIT 288)',
    [scope]
  );
}
async function log(type, message, actor = 'admin') {
  await insert('logs', { id: `log_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`, time: iso(), type, message: String(message).slice(0, 600), actor });
  await query(
    'DELETE FROM "logs" WHERE "id" IN (SELECT "id" FROM "logs" ORDER BY "seq" DESC OFFSET 2000)'
  );
}

// ---------- full state (same shape as the old store.json) ----------
async function state() {
  const [servers, alerts, monitors, templates, rules, inspections, backups, logs, settings, metricRows] = await Promise.all([
    all('servers'), all('alerts'), all('monitors'), all('templates'), all('rules'),
    all('inspections'), all('backups'), all('logs'), get('settings', 1),
    query('SELECT * FROM "metrics" ORDER BY "seq" ASC')
  ]);
  const metrics = { fleet: [] };
  for (const row of metricRows.rows) {
    const scope = row.scope;
    if (!metrics[scope]) metrics[scope] = [];
    metrics[scope].push({ time: row.time, cpu: row.cpu, memory: row.memory, disk: row.disk });
  }
  for (const key of Object.keys(metrics)) metrics[key] = metrics[key].slice(-288);
  return {
    version: Number(await getMeta('version') || 1),
    settings: settings || { ...DEFAULT_SETTINGS },
    servers, alerts, monitors, templates, rules, inspections,
    metrics,
    backups: backups.map((b) => ({ id: b.id, createdAt: b.createdAt, name: b.name, size: Number(b.size || 0) })),
    logs,
    createdAt: await getMeta('createdAt') || iso()
  };
}

// ---------- optional demo seed (all written through SQL into real tables) ----------
function demoData() {
  const now = Date.now();
  const roles = ['核心网关', '应用服务', '数据库', '缓存节点', '存储服务器', '任务调度'];
  const servers = Array.from({ length: 24 }, (_, i) => ({
    id: `node-${String(i + 1).padStart(2, '0')}`,
    name: `${['prod', 'ops', 'db', 'cache', 'storage', 'app'][i % 6]}-${String(i + 1).padStart(2, '0')}`,
    ip: `10.20.${Math.floor(i / 12) + 1}.${20 + i}`,
    group: i < 12 ? '生产环境' : '基础设施', type: roles[i % roles.length],
    os: i % 4 === 0 ? 'Ubuntu 24.04' : 'Rocky Linux 9',
    status: i === 23 ? 'offline' : 'online', demo: true,
    cpu: +(4.8 + i * .82 % 20).toFixed(1), memory: +(28 + i * 1.96 % 47).toFixed(1),
    disk: +(44 + i * 1.34 % 38).toFixed(1),
    lastSeen: new Date(now - (i === 23 ? 3600000 : 65000)).toISOString(),
    templateId: 'tpl-default', tags: ['生产', i % 3 === 0 ? '重要' : '标准'],
    createdAt: iso()
  }));
  servers[6].disk = 97.8;
  servers[14].disk = 94.1;
  const fleet = Array.from({ length: 24 }, (_, i) => ({
    time: new Date(now - (23 - i) * 3600000).toISOString(),
    cpu: +(5.0 + Math.sin(i * .45) * .6 + i * .02).toFixed(1),
    memory: +(28.2 + Math.sin(i * .23) * .4).toFixed(1),
    disk: +(43 + i * .025).toFixed(1)
  }));
  const alerts = [
    { id: 'alert-a1', serverId: 'node-07', title: '239预备删除', message: '巡检发现 1 项明确异常，请优先核对服务进程与变更记录。', level: 'critical', status: 'open', source: '规则巡检', createdAt: new Date(now - 120000).toISOString() },
    { id: 'alert-a2', serverId: 'node-15', title: '达梦', message: '系统盘 98.5%，达到严重阈值 90.0%。', level: 'critical', status: 'open', source: '磁盘监控', createdAt: new Date(now - 220000).toISOString() },
    { id: 'alert-a3', serverId: 'node-24', title: 'AI 巡检发现严重风险', message: '离线节点持续未上报，建议检查网络与 agent 服务。', level: 'critical', status: 'open', source: '规则巡检', createdAt: new Date(now - 84000000).toISOString() },
    { id: 'alert-a4', serverId: 'node-07', title: '测试mysql5.6', message: '测试mysql5.6 已超过 120 秒未上报心跳。', level: 'warning', status: 'open', source: '服务监控', createdAt: new Date(now - 86500000).toISOString() },
    ...Array.from({ length: 16 }, (_, i) => ({ id: `old-${i}`, serverId: servers[i % 23].id, title: '历史资源指标告警', message: '告警已恢复正常。', level: i % 3 ? 'warning' : 'critical', status: 'resolved', source: '历史记录', createdAt: new Date(now - (i + 2) * 86400000).toISOString(), resolvedAt: iso() }))
  ];
  return {
    servers, alerts, fleet,
    monitors: [{ id: 'service-01', name: '平台 HTTPS 健康检查', url: 'https://example.com', interval: 60, expectedStatus: 200, status: 'up', enabled: true, lastChecked: iso(), latency: 42, demo: true, serverId: 'node-01' }],
    templates: [
      { id: 'tpl-default', name: '通用 Linux 模板', description: 'CPU、内存、磁盘基础阈值监控', cpu: 80, memory: 80, disk: 90, createdAt: iso() },
      { id: 'tpl-db', name: '数据库高可用模板', description: '数据库节点的更严格资源阈值', cpu: 70, memory: 75, disk: 85, createdAt: iso() }
    ],
    rules: [
      { id: 'rule-cpu', name: 'CPU 使用率过高', metric: 'cpu', operator: 'gte', threshold: 80, level: 'warning', enabled: true },
      { id: 'rule-memory', name: '内存使用率过高', metric: 'memory', operator: 'gte', threshold: 85, level: 'warning', enabled: true },
      { id: 'rule-disk', name: '磁盘空间不足', metric: 'disk', operator: 'gte', threshold: 90, level: 'critical', enabled: true }
    ],
    inspections: [{ id: 'risk-1', serverId: 'node-24', title: '离线主机风险', severity: 'critical', description: 'node-24 超过三分钟未上报心跳。', suggestion: '检查主机电源、网络可达性和监控 Agent。', time: iso() }],
    logs: [
      { id: 'log-1', time: iso(), type: 'system', message: '观星运维平台已初始化演示数据', actor: 'system' },
      { id: 'log-2', time: new Date(now - 180000).toISOString(), type: 'alert', message: '检测到服务器 node-07 磁盘使用率偏高', actor: 'monitor' },
      { id: 'log-3', time: new Date(now - 540000).toISOString(), type: 'inspection', message: '规则巡检发现离线服务器 node-24', actor: 'inspection' }
    ]
  };
}
async function seedDemo() {
  const d = demoData();
  for (const row of d.servers) await insert('servers', row);
  for (const row of d.alerts) await insert('alerts', row);
  for (const row of d.monitors) await insert('monitors', row);
  for (const row of d.templates) await insert('templates', row);
  for (const row of d.rules) await insert('rules', row);
  for (const row of d.inspections) await insert('inspections', row);
  for (const row of d.logs) await insert('logs', row);
  for (const point of d.fleet) await insert('metrics', { scope: 'fleet', ...point });
  console.log(`[DB] 已导入演示数据：${d.servers.length} 台主机 / ${d.alerts.length} 条告警 / ${d.fleet.length} 个趋势点`);
}

// ---------- backup ----------
async function createBackup(snapshot) {
  const id = `backup_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const payload = JSON.stringify(snapshot);
  const metadata = {
    id, createdAt: iso(),
    name: `运维数据快照 ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`,
    size: Buffer.byteLength(payload, 'utf8'), payload
  };
  await insert('backups', metadata);
  await log('backup', `创建备份 ${id}`);
  return { id, createdAt: metadata.createdAt, name: metadata.name, size: metadata.size };
}
async function backupPayload(id) {
  const row = await get('backups', id);
  return row ? row.payload : null;
}

async function close() { if (driver) await driver.close(); }

module.exports = {
  init, query, close, state, all, get, findBy, insert, patch, patchWhere, remove,
  removeWhere, replaceAll, addMetric, log, createBackup, backupPayload,
  getMeta, setMeta, DEFAULT_SETTINGS,
  get driverName() { return driverName; }
};
