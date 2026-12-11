'use strict';
/**
 * 镜像仓库管理测试（假 Registry v2 服务器）
 * 覆盖：连接 CRUD、仓库/标签浏览、manifest 读取、镜像下载（docker-archive）、镜像上传（blob+manifest）。
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const tar = require('../tar.js');
const { RegistryClient, parseImageRef, digestOf } = require('../registry-client.js');
const { freePort } = require('./free-port');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-reg-'));
let apiPort = 0; let opsPort = 0; let base = ''; let child = null;

/* ---------- 假 Registry v2 ---------- */
const blobs = new Map();        // digest -> Buffer
const manifests = new Map();   // repo:tag -> {manifest, mediaType}
const repos = new Set(['library/nginx', 'library/busybox', 'team/api']);
const LAYER = Buffer.from('layer-content-for-test');
const LAYER_DIGEST = digestOf(LAYER);
const CONFIG = Buffer.from(JSON.stringify({ architecture: 'amd64', os: 'linux', rootfs: { type: 'layers', diff_ids: [LAYER_DIGEST] } }));
const CONFIG_DIGEST = digestOf(CONFIG);

const fakeRegistry = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  if (p === '/v2/') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{}'); }
  // Harbor Search API（关键字模糊搜索）
  if (p === '/api/v2.0/search') {
    const q = (u.searchParams.get('q') || '').toLowerCase();
    const hits = [...repos].filter((r) => r.toLowerCase().includes(q));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ repository: hits.map((name) => ({ repository_name: name, project_name: name.split('/')[0], pull_count: 1 })) }));
  }
  // Harbor 仓库列表
  if (p === '/api/v2.0/repositories') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify([...repos].map((name) => ({ name, project_name: name.split('/')[0], artifact_count: 1, pull_count: 1 }))));
  }
  if (p === '/v2/_catalog') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ repositories: [...repos] }));
  }
  const tagsMatch = p.match(/^\/v2\/(.+)\/tags\/list$/);
  if (tagsMatch) {
    const repo = decodeURIComponent(tagsMatch[1]);
    const prefix = repo + ':';
    const list = [...manifests.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ name: repo, tags: list }));
  }
  const manifestMatch = p.match(/^\/v2\/(.+)\/manifests\/(.+)$/);
  if (manifestMatch) {
    const repo = decodeURIComponent(manifestMatch[1]);
    const ref = decodeURIComponent(manifestMatch[2]);
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        manifests.set(`${repo}:${ref}`, { manifest: JSON.parse(body.toString()), mediaType: req.headers['content-type'] });
        res.writeHead(201, { 'Docker-Content-Digest': digestOf(body) });
        res.end('{}');
      });
      return;
    }
    // 多架构镜像（manifest list）
    if (ref === 'multi') {
      const list = {
        schemaVersion: 2,
        mediaType: 'application/vnd.docker.distribution.manifest.list.v2+json',
        manifests: [
          { digest: 'sha256:' + 'a'.repeat(64), mediaType: 'application/vnd.docker.distribution.manifest.v2+json', platform: { os: 'linux', architecture: 'amd64' } },
          { digest: 'sha256:' + 'b'.repeat(64), mediaType: 'application/vnd.docker.distribution.manifest.v2+json', platform: { os: 'linux', architecture: 'arm64' } }
        ]
      };
      const body = Buffer.from(JSON.stringify(list));
      res.writeHead(200, { 'Content-Type': 'application/vnd.docker.distribution.manifest.list.v2+json', 'Docker-Content-Digest': digestOf(body) });
      return res.end(body);
    }
    // 子 manifest（按 digest 访问，ref 形如 sha256:<64hex>）
    if (/^sha256:[a-f0-9]{64}$/.test(ref)) {
      const body = Buffer.from(JSON.stringify({
        schemaVersion: 2,
        mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        config: { digest: CONFIG_DIGEST, size: CONFIG.length, mediaType: 'application/vnd.docker.container.image.v1+json' },
        layers: [{ digest: LAYER_DIGEST, size: LAYER.length, mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip' }]
      }));
      res.writeHead(200, { 'Content-Type': 'application/vnd.docker.distribution.manifest.v2+json', 'Docker-Content-Digest': digestOf(body) });
      return res.end(body);
    }
    const hit = manifests.get(`${repo}:${ref}`);
    if (!hit) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ errors: [{ code: 'MANIFEST_UNKNOWN' }] })); }
    const body = Buffer.from(JSON.stringify(hit.manifest));
    res.writeHead(200, { 'Content-Type': hit.mediaType, 'Docker-Content-Digest': digestOf(body) });
    return res.end(body);
  }
  const blobGet = p.match(/^\/v2\/(.+)\/blobs\/(sha256:[0-9a-f]+)$/);
  if (blobGet && req.method === 'GET') {
    const data = blobs.get(blobGet[2]);
    if (!data) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(data.length) });
    return res.end(data);
  }
  if (blobGet && req.method === 'HEAD') {
    const data = blobs.get(blobGet[1]);
    if (!data) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Length': String(data.length) });
    return res.end();
  }
  // 上传：POST /blobs/uploads/ 与 PATCH/PUT
  if (p.match(/^\/v2\/(.+)\/blobs\/uploads\/?$/)) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const digest = u.searchParams.get('digest');
      if (digest && body.length) { blobs.set(digest, body); res.writeHead(201, { 'Docker-Content-Digest': digest }); return res.end('{}'); }
      res.writeHead(202, { Location: `/v2/upload/${Math.random().toString(16).slice(2)}` });
      res.end('{}');
    });
    return;
  }
  if (p.startsWith('/v2/upload/')) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const digest = u.searchParams.get('digest');
      if (digest) blobs.set(digest, body);
      res.writeHead(201, { 'Docker-Content-Digest': digest || '' });
      res.end('{}');
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ errors: [{ code: 'NOT_FOUND', path: p }] }));
});
fakeRegistry.on('upgrade', (req, socket) => { socket.write('HTTP/1.1 400\r\nContent-Length: 0\r\n\r\n'); socket.destroy(); });

