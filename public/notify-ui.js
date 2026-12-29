'use strict';
/**
 * notify-ui.js — 告警通知渠道管理前端
 *
 * 页面：
 *   notify-channels  通知渠道（Webhook 推送配置）
 *
 * 告警产生时会自动向所有启用的渠道推送 JSON，
 * 便于对接企业微信 / 钉钉 / Slack 等外部系统。
 */
const NOTIFY = { state: { channels: [] } };
window.NOTIFY = NOTIFY;

const notifyApi = (path, method = 'GET', data) => api('/notify' + path, method, data);

/* 通知级别说明 */
const NOTIFY_LEVELS = [
  { id: 'info', label: '全部（info 及以上）' },
  { id: 'warning', label: '仅警告及以上（warning / critical）' },
  { id: 'critical', label: '仅严重（critical）' },
];

/* ============================ 通知渠道页 ============================ */
async function notifyChannelsPage() {
  let data;
  try {
    data = await notifyApi('/channels');
  } catch (e) {
    return `<div class="panel"><div class="empty">加载通知渠道失败：${h(e.message)}</div></div>`;
  }
  NOTIFY.state.channels = data.channels || [];

  const rows = NOTIFY.state.channels.map((c) => `<tr>
    <td class="name-col"><b>${h(c.name)}</b><div class="k8s-sub">${h(c.type || 'webhook')}</div></td>
    <td><div class="k8s-sub" style="word-break:break-all">${h(c.url)}</div></td>
    <td>${chip(levelLabel(c.minLevel))}</td>
    <td>${c.enabled ? chip('已启用', 'green') : chip('已停用', 'red')}</td>
    <td class="row-actions">
      <button class="button ghost" data-action="notify-test" data-id="${h(c.id)}">${I('play')} 测试</button>
      <button class="button ghost" data-action="notify-edit" data-id="${h(c.id)}">${I('edit')} 编辑</button>
      <button class="button danger ghost" data-action="notify-del" data-id="${h(c.id)}">${I('trash')} 删除</button>
    </td>
  </tr>`).join('');

  return `<div class="panel">
    <div class="panel-head">
      <div>
        <div class="panel-title">告警通知渠道</div>
        <div class="panel-desc">告警产生时自动向以下地址推送 JSON，可对接企业微信 / 钉钉 / Slack 等</div>
      </div>
      <button class="button primary" data-action="notify-new">${I('plus')} 新建渠道</button>
    </div>
    ${NOTIFY.state.channels.length === 0
      ? `<div class="empty">尚未配置通知渠道。新建后，服务监控失败与规则自动告警都会推送到该地址。</div>`
      : `<table class="table"><thead><tr><th>名称</th><th>Webhook 地址</th><th>通知级别</th><th>状态</th><th></th></tr></thead><tbody>${rows}</tbody></table>`}
    <p class="page-notice" style="margin-top:16px">
      推送报文示例：<code>{"source":"观星运维平台","title":"服务异常：xxx","message":"...","level":"critical","timestamp":"..."}</code>
    </p>
  </div>`;
}

/* 级别标签 */
function levelLabel(level) {
  const hit = NOTIFY_LEVELS.find((l) => l.id === level);
  return hit ? hit.label : '仅警告及以上（warning / critical）';
}

/* ============================ 交互 ============================ */
const notifyClicks = {
  'notify-new': () => notifyChannelForm(null),
  'notify-edit': (el) => {
    const c = NOTIFY.state.channels.find((x) => x.id === el.dataset.id);
    if (c) notifyChannelForm(c);
  },
  'notify-test': async (el) => {
    const id = el.dataset.id;
    el.disabled = true;
    const old = el.innerHTML;
    el.innerHTML = '推送中…';
    try {
      await notifyApi('/channels/' + id + '/test', 'POST', {});
      toast('测试推送成功，请检查接收端');
    } catch (e) {
      toast('推送失败：' + e.message, true);
    }
    el.disabled = false;
    el.innerHTML = old;
  },
  'notify-del': async (el) => {
    const id = el.dataset.id;
    const c = NOTIFY.state.channels.find((x) => x.id === id);
    if (!confirm(`确认删除通知渠道「${c ? c.name : id}」？`)) return;
    try {
      await notifyApi('/channels/' + id, 'DELETE');
      toast('通知渠道已删除');
      await refreshView();
    } catch (e) {
      toast('删除失败：' + e.message, true);
    }
  },
};

/* 渠道表单弹窗 */
function notifyChannelForm(ch) {
  const editing = !!ch;
  const c = ch || { name: '', url: '', minLevel: 'warning', enabled: true, type: 'webhook' };
  modal(editing ? '编辑通知渠道' : '新建通知渠道', `
    <form id="notify-form" class="form-stack">
      <div class="field"><label>渠道名称</label>
        <input class="input" name="name" maxlength="120" required value="${h(c.name)}" placeholder="例如：运维值班群"/></div>
      <div class="field"><label>Webhook 地址</label>
        <input class="input" name="url" maxlength="500" required value="${h(c.url)}" placeholder="https://example.com/hook"/>
        <div class="field-help">平台以 POST JSON 方式推送告警内容。</div></div>
      <div class="field"><label>通知级别</label>
        <select class="input" name="minLevel">
          ${NOTIFY_LEVELS.map((l) => `<option value="${l.id}"${c.minLevel === l.id ? ' selected' : ''}>${l.label}</option>`).join('')}
        </select></div>
      <div class="field"><label>启用状态</label>
        <label style="display:flex;align-items:center;gap:8px">
          <input type="checkbox" name="enabled" ${c.enabled !== false ? 'checked' : ''}/> 启用该渠道</label></div>
      <div class="row-actions" style="justify-content:flex-end">
        <button type="button" class="button" data-action="modal-close">取消</button>
        <button type="submit" class="button primary">${I('check')} 保存</button>
      </div>
    </form>`);
}

/* 表单提交 */
document.addEventListener('submit', async (e) => {
  if (e.target.id !== 'notify-form') return;
  e.preventDefault();
  const f = e.target;
  const body = {
    name: f.name.value.trim(),
    url: f.url.value.trim(),
    minLevel: f.minLevel.value,
    type: 'webhook',
    enabled: f.enabled.checked
  };
  const editId = f.dataset.editId;
  try {
    if (editId) await notifyApi('/channels/' + editId, 'PUT', body);
    else await notifyApi('/channels', 'POST', body);
    closeModal();
    toast('通知渠道已保存');
    await refreshView();
  } catch (err) {
    toast('保存失败：' + err.message, true);
  }
});

/* 编辑时记录 id */
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action="notify-edit"]');
  if (!el) return;
  const c = NOTIFY.state.channels.find((x) => x.id === el.dataset.id);
  if (c) {
    setTimeout(() => {
      const f = document.getElementById('notify-form');
      if (f) f.dataset.editId = c.id;
    }, 0);
  }
});

NOTIFY.clicks = notifyClicks;
Object.assign(pages, { 'notify-channels': notifyChannelsPage });
Object.assign(SUBTITLES, {
  'notify-channels': '告警 Webhook 推送渠道配置'
});
