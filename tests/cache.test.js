'use strict';
/**
 * 集群缓存与跨集群搜索测试。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ClusterCache, searchAcrossClusters } = require('../cluster-cache.js');

function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gx-cache-')); }

test('缓存命中不重复调用 loader', async () => {
  const dir = tmpdir();
  const cache = new ClusterCache({ DATA_DIR: dir, ttl: 60000 });
  let calls = 0;
  const loader = async () => { calls++; return { rows: [{ name: 'a' }], meta: { info: { kind: 'Deployment' } } }; };
  const first = await cache.get('c1|deployments', loader);
  // 首次返回可能是空（后台刷新中），等刷新完成
  await new Promise((r) => setTimeout(r, 30));
  const second = await cache.get('c1|deployments', loader);
  const third = await cache.get('c1|deployments', loader);
  assert.equal(calls, 1, '缓存新鲜时不应重复加载');
  assert.equal(second.rows.length, 1);
  assert.equal(third.rows[0].name, 'a');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('缓存过期后触发后台刷新，并保留旧数据', async () => {
  const dir = tmpdir();
  const cache = new ClusterCache({ DATA_DIR: dir, ttl: 50 });
  let calls = 0;
  const loader = async () => { calls++; return { rows: [{ name: 'v' + calls }], meta: {} }; };
  await cache.get('c1|pods', loader);
  await new Promise((r) => setTimeout(r, 80));
  const stale = await cache.get('c1|pods', loader);   // 过期 → 返回旧数据并后台刷新
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(calls >= 2, '过期后应重新加载，实际 calls=' + calls);
  const fresh = await cache.get('c1|pods', loader);
  assert.ok(/^v\d+$/.test(fresh.rows[0].name), '应返回刷新后的数据');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('缓存可落盘并跨实例复用', async () => {
  const dir = tmpdir();
  const c1 = new ClusterCache({ DATA_DIR: dir, ttl: 60000 });
  await c1.refresh('c1|pods', async () => ({ rows: [{ name: 'persisted' }], meta: { x: 1 } }));
  assert.ok(fs.existsSync(path.join(dir, 'cluster-cache', 'c1_pods.json')));
  // 新实例读到磁盘缓存
  const c2 = new ClusterCache({ DATA_DIR: dir, ttl: 60000 });
  const entry = c2.read('c1|pods');
  assert.ok(entry);
  assert.equal(entry.rows[0].name, 'persisted');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('force refresh 立即返回新数据', async () => {
  const dir = tmpdir();
  const cache = new ClusterCache({ DATA_DIR: dir, ttl: 60000 });
  let n = 0;
  const loader = async () => ({ rows: [{ name: 'r' + (++n) }], meta: {} });
  await cache.refresh('c1|pods', loader);
  const again = await cache.refresh('c1|pods', loader);
  assert.equal(again.rows[0].name, 'r2');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('跨集群搜索合并多集群结果并带集群标识', async () => {
  const dir = tmpdir();
  const cache = new ClusterCache({ DATA_DIR: dir, ttl: 60000 });
  const clusters = [{ id: 'c1', name: '集群A' }, { id: 'c2', name: '集群B' }];
  const loaderFor = async (c, kind) => ({
    rows: [
      { name: `web-${c.id}`, namespace: 'prod', labels: { app: 'web' } },
      { name: `other-${c.id}`, namespace: 'dev', labels: { app: 'x' } }
    ],
    meta: {}
  });
  const results = await searchAcrossClusters(cache, clusters, { query: 'web', kinds: ['deployments'], limit: 50, loaderFor });
  assert.equal(results.length, 2, '两个集群各一个匹配');
  assert.ok(results.every((r) => r.clusterId));
  assert.ok(results.every((r) => r.clusterName));
  assert.ok(results.every((r) => r.name.includes('web')));
  // 关键字过滤生效
  const none = await searchAcrossClusters(cache, clusters, { query: 'zzz-not-exist', kinds: ['deployments'], limit: 50, loaderFor });
  assert.equal(none.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('清理某集群缓存不影响其它集群', async () => {
  const dir = tmpdir();
  const cache = new ClusterCache({ DATA_DIR: dir, ttl: 60000 });
  await cache.refresh('c1|pods', async () => ({ rows: [{ name: 'a' }], meta: {} }));
  await cache.refresh('c2|pods', async () => ({ rows: [{ name: 'b' }], meta: {} }));
  cache.clearCluster('c1');
  assert.equal(cache.read('c1|pods'), null);
  assert.ok(cache.read('c2|pods'));
  fs.rmSync(dir, { recursive: true, force: true });
});