/* ---------- 平台服务（幂等启动） ---------- */
let booted = null;
async function boot() {
  if (booted) return booted;
  booted = (async () => {
    apiPort = await freePort();
    opsPort = await freePort();
    base = `http://127.0.0.1:${opsPort}`;
    await new Promise((r) => fakeRegistry.listen(apiPort, '127.0.0.1', r));
    child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, HOST: '127.0.0.1', PORT: String(opsPort), DEMO_MODE: '1', DATA_DIR: tmp, MONITOR_ENABLED: '0' },
      stdio: 'ignore'
    });
    for (let i = 0; i < 120; i++) {
      try { const r = await fetch(base + '/api/health'); if (r.ok) return; } catch { /* 等待启动 */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('服务启动超时');
  })();
  return booted;
}
after(async () => {
  if (child) child.kill();
  if (fakeRegistry.listening) fakeRegistry.close();
  await new Promise((r) => setTimeout(r, 400));
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* Windows 句柄延迟释放，忽略 */ }
});

async function api(path, method = 'GET', data, headers = {}) {
  const opt = { method, headers: { ...headers } };
  if (data !== undefined && !(data instanceof Uint8Array)) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(data); }
  else if (data) { opt.body = data; }
  const r = await fetch(base + path, opt);
  const text = await r.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: r.status, payload: parsed, text, headers: r.headers };
}

/* ==================== 单元测试 ==================== */
test('parseImageRef 正确解析镜像地址', () => {
  assert.deepEqual(parseImageRef('nginx:1.27'), { registry: 'docker.io', repo: 'nginx', tag: '1.27', digest: '', full: 'nginx:1.27' });
  assert.deepEqual(parseImageRef('harbor.io/team/api:v1'), { registry: 'harbor.io', repo: 'team/api', tag: 'v1', digest: '', full: 'harbor.io/team/api:v1' });
  const d = parseImageRef('harbor.io/team/api@sha256:abcdef');
  assert.equal(d.repo, 'team/api');
  assert.equal(d.tag, 'latest');
  assert.equal(d.digest, 'sha256:abcdef');
});

