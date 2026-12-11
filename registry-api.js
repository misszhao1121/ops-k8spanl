'use strict';
/**
 * registry-api.js — 镜像仓库（Docker Registry v2）管理后端
 *
 * 路由（挂载在 /api/registry 下）：
 *   GET    /api/registry/registries              仓库连接列表
 *   POST   /api/registry/registries              新增连接
 *   PUT    /api/registry/registries/:id          修改连接
 *   DELETE /api/registry/registries/:id          删除连接
 *   POST   /api/registry/registries/:id/test     测试连接
 *   GET    /api/registry/registries/:id/repos    浏览仓库目录
 *   GET    /api/registry/registries/:id/tags?repo=  标签列表
 *   GET    /api/registry/registries/:id/manifest?repo=&tag=  镜像详情（manifest + 层）
 *   GET    /api/registry/registries/:id/pull?repo=&tag=      下载镜像（docker-archive）
 *   POST   /api/registry/registries/:id/push                 上传镜像（multipart 或 tar 流）
 *
 * 所有写操作需 confirm=true；凭据存储在服务端 data/registry-credentials.json（不进入 /api/state 与备份）。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { RegistryClient, RegistryError, parseImageRef, digestOf } = require('./registry-client.js');
const tar = require('./tar.js');

const MAX_UPLOAD = 2 * 1024 * 1024 * 1024;   // 2GB 上限（受内存约束，见下方流式处理）

function createRegistryRouter({ DATA_DIR, env, log, requireAuth, send, fail, readBody }) {
  const CRED_FILE = path.join(DATA_DIR, 'registry-credentials.json');
  const routes = [];
  const on = (method, pattern, handler) => routes.push({ method, pattern, handler });

  // ---------------- 凭据存储（独立文件，不进 /api/state） ----------------
  const readCreds = () => {
    try { return JSON.parse(fs.readFileSync(CRED_FILE, 'utf8')); } catch { return { registries: [] }; }
  };
  const writeCreds = (data) => {
    fs.mkdirSync(path.dirname(CRED_FILE), { recursive: true });
    fs.writeFileSync(CRED_FILE, JSON.stringify(data, null, 2), 'utf8');
    try { fs.chmodSync(CRED_FILE, 0o600); } catch { /* Windows 忽略 */ }
  };
  const listRegistries = () => {
    const data = readCreds();
    return (data.registries || []).map((r) => ({
      id: r.id, name: r.name, url: r.url, username: r.username || '', insecure: !!r.insecure,
      tlsInsecure: !!r.tlsInsecure, defaultRegistry: r.defaultRegistry || '', remark: r.remark || '',
      createdAt: r.createdAt
    }));
  };
  const findRegistry = (id) => (readCreds().registries || []).find((r) => r.id === id);
  const clientOf = (reg) => new RegistryClient({
    url: reg.url, username: reg.username, password: reg.password,
    insecure: reg.insecure, tlsInsecure: reg.tlsInsecure, timeout: Number(env.REGISTRY_TIMEOUT) || 30000
  });

  /** 统一的认证挑战处理：先请求一次，拿到 401 的 WWW-Authenticate 再换 token */
  const withAuth = async (client, fn) => {
    try {
      return await fn();
    } catch (e) {
      if (e && e.status === 401 && e.headers) { client.setChallenge(e.headers['www-authenticate']); }
      throw e;
    }
  };

  // ---------------- 仓库连接管理 ----------------
  on('GET', /^\/registries$/, async (req, res, url, m, ctx) => {
    return { registries: listRegistries() };
  });

  on('POST', /^\/registries$/, async (req, res, url, m, ctx) => {
    const o = await readBody(req);
    const name = String(o.name || '').trim();
    const rawUrl = String(o.url || '').trim();
    if (!name) return ctx.fail(res, 400, '请填写仓库名称');
    if (!rawUrl) return ctx.fail(res, 400, '请填写仓库地址');
    if (listRegistries().some((r) => r.name === name)) return ctx.fail(res, 409, '同名仓库连接已存在');
    const data = readCreds();
    const rec = {
      id: `reg_${crypto.randomBytes(6).toString('hex')}`,
      name, url: rawUrl.replace(/\/+$/, ''),
      username: String(o.username || ''), password: String(o.password || ''),
      insecure: !!o.insecure, tlsInsecure: !!o.tlsInsecure,
      defaultRegistry: String(o.defaultRegistry || ''), remark: String(o.remark || ''),
      createdAt: new Date().toISOString()
    };
    data.registries = data.registries || [];
    data.registries.push(rec);
    writeCreds(data);
    log('registry', `新增镜像仓库连接 ${name}（${rec.url}）`);
    return { ok: true, registry: { ...rec, password: undefined } };
  });

  on('PUT', /^\/registries\/([\w-]+)$/, async (req, res, url, m, ctx) => {
    const rec = findRegistry(m[1]);
    if (!rec) return ctx.fail(res, 404, '仓库连接不存在');
    const o = await readBody(req);
    const data = readCreds();
    const target = data.registries.find((r) => r.id === rec.id);
    if (o.name !== undefined) target.name = String(o.name).trim() || target.name;
    if (o.url !== undefined) target.url = String(o.url).trim().replace(/\/+$/, '') || target.url;
    if (o.username !== undefined) target.username = String(o.username);
    if (o.password !== undefined && o.password !== '') target.password = String(o.password);
    if (o.insecure !== undefined) target.insecure = !!o.insecure;
    if (o.tlsInsecure !== undefined) target.tlsInsecure = !!o.tlsInsecure;
    if (o.defaultRegistry !== undefined) target.defaultRegistry = String(o.defaultRegistry);
    if (o.remark !== undefined) target.remark = String(o.remark);
    writeCreds(data);
    log('registry', `修改镜像仓库连接 ${target.name}`);
    return { ok: true, registry: { ...target, password: undefined } };
  });

  on('DELETE', /^\/registries\/([\w-]+)$/, async (req, res, url, m, ctx) => {
    const rec = findRegistry(m[1]);
    if (!rec) return ctx.fail(res, 404, '仓库连接不存在');
    const data = readCreds();
    data.registries = (data.registries || []).filter((r) => r.id !== rec.id);
    writeCreds(data);
    log('registry', `删除镜像仓库连接 ${rec.name}`);
    return { ok: true };
  });

  on('POST', /^\/registries\/([\w-]+)\/test$/, async (req, res, url, m, ctx) => {
    const rec = findRegistry(m[1]);
    if (!rec) return ctx.fail(res, 404, '仓库连接不存在');
    const client = clientOf(rec);
    try {
      const ping = await client.ping();
      let repos = [];
      try { repos = (await client.catalog({ n: 20 })).repositories; } catch { /* 无权限时忽略 */ }
      log('registry', `测试镜像仓库连接 ${rec.name} 成功`);
      return { ok: true, ping, repositories: repos, repoCount: repos.length };
    } catch (e) {
      log('registry', `测试镜像仓库连接 ${rec.name} 失败：${e.message}`);
      return ctx.fail(res, e.status || 502, `连接失败：${e.message}`);
    }
  });

  // ---------------- 浏览 ----------------
  on('GET', /^\/registries\/([\w-]+)\/repos$/, async (req, res, url, m, ctx) => {
    const rec = findRegistry(m[1]);
    if (!rec) return ctx.fail(res, 404, '仓库连接不存在');
    const client = clientOf(rec);
    try {
      const data = await client.catalog({ n: Number(url.searchParams.get('n')) || 100, last: url.searchParams.get('last') || '' });
      return { registry: rec.name, repositories: data.repositories, next: data.next, listable: true };
    } catch (e) {
      // 常见于 Harbor 的 pull-only 机器人账号：没有 registry:catalog:* 权限。
      // 这不影响按仓库名读取标签/拉镜像，降级为「不可列举」而不是直接失败。
      if (e.status === 401 || e.status === 403) {
        return {
          registry: rec.name, repositories: [], next: '', listable: false,
          hint: '当前账号没有「列举仓库目录」权限（Harbor 的 pull-only 机器人常见）。可在下方直接输入仓库路径查看标签与下载镜像。'
        };
      }
      return ctx.fail(res, e.status || 502, `读取仓库列表失败：${e.message}`);
    }
  });

  /**
   * 关键字模糊搜索镜像。
   * 优先使用 Harbor Search API（/api/v2.0/search?q=），支持按名称模糊匹配并可带出标签；
   * 其它 Registry 实现（无 Search API）回退到 /v2/_catalog 本地过滤。
   */
  on('GET', /^\/registries\/([\w-]+)\/search$/, async (req, res, url, m, ctx) => {
    const rec = findRegistry(m[1]);
    if (!rec) return ctx.fail(res, 404, '仓库连接不存在');
    const q = String(url.searchParams.get('q') || '').trim();
    if (!q) return ctx.fail(res, 400, '请输入搜索关键字');
    const client = clientOf(rec);
    const limit = Math.min(200, Number(url.searchParams.get('limit')) || 50);
    const kw = q.toLowerCase();
    const results = [];
    const seen = new Set();

    // ① Harbor Search API：按关键字模糊匹配仓库名（需要账号有 catalog/search 权限）
    try {
      const search = await client.harborSearch(q, limit);
      for (const r of search.repositories) {
        if (!r.name || seen.has(r.name)) continue;
        seen.add(r.name);
        results.push({ name: r.name, project: r.project, tags: r.tags || [], pullCount: r.pullCount, artifactCount: r.artifactCount, from: 'search' });
      }
    } catch { /* 无 search 权限则走下面的候选来源 */ }

    // ② Harbor repositories 列表（按关键字本地过滤）——覆盖 search 未命中的情况
    if (results.length < limit) {
      try {
        const all = await client.harborRepositories(limit * 4);
        for (const r of all) {
          if (!r.name || seen.has(r.name)) continue;
          if (!String(r.name).toLowerCase().includes(kw)) continue;
          seen.add(r.name);
          results.push({ name: r.name, project: r.project || '', tags: [], pullCount: r.pullCount, artifactCount: r.artifactCount, from: 'list' });
        }
      } catch { /* 忽略 */ }
    }

    // ③ 补标签：只给前 N 个仓库取标签（每个仓库要单独换 scope token，较慢），
    //    其余返回仓库名，用户点「标签」时再按需加载。
    const LABEL_LIMIT = Math.min(12, results.length);
    const labeled = await Promise.all(results.slice(0, LABEL_LIMIT).map(async (r) => {
      if (r.tags && r.tags.length) return r;
      try {
        const t = await client.tags(r.name, { n: 50 });
        return { ...r, tags: (t.tags || []).map((x) => (typeof x === 'string' ? x : (x.name || ''))).filter(Boolean) };
      } catch { return r; }
    }));
    const rest = results.slice(LABEL_LIMIT).map((r) => ({ ...r, tags: r.tags || [] }));
    const finalList = [...labeled, ...rest];

    // ④ 关键字含 '/' 时按完整仓库路径直接尝试（覆盖「按仓库授权、不可列举」的项目）
    if (q.includes('/') && !seen.has(q)) {
      try {
        const t = await client.tags(q, { n: 50 });
        const tags = (t.tags || []).map((x) => (typeof x === 'string' ? x : (x.name || ''))).filter(Boolean);
        finalList.unshift({ name: q, project: q.split('/')[0], tags, pullCount: null, artifactCount: null, from: 'direct-path' });
      } catch { /* 不是合法路径则忽略 */ }
    }

    return { registry: rec.name, query: q, source: 'mixed', repositories: finalList, total: finalList.length };
  });

  on('GET', /^\/registries\/([\w-]+)\/tags$/, async (req, res, url, m, ctx) => {
    const rec = findRegistry(m[1]);
    if (!rec) return ctx.fail(res, 404, '仓库连接不存在');
    const repo = url.searchParams.get('repo');
    if (!repo) return ctx.fail(res, 400, '缺少 repo 参数');
    const client = clientOf(rec);
    try {
      const data = await client.tags(repo, { n: Number(url.searchParams.get('n')) || 100, last: url.searchParams.get('last') || '' });
      return { registry: rec.name, repo, tags: data.tags };
    } catch (e) { return ctx.fail(res, e.status || 502, `读取标签失败：${e.message}`); }
  });

  on('GET', /^\/registries\/([\w-]+)\/manifest$/, async (req, res, url, m, ctx) => {
    const rec = findRegistry(m[1]);
    if (!rec) return ctx.fail(res, 404, '仓库连接不存在');
    const repo = url.searchParams.get('repo');
    const ref = url.searchParams.get('tag') || url.searchParams.get('reference');
    if (!repo || !ref) return ctx.fail(res, 400, '缺少 repo / tag 参数');
    const client = clientOf(rec);
    try {
      const data = await client.manifest(repo, ref);
      const mf = data.manifest || {};
      const isList = Array.isArray(mf.manifests);
      const layers = (isList ? mf.manifests : (mf.layers || [])).map((l) => ({
        digest: l.digest, size: l.size, mediaType: l.mediaType,
        platform: l.platform ? `${l.platform.os || ''}/${l.platform.architecture || ''}${l.platform.variant ? '/' + l.platform.variant : ''}` : ''
      }));
      // 多架构：给出可选平台清单，供前端选择
      const platforms = isList
        ? mf.manifests.map((m) => ({
          digest: m.digest,
          platform: `${m.platform?.os || 'unknown'}/${m.platform?.architecture || 'unknown'}${m.platform?.variant ? '/' + m.platform.variant : ''}`,
          os: m.platform?.os || '', arch: m.platform?.architecture || '', variant: m.platform?.variant || ''
        }))
        : [];
      return {
        registry: rec.name, repo, reference: ref, mediaType: data.mediaType, digest: data.digest,
        isList, layers, platforms, raw: mf
      };
    } catch (e) { return ctx.fail(res, e.status || 502, `读取镜像信息失败：${e.message}`); }
  });

  // ---------------- 下载镜像（docker-archive） ----------------
  on('GET', /^\/registries\/([\w-]+)\/pull$/, async (req, res, url, m, ctx) => {
    const rec = findRegistry(m[1]);
    if (!rec) return ctx.fail(res, 404, '仓库连接不存在');
    const repo = url.searchParams.get('repo');
    const tag = url.searchParams.get('tag') || 'latest';
    if (!repo) return ctx.fail(res, 400, '缺少 repo 参数');
    const client = clientOf(rec);
    try {
      const mfRes = await client.manifest(repo, tag);
      const mf = mfRes.manifest || {};
      // 多架构（manifest list / OCI index）：按平台选择对应子 manifest
      let target = mf;
      let selectedPlatform = null;
      const platform = url.searchParams.get('platform') || '';
      if (Array.isArray(mf.manifests)) {
        const list = mf.manifests.map((m) => ({
          digest: m.digest,
          os: m.platform?.os || '',
          arch: m.platform?.architecture || '',
          variant: m.platform?.variant || '',
          platform: `${m.platform?.os || 'unknown'}/${m.platform?.architecture || 'unknown'}${m.platform?.variant ? '/' + m.platform.variant : ''}`
        }));
        if (!platform) {
          return ctx.fail(res, 400, `该镜像是多架构（manifest list），请指定平台。可选：${list.map((m) => m.platform).join('、')}`);
        }
        const want = platform.toLowerCase();
        const hit = list.find((m) => m.platform.toLowerCase() === want)
          || list.find((m) => `${m.os}/${m.arch}`.toLowerCase() === want)
          || list.find((m) => m.arch.toLowerCase() === want)
          || list.find((m) => m.os.toLowerCase() === want);
        if (!hit) {
          return ctx.fail(res, 400, `该镜像没有平台 ${platform}，可选：${list.map((m) => m.platform).join('、')}`);
        }
        const sub = await client.manifest(repo, hit.digest);
        target = sub.manifest || {};
        selectedPlatform = hit;
        log('registry', `多架构镜像 ${repo}:${tag} 选择平台 ${hit.platform}（digest ${hit.digest.slice(0, 19)}…）`);
      }
      const layers = target.layers || [];
      if (!layers.length) return ctx.fail(res, 400, 'manifest 中没有层信息');
      log('registry', `开始下载镜像 ${repo}:${tag}（${layers.length} 层${selectedPlatform ? '，平台 ' + selectedPlatform.platform : ''}）`);
      const layerBufs = [];
      for (const l of layers) {
        let buf = await client.blob(repo, l.digest);
        // Registry 的层是 gzip 压缩的 tar；docker save 的 layer.tar 必须是未压缩 tar
        if (tar.isGzip(buf)) {
          try { buf = tar.gunzip(buf); }
          catch { /* 解压失败则保留原样 */ }
        }
        layerBufs.push({ digest: l.digest, content: buf, compressed: tar.isGzip(buf) });
      }
      // 构造可被 docker load 识别的镜像配置
      const configDigest = (target.config && target.config.digest) || '';
      let imageConfig = null;
      if (configDigest) {
        try {
          const cfgBuf = await client.blob(repo, configDigest);
          imageConfig = JSON.parse(cfgBuf.toString('utf8'));
        } catch { /* 取不到配置则用兜底 */ }
      }
      if (!imageConfig) {
        imageConfig = { architecture: 'amd64', os: 'linux', config: {}, history: [] };
      }
      // rootfs.diff_ids 必须是各层「未压缩内容」的哈希（docker load 按此校验层完整性）；
      // 仓库 config 里给的是压缩层哈希，不能直接用。
      const diffIds = layerBufs.map((b) => digestOf(b.content));
      imageConfig = { ...imageConfig, rootfs: { type: 'layers', diff_ids: diffIds } };
      // 按所选平台修正架构标识（仓库里的 config 可能是通用镜像，需标注实际平台）
      if (selectedPlatform) {
        if (selectedPlatform.os) imageConfig.os = selectedPlatform.os;
        if (selectedPlatform.arch) imageConfig.architecture = selectedPlatform.arch;
        if (selectedPlatform.variant) imageConfig.variant = selectedPlatform.variant;
      }
      const archive = tar.buildDockerArchive({
        repoTags: [`${repo}:${tag}`],
        config: imageConfig,
        layers: layerBufs.map((b) => ({ digest: b.digest, content: b.content, diffId: digestOf(b.content) }))
      });      const filename = `${repo.replace(/[\\/]/g, '_')}-${tag}.tar`.replace(/"/g, '');
      res.writeHead(200, {
        'Content-Type': 'application/x-tar',
        'Content-Length': String(archive.length),
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
        'Cache-Control': 'no-store'
      });
      log('registry', `镜像 ${repo}:${tag} 下载完成（${(archive.length / 1048576).toFixed(1)} MB，docker load 可导入）`);
      return res.end(archive);
    } catch (e) { return ctx.fail(res, e.status || 502, `下载镜像失败：${e.message}`); }
  });

  // ---------------- 上传镜像 ----------------
  // 说明：镜像 tar 体积大，走独立二进制通道（Content-Type: application/octet-stream），
  // 元数据用 query string 传递（repo / tag / confirm / repoTags）。
  on('POST', /^\/registries\/([\w-]+)\/push$/, async (req, res, url, m, ctx) => {
    const rec = findRegistry(m[1]);
    if (!rec) return ctx.fail(res, 404, '仓库连接不存在');
    const q = url.searchParams;
    if (q.get('confirm') !== '1' && q.get('confirm') !== 'true') return ctx.fail(res, 409, '上传镜像会写入仓库，请勾选确认后重试');
    const repo = String(q.get('repo') || '').trim();
    const tag = String(q.get('tag') || 'latest').trim();
    if (!repo) return ctx.fail(res, 400, '缺少目标仓库 repo');
    const repoTagsRaw = String(q.get('repoTags') || '').split(',').map((s) => s.trim()).filter(Boolean);
    let payload;
    try {
      const { buffer } = await ctx.bodyBuffer(req, MAX_UPLOAD);
      payload = buffer;
    } catch (e) { return ctx.fail(res, 413, e.message); }
    if (!payload || !payload.length) return ctx.fail(res, 400, '缺少镜像内容');
    const client = clientOf(rec);
    try {
      const parsed = (() => {
        try { return tar.parseDockerArchive(payload); }
        catch (e) { const err = new Error(`不是有效的镜像归档：${e.message}`); err.status = 400; throw err; }
      })();
      const image = parsed.images[0];
      const useTags = repoTagsRaw.length ? repoTagsRaw : (image.repoTags.length ? image.repoTags : [`${repo}:${tag}`]);
      log('registry', `上传镜像到 ${repo}（${useTags.join(', ')}，${image.layers.length} 层）`);
      // 1) 推送各层 blob
      for (const layer of image.layers) {
        const digest = digestOf(layer.content);
        const head = await client.headBlob(repo, digest).catch(() => ({ exists: false }));
        if (head.exists) { log('registry', `层已存在，跳过：${digest.slice(0, 19)}`); continue; }
        await client.putBlob(repo, layer.content, digest);
      }
      // 2) 推送镜像配置
      const configBuf = Buffer.from(JSON.stringify(image.config));
      const configDigest = digestOf(configBuf);
      const headCfg = await client.headBlob(repo, configDigest).catch(() => ({ exists: false }));
      if (!headCfg.exists) await client.putBlob(repo, configBuf, configDigest);
      // 3) 组装并推送 manifest
      const manifest = {
        schemaVersion: 2,
        mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        config: { mediaType: 'application/vnd.docker.container.image.v1+json', size: configBuf.length, digest: configDigest },
        layers: image.layers.map((l) => ({
          mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip',
          size: l.content.length, digest: digestOf(l.content)
        }))
      };
      for (const t of useTags) {
        // manifest 的 reference 只能是纯 tag（不含仓库前缀）：team/api:v1 → v1
        const ref = t.includes(':') ? t.slice(t.lastIndexOf(':') + 1) : t;
        await client.putManifest(repo, ref, manifest, 'application/vnd.docker.distribution.manifest.v2+json');
      }
      log('registry', `镜像上传完成：${useTags.join(', ')}`);
      return { ok: true, repo, tags: useTags, layers: image.layers.length, configDigest };
    } catch (e) { return ctx.fail(res, e.status || 502, `上传镜像失败：${e.message}`); }
  });

  // ---------------- 入口 ----------------
  const handle = async function handleRegistry(req, res, url, ctx) {
    const sub = url.pathname.replace(/^\/api\/registry/, '') || '/';
    for (const route of routes) {
      if (route.method !== req.method) continue;
      const m = sub.match(route.pattern);
      if (!m) continue;
      try {
        const out = await route.handler(req, res, url, m, ctx);
        if (!res.headersSent && !res.writableEnded) ctx.send(res, 200, out === undefined ? { ok: true } : out);
      } catch (e) {
        console.error('[REGISTRY]', req.method, sub, e.message);
        if (!res.headersSent && !res.writableEnded) ctx.fail(res, e.status || 400, e.message || '镜像仓库接口异常');
      }
      return true;
    }
    return false;
  };
  handle.credentialFile = CRED_FILE;
  return handle;
}

module.exports = { createRegistryRouter };
