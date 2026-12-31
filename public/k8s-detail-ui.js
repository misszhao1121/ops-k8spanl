'use strict';
/**
 * k8s-detail-ui.js — 观星运维平台 · 工作负载详情页 / 节点详情页
 *
 * 参考 KubeSphere / Kuboard v4 的资源详情页：
 *   - k8s-workload-detail  工作负载详情：概览、容器、容器组、服务与路由、
 *                          配置引用、事件、YAML，支持扩缩容/重启/回滚/删除
 *   - k8s-node-detail      节点详情：概览、资源水位、容器组、条件、标签、事件、YAML
 *
 * 依赖 k8s.js 的全局：kapi / S / cid / clusterBar / tableHTML / phaseTag /
 * chip / bar / ago / cpuText / memText / pctOf / refreshView / go / toast /
 * confirmAction / codeBlock / yamlModal / opButtons 等。
 */
const KSD = {
  state: {
    kind: '',            // workloads: deployments/statefulsets/daemonsets/jobs/cronjobs
    name: '',
    ns: '',
    tab: 'overview',
    detail: null,        // /object 返回
    related: null,       // /related 返回
    pods: null,
    events: null,
    metrics: null,
    node: null,          // 节点对象（/resources?kind=nodes 里的一行）
    nodePods: null,
    loadedAt: 0,
  }
};
window.KSD = KSD;