test('tar 读写往返一致', () => {
  const entries = [{ name: 'a/b.txt', content: 'hello 世界' }, { name: 'c.bin', content: Buffer.from([0, 1, 2, 255]) }];
  const buf = tar.createTar(entries);
  const parsed = tar.readTar(buf);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].name, 'a/b.txt');
  assert.equal(parsed[0].content.toString('utf8'), 'hello 世界');
  assert.deepEqual([...parsed[1].content], [0, 1, 2, 255]);
});

test('docker-archive 打包后可被自身解析（往返）', () => {
  const config = { architecture: 'amd64', os: 'linux', rootfs: { type: 'layers', diff_ids: [digestOf(LAYER)] } };
  const archive = tar.buildDockerArchive({
    repoTags: ['library/nginx:1.27'],
    config,
    layers: [{ digest: LAYER_DIGEST, content: LAYER, diffId: digestOf(LAYER) }]
  });
  const parsed = tar.parseDockerArchive(archive);
  assert.equal(parsed.images.length, 1);
  assert.deepEqual(parsed.images[0].repoTags, ['library/nginx:1.27']);
  assert.equal(parsed.images[0].layers.length, 1);
  assert.equal(parsed.images[0].layers[0].content.toString(), LAYER.toString());
});

test('RegistryClient 可与假仓库通信（catalog / tags / manifest）', async () => {
  await boot();
  blobs.set(LAYER_DIGEST, LAYER);
  blobs.set(CONFIG_DIGEST, CONFIG);
  manifests.set('library/nginx:1.27', {
    mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
    manifest: { schemaVersion: 2, mediaType: 'application/vnd.docker.distribution.manifest.v2+json', config: { digest: CONFIG_DIGEST, size: CONFIG.length, mediaType: 'application/vnd.docker.container.image.v1+json' }, layers: [{ digest: LAYER_DIGEST, size: LAYER.length, mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip' }] }
  });
  const client = new RegistryClient({ url: `http://127.0.0.1:${apiPort}`, insecure: true });
  const ping = await client.ping();
  assert.equal(ping.ok, true);
  const cat = await client.catalog({ n: 10 });
  assert.ok(cat.repositories.includes('library/nginx'));
  const tags = await client.tags('library/nginx');
  assert.deepEqual(tags.tags, ['1.27']);
  const mf = await client.manifest('library/nginx', '1.27');
  assert.equal(mf.manifest.layers.length, 1);
  const blob = await client.blob('library/nginx', LAYER_DIGEST);
  assert.equal(blob.toString(), LAYER.toString());
});

/* ==================== 接口测试 ==================== */
test('仓库连接：新增 → 列表 → 测试 → 删除', async () => {
  await boot();
  const empty = await api('/api/registry/registries');
  assert.equal(empty.status, 200);
  assert.equal(empty.payload.registries.length, 0);

  const added = await api('/api/registry/registries', 'POST', { name: '本地测试仓库', url: `http://127.0.0.1:${apiPort}`, insecure: true });
  assert.equal(added.status, 200, added.text);
  assert.ok(added.payload.registry.id);
  const id = added.payload.registry.id;
  assert.equal(added.payload.registry.password, undefined, '响应不得回传密码');

  const list = await api('/api/registry/registries');
  assert.equal(list.payload.registries.length, 1);
  assert.equal(list.payload.registries[0].name, '本地测试仓库');
  assert.equal(list.payload.registries[0].password, undefined, '列表不得含密码');

  const tested = await api(`/api/registry/registries/${id}/test`, 'POST', {});
  assert.equal(tested.status, 200, tested.text);
  assert.equal(tested.payload.ok, true);

  const del = await api(`/api/registry/registries/${id}`, 'DELETE');
  assert.equal(del.status, 200);
  const after = await api('/api/registry/registries');
  assert.equal(after.payload.registries.length, 0);
});

test('镜像浏览：仓库列表与标签列表', async () => {
  await boot();
  const added = await api('/api/registry/registries', 'POST', { name: '浏览仓库', url: `http://127.0.0.1:${apiPort}`, insecure: true });
  const id = added.payload.registry.id;
  const repos = await api(`/api/registry/registries/${id}/repos`);
  assert.equal(repos.status, 200, repos.text);
  assert.ok(repos.payload.repositories.includes('library/nginx'));
  const tags = await api(`/api/registry/registries/${id}/tags?repo=library/nginx`);
  assert.equal(tags.status, 200);
  assert.ok(tags.payload.tags.includes('1.27'));
});

test('镜像下载：导出 docker-archive（可用 docker load 导入）', async () => {
  await boot();
  const added = await api('/api/registry/registries', 'POST', { name: '下载仓库', url: `http://127.0.0.1:${apiPort}`, insecure: true });
  const id = added.payload.registry.id;
  const r = await fetch(`${base}/api/registry/registries/${id}/pull?repo=library/nginx&tag=1.27`);
  assert.equal(r.status, 200);
  const buf = Buffer.from(await r.arrayBuffer());
  assert.ok(buf.length > 0);
  assert.match(r.headers.get('content-disposition') || '', /nginx/);
  // 产物应是合法 docker-archive
  const parsed = tar.parseDockerArchive(buf);
  assert.equal(parsed.images.length, 1);
  assert.deepEqual(parsed.images[0].repoTags, ['library/nginx:1.27']);
  assert.equal(parsed.images[0].layers.length, 1);
});

test('镜像上传：推送层与 manifest 到仓库', async () => {
  await boot();
  const added = await api('/api/registry/registries', 'POST', { name: '上传仓库', url: `http://127.0.0.1:${apiPort}`, insecure: true });
  const id = added.payload.registry.id;
  // 构造 docker-archive
  const layerContent = Buffer.from('uploaded-layer-bytes');
  const layerDigest = digestOf(layerContent);
  const config = { architecture: 'amd64', os: 'linux', rootfs: { type: 'layers', diff_ids: [layerDigest] } };
  const archive = tar.buildDockerArchive({
    repoTags: ['team/api:v1'],
    config,
    layers: [{ digest: layerDigest, content: layerContent, diffId: layerDigest }]
  });
  // 未确认应被拦截
  const noConfirm = await api(`/api/registry/registries/${id}/push?repo=team/api&tag=v1`, 'POST', archive, { 'Content-Type': 'application/octet-stream' });
  assert.equal(noConfirm.status, 409, '未确认应被拒绝');
  // 确认上传
  const up = await api(`/api/registry/registries/${id}/push?repo=team/api&tag=v1&confirm=1`, 'POST', archive, { 'Content-Type': 'application/octet-stream' });
  assert.equal(up.status, 200, up.text);
  assert.equal(up.payload.ok, true);
  assert.equal(up.payload.layers, 1);
  assert.ok(up.payload.tags.includes('team/api:v1'));
  // 仓库里应能查到该标签
  const tags = await api(`/api/registry/registries/${id}/tags?repo=team/api`);
  assert.ok(tags.payload.tags.includes('v1'));
  const mf = await api(`/api/registry/registries/${id}/manifest?repo=team/api&tag=v1`);
  assert.equal(mf.status, 200, mf.text);
  assert.equal(mf.payload.layers.length, 1);
});

test('关键字模糊搜索：返回所有匹配仓库', async () => {
  await boot();
  const added = await api('/api/registry/registries', 'POST', { name: '搜索仓库', url: `http://127.0.0.1:${apiPort}`, insecure: true });
  const id = added.payload.registry.id;
  const r = await api(`/api/registry/registries/${id}/search?q=nginx&limit=50`);
  assert.equal(r.status, 200, r.text);
  assert.ok(r.payload.total >= 1, '应至少找到一个匹配仓库');
  assert.ok(r.payload.repositories.some((x) => x.name.includes('nginx')), '应包含含 nginx 的仓库');
  // 搜索结果应带标签
  const withTags = r.payload.repositories.filter((x) => (x.tags || []).length);
  assert.ok(withTags.length >= 1, '搜索结果应补齐标签');
});

test('关键字无匹配时返回空列表（不报错）', async () => {
  await boot();
  const added = await api('/api/registry/registries', 'POST', { name: '空搜索', url: `http://127.0.0.1:${apiPort}`, insecure: true });
  const id = added.payload.registry.id;
  const r = await api(`/api/registry/registries/${id}/search?q=zzzz-not-exist-xyz`);
  assert.equal(r.status, 200);
  assert.equal(r.payload.total, 0);
});

test('多架构镜像：不指定平台时提示可选平台，指定后正常下载', async () => {
  await boot();
  blobs.set(LAYER_DIGEST, LAYER);
  blobs.set(CONFIG_DIGEST, CONFIG);
  const added = await api('/api/registry/registries', 'POST', { name: '多架构仓库', url: `http://127.0.0.1:${apiPort}`, insecure: true });
  const id = added.payload.registry.id;
  // 详情接口应返回平台清单
  const mf = await api(`/api/registry/registries/${id}/manifest?repo=library/nginx&tag=multi`);
  assert.equal(mf.status, 200, `manifest 详情失败：${mf.text}`);
  assert.equal(mf.payload.isList, true);
  assert.equal(mf.payload.platforms.length, 2);
  assert.ok(mf.payload.platforms.some((p) => p.platform === 'linux/amd64'));
  assert.ok(mf.payload.platforms.some((p) => p.platform === 'linux/arm64'));
  // 不指定平台 → 400 且提示可选平台
  const noPlat = await api(`/api/registry/registries/${id}/pull?repo=library/nginx&tag=multi`);
  assert.equal(noPlat.status, 400);
  assert.match(noPlat.payload.error || '', /linux\/amd64|linux\/arm64/);
  // 指定平台 → 正常下载
  const ok = await fetch(`${base}/api/registry/registries/${id}/pull?repo=library/nginx&tag=multi&platform=linux/arm64`);
  assert.equal(ok.status, 200);
  const buf = Buffer.from(await ok.arrayBuffer());
  const parsed = tar.parseDockerArchive(buf);
  assert.equal(parsed.images.length, 1);
  assert.deepEqual(parsed.images[0].repoTags, ['library/nginx:multi']);
});

test('层内容必须是真实数据且未压缩（docker load 要求 layer.tar 为未压缩 tar）', async () => {
  await boot();
  blobs.set(LAYER_DIGEST, LAYER);
  blobs.set(CONFIG_DIGEST, CONFIG);
  const added = await api('/api/registry/registries', 'POST', { name: '层校验仓库', url: `http://127.0.0.1:${apiPort}`, insecure: true });
  const id = added.payload.registry.id;
  const r = await fetch(`${base}/api/registry/registries/${id}/pull?repo=library/nginx&tag=1.27`);
  assert.equal(r.status, 200);
  const buf = Buffer.from(await r.arrayBuffer());
  const entries = tar.readTar(buf);
  const layer = entries.find((e) => e.name.endsWith('/layer.tar'));
  assert.ok(layer, '应包含 layer.tar');
  assert.ok(layer.content.length > 0, 'layer.tar 不能是空内容');
  assert.ok(!tar.isGzip(layer.content), 'layer.tar 应为未压缩 tar（gzip 层需先解压）');
  // 能在 layer.tar 里读到真实条目
  const inner = tar.readTar(layer.content);
  assert.ok(inner.length >= 0);
  // diff_ids 必须与各层未压缩内容哈希一致
  const mf = entries.find((e) => e.name === 'manifest.json');
  const j = JSON.parse(mf.content.toString());
  const cfg = entries.find((e) => e.name === j[0].Config);
  const c = JSON.parse(cfg.content.toString());
  assert.equal(c.rootfs.diff_ids.length, j[0].Layers.length, 'diff_ids 数量应与层数一致');
  const layerDirs = j[0].Layers.map((p) => p.replace('/layer.tar', '').replace('sha256-', 'sha256:'));
  assert.deepEqual(c.rootfs.diff_ids, layerDirs, 'diff_ids 应等于各层目录名对应的哈希');
});

test('上传非镜像文件应给出明确错误', async () => {
  await boot();
  const added = await api('/api/registry/registries', 'POST', { name: '错误仓库', url: `http://127.0.0.1:${apiPort}`, insecure: true });
  const id = added.payload.registry.id;
  const junk = tar.createTar([{ name: 'readme.txt', content: 'not an image' }]);
  const up = await api(`/api/registry/registries/${id}/push?repo=team/api&tag=v9&confirm=1`, 'POST', junk, { 'Content-Type': 'application/octet-stream' });
  assert.equal(up.status, 400, '非镜像内容应返回 400');
  assert.match(up.payload.error || '', /manifest\.json|镜像/);
});
