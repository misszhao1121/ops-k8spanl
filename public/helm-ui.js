'use strict';
/**
 * helm-ui.js — Helm 应用市场（Chart 仓库浏览与安装）
 *
 * 页面：
 *   helm-market  应用市场：浏览 Chart 仓库、搜索、安装
 *   helm-apps    已安装应用
 */
const HELM = { state: { repos: [], charts: [], apps: [], q: '', repoId: '', tab: 'market', detail: null } };
window.HELM = HELM;

const helmApi = (path, method = 'GET', data) => api('/helm' + path, method, data);

/* ============================ 应用市场 ============================ */
async function helmMarketPage() {
  let repos = [];
  let error = '';
  try { const d = await helmApi('/repos'); repos = d.repos || []; HELM.state.repos = repos; }
  catch (e) { error = e.message; }
  let charts = [], chartErrors = [];
  if (repos.length) {
    try {
      const d = await helmApi(`/charts?q=${encodeURIComponent(HELM.state.q)}&repo=${encodeURIComponent(HELM.state.repoId)}`);
      charts = d.charts || []; chartErrors = d.errors || [];
      HELM.state.charts = charts;
    } catch (e) { error = error || e.message; }
  }
  const repoOptions = [{ id: '', name: '全部仓库' }, ...repos.map((r) => ({ id: r.id, name: r.name }))];
  const rows = charts.map((c) => `<tr>
    <td class="name-col"><b>${h(c.name)}</b><div class="k8s-sub">${h(c.description || '').slice(0, 60)}</div></td>
    <td>${h(c.repoName)}</td>
    <td>${h(c.version)}</td>
    <td>${h(c.appVersion || '—')}</td>
    <td>${(c.keywords || []).slice(0, 4).map((k) => chip(h(k))).join('') || '—'}</td>
    <td>${c.deprecated ? chip('已弃用', 'amber') : ''}</td>
    <td><div class="inline-actions">
      <button class="button small" data-action="helm-chart-detail" data-repo="${h(c.repoId)}" data-name="${h(c.name)}" data-version="${h(c.version)}">详情</button>
      <button class="button small primary" data-action="helm-install" data-repo="${h(c.repoId)}" data-name="${h(c.name)}" data-version="${h(c.version)}">安装</button>
    </div></td></tr>`).join('');
  return `<div class="toolbar"><div class="toolbar-left">
      <input class="input search" id="helm-q" placeholder="搜索 Chart：名称 / 描述 / 关键字" value="${h(HELM.state.q)}" style="min-width:260px"/>
      <select class="select" id="helm-repo"><option value="">全部仓库</option>${repoOptions.slice(1).map((r) => `<option value="${h(r.id)}" ${HELM.state.repoId === r.id ? 'selected' : ''}>${h(r.name)}</option>`).join('')}</select>
      <button class="button small primary" data-action="helm-search">搜索</button>
    </div>
    <div class="toolbar-right"><button class="button" data-action="helm-repo-add">${I('plus')} 添加仓库</button>
      <button class="button" data-action="helm-repo-manage">${I('settings')} 管理仓库</button>
      <button class="button" data-action="helm-repo-sync">${I('refresh')} 同步全部</button></div></div>
    ${error ? `<div class="mode-bar">${I('alert')} ${h(error)}</div>` : ''}
    ${chartErrors && chartErrors.length ? `<div class="mode-bar">${I('alert')} 部分仓库同步失败：${h(chartErrors.join('；'))}</div>` : ''}
    ${!repos.length ? `<div class="panel"><div class="empty">还没有添加 Chart 仓库。点击「添加仓库」填入 Helm 仓库地址（如 https://charts.bitnami.com/bitnami）即可浏览应用。</div></div>` : `
    <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>Chart</th><th>仓库</th><th>版本</th><th>App 版本</th><th>关键字</th><th></th><th>操作</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="7"><div class="empty">没有匹配的 Chart</div></td></tr>'}</tbody></table></div>`}`;
}

/* ============================ 已安装应用 ============================ */
async function helmAppsPage() {
  let apps = [], error = '';
  try { const d = await helmApi('/apps'); apps = d.apps || []; HELM.state.apps = apps; }
  catch (e) { error = e.message; }
  const rows = apps.map((a) => `<tr>
    <td class="name-col"><b>${h(a.releaseName)}</b><div class="k8s-sub">${h(a.chartName)} ${h(a.chartVersion)}</div></td>
    <td>${h(a.repoName || a.repoId)}</td>
    <td>${h(a.namespace)}</td>
    <td>${chip('已安装', 'green')}</td>
    <td>${a.manifests ? a.manifests.length : 0} 个清单</td>
    <td>${fmtFull(a.createdAt)}</td>
    <td><div class="inline-actions">
      <button class="button small" data-action="helm-app-manifests" data-id="${h(a.id)}">查看清单</button>
      <button class="button small danger" data-action="helm-app-del" data-id="${h(a.id)}">${I('trash')} 卸载</button>
    </div></td></tr>`).join('');
  return `<div class="toolbar"><div><div class="content-title">已安装应用</div>
      <div class="content-note">平台记录通过应用市场安装的 Helm Release 及其渲染后的清单；卸载会移除记录，集群资源可从清单页逐项删除。</div></div></div>
    ${error ? `<div class="mode-bar">${I('alert')} ${h(error)}</div>` : ''}
    <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>应用</th><th>来源仓库</th><th>命名空间</th><th>状态</th><th>清单</th><th>安装时间</th><th>操作</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="7"><div class="empty">还没有通过应用市场安装的应用</div></td></tr>'}</tbody></table></div>`;
}

