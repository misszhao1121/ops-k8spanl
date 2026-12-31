'use strict';
/**
 * k8s-project-ui.js — 观星运维平台 · 项目（命名空间）视图与资源拓扑
 *
 * 参考 KubeSphere「项目」与 Kuboard「命名空间」的组织方式：
 *   - k8s-projects  项目（命名空间）卡片列表：Pod 数、工作负载、异常、创建时间
 *   - k8s-project   单个项目详情：概览 / 工作负载 / 容器组 / 配额 / 事件
 *   - k8s-topology  资源拓扑：Ingress → Service → Pod → Node，以及工作负载归属
 *
 * 依赖 k8s.js 提供的全局：kapi / S / cid / clusterBar / tableHTML / phaseTag /
 * chip / bar / ago / cpuText / memText / pctOf / refreshView / go / toast 等。
 */
const KSP = {
  state: {
    projectNs: '',       // 当前项目
    projectTab: 'overview',
    project: null,       // /project 返回数据
    projectAt: 0,
    topology: null,      // /topology 返回数据
    topologyAt: 0,
    nsQuery: '',
    topoSelected: '',   // 拓扑中选中的资源 id
    topoFull: false,     // 拓扑是否显示全部资源（含无连接的）
    topoTrimmed: {},    // 各列被折叠的条目数（供统计展示）
  }
};
window.KSP = KSP;

const kspApi = (path) => kapi(path);

/* ============================ 项目列表 ============================ */
async function k8sProjectsPage() {
  await loadClusters();
  if (!S.clusters.length) {
    return `<div class="mode-bar">${I('info')} 尚未接入 Kubernetes 集群。请到「集群管理 → 集群接入」粘贴 kubeconfig。</div>`;
  }
  const sum = await loadSummary();
  const nsList = (sum.namespaces || []).slice();
  const q = (KSP.state.nsQuery || '').trim().toLowerCase();
  const shown = q ? nsList.filter((n) => String(n.name || '').toLowerCase().includes(q)) : nsList;

  // 按命名空间统计 Pod 异常（summary.hotPods 只有 top，用 summary.pods? 不存在，用 health 汇总）
  const health = sum.health || {};
  const totalPods = health.pods || 0;
  const abnormalPods = health.podsAbnormal || 0;

  const cards = shown.map((n) => {
    const isSys = /^kube-/.test(n.name) || n.name === 'kube-system' || n.name === 'kube-public' || n.name === 'kube-node-lease';
    const pods = Number(n.pods || 0);
    return `<div class="ksp-card ${isSys ? 'ksp-card-sys' : ''}" data-action="ksp-open" data-ns="${h(n.name)}">
      <div class="ksp-card-head">
        <span class="ksp-card-icon">${I('folder')}</span>
        <div class="ksp-card-title"><b>${h(n.name)}</b>${isSys ? chip('系统', 'amber') : ''}${n.status && n.status !== 'Active' ? chip(n.status, 'red') : ''}</div>
        <span class="ksp-card-go">${I('arrow')}</span>
      </div>
      <div class="ksp-card-stats">
        <div class="ksp-stat"><b>${pods}</b><span>Pod</span></div>
        <div class="ksp-stat"><b>${n.createdAt ? ago(n.age) : '—'}</b><span>创建</span></div>
        <div class="ksp-stat"><b>${(n.labels && Object.keys(n.labels).length) || 0}</b><span>标签</span></div>
      </div>
      <div class="ksp-card-foot">
        <button class="button small" data-action="ksp-open" data-ns="${h(n.name)}">进入项目</button>
        <button class="button small" data-action="ksp-pods" data-ns="${h(n.name)}">容器组</button>
        <button class="button small" data-action="ksp-topology" data-ns="${h(n.name)}">拓扑</button>
      </div>
    </div>`;
  }).join('');

  return `${clusterBar()}
    <div class="toolbar"><div><div class="content-title">项目与命名空间</div>
      <div class="content-note">以命名空间为「项目」组织资源：工作负载、容器组、服务、配额与事件</div></div>
      <div class="toolbar-right"><input class="input search" id="ksp-ns-search" placeholder="搜索命名空间…" value="${h(KSP.state.nsQuery || '')}"/>
      <button class="button" data-action="ksp-refresh">${I('refresh')} 刷新</button>
      <button class="button" data-action="ksp-create-workload">${I('plus')} 创建工作负载</button>
      <button class="button primary" data-action="ksp-create-ns">${I('plus')} 新建命名空间</button></div></div>
    <div class="info-cards">
      <div class="info-card"><div class="info-card-label">项目（命名空间）</div><div class="info-card-number">${nsList.length}</div><div class="info-card-foot">当前集群的命名空间总数</div></div>
      <div class="info-card"><div class="info-card-label">容器组</div><div class="info-card-number ${abnormalPods ? 'amber' : 'green'}">${totalPods}</div><div class="info-card-foot">异常 ${abnormalPods} 个</div></div>
      <div class="info-card"><div class="info-card-label">节点 Ready</div><div class="info-card-number ${health.nodesReady === health.nodes ? 'green' : 'red'}">${health.nodesReady}/${health.nodes}</div><div class="info-card-foot">全部可调度</div></div>
      <div class="info-card"><div class="info-card-label">Warning 事件</div><div class="info-card-number ${health.warnings ? 'red' : 'green'}">${health.warnings || 0}</div><div class="info-card-foot">集群最近事件</div></div>
    </div>
    <div class="ksp-grid">${cards || `<div class="empty">没有匹配的命名空间</div>`}</div>
    <p class="page-notice mt12">提示：kube-system 等系统命名空间默认标注「系统」。删除命名空间会级联删除其中的所有资源，操作前请确认。</p>`;
}