/* ============================ 工作负载详情 ============================ */
async function k8sWorkloadDetailPage() {
  await loadClusters();
  const st = KSD.state;
  if (!st.kind || !st.name) {
    return `${clusterBar()}<div class="panel"><div class="empty">未指定工作负载。<button class="button small" data-action="k8s-workloads">返回工作负载列表</button></div></div>`;
  }
  const ns = st.ns || S.namespace || '';
  try {
    if (!st.detail || Date.now() - st.loadedAt > 15000) {
      st.detail = await kapi(`/clusters/${cid()}/object?kind=${encodeURIComponent(st.kind)}&namespace=${encodeURIComponent(ns)}&name=${encodeURIComponent(st.name)}`);
      st.related = null;
      st.pods = null;
      st.events = null;
      st.loadedAt = Date.now();
    }
  } catch (e) {
    return `${clusterBar()}<div class="mode-bar">${I('alert')} 读取 ${h(st.name)} 失败：${h(e.message)}</div>
      <button class="button" data-action="k8s-workloads">返回工作负载列表</button>`;
  }
  const obj = st.detail.object || {};
  const kind = obj.kind || st.kind;
  const meta = obj.metadata || {};
  const createdAge = meta.creationTimestamp ? Math.max(0, Math.floor((Date.now() - Date.parse(meta.creationTimestamp)) / 1000)) : 0;
  const spec = obj.spec || {};
  const status = obj.status || {};
  const labels = Object.entries(meta.labels || {});
  const containers = (((spec.template || {}).spec || {}).containers) || [];
  const replicas = spec.replicas === undefined ? null : spec.replicas;

  // 按标签页懒加载
  if (st.tab === 'pods' && st.pods === null) {
    try {
      const rows = await loadResources('pods');
      st.pods = rows.filter((p) => p.namespace === ns && (p.ownerName === st.name || String(p.name).startsWith(st.name + '-')));
    } catch (e) { st.pods = []; }
  }
  if (st.tab === 'related' && st.related === null) {
    try { st.related = await kapi(`/clusters/${cid()}/related?kind=${encodeURIComponent(st.kind)}&namespace=${encodeURIComponent(ns)}&name=${encodeURIComponent(st.name)}`); }
    catch (e) { st.related = { error: e.message }; }
  }
  if (st.tab === 'events' && st.events === null) {
    try { st.events = (await kapi(`/clusters/${cid()}/events?namespace=${encodeURIComponent(ns)}&involvedName=${encodeURIComponent(st.name)}&limit=200`)).events || []; }
    catch (e) { st.events = []; }
  }

  const tabs = [['overview', '概览'], ['containers', '容器'], ['pods', '容器组'], ['related', '服务与配置'], ['events', '事件'], ['yaml', 'YAML']];
  const tabHtml = tabs.map(([k, label]) => `<button class="ksd-tab ${st.tab === k ? 'active' : ''}" data-action="ksd-tab" data-tab="${k}">${label}</button>`).join('');

  let body = '';
  if (st.tab === 'overview') body = renderKsdWorkloadOverview(obj, st);
  else if (st.tab === 'containers') body = renderKsdContainers(containers);
  else if (st.tab === 'pods') body = renderKsdPods(st.pods || []);
  else if (st.tab === 'related') body = renderKsdRelated(st.related || {});
  else if (st.tab === 'events') body = renderKsdEvents(st.events || []);
  else body = codeBlock(st.detail.yaml || '');

  return `${clusterBar()}
    <div class="ksd-head">
      <div class="ksd-head-left">
        <button class="button small" data-action="k8s-workloads">${I('arrow')} 工作负载</button>
        <span class="ksd-head-icon">${I('layers')}</span>
        <div>
          <div class="ksd-head-title">${h(kind)} · ${h(st.name)}</div>
          <div class="ksd-head-sub">${h(ns || '—')} · 创建于 ${h(fmtFull(meta.creationTimestamp))} · ${h(ago(createdAge))}</div>
        </div>
        ${phaseTag(status.readyReplicas !== undefined && replicas !== null && status.readyReplicas < replicas ? 'Progressing' : (status.readyReplicas !== undefined ? 'Ready' : (status.phase || '—')))}
      </div>
      <div class="ksd-head-right">
        ${replicas !== null ? `<button class="button small" data-action="k8s-scale" data-kind="${h(st.kind)}" data-name="${h(st.name)}" data-ns="${h(ns)}" data-replicas="${replicas}">${I('sliders')} 扩缩容</button>` : ''}
        ${['deployments', 'statefulsets', 'daemonsets'].includes(st.kind) ? `<button class="button small" data-action="k8s-restart" data-kind="${h(st.kind)}" data-name="${h(st.name)}" data-ns="${h(ns)}">${I('refresh')} 重启</button>` : ''}
        ${st.kind === 'deployments' ? `<button class="button small" data-action="k8s-revisions" data-name="${h(st.name)}" data-ns="${h(ns)}">回滚</button>` : ''}
        <button class="button small" data-action="ksd-refresh">${I('refresh')} 刷新</button>
        <button class="button small danger" data-action="k8s-delete" data-kind="${h(st.kind)}" data-name="${h(st.name)}" data-ns="${h(ns)}">${I('trash')} 删除</button>
      </div>
    </div>
    <div class="ksd-tabs">${tabHtml}</div>
    <div class="ksd-body">${body}</div>`;
}

