'use strict';
/**
 * cluster-cache.js — 集群资源缓存与跨集群聚合（对应 Kuboard 的 cluster-cache）
 *
 * 目的：
 *   - 避免每次切换页面都直连 apiserver（慢且对集群压力大）
 *   - 支持跨集群统一搜索：一次查询所有已接入集群的资源
 *   - 缓存有 TTL，过期后台异步刷新，页面先返回旧数据（stale-while-revalidate）
 */
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_TTL = 60000;          // 缓存有效期（毫秒）
const DEFAULT_LIMIT = 100;          // 单集群取回上限

class ClusterCache {
  /**
   * @param {{DATA_DIR:string, ttl?:number, log?:Function}} opts
   */
  constructor(opts = {}) {
    this.dir = path.join(opts.DATA_DIR || '.', 'cluster-cache');
    this.ttl = Number(opts.ttl) || DEFAULT_TTL;
    this.log = opts.log || (() => { });
    this.entries = new Map();      // key -> { at, rows, meta, error }
    this.pending = new Map();      // key -> Promise（避免并发重复拉取）
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch { /* 忽略 */ }
  }

  file(key) {
    return path.join(this.dir, `${key.replace(/[^\w.-]/g, '_')}.json`);
  }

  /** 读取缓存（可能已过期） */
  read(key) {
    const e = this.entries.get(key);
    if (e) return e;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file(key), 'utf8'));
      const entry = { at: raw.at || 0, rows: raw.rows || [], meta: raw.meta || {}, error: '' };
      this.entries.set(key, entry);
      return entry;
    } catch { return null; }
  }

  write(key, rows, meta) {
    const entry = { at: Date.now(), rows, meta: meta || {}, error: '' };
    this.entries.set(key, entry);
    try { fs.writeFileSync(this.file(key), JSON.stringify(entry), 'utf8'); } catch { /* 忽略 */ }
    return entry;
  }

  /** 缓存是否新鲜 */
  fresh(key) {
    const e = this.entries.get(key);
    return !!e && (Date.now() - e.at) < this.ttl && !e.error;
  }

  /**
   * 取数据：命中新鲜缓存直接返回；否则触发刷新。
   * @param key 缓存键
   * @param loader 异步加载函数，返回 { rows, meta }
   * @param opts.wait true=等待刷新完成（首次加载/跨集群搜索需要拿到真实数据）
   * @param opts.forceWait true=即使有旧数据也等待（搜索需要完整结果）
   */
  async get(key, loader, opts = {}) {
    if (this.fresh(key)) return this.entries.get(key);
    const cached = this.read(key);
    if (!this.pending.has(key)) {
      const p = Promise.resolve()
        .then(loader)
        .then((data) => this.write(key, (data && data.rows) || [], data && data.meta))
        .catch((e) => {
          const prev = this.entries.get(key);
          // 失败不写入缓存条目（保留旧数据），下次请求会重新尝试，避免把故障缓存住
          if (prev) this.entries.set(key, { ...prev, error: e.message });
          else this.entries.set(key, { at: 0, rows: [], meta: {}, error: e.message });
          this.log('cluster-cache', `刷新 ${key} 失败：${e.message}`);
        })
        .finally(() => this.pending.delete(key));
      this.pending.set(key, p);
    }
    if (opts.wait) {
      // 有旧数据时不等（stale-while-revalidate），无数据时必须等，否则首次加载会拿到空列表
      const hasOld = cached && cached.rows && cached.rows.length;
      if (!hasOld || opts.forceWait) await this.pending.get(key);
      return this.entries.get(key) || cached || { at: 0, rows: [], meta: {}, error: '' };
    }
    return cached || { at: 0, rows: [], meta: {}, error: '', loading: true };
  }

  /** 强制刷新（用户点「立即同步」时用） */
  async refresh(key, loader) {
    this.pending.delete(key);
    const data = await Promise.resolve().then(loader);
    return this.write(key, (data && data.rows) || [], data && data.meta);
  }

  /** 清理某集群的全部缓存 */
  clearCluster(clusterId) {
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(`${clusterId}|`)) {
        this.entries.delete(key);
        try { fs.unlinkSync(this.file(key)); } catch { /* 忽略 */ }
      }
    }
  }

  /** 缓存统计（用于页面展示） */
  stats() {
    const out = [];
    for (const [key, e] of this.entries) {
      const [clusterId, ...rest] = key.split('|');
      out.push({
        clusterId, scope: rest.join('|'),
        rows: e.rows.length, at: e.at, age: Date.now() - e.at,
        stale: (Date.now() - e.at) >= this.ttl, error: e.error || ''
      });
    }
    return out;
  }
}

/** 跨集群搜索：并发查询所有集群，返回合并结果（带 clusterId 标记） */
async function searchAcrossClusters(cache, clusters, { query, kinds, namespace, limit = 50, loaderFor, timeoutMs = 15000 }) {
  const kw = String(query || '').trim().toLowerCase();
  const list = Array.isArray(kinds) && kinds.length ? kinds : ['deployments', 'pods', 'services'];
  const tasks = [];
  for (const c of clusters) {
    for (const kind of list) {
      const key = `${c.id}|${kind}`;
      tasks.push((async () => {
        // 超时保护：单个集群慢时不让整个搜索卡住
        const entry = await Promise.race([
          cache.get(key, () => loaderFor(c, kind, { namespace }), { wait: true, forceWait: true }),
          new Promise((resolve) => setTimeout(() => resolve({ rows: [], error: 'timeout' }), timeoutMs))
        ]);
        const rows = (entry.rows || []).filter((r) => {
          if (!kw) return true;
          return `${r.name} ${r.namespace || ''} ${(r.images || []).join(' ')} ${(r.labels && Object.entries(r.labels).map(([k, v]) => k + '=' + v).join(' ')) || ''}`
            .toLowerCase().includes(kw);
        });
        return rows.map((r) => ({ ...r, clusterId: c.id, clusterName: c.name, kind }));
      })());
    }
  }
  const results = (await Promise.all(tasks)).flat();
  return results.slice(0, limit);
}

module.exports = { ClusterCache, searchAcrossClusters, DEFAULT_TTL };
