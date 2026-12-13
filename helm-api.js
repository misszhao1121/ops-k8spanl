'use strict';
/**
 * helm-api.js — Helm Chart 仓库与应用管理路由
 *
 * 路由（挂载在 /api/helm 下）：
 *   GET    /repos                       仓库列表
 *   POST   /repos                       添加仓库
 *   DELETE /repos/:id                   删除仓库
 *   POST   /repos/:id/sync              同步 index（拉取 Chart 列表）
 *   GET    /charts                      搜索所有仓库的 Chart（跨仓库关键字）
 *   GET    /charts/:repoId/:name/:version 读取 Chart 详情（values 与模板）
 *   POST   /install                     安装/升级应用（生成清单并 apply）
 *   GET    /apps                        已安装应用
 *   DELETE /apps/:id                    卸载应用（删除清单资源）
 */
const crypto = require('node:crypto');
const { createHelmStore, fetchIndex, fetchChartFiles, renderTemplate, mergeValues, parseValuesYaml } = require('./helm.js');

function createHelmRouter({ DATA_DIR, env, log, requireAuth, send, fail, readBody }) {
  const store = createHelmStore(DATA_DIR);

  const clean = (v, n = 120) => String(v === undefined || v === null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n);
  const nowIso = () => new Date().toISOString();

  const routes = [];
  const on = (method, pattern, handler) => routes.push({ method, pattern, handler });

  /* ---------------- 仓库 ---------------- */
  on('GET', /^\/repos$/, async () => ({ repos: store.listRepos() }));

  on('POST', /^\/repos$/, async (req, res) => {
    const o = await readBody(req);
    const name = clean(o.name, 80);
    const url = clean(o.url, 300);
    if (!name) return fail(res, 400, '请填写仓库名称');
    if (!/^https?:\/\//i.test(url)) return fail(res, 400, '仓库地址需以 http:// 或 https:// 开头');
    if (store.listRepos().some((r) => r.url === url)) return fail(res, 409, '该仓库地址已存在');
    const rec = store.saveRepo({
      id: `helm_${crypto.randomBytes(5).toString('hex')}`,
      name, url, username: clean(o.username, 80),
      password: o.password ? String(o.password) : '',
      chartCount: 0, lastSyncAt: '', lastError: ''
    });
    log('helm', `添加 Chart 仓库：${name}（${url}）`, 'helm');
    return send(res, 201, { ok: true, repo: { id: rec.id, name: rec.name, url: rec.url } });
  });

  on('DELETE', /^\/repos\/([\w-]+)$/, async (req, res, url, m) => {
    const repo = store.findRepo(m[1]);
    if (!repo) return fail(res, 404, '仓库不存在');
    store.removeRepo(m[1]);
    log('helm', `删除 Chart 仓库：${repo.name}`, 'helm');
    return send(res, 200, { ok: true });
  });

  on('POST', /^\/repos\/([\w-]+)\/sync$/, async (req, res, url, m) => {
    const repo = store.findRepo(m[1]);
    if (!repo) return fail(res, 404, '仓库不存在');
    try {
      const idx = await fetchIndex(repo);
      store.saveRepo({ ...repo, chartCount: idx.count, lastSyncAt: nowIso(), lastError: '' });
      log('helm', `同步 Chart 仓库 ${repo.name}：${idx.count} 个 Chart`, 'helm');
      return send(res, 200, { ok: true, count: idx.count, syncedAt: nowIso() });
    } catch (e) {
      store.saveRepo({ ...repo, lastError: clean(e.message, 200), lastSyncAt: repo.lastSyncAt });
      return fail(res, 502, `同步失败：${e.message}`);
    }
  });

  /* ---------------- Chart 搜索 ---------------- */
  on('GET', /^\/charts$/, async (req, res, url, m, { query }) => {
    const q = clean(query.get('q'), 120).toLowerCase();
    const repoId = clean(query.get('repo'), 60);
    const repos = store.listRepos();
    const targets = repoId ? repos.filter((r) => r.id === repoId) : repos;
    const out = [];
    const errors = [];
    for (const repo of targets) {
      const raw = store.findRepo(repo.id);
      if (!raw) continue;
      try {
        const idx = await fetchIndex(raw);
        for (const c of idx.charts) {
          if (q && !(`${c.name} ${c.description} ${(c.keywords || []).join(' ')}`.toLowerCase().includes(q))) continue;
          out.push({ ...c, repoId: repo.id, repoName: repo.name });
        }
      } catch (e) { errors.push(`${repo.name}: ${clean(e.message, 120)}`); }
    }
    out.sort((a, b) => String(b.version).localeCompare(String(a.version), undefined, { numeric: true }) || a.name.localeCompare(b.name));
    return { charts: out, total: out.length, errors };
  });

  on('GET', /^\/charts\/([\w-]+)\/([^/]+)\/([^/]+)$/, async (req, res, url, m) => {
    const repo = store.findRepo(m[1]);
    if (!repo) return fail(res, 404, '仓库不存在');
    const chartName = decodeURIComponent(m[2]);
    const version = decodeURIComponent(m[3]);
    try {
      const idx = await fetchIndex(repo);
      const entry = idx.charts.find((c) => c.name === chartName && c.version === version)
        || idx.charts.find((c) => c.name === chartName);
      if (!entry) return fail(res, 404, 'Chart 不存在');
      const files = await fetchChartFiles(repo, entry.name, entry.version, (entry.urls || [])[0]);
      const valuesRaw = files['values.yaml'] ? files['values.yaml'].toString('utf8') : '';
      const chartYaml = files['Chart.yaml'] ? files['Chart.yaml'].toString('utf8') : '';
      const templates = Object.keys(files).filter((f) => f.startsWith('templates/') && /\.(ya?ml)$/i.test(f));
      return {
        chart: { ...entry, repoId: repo.id, repoName: repo.name },
        values: parseValuesYaml(valuesRaw),
        chartYaml,
        templates: templates.map((t) => ({ name: t, size: files[t].length }))
      };
    } catch (e) { return fail(res, 502, `读取 Chart 失败：${e.message}`); }
  });

  /* ---------------- 安装 / 卸载 ---------------- */
  on('GET', /^\/apps$/, async () => ({ apps: store.listApps() }));

  on('POST', /^\/install$/, async (req, res) => {
    const o = await readBody(req);
    const repoId = clean(o.repoId, 60);
    const chartName = clean(o.chartName, 120);
    const version = clean(o.version, 60);
    const releaseName = clean(o.releaseName, 60);
    const namespace = clean(o.namespace, 120) || 'default';
    if (!repoId || !chartName) return fail(res, 400, '请选择 Chart');
    if (!releaseName) return fail(res, 400, '请填写应用名称（Release Name）');
    if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(releaseName)) {
      return fail(res, 400, '应用名称需为小写字母、数字与短横线');
    }
    const repo = store.findRepo(repoId);
    if (!repo) return fail(res, 404, '仓库不存在');
    let files, entry;
    try {
      const idx = await fetchIndex(repo);
      entry = idx.charts.find((c) => c.name === chartName && (!version || c.version === version)) || idx.charts.find((c) => c.name === chartName);
      if (!entry) return fail(res, 404, 'Chart 不存在');
      files = await fetchChartFiles(repo, entry.name, entry.version, (entry.urls || [])[0]);
    } catch (e) { return fail(res, 502, `下载 Chart 失败：${e.message}`); }
    const baseValues = files['values.yaml'] ? parseValuesYaml(files['values.yaml'].toString('utf8')) : {};
    const values = mergeValues(baseValues, o.values && typeof o.values === 'object' ? o.values : {});
    const builtins = {
      Name: releaseName,
      Version: entry.version,
      AppVersion: entry.appVersion || '',
      Namespace: namespace
    };
    // 渲染 templates
    const manifests = [];
    for (const [name, data] of Object.entries(files)) {
      if (!name.startsWith('templates/')) continue;
      if (!/\.(ya?ml)$/i.test(name)) continue;
      const text = data.toString('utf8');
      const rendered = renderTemplate(text, values, builtins);
      // 拆分多文档 YAML
      for (const doc of rendered.split(/^---\s*$/m)) {
        const trimmed = doc.trim();
        if (!trimmed) continue;
        if (/^#/i.test(trimmed) && !/^kind:/im.test(trimmed)) continue;
        if (!/^kind:/im.test(trimmed)) continue;   // 只保留有 kind 的清单
        manifests.push({ file: name, yaml: trimmed });
      }
    }
    if (!manifests.length) {
      return fail(res, 400, '该 Chart 未渲染出可用的 K8s 清单（模板可能使用了平台不支持的语法）');
    }
    const app = {
      id: `app_${crypto.randomBytes(6).toString('hex')}`,
      releaseName, chartName: entry.name, chartVersion: entry.version,
      repoId, repoName: repo.name, namespace,
      values, manifests: manifests.map((m) => ({ file: m.file, yaml: m.yaml })),
      createdAt: nowIso(), updatedAt: nowIso(), status: 'installed'
    };
    store.saveApp(app);
    log('helm', `安装应用 ${releaseName}（${entry.name} ${entry.version}）到命名空间 ${namespace}`, 'helm');
    return send(res, 201, { ok: true, app: { ...app, manifests: manifests.length }, manifests });
  });

  on('DELETE', /^\/apps\/([\w-]+)$/, async (req, res, url, m) => {
    const app = store.findApp(m[1]);
    if (!app) return fail(res, 404, '应用不存在');
    store.removeApp(m[1]);
    log('helm', `卸载应用 ${app.releaseName}（命名空间 ${app.namespace}）`, 'helm');
    return send(res, 200, { ok: true, message: `已从平台记录中移除 ${app.releaseName}（如需删除集群资源，请使用「清单部署」逐项删除）` });
  });

  /* ---------------- 分发 ---------------- */
  return async function handleHelm(req, res, url) {
    const method = req.method;
    const pathname = typeof url === 'string' ? url : (url && url.pathname) || '';
    const m = pathname.match(/^\/api\/helm\/(.+)$/);
    if (!m) return false;
    const sub = '/' + m[1];   // 补回前导斜杠，与路由正则（^/repos$ 等）匹配
    for (const r of routes) {
      const mm = sub.match(r.pattern);
      if (!mm) continue;
      if (r.method !== method) continue;
      const query = new URL(url, 'http://x').searchParams;
      try {
        const result = await r.handler(req, res, url, mm, { query });
        if (res.writableEnded) return true;
        return send(res, 200, result === undefined ? { ok: true } : result);
      } catch (e) {
        if (!res.writableEnded) fail(res, e.status || 500, e.message);
        return true;
      }
    }
    return false;
  };
}

module.exports = { createHelmRouter };
