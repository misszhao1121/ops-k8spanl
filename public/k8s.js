'use strict';
/**
 * k8s.js — 观星运维平台 · K8S 可视化管理前端
 * 以经典脚本方式挂载到 app.js 的全局环境（h / I / api / toast / modal / pages / SUBTITLES 等）。
 */
const K8S = {
  state: {
    clusterId: localStorage.getItem('gx.k8s.cluster') || '',
    clusters: [], meta: {}, summary: null, summaryAt: 0, forceSummary: false,
    kind: 'pods', namespace: '', label: '', query: '', eventType: '',
    rows: [], listMeta: null, loading: false, error: '',
    crds: null, crdKind: '', events: [], detail: null, detailTab: 'info',
    applyDraft: '', applyNs: '', applyDry: false, applyConfirm: false, applyResult: null,
    rawMethod: 'GET', rawPath: '/api/v1/nodes', rawType: 'application/json', rawBody: '', rawConfirm: false, rawResult: null, rawStatus: 0
  },
  cache: {}
};
window.K8S = K8S;
const S = K8S.state;

/* 工作负载默认只显示副本数为 1 的负载（可在页面顶部切换为显示全部） */
const WL_SINGLE_KEY = 'gx.k8s.workload.singleReplica';
const wlSingleReplica = () => {
  try { const v = localStorage.getItem(WL_SINGLE_KEY); return v === null ? true : v === '1'; } catch { return true; }
};
const wlSetSingleReplica = (on) => { try { localStorage.setItem(WL_SINGLE_KEY, on ? '1' : '0'); } catch { /* 忽略 */ } };

const kapi = (path, method = 'GET', data) => api('/k8s' + path, method, data);
const currentCluster = () => S.clusters.find((c) => c.id === S.clusterId) || S.clusters[0] || null;
const cid = () => { const c = currentCluster(); if (!c) throw new Error('请先在「集群管理 → 集群接入」中添加 Kubernetes 集群'); return c.id; };
const nsOf = () => S.namespace || (currentCluster() && currentCluster().namespace) || 'default';

/* ------------------------------- 小工具 ------------------------------- */
const ago = (seconds) => {
  if (seconds === null || seconds === undefined) return '—';
  const s = Number(seconds);
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  if (s < 2592000) return Math.floor(s / 86400) + 'd';
  return Math.floor(s / 2592000) + 'mo';
};
const cpuText = (millis) => { const m = Number(millis) || 0; return m >= 1000 ? (m / 1000).toFixed(2) + ' 核' : Math.round(m) + 'm'; };
const memText = (bytes) => { const n = Number(bytes) || 0; if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' Gi'; if (n >= 1048576) return Math.round(n / 1048576) + ' Mi'; if (n >= 1024) return Math.round(n / 1024) + ' Ki'; return n + ''; };
const pctOf = (a, b) => (b > 0 ? Math.min(100, Math.round((a / b) * 1000) / 10) : 0);
const PHASE_COLOR = { Running: 'green', Active: 'green', Bound: 'green', Ready: 'green', Succeeded: 'green', Completed: 'green', up: 'green', Pending: 'amber', Initializing: 'amber', Scheduling: 'amber', Updating: 'amber', Terminating: 'amber', NotReady: 'red', Failed: 'red', Evicted: 'red', CrashLoopBackOff: 'red', ImagePullBackOff: 'red', ConfigError: 'red', RunError: 'red', Unknown: 'amber', down: 'red', Error: 'red' };
const phaseTag = (p) => `<span class="k8s-tag ${PHASE_COLOR[String(p)] || ''}">${h(p === undefined || p === null || p === '' ? '—' : p)}</span>`;
const bar = (pctValue, label) => {
  const v = Math.max(0, Math.min(100, Number(pctValue) || 0));
  const tone = v >= 90 ? 'danger' : v >= 75 ? 'warn' : 'ok';
  // 宽度由 K8S.mount 通过 CSSOM 设置：响应头的 CSP（style-src 'self'）会拦截内联 style 属性。
  return `<div class="k8s-bar"><div class="k8s-bar-track"><div class="k8s-bar-fill ${tone}" data-pct="${v}"></div></div><span class="k8s-bar-text">${h(label !== undefined ? label : v + '%')}</span></div>`;
};
const chip = (text, tone) => `<span class="k8s-chip ${tone || ''}">${h(text)}</span>`;
const codeBlock = (text, lang) => `<div class="k8s-code-wrap"><div class="k8s-code-bar"><span>${h(lang || 'YAML')}</span><button class="button small" data-action="k8s-copy" data-copy="${encodeURIComponent(text)}">${I('clipboard')} 复制</button></div><pre class="k8s-code">${h(text)}</pre></div>`;
const b64decode = (text) => { try { const bin = atob(String(text).replace(/\s/g, '')); const bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i); return new TextDecoder('utf8', { fatal: false }).decode(bytes); } catch { return '（无法解码，可能为二进制内容）'; } };

