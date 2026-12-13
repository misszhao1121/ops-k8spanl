'use strict';
/**
 * 主机采集测试：SSH 探测 / Grafana 接入 / Zabbix 接入 / 采集源管理。
 * 用假 Grafana（/api/ds/query）与假 Zabbix（JSON-RPC）服务器验证。
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { freePort } = require('./free-port');
const { sshProbe, grafanaQuery, grafanaDatasources, zabbixHosts, zabbixMetrics, createCollectorStore } = require('../collector.js');
const { runCollection } = require('../collector-runner.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-collect-'));
let opsPort = 0, mockPort = 0, base = '', child = null;

/* ---------- 假 Grafana + 假 Zabbix（同一端口不同路径） ---------- */
const mock = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  let body = '';
  req.on('data', (c) => body += c);
  req.on('end', () => {
    // Grafana 数据源列表
    if (u.pathname === '/api/datasources') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify([{ uid: 'prom-uid', name: 'Prometheus', type: 'prometheus' }]));
    }
    // Grafana 统一查询
    if (u.pathname === '/api/ds/query') {
      let q = {};
      try { q = JSON.parse(body); } catch { /* 忽略 */ }
      const expr = (q.queries && q.queries[0] && q.queries[0].expr) || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        results: {
          A: {
            frame: {
              schema: { fields: [{ name: 'labels' }, { name: 'value' }] },
              data: {
                values: [
                  [{ __name__: 'cpu_usage', instance: '10.0.0.5:9100' }, { __name__: 'memory_usage', instance: '10.0.0.5:9100' }],
                  [42.5, 61.2]
                ]
              }
            }
          }
        }
      }));
    }
    // Zabbix JSON-RPC
    if (u.pathname === '/api_jsonrpc.php' || u.pathname === '/') {
      let req1 = {};
      try { req1 = JSON.parse(body); } catch { /* 忽略 */ }
      const respond = (result) => res.end(JSON.stringify({ jsonrpc: '2.0', result, id: req1.id || 1 }));
      if (req1.method === 'host.get') {
        return respond([
          { hostid: '101', host: 'zbx-host-1', name: 'zbx-host-1', status: '0', interfaces: [{ ip: '10.0.0.7', useip: '1', dns: '' }] },
          { hostid: '102', host: 'zbx-host-2', name: 'zbx-host-2', status: '0', interfaces: [{ ip: '10.0.0.8', useip: '1', dns: '' }] }
        ]);
      }
      if (req1.method === 'item.get') {
        return respond([
          { itemid: '1', key_: 'system.cpu.util', name: 'CPU', value_type: '3', hostid: '101', hosts: [{ hostid: '101', host: 'zbx-host-1', name: 'zbx-host-1' }] },
          { itemid: '2', key_: 'vm.memory.util', name: 'MEM', value_type: '3', hostid: '101', hosts: [{ hostid: '101', host: 'zbx-host-1', name: 'zbx-host-1' }] },
          { itemid: '3', key_: 'vfs.fs.size[/,pfree]', name: 'DISK', value_type: '3', hostid: '101', hosts: [{ hostid: '101', host: 'zbx-host-1', name: 'zbx-host-1' }] }
        ]);
      }
      if (req1.method === 'history.get') {
        const id = req1.params && req1.params.items && req1.params.items[0];
        const val = id === '1' ? 33.3 : id === '2' ? 55.5 : 70;   // 磁盘为 pfree（剩余 70% → 已用 30%）
        return respond([{ itemid: String(id), value: String(val), clock: String(Math.floor(Date.now() / 1000)) }]);
      }
      return respond({});
    }
    res.writeHead(404); res.end('{}');
  });
});

after(async () => {
  if (child) child.kill();
  if (mock.listening) mock.close();
  await new Promise((r) => setTimeout(r, 300));
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* 忽略 */ }
});

