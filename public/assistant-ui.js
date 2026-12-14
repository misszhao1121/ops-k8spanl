'use strict';
/**
const h = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

 * assistant-ui.js — 观星 AI 运维助手（可接入第三方大模型）
 *
 * 行为：
 *   - 用户在问答框提问 → POST /api/llm/chat
 *   - 若已配置并启用第三方大模型 → 调用真实模型（非流式）
 *   - 否则回退本地规则问答
 *   - 大模型调用失败时自动回退并提示
 */
const ASSISTANT = { state: { sending: false } };
window.ASSISTANT = ASSISTANT;

/* 本地规则问答（与 server.js 的 assistantReply 同一套规则） */
function assistantReply(question) {
  const q = String(question || '').toLowerCase();
  if (/离线|失联|心跳/.test(q)) {
    const servers = store.servers.filter(s => statusOf(s) === 'offline');
    return `当前有 ${servers.length} 台离线主机：${servers.map(s => `${s.name} (${s.ip})`).join('、') || '无'}。\n建议检查主机网络、SSH 连通性、Agent 进程及接入令牌。`;
  }
  if (/磁盘|容量|存储/.test(q)) {
    const x = store.servers.filter(s => s.disk >= 85).sort((a, b) => b.disk - a.disk);
    return `磁盘占用较高的节点：${x.map(s => `${s.name} ${s.disk}%`).join('、') || '暂无'}。\n建议清理非关键日志，确认文件系统空间和备份归档策略。`;
  }
  if (/告警|故障/.test(q)) {
    const a = activeAlerts();
    return `当前待处理告警 ${a.length} 条，其中严重 ${a.filter(x => x.level === 'critical').length} 条。\n优先事件：${a.slice(0, 4).map(x => x.title).join('、') || '无'}。\n请到“告警中心”确认或标记恢复。`;
  }
  if (/巡检|建议|风险/.test(q)) {
    return `当前巡检记录 ${store.inspections.length} 项。建议依次处理：\n1. 离线节点和业务可用性；\n2. 磁盘阈值超过 90% 的主机；\n3. 持续 CPU / 内存高负载；\n4. 验证近期备份快照。\n你可以进入“AI 巡检中心”执行新的规则扫描。`;
  }
  return `目前已登记 ${store.servers.length} 台服务器，在线 ${onlineServers().length} 台，待处理告警 ${openCount()} 条。\n我可以根据当前平台数据回答“离线主机”“磁盘风险”“当前告警”和“巡检建议”等问题。此功能为规则问答，并非接入大模型的生成式 AI。`;
}

function activeAlerts() { return store.alerts.filter(a => a.status === 'open'); }
function openCount() { return activeAlerts().length; }
function onlineServers() { return store.servers.filter(s => statusOf(s) === 'online'); }
function recommendations() {
  const high = store.servers.filter(s => s.disk >= 90).length;
  const down = store.servers.filter(s => statusOf(s) === 'offline').length;
  const critical = activeAlerts().filter(a => a.level === 'critical').length;
  return [
    { title: '优先处理高危告警', description: `当前有 ${critical} 条高危未恢复告警。建议先确认业务影响范围，再定位故障原因。`, icon: 'alert' },
    { title: '检查离线主机', description: `当前有 ${down} 台主机未在线。建议确认网络、Agent 心跳与机器运行状态。`, icon: 'server' },
    { title: '优化存储容量', description: `目前有 ${high} 台主机磁盘占用达到 90% 以上。可检查日志清理、历史归档与扩容计划。`, icon: 'disk' }
  ];
}
function iconBox(icon) {
  return { alert: '🔔', server: '🖥', disk: '💾' }[icon] || '•';
}