function tableHTML(columns, rows, emptyText, cls = '') {
  if (!rows || !rows.length) return `<div class="empty">${h(emptyText || '没有数据')}</div>`;
  return `<div class="panel table-shell flush"><table class="data-table${cls ? ' ' + cls : ''}"><thead><tr>${columns.map((c) => `<th>${c.title}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${columns.map((c) => `<td>${c.render(r)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

/**
 * 列表行的操作按钮。
 * opts.compact=true 时保留「详情 / YAML」，去掉「事件 / 删除」，适合按钮较多的宽表（工作负载）。
 * opts.extra 用于插入自定义按钮（如「编辑」）。
 */
const opButtons = (meta, x, extra = '', opts = {}) => `<div class="inline-actions">${extra}
  <button class="button small" data-action="k8s-describe" data-kind="${h(meta.resource)}" data-name="${h(x.name)}" data-ns="${h(x.namespace || '')}">${I('info')} 详情</button>
  <button class="button small" data-action="k8s-yaml" data-kind="${h(meta.resource)}" data-name="${h(x.name)}" data-ns="${h(x.namespace || '')}">YAML</button>
  ${opts.compact ? '' : `${meta.events !== false ? `<button class="button small" data-action="k8s-events-of" data-kind="${h(meta.resource)}" data-name="${h(x.name)}" data-ns="${h(x.namespace || '')}">事件</button>` : ''}
  ${(meta.verbs || []).includes('delete') ? `<button class="button small danger" data-action="k8s-delete" data-kind="${h(meta.resource)}" data-name="${h(x.name)}" data-ns="${h(x.namespace || '')}">${I('trash')}</button>` : ''}`}</div>`;

function clusterBar(extra = '') {
  if (!S.clusters.length) return `<div class="mode-bar">${I('info')} 尚未接入 Kubernetes 集群。请到「集群管理 → 集群接入」粘贴 kubeconfig。</div>`;
  const active = currentCluster();
  const options = S.clusters.map((c) => `<option value="${c.id}" ${active && c.id === active.id ? 'selected' : ''}>${h(c.name)}${c.lastVersion ? ' · ' + h(c.lastVersion) : c.lastError ? ' · 连接异常' : ''}</option>`).join('');
  const contextSelect = active && active.contexts && active.contexts.length > 1 ? `<select class="select small-select" data-kfilter="context">${active.contexts.map((x) => `<option value="${h(x.name)}" ${x.name === active.context ? 'selected' : ''}>ctx: ${h(x.name)}</option>`).join('')}</select>` : '';
  return `<div class="k8s-toolbar"><div class="k8s-toolbar-left">
      <select class="select" data-kfilter="clusterId">${options}</select>${contextSelect}
      ${active ? `<span class="k8s-meta">${I('globe')} ${h(active.server)}${active.insecure ? chip('跳过TLS校验', 'amber') : ''}${active.auth ? ' · ' + h(active.auth) : ''}</span>` : ''}
      ${active && active.lastError ? chip(active.lastError, 'red') : ''}
      ${!S.meta.mutations ? chip('只读模式（K8S_ALLOW_MUTATIONS=0）', 'amber') : ''}
    </div><div class="k8s-toolbar-right">${extra}<button class="button" data-action="k8s-test">${I('shield')} 测试连接</button><button class="button" data-action="k8s-reload">${I('refresh')} 刷新</button></div></div>`;
}

const KIND_TABS = {
  workloads: [['deployments', 'Deployment'], ['statefulsets', 'StatefulSet'], ['daemonsets', 'DaemonSet'], ['replicasets', 'ReplicaSet'], ['jobs', 'Job'], ['cronjobs', 'CronJob']],
  network: [['services', 'Service'], ['ingresses', 'Ingress'], ['endpointslices', 'EndpointSlice'], ['horizontalpodautoscalers', 'HPA']],
  storage: [['persistentvolumeclaims', 'PVC'], ['persistentvolumes', 'PV'], ['storageclasses', 'StorageClass'], ['volumeattachments', 'VolumeAttachment']],
  config: [['configmaps', 'ConfigMap'], ['secrets', 'Secret'], ['serviceaccounts', 'ServiceAccount'], ['roles', 'Role'], ['rolebindings', 'RoleBinding'], ['clusterroles', 'ClusterRole'], ['clusterrolebindings', 'ClusterRoleBinding'], ['limitranges', 'LimitRange'], ['resourcequotas', 'ResourceQuota'], ['poddisruptionbudgets', 'PDB']]
};
function nsSelect(kinds) {
  const list = (S.summary && S.summary.namespaces ? S.summary.namespaces.map((n) => n.name) : (currentCluster() && currentCluster().namespaces) || []).slice();
  if (!list.includes(S.namespace) && S.namespace) list.unshift(S.namespace);
  if (!list.length) list.push('default', 'kube-system', 'kube-public', 'kube-node-lease');
  const kindOptions = (kinds || []).map(([v, t]) => `<option value="${v}" ${S.kind === v ? 'selected' : ''}>${h(t)}</option>`).join('');
  return `${kinds ? `<select class="select" data-kfilter="kind">${kindOptions}</select>` : ''}<select class="select" data-kfilter="namespace"><option value="">全部命名空间</option>${list.map((n) => `<option value="${h(n)}" ${S.namespace === n ? 'selected' : ''}>${h(n)}</option>`).join('')}</select>`;
}

async function loadClusters(force) {
  const data = await kapi('/clusters');
  S.clusters = data.clusters || []; S.meta = data;
  if (!S.clusters.some((c) => c.id === S.clusterId)) { S.clusterId = S.clusters[0]?.id || ''; localStorage.setItem('gx.k8s.cluster', S.clusterId); }
  return S.clusters;
}
async function loadSummary(force) {
  const id = cid();
  if (!force && !S.forceSummary && S.summary && S.summaryAt && Date.now() - S.summaryAt < 30000 && S.summary.cluster && S.summary.cluster.id === id) return S.summary;
  S.summary = await kapi(`/clusters/${id}/summary`);
  S.summaryAt = Date.now(); S.forceSummary = false;
  return S.summary;
}
async function loadResources(kind) {
  const id = cid(); const k = kind || S.kind;
  const key = `${id}|${k}|${S.namespace}|${S.label}`;
  if (K8S.cache[key] && Date.now() - K8S.cache[key].at < 15000) { S.rows = K8S.cache[key].rows; S.listMeta = K8S.cache[key].meta; return S.rows; }
  const params = new URLSearchParams({ kind: k, limit: k === 'pods' ? '3000' : '1500' });
  if (S.namespace) params.set('namespace', S.namespace);
  if (S.label) params.set('label', S.label);
  try {
    const data = await kapi(`/clusters/${id}/resources?${params}`);
    // 读取成功 → 清除该集群的连接错误标记
    const c = S.clusters.find((x) => x.id === id);
    if (c && c.lastError) { c.lastError = ''; c.lastVersion = c.lastVersion || ''; }
    S.rows = data.rows || []; S.listMeta = data;
    K8S.cache[key] = { at: Date.now(), rows: S.rows, meta: data };
    return S.rows;
  } catch (e) {
    // 读取失败 → 在集群条上标注原因（集群不可达时不再显示「空列表」而是明确错误）
    const c = S.clusters.find((x) => x.id === id);
    if (c) c.lastError = e.message;
    throw e;
  }
}

/* ------------------------------ 危险操作确认 ------------------------------ */
function confirmAction({ title, description, danger, fields, run }) {
  const fieldHTML = (fields || []).map((f) => `<div class="field"><label>${h(f.label)}</label>${
    f.type === 'select' ? `<select class="select" name="${h(f.name)}">${f.options.map(([v, t]) => `<option value="${h(v)}" ${String(v) === String(f.default) ? 'selected' : ''}>${h(t)}</option>`).join('')}</select>`
      : `<input class="input" type="${f.type || 'text'}" name="${h(f.name)}" value="${h(f.default ?? '')}" ${f.min !== undefined ? `min="${f.min}"` : ''} ${f.max !== undefined ? `max="${f.max}"` : ''}/>`}${f.help ? `<div class="field-help">${h(f.help)}</div>` : ''}</div>`).join('');
  modal(title, `<div class="k8s-confirm ${danger ? 'danger' : ''}">${I(danger ? 'alert' : 'info')}<div><b>${h(description)}</b>${danger ? '<div class="field-help">该操作会真实改变集群状态，请确认影响范围后再执行。</div>' : ''}</div></div>
    ${fieldHTML ? `<form id="k8s-confirm-form" class="form-stack mt14">${fieldHTML}</form>` : ''}
    <label class="k8s-check"><input type="checkbox" id="k8s-confirm-check"/> 我已确认并理解上述影响</label>
    <div class="modal-footer"><button class="button" type="button" data-action="close-modal">取消</button><button class="button ${danger ? 'danger' : 'primary'}" id="k8s-confirm-ok" type="button">${danger ? '确认执行' : '执行'}</button></div>`, null, 540);
  const ok = document.getElementById('k8s-confirm-ok');
  const check = document.getElementById('k8s-confirm-check');
  ok.disabled = true;
  check.addEventListener('change', () => { ok.disabled = !check.checked; });
  ok.addEventListener('click', async () => {
    if (!check.checked) return;
    const data = {};
    const form = document.getElementById('k8s-confirm-form');
    if (form) for (const [k, v] of new FormData(form)) data[k] = v;
    ok.disabled = true; ok.textContent = '执行中…';
    try { await run(data); closeModal(); K8S.cache = {}; S.summaryAt = 0; refreshView(); } catch (e) { toast(e.message, true); ok.disabled = false; ok.textContent = danger ? '确认执行' : '执行'; }
  });
}
async function runAction(body, fallbackMessage) {
  const out = await kapi(`/clusters/${cid()}/action`, 'POST', body);
  toast(out.message || fallbackMessage || '操作已完成');
  K8S.cache = {}; S.summaryAt = 0;
  return out;
}

/* ------------------------------ YAML / 详情 / 日志 ------------------------------ */
function yamlModal(title, yaml, editable) {
  modal(title, `${codeBlock(yaml)}<div class="modal-footer"><button class="button" data-action="close-modal">关闭</button>${editable ? `<button class="button primary" id="k8s-edit-yaml">编辑并保存</button>` : ''}</div>`, null, 820);
  const btn = document.getElementById('k8s-edit-yaml');
  if (btn) btn.addEventListener('click', () => yamlEditModal(title, yaml));
}
function yamlEditModal(title, yaml) {
  modal(`编辑 · ${title}`, `<div class="field"><label>YAML 清单（保存时按整体替换 PUT 提交）</label><textarea class="textarea k8s-yaml-input" id="k8s-yaml-text" rows="22" spellcheck="false">${h(yaml)}</textarea></div>
    <label class="k8s-check"><input type="checkbox" id="k8s-yaml-confirm"/> 我已确认此次修改内容</label>
    <div class="modal-footer"><button class="button" data-action="close-modal">取消</button><button class="button primary" id="k8s-yaml-save">保存修改</button></div>`, null, 860);
  document.getElementById('k8s-yaml-save').addEventListener('click', async () => {
    if (!document.getElementById('k8s-yaml-confirm').checked) return toast('请先勾选确认', true);
    const btn = document.getElementById('k8s-yaml-save'); btn.disabled = true; btn.textContent = '提交中…';
    try {
      await kapi(`/clusters/${cid()}/object`, 'PUT', { yaml: document.getElementById('k8s-yaml-text').value, confirm: true });
      toast('对象已更新'); closeModal(); K8S.cache = {}; refreshView();
    } catch (e) { toast(e.message, true); btn.disabled = false; btn.textContent = '保存修改'; }
  });
}
async function showObject(kind, name, namespace) {
  const params = new URLSearchParams({ kind, name, namespace: namespace || '' });
  const data = await kapi(`/clusters/${cid()}/object?${params}`);
  yamlModal(`${data.kind} · ${namespace ? namespace + '/' : ''}${name}`, data.yaml, true);
}
async function showDescribe(kind, name, namespace) {
  const params = new URLSearchParams({ kind, name, namespace: namespace || '' });
  const data = await kapi(`/clusters/${cid()}/describe?${params}`);
  S.detail = data; S.detailTab = 'info';
  renderDetailModal();
}
function renderDetailModal() {
  const data = S.detail; if (!data) return;
  const obj = data.object || {};
  const meta = [['名称', obj.metadata?.name], ['命名空间', obj.metadata?.namespace || '（集群级）'], ['API', `${obj.apiVersion || ''} · ${obj.kind || ''}`], ['UID', obj.metadata?.uid], ['资源版本', obj.metadata?.resourceVersion], ['创建时间', obj.metadata?.creationTimestamp ? fmtFull(obj.metadata.creationTimestamp) : '—'], ['状态', obj.status?.phase || (obj.status?.conditions || []).find((c) => c.type === 'Ready')?.status || '—']];
  const labels = Object.entries(obj.metadata?.labels || {});
  const relatedHTML = (data.related || []).map((r) => {
    const items = r.items || [];
    if (r.resource === 'events') return `<div class="panel"><div class="panel-head"><div><div class="panel-title">相关事件</div><div class="panel-desc">${items.length} 条 · 按时间倒序</div></div></div>${tableHTML([{ title: '级别', render: (e) => chip(e.type, e.type === 'Warning' ? 'red' : '') }, { title: '原因', render: (e) => `<b>${h(e.reason)}</b>` }, { title: '对象', render: (e) => h(e.object) }, { title: '次数', render: (e) => e.count }, { title: '时间', render: (e) => fmt(e.time) }, { title: '信息', render: (e) => `<span class="k8s-msg">${h(e.message)}</span>` }], items, '暂无事件')}</div>`;
    if (r.resource === 'pods') return `<div class="panel"><div class="panel-head"><div><div class="panel-title">关联容器组</div><div class="panel-desc">${items.length} 个</div></div></div>${tableHTML([{ title: '名称', render: (p) => `<b>${h(p.name)}</b>` }, { title: '状态', render: (p) => phaseTag(p.phase) }, { title: '就绪', render: (p) => p.ready }, { title: '重启', render: (p) => p.restarts }, { title: '节点', render: (p) => h(p.node || '—') }, { title: 'IP', render: (p) => h(p.podIP || '—') }, { title: 'CPU', render: (p) => cpuText(p.usage?.cpuM) }, { title: '内存', render: (p) => memText(p.usage?.mem) }, { title: '操作', render: (p) => `<div class="inline-actions"><button class="button small" data-action="k8s-logs" data-name="${h(p.name)}" data-ns="${h(p.namespace)}" data-containers="${h((p.containers || []).map((c) => c.name).join(','))}">日志</button>${terminalButton(p)}</div>` }], items, '暂无 Pod')}</div>`;
    if (r.resource === 'replicasets') return `<div class="panel"><div class="panel-head"><div><div class="panel-title">版本历史（ReplicaSet）</div><div class="panel-desc">可回滚</div></div></div>${tableHTML([{ title: 'Revision', render: (x) => `<b>${x.revision}</b>` }, { title: '名称', render: (x) => h(x.name) }, { title: '副本', render: (x) => `${x.ready}/${x.replicas}` }, { title: '镜像', render: (x) => `<span class="k8s-msg">${h((x.images || []).join(', '))}</span>` }, { title: '创建时间', render: (x) => fmt(x.createdAt) }, { title: '操作', render: (x) => `<button class="button small danger" data-action="k8s-rollback" data-name="${h(obj.metadata?.name)}" data-ns="${h(obj.metadata?.namespace)}" data-rev="${x.revision}">回滚到此版本</button>` }], items, '暂无版本')}</div>`;
    if (r.resource === 'endpoints') return `<div class="panel"><div class="panel-head"><div><div class="panel-title">Endpoints（后端挂载）</div></div></div>${tableHTML([{ title: '名称', render: (x) => h(x.name) }, { title: '就绪地址 → 端口', render: (x) => (x.subsets || []).map((sp) => `<div class="k8s-sub">${h(sp.addresses || '无')} → ${h(sp.ports || '')}${sp.notReady ? ` <span class="amber">notReady: ${h(sp.notReady)}</span>` : ''}</div>`).join('') || '—' }], items, '暂无 Endpoints（后端 Pod 可能未就绪）')}</div>`;
    if (r.resource === 'horizontalpodautoscalers') return `<div class="panel"><div class="panel-head"><div><div class="panel-title">HPA</div></div></div>${tableHTML([{ title: '名称', render: (x) => h(x.name) }, { title: '目标', render: (x) => h(x.target) }, { title: '副本区间', render: (x) => `${x.min}~${x.max}` }, { title: '当前/期望', render: (x) => `${x.current ?? '—'}/${x.desired ?? '—'}` }, { title: '指标', render: (x) => h((x.metrics || []).join('，')) }], items, '暂无 HPA')}</div>`;
    return `<div class="panel"><div class="panel-head"><div><div class="panel-title">${h(r.kind)}</div></div></div>${codeBlock(JSON.stringify(items, null, 2), 'JSON')}</div>`;
  }).join('');
  // 详情页承载「更多操作」：列表页按钮过多时，暂停/镜像/事件/删除等收在这里
  const wlKind = obj.kind || '';
  const isWorkload = WL_EDITABLE.includes(wlKind);
  const ns = obj.metadata?.namespace || '';
  const nm = obj.metadata?.name || '';
  const resource = (data.resource || '').toLowerCase();
  const images = [...new Set(((((obj.spec || {}).template || {}).spec || {}).containers || []).map((c) => c.image))].join(',');
  const moreActions = isWorkload ? `<div class="panel" style="margin-top:14px"><div class="panel-head"><div><div class="panel-title">更多操作</div><div class="panel-desc">列表页已精简为常用操作，完整操作在此</div></div></div>
    <div class="inline-actions" style="flex-wrap:wrap">
      ${wlKind === 'Deployment' ? `<button class="button small" data-action="k8s-pause" data-name="${h(nm)}" data-ns="${h(ns)}" data-paused="${obj.spec?.paused ? 1 : 0}">${obj.spec?.paused ? '恢复更新' : '暂停更新'}</button>` : ''}
      <button class="button small" data-action="k8s-image" data-kind="${h(resource)}" data-name="${h(nm)}" data-ns="${h(ns)}" data-images="${h(images)}">镜像</button>
      <button class="button small" data-action="k8s-events-of" data-kind="${h(resource)}" data-name="${h(nm)}" data-ns="${h(ns)}">事件</button>
      ${wlKind === 'Deployment' ? `<button class="button small" data-action="k8s-revisions" data-name="${h(nm)}" data-ns="${h(ns)}">回滚</button>` : ''}
      <button class="button small danger" data-action="k8s-delete" data-kind="${h(resource)}" data-name="${h(nm)}" data-ns="${h(ns)}">${I('trash')} 删除</button>
    </div></div>` : '';
  modal(`详情 · ${obj.kind || ''}/${obj.metadata?.name || ''}`, `<div class="detail-grid">${meta.map(([k, v]) => `<div><dt>${k}</dt><dd>${h(v ?? '—')}</dd></div>`).join('')}</div>
    ${labels.length ? `<div class="k8s-labels">${labels.map(([k, v]) => chip(`${k}=${v}`)).join('')}</div>` : ''}
    <div class="tabbar"><button class="tab ${S.detailTab === 'info' ? 'active' : ''}" data-action="k8s-detail-tab" data-tab="info">概览</button><button class="tab ${S.detailTab === 'yaml' ? 'active' : ''}" data-action="k8s-detail-tab" data-tab="yaml">YAML</button></div>
    <div id="k8s-detail-body">${S.detailTab === 'yaml' ? codeBlock(data.yaml) : relatedHTML || '<div class="empty">无关联资源</div>'}</div>
    ${moreActions}
    <div class="modal-footer"><button class="button" data-action="close-modal">关闭</button><button class="button" data-action="k8s-yaml" data-kind="${h((data.resource || '').toLowerCase())}" data-name="${h(obj.metadata?.name)}" data-ns="${h(obj.metadata?.namespace || '')}">编辑 YAML</button></div>`, null, 880);
}
async function showLogs(pod, namespace, container, previous, containersArg) {
  const containers = String(containersArg || '').split(',').filter(Boolean);
  const params = new URLSearchParams({ namespace, pod, tail: '500' });
  if (container) params.set('container', container);
  if (previous) params.set('previous', '1');
  modal(`容器日志 · ${namespace}/${pod}${container ? ' · ' + container : ''}`, '<div class="empty">正在读取日志…</div>', null, 920);
  try {
    const data = await kapi(`/clusters/${cid()}/logs?${params}`);
    const level = (line) => /error|fail|exception|panic|fatal|timeout|refused|traceback/i.test(line) ? 'err' : /warn|deprecated/i.test(line) ? 'warn' : '';
    const lineHTML = (text) => text.split('\n').slice(0, 3000).map((l) => `<span class="log-line ${level(l)}">${h(l)}</span>`).join('\n');
    const picker = containers.length > 1 ? `<select class="select small-select" id="k8s-log-pick">${containers.map((n) => `<option value="${h(n)}" ${n === container ? 'selected' : ''}>${h(n)}</option>`).join('')}</select>` : '';
    modal(`容器日志 · ${namespace}/${pod}${container ? ' · ' + container : ''}${previous ? '（上一次实例）' : ''}`,
      `<div class="k8s-toolbar"><div class="k8s-toolbar-left"><span class="k8s-meta">${data.lines} 行 · ${(data.bytes / 1024).toFixed(1)} KB${data.truncated ? ' · 已达 tail 上限' : ''}</span>${picker}</div>
        <div class="k8s-toolbar-right"><input class="input search" id="k8s-log-filter" placeholder="过滤关键字"/><button class="button small" data-action="k8s-logs-download" data-text="${encodeURIComponent(data.text)}" data-filename="${h(namespace)}-${h(pod)}">${I('download')} 下载</button><button class="button small" data-action="k8s-copy" data-copy="${encodeURIComponent(data.text)}">复制</button><button class="button small" data-action="k8s-logs-prev" data-pod="${h(pod)}" data-ns="${h(namespace)}" data-c="${h(container || '')}" data-containers="${h(containers.join(','))}">上次实例</button><button class="button small" data-action="k8s-logs-refresh" data-pod="${h(pod)}" data-ns="${h(namespace)}" data-c="${h(container || '')}" data-containers="${h(containers.join(','))}">${I('refresh')} 刷新</button></div></div>
      <pre class="k8s-logs" id="k8s-log-body">${lineHTML(data.text) || '<span class="muted">（无输出）</span>'}</pre>
      <div class="modal-footer"><button class="button" data-action="close-modal">关闭</button></div>`, null, 920);
    const pick = document.getElementById('k8s-log-pick');
    if (pick) pick.addEventListener('change', () => showLogs(pod, namespace, pick.value, previous, containers.join(',')));
    const filter = document.getElementById('k8s-log-filter');
    if (filter) filter.addEventListener('input', () => {
      const q = filter.value.toLowerCase();
      const lines = data.text.split('\n').filter((l) => !q || l.toLowerCase().includes(q)).slice(0, 3000);
      document.getElementById('k8s-log-body').innerHTML = lines.map((l) => `<span class="log-line ${level(l)}">${h(l)}</span>`).join('\n') || '<span class="muted">无匹配行</span>';
    });
    const dl = document.getElementById('k8s-logs-download');
    if (dl) dl.addEventListener('click', () => {
      const text = decodeURIComponent(dl.dataset.text || '');
      if (!text) return toast('日志为空', true);
      downloadText(text, `logs-${dl.dataset.filename || 'log'}.txt`);
      toast(`已导出 ${text.split('\n').length} 行日志`);
    });
  } catch (e) { modal('容器日志', `<div class="empty">读取失败：${h(e.message)}</div><div class="modal-footer"><button class="button" data-action="close-modal">关闭</button></div>`, null, 560); }
}

/* ============================ 进入容器终端 ============================ */
// 浏览器无法为 WebSocket 附加 Authorization，因此先用已鉴权的 HTTP 请求
// 换取一次性票据，再用票据建立 /api/k8s/exec 的 WebSocket 通道。
const K8S_TERMINAL = { ws: null, term: null, host: null, timer: null, closed: false };

function teardownTerminal() {
  K8S_TERMINAL.closed = true;
  if (K8S_TERMINAL.timer) { clearInterval(K8S_TERMINAL.timer); K8S_TERMINAL.timer = null; }
  if (K8S_TERMINAL.ws) { try { K8S_TERMINAL.ws.close(); } catch { /* 忽略 */ } K8S_TERMINAL.ws = null; }
  if (K8S_TERMINAL.term) { try { K8S_TERMINAL.term.destroy(); } catch { /* 忽略 */ } K8S_TERMINAL.term = null; }
  K8S_TERMINAL.host = null;
  window.MODAL_CLEANUP = null;
}

/** 第一步：选择容器与 shell。 */
async function pickShell(pod, namespace, containersArg) {
  const containers = String(containersArg || '').split(',').filter(Boolean);
  const container = containers[0] || '';
  modal(`进入容器终端 · ${namespace}/${pod}`, '<div class="empty">正在探测容器内可用的 shell…</div>', null, 560);
  let info = { shells: ['/bin/sh', '/bin/bash'], probed: false };
  try {
    const params = new URLSearchParams({ namespace, pod, container });
    info = await kapi(`/clusters/${cid()}/shells?${params}`);
  } catch (e) {
    modal('无法探测 shell', `<div class="empty">探测失败：${h(e.message)}<div class="mt12">可继续尝试默认 shell（/bin/sh、/bin/bash）。</div></div>
      <div class="modal-footer"><button class="button" data-action="close-modal">关闭</button><button class="button primary" data-action="k8s-exec-open" data-pod="${h(pod)}" data-ns="${h(namespace)}" data-c="${h(container)}" data-shell="/bin/sh">用 /bin/sh 尝试</button></div>`, null, 560);
    return;
  }
  const containerPicker = containers.length > 1 ? `<div class="field"><label>容器</label><select class="select" id="k8s-exec-container">${containers.map((n) => `<option value="${h(n)}">${h(n)}</option>`).join('')}</select><div class="field-help">该 Pod 有多个容器，选择要进入的容器</div></div>` : `<div class="field"><label>容器</label><input class="input" value="${h(container)}" readonly/></div>`;
  modal(`进入容器终端 · ${namespace}/${pod}`, `
    ${containerPicker}
    <div class="field"><label>Shell（探测结果）</label>
      <div class="k8s-shell-list" id="k8s-shell-list">${(info.shells || []).map((s, i) => `<button class="button k8s-shell ${i === 0 ? 'primary' : ''}" data-shell="${h(s)}">${h(s)}</button>`).join('')}</div>
      <div class="field-help">${info.probed ? '仅列出容器内实际存在且可执行的 shell。' : '未能探测（容器可能没有 /bin/sh），可手动指定下方路径。'}</div>
    </div>
    <div class="field"><label>其它 / 手动指定</label><input class="input" id="k8s-exec-custom" placeholder="例如 /bin/bash 或 /busybox" value=""/></div>
    <div class="modal-footer"><button class="button" data-action="close-modal">取消</button><button class="button primary" id="k8s-exec-go">${I('play')} 进入终端</button></div>`, null, 560);
  const list = document.getElementById('k8s-shell-list');
  let chosen = (info.shells || [])[0] || '/bin/sh';
  if (list) list.addEventListener('click', (e) => {
    const btn = e.target.closest('.k8s-shell'); if (!btn) return;
    chosen = btn.dataset.shell;
    list.querySelectorAll('.k8s-shell').forEach((b) => b.classList.toggle('primary', b === btn));
  });
  const go = document.getElementById('k8s-exec-go');
  if (go) go.addEventListener('click', () => {
    const custom = (document.getElementById('k8s-exec-custom') || {}).value || '';
    const shell = custom.trim() || chosen;
    const pickEl = document.getElementById('k8s-exec-container');
    const cont = pickEl ? pickEl.value : container;
    openTerminal(pod, namespace, cont, shell);
  });
}

/** 第二步：先按窗口实测尺寸，再领取票据并建立终端。 */
async function openTerminal(pod, namespace, container, shell) {
  const clusterName = (currentCluster() || {}).name || '';
  modal(`终端 · ${clusterName} · ${namespace}/${pod} · ${shell}`,
    `<div class="k8s-term-bar"><span class="k8s-meta">${I('box')} ${h(namespace)}/${h(pod)} · 容器 ${h(container)} · ${h(shell)}</span>
      <span class="k8s-term-status" id="k8s-term-status">正在适配窗口…</span>
      <div class="inline-actions"><button class="button small" id="k8s-term-download" data-action="k8s-term-download" data-filename="${h(namespace)}-${h(pod)}-${h(container)}">${I('download')} 下载历史</button><button class="button small" id="k8s-term-copy">${I('clipboard')} 复制画面</button><button class="button small" id="k8s-term-clear">清屏</button><button class="button small" id="k8s-term-fit">重新适配</button></div></div>
    <div class="k8s-term-host" id="k8s-term-host" aria-label="容器终端"></div>
    <div class="page-notice mt12">提示：终端等同于在容器内执行 <code>${h(shell)}</code>，所有操作直接作用于该容器；输入 <code>exit</code> 退出。Ctrl+C 发送中断，选中文字后 Ctrl+C 为复制。窗口大小变化会自动同步给容器。</div>`, null, 1040);

  const host = document.getElementById('k8s-term-host');
  const status = document.getElementById('k8s-term-status');
  K8S_TERMINAL.closed = false; K8S_TERMINAL.host = host;
  if (!window.GxTerm) { status.textContent = '终端模块未加载'; return; }

  let ticket;
  let term = null;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  let ws = null;

  // 先建立终端并实测网格，把尺寸带进票据：pty 一打开就是正确大小，
  // 否则容器内 shell 会按默认 80 列换行，导致输出错位、行编辑回显混乱。
  try {
    term = window.GxTerm.create(host, { onSend() { /* 连接前忽略 */ }, onResize() { /* 连接前忽略 */ } });
    term.fit();
    status.textContent = '正在建立连接…';
    ticket = await kapi(`/clusters/${cid()}/exec-ticket`, 'POST', { pod, namespace, container, shell, tty: true, cols: term.screen.cols, rows: term.screen.rows });
  } catch (e) {
    if (term) { try { term.destroy(); } catch { /* 忽略 */ } }
    closeModal();
    modal('无法进入终端', `<div class="empty">${h(e.message)}</div><div class="modal-footer"><button class="button" data-action="close-modal">关闭</button></div>`, null, 520);
    return;
  }

  ws = new WebSocket(`${proto}//${location.host}/api/k8s/exec?t=${encodeURIComponent(ticket.token)}`, ['v4.channel.k8s.io']);
  ws.binaryType = 'arraybuffer';
  K8S_TERMINAL.ws = ws;

  // 复用同一个终端实例，仅把回调接到真实连接上。
  term.attach({
    onSend(data) { if (ws.readyState === 1) ws.send(channelBytes(0, data)); },
    onResize(cols, rows) { if (ws.readyState === 1) ws.send(channelBytes(4, JSON.stringify({ Cols: cols, Rows: rows }))); }
  });
  K8S_TERMINAL.term = term;
  window.MODAL_CLEANUP = teardownTerminal;

  ws.addEventListener('open', () => {
    status.textContent = '已连接';
    status.classList.add('ok');
    // 打开瞬间再上报一次当前尺寸，覆盖适配期间的任何变化
    term.fit();
    ws.send(channelBytes(4, JSON.stringify({ Cols: term.screen.cols, Rows: term.screen.rows })));
    term.focus();
  });
  ws.addEventListener('message', (ev) => {
    // 中继已剥掉通道字节，这里不能再 subarray(1)，否则会吃掉每帧首字符
    const bytes = new Uint8Array(ev.data);
    if (!bytes.length) return;
    term.feed(new TextDecoder('utf8', { fatal: false }).decode(bytes));
  });
  ws.addEventListener('error', () => { status.textContent = '连接异常'; status.classList.add('bad'); });
  ws.addEventListener('close', (ev) => {
    status.classList.remove('ok'); status.classList.add('bad');
    status.textContent = ev.code === 1000 ? '会话已结束' : `已断开（code ${ev.code}）`;
  });

  const copy = document.getElementById('k8s-term-copy');
  if (copy) copy.addEventListener('click', () => {
    navigator.clipboard.writeText(term.text()).then(() => toast('已复制终端画面')).catch(() => toast('浏览器拒绝剪贴板访问', true));
  });
  const clear = document.getElementById('k8s-term-clear');
  if (clear) clear.addEventListener('click', () => { term.feed('\x1b[2J\x1b[H'); });
  const refit = document.getElementById('k8s-term-fit');
  if (refit) refit.addEventListener('click', () => { term.fit(); term.paint(); toast(`已适配为 ${term.screen.cols}×${term.screen.rows}`); });
}

/** 组装 v4 通道帧：首字节为通道号，其余为 UTF-8 负载。 */
function channelBytes(channel, text) {
  const body = new TextEncoder().encode(String(text));
  const out = new Uint8Array(body.length + 1);
  out[0] = channel; out.set(body, 1);
  return out;
}

/** 纯文本下载（日志 / 终端历史导出）。 */
function downloadText(text, filename) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** 终端入口按钮：只读模式下禁用并说明原因（exec 可绕过只读直接改容器文件系统）。 */
function terminalButton(p) {
  const attrs = `data-action="k8s-terminal" data-name="${h(p.name)}" data-ns="${h(p.namespace)}" data-containers="${h((p.containers || []).map((c) => c.name).join(','))}"`;
  if (!S.meta.mutations) return `<button class="button small" disabled title="只读模式（K8S_ALLOW_MUTATIONS=0）已禁用进入容器终端">${I('box')} 终端</button>`;
  return `<button class="button small primary" ${attrs}>${I('box')} 终端</button>`;
}
/** 节点终端按钮。 */
function nodeTerminalButton(n) {
  if (!S.meta.mutations) return `<button class="button small" disabled title="只读模式已禁用节点终端">终端</button>`;
  return `<button class="button small primary" data-action="k8s-node-terminal" data-name="${h(n.name)}">${I('box')} 节点终端</button>`;
}
/** 文件管理按钮。 */
function filesButton(p) {
  if (!S.meta.mutations) return `<button class="button small" disabled title="只读模式已禁用文件管理">${I('folder')} 文件</button>`;
  return `<button class="button small" data-action="k8s-files" data-name="${h(p.name)}" data-ns="${h(p.namespace)}" data-containers="${h((p.containers || []).map((c) => c.name).join(','))}">${I('folder')} 文件</button>`;
}

/* ============================ Pod 文件管理 ============================ */
async function openFileManager(pod, namespace, containersArg) {
  const containers = String(containersArg || '').split(',').filter(Boolean);
  const container = containers[0] || '';
  const state = { pod, namespace, container, path: '/', entries: [], containerList: containers, status: '' };
  modal(`文件管理 · ${namespace}/${pod}`, '<div class="empty">正在打开…</div>', null, 940);
  const containerPicker = containers.length > 1
    ? `<select class="select small-select" id="k8s-files-container">${containers.map((c) => `<option value="${h(c)}">${h(c)}</option>`).join('')}</select>`
    : `<span class="k8s-meta">容器 ${h(container)}</span>`;

  const render = () => {
    const rows = state.entries.map((e) => `<tr>
      <td class="name-col">${e.kind === 'dir' ? `<button class="link-action" data-fe="open" data-path="${h(e.path)}">${I('layers')} ${h(e.name)}</button>` : `${I('list')} ${h(e.name)}`}</td>
      <td>${e.kind === 'dir' ? chip('目录', 'blue') : e.kind === 'symlink' ? chip('链接', 'amber') : e.kind === 'file' ? chip('文件', 'green') : chip(e.kind)}</td>
      <td>${e.kind === 'file' ? (e.size / 1024).toFixed(1) + ' KB' : '—'}</td>
      <td>${e.mtime ? fmtFull(e.mtime) : '—'}</td>
      <td><div class="inline-actions">
        ${e.kind === 'file' ? `<button class="button small" data-fe="view" data-path="${h(e.path)}">查看</button><a class="button small" href="/api/k8s/clusters/${cid()}/files/content?namespace=${encodeURIComponent(state.namespace)}&pod=${encodeURIComponent(state.pod)}&container=${encodeURIComponent(state.container)}&path=${encodeURIComponent(e.path)}&download=1&max=16777216">${I('download')} 下载</a>` : ''}
        ${state.container ? `<button class="button small" data-fe="rename" data-path="${h(e.path)}">重命名</button><button class="button small danger" data-fe="delete" data-path="${h(e.path)}" data-kind="${e.kind}">${I('trash')} 删除</button>` : ''}
      </div></td></tr>`).join('');
    const crumbs = state.path.split('/').filter(Boolean);
    const breadcrumb = `<button class="link-action" data-fe="open" data-path="/">/</button> ` + crumbs.map((c, i) => `<button class="link-action" data-fe="open" data-path="/${crumbs.slice(0, i + 1).join('/')}">${h(c)}</button> /`).join(' ');
    modal(`文件管理 · ${namespace}/${pod}`,
      `<div class="k8s-toolbar"><div class="k8s-toolbar-left">${containerPicker}<input class="input search" id="k8s-files-path" value="${h(state.path)}" placeholder="容器内绝对路径"/><button class="button small" data-fe="go">跳转</button></div>
        <div class="k8s-toolbar-right"><button class="button small" data-fe="upload">${I('plus')} 上传文件</button><button class="button small" data-fe="mkdir">新建目录</button><button class="button small" data-fe="refresh">${I('refresh')}</button></div></div>
      <div class="k8s-crumbs">${breadcrumb}</div>
      ${state.status ? `<div class="page-notice">${h(state.status)}</div>` : ''}
      <div class="panel table-shell flush"><table class="data-table"><thead><tr><th>名称</th><th>类型</th><th>大小</th><th>修改时间</th><th>操作</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5" class="empty">目录为空</td></tr>'}</tbody></table></div>
      <div class="page-notice mt12">说明：文件操作通过容器内 <code>sh</code> 执行（容器需含 <code>ls</code>/<code>stat</code>/<code>base64</code> 命令，绝大多数镜像自带）。写操作已记录审计日志。</div>
      <div class="modal-footer"><button class="button" data-action="close-modal">关闭</button></div>`, null, 980);

    const host = modalRoot;
    const refresh = () => loadFiles(state.path);
    const pathInput = host.querySelector('#k8s-files-path');
    host.querySelectorAll('[data-fe]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const fe = btn.dataset.fe; const path = btn.dataset.path || '';
        if (fe === 'open' || fe === 'go') { await loadFiles(path); return; }   // 进入指定目录（此前误用当前目录导致点目录无反应）
        if (fe === 'refresh') { await loadFiles(state.path); return; }
        if (fe === 'view') return viewFile(path);
        if (fe === 'delete') {
          const isDir = btn.dataset.kind === 'dir';
          if (!confirm(`确认删除 ${isDir ? '目录（含全部内容）' : '文件'} ${path} ？该操作不可恢复。`)) return;
          await fileOp({ op: isDir ? 'delete' : 'delete-file', path }); await loadFiles(state.path); return;
        }
        if (fe === 'rename') {
          const nn = prompt('新名称或新绝对路径：', path.split('/').pop());
          if (!nn) return;
          const dest = nn.startsWith('/') ? nn : path.replace(/[^/]*$/, '') + nn;
          await fileOp({ op: 'rename', path, dest }); await loadFiles(state.path); return;
        }
        if (fe === 'mkdir') {
          const name = prompt('新目录名称（当前目录下）：');
          if (!name) return;
          await fileOp({ op: 'mkdir', path: state.path.replace(/\/$/, '') + '/' + name }); await loadFiles(state.path); return;
        }
        if (fe === 'upload') return uploadFile();
      });
    });
    if (pathInput) pathInput.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') loadFiles(pathInput.value); });
    const cSel = host.querySelector('#k8s-files-container');
    if (cSel) cSel.addEventListener('change', () => { state.container = cSel.value; loadFiles(state.path); });
  };

  async function loadFiles(path) {
    state.status = '加载中…'; render();
    try {
      const params = new URLSearchParams({ namespace: state.namespace, pod: state.pod, container: state.container, path });
      const data = await kapi(`/clusters/${cid()}/files?${params}`);
      state.entries = data.entries || []; state.path = data.path || path; state.status = '';
    } catch (e) { state.status = '加载失败：' + e.message; state.entries = []; }
    render();
  }

  async function fileOp({ op, path, dest }) {
    try {
      await kapi(`/clusters/${cid()}/files/op`, 'POST', { namespace: state.namespace, pod: state.pod, container: state.container, op, path, dest, confirm: true });
      toast('操作完成'); K8S.cache = {};
    } catch (e) { toast(e.message, true); }
  }

  async function viewFile(path) {
    modal(`查看文件 · ${path}`, '<div class="empty">正在读取…</div>', null, 900);
    try {
      const params = new URLSearchParams({ namespace: state.namespace, pod: state.pod, container: state.container, path, max: 2097152 });
      const data = await kapi(`/clusters/${cid()}/files/content?${params}`);
      const text = new TextDecoder('utf8', { fatal: false }).decode(Uint8Array.from(atob(data.content), (c) => c.charCodeAt(0)));
      const isText = !/\x00/.test(text.slice(0, 4096));
      modal(`查看文件 · ${path}`,
        `<div class="k8s-toolbar"><div class="k8s-toolbar-left"><span class="k8s-meta">${(data.size / 1024).toFixed(1)} KB${data.truncated ? ' · 已截断（前 2MB）' : ''}${isText ? '' : ' · 疑似二进制文件，建议下载查看'}</span></div>
          <div class="k8s-toolbar-right"><a class="button small" href="/api/k8s/clusters/${cid()}/files/content?namespace=${encodeURIComponent(state.namespace)}&pod=${encodeURIComponent(state.pod)}&container=${encodeURIComponent(state.container)}&path=${encodeURIComponent(path)}&download=1&max=16777216">${I('download')} 下载</a><button class="button small" data-fe="save">${I('clipboard')} 保存修改</button></div></div>
        ${isText ? `<textarea class="textarea k8s-yaml-input" id="k8s-file-editor" rows="20" spellcheck="false">${h(text)}</textarea>` : codeBlock('(二进制文件，请下载后查看)', 'BINARY')}
        <div class="modal-footer"><button class="button" data-action="close-modal">关闭</button></div>`, null, 900);
      const save = modalRoot.querySelector('[data-fe="save"]');
      if (save) save.addEventListener('click', async () => {
        if (!isText) return toast('二进制文件不支持在线编辑', true);
        const edited = modalRoot.querySelector('#k8s-file-editor').value;
        try {
          await kapi(`/clusters/${cid()}/files/content`, 'PUT', { namespace: state.namespace, pod: state.pod, container: state.container, path, content: btoa(unescape(encodeURIComponent(edited))), confirm: true });
          toast('已保存到容器'); K8S.cache = {};
        } catch (e) { toast(e.message, true); }
      });
      modalRoot.querySelectorAll('[data-fe="save"]').forEach(() => {});
    } catch (e) { modal('读取失败', `<div class="empty">${h(e.message)}</div><div class="modal-footer"><button class="button" data-action="close-modal">关闭</button></div>`, null, 560); }
  }

  async function uploadFile() {
    const input = document.createElement('input');
    input.type = 'file';
    input.addEventListener('change', async () => {
      const file = input.files[0]; if (!file) return;
      if (file.size > 32 * 1024 * 1024) return toast('单文件上限 32MB', true);
      const buf = new Uint8Array(await file.arrayBuffer());
      let binary = ''; for (let i = 0; i < buf.length; i++) binary += String.fromCharCode(buf[i]);
      const dest = state.path.replace(/\/$/, '') + '/' + file.name;
      try {
        await kapi(`/clusters/${cid()}/files/content`, 'PUT', { namespace: state.namespace, pod: state.pod, container: state.container, path: dest, content: btoa(binary), confirm: true });
        toast(`已上传 ${file.name}`); loadFiles(state.path);
      } catch (e) { toast(e.message, true); }
    });
    input.click();
  }

  await loadFiles('/');
}

