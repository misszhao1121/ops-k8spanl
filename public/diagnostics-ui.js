'use strict';
/**
 * diagnostics-ui.js — 平台与集群健康诊断页面
 */
const DIAG = { state: { result: null } };
window.DIAG = DIAG;

async function diagnosticsPage() {
  let data = null, error = '';
  try { data = await api('/diagnostics'); DIAG.state.result = data; }
  catch (e) { error = e.message; DIAG.state.result = null; }
  const s = (data && data.summary) || { total: 0, ok: 0, warn: 0, error: 0, skip: 0, health: 'ok' };
  const icon = { ok: '✓', warn: '!', error: '✕', skip: '—' };
  const color = { ok: 'green', warn: 'amber', error: 'red', skip: '' };
  const groups = {};
  for (const it of (data && data.items) || []) (groups[it.category] = groups[it.category] || []).push(it);
  const groupNames = { runtime: '运行环境', storage: '存储', credential: '凭据', network: '网络', collect: '采集' };
  const sections = Object.entries(groups).map(([cat, items]) => `
    <div class="wl-sub-title">${h(groupNames[cat] || cat)}</div>
    <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th style="width:80px">状态</th><th>检查项</th><th>说明</th><th>详情</th></tr></thead>
      <tbody>${items.map((it) => `<tr>
        <td>${chip(icon[it.status] + ' ' + it.status, color[it.status])}</td>
        <td class="name-col"><b>${h(it.name)}</b></td>
        <td><span class="k8s-msg">${h(it.message)}</span></td>
        <td><span class="k8s-sub">${h(it.detail || '—')}</span></td>
      </tr>`).join('')}</tbody></table></div>`).join('');
  const healthText = { ok: '一切正常', warn: '存在告警项', error: '存在错误项' }[s.health] || '未知';
  return `<div class="toolbar"><div><div class="content-title">健康诊断</div>
      <div class="content-note">自动检查运行环境、存储、凭据、网络与采集链路，快速定位平台与集群的连接问题。</div></div>
      <div class="toolbar-right"><button class="button primary" data-action="diag-run">${I('refresh')} 重新诊断</button></div></div>
    ${error ? `<div class="mode-bar">${I('alert')} ${h(error)}</div>` : ''}
    ${data ? `<div class="info-cards">
      <div class="info-card"><div class="info-card-label">总体状态</div><div class="info-card-number ${s.health === 'error' ? 'red' : s.health === 'warn' ? 'amber' : 'green'}">${h(healthText)}</div><div class="info-card-foot">${data.checkedAt ? fmtFull(data.checkedAt) : ''}</div></div>
      <div class="info-card"><div class="info-card-label">正常</div><div class="info-card-number green">${s.ok}</div><div class="info-card-foot">检查通过</div></div>
      <div class="info-card"><div class="info-card-label">告警</div><div class="info-card-number amber">${s.warn}</div><div class="info-card-foot">建议关注</div></div>
      <div class="info-card"><div class="info-card-label">错误</div><div class="info-card-number red">${s.error}</div><div class="info-card-foot">需要处理</div></div>
    </div>${sections}` : ''}`;
}

const diagClicks = {
  'diag-run': async () => {
    toast('正在诊断…');
    try { await api('/diagnostics'); DIAG.state.result = null; refreshView(); }
    catch (e) { toast(e.message, true); }
  }
};

DIAG.clicks = diagClicks;
Object.assign(pages, { diagnostics: diagnosticsPage });
Object.assign(SUBTITLES, { diagnostics: '自动检查平台与集群的健康状况' });