/* ============================ 项目详情 ============================ */
async function k8sProjectPage() {
  await loadClusters();
  const ns = KSP.state.projectNs || S.namespace || '';
  if (!ns) return k8sProjectsPage();
  if (!KSP.state.project || Date.now() - KSP.state.projectAt > 15000) {
    try {
      KSP.state.project = await kspApi(`/clusters/${cid()}/project?namespace=${encodeURIComponent(ns)}`);
      KSP.state.projectAt = Date.now();
    } catch (e) {
      return `${clusterBar()}<div class="mode-bar">${I('alert')} 读取项目 ${h(ns)} 失败：${h(e.message)}</div>
        <button class="button" data-action="ksp-back">返回项目列表</button>`;
    }
  }
  const p = KSP.state.project;
  const health = p.health || {};
  const nsCreated = fmtFull((p.namespace || {}).createdAt);
  const nsStatus = (p.namespace || {}).status || '';
  const tabs = [['overview', '概览'], ['workloads', '工作负载'], ['pods', '容器组'], ['quotas', '配额'], ['events', '事件']];
  const tabHtml = tabs.map(([k, label]) => `<button class="ksp-tab ${KSP.state.projectTab === k ? 'active' : ''}" data-action="ksp-tab" data-tab="${k}">${label}${k === 'events' && health.warnings ? ` <span class="ksp-badge">${health.warnings}</span>` : ''}</button>`).join('');
  let body = '';
  if (KSP.state.projectTab === 'overview') body = renderKspOverview(p);
  else if (KSP.state.projectTab === 'workloads') body = renderKspWorkloads(p);
  else if (KSP.state.projectTab === 'pods') body = renderKspPods(p);
  else if (KSP.state.projectTab === 'quotas') body = renderKspQuotas(p);
  else body = renderKspEvents(p);

  return `${clusterBar()}
    <div class="ksp-head">
      <div class="ksp-head-left">
        <button class="button small" data-action="ksp-back">${I('arrow')} 项目列表</button>
        <span class="ksp-head-icon">${I('folder')}</span>
        <div><div class="ksp-head-title">${h(ns)}</div>
          <div class="ksp-head-sub">${h(nsStatus)} · 创建于 ${h(nsCreated)}</div></div>
      </div>
      <div class="ksp-head-right">
        <button class="button small" data-action="ksp-topology" data-ns="${h(ns)}">${I('globe')} 资源拓扑</button>
        <button class="button small" data-action="ksp-pods" data-ns="${h(ns)}">${I('box')} 容器组</button>
        <button class="button small" data-action="ksp-refresh">${I('refresh')} 刷新</button>
        <button class="button small danger" data-action="ksp-del-ns" data-ns="${h(ns)}">${I('trash')} 删除项目</button>
      </div>
    </div>
    <div class="ksp-tabs">${tabHtml}</div>
    <div class="ksp-body">${body}</div>`;
}