/* ============================ 节点终端 ============================ */
async function openNodeTerminal(nodeName) {
  if (!S.meta.mutations) return toast('只读模式已禁用节点终端', true);
  const ok = confirm(`进入节点 ${nodeName} 的宿主机终端？\n\n将在该节点创建一个临时特权调试容器（挂载宿主机根目录，等价 kubectl debug node/<name>），退出后自动删除。所有操作直接作用于节点本身，请谨慎执行。`);
  if (!ok) return;
  const clusterName = (currentCluster() || {}).name || '';
  modal(`节点终端 · ${clusterName} · ${nodeName}`, '<div class="empty">正在创建调试容器（拉取镜像可能需要数十秒）…</div>', null, 1040);
  // 先弹确认框拿尺寸（占位），实际终端在票据成功后创建
  let ticket;
  let term = null;
  try {
    // 借用一个隐藏终端量尺寸
    const measure = window.GxTerm ? window.GxTerm.create(Object.assign(document.createElement('div'), { style: {} }), { onSend() {}, onResize() {} }) : null;
    let cols = 100, rows = 28;
    if (measure) { try { document.body.appendChild(measure.screen ? measure.screen.el || document.createElement('div') : document.createElement('div')); } catch { /* 忽略 */ } cols = measure.screen.cols; rows = measure.screen.rows; try { measure.destroy(); } catch { /* 忽略 */ } }
    ticket = await kapi(`/clusters/${cid()}/exec-ticket`, 'POST', { node: nodeName, shell: '/bin/sh', cols, rows, tty: true });
  } catch (e) { modal('无法进入节点终端', `<div class="empty">${h(e.message)}</div><div class="modal-footer"><button class="button" data-action="close-modal">关闭</button></div>`, null, 560); return; }

  modal(`节点终端 · ${clusterName} · ${nodeName}（宿主机 chroot）`,
    `<div class="k8s-term-bar"><span class="k8s-meta">${I('server')} 节点 ${h(nodeName)} · 临时调试容器 · chroot /host</span>
      <span class="k8s-term-status" id="k8s-term-status">等待调试容器就绪…</span>
      <div class="inline-actions"><button class="button small" id="k8s-term-download" data-action="k8s-term-download" data-filename="node-${h(nodeName)}">${I('download')} 下载历史</button><button class="button small" id="k8s-term-copy">${I('clipboard')} 复制画面</button><button class="button small" id="k8s-term-clear">清屏</button><button class="button small" id="k8s-term-fit">重新适配</button></div></div>
    <div class="k8s-term-host" id="k8s-term-host" aria-label="节点终端"></div>
    <div class="page-notice mt12">已进入节点宿主机文件系统（<code>/host</code> 为宿主机根目录）。操作直接作用于节点本身；退出（<code>exit</code>）后调试容器自动删除。禁止在该终端执行影响节点稳定的命令。</div>`, null, 1040);

  const termHost = document.getElementById('k8s-term-host');
  const status = document.getElementById('k8s-term-status');
  if (!window.GxTerm) { status.textContent = '终端模块未加载'; return; }

  term = window.GxTerm.create(termHost, { onSend() {}, onResize() {} });
  term.fit();
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/api/k8s/exec?t=${encodeURIComponent(ticket.token)}`, ['v4.channel.k8s.io']);
  ws.binaryType = 'arraybuffer';
  K8S_TERMINAL.ws = ws;
  term.attach({
    onSend(data) { if (ws.readyState === 1) ws.send(channelBytes(0, data)); },
    onResize(cols, rows) { if (ws.readyState === 1) ws.send(channelBytes(4, JSON.stringify({ Cols: cols, Rows: rows }))); }
  });
  K8S_TERMINAL.term = term;
  window.MODAL_CLEANUP = teardownTerminal;
  ws.addEventListener('open', () => { status.textContent = '已连接'; status.classList.add('ok'); term.fit(); ws.send(channelBytes(4, JSON.stringify({ Cols: term.screen.cols, Rows: term.screen.rows }))); term.focus(); });
  ws.addEventListener('message', (ev) => {
    const bytes = new Uint8Array(ev.data);
    if (!bytes.length) return;
    term.feed(new TextDecoder('utf8', { fatal: false }).decode(bytes));
  });
  ws.addEventListener('error', () => { status.textContent = '连接异常'; status.classList.add('bad'); });
  ws.addEventListener('close', (ev) => { status.classList.remove('ok'); status.classList.add('bad'); status.textContent = ev.code === 1000 ? '会话已结束' : `已断开（code ${ev.code}）`; });
  const copy = document.getElementById('k8s-term-copy');
  if (copy) copy.addEventListener('click', () => navigator.clipboard.writeText(term.text()).then(() => toast('已复制')).catch(() => toast('复制失败', true)));
  const clear = document.getElementById('k8s-term-clear');
  if (clear) clear.addEventListener('click', () => term.feed('\x1b[2J\x1b[H'));
  const refit = document.getElementById('k8s-term-fit');
  if (refit) refit.addEventListener('click', () => { term.fit(); term.paint(); });
}

/* ============================ 工作负载可视化编辑（Kuboard 风格） ============================ */
// 表单分区编辑 Deployment / StatefulSet / DaemonSet / CronJob / Job，
// 保存时生成 strategic-merge-patch（只提交变更字段，避免整对象覆盖风险）。
const WL_EDITABLE = ['Deployment', 'StatefulSet', 'DaemonSet', 'CronJob', 'Job'];

/* ---- KV 表格编辑器：k 一个单元格、v 一个单元格，支持增删行（模块级，便于复用与测试） ---- */
const KV_ROW_HTML = (id, k, v, i, opts = {}) => `
    <div class="kv-row" data-kv-row="${i}">
      <input class="input kv-k" data-kv-k="${h(id)}" value="${h(k)}" placeholder="${h(opts.kPh || '键')}" spellcheck="false"/>
      <input class="input kv-v" data-kv-v="${h(id)}" value="${h(v)}" placeholder="${h(opts.vPh || '值')}" spellcheck="false"/>
      <button class="button small danger kv-del" type="button" data-kv-del="${h(id)}" title="删除该行">${I('trash')}</button>
    </div>`;
const KV_TABLE_HTML = (id, opts = {}) => `
    <div class="kv-table" data-kv="${h(id)}">
      <div class="kv-head"><span>${h(opts.kTitle || '键 (Key)')}</span><span>${h(opts.vTitle || '值 (Value)')}</span><span></span></div>
      <div class="kv-body" id="${h(id)}-body"></div>
      <button class="button small kv-add" type="button" data-kv-add="${h(id)}">${I('plus')} 添加一行</button>
    </div>`;
/** 收集某个 KV 表格的内容为对象（空键忽略）。 */
function kvCollect(root, id) {
  const out = {};
  const box = root.querySelector('#' + id + '-body');
  if (!box) return out;
  box.querySelectorAll('.kv-row').forEach((row) => {
    const k = (row.querySelector('.kv-k') || {}).value?.trim();
    const v = (row.querySelector('.kv-v') || {}).value ?? '';
    if (k) out[k] = String(v);
  });
  return out;
}
/**
 * 多列表格编辑器：每列一个单元格，列可声明「固定值选项」（渲染为下拉）。
 * 用于端口（名称/端口/协议）、挂载卷（卷名/路径/读写）等。
 * cols: [{ key, title, ph?, options?: [value,label][] , width? }]
 */
function MULTI_ROW_HTML(id, values, cols, i) {
  const cells = cols.map((c) => {
    // 条件列：仅当 show(v) 为真时渲染（例如 NodePort 才显示节点端口）
    if (c.show && !c.show(values)) return '';
    const v = values[c.key] ?? '';
    if (c.options) {
      const opts = c.options.map(([val, label]) => `<option value="${h(val)}" ${String(v) === String(val) ? 'selected' : ''}>${h(label)}</option>`).join('');
      return `<select class="select" data-mc="${h(id)}" data-mk="${h(c.key)}" data-mi="${i}">${opts}</select>`;
    }
    return `<input class="input" data-mc="${h(id)}" data-mk="${h(c.key)}" data-mi="${i}" value="${h(v)}" placeholder="${h(c.ph || '')}" spellcheck="false"/>`;
  }).join('');
  return `<div class="kv-row multi-row" data-multi-row="${i}">${cells}<button class="button small danger kv-del" type="button" data-multi-del="${h(id)}" title="删除该行">${I('trash')}</button></div>`;
}
function MULTI_TABLE_HTML(id, cols) {
  const head = cols.map((c) => `<span>${h(c.title)}</span>`).join('');
  const sizeCls = cols.length <= 3 ? ' multi-3' : '';
  return `<div class="kv-table multi-table${sizeCls}" data-multi="${h(id)}">
    <div class="kv-head multi-head">${head}<span></span></div>
    <div class="kv-body" id="${h(id)}-body"></div>
    <button class="button small kv-add" type="button" data-multi-add="${h(id)}">${I('plus')} 添加一行</button>
  </div>`;
}
/** 收集多列表格 → 行对象数组。 */
function multiCollect(root, id, cols) {
  const out = [];
  const box = root.querySelector('#' + id + '-body');
  if (!box) return out;
  box.querySelectorAll('.multi-row').forEach((row) => {
    const obj = {};
    let hasValue = false;
    cols.forEach((c) => {
      const el = row.querySelector(`[data-mk="${c.key}"]`);
      const v = el ? String(el.value ?? '').trim() : '';
      obj[c.key] = v;
      if (v) hasValue = true;
    });
    if (hasValue) out.push(obj);
  });
  return out;
}
/** KV 表格的初始数据：标签 / nodeSelector / 各容器环境变量。 */
function kvInitData(F) {
  return {
    'wl-labels': F.labels,
    'wl-podlabels': F.podLabels,
    'wl-nodeselector': F.nodeSelector,
    ...Object.fromEntries(F.containers.map((c, i) => [`env_${i}`, (c.env || []).reduce((acc, e) => { acc[e.name] = e.value; return acc; }, {})]))
  };
}
const KV_PH = { 'wl-labels': { kPh: '标签键', vPh: '标签值' }, 'wl-podlabels': { kPh: '标签键', vPh: '标签值' }, 'wl-nodeselector': { kPh: '节点标签键', vPh: '值' } };

/* 端口 / 挂载卷 的列定义：协议、暴露方式、读写为固定值（下拉选择） */
const EXPOSE_MODES = [
  ['none', '不暴露（仅容器内）'],
  ['ClusterIP', 'ClusterIP（集群内访问）'],
  ['NodePort', 'NodePort（节点端口对外）'],
  ['LoadBalancer', 'LoadBalancer（负载均衡）']
];
const PORT_COLS = [
  { key: 'name', title: '名称', ph: 'http（可空）' },
  { key: 'port', title: '容器端口', ph: '8080' },
  { key: 'protocol', title: '协议', options: [['TCP', 'TCP'], ['UDP', 'UDP'], ['SCTP', 'SCTP']] },
  { key: 'expose', title: '暴露方式', options: EXPOSE_MODES },
  { key: 'nodePort', title: '节点端口', ph: '30080', show: (v) => v.expose === 'NodePort' }
];
const MOUNT_COLS = [
  { key: 'name', title: '卷名', ph: 'storage' },
  { key: 'path', title: '挂载路径', ph: '/data/minio' },
  { key: 'ro', title: '读写', options: [['rw', '读写 (rw)'], ['ro', '只读 (ro)']] }
];

async function openWorkloadEditor(kind, name, namespace) {
  if (!WL_EDITABLE.includes(kind)) return toast(`${kind} 暂不支持可视化编辑，请使用 YAML`, true);
  if (!S.meta.mutations) return toast('只读模式（K8S_ALLOW_MUTATIONS=0）已禁用编辑', true);
  modal(`编辑 · ${kind} ${namespace}/${name}`, '<div class="empty">正在读取当前配置…</div>', null, 1080);
  const params = new URLSearchParams({ kind: String(kind).toLowerCase() + 's', name, namespace });
  let obj;
  try {
    const data = await kapi(`/clusters/${cid()}/object?${params}`);
    obj = data.object;
  } catch (e) { modal('读取失败', `<div class="empty">${h(e.message)}</div><div class="modal-footer"><button class="button" data-action="close-modal">关闭</button></div>`, null, 560); return; }

  const spec = obj.spec || {};
  const isCron = kind === 'CronJob';
  const cronSpec = isCron ? (spec.jobTemplate && spec.jobTemplate.spec || {}) : null;
  const podTemplate = isCron ? (cronSpec.template || {}) : (spec.template || {});
  const podMeta = podTemplate.metadata || {};
  const podSpec = podTemplate.spec || {};
  const containers = podSpec.containers || [];
  const initContainers = podSpec.initContainers || [];

  // 读取同名 Service（用于回填「暴露方式」与节点端口；不存在则忽略）
  const serviceName = (spec.serviceName || name);
  let existingSvc = null;
  try {
    const sp = new URLSearchParams({ kind: 'services', name: serviceName, namespace });
    const sd = await kapi(`/clusters/${cid()}/object?${sp}`);
    existingSvc = sd.object && sd.object.spec ? sd.object : null;
  } catch { existingSvc = null; }
  const svcType = existingSvc && existingSvc.spec.type ? existingSvc.spec.type : '';
  const svcPorts = (existingSvc && existingSvc.spec.ports) || [];
  const svcPortFor = (containerPort, pname) => {
    const hit = svcPorts.find((sp2) => (pname && sp2.name === pname) || Number(sp2.targetPort) === Number(containerPort) || Number(sp2.port) === Number(containerPort));
    if (!hit) return null;
    return { expose: hit.nodePort ? 'NodePort' : (existingSvc.spec.type || 'ClusterIP'), nodePort: hit.nodePort ? String(hit.nodePort) : '', svcPort: hit.port };
  };

  // ---------- 表单初值（保存时与现值做 diff，只提交变更） ----------
  const probeKind = (c) => {
    const p = c.readinessProbe || c.livenessProbe;
    if (!p) return 'none';
    if (p.httpGet) return 'http';
    if (p.tcpSocket) return 'tcp';
    if (p.exec) return 'exec';
    return 'none';
  };
  const F = {
    replicas: spec.replicas ?? 1,
    parallelism: spec.parallelism ?? '',
    completions: spec.completions ?? '',
    backoffLimit: spec.backoffLimit ?? '',
    ttl: spec.ttlSecondsAfterFinished ?? '',
    jobDeadline: spec.activeDeadlineSeconds ?? '',
    labels: { ...(obj.metadata && obj.metadata.labels || {}) },
    podLabels: { ...(podMeta.labels || {}) },
    restartPolicy: podSpec.restartPolicy || 'Always',
    grace: podSpec.terminationGracePeriodSeconds ?? 30,
    serviceAccount: podSpec.serviceAccountName || '',
    pullSecrets: (podSpec.imagePullSecrets || []).map((s) => s.name).join(', '),
    nodeSelector: { ...(podSpec.nodeSelector || {}) },
    containers: containers.map((c) => ({
      name: c.name, image: c.image || '',
      cpuReq: c.resources && c.resources.requests && c.resources.requests.cpu || '', cpuLim: c.resources && c.resources.limits && c.resources.limits.cpu || '',
      memReq: c.resources && c.resources.requests && c.resources.requests.memory || '', memLim: c.resources && c.resources.limits && c.resources.limits.memory || '',
      env: (c.env || []).map((e) => ({ name: e.name, value: e.value !== undefined ? String(e.value) : '' })),
      ports: (c.ports || []).map((p) => {
        const s = svcPortFor(p.containerPort, p.name);
        return {
          name: p.name || '', port: String(p.containerPort ?? ''), protocol: p.protocol || 'TCP',
          expose: s ? s.expose : 'none', nodePort: s ? s.nodePort : ''
        };
      }),
      command: (c.command || []).join(' '), args: (c.args || []).join(' '),
      priv: !!(c.securityContext && c.securityContext.privileged),
      mounts: (c.volumeMounts || []).map((m) => ({ name: m.name, path: m.mountPath, ro: !!m.readOnly })),
      probeType: probeKind(c),
      probePath: (c.readinessProbe || c.livenessProbe || {}).httpGet ? ((c.readinessProbe || c.livenessProbe).httpGet.path || '/') : '',
      probePort: (() => { const p = (c.readinessProbe || c.livenessProbe || {}); return p.httpGet ? p.httpGet.port : (p.tcpSocket ? p.tcpSocket.port : ''); })(),
      probeExec: (() => { const p = (c.readinessProbe || c.livenessProbe || {}); return p.exec ? (p.exec.command || []).join(' ') : ''; })(),
      probeDelay: (c.readinessProbe || c.livenessProbe || {}).initialDelaySeconds ?? 5,
      probePeriod: (c.readinessProbe || c.livenessProbe || {}).periodSeconds ?? 10
    })),
    initImages: initContainers.map((c) => c.image || ''),
    volumes: (podSpec.volumes || []).map((v) => ({
      name: v.name,
      type: v.emptyDir ? 'emptyDir' : v.hostPath ? 'hostPath' : v.persistentVolumeClaim ? 'pvc' : v.configMap ? 'configMap' : v.secret ? 'secret' : 'other',
      detail: v.hostPath ? (v.hostPath.path || '') : v.persistentVolumeClaim ? (v.persistentVolumeClaim.claimName || '') : v.configMap ? (v.configMap.name || '') : v.secret ? (v.secret.secretName || '') : ''
    })),
    serviceName: spec.serviceName || '',
    dsStrategy: spec.updateStrategy && spec.updateStrategy.type || 'RollingUpdate',
    dsMaxUnavailable: (spec.updateStrategy && spec.updateStrategy.rollingUpdate && spec.updateStrategy.rollingUpdate.maxUnavailable) ?? 1,
    strategy: spec.strategy && spec.strategy.type || 'RollingUpdate',
    maxSurge: (spec.strategy && spec.strategy.rollingUpdate && spec.strategy.rollingUpdate.maxSurge) ?? '25%',
    maxUnavailable: (spec.strategy && spec.strategy.rollingUpdate && spec.strategy.rollingUpdate.maxUnavailable) ?? '25%',
    minReady: spec.minReadySeconds ?? 0,
    revHist: spec.revisionHistoryLimit ?? 10,
    progDeadline: spec.progressDeadlineSeconds ?? 600,
    cronSchedule: isCron ? (spec.schedule || '') : '',
    cronSuspend: isCron && !!spec.suspend,
    cronConcurrency: isCron ? (spec.concurrencyPolicy || 'Allow') : 'Allow',
    cronHistory: isCron ? ((spec.successfulJobsHistoryLimit) ?? 3) : 3,
    cronDeadline: isCron ? (cronSpec.activeDeadlineSeconds || '') : ''
  };

  const pairText = (o) => Object.entries(o || {}).map(([k, v]) => `${k}=${v}`).join('\n');
  const PROBE_TYPES = [['none', '不配置'], ['http', 'HTTP GET'], ['tcp', 'TCP 端口'], ['exec', '执行命令']];
  const VOL_TYPES = [['emptyDir', 'emptyDir 临时目录'], ['hostPath', 'hostPath 宿主机路径'], ['pvc', 'PVC 持久卷'], ['configMap', 'ConfigMap'], ['secret', 'Secret']];

  const containerCard = (c, i, isInit) => `
    <div class="wl-ccard">
      <div class="wl-cc-head"><b>${h(c.name)}</b>${isInit ? chip('Init', 'amber') : ''}</div>
      <div class="field"><label>镜像</label><input class="input" name="img_${i}_${isInit ? 1 : 0}" value="${h(isInit ? F.initImages[i] : c.image)}"/></div>
      <div class="wl-grid3">
        <div class="field"><label>CPU 请求</label><input class="input" name="cpuR_${i}_${isInit ? 1 : 0}" value="${h(c.cpuReq)}" placeholder="100m"/></div>
        <div class="field"><label>CPU 上限</label><input class="input" name="cpuL_${i}_${isInit ? 1 : 0}" value="${h(c.cpuLim)}" placeholder="500m"/></div>
        <div class="field"><label>内存请求</label><input class="input" name="memR_${i}_${isInit ? 1 : 0}" value="${h(c.memReq)}" placeholder="128Mi"/></div>
      </div>
      <div class="field"><label>内存上限</label><input class="input" name="memL_${i}_${isInit ? 1 : 0}" value="${h(c.memLim)}" placeholder="512Mi"/></div>
      ${isInit ? '' : `
      <div class="field"><label>环境变量</label>${KV_TABLE_HTML(`env_${i}`, (c.env || []).reduce((acc, e) => { acc[e.name] = e.value; return acc; }, {}), { kTitle: '变量名', vTitle: '变量值' })}<div class="field-help">仅支持直接赋值；valueFrom 类变量不会被修改，保存时原样保留。</div></div>
      <div class="field"><label>端口</label>${MULTI_TABLE_HTML(`ports_${i}`, PORT_COLS)}</div>
      <div class="wl-grid3">
        <div class="field"><label>command（空格分隔）</label><input class="input" name="cmd_${i}" value="${h(c.command)}"/></div>
        <div class="field"><label>args（空格分隔）</label><input class="input" name="args_${i}" value="${h(c.args)}"/></div>
        <div class="field"><label>特权运行</label><label class="k8s-check" style="margin:6px 0 0"><input type="checkbox" name="priv_${i}" ${c.priv ? 'checked' : ''}/> privileged</label></div>
      </div>
      <div class="wl-sub-title">健康检查（就绪探针；同时应用到存活探针）</div>
      <div class="wl-grid3">
        <div class="field"><label>类型</label><select class="select" name="ptype_${i}">${PROBE_TYPES.map(([v, t]) => `<option value="${v}" ${c.probeType === v ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
        <div class="field"><label>HTTP 路径 / 端口</label><input class="input" name="ppath_${i}" value="${h(c.probePath)}" placeholder="/healthz"/></div>
        <div class="field"><label>探测端口</label><input class="input" name="pport_${i}" value="${h(c.probePort)}" placeholder="8080"/></div>
      </div>
      <div class="wl-grid3">
        <div class="field"><label>exec 命令（空格分隔）</label><input class="input" name="pexec_${i}" value="${h(c.probeExec)}" placeholder="cat /tmp/healthy"/></div>
        <div class="field"><label>initialDelaySeconds</label><input type="number" class="input" name="pdelay_${i}" min="0" value="${h(c.probeDelay)}"/></div>
        <div class="field"><label>periodSeconds</label><input type="number" class="input" name="pperiod_${i}" min="1" value="${h(c.probePeriod)}"/></div>
      </div>
      <div class="field"><label>挂载卷</label>${MULTI_TABLE_HTML(`mounts_${i}`, MOUNT_COLS)}<div class="field-help">卷需先在「存储卷」页签中定义；挂载路径与卷名一一对应。</div></div>`}
    </div>`;

  modal(`编辑 · ${kind} ${namespace}/${name}`, `
    <div class="wl-tabs"><button class="tab active" data-wt="basic">基本信息</button><button class="tab" data-wt="containers">容器（${containers.length}${initContainers.length ? '+' + initContainers.length + ' init' : ''}）</button><button class="tab" data-wt="storage">存储卷（${F.volumes.length}）</button><button class="tab" data-wt="related">关联资源</button><button class="tab" data-wt="sched">调度与放置</button>${kind === 'Deployment' ? '<button class="tab" data-wt="update">更新策略</button>' : ''}${kind === 'DaemonSet' ? '<button class="tab" data-wt="update">更新策略</button>' : ''}${kind === 'Job' ? '<button class="tab" data-wt="job">任务参数</button>' : ''}${isCron ? '<button class="tab" data-wt="cron">定时规则</button>' : ''}<button class="tab" data-wt="yaml">Patch 预览</button></div>
    <form id="wl-form" onsubmit="return false">
    <section class="wl-sec" data-sec="basic">
      <div class="wl-grid3">
        <div class="field"><label>名称</label><input class="input" value="${h(name)}" disabled/></div>
        <div class="field"><label>命名空间</label><input class="input" value="${h(namespace)}" disabled/></div>
        ${kind !== 'DaemonSet' && kind !== 'CronJob' && kind !== 'Job' ? `<div class="field"><label>副本数 replicas</label><input type="number" class="input" name="replicas" min="0" max="2000" value="${F.replicas}"/></div>` : '<div></div>'}
      </div>
      <div class="field"><label>工作负载标签</label>${KV_TABLE_HTML('wl-labels', F.labels, { kTitle: '标签键', vTitle: '标签值' })}</div>
      <div class="field"><label>Pod 模板标签（追加用；selector 匹配键不可改）</label>${KV_TABLE_HTML('wl-podlabels', F.podLabels, { kTitle: '标签键', vTitle: '标签值' })}</div>
    </section>
    <section class="wl-sec" data-sec="containers" style="display:none">
      ${F.containers.map((c, i) => containerCard(c, i, false)).join('')}
      ${initContainers.length ? `<div class="content-title" style="margin:16px 0 8px">Init 容器</div>${initContainers.map((c, i) => containerCard({ name: c.name, image: F.initImages[i], cpuReq: '', cpuLim: '', memReq: '', memLim: '', env: [], ports: [], mounts: [], command: '', args: '', priv: false, probeType: 'none', probePath: '', probePort: '', probeExec: '', probeDelay: 5, probePeriod: 10 }, i, true)).join('')}` : ''}
    </section>
    <section class="wl-sec" data-sec="storage" style="display:none">
      <div class="wl-sub-title">存储卷定义（Pod 级）</div>
      <div id="wl-volumes">${F.volumes.map((v, i) => `
        <div class="wl-vol-row" data-vi="${i}">
          <div class="field"><label>卷名</label><input class="input" name="vname_${i}" value="${h(v.name)}" placeholder="data"/></div>
          <div class="field"><label>类型</label><select class="select" name="vtype_${i}">${VOL_TYPES.map(([val, t]) => `<option value="${val}" ${v.type === val ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
          <div class="field"><label>来源（hostPath 路径 / PVC 名称 / ConfigMap 名称 / Secret 名称）</label><input class="input" name="vdetail_${i}" value="${h(v.detail)}" placeholder="/data 或 my-pvc"/></div>
          <button class="button small" type="button" data-vol-del="${i}" title="移除该卷">移除</button>
        </div>`).join('') || '<div class="empty">暂无存储卷</div>'}</div>
      <button class="button small" type="button" id="wl-vol-add">${I('plus')} 添加存储卷</button>
      <div class="page-notice mt12">emptyDir 无需来源；hostPath/PVC/ConfigMap/Secret 需填写来源名称。修改存储卷会影响所有挂载它的容器，请同步更新容器页签中的「挂载卷」。</div>
    </section>
    <section class="wl-sec" data-sec="related" style="display:none">
      <div id="wl-related-body"><div class="empty">点击「关联资源」页签加载 ConfigMap / Secret / Service</div></div>
    </section>
    ${kind === 'DaemonSet' ? `
    <section class="wl-sec" data-sec="update" style="display:none">
      <div class="wl-grid3">
        <div class="field"><label>更新策略</label><select class="select" name="dsStrategy"><option ${F.dsStrategy === 'RollingUpdate' ? 'selected' : ''}>RollingUpdate</option><option ${F.dsStrategy === 'OnDelete' ? 'selected' : ''}>OnDelete</option></select></div>
        <div class="field"><label>maxUnavailable</label><input class="input" name="dsMaxUnavailable" value="${h(F.dsMaxUnavailable)}" placeholder="1 或 10%"/></div>
        <div></div>
      </div>
    </section>` : ''}
    <section class="wl-sec" data-sec="sched" style="display:none">
      <div class="wl-grid3">
        ${kind === 'StatefulSet' ? `<div class="field"><label>serviceName 关联 Service</label><input class="input" name="serviceName" value="${h(F.serviceName)}" placeholder="my-svc"/></div>` : ''}
        <div class="field"><label>ServiceAccount</label><input class="input" name="serviceAccount" value="${h(F.serviceAccount)}" placeholder="default"/></div>
        <div class="field"><label>优雅终止（秒）</label><input type="number" class="input" name="grace" min="0" max="600" value="${F.grace}"/></div>
        <div class="field"><label>重启策略</label><select class="select" name="restartPolicy">${['Always', 'OnFailure', 'Never'].map((v) => `<option ${F.restartPolicy === v ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
      </div>
      <div class="field"><label>imagePullSecrets（逗号分隔）</label><input class="input" name="pullSecrets" value="${h(F.pullSecrets)}"/></div>
      <div class="field"><label>nodeSelector 节点选择</label>${KV_TABLE_HTML('wl-nodeselector', F.nodeSelector, { kTitle: '节点标签键', vTitle: '值' })}<div class="field-help">例如 kubernetes.io/os=linux、disktype=ssd；删除全部行表示移除。</div></div>
    </section>
    ${kind === 'Deployment' ? `
    <section class="wl-sec" data-sec="update" style="display:none">
      <div class="wl-grid3">
        <div class="field"><label>策略</label><select class="select" name="strategy"><option ${F.strategy === 'RollingUpdate' ? 'selected' : ''}>RollingUpdate</option><option ${F.strategy === 'Recreate' ? 'selected' : ''}>Recreate</option></select></div>
        <div class="field"><label>maxSurge</label><input class="input" name="maxSurge" value="${h(F.maxSurge)}" placeholder="25% 或数字"/></div>
        <div class="field"><label>maxUnavailable</label><input class="input" name="maxUnavailable" value="${h(F.maxUnavailable)}"/></div>
      </div>
      <div class="wl-grid3">
        <div class="field"><label>minReadySeconds</label><input type="number" class="input" name="minReady" min="0" value="${F.minReady}"/></div>
        <div class="field"><label>revisionHistoryLimit</label><input type="number" class="input" name="revHist" min="0" value="${F.revHist}"/></div>
        <div class="field"><label>progressDeadlineSeconds</label><input type="number" class="input" name="progDeadline" min="30" value="${F.progDeadline}"/></div>
      </div>
    </section>` : ''}
    ${kind === 'Job' ? `
    <section class="wl-sec" data-sec="job" style="display:none">
      <div class="wl-grid3">
        <div class="field"><label>parallelism 并行数</label><input type="number" class="input" name="parallelism" min="0" value="${h(F.parallelism)}" placeholder="留空用默认"/></div>
        <div class="field"><label>completions 完成数</label><input type="number" class="input" name="completions" min="0" value="${h(F.completions)}" placeholder="留空用默认"/></div>
        <div class="field"><label>backoffLimit 重试上限</label><input type="number" class="input" name="backoffLimit" min="0" value="${h(F.backoffLimit)}" placeholder="6"/></div>
      </div>
      <div class="wl-grid3">
        <div class="field"><label>ttlSecondsAfterFinished（秒）</label><input type="number" class="input" name="ttl" min="0" value="${h(F.ttl)}" placeholder="留空不移除"/></div>
        <div class="field"><label>activeDeadlineSeconds</label><input type="number" class="input" name="jobDeadline" min="1" value="${h(F.jobDeadline)}" placeholder="留空不限"/></div>
        <div></div>
      </div>
      <div class="page-notice">注意：Job 的 Pod 模板（镜像/命令）修改只影响之后新建的 Pod；已完成的 Job 通常不会重建。</div>
    </section>` : ''}
    ${isCron ? `
    <section class="wl-sec" data-sec="cron" style="display:none">
      <div class="field"><label>cron 表达式（分 时 日 月 周）</label><input class="input" name="cronSchedule" value="${h(F.cronSchedule)}" placeholder="0 * * * *"/></div>
      <div class="wl-grid3">
        <div class="field"><label>并发策略</label><select class="select" name="cronConcurrency">${['Allow', 'Forbid', 'Replace'].map((v) => `<option ${F.cronConcurrency === v ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
        <div class="field"><label>保留历史（成功 Job）</label><input type="number" class="input" name="cronHistory" min="0" value="${F.cronHistory}"/></div>
        <div class="field"><label>activeDeadlineSeconds</label><input type="number" class="input" name="cronDeadline" min="1" value="${F.cronDeadline}"/></div>
      </div>
      <label class="k8s-check"><input type="checkbox" name="cronSuspend" ${F.cronSuspend ? 'checked' : ''}/> suspend 暂停调度</label>
    </section>` : ''}
    <section class="wl-sec" data-sec="yaml" style="display:none"><div id="wl-yaml-preview"><div class="empty">点击「生成预览」查看将提交的 Patch</div></div><div style="margin-top:10px"><button class="button small" type="button" id="wl-preview">生成预览</button></div></section>
    </form>
    <div class="k8s-confirm" style="margin-top:12px">${I('info')}<div><b>保存将生成 strategic-merge-patch</b>：仅提交修改过的字段（容器按 name 合并），status 与系统字段不受影响。应用后触发滚动更新，可在「回滚」中回到上一版本。</div></div>
    <div class="modal-footer"><button class="button" data-action="close-modal">取消</button><button class="button primary" id="wl-save">${I('check')} 保存并应用</button></div>`, null, 1080);

  // ---------- KV 表格初始化与增删 ----------
  const KV_INIT = kvInitData(F);
  const KV_OPTS = KV_PH;
  const kvSeq = {};
  const kvInit = (id) => {
    const box = modalRoot.querySelector('#' + id + '-body');
    if (!box) return;
    const pairs = KV_INIT[id] || {};
    kvSeq[id] = 0;
    const entries = Object.entries(pairs);
    if (!entries.length) { box.innerHTML = '<div class="kv-empty">暂无数据，点「添加一行」新增</div>'; return; }
    box.innerHTML = entries.map(([k, v], i) => KV_ROW_HTML(id, k, v, i, KV_OPTS[id] || {})).join('');
  };
  modalRoot.querySelectorAll('[data-kv]').forEach((t) => kvInit(t.dataset.kv));
  modalRoot.querySelectorAll('[data-kv-add]').forEach((btn) => btn.addEventListener('click', () => {
    const id = btn.dataset.kvAdd;
    const box = modalRoot.querySelector('#' + id + '-body');
    if (!box) return;
    const empty = box.querySelector('.kv-empty');
    if (empty) empty.remove();
    const holder = document.createElement('div');
    holder.innerHTML = KV_ROW_HTML(id, '', '', kvSeq[id]++, KV_OPTS[id] || {});
    box.appendChild(holder.firstElementChild);
    const first = box.querySelector('.kv-row .kv-k');
    if (first) first.focus();
  }));
  modalRoot.querySelectorAll('[data-kv-del]').forEach((btn) => btn.addEventListener('click', () => {
    const id = btn.dataset.kvDel;
    const box = modalRoot.querySelector('#' + id + '-body');
    const row = btn.closest ? btn.closest('.kv-row') : null;
    if (row) row.remove();
    if (box && !box.querySelector('.kv-row')) box.innerHTML = '<div class="kv-empty">暂无数据，点「添加一行」新增</div>';
  }));

  // ---------- 多列表格（端口 / 挂载卷）初始化与增删 ----------
  const MULTI_COLS_BY_ID = {};
  const MULTI_INIT = {};
  F.containers.forEach((c, i) => {
    MULTI_COLS_BY_ID[`ports_${i}`] = PORT_COLS;
    MULTI_COLS_BY_ID[`mounts_${i}`] = MOUNT_COLS;
    MULTI_INIT[`ports_${i}`] = (c.ports || []).map((p) => ({ name: p.name || '', port: String(p.port ?? ''), protocol: p.protocol || 'TCP', expose: p.expose || 'none', nodePort: p.nodePort || '' }));
    MULTI_INIT[`mounts_${i}`] = (c.mounts || []).map((m) => ({ name: m.name || '', path: m.path || '', ro: m.ro ? 'ro' : 'rw' }));
  });
  const multiSeq = {};
  const multiInit = (id) => {
    const box = modalRoot.querySelector('#' + id + '-body');
    if (!box) return;
    const rows = MULTI_INIT[id] || [];
    multiSeq[id] = 0;
    if (!rows.length) { box.innerHTML = '<div class="kv-empty">暂无数据，点「添加一行」新增</div>'; return; }
    box.innerHTML = rows.map((v, i) => MULTI_ROW_HTML(id, v, MULTI_COLS_BY_ID[id] || [], i)).join('');
  };
  modalRoot.querySelectorAll('[data-multi]').forEach((t) => multiInit(t.dataset.multi));
  modalRoot.querySelectorAll('[data-multi-add]').forEach((btn) => btn.addEventListener('click', () => {
    const id = btn.dataset.multiAdd;
    const box = modalRoot.querySelector('#' + id + '-body');
    if (!box) return;
    const empty = box.querySelector('.kv-empty');
    if (empty) empty.remove();
    const holder = document.createElement('div');
    const cols = MULTI_COLS_BY_ID[id] || [];
    const def = {};
    cols.forEach((c) => { if (c.options) def[c.key] = c.options[0][0]; });
    if (id.startsWith('ports_')) { def.expose = 'none'; def.protocol = 'TCP'; }
    holder.innerHTML = MULTI_ROW_HTML(id, def, cols, multiSeq[id]++);
    box.appendChild(holder.firstElementChild);
    const first = box.querySelector('.multi-row .input');
    if (first) first.focus();
  }));
  modalRoot.querySelectorAll('[data-multi-del]').forEach((btn) => btn.addEventListener('click', () => {
    const id = btn.dataset.multiDel;
    const box = modalRoot.querySelector('#' + id + '-body');
    const row = btn.closest ? btn.closest('.multi-row') : null;
    if (row) row.remove();
    if (box && !box.querySelector('.multi-row')) box.innerHTML = '<div class="kv-empty">暂无数据，点「添加一行」新增</div>';
  }));
  // 「暴露方式」变化时，动态显示/隐藏节点端口列（条件列）
  const refreshMultiRow = (row, id) => {
    const cols = MULTI_COLS_BY_ID[id] || [];
    const sel = row.querySelector('[data-mk="expose"]');
    if (!sel) return;
    const values = {};
    row.querySelectorAll('[data-mk]').forEach((el) => { values[el.dataset.mk] = el.value; });
    const idx = row.children.length - 1;   // 末尾是删除按钮
    const nodeCol = cols.findIndex((c) => c.key === 'nodePort');
    if (nodeCol < 0) return;
    const existing = row.querySelector('[data-mk="nodePort"]');
    const shouldShow = values.expose === 'NodePort';
    if (shouldShow && !existing) {
      const holder = document.createElement('div');
      holder.innerHTML = `<input class="input" data-mc="${h(id)}" data-mk="nodePort" data-mi="0" value="" placeholder="30080" spellcheck="false"/>`;
      const input = holder.firstElementChild;
      row.insertBefore(input, row.children[idx] || null);
    } else if (!shouldShow && existing) {
      existing.remove();
    }
  };
  modalRoot.querySelectorAll('[data-mk="expose"]').forEach((sel) => sel.addEventListener('change', () => {
    const row = sel.closest ? sel.closest('.multi-row') : null;
    if (row) refreshMultiRow(row, sel.dataset.mc);
  }));

  // ---------- Tab 切换 ----------
  // 关联资源页签首次打开时懒加载（避免打开编辑器就拉一堆资源）
  const loadRelatedSection = (window.REL && window.REL.setupRelatedSection)
    ? window.REL.setupRelatedSection(kind, name, namespace) : null;
  modalRoot.querySelectorAll('.wl-tabs .tab').forEach((tab) => tab.addEventListener('click', () => {
    modalRoot.querySelectorAll('.wl-tabs .tab').forEach((x) => x.classList.toggle('active', x === tab));
    modalRoot.querySelectorAll('.wl-sec').forEach((s) => { s.style.display = s.dataset.sec === tab.dataset.wt ? '' : 'none'; });
    if (tab.dataset.wt === 'yaml') buildPatch(true);
    if (tab.dataset.wt === 'related' && loadRelatedSection) loadRelatedSection();
  }));

  const formEl = () => modalRoot.querySelector('#wl-form');
  // 存储卷：直接在 DOM 上增删行（新增行用自增索引，不影响已填内容）
  let volSeq = F.volumes.length;
  const volRowHTML = (i) => `
    <div class="wl-vol-row" data-vi="${i}">
      <div class="field"><label>卷名</label><input class="input" name="vname_${i}" placeholder="data"/></div>
      <div class="field"><label>类型</label><select class="select" name="vtype_${i}">${VOL_TYPES.map(([val, t]) => `<option value="${val}">${t}</option>`).join('')}</select></div>
      <div class="field"><label>来源（hostPath 路径 / PVC 名称 / ConfigMap 名称 / Secret 名称）</label><input class="input" name="vdetail_${i}" placeholder="/data 或 my-pvc"/></div>
      <button class="button small" type="button" data-vol-del="${i}" title="移除该卷">移除</button>
    </div>`;
  const volAdd = modalRoot.querySelector('#wl-vol-add');
  if (volAdd) volAdd.addEventListener('click', () => {
    const box = modalRoot.querySelector('#wl-volumes');
    if (box && box.querySelector('.empty')) box.innerHTML = '';
    if (!box) return;
    const holder = document.createElement('div');
    holder.innerHTML = volRowHTML(volSeq);
    box.appendChild(holder.firstElementChild);
    volSeq++;
  });
  modalRoot.querySelectorAll('[data-vol-del]').forEach((btn) => btn.addEventListener('click', () => {
    const row = btn.closest('.wl-vol-row');
    if (row) row.remove();
    const box = modalRoot.querySelector('#wl-volumes');
    if (box && !box.querySelector('.wl-vol-row')) box.innerHTML = '<div class="empty">暂无存储卷</div>';
  }));
  const num = (n, d) => { const el = formEl().querySelector(`[name="${n}"]`); if (!el || el.value === '') return d; const x = Number(el.value); return Number.isFinite(x) ? x : d; };
  const str = (n, d) => { const el = formEl().querySelector(`[name="${n}"]`); return el ? el.value.trim() : d; };
  const containerCount = () => ({ main: F.containers.length, init: F.initImages.length });

  /** 从表单收集变更，返回 strategic-merge-patch（无变更时为空对象）。 */
  function buildPatch(previewOnly) {
    const patch = { metadata: {}, spec: {} };
    const labels = kvCollect(modalRoot, 'wl-labels');
    if (JSON.stringify(labels) !== JSON.stringify(F.labels)) patch.metadata.labels = labels;

    if (kind !== 'DaemonSet' && kind !== 'CronJob') {
      const replicas = num('replicas', F.replicas);
      if (replicas !== F.replicas) patch.spec.replicas = replicas;
    }

    const specPatch = {};
    const sa = str('serviceAccount', F.serviceAccount);
    if (sa !== F.serviceAccount) specPatch.serviceAccountName = sa || null;
    const grace = num('grace', F.grace);
    if (grace !== F.grace) specPatch.terminationGracePeriodSeconds = grace;
    const rp = str('restartPolicy', F.restartPolicy);
    if (rp !== F.restartPolicy) specPatch.restartPolicy = rp;
    const pulls = str('pullSecrets', F.pullSecrets).split(',').map((s) => s.trim()).filter(Boolean);
    if (pulls.join(',') !== F.pullSecrets) specPatch.imagePullSecrets = pulls.length ? pulls.map((n) => ({ name: n })) : null;
    const nodeSelector = kvCollect(modalRoot, 'wl-nodeselector');
    if (JSON.stringify(nodeSelector) !== JSON.stringify(F.nodeSelector)) specPatch.nodeSelector = Object.keys(nodeSelector).length ? nodeSelector : null;
    if (kind === 'StatefulSet') { const svc = str('serviceName', F.serviceName); if (svc !== F.serviceName) specPatch.serviceName = svc || null; }
    // 存储卷（按 DOM 行读取，支持增删）
    if (modalRoot.querySelector('#wl-volumes')) {
      const vols = [];
      modalRoot.querySelectorAll('.wl-vol-row').forEach((row) => {
        const name = (row.querySelector('input[name^="vname_"]') || {}).value?.trim();
        const type = (row.querySelector('select[name^="vtype_"]') || {}).value || 'emptyDir';
        const detail = (row.querySelector('input[name^="vdetail_"]') || {}).value?.trim() || '';
        if (!name) return;
        const v = { name };
        if (type === 'emptyDir') v.emptyDir = {};
        else if (type === 'hostPath') v.hostPath = { path: detail || '/' };
        else if (type === 'pvc') v.persistentVolumeClaim = { claimName: detail };
        else if (type === 'configMap') v.configMap = { name: detail };
        else if (type === 'secret') v.secret = { secretName: detail };
        else return;
        vols.push(v);
      });
      const orig = JSON.stringify(F.volumes.map(({ name, type, detail }) => ({ name, type, detail })).sort((a, b) => a.name.localeCompare(b.name)));
      const now = JSON.stringify(vols.map((v) => ({ name: v.name, type: v.emptyDir ? 'emptyDir' : v.hostPath ? 'hostPath' : v.persistentVolumeClaim ? 'pvc' : v.configMap ? 'configMap' : v.secret ? 'secret' : 'other', detail: v.hostPath ? v.hostPath.path : v.persistentVolumeClaim ? v.persistentVolumeClaim.claimName : v.configMap ? v.configMap.name : v.secret ? v.secret.secretName : '' })).sort((a, b) => a.name.localeCompare(b.name)));
      if (orig !== now) specPatch.volumes = vols;
    }

    // 容器（strategic merge 按 name 合并；仅提交变更字段）
    const collect = (isInit) => {
      const out = [];
      const count = isInit ? containerCount().init : containerCount().main;
      for (let i = 0; i < count; i++) {
        const suffix = `${i}_${isInit ? 1 : 0}`;
        const orig = isInit ? { name: (obj.spec.jobTemplate ? podSpec : podSpec).initContainers[i].name, image: F.initImages[i] } : F.containers[i];
        const cc = { name: orig.name };
        const img = str(`img_${suffix}`, orig.image);
        if (img !== orig.image) cc.image = img;
        if (!isInit) {
          const c = F.containers[i];
          const cpuR = str(`cpuR_${suffix}`, c.cpuReq); const cpuL = str(`cpuL_${suffix}`, c.cpuLim);
          const memR = str(`memR_${suffix}`, c.memReq); const memL = str(`memL_${suffix}`, c.memLim);
          if (cpuR !== c.cpuReq || cpuL !== c.cpuLim || memR !== c.memReq || memL !== c.memLim) {
            cc.resources = {};
            if (cpuR !== c.cpuReq || memR !== c.memReq) cc.resources.requests = { ...(c.cpuReq !== cpuR ? { cpu: cpuR || null } : {}), ...(c.memReq !== memR ? { memory: memR || null } : {}) };
            if (cpuL !== c.cpuLim || memL !== c.memLim) cc.resources.limits = { ...(c.cpuLim !== cpuL ? { cpu: cpuL || null } : {}), ...(c.memLim !== memL ? { memory: memL || null } : {}) };
          }
          const envMap = kvCollect(modalRoot, `env_${i}`);
          const origEnv = (c.env || []).reduce((acc, e) => { acc[e.name] = e.value; return acc; }, {});
          if (JSON.stringify(envMap) !== JSON.stringify(origEnv)) {
            cc.env = Object.entries(envMap).map(([name, value]) => ({ name, value: String(value) }));
          }
          // 端口（多列表格：名称 / 容器端口 / 协议 / 暴露方式 / 节点端口）
          const portRows = multiCollect(modalRoot, `ports_${i}`, PORT_COLS);
          const origPorts = (c.ports || []).map((p) => `${p.name || ''}:${p.port}:${p.protocol || 'TCP'}`).join('|');
          const nowPorts = portRows.map((p) => `${p.name || ''}:${p.port}:${p.protocol || 'TCP'}`).join('|');
          if (origPorts !== nowPorts) {
            cc.ports = portRows.filter((p) => p.port).map((p) => ({ ...(p.name ? { name: p.name } : {}), containerPort: Number(p.port), protocol: p.protocol || 'TCP' }));
          }
          const cmd = str(`cmd_${i}`, c.command); const args = str(`args_${i}`, c.args);
          if (cmd !== c.command) cc.command = cmd ? cmd.split(/\s+/) : null;
          if (args !== c.args) cc.args = args ? args.split(/\s+/) : null;
          const privEl = formEl().querySelector(`[name="priv_${i}"]`);
          if (privEl && privEl.checked !== c.priv) cc.securityContext = { privileged: privEl.checked };
          // 健康检查
          const ptype = (formEl().querySelector(`[name="ptype_${i}"]`) || {}).value || 'none';
          const ppath = ((formEl().querySelector(`[name="ppath_${i}"]`) || {}).value || '').trim();
          const pport = ((formEl().querySelector(`[name="pport_${i}"]`) || {}).value || '').trim();
          const pexec = ((formEl().querySelector(`[name="pexec_${i}"]`) || {}).value || '').trim();
          const pdelay = Number((formEl().querySelector(`[name="pdelay_${i}"]`) || {}).value || 5);
          const pperiod = Number((formEl().querySelector(`[name="pperiod_${i}"]`) || {}).value || 10);
          if (ptype !== c.probeType || ppath !== c.probePath || String(pport) !== String(c.probePort) || pexec !== c.probeExec || pdelay !== c.probeDelay || pperiod !== c.probePeriod) {
            const probe = ptype === 'none' ? null : {
              initialDelaySeconds: pdelay, periodSeconds: pperiod,
              ...(ptype === 'http' ? { httpGet: { path: ppath || '/', port: /^\d+$/.test(pport) ? Number(pport) : (pport || 80) } } : {}),
              ...(ptype === 'tcp' ? { tcpSocket: { port: /^\d+$/.test(pport) ? Number(pport) : (pport || 80) } } : {}),
              ...(ptype === 'exec' ? { exec: { command: pexec ? pexec.split(/\s+/) : ['true'] } } : {})
            };
            cc.readinessProbe = probe;
            cc.livenessProbe = probe ? { ...probe, initialDelaySeconds: Math.max(pdelay, 15) } : null;
          }
          // 挂载卷（多列表格：卷名 / 挂载路径 / 读写）
          const mountRows = multiCollect(modalRoot, `mounts_${i}`, MOUNT_COLS);
          const origMounts = (c.mounts || []).map((m) => `${m.name}:${m.path}:${m.ro ? 'ro' : 'rw'}`).join('|');
          const nowMounts = mountRows.map((m) => `${m.name}:${m.path}:${m.ro || 'rw'}`).join('|');
          if (origMounts !== nowMounts) {
            cc.volumeMounts = mountRows.filter((m) => m.name && m.path).map((m) => ({ name: m.name, mountPath: m.path, ...(m.ro === 'ro' ? { readOnly: true } : {}) }));
          }
        }
        if (Object.keys(cc).length > 1) out.push(cc);
      }
      return out;
    };
    const mainPatch = collect(false);
    if (mainPatch.length) specPatch.containers = mainPatch;
    const initPatch = collect(true);
    if (initPatch.length) specPatch.initContainers = initPatch;

    // 组装：普通工作负载 → spec.template；CronJob → spec.jobTemplate.spec.template
    let templatePatch = null;
    if (Object.keys(specPatch).length) templatePatch = { spec: specPatch };
    const podLabels = kvCollect(modalRoot, 'wl-podlabels');
    if (JSON.stringify(podLabels) !== JSON.stringify(F.podLabels)) templatePatch = { ...(templatePatch || {}), metadata: { labels: podLabels } };
    if (templatePatch) {
      if (isCron) patch.spec.jobTemplate = { spec: { template: templatePatch } };
      else patch.spec.template = templatePatch;
    }
    if (kind === 'Deployment') {
      const strategy = str('strategy', F.strategy);
      const surge = str('maxSurge', F.maxSurge); const unavail = str('maxUnavailable', F.maxUnavailable);
      if (strategy !== F.strategy || surge !== F.maxSurge || unavail !== F.maxUnavailable) {
        const st = { type: strategy };
        if (strategy === 'RollingUpdate') st.rollingUpdate = { maxSurge: /^\d+$/.test(surge) ? Number(surge) : surge, maxUnavailable: /^\d+$/.test(unavail) ? Number(unavail) : unavail };
        patch.spec.strategy = st;
      }
      const mr = num('minReady', F.minReady); if (mr !== F.minReady) patch.spec.minReadySeconds = mr;
      const rh = num('revHist', F.revHist); if (rh !== F.revHist) patch.spec.revisionHistoryLimit = rh;
      const pd = num('progDeadline', F.progDeadline); if (pd !== F.progDeadline) patch.spec.progressDeadlineSeconds = pd;
    }
    if (kind === 'DaemonSet') {
      const dsType = str('dsStrategy', F.dsStrategy);
      const dsMax = str('dsMaxUnavailable', String(F.dsMaxUnavailable));
      if (dsType !== F.dsStrategy || dsMax !== String(F.dsMaxUnavailable)) {
        patch.spec.updateStrategy = { type: dsType, ...(dsType === 'RollingUpdate' ? { rollingUpdate: { maxUnavailable: /^\d+$/.test(dsMax) ? Number(dsMax) : dsMax } } : {}) };
      }
    }
    if (kind === 'Job') {
      const par = str('parallelism', String(F.parallelism));
      const comp = str('completions', String(F.completions));
      const bo = str('backoffLimit', String(F.backoffLimit));
      const ttl = str('ttl', String(F.ttl));
      const jdl = str('jobDeadline', String(F.jobDeadline));
      if (par !== String(F.parallelism)) patch.spec.parallelism = par === '' ? null : Number(par);
      if (comp !== String(F.completions)) patch.spec.completions = comp === '' ? null : Number(comp);
      if (bo !== String(F.backoffLimit)) patch.spec.backoffLimit = bo === '' ? null : Number(bo);
      if (ttl !== String(F.ttl)) patch.spec.ttlSecondsAfterFinished = ttl === '' ? null : Number(ttl);
      if (jdl !== String(F.jobDeadline)) patch.spec.activeDeadlineSeconds = jdl === '' ? null : Number(jdl);
    }
    if (isCron) {
      const sched = str('cronSchedule', F.cronSchedule);
      const conc = str('cronConcurrency', F.cronConcurrency);
      const hist = num('cronHistory', F.cronHistory);
      const deadline = num('cronDeadline', F.cronDeadline);
      const suspend = !!formEl().querySelector('[name="cronSuspend"]').checked;
      const jobSpec = {};
      if (sched !== F.cronSchedule) patch.spec.schedule = sched;
      if (conc !== F.cronConcurrency) jobSpec.concurrencyPolicy = conc;
      if (hist !== F.cronHistory) jobSpec.successfulJobsHistoryLimit = hist;
      if (deadline !== F.cronDeadline) jobSpec.activeDeadlineSeconds = deadline || null;
      if (suspend !== F.cronSuspend) jobSpec.suspend = suspend;
      if (Object.keys(jobSpec).length) patch.spec.jobTemplate = { ...(patch.spec.jobTemplate || {}), spec: { ...(patch.spec.jobTemplate && patch.spec.jobTemplate.spec || {}), ...jobSpec } };
    }
    for (const k of Object.keys(patch.spec)) { }
    if (!Object.keys(patch.spec).length) delete patch.spec;
    if (!Object.keys(patch.metadata).length) delete patch.metadata;
    const hasChanges = Object.keys(patch).length > 0;
    if (previewOnly) {
      const yamlText = hasChanges ? yamlDump({ apiVersion: obj.apiVersion || 'apps/v1', kind, metadata: { name, namespace, ...(patch.metadata || {}) }, spec: patch.spec || {} }) : '# 没有修改任何字段';
      document.getElementById('wl-yaml-preview').innerHTML = codeBlock(yamlText, 'strategic-merge-patch（将提交的内容）');
    }
    return { patch, hasChanges };
  }

  document.getElementById('wl-preview').addEventListener('click', () => {
    modalRoot.querySelectorAll('.wl-tabs .tab').forEach((x) => x.classList.toggle('active', x.dataset.wt === 'yaml'));
    modalRoot.querySelectorAll('.wl-sec').forEach((s) => { s.style.display = s.dataset.sec === 'yaml' ? '' : 'none'; });
    buildPatch(true);
  });

  document.getElementById('wl-save').addEventListener('click', async () => {
    const { patch, hasChanges } = buildPatch(false);
    // 收集「暴露方式」→ Service 同步计划（暴露方式属于 Service 层，不在容器 patch 内）
    const svcPlan = buildServicePlan();
    // 收集关联资源（ConfigMap / Secret / Service）的变更
    const relatedPatches = (window.REL && window.REL.collectRelatedPatches)
      ? window.REL.collectRelatedPatches(window.REL.state.data, namespace) : [];
    if (!hasChanges && !svcPlan && !relatedPatches.length) return toast('没有修改任何字段', true);
    const svcNote = svcPlan ? `\n将同步 Service ${svcPlan.name}（${svcPlan.mode}）：${svcPlan.ports.length} 个端口。` : '';
    const relNote = relatedPatches.length ? `\n将一并保存 ${relatedPatches.length} 个关联资源：${relatedPatches.map((x) => x.kind + '/' + x.name).join('、')}` : '';
    if (!confirm(`确认将以上变更应用到 ${kind} ${namespace}/${name}？${svcNote}${relNote}\n该操作会触发滚动更新。`)) return;
    const btn = document.getElementById('wl-save'); btn.disabled = true; btn.textContent = '应用中…';
    try {
      // 1) 关联资源先保存（ConfigMap / Secret 内容变更不影响工作负载启动）
      if (relatedPatches.length) {
        const r = await kapi(`/clusters/${cid()}/related-save`, 'POST', { items: relatedPatches });
        const failed = (r.results || []).filter((x) => !x.ok);
        if (failed.length) {
          throw new Error(`关联资源保存失败 ${failed.length} 个：${failed.map((f) => f.kind + '/' + f.name + '（' + (f.error || '') + '）').join('；')}`);
        }
        toast(`已更新 ${r.succeeded} 个关联资源`);
      }
      // 2) 工作负载
      if (hasChanges) {
        await kapi(`/clusters/${cid()}/object`, 'PATCH', { kind: String(kind).toLowerCase() + 's', name, namespace, patch, contentType: 'application/strategic-merge-patch+json', confirm: true });
      }
      if (svcPlan) {
        const r = await kapi(`/clusters/${cid()}/service-sync`, 'POST', {
          name: svcPlan.name, namespace, mode: svcPlan.mode, selector: svcPlan.selector,
          ports: svcPlan.ports, labels: svcPlan.labels, confirm: true
        });
        toast(`Service ${svcPlan.name} 已${r && r.action === 'created' ? '创建' : '更新'}（${svcPlan.mode}）`);
      }
      if (hasChanges) toast(`${kind} ${name} 已更新，滚动更新进行中`);
      closeModal(); K8S.cache = {}; S.summaryAt = 0; refreshView();
    } catch (e) { toast(e.message, true); btn.disabled = false; btn.textContent = '保存并应用'; }
  });

  /**
   * 根据端口表里的「暴露方式」生成 Service 同步计划。
   * 没有端口选择暴露（全部为 none）且没有现存 Service 时返回 null（不做任何 Service 操作）。
   */
  function buildServicePlan() {
    const all = [];
    F.containers.forEach((c, i) => {
      const rows = multiCollect(modalRoot, `ports_${i}`, PORT_COLS);
      for (const p of rows) if (p.port) all.push({ ...p, container: c.name });
    });
    const exposed = all.filter((p) => p.expose && p.expose !== 'none');
    if (!exposed.length) {
      // 全部未暴露：若原本存在 NodePort/LoadBalancer Service，需要降级为 ClusterIP（或提示）
      if (svcType === 'NodePort' || svcType === 'LoadBalancer') {
        return { name: serviceName, mode: 'ClusterIP', selector: {}, ports: [], labels: {}, downgrade: true };
      }
      return null;
    }
    // 暴露方式取「最高级」：LoadBalancer > NodePort > ClusterIP（同一 Service 只能一种 type）
    const modes = exposed.map((p) => p.expose);
    const mode = modes.includes('LoadBalancer') ? 'LoadBalancer' : modes.includes('NodePort') ? 'NodePort' : 'ClusterIP';
    const ports = exposed.map((p) => ({
      name: p.name || undefined,
      port: Number(p.port),
      targetPort: Number(p.port),
      protocol: p.protocol || 'TCP',
      ...(mode === 'NodePort' && p.nodePort ? { nodePort: Number(p.nodePort) } : {})
    }));
    // Service selector：取工作负载的 pod 模板标签
    const selector = {};
    for (const [k, v] of Object.entries(F.podLabels || {})) selector[k] = v;
    if (!Object.keys(selector).length) selector['app'] = name;
    return { name: serviceName, mode, ports, selector, labels: { ...(F.labels || {}) } };
  }
}

async function k8sClustersPage() {
  await loadClusters();
  const rows = S.clusters.map((c) => `<tr>
    <td class="name-col"><b>${h(c.name)}</b>${S.clusterId === c.id ? chip('当前', 'blue') : ''}<div class="k8s-sub">${h(c.remark || '')}</div></td>
    <td>${h(c.server || '—')}${c.insecure ? chip('跳过 TLS 校验', 'amber') : ''}</td>
    <td>${h(c.context || '—')}${c.contexts && c.contexts.length > 1 ? `<div class="k8s-sub">${c.contexts.length} 个 context</div>` : ''}<div class="k8s-sub">默认 NS：${h(c.namespace || 'default')}</div></td>
    <td>${h(c.auth || '—')}</td>
    <td>${c.lastError ? chip(c.lastError, 'red') : c.lastVersion ? chip(c.lastVersion, 'green') : chip('未测试', '')}${c.lastCheck ? `<div class="k8s-sub">${fmt(c.lastCheck)}</div>` : ''}</td>
    <td><div class="inline-actions"><button class="button small primary" data-action="k8s-use" data-id="${c.id}">进入管理</button><button class="button small" data-action="k8s-test-one" data-id="${c.id}">测试</button><button class="button small" data-action="k8s-edit-cluster" data-id="${c.id}">编辑</button>${S.meta.exportEnabled ? `<button class="button small" data-action="k8s-export" data-id="${c.id}">导出</button>` : ''}<button class="button small danger" data-action="k8s-del-cluster" data-id="${c.id}">${I('trash')}</button></div></td></tr>`).join('');
  return `${S.clusters.length ? '' : `<div class="mode-bar">${I('info')} 还没有接入集群。支持 Rancher / k3s / kubeadm / 云厂商导出的 kubeconfig：token、客户端证书、exec 插件（aws / gke / kubelogin）、代理与多 context。</div>`}
    <div class="toolbar"><div><div class="content-title">已接入集群（${S.clusters.length}）</div><div class="content-note">凭据保存在服务端 data/k8s-clusters.json，不会出现在 /api/state 与备份快照中</div></div><button class="button primary" data-action="k8s-add-cluster">${I('plus')} 接入集群</button></div>
    ${S.clusters.length ? `<div class="panel table-shell flush"><table class="data-table"><thead><tr><th>集群名称</th><th>API Server</th><th>Context / 默认 NS</th><th>认证方式</th><th>连接状态</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>` : ''}
    <div class="settings-grid mt14">
      <section class="panel"><div class="panel-head"><div><div class="panel-title">安全开关</div><div class="panel-desc">由服务端环境变量控制，修改 .env 后重启生效</div></div></div>
        ${[['写操作总开关', S.meta.mutations ? '已开启（可执行变更）' : '已关闭（纯只读）', S.meta.mutations], ['服务端文件导入', S.meta.fileImport ? '允许' : '禁止（K8S_ALLOW_FILE_IMPORT=1 开启）', S.meta.fileImport], ['凭据导出', S.meta.exportEnabled ? '允许' : '禁止（K8S_ALLOW_EXPORT=1 开启）', S.meta.exportEnabled], ['HTTP 集群地址', '默认要求 HTTPS（K8S_ALLOW_HTTP_CLUSTERS=1 放宽）', false], ['审计', '所有动作写入日志中心（type=k8s）', true]].map(([k, v, ok]) => `<div class="settings-row"><span>${k}</span><span class="${ok ? 'green' : 'amber'}">${h(v)}</span></div>`).join('')}
        <p class="page-notice mt12">建议：生产环境先以 K8S_ALLOW_MUTATIONS=0 只读运行验证，再按需开启写操作；删除 / 驱逐 / apply 均需界面二次确认。</p></section>
      <section class="panel"><div class="panel-head"><div><div class="panel-title">kubeconfig 支持范围</div></div></div>
        ${[['server', 'Rancher 导入的 https://…/k8s/clusters/c-xxx 前缀会自动保留'], ['certificate-authority(-data)', '内联 base64 或引用本地文件均可'], ['token / client-certificate', '静态 Bearer Token 与双向证书'], ['exec 插件', 'aws eks get-token、gke-gcloud-auth-plugin、kubelogin 等（需服务端可执行该命令）'], ['proxy-url / HTTPS_PROXY', '按 context 或环境变量走代理（HTTP CONNECT / SOCKS5）'], ['insecure-skip-tls-verify', '自签证书集群可用，界面会标注风险'], ['多 context', '接入后在顶部下拉直接切换']].map(([k, v]) => `<div class="settings-row"><span><b>${h(k)}</b></span><span class="k8s-tip">${h(v)}</span></div>`).join('')}</section>
    </div>`;
}

async function k8sOverviewPage() {
  await loadClusters();
  const data = await loadSummary();
  const h2 = data.health; const cap = data.capacity;
  const cpuPct = pctOf(data.usage.cpuM, cap.allocCpuM); const memPct = pctOf(data.usage.mem, cap.allocMem);
  const reqCpuPct = pctOf(data.requests.cpuM, cap.allocCpuM); const reqMemPct = pctOf(data.requests.mem, cap.allocMem);
  const roles = data.nodeRoles || [];
  const nsDist = data.nsDistribution || [];
  return `${clusterBar()}
    <div class="ksp-cluster-bar">
      <div class="ksp-cluster-bar-main">
        <span class="ksp-cluster-icon">${I('globe')}</span>
        <div>
          <div class="ksp-cluster-name">${h((data.cluster || {}).name || '集群')}</div>
          <div class="ksp-cluster-meta">${h((data.cluster || {}).server || '')} · ${h((data.version || {}).gitVersion || '')}${(data.version || {}).platform ? ' · ' + h(data.version.platform) : ''}</div>
        </div>
      </div>
      <div class="ksp-cluster-chips">
        ${roles.map((r) => chip(r.role + ' × ' + r.count, 'blue')).join('')}
        ${chip('节点 ' + h2.nodesReady + '/' + h2.nodes, h2.nodesReady === h2.nodes ? 'green' : 'red')}
        ${chip('命名空间 ' + h2.namespaces, '')}
      </div>
      <div class="ksp-cluster-right">
        <button class="button small" data-action="go" data-page="k8s-projects">${I('folder')} 项目</button>
        <button class="button small" data-action="go" data-page="k8s-topology">${I('layers')} 拓扑</button>
        <button class="button small primary" data-action="ksp-create-workload">${I('plus')} 创建工作负载</button>
      </div>
    </div>
    <div class="info-cards">
      <div class="info-card"><div class="info-card-label">节点 Ready</div><div class="info-card-number ${h2.nodesReady === h2.nodes ? 'green' : 'red'}">${h2.nodesReady}/${h2.nodes}</div><div class="info-card-foot">${h2.nodesSchedulingDisabled ? h2.nodesSchedulingDisabled + ' 个已封锁' : '全部可调度'}</div></div>
      <div class="info-card"><div class="info-card-label">容器组</div><div class="info-card-number ${h2.podsAbnormal ? 'amber' : 'green'}">${h2.podsRunning}/${h2.pods}</div><div class="info-card-foot">Running · 异常 ${h2.podsAbnormal}</div></div>
      <div class="info-card"><div class="info-card-label">CPU 实时用量</div><div class="info-card-number">${cpuText(data.usage.cpuM)}</div><div class="info-card-foot">${bar(cpuPct, cpuPct + '% / 可分配 ' + cpuText(cap.allocCpuM))}</div></div>
      <div class="info-card"><div class="info-card-label">内存实时用量</div><div class="info-card-number">${memText(data.usage.mem)}</div><div class="info-card-foot">${bar(memPct, memPct + '% / 可分配 ' + memText(cap.allocMem))}</div></div>
      <div class="info-card"><div class="info-card-label">Requests 汇总</div><div class="info-card-number">${cpuText(data.requests.cpuM)}</div><div class="info-card-foot">${bar(reqCpuPct, `CPU ${reqCpuPct}% · 内存 ${reqMemPct}%`)}<div class="k8s-sub">内存 ${memText(data.requests.mem)} · Limits ${memText(data.requests.memLimit)}</div></div></div>
      <div class="info-card"><div class="info-card-label">Warning 事件</div><div class="info-card-number ${h2.warnings ? 'red' : 'green'}">${h2.warnings}</div><div class="info-card-foot">Service ${h2.services} · Ingress ${h2.ingresses} · PVC未绑定 ${h2.pvcsPending}</div></div>
      <div class="info-card"><div class="info-card-label">工作负载</div><div class="info-card-number">${(h2.deployments || 0) + (h2.statefulSets || 0) + (h2.daemonSets || 0) + (h2.jobs || 0) + (h2.cronJobs || 0)}</div><div class="info-card-foot">Deploy ${h2.deployments || 0} · STS ${h2.statefulSets || 0} · DS ${h2.daemonSets || 0} · Job ${h2.jobs || 0} · Cron ${h2.cronJobs || 0}</div></div>
    </div>
    <div class="section-grid">
      <div class="panel"><div class="panel-head"><div><div class="panel-title">节点状态与水位</div><div class="panel-desc">${h(data.version.gitVersion || '')} · 指标采集 ${fmt(data.metricsCollectedAt)}${h2.metricsAvailable ? '' : ' · 无 metrics-server'}</div></div><button class="link-action" data-action="go" data-page="k8s-nodes">节点管理 ${I('chevron')}</button></div>
        ${tableHTML([{ title: '节点', render: (n) => `<b>${h(n.name)}</b> <span class="k8s-sub">${h((n.roles || []).join(',') || 'worker')}</span>` }, { title: '状态', render: (n) => phaseTag(n.status) + (n.unschedulable ? chip('已封锁', 'amber') : '') }, { title: 'CPU', render: (n) => bar(n.usage.cpuPct, `${n.usage.cpuPct}%`) }, { title: '内存', render: (n) => bar(n.usage.memPct, `${n.usage.memPct}%`) }, { title: 'Pod', render: (n) => `${n.podCount}/${n.allocatable.pods || '—'}` }], data.nodes, '没有节点数据') }</div>
      <div class="panel"><div class="panel-head"><div><div class="panel-title">工作负载健康</div><div class="panel-desc">异常 = 副本未就绪 / 失败 / 已暂停</div></div><button class="link-action" data-action="go" data-page="k8s-workloads">工作负载 ${I('chevron')}</button></div>
        ${tableHTML([{ title: '类型', render: (w) => `<b>${h(w.kind)}</b>` }, { title: '总数', render: (w) => `${w.total}${w.error ? chip('无权限', 'amber') : ''}` }, { title: '异常', render: (w) => `<span class="${w.abnormal.length ? 'red' : 'green'}"><b>${w.abnormal.length}</b></span>` }, { title: '异常明细', render: (w) => `<span class="k8s-msg">${h(w.abnormal.join('、') || '—')}</span>` }], data.workloads, '无') }
        <div class="k8s-phases">${Object.entries(data.phaseCount || {}).map(([k, v]) => `${phaseTag(k)} <b>${v}</b>`).join(' ')}</div></div>
    </div>
    <div class="section-grid">
      <div class="panel"><div class="panel-head"><div><div class="panel-title">项目（命名空间）资源分布</div><div class="panel-desc">按 Pod 数排序</div></div><button class="link-action" data-action="go" data-page="k8s-projects">全部项目 ${I('chevron')}</button></div>
        ${tableHTML([{ title: '项目', render: (n) => `<b>${h(n.name)}</b> ${phaseTag(n.status)}` }, { title: 'Pod', render: (n) => n.pods }, { title: 'Deployment', render: (n) => n.deployments || 0 }, { title: 'Service', render: (n) => n.services || 0 }, { title: 'Ingress', render: (n) => n.ingresses || 0 }, { title: 'PVC', render: (n) => n.pvc || 0 }, { title: '占比', render: (n) => bar(pctOf(n.pods, data.health.pods), n.pods + ' 个') }], nsDist, '无') }</div>
      <div class="panel"><div class="panel-head"><div><div class="panel-title">高重启 / 高负载容器组</div><div class="panel-desc">优先排查</div></div><button class="link-action" data-action="go" data-page="k8s-pods">容器组 ${I('chevron')}</button></div>
        ${tableHTML([{ title: '名称', render: (p) => `<b>${h(p.name)}</b><div class="k8s-sub">${h(p.namespace)}</div>` }, { title: '状态', render: (p) => phaseTag(p.phase) }, { title: '重启', render: (p) => `<span class="${p.restarts ? 'red' : ''}">${p.restarts}</span>` }, { title: 'CPU', render: (p) => cpuText(p.cpuM) }, { title: '内存', render: (p) => memText(p.mem) }], data.hotPods, '无') }</div>
    </div>
    <div class="panel"><div class="panel-head"><div><div class="panel-title">最近集群事件</div><div class="panel-desc">Warning 优先</div></div><button class="link-action" data-action="go" data-page="k8s-events">事件中心 ${I('chevron')}</button></div>
      ${tableHTML([{ title: '级别', render: (e) => chip(e.type, e.type === 'Warning' ? 'red' : '') }, { title: '时间', render: (e) => fmt(e.time) }, { title: '原因', render: (e) => `<b>${h(e.reason)}</b>` }, { title: '对象', render: (e) => `${h(e.object)}<div class="k8s-sub">${h(e.namespace)}</div>` }, { title: '次数', render: (e) => e.count }, { title: '来源', render: (e) => h(e.source || '—') }, { title: '信息', render: (e) => `<span class="k8s-msg">${h(e.message)}</span>` }], data.events.slice(0, 15), '暂无事件') }</div>
    ${Object.values(data.errors || {}).filter(Boolean).length ? `<div class="page-notice">${I('info')} 部分资源读取受限：${h(Object.entries(data.errors).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join(' | '))}</div>` : ''}`;
}

async function k8sNodesPage() {
  await loadClusters();
  const data = await loadSummary(true);
  const rows = data.nodes.map((n) => `<tr>
    <td class="name-col"><b>${h(n.name)}</b><div class="k8s-sub">${h((n.roles || []).join(',') || 'worker')} · ${h(n.version)}</div></td>
    <td>${phaseTag(n.status)}${n.unschedulable ? chip('SchedulingDisabled', 'amber') : ''}</td>
    <td>${h(n.addresses || '—')}<div class="k8s-sub">${h(n.os)} · ${h(n.runtime)} · ${h(n.arch)}</div></td>
    <td>${bar(n.usage.cpuPct, `${cpuText(n.usage.cpuM)} / ${cpuText(n.alloc.cpuM)}`)}</td>
    <td>${bar(n.usage.memPct, `${memText(n.usage.mem)} / ${memText(n.alloc.mem)}`)}</td>
    <td>${bar(n.requested.cpuPct, `CPU 请求 ${cpuText(n.requested.cpuM)}`)}<div class="k8s-sub">内存请求 ${memText(n.requested.mem)}</div></td>
    <td>${n.podCount} / ${n.allocatable.pods || '—'}</td>
    <td>${ago(n.age)}</td>
    <td><div class="inline-actions">
      <button class="button small primary" data-action="k8s-node-detail" data-name="${h(n.name)}">${I('info')} 详情页</button><button class="button small" data-action="k8s-describe" data-kind="nodes" data-name="${h(n.name)}">${I('info')} 详情</button>
      <button class="button small" data-action="k8s-node-events" data-name="${h(n.name)}">事件</button>
      ${nodeTerminalButton(n)}
      <button class="button small" data-action="k8s-node-pods" data-name="${h(n.name)}">Pod</button>
      <button class="button small" data-action="k8s-cordon" data-name="${h(n.name)}" data-unschedulable="${n.unschedulable ? 1 : 0}">${n.unschedulable ? '解除封锁' : '封锁'}</button>
      <button class="button small danger" data-action="k8s-drain" data-name="${h(n.name)}">驱逐</button>
      <button class="button small" data-action="k8s-label-node" data-name="${h(n.name)}">标签</button>
      <button class="button small danger" data-action="k8s-delete" data-kind="nodes" data-name="${h(n.name)}">${I('trash')}</button>
    </div></td></tr>`).join('');
  const unhealthy = data.nodes.filter((n) => n.status !== 'Ready' || n.unschedulable);
  const badConditions = data.nodes.flatMap((n) => (n.conditions || []).filter((c) => c.type !== 'Ready' && c.status === 'True').map((c) => ({ node: n.name, ...c })));
  return `${clusterBar()}
    <div class="info-cards">
      <div class="info-card"><div class="info-card-label">节点总数</div><div class="info-card-number">${data.nodes.length}</div><div class="info-card-foot">Ready ${data.health.nodesReady}</div></div>
      <div class="info-card"><div class="info-card-label">可分配 CPU</div><div class="info-card-number">${cpuText(data.capacity.allocCpuM)}</div><div class="info-card-foot">实时已用 ${cpuText(data.usage.cpuM)}</div></div>
      <div class="info-card"><div class="info-card-label">可分配内存</div><div class="info-card-number">${memText(data.capacity.allocMem)}</div><div class="info-card-foot">实时已用 ${memText(data.usage.mem)}</div></div>
      <div class="info-card"><div class="info-card-label">异常节点</div><div class="info-card-number ${unhealthy.length ? 'red' : 'green'}">${unhealthy.length}</div><div class="info-card-foot">NotReady 或已封锁</div></div>
    </div>
    ${unhealthy.length ? `<div class="mode-bar">${I('alert')} 需要关注：${h(unhealthy.map((n) => `${n.name}(${n.unschedulable ? 'SchedulingDisabled' : n.status})`).join('、'))}</div>` : ''}
    <div class="toolbar"><div><div class="content-title">节点列表</div><div class="content-note">CPU / 内存来自 metrics-server；「请求」为该节点 Pod requests 汇总，用于评估还能调度多少</div></div><button class="button" data-action="k8s-nodes-csv">${I('download')} 导出 CSV</button></div>
    <div class="panel table-shell flush"><table class="data-table"><thead><tr><th>节点</th><th>状态</th><th>地址 / 系统</th><th>CPU 实时</th><th>内存实时</th><th>资源请求</th><th>Pod</th><th>运行时长</th><th>操作</th></tr></thead><tbody>${rows || '<tr><td colspan="9" class="empty">没有节点，或当前凭据无 nodes 权限</td></tr>'}</tbody></table></div>
    ${badConditions.length ? `<div class="panel mt12"><div class="panel-title">节点异常条件</div>${badConditions.map((c) => `<div class="settings-row"><span>${h(c.node)} · ${h(c.type)}</span><span class="red">${h(c.reason || c.message || 'True')}</span></div>`).join('')}</div>` : ''}`;
}

/* 工作负载列表的列显示设置：勾选决定显示哪些列，选择存 localStorage */
const WL_COLS = [
  { key: 'name', title: '名称', always: true },
  { key: 'ready', title: '就绪' },
  { key: 'replicas', title: '副本' },
  { key: 'images', title: '镜像' },
  { key: 'strategy', title: '策略 / 调度' },
  { key: 'conditions', title: '条件' },
  { key: 'age', title: '运行时长' },
  { key: 'actions', title: '操作', always: true }
];
const WL_COLS_KEY = 'gx.k8s.workload.cols';
function loadWlCols() {
  try {
    const raw = localStorage.getItem(WL_COLS_KEY);
    if (!raw) return WL_COLS.map((c) => c.key);
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr) || !arr.length) return WL_COLS.map((c) => c.key);
    const valid = arr.filter((k) => WL_COLS.some((c) => c.key === k));
    // 名称与操作列始终保留，防止失去主要入口
    for (const c of WL_COLS) if (c.always && !valid.includes(c.key)) valid.push(c.key);
    return WL_COLS.map((c) => c.key).filter((k) => valid.includes(k));
  } catch { return WL_COLS.map((c) => c.key); }
}
function saveWlCols(keys) {
  try { localStorage.setItem(WL_COLS_KEY, JSON.stringify(keys)); } catch { /* 隐私模式忽略 */ }
}
function openColumnPicker() {
  const current = loadWlCols();
  const items = WL_COLS.map((c) => `<label class="k8s-check" style="display:flex;align-items:center;gap:8px;padding:7px 0">
    <input type="checkbox" value="${c.key}" ${current.includes(c.key) ? 'checked' : ''} ${c.always ? 'disabled' : ''}/>
    <span>${h(c.title)}${c.always ? ' <span class="muted" style="font-size:11px">（必选）</span>' : ''}</span></label>`).join('');
  modal('显示列', `<div id="wl-col-list">${items}</div>
    <div class="modal-footer"><button class="button small" id="wl-col-all">全选</button><button class="button small" id="wl-col-mini">精简（名称 / 就绪 / 副本 / 操作）</button>
      <button class="button" data-action="close-modal">取消</button><button class="button primary" id="wl-col-save">应用</button></div>`, null, 460);
  const list = () => modalRoot.querySelector('#wl-col-list');
  const all = modalRoot.querySelector('#wl-col-all');
  if (all) all.addEventListener('click', () => { list().querySelectorAll('input:not([disabled])').forEach((i) => { i.checked = true; }); });
  const mini = modalRoot.querySelector('#wl-col-mini');
  if (mini) mini.addEventListener('click', () => {
    list().querySelectorAll('input').forEach((i) => { i.checked = i.disabled || ['name', 'ready', 'replicas', 'actions'].includes(i.value); });
  });
  const save = modalRoot.querySelector('#wl-col-save');
  if (save) save.addEventListener('click', () => {
    const keys = WL_COLS.map((c) => c.key).filter((k) => {
      const input = list().querySelector(`input[value="${k}"]`);
      return input && (input.checked || (WL_COLS.find((c) => c.key === k) || {}).always);
    });
    saveWlCols(keys);
    closeModal();
    refreshView();
    toast(`已应用显示列（${keys.length} 列）`);
  });
}

async function k8sWorkloadsPage() {
  await loadClusters();
  if (!KIND_TABS.workloads.some(([v]) => v === S.kind)) S.kind = 'deployments';
  const allRows = await loadResources();
  const meta = S.listMeta || {};
  // 默认只显示副本数为 1 的负载（DaemonSet/CronJob/Job 无 replicas 概念，一律显示）
  const singleOnly = wlSingleReplica();
  const rows = singleOnly
    ? allRows.filter((r) => r.replicas === 1 || r.replicas === undefined || r.replicas === null)
    : allRows;
  const hiddenByReplica = allRows.length - rows.length;
  const abnormal = rows.filter((r) => r.abnormal);
  const allCols = {
    name: { title: '名称', render: (w) => `<b>${h(w.name)}</b>${w.paused ? chip('已暂停', 'amber') : ''}${w.suspend ? chip('suspend', 'amber') : ''}<div class="k8s-sub">${h(w.namespace)} · ${w.containerCount || 0} 容器 · ${h((w.selector || '').slice(0, 40))}</div>` },
    ready: { title: '就绪', render: (w) => `<span class="${w.abnormal ? 'red' : 'green'}"><b>${h(w.ready)}</b></span>` },
    replicas: { title: '副本', render: (w) => w.replicas ?? '—' },
    images: { title: '镜像', render: (w) => `<span class="k8s-msg" title="${h((w.images || []).join('\n'))}">${h((w.images || []).join('\n') || '—')}</span>` },
    strategy: { title: '策略 / 调度', render: (w) => `${h(w.strategy || '—')}${w.schedule ? `<div class="k8s-sub">cron: ${h(w.schedule)}${w.concurrency && w.concurrency !== 'Allow' ? ' · ' + h(w.concurrency) : ''}</div>` : ''}${w.lastSchedule ? `<div class="k8s-sub">上次调度：${fmt(w.lastSchedule)}</div>` : ''}${w.revision ? `<div class="k8s-sub">revision ${h(w.revision)}</div>` : ''}` },
    conditions: { title: '条件', render: (w) => (w.conditions || []).map((c) => `<div class="k8s-sub ${(c.type === 'Available' || c.type === 'Complete') && c.status === 'True' ? 'green' : c.status === 'True' ? 'amber' : 'muted'}" title="${h(c.message)}">${h(c.type)}=${h(c.status)}${c.reason ? ' (' + h(c.reason) + ')' : ''}</div>`).join('') || '—' },
    age: { title: '运行时长', render: (w) => ago(w.age) },
    actions: { title: '操作', render: (w) => `<div class="inline-actions">
      <button class="button small primary" data-action="k8s-workload-detail" data-kind="${h((meta.resource || '').toLowerCase())}" data-name="${h(w.name)}" data-ns="${h(w.namespace)}">${I('info')} 详情</button>
      ${WL_EDITABLE.includes(w.kind) ? `<button class="button small" data-action="k8s-edit" data-kind="${h(w.kind)}" data-name="${h(w.name)}" data-ns="${h(w.namespace)}">${I('edit')} 编辑</button>` : ''}
      ${['Deployment', 'StatefulSet', 'ReplicaSet'].includes(w.kind) ? `<button class="button small" data-action="k8s-scale" data-kind="${h(meta.resource)}" data-name="${h(w.name)}" data-ns="${h(w.namespace)}" data-replicas="${w.replicas ?? 1}">副本</button>` : ''}
      ${['Deployment', 'StatefulSet', 'DaemonSet'].includes(w.kind) ? `<button class="button small" data-action="k8s-restart" data-kind="${h(meta.resource)}" data-name="${h(w.name)}" data-ns="${h(w.namespace)}">重启</button>` : ''}
      ${w.kind === 'Deployment' ? `<button class="button small" data-action="k8s-revisions" data-name="${h(w.name)}" data-ns="${h(w.namespace)}">回滚</button>` : ''}
      ${w.kind === 'CronJob' ? `<button class="button small" data-action="k8s-suspend" data-name="${h(w.name)}" data-ns="${h(w.namespace)}" data-suspend="${w.suspend ? 0 : 1}">${w.suspend ? '恢复' : '暂停'}</button>` : ''}
      ${['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob'].includes(w.kind) ? `<button class="button small" data-action="k8s-clone" data-kind="${h(meta.resource)}" data-name="${h(w.name)}" data-ns="${h(w.namespace)}">克隆</button>` : ''}
      ${opButtons(meta, w, '', { compact: true })}</div>` }
  };
  const visible = loadWlCols();
  const cols = WL_COLS.filter((c) => visible.includes(c.key)).map((c) => allCols[c.key]);
  const hiddenCount = WL_COLS.length - cols.length;
  // 批量操作：勾选列 + 选中计数
  const batchSel = (window.BATCH && window.BATCH.state) ? window.BATCH.state.selected : new Map();
  const selCount = batchSel.size;
  const kindOf = meta.resource || S.kind || 'deployments';
  const selectCol = {
    title: '<input type="checkbox" data-action="k8s-batch-all" title="全选本页"/>',
    render: (w) => {
      const k = `${kindOf}|${w.namespace || ''}|${w.name}`;
      const on = batchSel.has(k);
      return `<input type="checkbox" data-action="k8s-batch-pick" data-kind="${kindOf}" data-ns="${h(w.namespace || '')}" data-name="${h(w.name)}" ${on ? 'checked' : ''}/>`;
    }
  };
  const colsWithSel = [selectCol, ...cols];
  return `${clusterBar()}
    <div class="toolbar"><div class="toolbar-left">${nsSelect(KIND_TABS.workloads)}<input class="input search" placeholder="标签选择器，如 app=web,env=prod" data-kfilter="label" value="${h(S.label)}"/></div>
      <div class="toolbar-right"><button class="button primary" data-action="ksp-create-workload">${I('plus')} 创建工作负载</button>${selCount ? `<span class="k8s-meta">已选 ${selCount} 项</span><button class="button" data-action="k8s-batch-label">批量标签</button><button class="button" data-action="k8s-batch-annotate">批量注解</button><button class="button" data-action="k8s-batch-clear">清空选择</button>` : ''}<button class="button" data-action="k8s-single-replica" title="默认只显示副本数为 1 的负载">${I('sliders')} ${singleOnly ? '仅副本=1' : '显示全部'}${hiddenByReplica ? `（已隐藏 ${hiddenByReplica}）` : ''}</button><button class="button" data-action="k8s-cols">${I('settings')} 显示列${hiddenCount ? `（${cols.length}/${WL_COLS.length}）` : ''}</button><span class="k8s-meta">共 ${rows.length} 项${meta.remaining ? `（集群还有 ${meta.remaining} 项未取回）` : ''}${abnormal.length ? ` · <span class="red">${abnormal.length} 项异常</span>` : ''}</span></div></div>
    ${abnormal.length ? `<div class="mode-bar">${I('alert')} 未达期望副本或已暂停：${h(abnormal.map((a) => `${a.namespace}/${a.name}`).slice(0, 10).join('、'))}${abnormal.length > 10 ? ' …' : ''}</div>` : ''}
    ${tableHTML(colsWithSel, rows, `没有 ${meta.kind || S.kind} 资源${S.namespace ? `（命名空间 ${S.namespace}）` : ''}`, 'wl-table wl-cols-' + (cols.length + 1))}`;
}

async function k8sPodsPage() {
  await loadClusters();
  S.kind = 'pods';
  const rows = await loadResources('pods');
  const meta = S.listMeta || {};
  const bad = rows.filter((p) => !['Running', 'Succeeded'].includes(p.phase));
  const shown = S.query ? rows.filter((p) => `${p.name} ${p.namespace} ${p.node} ${p.podIP} ${p.owner}`.toLowerCase().includes(S.query.toLowerCase())) : rows;
  const cols = [
    { title: '名称', render: (p) => `<b>${h(p.name)}</b><div class="k8s-sub">${h(p.namespace)} · ${h(p.owner || '无控制器')}</div>` },
    { title: '状态', render: (p) => phaseTag(p.phase) + (p.ready !== `${p.containerCount}/${p.containerCount}` ? chip(p.ready, 'amber') : '') },
    { title: '重启', render: (p) => `<span class="${p.restarts > 5 ? 'red' : p.restarts ? 'amber' : ''}">${p.restarts}</span>` },
    { title: '节点', render: (p) => h(p.node || '—') },
    { title: 'IP', render: (p) => `${h(p.podIP || '—')}<div class="k8s-sub">host ${h(p.hostIP || '—')}</div>` },
    { title: 'CPU', render: (p) => `${cpuText(p.usage.cpuM)}<div class="k8s-sub">req ${cpuText(p.requests.cpuM)}</div>` },
    { title: '内存', render: (p) => `${memText(p.usage.mem)}<div class="k8s-sub">req ${memText(p.requests.mem)}</div>` },
    { title: 'QoS', render: (p) => chip(p.qos || '—', p.qos === 'Guaranteed' ? 'green' : p.qos === 'BestEffort' ? 'amber' : '') },
    { title: '容器', render: (p) => (p.containers || []).map((c) => `<div class="k8s-sub ${c.ready ? 'green' : 'red'}">${h(c.name)}: ${h(c.state)}${c.restarts ? ` ×${c.restarts}` : ''}</div>`).join('') },
    { title: '运行时长', render: (p) => ago(p.age) },
    { title: '操作', render: (p) => `<div class="inline-actions">
      <button class="button small primary" data-action="pod-detail" data-name="${h(p.name)}" data-ns="${h(p.namespace)}">${I('info')} 详情</button>
      <button class="button small" data-action="k8s-logs" data-name="${h(p.name)}" data-ns="${h(p.namespace)}" data-containers="${h((p.containers || []).map((c) => c.name).join(','))}">${I('list')} 日志</button>
      ${terminalButton(p)}${filesButton(p)}${opButtons(meta, p)}</div>` }
  ];
  return `${clusterBar()}
    <div class="toolbar"><div class="toolbar-left">${nsSelect()}<input class="input search" placeholder="标签选择器 app=web" data-kfilter="label" value="${h(S.label)}"/><input class="input search" placeholder="按名称/节点/IP 过滤（本地）" data-kfilter="query" value="${h(S.query)}"/></div>
      <div class="toolbar-right"><span class="k8s-meta">共 ${rows.length} 个${bad.length ? ` · <span class="red">${bad.length} 个异常</span>` : ''}${meta.remaining ? ` · 集群还有 ${meta.remaining} 个未取回` : ''}</span><button class="button" data-action="k8s-pods-csv">${I('download')} CSV</button></div></div>
    ${bad.length ? `<div class="mode-bar">${I('alert')} 异常容器组：${h(bad.slice(0, 8).map((p) => `${p.namespace}/${p.name}(${p.phase})`).join('、'))}${bad.length > 8 ? ' …' : ''}</div>` : ''}
    ${tableHTML(cols, shown, '没有匹配的容器组')}`;
}

async function k8sNetworkPage() {
  await loadClusters();
  if (!KIND_TABS.network.some(([v]) => v === S.kind)) S.kind = 'services';
  const rows = await loadResources();
  const meta = S.listMeta || {};
  const cols = {
    services: [{ title: '名称', render: (s) => `<b>${h(s.name)}</b><div class="k8s-sub">${h(s.namespace)}</div>` }, { title: '类型', render: (s) => chip(s.type, s.type === 'LoadBalancer' ? 'blue' : s.type === 'ExternalName' ? 'amber' : '') }, { title: 'ClusterIP', render: (s) => h(s.clusterIP || '—') }, { title: '外部地址', render: (s) => h(s.loadBalancer || s.externalIPs || s.externalName || '—') }, { title: '端口映射', render: (s) => `<span class="k8s-msg">${h(s.ports || '—')}</span>` }, { title: 'Selector', render: (s) => `<span class="k8s-sub">${h(s.selector || '—')}</span>` }, { title: '会话亲和', render: (s) => h(s.sessionAffinity || '—') }],
    ingresses: [{ title: '名称', render: (i) => `<b>${h(i.name)}</b><div class="k8s-sub">${h(i.namespace)}</div>` }, { title: 'Class', render: (i) => chip(i.class || '—') }, { title: '域名', render: (i) => `<span class="k8s-msg">${h(i.hosts || '—')}</span>` }, { title: 'ADDRESS', render: (i) => h(i.addresses || '—') }, { title: '转发规则', render: (i) => (i.rules || []).map((r) => `<div class="k8s-sub"><b>${h(r.host)}</b>${(r.paths || []).map((pp) => `<div>${h(pp)}</div>`).join('')}</div>`).join('') || '—' }, { title: 'TLS', render: (i) => (i.tls || []).map((t) => `<div class="k8s-sub">${h(t)}</div>`).join('') || '—' }],
    horizontalpodautoscalers: [{ title: '名称', render: (x) => `<b>${h(x.name)}</b><div class="k8s-sub">${h(x.namespace)}</div>` }, { title: '目标', render: (x) => h((x.extra || {}).target || '—') }, { title: '副本区间', render: (x) => h((x.extra || {}).range || '—') }, { title: '当前/期望', render: (x) => h((x.extra || {}).current || '—') }, { title: '指标', render: (x) => `<span class="k8s-sub">${h((x.extra || {})['spec.metrics'] || '—')}</span>` }],
    _default: [{ title: '名称', render: (x) => `<b>${h(x.name)}</b><div class="k8s-sub">${h(x.namespace || '（集群级）')}</div>` }, { title: '状态', render: (x) => phaseTag(x.phase || '—') }, { title: '摘要', render: (x) => `<span class="k8s-msg">${h(Object.entries(x.extra || {}).map(([k, v]) => `${k}=${v}`).join(' '))}</span>` }],
    _age: { title: '运行时长', render: (x) => ago(x.age) }
  };
  const base = (cols[meta.resource] || cols._default).concat([cols._age, { title: '操作', render: (x) => opButtons(meta, x) }]);
  return `${clusterBar()}
    <div class="toolbar"><div class="toolbar-left">${nsSelect(KIND_TABS.network)}<input class="input search" placeholder="标签选择器" data-kfilter="label" value="${h(S.label)}"/></div><div class="toolbar-right"><span class="k8s-meta">共 ${rows.length} 项</span></div></div>
    ${meta.resource === 'endpointslices' || meta.resource === 'gatewayclasses' ? `<div class="page-notice">${I('info')} 若集群未安装对应资源（如 Gateway API），列表为空属正常。</div>` : ''}
    ${tableHTML(base, rows, `没有 ${meta.kind || S.kind}（${S.namespace || '全部命名空间'}）`)}
    <div class="page-notice mt12">提示：Service 点「详情」会一并拉取 Endpoints 与 HPA，可直接确认后端 Pod 是否已挂载；Ingress 的转发规则来自 spec.rules。</div>`;
}

async function k8sStoragePage() {
  await loadClusters();
  if (!KIND_TABS.storage.some(([v]) => v === S.kind)) S.kind = 'persistentvolumeclaims';
  const rows = await loadResources();
  const meta = S.listMeta || {};
  const cols = {
    persistentvolumeclaims: [{ title: '名称', render: (p) => `<b>${h(p.name)}</b><div class="k8s-sub">${h(p.namespace)}</div>` }, { title: '状态', render: (p) => phaseTag(p.status) }, { title: '容量', render: (p) => `${h(p.capacity || '—')}${p.want && p.want !== p.capacity ? `<div class="k8s-sub">申请 ${h(p.want)}</div>` : ''}` }, { title: '访问模式', render: (p) => chip(p.accessModes || '—') }, { title: 'StorageClass', render: (p) => h(p.storageClass || '—') }, { title: '绑定 PV', render: (p) => h(p.volume || '—') }, { title: '模式', render: (p) => h(p.volumeMode || '—') }],
    persistentvolumes: [{ title: '名称', render: (p) => `<b>${h(p.name)}</b>` }, { title: '状态', render: (p) => phaseTag(p.status) }, { title: '容量', render: (p) => h(p.capacity || '—') }, { title: '访问模式', render: (p) => chip(p.accessModes || '—') }, { title: 'StorageClass', render: (p) => h(p.storageClass || '—') }, { title: 'Claim', render: (p) => h(p.claim || '—') }, { title: '回收策略', render: (p) => chip(p.reclaim, p.reclaim === 'Delete' ? 'amber' : '') }, { title: '驱动 / 路径', render: (p) => `<span class="k8s-sub">${h(p.driver || '')}${p.path ? ' · ' + h(String(p.path).slice(0, 40)) : ''}</span>` }],
    storageclasses: [{ title: '名称', render: (s) => `<b>${h(s.name)}</b>${s.default ? chip('default', 'blue') : ''}` }, { title: 'Provisioner', render: (s) => h(s.provisioner || '—') }, { title: '回收策略', render: (s) => chip(s.reclaim, s.reclaim === 'Delete' ? 'amber' : '') }, { title: '绑定模式', render: (s) => h(s.volumeBinding || '—') }, { title: '允许扩容', render: (s) => s.allowExpand ? '<span class="green">是</span>' : '否' }, { title: '参数数量', render: (s) => s.parameters }],
    _default: [{ title: '名称', render: (x) => `<b>${h(x.name)}</b><div class="k8s-sub">${h(x.namespace || '（集群级）')}</div>` }, { title: '状态', render: (x) => phaseTag(x.phase || '—') }, { title: '摘要', render: (x) => h(Object.entries(x.extra || {}).map(([k, v]) => `${k}=${v}`).join(' ')) }]
  };
  const base = (cols[meta.resource] || cols._default).concat([{ title: '运行时长', render: (x) => ago(x.age) }, { title: '操作', render: (x) => opButtons(meta, x) }]);
  const pending = meta.resource === 'persistentvolumeclaims' ? rows.filter((r) => r.status !== 'Bound') : [];
  return `${clusterBar()}
    <div class="toolbar"><div class="toolbar-left">${nsSelect(KIND_TABS.storage)}</div><div class="toolbar-right"><span class="k8s-meta">共 ${rows.length} 项</span></div></div>
    ${pending.length ? `<div class="mode-bar">${I('alert')} ${pending.length} 个 PVC 未绑定，常见原因：StorageClass 不存在、容量不足或供给器异常：${h(pending.slice(0, 6).map((p) => `${p.namespace}/${p.name}`).join('、'))}</div>` : ''}
    ${tableHTML(base, rows, `没有 ${meta.kind || S.kind}`)}`;
}

async function k8sConfigPage() {
  await loadClusters();
  if (!KIND_TABS.config.some(([v]) => v === S.kind)) S.kind = 'configmaps';
  const rows = await loadResources();
  const meta = S.listMeta || {};
  const isRbac = ['roles', 'clusterroles', 'rolebindings', 'clusterrolebindings'].includes(meta.resource);
  const cols = {
    configmaps: [{ title: '名称', render: (c) => `<b>${h(c.name)}</b><div class="k8s-sub">${h(c.namespace)}</div>` }, { title: '键数量', render: (c) => c.keys }, { title: '键名', render: (c) => `<span class="k8s-msg">${h((c.keyNames || []).join('、') || '—')}</span>` }, { title: '大小', render: (c) => (c.bytes / 1024).toFixed(1) + ' KB' }, { title: '不可变', render: (c) => (c.immutable ? chip('immutable', 'amber') : '—') }],
    secrets: [{ title: '名称', render: (s) => `<b>${h(s.name)}</b><div class="k8s-sub">${h(s.namespace)}</div>` }, { title: '类型', render: (s) => chip(s.type, /tls|dockerconfig/.test(s.type) ? 'blue' : '') }, { title: '键数量', render: (s) => s.keys }, { title: '键名', render: (s) => `<span class="k8s-msg">${h((s.keyNames || []).join('、') || '—')}</span>` }],
    serviceaccounts: [{ title: '名称', render: (x) => `<b>${h(x.name)}</b><div class="k8s-sub">${h(x.namespace)}</div>` }, { title: 'Secret 挂载', render: (x) => x.secrets ?? (x.extra && x.extra['spec.secrets']) ?? '—' }, { title: '自动挂载 Token', render: (x) => x.autoMount === false ? chip('关闭', 'amber') : '是' }],
    _default: [{ title: '名称', render: (x) => `<b>${h(x.name)}</b><div class="k8s-sub">${h(x.namespace || '（集群级）')}</div>` }, { title: '规则 / 主体', render: (x) => isRbac ? `<span class="k8s-msg">${h(x.roleRef || '')}${x.subjectCount ? ` · ${x.subjectCount} 主体` : ''}${x.ruleCount ? ` · ${x.ruleCount} 规则` : ''}</span>${(x.rules || []).length ? `<details class="k8s-details"><summary>展开规则</summary>${x.rules.map((r) => `<div class="k8s-sub">${h(r)}</div>`).join('')}</details>` : ''}${(x.subjects || []).length ? `<div class="k8s-sub">主体：${h(x.subjects.join('，'))}</div>` : ''}` : phaseTag(x.phase || '—') }],
  };
  const base = (cols[meta.resource] || cols._default).concat([{ title: '运行时长', render: (x) => ago(x.age) }, { title: '操作', render: (x) => opButtons(meta, x, ['configmaps', 'secrets'].includes(meta.resource) ? `<button class="button small" data-action="k8s-data" data-kind="${h(meta.resource)}" data-name="${h(x.name)}" data-ns="${h(x.namespace)}">${I('clipboard')} 数据</button>` : '') }]);
  return `${clusterBar()}
    <div class="toolbar"><div class="toolbar-left">${nsSelect(KIND_TABS.config)}<input class="input search" placeholder="标签选择器" data-kfilter="label" value="${h(S.label)}"/></div><div class="toolbar-right"><span class="k8s-meta">共 ${rows.length} 项</span></div></div>
    ${meta.resource === 'secrets' ? `<div class="mode-bar">${I('info')} Secret 列表默认不展示值。点「数据」会单独请求该对象并<b>记录到日志中心</b>，请避免在共享屏幕时操作。</div>` : ''}
    ${tableHTML(base, rows, `没有 ${meta.kind || S.kind}${meta.error ? '：' + h(meta.error) : ''}`)}`;
}

async function k8sEventsPage() {
  await loadClusters();
  if (!S.summary) { try { await loadSummary(); } catch { /* 总览失败不阻断事件页 */ } }
  const params = new URLSearchParams({ limit: '500' });
  if (S.namespace) params.set('namespace', S.namespace);
  if (S.eventType) params.set('type', S.eventType);
  const data = await kapi(`/clusters/${cid()}/events?${params}`);
  S.events = data.events || [];
  const nsList = (S.summary && S.summary.namespaces ? S.summary.namespaces.map((n) => n.name) : []);
  const filtered = S.query ? S.events.filter((e) => `${e.reason} ${e.message} ${e.object} ${e.namespace} ${e.source}`.toLowerCase().includes(S.query.toLowerCase())) : S.events;
  return `${clusterBar()}
    <div class="toolbar"><div class="toolbar-left">
      <select class="select" data-kfilter="namespace"><option value="">全部命名空间</option>${nsList.map((n) => `<option value="${h(n)}" ${S.namespace === n ? 'selected' : ''}>${h(n)}</option>`).join('')}</select>
      <select class="select" data-kfilter="eventType"><option value="">全部级别</option>${[['Warning', '仅 Warning'], ['Normal', '仅 Normal']].map(([v, t]) => `<option value="${v}" ${S.eventType === v ? 'selected' : ''}>${t}</option>`).join('')}</select>
      <input class="input search" placeholder="搜索原因 / 信息 / 对象" data-kfilter="query" value="${h(S.query)}"/></div>
      <div class="toolbar-right"><span class="k8s-meta">${filtered.length} 条 · Warning ${data.warnings}</span><button class="button" data-action="k8s-events-csv">${I('download')} 导出 CSV</button></div></div>
    ${tableHTML([{ title: '级别', render: (e) => chip(e.type, e.type === 'Warning' ? 'red' : '') }, { title: '时间', render: (e) => fmtFull(e.time) }, { title: '命名空间', render: (e) => h(e.namespace) }, { title: '对象', render: (e) => `<b>${h(e.object)}</b>` }, { title: '原因', render: (e) => h(e.reason) }, { title: '次数', render: (e) => e.count }, { title: '来源', render: (e) => h(e.source || '—') }, { title: '信息', render: (e) => `<span class="k8s-msg">${h(e.message)}</span>` }, { title: '操作', render: (e) => `<button class="button small" data-action="k8s-events-of" data-kind="${h((e.object || '/').split('/')[0].toLowerCase())}" data-name="${h((e.object || '/').split('/')[1] || '')}" data-ns="${h(e.namespace)}">对象详情</button>` }], filtered, '没有匹配事件（集群事件默认仅保留约 1 小时）')}`;
}

async function k8sCrdsPage() {
  await loadClusters();
  if (!S.crds) S.crds = (await kapi(`/clusters/${cid()}/crds`)).crds || [];
  const rows = S.crds.filter((c) => !S.query || `${c.group} ${c.kind} ${c.plural} ${c.shortNames}`.toLowerCase().includes(S.query.toLowerCase()));
  const browseKind = S.crdKind || '';
  let browse = '';
  if (browseKind) {
    try {
      S.kind = browseKind;
      const items = await loadResources(browseKind);
      const meta = S.listMeta || {};
      browse = `<div class="panel mt12"><div class="panel-head"><div><div class="panel-title">${h(meta.kind)} 实例</div><div class="panel-desc">${h(meta.group)}/${h(meta.version)} · ${items.length} 个${meta.namespaced ? '（Namespaced）' : '（Cluster 级）'}</div></div><button class="button small" data-action="k8s-crd-browse-clear">关闭</button></div>
        ${tableHTML([{ title: '名称', render: (x) => `<b>${h(x.name)}</b><div class="k8s-sub">${h(x.namespace || '（集群级）')}</div>` }, { title: '状态', render: (x) => phaseTag(x.phase || '—') }, { title: '摘要', render: (x) => `<span class="k8s-msg">${h(Object.entries(x.extra || {}).map(([k, v]) => `${k}=${v}`).join('  '))}</span>` }, { title: '运行时长', render: (x) => ago(x.age) }, { title: '操作', render: (x) => opButtons(meta, x) }], items, '该类型暂无实例') }</div>`;
    } catch (e) { browse = `<div class="mode-bar">${I('alert')} 读取 ${h(browseKind)} 失败：${h(e.message)}</div>`; }
  }
  return `${clusterBar()}
    <div class="toolbar"><div class="toolbar-left"><input class="input search" placeholder="搜索 group / kind / 复数名" data-kfilter="query" value="${h(S.query)}"/></div><div class="toolbar-right"><span class="k8s-meta">共 ${S.crds.length} 个 CRD</span><button class="button" data-action="k8s-crds-refresh">${I('refresh')} 重新加载</button></div></div>
    ${tableHTML([{ title: 'Kind', render: (c) => `<b>${h(c.kind)}</b><div class="k8s-sub">${h(c.singular || '')}${c.shortNames ? ' · ' + h(c.shortNames) : ''}</div>` }, { title: 'Group', render: (c) => h(c.group) }, { title: 'Plural', render: (c) => h(c.plural) }, { title: 'Version', render: (c) => chip(c.version || c.storedVersion || '—') }, { title: '作用域', render: (c) => chip(c.scope === 'Cluster' ? 'Cluster' : 'Namespaced', c.scope === 'Cluster' ? 'amber' : '') }, { title: '状态', render: (c) => (c.conditions || []).map((x) => chip(x, /Established=True|NamesAccepted=True/.test(x) ? 'green' : 'red')).join(' ') || '—' }, { title: '创建时间', render: (c) => fmt(c.createdAt) }, { title: '操作', render: (c) => `<button class="button small" data-action="k8s-browse-crd" data-kind="${h(c.plural + '.' + c.group)}" data-ns="${c.scope === 'Cluster' ? '' : (S.namespace || 'default')}">查看实例</button>` }], rows, '没有匹配的 CRD') }
    ${browse}`;
}

async function k8sApplyPage() {
  await loadClusters();
  if (!S.summary) { try { await loadSummary(); } catch { /* 忽略 */ } }
  const nsList = (S.summary && S.summary.namespaces ? S.summary.namespaces.map((n) => n.name) : ['default', 'kube-system']);
  return `${clusterBar()}
    <div class="toolbar"><div><div class="content-title">清单部署（kubectl apply 等价）</div><div class="content-note">支持多文档 YAML（--- 分隔）。已存在对象走 PUT 更新（configured），不存在走 POST 创建；建议先 dry-run。</div></div></div>
    <div class="k8s-apply-grid">
      <section class="panel"><div class="panel-head"><div><div class="panel-title">YAML 清单</div><div class="panel-desc">粘贴，或「从集群复制对象」后修改</div></div><div class="inline-actions"><button class="button small" data-action="k8s-apply-sample">示例</button><button class="button small" data-action="k8s-apply-pick">从集群复制…</button><button class="button small" data-action="k8s-apply-clear">清空</button></div></div>
        <textarea class="textarea k8s-yaml-input" id="k8s-apply-yaml" rows="24" spellcheck="false" placeholder="apiVersion: apps/v1&#10;kind: Deployment&#10;metadata:&#10;  name: my-app&#10;spec: …">${h(S.applyDraft)}</textarea></section>
      <section class="panel"><div class="panel-head"><div><div class="panel-title">执行选项</div></div></div>
        <div class="field"><label>默认命名空间（清单未声明 namespace 时使用）</label><select class="select" id="k8s-apply-ns">${nsList.map((n) => `<option value="${h(n)}" ${n === (S.applyNs || nsOf()) ? 'selected' : ''}>${h(n)}</option>`).join('')}</select></div>
        <label class="k8s-check"><input type="checkbox" id="k8s-apply-dry" ${S.applyDry ? 'checked' : ''}/> dry-run（仅服务端校验，不写入）</label>
        <label class="k8s-check"><input type="checkbox" id="k8s-apply-confirm" ${S.applyConfirm ? 'checked' : ''}/> 我已确认该清单内容及其影响</label>
        <div class="mt14"><button class="button primary" data-action="k8s-apply-run">${I('play')} 执行 apply</button></div>
        <div id="k8s-apply-result" class="mt14">${S.applyResult ? applyResultHTML(S.applyResult) : '<div class="page-notice">所有 apply 记录都会写入「日志中心」（类型 k8s），可追溯操作人与对象。</div>'}</div></section>
    </div>`;
}
function applyResultHTML(result) {
  return tableHTML([{ title: 'Kind', render: (r) => h(r.kind) }, { title: '名称', render: (r) => `<b>${h(r.name)}</b><div class="k8s-sub">${h(r.namespace || '')}</div>` }, { title: '结果', render: (r) => r.ok ? chip(r.action || 'ok', 'green') : chip('失败', 'red') }, { title: '说明', render: (r) => `<span class="k8s-msg">${h(r.error || '')}</span>` }], result.results || [], '无结果');
}

async function k8sConsolePage() {
  await loadClusters();
  const quick = [['/version', 'version'], ['/api/v1/nodes', 'nodes'], ['/api/v1/pods', 'pods'], ['/api/v1/namespaces', 'namespaces'], ['/apis', 'apis'], ['/apis/metrics.k8s.io/v1beta1/nodes', 'node-metrics'], ['/apis/apiextensions.k8s.io/v1/customresourcedefinitions', 'crds'], ['/api/v1/events?limit=50', 'events']];
  return `${clusterBar()}
    <div class="toolbar"><div><div class="content-title">API 调试台</div><div class="content-note">直连 kube-apiserver 原始路径，适合查看 CRD 实例、subresource 与集群端点。写操作需确认。</div></div></div>
    <section class="panel"><div class="k8s-console-form">
      <div class="k8s-console-row">
        <select class="select" id="k8s-raw-method">${['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => `<option ${m === S.rawMethod ? 'selected' : ''}>${m}</option>`).join('')}</select>
        <input class="input" id="k8s-raw-path" placeholder="/apis/<group>/<version>/namespaces/<ns>/<resource>" value="${h(S.rawPath)}"/>
        <select class="select" id="k8s-raw-type">${[['application/json', 'JSON'], ['application/yaml', 'YAML'], ['application/merge-patch+json', 'merge-patch'], ['application/strategic-merge-patch+json', 'strategic-merge-patch'], ['application/json-patch+json', 'JSON Patch']].map(([v, t]) => `<option value="${v}" ${v === S.rawType ? 'selected' : ''}>${t}</option>`).join('')}</select>
      </div>
      <div class="k8s-quick">${quick.map(([p, t]) => `<button class="button small" data-action="k8s-raw-pick" data-path="${h(p)}">${h(t)}</button>`).join('')}</div>
      <textarea class="textarea k8s-yaml-input" id="k8s-raw-body" rows="7" placeholder="请求体（JSON；YAML 请把类型选为 application/yaml）。GET 可留空" spellcheck="false">${h(S.rawBody)}</textarea>
      <div class="k8s-console-row"><label class="k8s-check"><input type="checkbox" id="k8s-raw-confirm" ${S.rawConfirm ? 'checked' : ''}/> 我确认执行该写操作（非 GET 必需）</label><button class="button primary" data-action="k8s-raw-run">${I('play')} 发送请求</button></div>
    </div>
    <div class="mt14">${S.rawResult !== null ? (typeof S.rawResult === 'string' ? codeBlock(S.rawResult, `响应 · HTTP ${S.rawStatus}`) : codeBlock(JSON.stringify(S.rawResult, null, 2), `响应 · HTTP ${S.rawStatus}`)) : '<div class="empty">尚未发送请求</div>'}</div></section>
    <div class="page-notice mt12">安全限制：路径必须以 / 开头且不含 <code>..</code>；禁止签发 ServiceAccount Token；非 GET 必须勾选确认；所有请求记录审计日志。</div>`;
}

/* ============================== 动作注册 ============================== */
const k8sClicks = {
  'retry': () => refreshView(),
  'k8s-reload': async () => { K8S.cache = {}; S.summaryAt = 0; S.forceSummary = true; refreshView(); },
  'k8s-use': (el) => { S.clusterId = el.dataset.id; localStorage.setItem('gx.k8s.cluster', S.clusterId); K8S.cache = {}; S.summaryAt = 0; S.crds = null; S.namespace = ''; go('k8s-overview'); },
  'k8s-add-cluster': () => formModal('接入 Kubernetes 集群', [
    { name: 'name', label: '集群名称', required: true, help: '例如：生产 k3s / Rancher-dev' },
    { name: 'kubeconfig', label: 'kubeconfig 内容（整段粘贴）', type: 'textarea', required: true, help: 'Rancher 下载的 kubeconfig 可直接粘贴，API 前缀会保留' },
    { name: 'namespace', label: '默认命名空间', help: '留空则取 current-context 的 namespace' },
    { name: 'test', label: '立即测试连接', type: 'checkbox', default: true }
  ], { test: true }, async (data) => {
    const out = await kapi('/clusters', 'POST', { name: data.name, kubeconfig: data.kubeconfig, namespace: data.namespace, test: !!data.test });
    if (out.warning) toast('已保存，但连接失败：' + out.warning, true); else toast('集群接入成功');
    S.clusterId = out.cluster.id; localStorage.setItem('gx.k8s.cluster', out.cluster.id);
    K8S.cache = {}; S.summaryAt = 0; S.crds = null;
  }, 660),
  'k8s-edit-cluster': (el) => {
    const c = S.clusters.find((x) => x.id === el.dataset.id); if (!c) return;
    formModal(`编辑集群 · ${c.name}`, [
      { name: 'name', label: '集群名称', required: true },
      { name: 'remark', label: '备注' },
      { name: 'namespace', label: '默认命名空间' },
      { name: 'context', label: 'Context', type: 'select', options: (c.contexts && c.contexts.length ? c.contexts : [{ name: c.context }]).map((x) => [x.name, x.name]) },
      { name: 'kubeconfig', label: '替换 kubeconfig（留空表示不修改）', type: 'textarea' }
    ], { name: c.name, remark: c.remark, namespace: c.namespace, context: c.context }, async (data) => {
      const payload = { name: data.name, remark: data.remark, namespace: data.namespace, context: data.context };
      if (data.kubeconfig && data.kubeconfig.trim()) payload.kubeconfig = data.kubeconfig;
      await kapi(`/clusters/${c.id}`, 'PATCH', payload); toast('集群配置已更新'); K8S.cache = {}; S.summaryAt = 0;
    }, 640);
  },
  'k8s-del-cluster': (el) => {
    const c = S.clusters.find((x) => x.id === el.dataset.id); if (!c) return;
    confirmAction({ title: '移除集群接入', description: `将从平台移除「${c.name}」保存的凭据（不影响集群本身）`, danger: true, run: async () => { await kapi(`/clusters/${c.id}`, 'DELETE', { confirm: true }); if (S.clusterId === c.id) S.clusterId = ''; toast('已移除'); } });
  },
  'k8s-test': async () => { const c = currentCluster(); if (!c) return toast('请先选择集群', true); toast('正在测试连接…'); const v = await kapi(`/clusters/${c.id}/test`, 'POST'); if (v.healthy) toast(`连接成功：${v.version} · ${v.nodeCount} 节点 · ${v.namespaceCount} 命名空间`); else toast('连接失败：' + v.lastError, true); await loadClusters(); refreshView(); },
  'k8s-test-one': async (el) => { toast('正在测试连接…'); const v = await kapi(`/clusters/${el.dataset.id}/test`, 'POST'); if (v.healthy) toast(`${v.name} 连接成功：${v.version} · ${v.nodeCount} 节点`); else toast(`${v.name} 连接失败：${v.lastError}`, true); await loadClusters(); refreshView(); },
  'k8s-export': async (el) => { const id = el.dataset.id || cid(); const d = await kapi(`/clusters/${id}/kubeconfig`); yamlModal(`kubeconfig · ${d.name}`, d.kubeconfig, false); },
  'k8s-scale': (el) => confirmAction({
    title: '调整副本数', description: `${el.dataset.ns}/${el.dataset.name} 当前副本 ${el.dataset.replicas}`,
    fields: [{ name: 'replicas', label: '目标副本数', type: 'number', min: 0, max: 2000, default: el.dataset.replicas }],
    run: (d) => runAction({ action: 'scale', kind: el.dataset.kind, name: el.dataset.name, namespace: el.dataset.ns, replicas: Number(d.replicas) })
  }),
  'k8s-restart': (el) => confirmAction({ title: '滚动重启', description: `对 ${el.dataset.ns}/${el.dataset.name} 写入 restartedAt 注解，触发滚动重建 Pod`, run: () => runAction({ action: 'restart', kind: el.dataset.kind, name: el.dataset.name, namespace: el.dataset.ns }) }),
  'k8s-pause': async (el) => { await runAction({ action: 'pause', kind: 'deployments', name: el.dataset.name, namespace: el.dataset.ns, paused: el.dataset.paused !== '1' }); K8S.cache = {}; refreshView(); },
  'k8s-suspend': async (el) => { await runAction({ action: 'suspend', kind: 'cronjobs', name: el.dataset.name, namespace: el.dataset.ns, suspend: el.dataset.suspend === '1' }); K8S.cache = {}; refreshView(); },
  'k8s-image': (el) => {
    const containers = (el.dataset.images || '').split(',').filter(Boolean);
    formModal(`变更镜像 · ${el.dataset.name}`, [
      containers.length > 1 ? { name: 'container', label: '容器', type: 'select', options: containers.map((c) => [c, c]) } : { name: 'container', label: '容器', default: containers[0] || '' },
      { name: 'image', label: '新镜像（含 tag）', required: true, default: containers[0] || '', help: '例如 nginx:1.28 或 registry.example.com/app:1.4.2' }
    ], {}, async (d) => { await runAction({ action: 'image', kind: el.dataset.kind, name: el.dataset.name, namespace: el.dataset.ns, container: d.container, image: d.image }); }, 580);
  },
  'k8s-revisions': async (el) => {
    const data = await runAction({ action: 'revisions', kind: 'deployments', name: el.dataset.name, namespace: el.dataset.ns });
    const rows = data.revisions || [];
    modal(`版本历史 · ${el.dataset.ns}/${el.dataset.name}`, `<div class="page-notice">当前 revision：<b>${data.currentRevision}</b>。选择要回滚到的历史版本（回滚 = 用旧 ReplicaSet 的 Pod 模板重新发布）。</div>
      ${tableHTML([{ title: 'Rev', render: (r) => `<b>${r.revision}</b>${r.revision === data.currentRevision ? chip('当前', 'blue') : ''}` }, { title: 'ReplicaSet', render: (r) => h(r.name) }, { title: '副本', render: (r) => `${r.ready}/${r.replicas}` }, { title: '镜像', render: (r) => `<span class="k8s-msg">${h((r.images || []).join(', '))}</span>` }, { title: '变更原因', render: (r) => h(r.cause || '—') }, { title: '创建', render: (r) => fmt(r.createdAt) }, { title: '操作', render: (r) => r.revision === data.currentRevision ? '<span class="muted">—</span>' : `<button class="button small danger" data-action="k8s-rollback" data-name="${h(el.dataset.name)}" data-ns="${h(el.dataset.ns)}" data-rev="${r.revision}">回滚到此版本</button>` }], rows, '没有历史版本') }
      <div class="modal-footer"><button class="button" data-action="close-modal">关闭</button></div>`, null, 820);
  },
  'k8s-rollback': (el) => confirmAction({
    title: '回滚 Deployment', danger: true,
    description: `将 ${el.dataset.ns}/${el.dataset.name} 回滚到 revision ${el.dataset.rev}，会立即触发一次滚动更新`,
    fields: [{ name: 'cause', label: '变更说明（写入 change-cause 注解）', default: `观星平台回滚到 revision ${el.dataset.rev}` }],
    run: (d) => runAction({ action: 'rollback', kind: 'deployments', name: el.dataset.name, namespace: el.dataset.ns, revision: Number(el.dataset.rev), cause: d.cause, confirm: true })
  }),
  'k8s-cordon': (el) => confirmAction({
    title: el.dataset.unschedulable === '1' ? '解除节点封锁' : '封锁节点（cordon）',
    description: el.dataset.unschedulable === '1' ? `节点 ${el.dataset.name} 将恢复接收新 Pod（已运行 Pod 不受影响）` : `节点 ${el.dataset.name} 将不再调度新 Pod（已运行 Pod 不受影响）`,
    run: () => runAction({ action: el.dataset.unschedulable === '1' ? 'uncordon' : 'cordon', kind: 'nodes', name: el.dataset.name })
  }),
  'k8s-drain': (el) => confirmAction({
    title: '驱逐节点 Pod（drain）', danger: true,
    description: `将 ${el.dataset.name} 上由控制器管理的 Pod 迁移走。请确认集群有足够剩余容量，建议先封锁节点。`,
    fields: [{ name: 'graceSeconds', label: '优雅终止时间（秒）', type: 'number', min: 0, max: 600, default: 30 }, { name: 'force', label: '强制处理 DaemonSet / 无控制器 Pod（输入 yes）', default: '' }],
    run: (d) => runAction({ action: 'drain', kind: 'nodes', name: el.dataset.name, graceSeconds: Number(d.graceSeconds), force: String(d.force).toLowerCase() === 'yes', confirm: true })
  }),
  'k8s-label-node': (el) => formModal(`节点标签 · ${el.dataset.name}`, [{ name: 'labels', label: '标签（key=value，多个用逗号或换行；值留空表示删除）', type: 'textarea', required: true, help: '例如：zone=cn-north\ndisktype=ssd' }], {}, async (d) => {
    const labels = {}; String(d.labels || '').split(/[,;\n]/).map((s) => s.trim()).filter(Boolean).forEach((pair) => { const at = pair.indexOf('='); if (at > 0) labels[pair.slice(0, at).trim()] = pair.slice(at + 1).trim(); else if (pair) labels[pair] = ''; });
    await runAction({ action: 'label', kind: 'nodes', name: el.dataset.name, labels });
  }, 580),
  'k8s-node-pods': async (el) => { const params = new URLSearchParams({ kind: 'pods', field: `spec.nodeName=${el.dataset.name}`, limit: '1000' }); const data = await kapi(`/clusters/${cid()}/resources?${params}`); const rows = data.rows || []; modal(`节点 Pod · ${el.dataset.name}`, rows.length ? tableHTML([{ title: '名称', render: (p) => `<b>${h(p.name)}</b><div class="k8s-sub">${h(p.namespace)}</div>` }, { title: '状态', render: (p) => phaseTag(p.phase) }, { title: '就绪', render: (p) => p.ready }, { title: '重启', render: (p) => p.restarts }, { title: 'CPU', render: (p) => cpuText(p.usage.cpuM) }, { title: '内存', render: (p) => memText(p.usage.mem) }, { title: '操作', render: (p) => `<div class="inline-actions"><button class="button small" data-action="k8s-logs" data-name="${h(p.name)}" data-ns="${h(p.namespace)}" data-containers="${h((p.containers || []).map((c) => c.name).join(','))}">日志</button>${terminalButton(p)}</div>` }], rows, '无') : '<div class="empty">该节点上没有 Pod（或无 list pods 权限）</div>', null, 900); },
  'k8s-delete': (el) => confirmAction({
    title: '删除资源', danger: true,
    description: `删除 ${el.dataset.kind}${el.dataset.ns ? '/' + el.dataset.ns : ''}/${el.dataset.name}${el.dataset.kind === 'pods' ? '（若由控制器管理会自动重建）' : ''}`,
    fields: [{ name: 'propagation', label: '传播策略', type: 'select', options: [['Background', 'Background（后台级联，推荐）'], ['Foreground', 'Foreground（先删子资源）'], ['Orphan', 'Orphan（保留子资源）']] }],
    run: async (d) => { const out = await kapi(`/clusters/${cid()}/object?kind=${encodeURIComponent(el.dataset.kind)}&name=${encodeURIComponent(el.dataset.name)}&namespace=${encodeURIComponent(el.dataset.ns || '')}`, 'DELETE', { confirm: true, propagation: d.propagation }); toast(out.status || '删除请求已提交'); }
  }),
  'k8s-yaml': async (el) => { await showObject(el.dataset.kind, el.dataset.name, el.dataset.ns); },
  'k8s-describe': async (el) => { await showDescribe(el.dataset.kind, el.dataset.name, el.dataset.ns); },
  'k8s-detail-tab': (el) => { S.detailTab = el.dataset.tab; renderDetailModal(); },
  'k8s-logs': (el) => showLogs(el.dataset.name, el.dataset.ns, (el.dataset.containers || '').split(',')[0] || '', false, el.dataset.containers),
  'k8s-terminal': (el) => pickShell(el.dataset.name, el.dataset.ns, el.dataset.containers),
  'k8s-edit': (el) => openWorkloadEditor(el.dataset.kind, el.dataset.name, el.dataset.ns),
  'k8s-cols': () => openColumnPicker(),
  'k8s-single-replica': () => { const next = !wlSingleReplica(); wlSetSingleReplica(next); refreshView(); toast(next ? '仅显示副本数为 1 的负载' : '显示全部负载'); },
  'k8s-node-terminal': (el) => openNodeTerminal(el.dataset.name),
  'k8s-files': (el) => openFileManager(el.dataset.name, el.dataset.ns, el.dataset.containers),
  'k8s-logs-prev': (el) => showLogs(el.dataset.pod, el.dataset.ns, el.dataset.c, true, el.dataset.containers),
  'k8s-logs-refresh': (el) => showLogs(el.dataset.pod, el.dataset.ns, el.dataset.c, false, el.dataset.containers),
  'k8s-logs-download': (el) => {
    const text = decodeURIComponent(el.dataset.text || '');
    if (!text) return toast('日志为空', true);
    downloadText(text, `logs-${el.dataset.filename || 'log'}.txt`);
    toast(`已导出 ${text.split('\n').length} 行日志`);
  },
  'k8s-term-download': (el) => {
    const term = K8S_TERMINAL.term;
    if (!term) return toast('终端未就绪', true);
    const text = term.text();
    if (!text) return toast('终端没有输出', true);
    downloadText(text, `terminal-${el.dataset.filename || 'terminal'}.txt`);
    toast(`已导出 ${text.split('\n').length} 行终端历史`);
  },
  'k8s-copy': (el) => { navigator.clipboard.writeText(decodeURIComponent(el.dataset.copy || '')).then(() => toast('已复制到剪贴板')).catch(() => toast('浏览器拒绝剪贴板访问，请手动选择复制', true)); },
  'k8s-events-of': async (el) => {
    const params = new URLSearchParams({ involvedName: el.dataset.name, limit: '200' });
    if (el.dataset.ns) params.set('namespace', el.dataset.ns);
    const data = await kapi(`/clusters/${cid()}/events?${params}`);
    modal(`事件 · ${el.dataset.name}`, data.events.length ? tableHTML([{ title: '级别', render: (e) => chip(e.type, e.type === 'Warning' ? 'red' : '') }, { title: '时间', render: (e) => fmtFull(e.time) }, { title: '原因', render: (e) => `<b>${h(e.reason)}</b>` }, { title: '对象', render: (e) => h(e.object) }, { title: '次数', render: (e) => e.count }, { title: '信息', render: (e) => `<span class="k8s-msg">${h(e.message)}</span>` }], data.events, '无') : '<div class="empty">该对象暂无事件记录</div><div class="page-notice">提示：事件默认仅保留约 1 小时（kube-apiserver --event-ttl）。</div>', null, 840);
  },
  'k8s-node-events': async (el) => { const params = new URLSearchParams({ involvedName: el.dataset.name, limit: '200' }); const data = await kapi(`/clusters/${cid()}/events?${params}`); modal(`节点事件 · ${el.dataset.name}`, data.events.length ? tableHTML([{ title: '级别', render: (e) => chip(e.type, e.type === 'Warning' ? 'red' : '') }, { title: '时间', render: (e) => fmtFull(e.time) }, { title: '原因', render: (e) => h(e.reason) }, { title: '信息', render: (e) => `<span class="k8s-msg">${h(e.message)}</span>` }], data.events, '无') : '<div class="empty">该节点暂无事件</div>', null, 780); },
  'k8s-data': async (el) => {
    const params = new URLSearchParams({ kind: el.dataset.kind, name: el.dataset.name, namespace: el.dataset.ns });
    const data = await kapi(`/clusters/${cid()}/object?${params}`);
    const obj = data.object || {};
    const source = obj.data || obj.stringData || {};
    const lines = Object.entries(source).map(([k, v]) => `===== ${k} =====\n${el.dataset.kind === 'secrets' ? b64decode(v) : String(v ?? '')}\n`).join('\n');
    modal(`${el.dataset.kind === 'secrets' ? 'Secret' : 'ConfigMap'} 数据 · ${el.dataset.ns}/${el.dataset.name}`, `${codeBlock(lines || '（无数据）', el.dataset.kind === 'secrets' ? '已 base64 解码' : '明文')}${el.dataset.kind === 'secrets' ? '<div class="page-notice">Secret 值属于敏感凭据：请勿截图外发；本次查看已记录审计日志。</div>' : ''}<div class="modal-footer"><button class="button" data-action="close-modal">关闭</button><button class="button" data-action="k8s-yaml" data-kind="${h(el.dataset.kind)}" data-name="${h(el.dataset.name)}" data-ns="${h(el.dataset.ns)}">完整 YAML</button></div>`, null, 800);
  },
  'k8s-browse-crd': (el) => { S.crdKind = el.dataset.kind; S.namespace = el.dataset.ns; K8S.cache = {}; refreshView(); },
  'k8s-crd-browse-clear': () => { S.crdKind = ''; refreshView(); },
  'k8s-crds-refresh': async () => { S.crds = null; S.crdKind = ''; K8S.cache = {}; refreshView(); },
  'k8s-apply-run': async () => {
    const yaml = document.getElementById('k8s-apply-yaml').value;
    S.applyDraft = yaml; S.applyDry = document.getElementById('k8s-apply-dry').checked; S.applyConfirm = document.getElementById('k8s-apply-confirm').checked; S.applyNs = document.getElementById('k8s-apply-ns').value;
    if (!yaml.trim()) return toast('请粘贴 YAML 清单', true);
    if (!S.applyConfirm && !S.applyDry) return toast('请先勾选「我已确认该清单内容及其影响」，或改用 dry-run', true);
    const btn = document.querySelector('[data-action="k8s-apply-run"]'); btn.disabled = true; btn.textContent = '提交中…';
    try {
      const out = await kapi(`/clusters/${cid()}/apply`, 'POST', { yaml, namespace: S.applyNs, dryRun: S.applyDry, confirm: true });
      S.applyResult = out; K8S.cache = {}; S.summaryAt = 0;
      document.getElementById('k8s-apply-result').innerHTML = applyResultHTML(out);
      toast(out.ok ? (S.applyDry ? `dry-run 通过：${out.okCount} 个对象` : `apply 成功：${out.okCount} 个对象`) : `部分失败：${out.okCount}/${out.total}`, !out.ok);
    } catch (e) { toast(e.message, true); } finally { btn.disabled = false; btn.textContent = '执行 apply'; }
  },
  'k8s-apply-sample': () => { S.applyDraft = 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: guanxing-demo\n  labels:\n    app: guanxing-demo\nspec:\n  replicas: 2\n  selector:\n    matchLabels:\n      app: guanxing-demo\n  template:\n    metadata:\n      labels:\n        app: guanxing-demo\n    spec:\n      containers:\n        - name: web\n          image: nginx:1.27\n          ports:\n            - containerPort: 80\n          resources:\n            requests:\n              cpu: 50m\n              memory: 64Mi\n            limits:\n              cpu: 200m\n              memory: 128Mi\n---\napiVersion: v1\nkind: Service\nmetadata:\n  name: guanxing-demo\nspec:\n  selector:\n    app: guanxing-demo\n  ports:\n    - port: 80\n      targetPort: 80\n'; refreshView(); },
  'k8s-apply-clear': () => { S.applyDraft = ''; S.applyResult = null; refreshView(); },
  'k8s-apply-pick': () => {
    const kinds = [['deployments', 'Deployment'], ['services', 'Service'], ['configmaps', 'ConfigMap'], ['secrets', 'Secret'], ['ingresses', 'Ingress'], ['cronjobs', 'CronJob'], ['statefulsets', 'StatefulSet']];
    formModal('从集群复制一个现有对象', [
      { name: 'kind', label: '资源类型', type: 'select', options: kinds },
      { name: 'namespace', label: '命名空间', default: nsOf() },
      { name: 'name', label: '对象名称', required: true }
    ], {}, async (d) => {
      const data = await kapi(`/clusters/${cid()}/object?${new URLSearchParams({ kind: d.kind, name: d.name, namespace: d.namespace })}`);
      const obj = JSON.parse(JSON.stringify(data.object || {}));
      if (obj.metadata) { ['creationTimestamp', 'resourceVersion', 'uid', 'managedFields', 'selfLink', 'generation'].forEach((k) => delete obj.metadata[k]); delete obj.metadata.annotations; obj.metadata.name = (obj.metadata.name || 'object') + '-copy'; }
      delete obj.status;
      S.applyDraft = yamlDump(obj); refreshView(); toast('已载入清单，可修改后 apply');
    }, 580);
  },
  'k8s-raw-run': async () => {
    const path = document.getElementById('k8s-raw-path').value.trim();
    const method = document.getElementById('k8s-raw-method').value;
    S.rawPath = path; S.rawMethod = method; S.rawType = document.getElementById('k8s-raw-type').value; S.rawBody = document.getElementById('k8s-raw-body').value;
    S.rawConfirm = document.getElementById('k8s-raw-confirm').checked;
    if (!path.startsWith('/')) return toast('路径必须以 / 开头', true);
    if (method !== 'GET' && !S.rawConfirm) return toast('写操作请勾选确认', true);
    let body;
    const raw = (S.rawBody || '').trim();
    if (raw && method !== 'GET') {
      if (/yaml/.test(S.rawType)) body = raw;
      else { try { body = JSON.parse(raw); } catch { return toast('请求体不是合法 JSON（YAML 请把类型选为 application/yaml）', true); } }
    }
    const btn = document.querySelector('[data-action="k8s-raw-run"]'); btn.disabled = true; btn.textContent = '请求中…';
    try {
      const out = await kapi(`/clusters/${cid()}/raw`, 'POST', { path, method, body, contentType: S.rawType, confirm: true });
      S.rawResult = out.data !== undefined ? out.data : out.text; S.rawStatus = out.status || 200;
      refreshView(); toast(`${method} ${path} → ${S.rawStatus}`);
    } catch (e) { toast(e.message, true); } finally { btn.disabled = false; btn.textContent = '发送请求'; }
  },
  'k8s-raw-pick': (el) => { S.rawPath = el.dataset.path; S.rawMethod = 'GET'; S.rawResult = null; refreshView(); },
  'k8s-nodes-csv': () => { const d = S.summary; if (!d) return toast('请先加载总览', true); downloadCSV([['节点', '角色', '状态', '可调度', 'Kubelet', '系统', '运行时', 'CPU容量', 'CPU用量m', 'CPU%', '内存容量', '内存用量', '内存%', 'Pod数'], ...d.nodes.map((n) => [n.name, (n.roles || []).join('|'), n.status, n.unschedulable ? 'SchedulingDisabled' : 'schedulable', n.version, n.os, n.runtime, n.capacity.cpu || '', n.usage.cpuM, n.usage.cpuPct, n.capacity.memory || '', n.usage.mem, n.usage.memPct, n.podCount])], 'k8s-nodes.csv'); },
  'k8s-pods-csv': () => downloadCSV([['命名空间', '名称', '状态', '就绪', '重启', '节点', 'PodIP', 'CPU(m)', '内存', 'requests.cpu(m)', 'requests.mem', '运行时长(s)'], ...(S.rows || []).map((p) => [p.namespace, p.name, p.phase, p.ready, p.restarts, p.node, p.podIP, p.usage.cpuM, memText(p.usage.mem), p.requests.cpuM, p.requests.mem, p.age])], 'k8s-pods.csv'),
  'k8s-events-csv': () => downloadCSV([['时间', '级别', '命名空间', '对象', '原因', '次数', '来源', '信息'], ...(S.events || []).map((e) => [fmtFull(e.time), e.type, e.namespace, e.object, e.reason, e.count, e.source, e.message])], 'k8s-events.csv')
};
K8S.clicks = k8sClicks;

/* 极简 YAML 序列化（用于「从集群复制对象」） */
function yamlDump(obj) {
  const scalar = (v) => {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    const s = String(v);
    if (s === '' || /^[\s]|[\s]$/.test(s) || /[\n\r\t]|: | #|^[-?:]/.test(s) || /["'{}[\],&*?|>%@`]/.test(s) || /^(true|false|null|~|yes|no|on|off|\d+(\.\d+)?)$/i.test(s)) return JSON.stringify(s);
    return s;
  };
  const mapLines = (o, indent) => { const pad = '  '.repeat(indent); const out = []; for (const [k, v] of Object.entries(o || {})) { const key = /^[A-Za-z_][\w.\-/]*$/.test(k) ? k : JSON.stringify(k); if (v && typeof v === 'object') { const inner = Array.isArray(v) ? seqLines(v, indent) : (Object.keys(v).length ? mapLines(v, indent + 1) : []); if (!inner.length) { out.push(`${pad}${key}: ${Array.isArray(v) ? '[]' : '{}'}`); continue; } if (Array.isArray(v)) { out.push(`${pad}${key}:`, ...inner); } else { out.push(`${pad}${key}:`, ...inner); } } else out.push(`${pad}${key}: ${scalar(v)}`); } return out; };
  const seqLines = (arr, indent) => { const pad = '  '.repeat(indent); const out = []; for (const v of arr) { if (v && typeof v === 'object') { const child = Array.isArray(v) ? seqLines(v, indent + 1) : (Object.keys(v).length ? mapLines(v, indent + 1) : []); if (!child.length) { out.push(`${pad}- {}`); continue; } out.push(`${pad}- ${child[0].trimStart()}`, ...child.slice(1)); } else out.push(`${pad}- ${scalar(v)}`); } return out; };
  return (Array.isArray(obj) ? seqLines(obj, 0) : mapLines(obj, 0)).join('\n') + '\n';
}

/* 页面与副标题注册（app.js 的全局对象可被后续经典脚本扩展） */
Object.assign(pages, {
  'k8s-clusters': k8sClustersPage, 'k8s-overview': k8sOverviewPage, 'k8s-nodes': k8sNodesPage, 'k8s-workloads': k8sWorkloadsPage,
  'k8s-pods': k8sPodsPage, 'k8s-network': k8sNetworkPage, 'k8s-storage': k8sStoragePage, 'k8s-config': k8sConfigPage,
  'k8s-events': k8sEventsPage, 'k8s-crds': k8sCrdsPage, 'k8s-apply': k8sApplyPage, 'k8s-console': k8sConsolePage
});
Object.assign(SUBTITLES, {
  'k8s-clusters': '导入与管理 kubeconfig，多集群接入', 'k8s-overview': '集群容量、健康与实时用量总览', 'k8s-nodes': '节点状态、资源水位与封锁驱逐', 'k8s-workloads': 'Deployment / StatefulSet / DaemonSet / Job 管理',
  'k8s-pods': '容器组状态、日志与资源浏览', 'k8s-network': 'Service、Ingress 与后端挂载', 'k8s-storage': 'PVC、PV 与 StorageClass', 'k8s-config': 'ConfigMap、Secret、RBAC 与配额',
  'k8s-events': '集群事件流与异常定位', 'k8s-crds': '自定义资源定义与实例浏览', 'k8s-apply': 'YAML 清单部署与 dry-run', 'k8s-console': '直连 kube-apiserver 的原始请求'
});

/* 挂载：为 #content 内的 K8S 控件绑定事件（每次 render 后由 app.js 调用） */
K8S._bound = null;
K8S.mount = (page) => {
  const content = document.getElementById('content');
  if (!content) return;
  // 进度条宽度（受 CSP style-src 'self' 限制，不能用内联 style 属性）
  content.querySelectorAll('.k8s-bar-fill[data-pct]').forEach((el) => { el.style.width = (Number(el.dataset.pct) || 0) + '%'; });
  if (!String(page).startsWith('k8s-')) return;
  // 委托监听按元素身份绑定一次：静默刷新复用同一个 #content，重复绑定会造成事件风暴。
  if (K8S._bound !== content) {
    K8S._bound = content;
    content.addEventListener('change', (e) => {
      const key = e.target.dataset.kfilter; if (!key) return;
      const value = e.target.value;
      if (key === 'clusterId') { S.clusterId = value; localStorage.setItem('gx.k8s.cluster', value); K8S.cache = {}; S.summaryAt = 0; S.crds = null; S.namespace = ''; S.crdKind = ''; refreshView(); return; }
      if (key === 'context') { const c = currentCluster(); if (!c) return; kapi(`/clusters/${c.id}`, 'PATCH', { context: value }).then(() => { toast('已切换 context'); K8S.cache = {}; S.summaryAt = 0; loadClusters(); refreshView(); }).catch((err) => toast(err.message, true)); return; }
      if (key === 'kind') { S.kind = value; S.label = ''; K8S.cache = {}; refreshView(); return; }
      if (key === 'namespace') { S.namespace = value; K8S.cache = {}; refreshView(); return; }
      if (key === 'eventType') { S.eventType = value; refreshView(); return; }
    });
    content.addEventListener('input', (e) => {
      const key = e.target.dataset.kfilter; if (!key) return;
      S[key] = e.target.value;
      if (key === 'label') { K8S.cache = {}; clearTimeout(K8S._t); K8S._t = setTimeout(() => refreshView(), 500); }
      else if (key === 'query') { clearTimeout(K8S._t); K8S._t = setTimeout(() => refreshView(), 300); }
    });
  }
  // 页面专属控件每次渲染都是新元素，直接绑定不会累积。
  if (page === 'k8s-apply') { const ta = document.getElementById('k8s-apply-yaml'); if (ta) ta.addEventListener('input', () => { S.applyDraft = ta.value; }); }
  if (page === 'k8s-console') {
    ['k8s-raw-path', 'k8s-raw-body'].forEach((id) => { const el = document.getElementById(id); if (el) el.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); k8sClicks['k8s-raw-run'](); } }); });
  }
};
