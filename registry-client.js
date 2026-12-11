'use strict';
/**
 * registry-client.js — 极简 Docker Registry v2 客户端（零第三方依赖）
 *
 * 能力：
 *   - 连接测试与版本协商（/v2/）
 *   - Bearer Token 认证（含 Token 服务换 token，支持 Basic 账号密码）
 *   - 仓库目录浏览（/_catalog、/<repo>/tags/list）
 *   - Manifest 读取（v2 / OCI，含 schema2 与 manifest list）
 *   - Blob 拉取（/blobs/<digest>）与上传（POST/PATCH/PUT 分块上传）
 *   - Manifest 推送（Docker v2 与 OCI）
 *
 * 说明：insecure 仓库使用 http 明文连接；自签证书通过 NODE_TLS_REJECT_UNAUTHORIZED 或
 * 平台级「跳过 TLS 校验」开关处理（本模块不改动全局 TLS 设置，由调用方决定）。
 */
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const MANIFEST_ACCEPT = [
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.v1+prettyjws'
].join(', ');

class RegistryError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'RegistryError';
    this.status = status || 0;
    this.body = body;
  }
}

/** 解析镜像地址：host[:port]/namespace/repo[:tag] */
function parseImageRef(ref, defaultRegistry = 'docker.io') {
  const raw = String(ref || '').trim();
  if (!raw) throw new RegistryError('镜像地址为空', 400);
  let registry = defaultRegistry;
  let remainder = raw;
  // 第一段含 '.' 或 ':' 或等于 localhost → 视为 registry
  const firstSlash = raw.indexOf('/');
  if (firstSlash > 0) {
    const head = raw.slice(0, firstSlash);
    if (head.includes('.') || head.includes(':') || head === 'localhost') {
      registry = head;
      remainder = raw.slice(firstSlash + 1);
    }
  }
  let repo = remainder;
  let tag = 'latest';
  let digest = '';
  const at = remainder.indexOf('@');
  if (at > 0) {
    digest = remainder.slice(at + 1);
    repo = remainder.slice(0, at);
  }
  const colon = repo.lastIndexOf(':');
  const slash = repo.lastIndexOf('/');
  if (colon > slash && colon > 0) {
    tag = repo.slice(colon + 1);
    repo = repo.slice(0, colon);
  }
  return { registry, repo, tag, digest, full: raw };
}

class RegistryClient {
  /**
   * @param {{url:string, username?:string, password?:string, insecure?:boolean, timeout?:number, tlsInsecure?:boolean}} opts
   */
  constructor(opts = {}) {
    const raw = String(opts.url || '').trim().replace(/\/+$/, '');
    if (!raw) throw new RegistryError('仓库地址为空', 400);
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    this.url = new URL(withScheme);
    this.host = this.url.host;
    this.username = opts.username || '';
    this.password = opts.password || '';
    this.insecure = !!opts.insecure;
    this.tlsInsecure = !!opts.tlsInsecure;
    this.timeout = Number(opts.timeout) || 30000;
    this.token = '';
    this.tokenExpires = 0;
    // 内存内 blob 上传会话：uploadId -> {repo, reference, offset}
    this.uploads = new Map();
  }

  get protocol() {
    if (this.url.protocol === 'http:') return 'http:';
    return this.insecure ? 'http:' : 'https:';
  }

  _agent() {
    return this.protocol === 'http:' ? http : https;
  }