async function assistantPage() {
  const providers = await (async () => {
    try { const r = await api('/llm/providers'); return r.providers || []; } catch { return []; }
  })();
  const active = providers.find((p) => p.is_active);
  const hasLLM = active && active.kind !== 'builtin';

  return `<div class="ai-hero"><h2>✦ 观星智能运维助手</h2><p>汇总主机、服务、告警和巡检数据，${hasLLM ? `已接入大模型 <b>${h(active.name)}</b>（${active.model}）` : '使用本地规则引擎'}，为常见运维问题提供建议。</p><button class="button" data-action="run-inspection">${I('scan')} 执行全面巡检</button></div>
    <div class="section-grid"><div class="panel"><div class="panel-head"><div><div class="panel-title">智能建议</div><div class="panel-desc">根据当前监控快照自动生成</div></div></div>${recommendations().map((r) => `<div class="risk-card">${iconBox(r.icon)}<div><h4>${r.title}</h4><p>${r.description}</p></div></div>`).join('')}</div>
    <div class="panel"><div class="panel-head"><div><div class="panel-title">运维问答</div><div class="panel-desc">${hasLLM ? `由 ${h(active.name)} 生成 · <a href="#/llm-providers" class="link">管理接口</a>` : '本地规则驱动'}</div></div></div>
      <div id="chat-messages" class="chat-messages">${ui.chat.map((m) => `<div class="chat-bubble ${m.role}">${h(m.text)}</div>`).join('')}</div>
      <form id="chat-form" class="chat-send"><input class="input" id="chat-input" placeholder="输入问题，例如：哪些服务器离线？" maxlength="1800" required/><button class="button primary" type="submit" id="chat-send">${I('arrow')} 发送</button></form>
      <div class="page-notice mt12" id="chat-notice"></div>
    </div></div>`;
}

/* 发送问题到大模型 */
async function sendChat(question) {
  const q = String(question || '').trim();
  if (!q || ASSISTANT.state.sending) return;
  ASSISTANT.state.sending = true;
  const sendBtn = document.getElementById('chat-send');
  const input = document.getElementById('chat-input');
  const notice = document.getElementById('chat-notice');
  if (sendBtn) sendBtn.disabled = true;
  if (input) input.disabled = true;
  if (notice) notice.textContent = '';

  ui.chat.push({ role: 'user', text: q });
  const placeholder = { role: 'bot', text: '正在思考…' };
  ui.chat.push(placeholder);
  render();
  scrollChat();

  try {
    const r = await api('/llm/chat', 'POST', { question: q });
    const i = ui.chat.indexOf(placeholder);
    if (i >= 0) ui.chat.splice(i, 1);
    ui.chat.push({ role: 'bot', text: r.answer });
    if (r.finish_reason === 'fallback') notice.textContent = `大模型（${r.provider}）调用异常：${r.error}，已回退本地规则问答。`;
    else if (r.error) notice.textContent = `注意：${r.error}`;
    else if (notice) notice.textContent = '';
  } catch (e) {
    const i = ui.chat.indexOf(placeholder);
    if (i >= 0) ui.chat.splice(i, 1);
    ui.chat.push({ role: 'bot', text: `问答失败：${e.message}` });
    if (notice) notice.textContent = e.message;
  } finally {
    ui.chat = ui.chat.slice(-26);
    ASSISTANT.state.sending = false;
    if (sendBtn) sendBtn.disabled = false;
    if (input) { input.disabled = false; input.value = ''; input.focus(); }
    render();
    scrollChat();
  }
}

/* 表单提交（仅聊天表单） */
document.addEventListener('submit', async (e) => {
  const form = e.target;
  if (form.id !== 'chat-form') return;
  e.preventDefault();
  const input = form.querySelector('#chat-input');
  if (input) await sendChat(input.value);
});

/* 快捷问题按钮 */
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action="chat-prompt"]');
  if (!el || ASSISTANT.state.sending) return;
  await sendChat(el.dataset.text);
});

/* 滚动贴底 */
function scrollChat() {
  const box = document.getElementById('chat-messages');
  if (box) box.scrollTop = box.scrollHeight;
}

/* 注册 */
Object.assign(pages, { assistant: assistantPage });
Object.assign(SUBTITLES, { assistant: '通过本地规则或接入的大模型分析运维数据' });