async function boot() {
  if (base) return;
  mockPort = await freePort();
  opsPort = await freePort();
  base = `http://127.0.0.1:${opsPort}`;
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(opsPort), DEMO_MODE: '1', DATA_DIR: tmp, MONITOR_ENABLED: '0', COLLECT_ENABLED: '0' },
    stdio: 'ignore'
  });
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(base + '/api/health'); if (r.ok) return; } catch { /* 等待 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('服务启动超时');
}
async function api(p, method = 'GET', data) {
  const opt = { method, headers: {} };
  if (data !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(data); }
  const r = await fetch(base + p, opt);
  const text = await r.text();
  let payload = null; try { payload = JSON.parse(text); } catch { /* 忽略 */ }
  return { status: r.status, payload, text };
}

/* ==================== 单元测试 ==================== */
test('采集源凭据独立存储，不含密码明文回传', async () => {
  await boot();
  const store = createCollectorStore(tmp);
  const rec = store.save({ kind: 'grafana', name: 'G', url: 'https://g.example.com', token: 'secret-token' });
  assert.ok(rec.id);
  const list = store.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].tokenSet, true);
  assert.equal(list[0].token, undefined, '列表不得回传 token 明文');
  // 凭据文件应独立于 store.json
  assert.ok(fs.existsSync(path.join(tmp, 'collector-credentials.json')));
});

test('SSH 探测：缺少地址时返回明确错误', async () => {
  const r = await sshProbe({ host: '' });
  assert.equal(r.ok, false);
  assert.match(r.error, /主机地址/);
});

test('Grafana 查询能解析出主机指标', async () => {
  await boot();
  const cfg = { url: `http://127.0.0.1:${mockPort}`, token: 'tk' };
  const rows = await grafanaQuery(cfg, { expr: 'up', hostLabel: 'instance' });
  assert.ok(rows.length >= 1, '应解析出指标');
  assert.equal(rows[0].host, '10.0.0.5:9100');
  assert.equal(rows[0].value, 42.5);
  const ds = await grafanaDatasources(cfg);
  assert.equal(ds[0].uid, 'prom-uid');
});

test('Zabbix 主机与指标可读取', async () => {
  await boot();
  const cfg = { url: `http://127.0.0.1:${mockPort}`, token: 'tk' };
  const hosts = await zabbixHosts(cfg, 'tk');
  assert.equal(hosts.length, 2);
  assert.equal(hosts[0].ip, '10.0.0.7');
  const rows = await zabbixMetrics(cfg, 'tk', ['101']);
  assert.ok(rows.length >= 3);
  assert.ok(rows.some((r) => r.key === 'system.cpu.util' && r.value === 33.3));
});

/* ==================== 接口测试 ==================== */
test('采集源 CRUD 与连通性测试', async () => {
  await boot();
  const before = (await api('/api/collect/sources')).payload.sources.length;

  const added = await api('/api/collect/sources', 'POST', { kind: 'grafana', name: '公司 Grafana', url: `http://127.0.0.1:${mockPort}`, token: 'tk', datasource: 'prom-uid' });
  assert.equal(added.status, 201, added.text);
  const id = added.payload.source.id;
  assert.equal(added.payload.source.token, undefined, '响应不得含 token');

  const list1 = await api('/api/collect/sources');
  assert.equal(list1.payload.sources.length, before + 1);
  assert.equal(list1.payload.sources.find((s) => s.id === id).tokenSet, true);

  const test = await api(`/api/collect/sources/${id}/test`, 'POST', {});
  assert.equal(test.status, 200, test.text);
  assert.equal(test.payload.kind, 'grafana');
  assert.equal(test.payload.datasources[0].uid, 'prom-uid');

  const ds = await api(`/api/collect/sources/grafana/datasources?id=${id}`);
  assert.equal(ds.status, 200);
  assert.equal(ds.payload.datasources.length, 1);

  const del = await api(`/api/collect/sources/${id}`, 'DELETE');
  assert.equal(del.status, 200);
  const list2 = await api('/api/collect/sources');
  assert.equal(list2.payload.sources.length, before);
});