function renderKsdWorkloadOverview(obj, st) {
  const spec = obj.spec || {};
  const status = obj.status || {};
  const meta = obj.metadata || {};
  const containers = (((spec.template || {}).spec || {}).containers) || [];
  const replicas = spec.replicas === undefined ? '—' : spec.replicas;
  const labels = Object.entries(meta.labels || {});
  const annotations = Object.entries(meta.annotations || {});
  return `<div class="info-cards">
      <div class="info-card"><div class="info-card-label">副本</div><div class="info-card-number ${status.readyReplicas < spec.replicas ? 'amber' : 'green'}">${status.readyReplicas ?? 0}/${replicas}</div><div class="info-card-foot">就绪 / 期望 · 可用 ${status.availableReplicas ?? 0} · 更新 ${status.updatedReplicas ?? 0}</div></div>
      <div class="info-card"><div class="info-card-label">容器</div><div class="info-card-number">${containers.length}</div><div class="info-card-foot">${h(containers.map((c) => c.name).join(', ').slice(0, 60)) || '—'}</div></div>
      <div class="info-card"><div class="info-card-label">镜像</div><div class="info-card-number" style="font-size:13px;word-break:break-all">${h((containers[0] || {}).image || '—')}</div><div class="info-card-foot">${containers.length > 1 ? `另有 ${containers.length - 1} 个容器` : ''}</div></div>
      <div class="info-card"><div class="info-card-label">创建时间</div><div class="info-card-number" style="font-size:16px">${fmtFull(meta.creationTimestamp)}</div><div class="info-card-foot">${h(meta.uid || '')}</div></div>
    </div>
    <div class="ksd-grid">
      <div class="panel"><div class="panel-title">基本属性</div>
        ${[['名称', meta.name], ['命名空间', meta.namespace || '（集群级）'], ['类型', obj.kind || ''], ['副本数', replicas],
          ['策略', spec.strategy ? spec.strategy.type : (spec.updateStrategy ? spec.updateStrategy.type : '—')],
          ['服务账号', spec.template ? spec.template.spec.serviceAccountName || 'default' : '—'],
          ['重启策略', spec.template ? spec.template.spec.restartPolicy || 'Always' : '—'],
          ['资源版本', meta.resourceVersion]].map(([k, v]) => `<div class="ksd-row"><span>${k}</span><b>${h(v ?? '—')}</b></div>`).join('')}
      </div>
      <div class="panel"><div class="panel-title">标签 ${labels.length ? `<span class="ksd-count">${labels.length}</span>` : ''}</div>
        ${labels.length ? `<div class="ksd-tags">${labels.map(([k, v]) => `<span class="ksd-tag"><b>${h(k)}</b>=${h(v)}</span>`).join('')}</div>` : '<div class="empty" style="padding:10px">没有标签</div>'}
        ${annotations.length ? `<div class="panel-title" style="margin-top:12px">注解 <span class="ksd-count">${annotations.length}</span></div>
          <div class="ksd-tags">${annotations.slice(0, 20).map(([k, v]) => `<span class="ksd-tag" title="${h(v)}"><b>${h(k)}</b></span>`).join('')}</div>` : ''}
      </div>
    </div>`;
}

function renderKsdContainers(containers) {
  if (!containers.length) return '<div class="empty">该工作负载没有容器</div>';
  return `<div class="ksd-grid">${containers.map((c) => {
    const res = c.resources || {};
    const lim = res.limits || {};
    const req = res.requests || {};
    const ports = (c.ports || []).map((p) => `${p.name || ''}:${p.containerPort}/${p.protocol || 'TCP'}`).join(', ');
    const env = c.env || [];
    return `<div class="panel ksd-container">
      <div class="ksd-container-head"><span class="ksd-container-icon">${I('box')}</span><b>${h(c.name)}</b>${c.imagePullPolicy ? chip(c.imagePullPolicy) : ''}</div>
      <div class="ksd-row"><span>镜像</span><b class="ksd-break">${h(c.image || '—')}</b></div>
      ${ports ? `<div class="ksd-row"><span>端口</span><b>${h(ports)}</b></div>` : ''}
      <div class="ksd-row"><span>CPU 请求 / 限制</span><b>${h(req.cpu || '—')} / ${h(lim.cpu || '—')}</b></div>
      <div class="ksd-row"><span>内存 请求 / 限制</span><b>${h(req.memory || '—')} / ${h(lim.memory || '—')}</b></div>
      ${c.command ? `<div class="ksd-row"><span>命令</span><b class="ksd-break">${h((c.command || []).join(' '))}</b></div>` : ''}
      ${c.args ? `<div class="ksd-row"><span>参数</span><b class="ksd-break">${h((c.args || []).join(' '))}</b></div>` : ''}
      ${env.length ? `<div class="ksd-row"><span>环境变量</span><b class="ksd-break">${h(env.map((e) => e.name).join(', ').slice(0, 200))}</b></div>` : ''}
      ${(c.volumeMounts || []).length ? `<div class="ksd-row"><span>挂载卷</span><b class="ksd-break">${h((c.volumeMounts || []).map((m) => `${m.name}:${m.mountPath}`).join(', ').slice(0, 200))}</b></div>` : ''}
    </div>`;
  }).join('')}</div>`;
}

