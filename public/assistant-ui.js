'use strict';
/**
 * assistant-ui.js — 观星 AI 运维助手（可接入第三方大模型）
 *
 * 行为：
 *   - 用户在问答框提问 → POST /api/llm/chat
 *   - 若已配置并启用第三方大模型 → 调用真实模型（非流式）
 *   - 否则回退本地规则问答
 *   - 大模型调用失败时自动回退并提示
 *
 * 注意：activeAlerts / openCount / onlineServers / statusOf / recommendations / iconBox 由 app.js 提供，
 *       本文件不再重复声明，避免与 app.js 顶层的 const 冲突。
 */
const ASSISTANT = { state: { sending: false, notice: '', noticeKind: '', agentMode: false, hasLLM: false } };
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

async function assistantPage() {
  const providers = await (async () => {
    try { const r = await api('/llm/providers'); return r.providers || []; } catch { return []; }
  })();
  const active = providers.find((p) => p.is_active);
  const hasLLM = active && active.kind !== 'builtin';
  ASSISTANT.state.hasLLM = hasLLM;
  if (!hasLLM) ASSISTANT.state.agentMode = false;

  // 已接入大模型时，替换过时的本地规则欢迎语
  if (hasLLM && ui.chat.length === 1 && ui.chat[0].role === 'bot' && ui.chat[0].text.startsWith('你好！我是观星本地运维助手')) {
    ui.chat[0] = { role: 'bot', text: `你好！我是观星运维助手，已接入大模型「${active.name}」（${active.model}）。你可以直接提问，我会结合平台数据回答。` };
  }

  // 回退/错误警告持久化：渲染时从 state 恢复，避免被 render() 清空
  const noticeHtml = ASSISTANT.state.notice ? `<div class="page-notice mt12" id="chat-notice" style="${ASSISTANT.state.noticeKind === 'error' ? 'color:#c0392b' : 'color:#a86b00'}">${h(ASSISTANT.state.notice)}</div>` : '<div class="page-notice mt12" id="chat-notice"></div>';

  // Agent 模式：工具调用步骤卡片
  const agentToggle = `<label class="agent-toggle" style="display:flex;align-items:center;gap:7px;font-size:12px;color:#5f7896;margin-top:9px"><input type="checkbox" id="agent-mode"${ASSISTANT.state.agentMode ? ' checked' : ''}/> Agent 执行模式：允许大模型实际操作（执行命令 / 处置告警 / 巡检 / 备份，全程审计）</label>`;
  const bubbleOf = (m) => {
    const stepsHtml = (m.steps || []).map((s) => `<div class="agent-step${s.error ? ' err' : ''}"><b>${h(s.tool)}</b><span class="agent-step-args">${h(JSON.stringify(s.args))}</span><span class="agent-step-out">${s.error ? '✗ ' + h(s.error) : '✓ ' + h(String(s.result || '').slice(0, 160))}</span><span class="agent-step-ms">${s.ms}ms</span></div>`).join('');
    return `<div class="chat-bubble ${m.role}">${stepsHtml ? `<div class="agent-steps">${stepsHtml}</div>` : ''}${h(m.text)}</div>`;
  };
  const agentWarn = ASSISTANT.state.agentMode && hasLLM ? '<div class="page-notice" style="color:#a86b00;font-size:12px">⚠ Agent 模式下大模型可在服务器上执行真实命令（危险命令被安全策略拦截，全部操作写入审计日志）。</div>' : '';

  return `<div class="ai-hero"><h2>✦ 观星智能运维助手</h2><p>汇总主机、服务、告警和巡检数据，${hasLLM ? `已接入大模型 <b>${h(active.name)}</b>（${active.model}）` : '使用本地规则引擎'}，为常见运维问题提供建议。</p><button class="button" data-action="run-inspection">${I('scan')} 执行全面巡检</button></div>
    <div class="section-grid"><div class="panel"><div class="panel-head"><div><div class="panel-title">智能建议</div><div class="panel-desc">根据当前监控快照自动生成</div></div></div>${recommendations().map((r) => `<div class="risk-card">${iconBox(r.icon)}<div><h4>${r.title}</h4><p>${r.description}</p></div></div>`).join('')}</div>
    <div class="panel"><div class="panel-head"><div><div class="panel-title">运维问答</div><div class="panel-desc">${hasLLM ? `由 ${h(active.name)} 生成 · <a href="#/llm-providers" class="link">管理接口</a>` : '本地规则驱动'}</div></div></div>
      <div id="chat-messages" class="chat-messages">${ui.chat.map(bubbleOf).join('')}</div>
      <form id="chat-form" class="chat-send"><input class="input" id="chat-input" placeholder="输入问题，例如：哪些服务器离线？" maxlength="1800" required/><button class="button primary" type="submit" id="chat-send">${I('arrow')} 发送</button></form>
      ${agentToggle}
      ${agentWarn}
      ${noticeHtml}
    </div></div>`;
}