function renderKspOverview(p) {
  const health = p.health || {};
  const req = p.requests || {};
  const wls = p.workloads || [];
  const phases = p.phaseCount || {};
  const phaseHtml = Object.entries(phases).map(([k, v]) => `${phaseTag(k)} <b>${v}</b>`).join(' ');
  return `<div class="info-cards">
      <div class="info-card"><div class="info-card-label">容器组</div><div class="info-card-number ${health.podsAbnormal ? 'amber' : 'green'}">${health.podsRunning || 0}/${health.pods || 0}</div><div class="info-card-foot">Running · 异常 ${health.podsAbnormal || 0} · 重启 ${health.restarts || 0}</div></div>
      <div class="info-card"><div class="info-card-label">工作负载</div><div class="info-card-number ${health.workloadsAbnormal ? 'amber' : 'green'}">${health.workloads || 0}</div><div class="info-card-foot">异常 ${health.workloadsAbnormal || 0} 个</div></div>
      <div class="info-card"><div class="info-card-label">服务与路由</div><div class="info-card-number">${health.services || 0}</div><div class="info-card-foot">Ingress ${health.ingresses || 0}</div></div>
      <div class="info-card"><div class="info-card-label">存储</div><div class="info-card-number">${health.pvcs || 0}</div><div class="info-card-foot">已绑定 ${health.pvcBound || 0} · 未绑定 ${health.pvcPending || 0}</div></div>
      <div class="info-card"><div class="info-card-label">配置</div><div class="info-card-number">${(health.configMaps || 0) + (health.secrets || 0)}</div><div class="info-card-foot">ConfigMap ${health.configMaps || 0} · Secret ${health.secrets || 0}</div></div>
      <div class="info-card"><div class="info-card-label">资源请求</div><div class="info-card-number">${cpuText(req.cpuM)}</div><div class="info-card-foot">内存 ${memText(req.mem)} · Limits ${memText(req.memLimit)}</div></div>
    </div>
    <div class="section-grid">
      <div class="panel"><div class="panel-head"><div><div class="panel-title">工作负载健康</div><div class="panel-desc">异常 = 副本未就绪 / 失败 / 已暂停</div></div><button class="link-action" data-action="ksp-tab" data-tab="workloads">查看 ${I('chevron')}</button></div>
        ${tableHTML([{ title: '类型', render: (w) => `<b>${h(w.kind)}</b>` }, { title: '总数', render: (w) => `${w.total}` }, { title: '异常', render: (w) => `<span class="${(w.abnormal || []).length ? 'red' : 'green'}"><b>${(w.abnormal || []).length}</b></span>` }, { title: '异常明细', render: (w) => `<span class="k8s-msg">${h((w.abnormal || []).join('、') || '—')}</span>` }], wls, '无')}
        <div class="k8s-phases">${phaseHtml}</div></div>
      <div class="panel"><div class="panel-head"><div><div class="panel-title">容器组状态</div><div class="panel-desc">按名称排序</div></div><button class="link-action" data-action="ksp-tab" data-tab="pods">查看 ${I('chevron')}</button></div>
        ${tableHTML([{ title: '名称', render: (x) => `<b>${h(x.name)}</b>` }, { title: '状态', render: (x) => phaseTag(x.phase) }, { title: '就绪', render: (x) => x.ready }, { title: '重启', render: (x) => `<span class="${x.restarts > 5 ? 'red' : ''}">${x.restarts}</span>` }, { title: '节点', render: (x) => h(x.node || '—') }], (p.pods || []).slice(0, 12), '该命名空间下没有容器组')}</div>
    </div>
    ${renderKspEvents(p)}`;
}

function renderKspWorkloads(p) {
  const wls = p.workloads || [];
  const kinds = [['Deployment', 'deployments'], ['StatefulSet', 'statefulsets'], ['DaemonSet', 'daemonsets'], ['Job', 'jobs'], ['CronJob', 'cronjobs']];
  return `<div class="section-grid">
    ${wls.map((w) => {
      const kind = (kinds.find(([k]) => k === w.kind) || [])[1] || '';
      const abn = w.abnormal || [];
      return `<div class="panel"><div class="panel-head"><div><div class="panel-title">${h(w.kind)}</div><div class="panel-desc">共 ${w.total} 个 · 异常 ${abn.length} 个</div></div>
          <button class="link-action" data-action="ksp-goto-kind" data-kind="${h(kind)}" data-ns="${h(KSP.state.projectNs)}">在列表中查看 ${I('chevron')}</button></div>
        ${abn.length ? `<div class="mode-bar">${I('alert')} ${h(abn.slice(0, 8).join('、'))}${abn.length > 8 ? ' …' : ''}</div>` : '<div class="empty" style="padding:12px">全部正常</div>'}</div>`;
    }).join('')}
  </div>`;
}

function renderKspPods(p) {
  const pods = p.pods || [];
  return `${tableHTML([
    { title: '名称', render: (x) => `<b>${h(x.name)}</b>` },
    { title: '状态', render: (x) => phaseTag(x.phase) },
    { title: '就绪', render: (x) => x.ready },
    { title: '重启', render: (x) => `<span class="${x.restarts > 5 ? 'red' : x.restarts ? 'amber' : ''}">${x.restarts}</span>` },
    { title: '节点', render: (x) => h(x.node || '—') },
    { title: 'Pod IP', render: (x) => h(x.podIP || '—') },
    { title: '运行时长', render: (x) => ago(x.age) },
    { title: '操作', render: (x) => `<div class="inline-actions"><button class="button small" data-action="pod-detail" data-name="${h(x.name)}" data-ns="${h(x.namespace)}">${I('info')} 详情</button><button class="button small" data-action="k8s-logs" data-name="${h(x.name)}" data-ns="${h(x.namespace)}">日志</button></div>` }
  ], pods, '该命名空间下没有容器组')}`;
}

function renderKspQuotas(p) {
  const quotas = p.quotas || [];
  if (!quotas.length) return `<div class="empty">该命名空间没有配置 ResourceQuota（资源配额）</div>`;
  const rows = [];
  for (const q of quotas) {
    const hard = q.hard || {};
    const used = q.used || {};
    for (const k of Object.keys(hard)) {
      rows.push({ quota: q.name, resource: k, used: used[k] || '0', hard: hard[k] });
    }
  }
  return tableHTML([
    { title: '配额名', render: (r) => `<b>${h(r.quota)}</b>` },
    { title: '资源', render: (r) => h(r.resource) },
    { title: '已用', render: (r) => h(r.used) },
    { title: '上限', render: (r) => h(r.hard) },
  ], rows, '没有配额项');
}