test('主机可配置采集方式并触发采集', async () => {
  await boot();
  // 建一个 Grafana 采集源
  const src = await api('/api/collect/sources', 'POST', { kind: 'grafana', name: 'G', url: `http://127.0.0.1:${mockPort}`, token: 'tk', datasource: 'prom-uid' });
  const sourceId = src.payload.source.id;
  // 建主机并配置 grafana 采集
  const host = await api('/api/servers', 'POST', {
    name: 'grafana-host', ip: '10.0.0.5',
    collect: { mode: 'grafana', grafana: { sourceId, datasource: 'prom-uid', expr: 'up', hostLabel: 'instance' } }
  });
  assert.equal(host.status, 201, host.text);
  assert.equal(host.payload.collect.mode, 'grafana');
  assert.equal(host.payload.collect.grafana.sourceId, sourceId);
  // 立即执行一轮采集
  const run = await api('/api/collect/run', 'POST', {});
  assert.equal(run.status, 200, run.text);
  assert.ok(run.payload.updated >= 1, '应至少更新一台主机');
  // 指标应已写入
  const st = await api('/api/state');
  const s = st.payload.servers.find((x) => x.name === 'grafana-host');
  assert.ok(s, '主机应存在');
  assert.equal(s.cpu, 42.5, 'CPU 应来自 Grafana');
  assert.equal(s.memory, 61.2, '内存应来自 Grafana');
  assert.equal(s.status, 'online');
});

test('Zabbix 采集可写入主机指标（pfree 转换为已用百分比）', async () => {
  await boot();
  const src = await api('/api/collect/sources', 'POST', { kind: 'zabbix', name: 'Z', url: `http://127.0.0.1:${mockPort}`, token: 'tk' });
  const sourceId = src.payload.source.id;
  const host = await api('/api/servers', 'POST', {
    name: 'zbx-host', ip: '10.0.0.7',
    collect: { mode: 'zabbix', zabbix: { sourceId, hostid: '101' } }
  });
  assert.equal(host.status, 201, host.text);
  const run = await api('/api/collect/run', 'POST', {});
  assert.equal(run.status, 200, run.text);
  const st = await api('/api/state');
  const s = st.payload.servers.find((x) => x.name === 'zbx-host');
  assert.equal(s.cpu, 33.3);
  assert.equal(s.memory, 55.5);
  assert.equal(s.disk, 30, 'pfree 70% 应换算为已用 30%');
});

test('采集配置非法时回退为 agent 模式', async () => {
  await boot();
  const host = await api('/api/servers', 'POST', { name: 'fallback-host', ip: '10.0.0.99', collect: { mode: 'unknown-mode' } });
  assert.equal(host.status, 201);
  assert.equal(host.payload.collect.mode, 'agent', '非法模式应回退 agent');
});

test('主机采集配置可修改', async () => {
  await boot();
  const host = await api('/api/servers', 'POST', { name: 'cfg-host', ip: '10.0.0.98', collect: { mode: 'ssh', ssh: { host: '10.0.0.98', user: 'ops' } } });
  const id = host.payload.id;
  assert.equal(host.payload.collect.mode, 'ssh');
  assert.equal(host.payload.collect.ssh.user, 'ops');
  const patched = await api(`/api/servers/${id}`, 'PATCH', { collect: { mode: 'ssh', ssh: { host: '10.0.0.99', port: 2222, user: 'admin' } } });
  assert.equal(patched.status, 200);
  assert.equal(patched.payload.collect.ssh.port, 2222);
  assert.equal(patched.payload.collect.ssh.user, 'admin');
});