function renderKsdPods(pods) {
  if (!pods.length) return '<div class="empty">该工作负载下没有容器组</div>';
  return tableHTML([
    { title: '名称', render: (p) => `<b>${h(p.name)}</b>` },
    { title: '状态', render: (p) => phaseTag(p.phase) },
    { title: '就绪', render: (p) => p.ready },
    { title: '重启', render: (p) => `<span class="${p.restarts > 5 ? 'red' : p.restarts ? 'amber' : ''}">${p.restarts}</span>` },
    { title: '节点', render: (p) => h(p.node || '—') },
    { title: 'Pod IP', render: (p) => h(p.podIP || '—') },
    { title: '运行时长', render: (p) => ago(p.age) },
    { title: '操作', render: (p) => `<div class="inline-actions"><button class="button small" data-action="pod-detail" data-name="${h(p.name)}" data-ns="${h(p.namespace)}">${I('info')} 详情</button><button class="button small" data-action="k8s-logs" data-name="${h(p.name)}" data-ns="${h(p.namespace)}" data-containers="${h((p.containers || []).map((c) => c.name).join(','))}">日志</button></div>` }
  ], pods, '无容器组');
}

function renderKsdRelated(rel) {
  if (rel.error) return `<div class="mode-bar">${I('alert')} 读取关联资源失败：${h(rel.error)}</div>`;
  const cm = rel.configMaps || [], sec = rel.secrets || [], svc = rel.services || [], pvc = rel.pvcs || [];
  const blocks = [];
  if (svc.length) blocks.push(`<div class="panel"><div class="panel-title">关联服务 <span class="ksd-count">${svc.length}</span></div>
    ${tableHTML([{ title: '服务名', render: (x) => `<b>${h(x.name || '')}</b>` }, { title: '类型', render: (x) => h(x.type || '—') }, { title: 'ClusterIP', render: (x) => h(x.clusterIP || '—') }, { title: '端口', render: (x) => `<span class="k8s-msg">${h(x.ports || '—')}</span>` }], svc, '无')}</div>`);
  if (pvc.length) blocks.push(`<div class="panel"><div class="panel-title">关联存储 <span class="ksd-count">${pvc.length}</span></div>
    ${tableHTML([{ title: '名称', render: (x) => `<b>${h(x.name || '')}</b>` }, { title: '状态', render: (x) => phaseTag(x.status || '—') }, { title: '容量', render: (x) => h(x.capacity || '—') }, { title: 'StorageClass', render: (x) => h(x.storageClass || '—') }], pvc, '无')}</div>`);
  if (cm.length) blocks.push(`<div class="panel"><div class="panel-title">引用 ConfigMap <span class="ksd-count">${cm.length}</span></div>
    ${tableHTML([{ title: '名称', render: (x) => `<b>${h(x.name || '')}</b>` }, { title: '存在', render: (x) => x.exists === false ? chip('不存在', 'red') : chip('存在', 'green') }, { title: '键', render: (x) => h(Object.keys(x.data || {}).join(', ') || '—') }], cm, '无')}</div>`);
  if (sec.length) blocks.push(`<div class="panel"><div class="panel-title">引用 Secret <span class="ksd-count">${sec.length}</span></div>
    ${tableHTML([{ title: '名称', render: (x) => `<b>${h(x.name || '')}</b>` }, { title: '存在', render: (x) => x.exists === false ? chip('不存在', 'red') : chip('存在', 'green') }, { title: '类型', render: (x) => h(x.type || '—') }, { title: '键', render: (x) => h(Object.keys(x.data || {}).join(', ') || '—') }], sec, '无')}</div>`);
  if (!blocks.length) return '<div class="empty">没有关联的服务、存储或配置</div>';
  return blocks.join('');
}