  /** 跟随绝对 URL 的重定向链（用于跨主机/跨协议，如 Harbor → 对象存储）。 */
  _follow(loc, method, headers, body, stream, raw, retry, expect, redirect) {
    const isHttp = loc.protocol === 'http:';
    const agent2 = isHttp ? http : https;
    const opts = {
      method, hostname: loc.hostname, port: loc.port || (isHttp ? 80 : 443),
      path: loc.pathname + (loc.search || ''), headers, timeout: this.timeout,
      rejectUnauthorized: !this.tlsInsecure
    };
    if (isHttp) delete opts.rejectUnauthorized;
    return new Promise((resolve, reject) => {
      const req = agent2.request(opts, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (redirect >= 5) return reject(new RegistryError('重定向次数过多', 502));
          const loc2 = new URL(res.headers.location, loc.toString());
          const h2 = { ...headers };
          if (loc2.host !== loc.host) delete h2.Authorization;
          return resolve(this._follow(loc2, method, h2, body, stream, raw, retry, expect, redirect + 1));
        }
        if (stream) return resolve({ res, status: res.statusCode, headers: res.headers });
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          if (res.statusCode >= 400) return reject(new RegistryError(`${method} → ${res.statusCode} ${text.slice(0, 200)}`, res.statusCode, text));
          if (raw) return resolve({ status: res.statusCode, headers: res.headers, buffer: buf });
          let parsed = null;
          if (text) { try { parsed = JSON.parse(text); } catch { parsed = null; } }
          resolve({ status: res.statusCode, headers: res.headers, body: parsed, text, buffer: buf });
        });
      });
      req.on('timeout', () => req.destroy(new RegistryError(`请求超时（${this.timeout}ms）`, 0)));
      req.on('error', (e) => reject(e));
      if (body) req.write(body);
      req.end();
    });
  }

  /**
   * 底层请求；自动处理认证重试。
   * authScope 指定本次操作需要的授权范围（如 repository:xx:pull）。
   * Registry v2 的 token 按 scope 授权，因此不同 scope 需要分别取 token。
   */
  async request(method, path, { headers = {}, body = null, stream = false, raw = false, retry = true, expect = null, authScope = '', redirect = 0 } = {}) {
    // 若需要的 scope 与当前 token 不同，先换对应 scope 的 token
    if (authScope && this.token && this.tokenScope && this.tokenScope !== authScope) {
      await this._authenticate(401, authScope);
    }
    const url = `${this.protocol}//${this.host}${path}`;
    const doOnce = async (useToken) => {
      const finalHeaders = { 'User-Agent': 'guanxing-ops/1.0', ...headers };
      if (useToken && this.token) finalHeaders.Authorization = `Bearer ${this.token}`;
      else if (!useToken && this.username) {
        finalHeaders.Authorization = 'Basic ' + Buffer.from(`${this.username}:${this.password}`).toString('base64');
      }
      let payload = body;
      if (payload && !Buffer.isBuffer(payload) && typeof payload !== 'string') {
        payload = Buffer.from(JSON.stringify(payload));
        finalHeaders['Content-Type'] = finalHeaders['Content-Type'] || 'application/json';
      }
      const agent = this._agent();
      const opts = {
        method, hostname: this.url.hostname, port: this.url.port || (this.protocol === 'http:' ? 80 : 443),
        path: url.replace(`${this.protocol}//${this.host}`, ''), headers: finalHeaders,
        timeout: this.timeout, rejectUnauthorized: !this.tlsInsecure
      };
      if (this.protocol === 'http:') delete opts.rejectUnauthorized;
      return new Promise((resolve, reject) => {
        const req = agent.request(opts, (res) => {
          if (res.statusCode === 401 && res.headers['www-authenticate']) {
            // 记录挑战（Bearer realm/service/scope），供后续换取 token
            this.setChallenge(res.headers['www-authenticate']);
            res.resume();
            const err = new RegistryError(`${method} ${path} → 401 需要认证`, 401);
            err.challenge = res.headers['www-authenticate'];
            return reject(err);
          }
          // 30x 重定向：Harbor 等会把 blob 下载重定向到对象存储（必须跟随，否则拿到空内容）
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            if (redirect >= 5) return reject(new RegistryError(`重定向次数过多：${path}`, 502));
            const loc = new URL(res.headers.location, `${this.protocol}//${this.host}`);
            const nextHeaders = { ...headers };
            if (loc.host !== this.host) delete nextHeaders.Authorization;   // 不把凭据带到对象存储
            return this._follow(loc, method, nextHeaders, body, stream, raw, retry, expect, redirect + 1).then(resolve, reject);
          }
          if (stream) return resolve({ res, status: res.statusCode, headers: res.headers });
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            const text = buf.toString('utf8');
            if (res.statusCode >= 400) {
              const err = new RegistryError(`${method} ${path} → ${res.statusCode} ${text.slice(0, 300)}`, res.statusCode, text);
              return reject(err);
            }
            if (expect && res.statusCode !== expect) {
              return reject(new RegistryError(`${method} ${path} → 期望 ${expect}，实际 ${res.statusCode}`, res.statusCode, text));
            }
            if (raw) return resolve({ status: res.statusCode, headers: res.headers, buffer: buf });
            let parsed = null;
            if (text) { try { parsed = JSON.parse(text); } catch { parsed = null; } }
            resolve({ status: res.statusCode, headers: res.headers, body: parsed, text, buffer: buf });
          });
        });
        req.on('timeout', () => { req.destroy(new RegistryError(`请求超时（${this.timeout}ms）：${method} ${path}`, 0)); });
        req.on('error', (e) => reject(e));
        if (payload) req.write(payload);
        req.end();
      });
    };
    try {
      return await doOnce(true);
    } catch (e) {
      const status = e && e.status;
      // 401 → 用挑战换 token 重试一次（scope 用本次操作需要的范围）
      if (retry && status === 401) {
        this.token = '';
        await this._authenticate(status, authScope);
        return doOnce(true);
      }
      throw e;
    }
  }

  /**
   * 认证流程（Registry v2 标准）：
   *   1) 拿到 WWW-Authenticate: Bearer realm=...,service=...,scope=...
   *   2) 若带账号密码 → 携带 Basic 凭据请求 token 服务，拿到 Bearer token
   *      （部分仓库 token 服务也接受 Basic；Harbor 即如此）
   *   3) 无账号密码 → 直接匿名请求 token 服务（公开仓库）
   *   4) 若仓库只接受 Basic（挑战里没有 Bearer）→ 用 Basic 直接访问
   */
  async _authenticate(originalStatus, scope = '') {
    this.token = '';
    const challenge = this._challenge;
    if (!challenge || !challenge.realm) {
      // 没有 Bearer 挑战：尝试 Basic 直连
      if (this.username) {
        try {
          await this.request('GET', '/v2/', { retry: false });
          return;
        } catch (e) {
          if (e.status !== 401 && e.status !== 403) throw e;
        }
      }
      throw new RegistryError(
        this.username
          ? '仓库需要认证但无法获取 Bearer Token：请检查账号密码是否正确、是否具备仓库读权限'
          : '仓库需要认证：请在「仓库连接」中填写账号密码',
        originalStatus || 401
      );
    }
    const u = new URL(challenge.realm);
    const params = u.searchParams;
    if (challenge.service) params.set('service', challenge.service);
    // 优先用本次操作需要的 scope（如 repository:xx:pull），否则用挑战里的默认 scope
    const wanted = scope || challenge.scope;
    if (wanted) params.set('scope', wanted);
    const headers = { 'User-Agent': 'guanxing-ops/1.0' };
    if (this.username) {
      if (challenge.basic) {
        headers.Authorization = 'Basic ' + Buffer.from(`${this.username}:${this.password}`).toString('base64');
      } else {
        params.set('account', this.username);
        // 部分仓库（Harbor）要求带 Basic 头换取 token
        headers.Authorization = 'Basic ' + Buffer.from(`${this.username}:${this.password}`).toString('base64');
      }
    }
    const res = await this._rawGet(u, headers);
    let data;
    try { data = JSON.parse(res); } catch { throw new RegistryError('Token 服务返回了非 JSON 内容', 401); }
    this.token = data.token || data.access_token || '';
    if (!this.token) throw new RegistryError('Token 服务未返回 token（账号密码可能无效）', 401);
    this.tokenScope = wanted || '';
    this.tokenExpires = Date.now() + (Number(data.expires_in) || 300) * 1000;
  }

  /** 记录 WWW-Authenticate 挑战（由调用方在 401 响应里提供） */
  setChallenge(headerValue) {
    if (!headerValue) return;
    const m = /Bearer\s+(.+)/i.exec(headerValue);
    if (!m) return;
    const parts = {};
    for (const kv of m[1].split(',')) {
      const idx = kv.indexOf('=');
      if (idx > 0) parts[kv.slice(0, idx).trim()] = kv.slice(idx + 1).trim().replace(/^"|"$/g, '');
    }
    this._challenge = parts;
  }

  _rawGet(u, headers) {
    const agent = u.protocol === 'http:' ? http : https;
    return new Promise((resolve, reject) => {
      const req = agent.request({
        method: 'GET', hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: u.pathname + (u.search || ''), headers, timeout: this.timeout, rejectUnauthorized: !this.tlsInsecure
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 400) return reject(new RegistryError(`Token 服务返回 ${res.statusCode}: ${text.slice(0, 200)}`, res.statusCode, text));
          resolve(text);
        });
      });
      req.on('timeout', () => req.destroy(new RegistryError('Token 请求超时', 0)));
      req.on('error', reject);
      req.end();
    });
  }

  /** 连接测试：GET /v2/ */
  async ping() {
    try {
      const res = await this.request('GET', '/v2/', { retry: true, authScope: 'registry:catalog:*' });
      return { ok: true, status: res.status, version: res.headers['docker-distribution-api-version'] || '', text: (res.text || '').slice(0, 200) };
    } catch (e) {
      // 401 也算「仓库存在且要求认证」——连接是通的
      if (e.status === 401 || e.status === 403) return { ok: true, status: e.status, authRequired: true, version: '' };
      throw e;
    }
  }

  /**
   * Harbor 仓库列表：先列账号可见项目，再按项目取仓库（比直接列 repositories 覆盖更全）。
   * /api/v2.0/repositories 单次返回会漏掉部分项目，按 project_id 逐项目取能拿到全部可见仓库。
   */
  async harborRepositories(max = 3000) {
    const out = [];
    const seen = new Set();
    const push = (r) => {
      const name = r.name || '';
      if (!name || seen.has(name) || out.length >= max) return;
      seen.add(name);
      out.push({
        name, project: r.project_name || '',
        artifactCount: r.artifact_count ?? null, pullCount: r.pull_count ?? null,
        updateTime: r.update_time || ''
      });
    };
    // ① 直接列表（快速覆盖）
    try {
      const pageSize = 100;
      for (let page = 1; page <= Math.ceil(max / pageSize) + 2; page++) {
        const q = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
        const res = await this.request('GET', `/api/v2.0/repositories?${q}`, { authScope: 'registry:catalog:*' });
        const list = Array.isArray(res.body) ? res.body : [];
        if (!list.length) break;
        list.forEach(push);
        if (list.length < pageSize) break;
      }
    } catch { /* 忽略 */ }
    // ② 按项目补齐（覆盖直接列表漏掉的项目）
    try {
      const projects = [];
      for (let page = 1; page <= 20; page++) {
        const q = new URLSearchParams({ page: String(page), page_size: '100' });
        const res = await this.request('GET', `/api/v2.0/projects?${q}`, { authScope: 'registry:catalog:*' });
        const list = Array.isArray(res.body) ? res.body : [];
        if (!list.length) break;
        projects.push(...list);
        if (list.length < 100) break;
      }
      for (const p of projects) {
        try {
          const res = await this.request('GET', `/api/v2.0/repositories?project_id=${p.project_id}&page=1&page_size=100`, { authScope: 'registry:catalog:*' });
          if (Array.isArray(res.body)) res.body.forEach(push);
        } catch { /* 单个项目失败不影响整体 */ }
      }
    } catch { /* 忽略 */ }
    return out;
  }

  /**
   * Harbor Search API（/api/v2.0/search?q=）：按关键字模糊搜索仓库与镜像。
   * Harbor 特有接口；其它 Registry 返回 404（调用方回退到 catalog 过滤）。
   */
  async harborSearch(query, limit = 50) {
    const q = new URLSearchParams({ q: query, page: '1', page_size: String(limit), with_tag: 'true' });
    const res = await this.request('GET', `/api/v2.0/search?${q}`, { authScope: 'registry:catalog:*' });
    const body = res.body || {};
    const repos = (body.repository || []).map((r) => ({
      name: r.repository_name || r.name || '',
      project: r.project_name || '',
      pullCount: r.pull_count ?? null,
      artifactCount: r.artifact_count ?? null,
      tags: Array.isArray(r.tags) ? r.tags.map((t) => (typeof t === 'string' ? t : (t.name || ''))).filter(Boolean) : []
    })).filter((r) => r.name);
    const artifacts = (body.artifact || []).map((a) => ({
      repo: a.repository_name || '',
      tags: Array.isArray(a.tags) ? a.tags.map((t) => (typeof t === 'string' ? t : (t.name || ''))).filter(Boolean) : [],
      digest: a.digest || '',
      size: a.size ?? null,
      pushTime: a.push_time || ''
    }));
    return { repositories: repos, artifacts, total: Number(body.total || repos.length) };
  }

  /** 仓库列表（catalog），分页 */
  async catalog({ n = 100, last = '' } = {}) {
    const q = new URLSearchParams({ n: String(n) });
    if (last) q.set('last', last);
    const res = await this.request('GET', `/v2/_catalog?${q}`, { authScope: 'registry:catalog:*' });
    return { repositories: (res.body && res.body.repositories) || [], next: (res.body && res.body.body && res.body.body.next) || '' };
  }

  /** 某仓库的标签列表 */
  async tags(repo, { n = 100, last = '' } = {}) {
    const q = new URLSearchParams({ n: String(n) });
    if (last) q.set('last', last);
    const res = await this.request('GET', `/v2/${encodeRepo(repo)}/tags/list?${q}`, { authScope: `repository:${repo}:pull` });
    return { tags: (res.body && res.body.tags) || [], name: (res.body && res.body.name) || repo };
  }

  /** 读取 manifest（返回内容与 mediaType） */
  async manifest(repo, reference) {
    const res = await this.request('GET', `/v2/${encodeRepo(repo)}/manifests/${encodeURIComponent(reference)}`, {
      headers: { Accept: MANIFEST_ACCEPT }, raw: true, authScope: `repository:${repo}:pull`
    });
    const mt = res.headers['content-type'] || '';
    let parsed = null;
    try { parsed = JSON.parse(res.buffer.toString('utf8')); } catch { /* 非 JSON */ }
    return { manifest: parsed, mediaType: mt, digest: res.headers['docker-content-digest'] || '', raw: res.buffer };
  }

  /** 拉取 blob 到流 */
  async blobStream(repo, digest) {
    const { res } = await this.request('GET', `/v2/${encodeRepo(repo)}/blobs/${digest}`, { stream: true, headers: { Accept: 'application/octet-stream' }, authScope: `repository:${repo}:pull` });
    return res;
  }

  /** 拉取 blob 到 Buffer（带大小上限） */
  async blob(repo, digest, maxBytes = 0) {
    const { res } = await this.request('GET', `/v2/${encodeRepo(repo)}/blobs/${digest}`, { stream: true, headers: { Accept: 'application/octet-stream' }, authScope: `repository:${repo}:pull` });
    const chunks = [];
    let total = 0;
    for await (const chunk of res) {
      total += chunk.length;
      if (maxBytes && total > maxBytes) { res.destroy(); throw new RegistryError(`blob 超过上限 ${maxBytes} 字节`, 413); }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  /** 查询 blob 是否存在（HEAD） */
  async headBlob(repo, digest) {
    try {
      const res = await this.request('HEAD', `/v2/${encodeRepo(repo)}/blobs/${digest}`, { expect: 200, authScope: `repository:${repo}:pull,push` });
      return { exists: true, size: Number(res.headers['content-length'] || 0) };
    } catch (e) {
      if (e.status === 404) return { exists: false, size: 0 };
      throw e;
    }
  }

  /** 开始一次 blob 上传（monolithic 或分块） */
  async startUpload(repo) {
    const res = await this.request('POST', `/v2/${encodeRepo(repo)}/blobs/uploads/`, { headers: { 'Content-Length': '0' }, authScope: `repository:${repo}:push` });
    const location = res.headers.location || res.headers['location'];
    if (!location) throw new RegistryError('仓库未返回上传会话地址（Location 头缺失）', res.status);
    this.uploads.set(location, { repo, offset: 0 });
    return { location, status: res.status };
  }

  /** 上传 blob 数据（分块 PUT，兼容 monolithic 与 chunked） */
  async putBlob(repo, data, digest) {
    // 优先 monolithic（直接带 digest 的 POST）
    try {
      const res = await this.request('POST', `/v2/${encodeRepo(repo)}/blobs/uploads/?digest=${encodeURIComponent(digest)}`, {
        headers: { 'Content-Length': String(data.length), 'Content-Type': 'application/octet-stream' }, body: data, authScope: `repository:${repo}:push`
      });
      return { ok: true, digest: res.headers['docker-content-digest'] || digest, monolithic: true };
    } catch (e) {
      if (e.status !== 202 && e.status !== 404) throw e;
    }
    // 分块上传
    const { location } = await this.startUpload(repo);
    const CHUNK = 4 * 1024 * 1024;
    let offset = 0;
    while (offset < data.length) {
      const slice = data.subarray(offset, Math.min(offset + CHUNK, data.length));
      const isLast = offset + slice.length >= data.length;
      const url = new URL(location, `${this.protocol}//${this.host}`);
      const q = new URLSearchParams();
      if (isLast) q.set('digest', digest);
      const p = `${url.pathname}${q.toString() ? '?' + q.toString() : ''}`;
      const res = await this.request('PATCH', p, {
        headers: { 'Content-Length': String(slice.length), 'Content-Type': 'application/octet-stream', 'Content-Range': `${offset}-${offset + slice.length - 1}` }, body: slice, authScope: `repository:${repo}:push`
      });
      offset += slice.length;
      if (res.headers.location) this.uploads.set(res.headers.location, { repo, offset });
    }
    // 收尾（若最后一块不是 PATCH 完成则补 PUT）
    const cur = this.uploads.get(location);
    if (cur && cur.offset < data.length) {
      const url = new URL(location, `${this.protocol}//${this.host}`);
      const q = new URLSearchParams({ digest });
      await this.request('PUT', `${url.pathname}?${q.toString()}`, {
        headers: { 'Content-Length': String(data.length - cur.offset), 'Content-Type': 'application/octet-stream' }, body: data.subarray(cur.offset), authScope: `repository:${repo}:push`
      });
    }
    return { ok: true, digest, monolithic: false };
  }

  /** 推送 manifest */
  async putManifest(repo, reference, manifest, mediaType) {
    const body = Buffer.isBuffer(manifest) ? manifest : Buffer.from(JSON.stringify(manifest));
    const res = await this.request('PUT', `/v2/${encodeRepo(repo)}/manifests/${encodeURIComponent(reference)}`, {
      headers: { 'Content-Type': mediaType || 'application/vnd.docker.distribution.manifest.v2+json', 'Content-Length': String(body.length) }, body, authScope: `repository:${repo}:push`
    });
    return { ok: true, digest: res.headers['docker-content-digest'] || '', status: res.status };
  }

  /** 删除 tag（部分仓库不支持） */
  async deleteManifest(repo, digest) {
    const res = await this.request('DELETE', `/v2/${encodeRepo(repo)}/manifests/${encodeURIComponent(digest)}`, {});
    return { ok: true, status: res.status };
  }
}

/** 仓库路径编码：保留 /，其余转义 */
function encodeRepo(repo) {
  return String(repo).split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

/** 计算 blob digest（sha256:hex） */
function digestOf(buf) {
  return 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex');
}

module.exports = { RegistryClient, RegistryError, parseImageRef, encodeRepo, digestOf, MANIFEST_ACCEPT };
