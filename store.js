'use strict';
/**
 * store.js — 观星运维平台 · 关系型存储层（sqlite / postgresql / mysql）
 *
 * 设计：
 *   - server.js 仍把整份数据作为内存对象使用（所有既有处理逻辑零改动），
 *     由本模块负责「启动时读入」与「变更后写回」。
 *   - 三种驱动共用同一套表结构与列名，仅占位符、类型、自增语法不同：
 *       DB_DRIVER=sqlite (默认)  node:sqlite 内置，零依赖，数据在 DATA_DIR/guanxing.db
 *       DB_DRIVER=pgsql          需 npm i pg，DATABASE_URL=postgres://...
 *       DB_DRIVER=mysql          需 npm i mysql2/promise，DATABASE_URL=mysql://...
 *   - 写回串行化：sqlite 同步；pg/mysql 走一个 Promise 队列，避免并发写竞态。
 *   - 布尔在 sqlite/mysql 用 0/1、pg 用 BOOLEAN；JSON 列统一以 TEXT/JSON 存储。
 */
const fs = require('node:fs');
const path = require('node:path');

const JSON_COLS = new Set(['tags', 'global_thresholds', 'payload']);
const BOOL_COLS = new Set(['demo', 'enabled']);
const KEYMAP = {
  group: 'group_name', templateId: 'template_id', lastSeen: 'last_seen', createdAt: 'created_at',
  updatedAt: 'updated_at', resolvedAt: 'resolved_at', sourceKey: 'source_key', serverId: 'server_id',
  expectedStatus: 'expected_status', lastChecked: 'last_checked', httpStatus: 'http_status',
  interval: 'check_interval', autoRefresh: 'auto_refresh', autoRefreshEnabled: 'auto_refresh_enabled', appName: 'app_name', globalThresholds: 'global_thresholds'
};
const REVERSE = Object.fromEntries(Object.entries(KEYMAP).map(([k, v]) => [v, k]));
const snake = (k) => KEYMAP[k] || String(k).replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
const camel = (c) => REVERSE[c] || c;

// 逻辑列定义：type 为跨引擎语义类型，落地时按驱动映射
const TABLES = {
  servers: { cols: ['id:pk', 'name', 'ip', 'group_name', 'type', 'os', 'status', 'demo:bool', 'cpu:num', 'memory:num', 'disk:num', 'last_seen', 'template_id', 'tags:json', 'created_at', 'hostname', 'collect:json'], pk: 'id', order: 'created_at DESC' },
  alerts: { cols: ['id:pk', 'server_id', 'title', 'message', 'level', 'status', 'source', 'source_key', 'created_at', 'updated_at', 'resolved_at'], pk: 'id', order: 'created_at DESC' },
  monitors: { cols: ['id:pk', 'name', 'url', 'check_interval:num', 'expected_status:num', 'enabled:bool', 'status', 'last_checked', 'latency:num', 'demo:bool', 'server_id', 'http_status:num', 'message'], pk: 'id', order: 'id' },
  templates: { cols: ['id:pk', 'name', 'description', 'cpu:num', 'memory:num', 'disk:num', 'created_at'], pk: 'id', order: 'id' },
  rules: { cols: ['id:pk', 'name', 'metric', 'operator', 'threshold:num', 'level', 'enabled:bool'], pk: 'id', order: 'id' },
  inspections: { cols: ['id:pk', 'server_id', 'title', 'severity', 'description', 'suggestion', 'time'], pk: 'id', order: 'time DESC' },
  backups: { cols: ['id:pk', 'created_at', 'name', 'size:num', 'payload:json'], pk: 'id', order: 'created_at DESC' },
  logs: { cols: ['id:pk', 'time', 'type', 'message', 'actor'], pk: 'id', order: 'time DESC' },
  settings: { cols: ['id:pknum', 'app_name', 'auto_refresh:num', 'auto_refresh_enabled:bool', 'company', 'global_thresholds:json'], pk: 'id', singleton: true },
  metrics: { cols: ['scope', 'time', 'cpu:num', 'memory:num', 'disk:num'], noId: true, order: 'seq' },
  app_meta: { cols: ['key:pk', 'value'], pk: 'key' },
  llm_providers: { cols: ['id:pk', 'name', 'kind', 'api_key_encrypted', 'base_url', 'model', 'temperature:num', 'timeout_sec:num', 'is_active:bool', 'created_at'], pk: 'id', order: 'created_at DESC' },
  llm_skills: { cols: ['id:pk', 'name', 'description', 'keywords:json', 'steps:json', 'use_count:num', 'success_count:num', 'enabled:bool', 'created_at', 'updated_at'], pk: 'id', order: 'updated_at DESC' }
};

