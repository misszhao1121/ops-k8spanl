'use strict';
/**
 * store-llm.test.js — llm_providers 表持久化回环（sqlite 临时文件，零第三方依赖）
 * 背景：store.load() 曾遗漏 llm_providers 字段，导致重启后配置丢失。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../store.js');

test('llm_providers 持久化回环：saveAll → load 不丢配置', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-storellm-'));
  const store = new Store();
  await store.connect({ DATA_DIR: dir, DB_DRIVER: 'sqlite' });

  const db = {
    servers: [], alerts: [], monitors: [], templates: [], rules: [], inspections: [],
    backups: [], logs: [], metrics: [],
    settings: { appName: '观星', autoRefresh: 30, autoRefreshEnabled: true, company: '', globalThresholds: { cpu: 80, memory: 80, disk: 90 } },
    llm_providers: [
      { id: 'builtin', name: '观星本地规则', kind: 'builtin', api_key_encrypted: '', base_url: '', model: 'builtin', temperature: 0.7, timeout_sec: 30, is_active: true, created_at: '2026-12-14T00:00:00.000Z' },
      { id: 'llm_kimi', name: '大模型', kind: 'openai', api_key_encrypted: 'sk-test', base_url: 'https://api.moonshot.cn', model: 'kimi-k3.1-pro', temperature: 0.8, timeout_sec: 60, is_active: false, created_at: '2026-12-14T01:00:00.000Z' }
    ]
  };
  await store.saveAll(db);
  await store.queue; // 等待串行写队列落盘

  // 模拟重启：全新实例重新加载
  const store2 = new Store();
  await store2.connect({ DATA_DIR: dir, DB_DRIVER: 'sqlite' });
  const loaded = await store2.load();

  assert.ok(Array.isArray(loaded.llm_providers), 'load() 必须返回 llm_providers');
  assert.equal(loaded.llm_providers.length, 2, '两条配置都必须保留');
  const kimi = loaded.llm_providers.find((p) => p.id === 'llm_kimi');
  assert.ok(kimi, 'kimi 记录存在');
  assert.equal(kimi.kind, 'openai');
  assert.equal(kimi.base_url, 'https://api.moonshot.cn');
  assert.equal(kimi.model, 'kimi-k3.1-pro');
  assert.equal(kimi.api_key_encrypted, 'sk-test');
  const builtin = loaded.llm_providers.find((p) => p.id === 'builtin');
  assert.equal(builtin.is_active, true, 'is_active bool 回读正确');

  await store.close();
  await store2.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