function renderKspEvents(p) {
  const events = p.events || [];
  return `<div class="panel"><div class="panel-head"><div><div class="panel-title">最近事件</div><div class="panel-desc">按时间倒序</div></div></div>
    ${tableHTML([
      { title: '级别', render: (e) => chip(e.type, e.type === 'Warning' ? 'red' : '') },
      { title: '原因', render: (e) => `<b>${h(e.reason)}</b>` },
      { title: '对象', render: (e) => `${h(e.kind || '')}/${h(e.object || '')}` },
      { title: '次数', render: (e) => e.count },
      { title: '时间', render: (e) => fmt(e.time) },
      { title: '信息', render: (e) => `<span class="k8s-msg">${h(e.message)}</span>` },
    ], events, '暂无事件')}</div>`;
}

/* ============================ 资源拓扑 ============================ */
async function k8sTopologyPage() {
  await loadClusters();
  if (!S.clusters.length) {
    return `<div class="mode-bar">${I('info')} 尚未接入 Kubernetes 集群。请到「集群管理 → 集群接入」粘贴 kubeconfig。</div>`;
  }
  const ns = S.namespace || '';
  if (!KSP.state.topology || Date.now() - KSP.state.topologyAt > 15000) {
    try {
      KSP.state.topology = await kspApi(`/clusters/${cid()}/topology?namespace=${encodeURIComponent(ns)}`);
      KSP.state.topologyAt = Date.now();
    } catch (e) {
      return `${clusterBar()}<div class="mode-bar">${I('alert')} 读取拓扑失败：${h(e.message)}</div>`;
    }
  }
  const t = KSP.state.topology;
  const counts = { ing: (t.ingresses || []).length, svc: (t.services || []).length, wl: (t.workloads || []).length, pod: (t.pods || []).length, node: (t.nodes || []).length };
  return `${clusterBar()}
    <div class="toolbar"><div><div class="content-title">资源拓扑</div>
      <div class="content-note">Ingress → Service → 工作负载 → 容器组 → 节点，查看流量与归属关系</div></div>
      <div class="toolbar-right"><select class="select" data-kfilter="namespace"><option value="">全部命名空间</option>${((S.summary && S.summary.namespaces) || []).map((n) => `<option value="${h(n.name)}" ${S.namespace === n.name ? 'selected' : ''}>${h(n.name)}</option>`).join('')}</select>
      <button class="button" data-action="ksp-topology-refresh">${I('refresh')} 刷新</button></div></div>
    <div class="ksp-topo-legend">
      <span><i class="ksp-dot ksp-dot-ing"></i>Ingress ${counts.ing}</span>
      <span><i class="ksp-dot ksp-dot-svc"></i>Service ${counts.svc}</span>
      <span><i class="ksp-dot ksp-dot-wl"></i>工作负载 ${counts.wl}</span>
      <span><i class="ksp-dot ksp-dot-pod"></i>Pod ${counts.pod}</span>
      <span><i class="ksp-dot ksp-dot-node"></i>节点 ${counts.node}</span>
    </div>
    ${renderKspTopology(t)}`;
}

/** 把拓扑数据画成 SVG（分层列布局 + 贝塞尔连线）。
 * 选中某个资源时，高亮它以及与之直接相关的资源，其余淡出；
 * 相关连线使用流动虚线动画表示数据流向。
 */