const DEFAULT_LLM_PROVIDERS = [
  { name: '观星本地规则', kind: 'builtin', api_key_encrypted: '', base_url: '', model: 'builtin', temperature: 0.7, timeout_sec: 30, is_active: true }
];

const DEFAULT_SETTINGS = { appName: '观星', autoRefresh: 30, autoRefreshEnabled: true, company: 'INTELLIGENT OPS', globalThresholds: { cpu: 80, memory: 80, disk: 90 } };

/* --------------------------- 驱动抽象 --------------------------- */
class Store {
  constructor() {
    this.driver = null;
    this.name = '';
    this.queue = Promise.resolve();   // 串行写队列
    this.lastError = '';
  }

  static typeFor(base, driver) {
    if (driver === 'sqlite') {
      if (base === 'pk') return 'TEXT PRIMARY KEY';
      if (base === 'pknum') return 'INTEGER PRIMARY KEY';
      if (base === 'num') return 'REAL';
      if (base === 'bool') return 'INTEGER';
      if (base === 'json') return 'TEXT';
      return 'TEXT';
    }
    if (driver === 'mysql') {
      if (base === 'pk') return 'VARCHAR(191) PRIMARY KEY';
      if (base === 'pknum') return 'INT PRIMARY KEY';
      if (base === 'num') return 'DOUBLE PRECISION';
      if (base === 'bool') return 'TINYINT(1)';
      if (base === 'json') return 'LONGTEXT';
      return 'TEXT';
    }
    // pgsql
    if (base === 'pk') return 'TEXT PRIMARY KEY';
    if (base === 'pknum') return 'INTEGER PRIMARY KEY';
    if (base === 'num') return 'DOUBLE PRECISION';
    if (base === 'bool') return 'BOOLEAN';
    if (base === 'json') return 'TEXT';
    return 'TEXT';
  }

  /** 建立连接并建表。opts: { DATA_DIR } */
  async connect(opts = {}) {
    const name = (process.env.DB_DRIVER || 'sqlite').toLowerCase();
    this.name = name === 'pg' ? 'pgsql' : name;
    if (this.name === 'sqlite') {
      const { DatabaseSync } = require('node:sqlite');
      const file = process.env.SQLITE_PATH || path.join(opts.DATA_DIR || 'data', 'guanxing.db');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      this.dbh = new DatabaseSync(file);
      this.dbh.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
      this.file = file;
      console.log(`[DB] SQLite: ${file}`);
    } else if (this.name === 'pgsql') {
      const url = process.env.DATABASE_URL;
      if (!url) throw new Error('DB_DRIVER=pgsql 时必须设置 DATABASE_URL');
      const { Pool } = require('pg');
      this.pool = new Pool({ connectionString: url, ssl: process.env.PGSSL === '1' ? { rejectUnauthorized: false } : undefined, max: 4 });
      console.log(`[DB] PostgreSQL 已连接`);
    } else if (this.name === 'mysql') {
      const url = process.env.DATABASE_URL;
      if (!url) throw new Error('DB_DRIVER=mysql 时必须设置 DATABASE_URL');
      const mysql = require('mysql2/promise');
      this.pool = await mysql.createPool(url);
      console.log(`[DB] MySQL 已连接`);
    } else {
      throw new Error(`不支持的 DB_DRIVER：${process.env.DB_DRIVER}（可选 sqlite / pgsql / mysql）`);
    }
    await this._createTables();
    return this;
  }

  _ph(i) { return this.name === 'pgsql' ? `$${i}` : '?'; }

  async _run(sql, params = []) {
    if (this.name === 'sqlite') {
      // node:sqlite 只接受 null / 数字 / 字符串 / BigInt / Buffer
      const clean = params.map((p) => (p === undefined ? null : p));
      return { rows: this.dbh.prepare(sql).all(...clean) };
    }
    const text = this.name === 'pgsql' ? sql : sql;
    if (this.name === 'pgsql') { const r = await this.pool.query(text, params); return { rows: r.rows }; }
    const [rows] = await this.pool.execute(text, params);
    return { rows: Array.isArray(rows) ? rows : [] };
  }

  async _exec(sql) {
    if (this.name === 'sqlite') { this.dbh.exec(sql); return; }
    if (this.name === 'pgsql') { await this.pool.query(sql); return; }
    await this.pool.query(sql);
  }