/* ============================ 交互 ============================ */
const helmClicks = {
  'helm-search': () => {
    HELM.state.q = (document.getElementById('helm-q') || {}).value || '';
    HELM.state.repoId = (document.getElementById('helm-repo') || {}).value || '';
    refreshView();
  },
  'helm-repo-add': () => {
    modal('添加 Chart 仓库', `
      <form id="modal-form" class="form-stack">
        <div class="field"><label>仓库名称</label><input class="input" name="name" required placeholder="Bitnami"/></div>
        <div class="field"><label>仓库地址</label><input class="input" name="url" required placeholder="https://charts.bitnami.com/bitnami"/>
          <div class="field-help">Helm 仓库根地址（需能访问其 index.yaml）。</div></div>
        <div class="field"><label>用户名（可选）</label><input class="input" name="username"/></div>
        <div class="field"><label>密码（可选）</label><input class="input" type="password" name="password"/></div>
        <div class="modal-footer"><button class="button" type="button" data-action="close-modal">取消</button>
          <button class="button primary" type="submit">${I('check')} 添加</button></div>
      </form>`, async (data) => {
      await helmApi('/repos', 'POST', data);
      toast('仓库已添加');
      refreshView();
    }, 560);
  },
  'helm-repo-manage': () => {
    const repos = HELM.state.repos || [];
    const rows = repos.map((r) => `<tr>
      <td class="name-col"><b>${h(r.name)}</b><div class="k8s-sub">${h(r.url)}</div></td>
      <td>${r.username ? h(r.username) : '—'}</td>
      <td><div class="inline-actions">
        <button class="button small" data-action="helm-repo-sync-one" data-id="${h(r.id)}">${I('refresh')} 同步</button>
        <button class="button small danger" data-action="helm-repo-del" data-id="${h(r.id)}">${I('trash')} 删除</button>
      </div></td>
    </tr>`).join('') || '<tr><td colspan="3"><div class="empty">暂无仓库</div></td></tr>';
    modal('管理 Chart 仓库', `
      <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>仓库</th><th>用户名</th><th>操作</th></tr></thead>
        <tbody>${rows}</tbody></table></div>
      <div class="modal-footer"><button class="button" type="button" data-action="close-modal">关闭</button></div>`, null, 720);
  },
  'helm-repo-del': async (el) => {
    const id = el.dataset.id;
    const r = (HELM.state.repos || []).find((x) => x.id === id);
    if (!r) return;
    if (!confirm(`确认删除 Chart 仓库「${h(r.name)}」？
仅删除平台保存的仓库配置，已缓存的 Chart 列表会一并移除。`)) return;
    try {
      await helmApi(`/repos/${encodeURIComponent(id)}`, 'DELETE');
      toast('仓库已删除');
      closeModal();
      refreshView();
    } catch (e) { toast(e.message, true); }
  },
  'helm-repo-sync-one': async (el) => {
    const id = el.dataset.id;
    el.disabled = true;
    try {
      await helmApi(`/repos/${encodeURIComponent(id)}/sync`, 'POST', {});
      toast('仓库同步完成');
      closeModal();
      refreshView();
    } catch (e) { toast(e.message, true); el.disabled = false; }
  },
  'helm-repo-sync': async () => {
    const repos = HELM.state.repos;
    if (!repos.length) return toast('没有仓库', true);
    toast('正在同步仓库…');
    let ok = 0, bad = 0;
    for (const r of repos) {
      try { await helmApi(`/repos/${r.id}/sync`, 'POST', {}); ok++; }
      catch { bad++; }
    }
    toast(`同步完成：成功 ${ok}，失败 ${bad}`, bad > 0);
    refreshView();
  },
  'helm-chart-detail': async (el) => {
    try {
      const d = await helmApi(`/charts/${el.dataset.repo}/${encodeURIComponent(el.dataset.name)}/${encodeURIComponent(el.dataset.version)}`);
      HELM.state.detail = d;
      const files = (d.templates || []).map((t) => `<div class="k8s-sub">${h(t.name)}（${t.size} 字节）</div>`).join('') || '<span class="muted">无模板</span>';
      const valuesJson = JSON.stringify(d.values || {}, null, 2);
      modal(`Chart · ${d.chart.name} ${d.chart.version}`, `
        <div class="detail-grid">
          <div><dt>版本</dt><dd>${h(d.chart.version)}</dd></div>
          <div><dt>App 版本</dt><dd>${h(d.chart.appVersion || '—')}</dd></div>
          <div><dt>仓库</dt><dd>${h(d.chart.repoName)}</dd></div>
          <div><dt>创建时间</dt><dd>${d.chart.createdAt ? fmtFull(d.chart.createdAt) : '—'}</dd></div>
        </div>
        <div class="wl-sub-title">说明</div><div class="k8s-sub">${h(d.chart.description || '—')}</div>
        <div class="wl-sub-title">模板文件</div>${files}
        <div class="wl-sub-title">默认 values</div>
        <pre class="code-block">${h(valuesJson.slice(0, 4000))}</pre>
        <div class="modal-footer">
          <button class="button" type="button" data-action="close-modal">关闭</button>
          <button class="button primary" data-action="helm-install" data-repo="${h(d.chart.repoId)}" data-name="${h(d.chart.name)}" data-version="${h(d.chart.version)}">${I('check')} 安装</button>
        </div>`, null, 820);
    } catch (e) { toast(e.message, true); }
  },
  'helm-install': async (el) => {
    const repoId = el.dataset.repo, name = el.dataset.name, version = el.dataset.version;
    let detail = HELM.state.detail;
    if (!detail || detail.chart.name !== name) {
      try { detail = await helmApi(`/charts/${repoId}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`); }
      catch (e) { return toast(e.message, true); }
    }
    const defaultValues = JSON.stringify(detail.values || {}, null, 2);
    modal(`安装 ${name}`, `
      <form id="modal-form" class="form-stack">
        <div class="field"><label>应用名称（Release Name）</label><input class="input" name="releaseName" required placeholder="${h(name)}-prod"/></div>
        <div class="field"><label>命名空间</label><input class="input" name="namespace" value="default"/></div>
        <div class="field"><label>values 覆盖（JSON）</label>
          <textarea class="textarea" name="values" rows="10" spellcheck="false">${h(defaultValues)}</textarea>
          <div class="field-help">在默认 values 基础上覆盖。渲染后的清单可在安装后查看。</div></div>
        <div class="modal-footer"><button class="button" type="button" data-action="close-modal">取消</button>
          <button class="button primary" type="submit">${I('check')} 渲染并安装</button></div>
      </form>`, async (data) => {
      let values = {};
      try { values = JSON.parse(data.values || '{}'); } catch (e) { throw new Error('values 不是合法 JSON：' + e.message); }
      const r = await helmApi('/install', 'POST', {
        repoId, chartName: name, version, releaseName: data.releaseName, namespace: data.namespace, values
      });
      toast(`已渲染 ${r.manifests.length} 个清单，可在「已安装应用」查看`);
      closeModal();
      refreshView();
    }, 720);
  },
  'helm-app-manifests': async (el) => {
    const app = HELM.state.apps.find((x) => x.id === el.dataset.id);
    if (!app) return;
    const text = (app.manifests || []).map((m) => `# 来源：${m.file}\n${m.yaml}`).join('\n---\n');
    modal(`应用清单 · ${app.releaseName}`, `<pre class="code-block" style="max-height:60vh;overflow:auto">${h(text)}</pre>
      <div class="modal-footer"><button class="button" data-action="close-modal">关闭</button>
        <button class="button primary" data-action="helm-app-copy" data-id="${h(app.id)}">复制到剪贴板</button></div>`, null, 900);
  },
  'helm-app-copy': async (el) => {
    const app = HELM.state.apps.find((x) => x.id === el.dataset.id);
    if (!app) return;
    const text = (app.manifests || []).map((m) => m.yaml).join('\n---\n');
    try { await navigator.clipboard.writeText(text); toast('清单已复制'); }
    catch { toast('复制失败，请手动选择', true); }
  },
  'helm-app-del': async (el) => {
    const app = HELM.state.apps.find((x) => x.id === el.dataset.id);
    if (!app) return;
    if (!confirm(`确认卸载「${app.releaseName}」？\n仅移除平台记录，集群中的资源不会自动删除。`)) return;
    helmApi(`/apps/${app.id}`, 'DELETE').then(() => { toast('已卸载'); refreshView(); }).catch((e) => toast(e.message, true));
  }
};

HELM.clicks = helmClicks;
Object.assign(pages, { 'helm-market': helmMarketPage, 'helm-apps': helmAppsPage });
Object.assign(SUBTITLES, {
  'helm-market': '浏览 Helm Chart 仓库，一键渲染并安装应用',
  'helm-apps': '通过应用市场安装的 Helm Release'
});


/* 模态框内的仓库管理按钮：模态框渲染在 #modal-root，
   不在 app.js 的 #root 点击委托范围内，单独绑定 document 级监听。 */
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  if (action === 'helm-repo-del') { e.preventDefault(); helmClicks['helm-repo-del'](el); }
  else if (action === 'helm-repo-sync-one') { e.preventDefault(); helmClicks['helm-repo-sync-one'](el); }
});