function renderKsdEvents(events) {
  if (!events.length) return '<div class="empty">暂无相关事件</div>';
  return tableHTML([
    { title: '级别', render: (e) => chip(e.type, e.type === 'Warning' ? 'red' : '') },
    { title: '原因', render: (e) => `<b>${h(e.reason)}</b>` },
    { title: '对象', render: (e) => h(e.object || '') },
    { title: '次数', render: (e) => e.count },
    { title: '时间', render: (e) => fmt(e.time) },
    { title: '信息', render: (e) => `<span class="k8s-msg">${h(e.message)}</span>` }
  ], events, '暂无事件');
}

/* ============================ 节点详情 ============================ */
async function k8sNodeDetailPage() {
  await loadClusters();
  const st = KSD.state;
  if (!st.nodeName) {
    return `${clusterBar()}<div class="panel"><div class="empty">未指定节点。<button class="button small" data-action="k8s-nodes">返回节点列表</button></div></div>`;
  }
  try {
    if (!st.node || Date.now() - st.loadedAt > 15000) {
      const sum = await loadSummary(true);
      st.node = (sum.nodes || []).find((n) => n.name === st.nodeName) || null;
      st.nodeObj = null;
      st.nodePods = null;
      st.events = null;
      st.loadedAt = Date.now();
    }
  } catch (e) {
    return `${clusterBar()}<div class="mode-bar">${I('alert')} 读取节点失败：${h(e.message)}</div>`;
  }
  if (!st.node) return `${clusterBar()}<div class="panel"><div class="empty">节点 ${h(st.nodeName)} 不存在或当前凭据无权限</div></div>`;
  const n = st.node;
  if (st.tab === 'node-pods' && st.nodePods === null) {
    try {
      const rows = await loadResources('pods');
      st.nodePods = rows.filter((p) => p.node === st.nodeName);
    } catch (e) { st.nodePods = []; }
  }
  if (st.tab === 'node-events' && st.events === null) {
    try { st.events = (await kapi(`/clusters/${cid()}/events?involvedName=${encodeURIComponent(st.nodeName)}&limit=200`)).events || []; }
    catch (e) { st.events = []; }
  }
  const tabs = [['node-overview', '概览'], ['node-pods', '容器组'], ['node-conditions', '条件'], ['node-labels', '标签'], ['node-events', '事件'], ['node-yaml', 'YAML']];
  const tabHtml = tabs.map(([k, label]) => `<button class="ksd-tab ${st.tab === k ? 'active' : ''}" data-action="ksd-tab" data-tab="${k}">${label}</button>`).join('');

  let body = '';
  if (st.tab === 'node-overview') body = renderKsdNodeOverview(n);
  else if (st.tab === 'node-pods') body = renderKsdNodePods(st.nodePods || []);
  else if (st.tab === 'node-conditions') body = renderKsdNodeConditions(n);
  else if (st.tab === 'node-labels') body = renderKsdNodeLabels(n);
  else if (st.tab === 'node-events') body = renderKsdEvents(st.events || []);
  else body = st.nodeYaml ? codeBlock(st.nodeYaml) : '<div class="empty">正在读取 YAML…</div>';

  return `${clusterBar()}
    <div class="ksd-head">
      <div class="ksd-head-left">
        <button class="button small" data-action="k8s-nodes">${I('arrow')} 节点</button>
        <span class="ksd-head-icon">${I('server')}</span>
        <div>
          <div class="ksd-head-title">${h(n.name)}</div>
          <div class="ksd-head-sub">${h((n.roles || []).join(',') || 'worker')} · ${h(n.version || '')} · ${h(n.os || '')}</div>
        </div>
        ${phaseTag(n.status)}${n.unschedulable ? chip('已封锁', 'amber') : ''}
      </div>
      <div class="ksd-head-right">
        <button class="button small" data-action="k8s-cordon" data-name="${h(n.name)}" data-unschedulable="${n.unschedulable ? 1 : 0}">${n.unschedulable ? '解除封锁' : '封锁'}</button>
        <button class="button small danger" data-action="k8s-drain" data-name="${h(n.name)}">${I('alert')} 驱逐</button>
        <button class="button small" data-action="k8s-label-node" data-name="${h(n.name)}">${I('edit')} 标签</button>
        <button class="button small" data-action="ksd-refresh">${I('refresh')} 刷新</button>
      </div>
    </div>
    <div class="ksd-tabs">${tabHtml}</div>
    <div class="ksd-body">${body}</div>`;
}