  async _createTables() {
    for (const [table, def] of Object.entries(TABLES)) {
      const cols = [];
      if (def.noId) cols.push(this.name === 'mysql' ? 'seq INT AUTO_INCREMENT PRIMARY KEY' : this.name === 'pgsql' ? 'seq BIGSERIAL' : 'seq INTEGER PRIMARY KEY AUTOINCREMENT');
      for (const spec of def.cols) {
        const [col, kind] = spec.split(':');
        if (def.noId && col === 'seq') continue;
        cols.push(`"${col}" ${Store.typeFor(kind || 'str', this.name)}`);
      }
      await this._exec(`CREATE TABLE IF NOT EXISTS "${table}" (${cols.join(', ')})`);
    }
    // 索引（logs/metrics 常见查询）
    try { await this._exec('CREATE INDEX IF NOT EXISTS idx_logs_time ON logs (time DESC)'); } catch { /* 部分引擎不支持 DESC 索引，忽略 */ }
    try { await this._exec('CREATE INDEX IF NOT EXISTS idx_metrics_scope ON metrics (scope)'); } catch { /* 忽略 */ }
    // 轻量迁移：为老库补齐后加的列（CREATE TABLE IF NOT EXISTS 不会改已有表）
    await this._addColumn('settings', 'auto_refresh_enabled', Store.typeFor('bool', this.name), '1');
    await this._addColumn('servers', 'collect', Store.typeFor('json', this.name));
  }

  /** 若列不存在则添加（SQLite/PG/MySQL 语法差异用 try 兜底）。 */
  async _addColumn(table, col, type, defaultLit) {
    try {
      await this._exec(`ALTER TABLE "${table}" ADD COLUMN "${col}" ${type}${defaultLit ? ` DEFAULT ${defaultLit}` : ''}`);
      console.log(`[DB] 已迁移：${table}.${col}`);
    } catch { /* 列已存在或语法差异，忽略 */ }
  }

  /* ------------------------- 读取整份数据 ------------------------- */
  /** 读回与 server.js 内存对象同构的 db：settings 为对象、metrics 为按 scope 分组、meta 折叠回对象。 */
  async load() {
    const raw = await this.loadAll();
    const metrics = {};
    for (const m of raw.metrics || []) {
      const scope = m.scope || 'fleet';
      (metrics[scope] = metrics[scope] || []).push({ time: m.time, cpu: m.cpu, memory: m.memory, disk: m.disk });
    }
    for (const key of Object.keys(metrics)) metrics[key].sort((a, b) => String(a.time).localeCompare(String(b.time)));
    const meta = {};
    for (const row of raw.app_meta || []) {
      let v = row.value;
      try { v = JSON.parse(v); } catch { /* 保持字符串 */ }
      meta[row.key] = v;
    }
    return {
      version: meta.version || 1,
      settings: Object.assign({}, DEFAULT_SETTINGS, raw.settings[0] || {}),
      servers: raw.servers, alerts: raw.alerts, monitors: raw.monitors, templates: raw.templates,
      rules: raw.rules, inspections: raw.inspections, backups: raw.backups, logs: raw.logs,
      llm_providers: raw.llm_providers || [],
      llm_skills: raw.llm_skills || [],
      metrics, meta, createdAt: meta.createdAt || null
    };
  }

  async loadAll() {
    const out = {};
    for (const [table, def] of Object.entries(TABLES)) {
      const order = def.order ? ` ORDER BY ${def.order}` : '';
      const { rows } = await this._run(`SELECT * FROM "${table}"${order}`);
      out[table] = rows.map((row) => this._rowToObject(table, row));
    }
    return out;
  }

  _rowToObject(table, row) {
    const def = TABLES[table];
    const obj = {};
    for (const spec of def.cols) {
      const [col, kind] = spec.split(':');
      let v = row[col];
      if (v === undefined) continue;
      if (kind === 'json') { try { v = JSON.parse(v); } catch { v = null; } }
      else if (kind === 'bool') v = (v === 1 || v === true || v === 't');
      else if (kind === 'num') v = v === null ? 0 : Number(v);
      obj[camel(col)] = v;
    }
    return obj;
  }

  _valueForCell(kind, v) {
    if (kind === 'json') return JSON.stringify(v ?? null);
    if (kind === 'bool') {
      const t = !!v;
      return this.name === 'pgsql' ? t : (t ? 1 : 0);
    }
    if (kind === 'num') return v === undefined || v === null || v === '' ? 0 : Number(v);
    if (v === undefined || v === null) return null;
    if (typeof v === 'object') return JSON.stringify(v);
    return v;
  }