/* 发送问题到大模型 */
async function sendChat(question) {
  const q = String(question || '').trim();
  if (!q || ASSISTANT.state.sending) return;
  ASSISTANT.state.sending = true;
  const sendBtn = document.getElementById('chat-send');
  const input = document.getElementById('chat-input');
  if (sendBtn) sendBtn.disabled = true;
  if (input) input.disabled = true;
  ASSISTANT.state.notice = '';

  ui.chat.push({ role: 'user', text: q });
  const placeholder = { role: 'bot', text: '正在思考…' };
  ui.chat.push(placeholder);
  render();
  scrollChat();

  try {
    const agentMode = ASSISTANT.state.agentMode && ASSISTANT.state.hasLLM;
    if (agentMode) {
      const r = await api('/llm/agent', 'POST', { question: q });
      const i = ui.chat.indexOf(placeholder);
      if (i >= 0) ui.chat.splice(i, 1);
      ui.chat.push({ role: 'bot', text: r.answer, steps: r.steps || [] });
      if (r.finish_reason === 'builtin') {
        ASSISTANT.state.notice = r.answer;
        ASSISTANT.state.noticeKind = 'warn';
      } else if (r.finish_reason === 'error') {
        ASSISTANT.state.notice = `Agent 调用失败：${r.error || '未知错误'}`;
        ASSISTANT.state.noticeKind = 'error';
      } else {
        ASSISTANT.state.notice = '';
      }
    } else {
      const r = await api('/llm/chat', 'POST', { question: q });
      const i = ui.chat.indexOf(placeholder);
      if (i >= 0) ui.chat.splice(i, 1);
      ui.chat.push({ role: 'bot', text: r.answer });
      if (r.finish_reason === 'fallback') {
        ASSISTANT.state.notice = `⚠ 大模型（${r.provider}）调用异常：${r.error}，本条回答来自本地规则回退。请到「大模型配置」点「测试连接」排查地址 / 密钥 / 模型。`;
        ASSISTANT.state.noticeKind = 'warn';
      } else if (r.error) {
        ASSISTANT.state.notice = `注意：${r.error}`;
        ASSISTANT.state.noticeKind = 'warn';
      } else {
        ASSISTANT.state.notice = '';
      }
    }
  } catch (e) {
    const i = ui.chat.indexOf(placeholder);
    if (i >= 0) ui.chat.splice(i, 1);
    ui.chat.push({ role: 'bot', text: `问答失败：${e.message}` });
    ASSISTANT.state.notice = e.message;
    ASSISTANT.state.noticeKind = 'error';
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

/* Agent 模式开关 */
document.addEventListener('change', (e) => {
  if (e.target.id !== 'agent-mode') return;
  ASSISTANT.state.agentMode = e.target.checked;
  const warn = document.querySelector('.page-notice[style*="a86b00"]');
  render();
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

/* 注册（assistant-ui.js 在 app.js 之后加载，覆盖 pages.assistant） */
Object.assign(pages, { assistant: assistantPage });
Object.assign(SUBTITLES, { assistant: '通过本地规则或接入的大模型分析运维数据' });
