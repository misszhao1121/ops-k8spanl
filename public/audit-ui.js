'use strict';
/**
 * audit-ui.js — 审计日志与变更审批前端
 *
 * 页面：
 *   audit-log    审计事件（可检索、可导出 CSV）
 *   change-plans 变更计划审批（同意 / 驳回 / 回滚）
 */
const AUD = { state: { events: [], plans: [], stats: null, filters: { q: '', action: '', category: '', result: '' } } };

/* 审计分类中文名与配色 */
const AUDIT_CATEGORY = {
  auth: { label: '登录认证', color: '' },
  'permission-denied': { label: '权限拒绝', color: 'red' },
  sql: { label: '数据库', color: 'amber' },
  ssh: { label: 'SSH 远程', color: 'amber' },
  k8s: { label: '容器平台', color: '' },
  registry: { label: '镜像仓库', color: '' },
  host: { label: '主机与告警', color: '' },
  collect: { label: '采集配置', color: '' },
  rbac: { label: '用户与权限', color: '' },
  backup: { label: '备份', color: '' },
  setting: { label: '系统设置', color: '' },
  notify: { label: '通知渠道', color: '' },
  agent: { label: 'AI Agent', color: 'amber' },
};
const auditCatLabel = (c) => (AUDIT_CATEGORY[c] ? AUDIT_CATEGORY[c].label : (c || '未分类'));
const auditCatColor = (c) => (AUDIT_CATEGORY[c] ? AUDIT_CATEGORY[c].color : '');
window.AUD = AUD;

const audApi = (path, method = 'GET', data) => api(path, method, data);

/* ============================ 审计日志 ============================ */
async function auditLogPage() {
  const f = AUD.state.filters;
  const params = new URLSearchParams();
  if (f.q) params.set('q', f.q);
  if (f.action) params.set('action', f.action);
  if (f.category) params.set('category', f.category);
  if (f.result) params.set('result', f.result);
  let data = { events: [], stats: null, riskyActions: {} };
  let error = '';
  let denied = false;
  try { data = await audApi(`/audit/events?${params}`); AUD.state.events = data.events || []; AUD.state.stats = data.stats; }
  catch (e) { error = e.message; AUD.state.events = []; denied = /没有权限/.test(e.message || ''); }
  const st = data.stats || { total: 0, byAction: {}, byResult: {} };
  const rows = AUD.state.events.map((e) => `<tr>
    <td class="name-col"><b>${h(e.actorName || e.actor)}</b><div class="k8s-sub">${h(e.ip || '—')}</div></td>
    <td><span class="k8s-sub">${fmtFull(e.time)}</span></td>
    <td>${chip(e.action || '—', e.action && e.action.includes('delete') ? 'red' : e.action && e.action.includes('update') ? 'amber' : '')}
      <div class="k8s-sub">${chip(auditCatLabel(e.category), auditCatColor(e.category))}</div></td>
    <td><span class="k8s-msg" title="${h(e.target)}">${h(e.target || '—')}</span>${e.namespace ? `<div class="k8s-sub">${h(e.namespace)}</div>` : ''}</td>
    <td>${e.result === 'success' ? chip('成功', 'green') : chip('失败', 'red')}</td>
    <td><span class="k8s-msg" title="${h(e.message)}">${h(e.message || '—')}</span>
      ${(e.changes || []).length ? `<div class="k8s-sub">${e.changes.map((c) => h(`${c.field}: ${c.from || '空'} → ${c.to}`)).join('<br/>')}</div>` : ''}</td>
  </tr>`).join('');
  const actionOptions = Object.entries(st.byAction || {}).sort((a, b) => b[1] - a[1]);
  const catOptions = Object.entries(st.byCategory || {}).sort((a, b) => b[1] - a[1]);
  return `<div class="toolbar"><div class="toolbar-left">
      <input class="input search" id="au-q" placeholder="搜索操作人 / 动作 / 对象 / 说明" value="${h(f.q)}" style="min-width:260px"/>
      <select class="select" id="au-action"><option value="">全部动作</option>${actionOptions.map(([a, n]) => `<option value="${h(a)}" ${f.action === a ? 'selected' : ''}>${h(a)}（${n}）</option>`).join('')}</select>
      <select class="select" id="au-category"><option value="">全部分类</option>${catOptions.map(([c, n]) => `<option value="${h(c)}" ${f.category === c ? 'selected' : ''}>${h(auditCatLabel(c))}（${n}）</option>`).join('')}</select>
      <select class="select" id="au-result"><option value="">全部结果</option><option value="success" ${f.result === 'success' ? 'selected' : ''}>成功</option><option value="failed" ${f.result === 'failed' ? 'selected' : ''}>失败</option></select>
      <button class="button small primary" data-action="au-filter">筛选</button>
    </div>
    <div class="toolbar-right">${denied ? '' : `<span class="k8s-meta">共 ${st.total} 条事件</span>
      <button class="button" data-action="au-export">${I('download')} 导出 CSV</button>`}</div></div>
    ${error ? `<div class="mode-bar">${I('alert')} ${h(error)}${denied ? '（审计日志需要 platform:audit-read 权限，请联系管理员分配）' : ''}</div>` : ''}
    ${denied ? '' : `<div class="info-cards">
      <div class="info-card"><div class="info-card-label">审计事件</div><div class="info-card-number">${st.total}</div><div class="info-card-foot">最多保留 5000 条</div></div>
      <div class="info-card"><div class="info-card-label">成功</div><div class="info-card-number">${(st.byResult || {}).success || 0}</div><div class="info-card-foot">操作完成</div></div>
      <div class="info-card"><div class="info-card-label">失败</div><div class="info-card-number">${(st.byResult || {}).failed || 0}</div><div class="info-card-foot">需要关注</div></div>
      <div class="info-card"><div class="info-card-label">操作人数</div><div class="info-card-number">${Object.keys(st.byActor || {}).length}</div><div class="info-card-foot">不同账号</div></div>
    </div>`}
    <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>操作人</th><th>时间</th><th>动作</th><th>对象</th><th>结果</th><th>说明</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="6"><div class="empty">${denied ? '无权查看审计日志' : '暂无审计事件'}</div></td></tr>`}</tbody></table></div>`;
}

/* ============================ 变更计划 ============================ */
async function changePlansPage() {
  let plans = [];
  let error = '';
  try { const d = await audApi('/change-plans'); plans = d.plans || []; AUD.state.plans = plans; }
  catch (e) { error = e.message; }
  const statusLabel = { pending: ['待审批', 'amber'], approved: ['已通过', 'green'], rejected: ['已驳回', 'red'], executed: ['已执行', 'blue'], failed: ['执行失败', 'red'], 'rolled-back': ['已回滚', ''] };
  const rows = plans.map((p) => {
    const [label, color] = statusLabel[p.status] || [p.status, ''];
    return `<tr>
      <td class="name-col"><b>${h(p.title)}</b><div class="k8s-sub">${h(p.target || '—')}</div></td>
      <td>${chip(label, color)}</td>
      <td>${h(p.createdByName || p.createdBy || '—')}<div class="k8s-sub">${fmtFull(p.createdAt)}</div></td>
      <td>${p.approvedBy ? `${h(p.approvedBy)}<div class="k8s-sub">${fmtFull(p.approvedAt)}</div>` : (p.rejectedBy ? `${h(p.rejectedBy)}<div class="k8s-sub">${fmtFull(p.rejectedAt)}</div>` : '—')}</td>
      <td><span class="k8s-msg" title="${h(p.reason || '')}">${h(p.reason || '—')}</span></td>
      <td><div class="inline-actions">
        ${p.status === 'pending' ? `<button class="button small primary" data-action="cp-approve" data-id="${h(p.id)}">同意</button><button class="button small danger" data-action="cp-reject" data-id="${h(p.id)}">驳回</button>` : ''}
        ${p.status === 'executed' ? `<button class="button small" data-action="cp-rollback" data-id="${h(p.id)}">回滚</button>` : ''}
      </div></td></tr>`;
  }).join('');
  return `<div class="toolbar"><div><div class="content-title">变更审批</div>
      <div class="content-note">高风险操作（删除工作负载、缩容、更新镜像、删除命名空间等）可先生成变更计划，经他人审批后执行；计划保留执行前快照以便回滚。</div></div>
      <div class="toolbar-right"><span class="k8s-meta">待审批 ${plans.filter((p) => p.status === 'pending').length} 项</span></div></div>
    ${error ? `<div class="mode-bar">${I('alert')} ${h(error)}</div>` : ''}
    <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>变更</th><th>状态</th><th>提交人</th><th>审批人</th><th>意见</th><th>操作</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="6"><div class="empty">暂无变更计划</div></td></tr>'}</tbody></table></div>`;
}