  /* ------------------------- 写回整份数据 ------------------------- */
  /** 把内存对象全量写回。串行执行，失败只记录不抛出（避免拖垮请求处理）。 */
  saveAll(db) {
    this.queue = this.queue.then(() => this._saveAll(db)).catch((e) => { this.lastError = e.message; console.error('[DB] 写入失败：', e.message); });
    return this.queue;
  }

  async _saveAll(db) {
    const meta = Object.assign({ version: 1 }, db.meta || {});
    if (!meta.createdAt) meta.createdAt = db.createdAt || new Date().toISOString();
    const tables = { servers: db.servers, alerts: db.alerts, monitors: db.monitors, templates: db.templates, rules: db.rules, inspections: db.inspections, backups: db.backups, logs: db.logs, settings: [Object.assign({ id: 1 }, db.settings)], metrics: this._flattenMetrics(db.metrics), app_meta: Object.entries(meta).map(([key, value]) => ({ key, value: typeof value === 'string' ? value : JSON.stringify(value) })) };
    if (db.llm_providers) tables.llm_providers = db.llm_providers;
    if (db.llm_skills) tables.llm_skills = db.llm_skills;
    if (this.name === 'sqlite') {
      this.dbh.exec('BEGIN');
      try { for (const [t, rows] of Object.entries(tables)) await this._syncTable(t, rows); this.dbh.exec('COMMIT'); }
      catch (e) { this.dbh.exec('ROLLBACK'); throw e; }
      return;
    }
    // pg/mysql：无事务包裹的逐表同步（单进程写入场景足够）
    for (const [t, rows] of Object.entries(tables)) await this._syncTable(t, rows);
  }

  _flattenMetrics(metrics) {
    const rows = [];
    for (const [scope, points] of Object.entries(metrics || {})) {
      if (!Array.isArray(points)) continue;
      for (const p of points) rows.push({ scope, time: p.time, cpu: p.cpu, memory: p.memory, disk: p.disk });
    }
    return rows;
  }

  async _syncTable(table, rows) {
    const def = TABLES[table];
    rows = rows || [];
    if (def.noId) {
      // metrics 无业务主键：整体替换
      await this._exec(`DELETE FROM "${table}"`);
      if (!rows.length) return;
      const colNames = def.cols.map((s) => s.split(':')[0]);
      const kinds = def.cols.map((s) => (s.split(':')[1] || 'str'));
      for (const row of rows) {
        const values = colNames.map((c, i) => this._valueForCell(kinds[i], row[camel(c)]));
        const ph = colNames.map((_, i) => this._ph(i + 1)).join(', ');
        await this._run(`INSERT INTO "${table}" (${colNames.map((c) => `"${c}"`).join(', ')}) VALUES (${ph})`, values);
      }
      return;
    }
    const pk = def.pk;
    const { rows: existing } = await this._run(`SELECT "${pk}" AS pkval FROM "${table}"`);
    const have = new Set(existing.map((r) => r.pkval));
    const keep = new Set(rows.map((r) => r[camel(pk)] ?? r[pk]));
    // 删除已不存在的行
    for (const pkval of have) {
      if (!keep.has(pkval)) await this._run(`DELETE FROM "${table}" WHERE "${pk}" = ${this._ph(1)}`, [pkval]);
    }
    const insertCols = def.cols.map((s) => s.split(':')[0]);
    const kinds = def.cols.map((s) => (s.split(':')[1] || 'str'));
    for (const row of rows) {
      const values = insertCols.map((c, i) => this._valueForCell(kinds[i], row[camel(c)]));
      const ph = insertCols.map((_, i) => this._ph(i + 1)).join(', ');
      const pkVal = values[insertCols.indexOf(pk)];
      if (have.has(pkVal)) {
        const setClause = insertCols.filter((c) => c !== pk).map((c, i) => `"${c}" = ${this._ph(i + 1)}`).join(', ');
        const setValues = values.filter((_, i) => insertCols[i] !== pk);
        if (setClause) await this._run(`UPDATE "${table}" SET ${setClause} WHERE "${pk}" = ${this._ph(setValues.length + 1)}`, [...setValues, pkVal]);
      } else {
        await this._run(`INSERT INTO "${table}" (${insertCols.map((c) => `"${c}"`).join(', ')}) VALUES (${ph})`, values);
      }
    }
  }

  async close() {
    try { await this.queue; } catch { /* 忽略 */ }
    if (this.name === 'sqlite' && this.dbh) this.dbh.close();
    else if (this.pool) await this.pool.end();
  }
}

module.exports = { Store, TABLES, DEFAULT_SETTINGS, snake, camel, KEYMAP };
