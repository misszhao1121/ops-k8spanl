'use strict';
/**
 * multicluster-ui.js — 多集群统一视图（跨集群搜索 + 缓存状态）
 *
 * 页面：
 *   k8s-multicluster  跨集群搜索：一次查询所有已接入集群的 Deployment/Pod/Service
 */
const MC = { state: { results: [], query: '', kinds: ['deployments', 'pods', 'services'], clusters: [] } };
window.MC = MC;

const mcApi = (path, method = 'GET', data) => api('/k8s' + path, method, data);

async function k8sMultiClusterPage() {
  const q = MC.state.query;
  const kinds = MC.state.kinds;
  let data = { results: [], total: 0, clusters: 0 };
  let error = '';
  if (q) {
    try {
      data = await mcApi(`/search?q=${encodeURIComponent(q)}&kinds=${kinds.join(',')}&limit=100`);
      MC.state.results = data.results || [];
    } catch (e) { error = e.message; MC.state.results = []; }
  }
  const kindLabel = { deployments: '工作负载', pods: '容器组', services: '服务' };
  const rows = MC.state.results.map((r) => `<tr>
    <td class="name-col"><b>${h(r.name)}</b><div class="k8s-sub">${h(r.namespace || '—')}</div></td>
    <td>${chip(kindLabel[r.kind] || r.kind || '资源')}</td>
    <td><span class="k8s-sub">${h(r.clusterName || r.clusterId)}</span></td>
    <td>${r.phase ? phaseTag(r.phase) : (r.type ? chip(h(r.type)) : '—')}</td>
    <td><span class="k8s-msg" title="${h((r.images || []).join('\n'))}">${h((r.images || []).slice(0, 1).join(',') || '—')}</span></td>
    <td><div class="inline-actions">
      <button class="button small" data-action="k8s-cluster-jump" data-cluster="${h(r.clusterId)}" data-name="${h(r.name)}" data-ns="${h(r.namespace || '')}" data-kind="${h(r.kind || '')}">定位</button>
    </div></td></tr>`).join('');
  const kindChecks = ['deployments', 'pods', 'services'].map((k) => `<label class="k8s-check" style="display:inline-flex;align-items:center;gap:6px;margin-right:12px">
    <input type="checkbox" data-mc-kind="${k}" ${kinds.includes(k) ? 'checked' : ''}/> ${kindLabel[k]}</label>`).join('');
  return `<div class="toolbar"><div class="toolbar-left">
      <input class="input search" id="mc-query" placeholder="跨集群搜索：名称 / 命名空间 / 镜像 / 标签" value="${h(q)}" style="min-width:320px"/>
      <button class="button small primary" data-action="mc-search">${I('search')} 搜索</button>
      <button class="button small" data-action="mc-cache">${I('refresh')} 缓存状态</button>
    </div>
    <div class="toolbar-right">${kindChecks}<span class="k8s-meta">${q ? `匹配 ${data.total} 项 · 覆盖 ${data.clusters || 0} 个集群` : '输入关键字开始跨集群搜索'}</span></div></div>
    ${error ? `<div class="mode-bar">${I('alert')} ${h(error)}</div>` : ''}
    <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>名称</th><th>类型</th><th>所属集群</th><th>状态</th><th>镜像</th><th>操作</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="6"><div class="empty">${q ? '没有匹配的资源' : '跨集群搜索：输入关键字即可同时查询所有已接入集群'}</div></td></tr>`}</tbody></table></div>
    <p class="page-notice" style="margin-top:12px">搜索结果来自各集群的本地缓存（默认 60 秒有效期），过期时后台自动同步；如需立即刷新，可在「集群接入」页点击「测试连接」或等待下一次自动同步。</p>`;
}

const mcClicks = {
  'mc-search': async () => {
    const input = document.getElementById('mc-query');
    MC.state.query = (input && input.value || '').trim();
    const kinds = Array.from(document.querySelectorAll('[data-mc-kind]')).filter((c) => c.checked).map((c) => c.dataset.mcKind);
    if (kinds.length) MC.state.kinds = kinds;
    refreshView();
  },
  'mc-cache': async () => {
    try {
      const data = await mcApi('/cache');
      const rows = (data.entries || []).map((e) => `<tr>
        <td class="name-col"><b>${h(e.clusterId)}</b><div class="k8s-sub">${h(e.scope)}</div></td>
        <td>${e.rows} 项</td>
        <td>${e.at ? fmtFull(e.at) : '—'}</td>
        <td>${e.stale ? chip('已过期', 'amber') : chip('新鲜', 'green')}${e.error ? chip('错误', 'red') : ''}</td>
      </tr>`).join('');
      modal('集群缓存状态', `<div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>集群 / 范围</th><th>缓存行数</th><th>更新时间</th><th>状态</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="4" class="empty">暂无缓存</td></tr>'}</tbody></table></div>
        <div class="modal-footer"><button class="button primary" data-action="mc-cache-refresh">立即同步全部集群</button><button class="button" data-action="close-modal">关闭</button></div>`, null, 680);
      const btn = document.querySelector('[data-action="mc-cache-refresh"]');
      if (btn) btn.addEventListener('click', async () => {
        btn.disabled = true; btn.textContent = '同步中…';
        try { const r = await mcApi('/cache/refresh', 'POST', {}); toast(`同步完成：刷新 ${r.refreshed} 项`); closeModal(); refreshView(); }
        catch (e) { toast(e.message, true); btn.disabled = false; btn.textContent = '立即同步全部集群'; }
      });
    } catch (e) { toast(e.message, true); }
  },
  'k8s-cluster-jump': (el) => {
    // 切换到对应集群并打开详情
    const c = (MC.state.clusters || []).find((x) => x.id === el.dataset.cluster);
    const clusterId = el.dataset.cluster;
    if (clusterId) {
      localStorage.setItem('gx.k8s.cluster', clusterId);
      if (window.K8S) { window.K8S.state.clusterId = clusterId; window.K8S.cache = {}; }
    }
    const kind = el.dataset.kind;
    const page = kind === 'pods' ? 'k8s-pods' : kind === 'services' ? 'k8s-network' : 'k8s-workloads';
    if (window.go) window.go(page);
    else refreshView();
  }
};

MC.clicks = mcClicks;
Object.assign(pages, { 'k8s-multicluster': k8sMultiClusterPage });
Object.assign(SUBTITLES, {
  'k8s-multicluster': '跨集群统一搜索：一次查询所有已接入集群的资源'
});