/* ============================ 交互 ============================ */
const audClicks = {
  'au-filter': () => {
    AUD.state.filters.q = (document.getElementById('au-q') || {}).value || '';
    AUD.state.filters.action = (document.getElementById('au-action') || {}).value || '';
    AUD.state.filters.category = (document.getElementById('au-category') || {}).value || '';
    AUD.state.filters.result = (document.getElementById('au-result') || {}).value || '';
    refreshView();
  },
  'au-export': () => { window.location.href = '/api/audit/export?limit=2000'; },
  'cp-approve': (el) => {
    const p = AUD.state.plans.find((x) => x.id === el.dataset.id);
    if (!p) return;
    const reason = prompt(`同意变更「${p.title}」？可填写审批意见：`, '');
    if (reason === null) return;
    audApi(`/change-plans/${p.id}`, 'POST', { op: 'approve', reason }).then(() => { toast('已审批通过'); refreshView(); }).catch((e) => toast(e.message, true));
  },
  'cp-reject': (el) => {
    const p = AUD.state.plans.find((x) => x.id === el.dataset.id);
    if (!p) return;
    const reason = prompt(`驳回变更「${p.title}」？请填写驳回原因：`, '');
    if (reason === null) return;
    if (!reason.trim()) return toast('请填写驳回原因', true);
    audApi(`/change-plans/${p.id}`, 'POST', { op: 'reject', reason }).then(() => { toast('已驳回'); refreshView(); }).catch((e) => toast(e.message, true));
  },
  'cp-rollback': (el) => {
    const p = AUD.state.plans.find((x) => x.id === el.dataset.id);
    if (!p) return;
    if (!confirm(`确认回滚变更「${p.title}」？`)) return;
    audApi(`/change-plans/${p.id}`, 'POST', { op: 'rollback' }).then(() => { toast('已标记回滚'); refreshView(); }).catch((e) => toast(e.message, true));
  }
};

AUD.clicks = audClicks;
Object.assign(pages, { 'audit-log': auditLogPage, 'change-plans': changePlansPage });
Object.assign(SUBTITLES, {
  'audit-log': '记录所有变更操作：操作人、对象、动作与结果',
  'change-plans': '高风险变更的审批与回滚'
});