test('SSH 私钥：上传与粘贴均可保存，内容不回传', async () => {
  await boot();
  // 造一个格式合法的私钥内容（测试用，非真实密钥）
  const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\n' + Buffer.from('fake-key-material-for-test-only').toString('base64') + '\n-----END OPENSSH PRIVATE KEY-----';
  // 1) 粘贴内容
  const pasted = await api('/api/collect/keys', 'POST', { name: 'paste-key', content: pem });
  assert.equal(pasted.status, 201, pasted.text);
  assert.ok(pasted.payload.key.id);
  assert.ok(pasted.payload.key.fingerprint.startsWith('SHA256:'), '应返回指纹');
  assert.equal(pasted.payload.key.content, undefined, '响应不得回传私钥内容');
  const keyId = pasted.payload.key.id;

  // 2) 上传（base64）
  const uploaded = await api('/api/collect/keys', 'POST', { name: 'upload-key', base64: Buffer.from(pem).toString('base64') });
  assert.equal(uploaded.status, 201, uploaded.text);
  assert.notEqual(uploaded.payload.key.id, keyId);

  // 3) 列表：只含元信息
  const list = await api('/api/collect/keys');
  assert.equal(list.status, 200);
  assert.equal(list.payload.keys.length, 2);
  for (const k of list.payload.keys) {
    assert.equal(k.content, undefined, '列表不得含私钥内容');
    assert.ok(k.fingerprint);
  }

  // 4) 私钥应落盘到独立目录
  const keyDir = path.join(tmp, 'ssh-keys');
  assert.ok(fs.existsSync(keyDir), '应有私钥目录');
  const files = fs.readdirSync(keyDir);
  assert.equal(files.length, 2, '每个私钥一个文件');
  assert.ok(fs.readFileSync(path.join(keyDir, files[0]), 'utf8').includes('BEGIN OPENSSH PRIVATE KEY'));

  // 5) 非法内容应被拒绝
  const bad = await api('/api/collect/keys', 'POST', { name: 'bad', content: 'not-a-key' });
  assert.equal(bad.status, 400);
  assert.match(bad.payload.error, /私钥/);

  // 6) 删除
  const del = await api(`/api/collect/keys/${keyId}`, 'DELETE');
  assert.equal(del.status, 200);
  const list2 = await api('/api/collect/keys');
  assert.equal(list2.payload.keys.length, 1);
});

test('主机采集配置可引用已保存私钥（keyId），私钥内容不入库', async () => {
  await boot();
  const pem = '-----BEGIN RSA PRIVATE KEY-----\n' + Buffer.from('rsa-fake-material').toString('base64') + '\n-----END RSA PRIVATE KEY-----';
  const key = await api('/api/collect/keys', 'POST', { name: 'k1', content: pem });
  const keyId = key.payload.key.id;
  const host = await api('/api/servers', 'POST', {
    name: 'keyed-host', ip: '10.0.0.11',
    collect: { mode: 'ssh', ssh: { host: '10.0.0.11', user: 'ops', keyId } }
  });
  assert.equal(host.status, 201, host.text);
  assert.equal(host.payload.collect.ssh.keyId, keyId);
  assert.equal(host.payload.collect.ssh.keyContent, undefined, '主机记录不得含私钥内容');
  // 状态接口同样不得暴露内容
  const st = await api('/api/state');
  const s = st.payload.servers.find((x) => x.name === 'keyed-host');
  assert.equal(s.collect.ssh.keyId, keyId);
  assert.ok(!JSON.stringify(st.payload).includes('BEGIN RSA PRIVATE KEY'), '状态接口不得包含私钥内容');
});

test('引用私钥的 SSH 探测不会报「私钥缺失」', async () => {
  await boot();
  const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\n' + Buffer.from('probe-key').toString('base64') + '\n-----END OPENSSH PRIVATE KEY-----';
  const key = await api('/api/collect/keys', 'POST', { name: 'probe-key', content: pem });
  const s = await api('/api/servers', 'POST', { name: 'probe-host', ip: '10.0.0.12', collect: { mode: 'ssh', ssh: { host: '10.0.0.12', user: 'ops', keyId: key.payload.key.id } } });
  // 探测会失败（主机不可达），但不应说明缺少私钥
  const probe = await api(`/api/servers/${s.payload.id}/probe`, 'POST', {});
  assert.equal(probe.status, 502);
  assert.ok(!/私钥/.test(probe.payload.error || ''), '不应报私钥缺失错误：' + probe.payload.error);
});