function renderKspTopology(t) {
  const ing = t.ingresses || [], svc = t.services || [], wl = t.workloads || [], pods = t.pods || [], nodes = t.nodes || [];
  if (!ing.length && !svc.length && !pods.length && !nodes.length) {
    return '<div class="panel"><div class="empty">当前命名空间没有可展示的资源</div></div>';
  }
  // 大集群下全量渲染会生成上万个 SVG 节点，页面卡顿：
  // 默认只渲染「与其它资源有连接」的核心资源，其余按需查看。
  const allEdgesRaw = (t.edges || []).filter((e) => pos0(e));
  function pos0(e){return !!(e && e.from && e.to);}
  const degree = {};
  (t.edges || []).forEach((e) => { if (!e || !e.from || !e.to) return;
    degree[e.from] = (degree[e.from] || 0) + 1;
    degree[e.to] = (degree[e.to] || 0) + 1;
  });
  const keep = (it) => (degree[it.id] || 0) > 0;
  const filterItems = (list) => (KSP.state.topoFull ? list : list.filter(keep));
  // 单列条目上限：超大集群下全量渲染会生成 4 万像素高的 SVG，浏览器卡死。
  // 超过上限时按「度」（连接数）取前 N 条，其余折叠。
  const MAX_PER_COL = 40;
  const trimmed = {};
  KSP.state.topoTrimmed = trimmed;
  const capItems = (key, list) => {
    // 「显示全部资源」时不做条数限制
    if (KSP.state.topoFull) { trimmed[key] = 0; return list; }
    if (list.length <= MAX_PER_COL) { trimmed[key] = 0; return list; }
    const sorted = list.slice().sort((a, b) => (degree[b.id] || 0) - (degree[a.id] || 0));
    trimmed[key] = list.length - MAX_PER_COL;
    return sorted.slice(0, MAX_PER_COL);
  };
  const cols = [
    { key: 'ingress', title: 'Ingress', items: capItems('ingress', filterItems(ing)), color: '#7c5cff' },
    { key: 'service', title: 'Service', items: capItems('service', filterItems(svc)), color: '#3e84ff' },
    { key: 'workload', title: '工作负载', items: capItems('workload', filterItems(wl)), color: '#14bd89' },
    { key: 'pod', title: 'Pod', items: capItems('pod', filterItems(pods)), color: '#f5a524' },
    { key: 'node', title: '节点', items: capItems('node', filterItems(nodes)), color: '#61789a' },
  ];
  const COL_W = 210, NODE_W = 170, NODE_H = 38, ROW_H = 56, TOP = 46;
  const pos = {}; // id -> {x, y}
  let maxRows = 1;
  cols.forEach((c, ci) => {
    c.x = 20 + ci * COL_W;
    c.items.forEach((it, ri) => {
      pos[it.id] = { x: c.x, y: TOP + ri * ROW_H, w: NODE_W, h: NODE_H, kind: c.key };
    });
    maxRows = Math.max(maxRows, c.items.length);
  });
  const H = TOP + maxRows * ROW_H + 20;
  const W = 20 + cols.length * COL_W + 20;

  // 邻接表：用于计算选中节点的相关资源
  const allEdges = (t.edges || []).filter((e) => pos[e.from] && pos[e.to]);
  const related = {}; // id -> Set(相邻 id)
  const touch = (a, b) => {
    if (!related[a]) related[a] = new Set();
    related[a].add(b);
    if (!related[b]) related[b] = new Set();
    related[b].add(a);
  };
  allEdges.forEach((e) => touch(e.from, e.to));
  // 序列化到 data 属性，供前端计算高亮
  const relAttr = (id) => (related[id] ? Array.from(related[id]).join(',') : '');

  const edgeTone = (type) => type === 'routes' ? '#7c5cff' : type === 'selects' ? '#3e84ff' : type === 'owns' ? '#14bd89' : '#8ba1bd';

  const edgeHtml = allEdges.map((e) => {
    const a = pos[e.from], b = pos[e.to];
    const x1 = a.x + a.w, y1 = a.y + a.h / 2;
    const x2 = b.x, y2 = b.y + b.h / 2;
    const mid = (x1 + x2) / 2;
    const tone = edgeTone(e.type);
    return `<path class="ksp-topo-edge ksp-edge-${h(e.type)}" data-from="${h(e.from)}" data-to="${h(e.to)}" d="M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}" fill="none" stroke="${tone}" stroke-width="1.4" opacity="0.5"/>`;
  }).join('');

  const nodeHtml = cols.map((c) => {
    const more = trimmed[c.key] || 0;
    const header = `<text x="${c.x}" y="26" class="ksp-topo-col-title" fill="${c.color}">${h(c.title)} (${c.items.length}${more ? '+' + more : ''})</text>`;
    const boxes = c.items.map((it) => {
      const p = pos[it.id];
      const label = String(it.name || '').length > 20 ? String(it.name).slice(0, 19) + '…' : String(it.name || '');
      let sub = '';
      if (c.key === 'pod') sub = it.phase || '';
      else if (c.key === 'service') sub = it.type || '';
      else if (c.key === 'workload') sub = `${it.ready ?? 0}/${it.replicas ?? 0}`;
      else if (c.key === 'node') sub = it.status || '';
      else if (c.key === 'ingress') sub = (it.hosts || []).join(', ').slice(0, 24);
      const subEl = sub ? `<text x="${p.x + 12}" y="${p.y + 30}" class="ksp-topo-sub">${h(sub)}</text>` : '';
      const tone = c.key === 'pod' && it.phase && !['Running', 'Succeeded', 'Completed'].includes(it.phase) ? '#f0455c' : c.color;
      return `<g class="ksp-topo-node" data-action="ksp-topo-node" data-kind="${h(c.key)}" data-name="${h(it.name || '')}" data-ns="${h(it.namespace || '')}" data-id="${h(it.id)}" data-related="${h(relAttr(it.id))}">
        <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="8" fill="#ffffff" stroke="${tone}" stroke-width="1.3"/>
        <rect x="${p.x}" y="${p.y}" width="4" height="${p.h}" rx="2" fill="${tone}"/>
        <text x="${p.x + 12}" y="${p.y + 16}" class="ksp-topo-label">${h(label)}</text>
        ${subEl}
      </g>`;
    }).join('');
    return header + boxes;
  }).join('');

  const selected = KSP.state.topoSelected || '';
  const selName = selected ? (t.__names && t.__names[selected]) || '' : '';
  return `<div class="panel ksp-topo-wrap" data-selected="${h(selected)}">
    <div class="ksp-topo-toolbar">
      <span class="ksp-topo-hint">点击任意资源，高亮其上下游关联</span>
      <span class="ksp-topo-stat" data-role="topo-stat"></span>
      <label class="ksp-topo-check"><input type="checkbox" data-action="ksp-topo-full" ${KSP.state.topoFull ? 'checked' : ''}/> 显示全部资源（含无连接的）</label>
      <span class="ksp-topo-selected" data-role="selected-info">${selName ? '已选中：' + h(selName) : '未选中'}</span>
      <button class="button small" data-action="ksp-topo-clear" ${selected ? '' : 'disabled'}>清除选择</button>
    </div>
    <div class="ksp-topo-scroll"><svg class="ksp-topo" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">
      <g class="ksp-topo-edges">${edgeHtml}</g>
      <g class="ksp-topo-nodes">${nodeHtml}</g>
    </svg></div>
    <div class="ksp-topo-foot">连线含义：<span class="ksp-edge ksp-edge-routes"></span>Ingress 路由到 Service · <span class="ksp-edge ksp-edge-selects"></span>Service 按 selector 选中 Pod · <span class="ksp-edge ksp-edge-owns"></span>工作负载拥有 Pod · <span class="ksp-edge ksp-edge-runs"></span>Pod 运行在节点</div>
  </div>`;
}
/* ============================ 创建工作负载向导 ============================ */
/** 组装 Deployment / StatefulSet / DaemonSet 的 YAML（KubeSphere 风格的简单表单）。 */
function buildWorkloadYaml(d) {
  const name = String(d.name || '').trim();
  const ns = String(d.namespace || '').trim() || 'default';
  const image = String(d.image || '').trim();
  const replicas = Math.max(0, parseInt(d.replicas || '1', 10) || 1);
  const port = parseInt(d.port || '80', 10) || 80;
  const kind = d.kind === 'statefulset' ? 'StatefulSet' : (d.kind === 'daemonset' ? 'DaemonSet' : 'Deployment');
  const lines = [
    'apiVersion: apps/v1',
    'kind: ' + kind,
    'metadata:',
    '  name: ' + name,
    '  namespace: ' + ns,
    '  labels:',
    '    app: ' + name,
    'spec:',
  ];
  if (kind !== 'DaemonSet') lines.push('  replicas: ' + replicas);
  lines.push('  selector:', '    matchLabels:', '      app: ' + name);
  lines.push('  template:', '    metadata:', '      labels:', '        app: ' + name, '    spec:', '      containers:');
  lines.push('        - name: ' + name);
  lines.push('          image: ' + image);
  lines.push('          ports:');
  lines.push('            - containerPort: ' + port);
  const res = [];
  if (d.cpu) res.push('              cpu: "' + d.cpu + '"');
  if (d.memory) res.push('              memory: "' + d.memory + '"');
  if (res.length) {
    lines.push('          resources:', '            requests:', ...res);
  }
  if (d.env) {
    lines.push('          env:');
    for (const pair of String(d.env).split(',')) {
      const i = pair.indexOf('=');
      if (i > 0) lines.push('            - name: ' + pair.slice(0, i).trim(), '              value: "' + pair.slice(i + 1).trim().replace(/"/g, '\\"') + '"');
    }
  }
  if (kind === 'StatefulSet') {
    lines.push('  serviceName: ' + name);
  }
  lines.push('---');
  lines.push('apiVersion: v1');
  lines.push('kind: Service');
  lines.push('metadata:');
  lines.push('  name: ' + name);
  lines.push('  namespace: ' + ns);
  lines.push('spec:');
  lines.push('  selector:');
  lines.push('    app: ' + name);
  lines.push('  ports:');
  lines.push('    - port: ' + port);
  lines.push('      targetPort: ' + port);
  return { yaml: lines.join('\n') + '\n', kind, name, ns, port };
}

/** 打开「创建工作负载」向导（表单 → 生成 YAML → apply）。 */
function openCreateWorkload() {
  const nsList = (S.summary && S.summary.namespaces ? S.summary.namespaces.map((n) => n.name) : ['default', 'kube-system']);
  formModal('创建工作负载', [
    { name: 'kind', label: '工作负载类型', type: 'select', options: [['deployment', 'Deployment（无状态应用）'], ['statefulset', 'StatefulSet（有状态应用）'], ['daemonset', 'DaemonSet（每节点一个）']] },
    { name: 'name', label: '名称', required: true, help: '小写字母、数字与连字符' },
    { name: 'namespace', label: '命名空间', type: 'select', options: nsList.map((n) => [n, n]) },
    { name: 'image', label: '容器镜像', required: true, ph: 'nginx:1.25' },
    { name: 'replicas', label: '副本数', type: 'number', default: '1', help: 'DaemonSet 忽略此项' },
    { name: 'port', label: '容器端口', type: 'number', default: '80' },
    { name: 'cpu', label: 'CPU 请求', help: '如 100m / 1；留空不设置' },
    { name: 'memory', label: '内存请求', help: '如 128Mi；留空不设置' },
    { name: 'env', label: '环境变量（k=v，逗号分隔）', help: '可选，如 MODE=prod,LEVEL=info' }
  ], { kind: 'deployment', replicas: '1', port: '80' }, async (data) => {
    const name = String(data.name || '').trim();
    if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(name)) { toast('名称不合法（小写字母、数字、连字符）', true); return; }
    if (!String(data.image || '').trim()) { toast('请填写容器镜像', true); return; }
    const built = buildWorkloadYaml(data);
    const wlDesc = '将在命名空间 ' + built.ns + ' 中创建 ' + built.kind + ' 与 Service，镜像 ' + String(data.image || '');
    confirmAction({
      title: '确认创建 ' + built.kind + ' · ' + built.name,
      description: wlDesc,
      danger: false,
      run: async () => {
        try {
          const out = await kapi(`/clusters/${cid()}/apply`, 'POST', { yaml: built.yaml, namespace: built.ns, dryRun: false, confirm: true });
          const failed = (out.results || []).filter((r) => r.error);
          if (failed.length) { toast('创建失败：' + (failed[0].error || ''), true); return; }
          const doneText = '已创建 ' + built.kind + ' ' + built.name;
          toast(doneText);
          K8S.cache = {};
          S.summaryAt = 0;
          S.namespace = built.ns;
          S.kind = built.kind === 'Deployment' ? 'deployments' : (built.kind === 'StatefulSet' ? 'statefulsets' : 'daemonsets');
          go('k8s-workloads');
        } catch (e) { toast(e.message, true); }
      }
    });
  }, 620);
}

/* ============================ 交互 ============================ */
const kspClicks = {
  'ksp-create-workload': () => openCreateWorkload(),
  'ksp-refresh': async () => {
    K8S.cache = {};
    S.summaryAt = 0;
    KSP.state.project = null;
    KSP.state.topology = null;
    refreshView();
  },
  'ksp-topology-refresh': async () => {
    KSP.state.topology = null;
    refreshView();
  },
  'ksp-open': (el) => {
    const ns = el.dataset.ns;
    if (!ns) return;
    KSP.state.projectNs = ns;
    KSP.state.projectTab = 'overview';
    KSP.state.project = null;
    S.namespace = ns;
    go('k8s-project');
  },
  'ksp-back': () => { go('k8s-projects'); },
  'ksp-tab': (el) => {
    KSP.state.projectTab = el.dataset.tab;
    refreshView();
  },
  'ksp-pods': (el) => {
    S.namespace = el.dataset.ns || S.namespace;
    K8S.cache = {};
    go('k8s-pods');
  },
  'ksp-topology': (el) => {
    S.namespace = el.dataset.ns || S.namespace;
    KSP.state.topology = null;
    go('k8s-topology');
  },
  'ksp-goto-kind': (el) => {
    S.kind = el.dataset.kind || 'deployments';
    S.namespace = el.dataset.ns || S.namespace;
    K8S.cache = {};
    go('k8s-workloads');
  },
  'ksp-topo-node': (el) => {
    // 选中 / 取消选中：只做本地高亮，不跳转页面
    const id = el.dataset.id || '';
    if (!id) return;
    KSP.state.topoSelected = KSP.state.topoSelected === id ? '' : id;
    applyTopoHighlight();
  },
  'ksp-topo-clear': () => {
    KSP.state.topoSelected = '';
    applyTopoHighlight();
  },

  'ksp-topo-open': (el) => {
    // 在对应列表页打开选中的资源
    const kind = el.dataset.kind, name = el.dataset.name;
    if (!name) return;
    if (kind === 'pod') { go('k8s-pods'); return; }
    if (kind === 'node') { go('k8s-nodes'); return; }
    if (kind === 'service' || kind === 'ingress') { go('k8s-network'); return; }
    if (kind === 'workload') { go('k8s-workloads'); return; }
  },
  'ksp-create-ns': () => {
    formModal('新建命名空间（项目）', [
      { name: 'name', label: '命名空间名称', required: true, help: '小写字母、数字与连字符，如 my-project' },
      { name: 'labels', label: '标签（k=v，逗号分隔）', help: '可选，如 team=dev,env=test' }
    ], {}, async (data) => {
      const name = String(data.name || '').trim();
      if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(name)) { toast('命名空间名称不合法（小写字母、数字、连字符）', true); return; }
      const labels = {};
      for (const pair of String(data.labels || '').split(',')) {
        const i = pair.indexOf('=');
        if (i > 0) labels[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
      }
      const yaml = `apiVersion: v1\nkind: Namespace\nmetadata:\n  name: ${name}\n${Object.keys(labels).length ? '  labels:\n' + Object.entries(labels).map(([k, v]) => `    ${k}: ${v}`).join('\n') + '\n' : ''}`;
      try {
        const out = await kapi(`/clusters/${cid()}/apply`, 'POST', { yaml, namespace: '', dryRun: false, confirm: true });
        const r = (out.results || [])[0] || {};
        if (r.error) { toast(r.error || '创建失败', true); return; }
        toast('命名空间已创建');
        K8S.cache = {};
        S.summaryAt = 0;
        refreshView();
      } catch (e) { toast(e.message, true); }
    }, 520);
  },
  'ksp-del-ns': (el) => {
    const ns = el.dataset.ns;
    if (!ns) return;
    confirmAction({
      title: '删除命名空间',
      description: `将删除命名空间 ${ns} 及其下所有资源（工作负载、容器组、服务、存储、配置）`,
      danger: true,
      run: async () => {
        try {
          await kapi(`/clusters/${cid()}/object?kind=namespaces&namespace=&name=${encodeURIComponent(ns)}`, 'DELETE', { confirm: true });
          toast(`命名空间 ${ns} 已删除`);
          K8S.cache = {};
          S.summaryAt = 0;
          KSP.state.project = null;
          go('k8s-projects');
        } catch (e) { toast(e.message, true); }
      }
    });
  },
};
KSP.clicks = kspClicks;

/* ============================ 拓扑高亮 ============================ */
/**
 * 应用拓扑选中高亮：
 *   - 选中节点：.is-selected（描边加粗 + 阴影）
 *   - 直接相邻节点：.is-related
 *   - 关联边：.is-active（流动虚线动画，表示数据流向）
 *   - 其余节点与边：.is-dim（淡出）
 */
function applyTopoHighlight() {
  const wrap = document.querySelector('.ksp-topo-wrap');
  if (!wrap) return;
  const sel = KSP.state.topoSelected || '';
  const nodes = wrap.querySelectorAll('.ksp-topo-node');
  const edges = wrap.querySelectorAll('.ksp-topo-edge');
  const info = wrap.querySelector('[data-role="selected-info"]');
  let selectedName = '';

  // 收集选中节点的直接邻居
  const neighbors = new Set();
  nodes.forEach((n) => {
    const id = n.dataset.id || '';
    if (id && id === sel) {
      selectedName = n.dataset.name || id;
      (n.dataset.related || '').split(',').filter(Boolean).forEach((x) => neighbors.add(x));
    }
  });

  nodes.forEach((n) => {
    n.classList.remove('is-selected', 'is-related', 'is-dim');
    const id = n.dataset.id || '';
    if (!sel) return;
    if (id === sel) n.classList.add('is-selected');
    else if (neighbors.has(id)) n.classList.add('is-related');
    else n.classList.add('is-dim');
  });

  edges.forEach((e) => {
    e.classList.remove('is-active', 'is-dim');
    if (!sel) return;
    const from = e.dataset.from || '', to = e.dataset.to || '';
    if (from === sel || to === sel) e.classList.add('is-active');
    else e.classList.add('is-dim');
  });

  if (info) info.textContent = selectedName ? ('已选中：' + selectedName + ' · 关联 ' + neighbors.size + ' 个资源') : '未选中';
  const stat = wrap.querySelector('[data-role="topo-stat"]');
  if (stat) {
    const t = KSP.state.topology || {};
    const total = (t.ingresses || []).length + (t.services || []).length + (t.workloads || []).length + (t.pods || []).length + (t.nodes || []).length;
    const trimmed = KSP.state.topoTrimmed || {};
    const capped = Object.keys(trimmed).reduce((a, k) => a + (trimmed[k] || 0), 0);
    stat.textContent = total ? ('已渲染 ' + nodes.length + ' / ' + total + ' 个资源' + (capped ? '（每列最多 40 个，按连接数排序）' : '')) : '';
  }
  const clearBtn = wrap.querySelector('[data-action="ksp-topo-clear"]');
  if (clearBtn) clearBtn.disabled = !sel;
}

/* 命名空间搜索 */
document.addEventListener('change', (e) => {
  if (e.target && e.target.dataset && e.target.dataset.action === 'ksp-topo-full') {
    KSP.state.topoFull = !!(e.target.checked);
    refreshView();
  }
});

document.addEventListener('input', (e) => {
  if (e.target && e.target.id === 'ksp-ns-search') {
    KSP.state.nsQuery = e.target.value;
    const id = e.target.selectionStart;
    refreshView();
    const el = document.getElementById('ksp-ns-search');
    if (el) { el.focus(); try { el.setSelectionRange(id, id); } catch { /* 忽略 */ } }
  }
});

/* 挂载：拓扑节点的 title 提示 + 恢复选中高亮 */
KSP.mount = (page) => {
  if (page !== 'k8s-topology') return;
  document.querySelectorAll('.ksp-topo-node').forEach((g) => {
    if (g.querySelector('title')) return;
    const t = document.createElementNS('http://www.w3.org/2000/svg', 'title');
    const kindText = String(g.dataset.kind || '');
    const nameText = String(g.dataset.name || '');
    t.textContent = kindText + ' · ' + nameText + '（点击高亮关联资源）';
    g.appendChild(t);
  });
  // 页面重新渲染后恢复之前选中的资源
  applyTopoHighlight();
};

Object.assign(pages, { 'k8s-projects': k8sProjectsPage, 'k8s-project': k8sProjectPage, 'k8s-topology': k8sTopologyPage });
Object.assign(SUBTITLES, {
  'k8s-projects': '以命名空间为「项目」组织集群资源',
  'k8s-project': '项目内的容器组、工作负载、配额与事件',
  'k8s-topology': 'Ingress → Service → 工作负载 → 容器组 → 节点 的关系图',
});