function renderKsdNodeOverview(n) {
  const usage = n.usage || {};
  const alloc = n.alloc || {};
  const req = n.requested || {};
  const conds = n.conditions || [];
  return `<div class="info-cards">
      <div class="info-card"><div class="info-card-label">CPU 用量</div><div class="info-card-number">${cpuText(usage.cpuM)}</div><div class="info-card-foot">${bar(usage.cpuPct, (usage.cpuPct || 0) + '% / 可分配 ' + cpuText(alloc.cpuM))}</div></div>
      <div class="info-card"><div class="info-card-label">内存用量</div><div class="info-card-number">${memText(usage.mem)}</div><div class="info-card-foot">${bar(usage.memPct, (usage.memPct || 0) + '% / 可分配 ' + memText(alloc.mem))}</div></div>
      <div class="info-card"><div class="info-card-label">资源请求</div><div class="info-card-number">${cpuText(req.cpuM)}</div><div class="info-card-foot">${bar(req.cpuPct, 'CPU ' + (req.cpuPct || 0) + '% · 内存 ' + (req.memPct || 0) + '%')}</div></div>
      <div class="info-card"><div class="info-card-label">容器组</div><div class="info-card-number">${n.podCount ?? 0}</div><div class="info-card-foot">上限 ${h((n.allocatable || {}).pods || '—')}</div></div>
      <div class="info-card"><div class="info-card-label">运行时长</div><div class="info-card-number" style="font-size:18px">${ago(n.age)}</div><div class="info-card-foot">创建于 ${fmt(n.createdAt)}</div></div>
    </div>
    <div class="ksd-grid">
      <div class="panel"><div class="panel-title">节点信息</div>
        ${[['节点名称', n.name], ['状态', n.status], ['角色', (n.roles || []).join(', ') || 'worker'], ['地址', n.addresses || '—'],
          ['版本', n.version || '—'], ['操作系统', n.os || '—'], ['容器运行时', n.runtime || '—'], ['架构', n.arch || '—'],
          ['内核', n.kernel || '—'], ['可调度', n.unschedulable ? '否（已封锁）' : '是']].map(([k, v]) => `<div class="ksd-row"><span>${k}</span><b>${h(v ?? '—')}</b></div>`).join('')}
      </div>
      <div class="panel"><div class="panel-title">容量与可分配</div>
        ${[['CPU 容量', cpuText(((n.capacity || {}).cpu || '0'))], ['CPU 可分配', cpuText(alloc.cpuM)], ['内存容量', memText(((n.capacity || {}).memory || '0'))], ['内存可分配', memText(alloc.mem)], ['Pod 容量', (n.capacity || {}).pods || '—'], ['Pod 可分配', (n.allocatable || {}).pods || '—']].map(([k, v]) => `<div class="ksd-row"><span>${k}</span><b>${h(v ?? '—')}</b></div>`).join('')}
        <div class="panel-title" style="margin-top:12px">异常条件</div>
        ${conds.length ? conds.map((c) => `<div class="ksd-row"><span>${h(c.type)}</span><b class="red">${h(c.reason || c.message || 'True')}</b></div>`).join('') : '<div class="empty" style="padding:10px">无异常条件</div>'}
      </div>
    </div>`;
}

function renderKsdNodePods(pods) {
  if (!pods.length) return '<div class="empty">该节点上没有容器组</div>';
  return tableHTML([
    { title: '名称', render: (p) => `<b>${h(p.name)}</b><div class="k8s-sub">${h(p.namespace)}</div>` },
    { title: '状态', render: (p) => phaseTag(p.phase) },
    { title: '就绪', render: (p) => p.ready },
    { title: '重启', render: (p) => `<span class="${p.restarts > 5 ? 'red' : p.restarts ? 'amber' : ''}">${p.restarts}</span>` },
    { title: 'CPU', render: (p) => cpuText((p.usage || {}).cpuM) },
    { title: '内存', render: (p) => memText((p.usage || {}).mem) },
    { title: '操作', render: (p) => `<div class="inline-actions"><button class="button small" data-action="pod-detail" data-name="${h(p.name)}" data-ns="${h(p.namespace)}">${I('info')} 详情</button><button class="button small" data-action="k8s-logs" data-name="${h(p.name)}" data-ns="${h(p.namespace)}" data-containers="${h((p.containers || []).map((c) => c.name).join(','))}">日志</button></div>` }
  ], pods, '无容器组');
}

function renderKsdNodeConditions(n) {
  const conds = n.conditions || [];
  const rows = conds.length ? conds : [];
  return tableHTML([
    { title: '类型', render: (c) => `<b>${h(c.type)}</b>` },
    { title: '状态', render: (c) => phaseTag(c.status) },
    { title: '原因', render: (c) => h(c.reason || '—') },
    { title: '信息', render: (c) => `<span class="k8s-msg">${h(c.message || '—')}</span>` }
  ], rows, '没有条件信息');
}

function renderKsdNodeLabels(n) {
  const labels = Object.entries(n.labels || {});
  if (!labels.length) return '<div class="empty">没有标签</div>';
  return `<div class="panel"><div class="ksd-tags">${labels.map(([k, v]) => `<span class="ksd-tag"><b>${h(k)}</b>=${h(v)}</span>`).join('')}</div></div>`;
}

/* ============================ 交互 ============================ */
const ksdClicks = {
  'ksd-tab': async (el) => {
    const st = KSD.state;
    st.tab = el.dataset.tab;
    // 节点 YAML 按需读取
    if (st.tab === 'node-yaml' && !st.nodeYaml && st.nodeName) {
      try {
        const out = await kapi(`/clusters/${cid()}/object?kind=nodes&namespace=&name=${encodeURIComponent(st.nodeName)}`);
        st.nodeYaml = out.yaml || '';
      } catch (e) { st.nodeYaml = ''; }
    }
    refreshView();
  },
  'ksd-refresh': () => {
    KSD.state.loadedAt = 0;
    KSD.state.pods = null;
    KSD.state.related = null;
    KSD.state.events = null;
    KSD.state.nodePods = null;
    KSD.state.nodeYaml = '';
    refreshView();
  },
  'k8s-workload-detail': (el) => {
    KSD.state.kind = el.dataset.kind || 'deployments';
    KSD.state.name = el.dataset.name || '';
    KSD.state.ns = el.dataset.ns || S.namespace || '';
    KSD.state.tab = 'overview';
    KSD.state.detail = null;
    KSD.state.related = null;
    KSD.state.pods = null;
    KSD.state.events = null;
    KSD.state.loadedAt = 0;
    go('k8s-workload-detail');
  },
  'k8s-node-detail': (el) => {
    KSD.state.nodeName = el.dataset.name || '';
    KSD.state.tab = 'node-overview';
    KSD.state.node = null;
    KSD.state.nodePods = null;
    KSD.state.events = null;
    KSD.state.nodeYaml = '';
    KSD.state.loadedAt = 0;
    go('k8s-node-detail');
  },
  'k8s-workloads': () => { go('k8s-workloads'); },
  'k8s-nodes': () => { go('k8s-nodes'); },
};
KSD.clicks = ksdClicks;

Object.assign(pages, { 'k8s-workload-detail': k8sWorkloadDetailPage, 'k8s-node-detail': k8sNodeDetailPage });
Object.assign(SUBTITLES, {
  'k8s-workload-detail': '工作负载的容器、容器组、关联资源与事件',
  'k8s-node-detail': '节点的资源水位、容器组、条件与标签',
});
