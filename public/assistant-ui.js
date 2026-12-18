'use strict';
/**
 * assistant-ui.js — 观星 AI 运维助手（支持对话 + Agent 执行两种模式）
 *
 * 页面结构：
 *   ai-hero（顶部简介）→ ai-layout
 *     ├─ chat-panel（主区：占满视口高度，消息滚动，底部输入区）
 *     └─ ai-side（侧栏：模型状态、快捷指令、智能建议）
 *
 * 特性：
 *   - 最小 Markdown 渲染（表格 / 代码块 / 标题 / 列表 / 强调），先转义再格式化，XSS 安全
 *   - Agent 模式逐步展示工具调用卡片（工具名 / 参数 / 结果 / 耗时）
 *   - 回退与错误提示持久化，不被 render() 清空
 *
 * 依赖 app.js 全局：h / I / api / toast / render / ui / store /
 *   statusOf / activeAlerts / onlineServers / openCount / recommendations / iconBox
 */
const ASSISTANT = { state: { sending: false, notice: '', noticeKind: '', agentMode: false, hasLLM: false } };
window.ASSISTANT = ASSISTANT;

/* ---------------------------- Markdown 渲染 ---------------------------- */
/** 行内格式：`code`、**粗体**、*斜体*、[文本](链接)。输入必须已转义。 */
function mdInline(escaped) {
  return escaped
    .replace(/`([^`]+)`/g, '<code class="md-code">$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}

/** 最小 Markdown → HTML（表格/代码块/标题/列表/分隔线/段落）。全程先转义。 */
function mdToHtml(src) {
  const lines = String(src == null ? '' : src).replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // 代码块
    if (/^\s*```/.test(line)) {
      const lang = line.replace(/^\s*```/, '').trim();
      const buf = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) { buf.push(lines[i]); i++; }
      i++; // 跳过结束围栏
      out.push(`<pre class="md-pre"><code${lang ? ` class="lang-${h(lang)}"` : ''}>${h(buf.join('\n'))}</code></pre>`);
      continue;
    }
    // 表格（表头 + 分隔行）
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      const heads = line.trim().replace(/^\||\|$/g, '').split('|').map((s) => s.trim());
      i += 2;
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        rows.push(lines[i].trim().replace(/^\||\|$/g, '').split('|').map((s) => s.trim()));
        i++;
      }
      out.push(`<div class="md-table-wrap"><table class="md-table"><thead><tr>${heads.map((c) => `<th>${mdInline(h(c))}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${mdInline(h(c))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    // 标题
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const lv = Math.min(heading[1].length + 2, 6);
      out.push(`<h${lv} class="md-h">${mdInline(h(heading[2]))}</h${lv}>`);
      i++;
      continue;
    }
    // 分隔线
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { out.push('<hr class="md-hr"/>'); i++; continue; }
    // 有序 / 无序列表
    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items = [];
      while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*([-*+]|\d+\.)\s+/, ''));
        i++;
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag} class="md-list">${items.map((it) => `<li>${mdInline(h(it))}</li>`).join('')}</${tag}>`);
      continue;
    }
    // 引用
    if (/^\s*>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i++; }
      out.push(`<blockquote class="md-quote">${mdInline(h(buf.join('\n'))).replace(/\n/g, '<br/>')}</blockquote>`);
      continue;
    }
    // 空行
    if (!line.trim()) { i++; continue; }
    // 段落（连续非空行合并）
    const buf = [];
    while (i < lines.length && lines[i].trim() && !/^\s*(```|#{1,4}\s|[-*+]\s|\d+\.\s|>)/.test(lines[i]) && !/^\s*\|.*\|\s*$/.test(lines[i]) && !/^\s*([-*_])\1{2,}\s*$/.test(lines[i])) {
      buf.push(lines[i]); i++;
    }
    if (buf.length) out.push(`<p class="md-p">${mdInline(h(buf.join('\n'))).replace(/\n/g, '<br/>')}</p>`);
  }
  return out.join('');
}

/* ---------------------------- 页面渲染 ---------------------------- */
const QUICK_PROMPTS = [
  { text: '当前平台有哪些风险？', agent: false },
  { text: '哪些服务器离线？', agent: false },
  { text: '列出所有告警并总结', agent: false },
  { text: '检查所有主机磁盘使用并告诉我需要清理的', agent: true },
  { text: '确认所有待处理告警', agent: true },
  { text: '列出 K8S 集群和异常工作负载', agent: true }
];

async function assistantPage() {
  const providers = await (async () => {
    try { const r = await api('/llm/providers'); return r.providers || []; } catch { return []; }
  })();
  const active = providers.find((p) => p.is_active);
  const hasLLM = active && active.kind !== 'builtin';
  ASSISTANT.state.hasLLM = hasLLM;
  if (!hasLLM) ASSISTANT.state.agentMode = false;

  // 已接入大模型时替换过时的本地规则欢迎语
  if (hasLLM && ui.chat.length === 1 && ui.chat[0].role === 'bot' && ui.chat[0].text.startsWith('你好！我是观星本地运维助手')) {
    ui.chat[0] = { role: 'bot', text: `你好，我是观星运维助手，当前接入 **${active.name}**（${active.model}）。\n\n你可以让我：\n- 分析主机、告警、巡检数据\n- 在服务器上执行排查命令（开启 Agent 模式）\n- 操作平台任意功能：K8S、Helm、镜像仓库、监控、备份等\n\n不知道从哪开始？试试下方的快捷指令。` };
  }

  const noticeHtml = ASSISTANT.state.notice
    ? `<div class="ai-notice ${ASSISTANT.state.noticeKind === 'error' ? 'err' : 'warn'}">${h(ASSISTANT.state.notice)}</div>`
    : '';

  const bubbleOf = (m) => {
    const stepsHtml = (m.steps || []).map((s) => `<div class="agent-step${s.error ? ' err' : ''}"><b>${h(s.tool)}</b><span class="agent-step-args">${h(JSON.stringify(s.args))}</span><span class="agent-step-out">${s.error ? '✗ ' + h(s.error) : '✓ ' + h(String(s.result || '').slice(0, 180))}</span><span class="agent-step-ms">${s.ms}ms</span></div>`).join('');
    const skillHtml = (m.skills || []).length
      ? `<div class="skill-hits">${I('sparkles')} 复用技能：${m.skills.map((s) => `<span class="skill-hit" title="已使用 ${s.use_count} 次，成功 ${s.success_count} 次">${h(s.name)}</span>`).join('')}</div>`
      : '';
    const body = m.role === 'user' ? `<div class="chat-text">${h(m.text)}</div>` : `<div class="chat-text md">${mdToHtml(m.text)}</div>`;
    return `<div class="chat-row ${m.role}">
      <div class="chat-avatar">${m.role === 'user' ? '你' : '✦'}</div>
      <div class="chat-bubble ${m.role}">
        ${skillHtml}
        ${stepsHtml ? `<details class="agent-steps-fold"><summary class="agent-steps-title">${I('terminal')} 已执行 ${(m.steps || []).length} 个操作<span class="agent-steps-hint">（点击展开过程）</span></summary><div class="agent-steps">${stepsHtml}</div></details>` : ''}
        ${body}
      </div>
    </div>`;
  };

  const chips = QUICK_PROMPTS.filter((p) => !p.agent || ASSISTANT.state.agentMode)
    .map((p) => `<button class="quick-chip" data-action="chat-prompt" data-text="${h(p.text)}">${h(p.text)}</button>`).join('');

  const suggestions = recommendations().map((r) => `<div class="risk-card compact">${iconBox(r.icon)}<div><h4>${r.title}</h4><p>${r.description}</p></div></div>`).join('');

  return `<div class="ai-page">
    <div class="ai-hero">
      <div class="ai-hero-main">
        <h2>✦ 观星智能运维助手</h2>
        <p>${hasLLM ? `已接入 <b>${h(active.name)}</b> · ${h(active.model)}，可查询数据，也可在 Agent 模式下直接操作平台` : '当前使用本地规则引擎，接入大模型后可对话与执行操作'}</p>
      </div>
      <div class="ai-hero-actions">
        <span class="ai-status ${hasLLM ? 'on' : ''}">${hasLLM ? '模型在线' : '规则模式'}</span>
        <button class="button" data-action="run-inspection">${I('scan')} 执行巡检</button>
      </div>
    </div>

    <div class="ai-layout">
      <section class="panel chat-panel">
        <div class="chat-head">
          <div class="chat-head-left">
            <div class="panel-title">运维问答</div>
            <div class="panel-desc">${hasLLM ? `由 ${h(active.name)} 生成 · <a href="#/llm-providers" class="link">管理接口</a>` : '本地规则驱动 · <a href="#/llm-providers" class="link">接入大模型</a>'}</div>
          </div>
          <label class="agent-switch${hasLLM ? '' : ' disabled'}" title="${hasLLM ? '开启后大模型可真实操作平台' : '需先接入大模型'}">
            <input type="checkbox" id="agent-mode"${ASSISTANT.state.agentMode ? ' checked' : ''}${hasLLM ? '' : ' disabled'}/>
            <span class="switch-track"><span class="switch-knob"></span></span>
            <span class="switch-label">Agent 执行</span>
          </label>
          <button class="button small" data-action="chat-clear" title="清空多轮上下文">清空对话</button>
        </div>

        ${ASSISTANT.state.agentMode && hasLLM ? `<div class="ai-notice warn">⚠ Agent 模式已开启：大模型可执行命令、修改平台配置（危险命令被拦截，全部操作写入审计日志）</div>` : ''}
        ${noticeHtml}

        <div id="chat-messages" class="chat-messages">${ui.chat.map(bubbleOf).join('')}</div>

        <div class="chat-composer">
          ${chips ? `<div class="quick-chips">${chips}</div>` : ''}
          <form id="chat-form" class="composer-form">
            <textarea class="composer-input" id="chat-input" rows="1" placeholder="${ASSISTANT.state.agentMode ? '下达运维任务，例如：检查 web-01 磁盘并清理 7 天前日志' : '提问，例如：哪些服务器离线？'}" maxlength="1800" required></textarea>
            <button class="button primary composer-send" type="submit" id="chat-send" title="发送（Enter）">${I('arrow')}</button>
          </form>
          <div class="composer-hint">Enter 发送 · Shift + Enter 换行${ASSISTANT.state.sending ? ' · 正在处理…' : ''}</div>
        </div>
      </section>

      <aside class="ai-side">
        <div class="panel">
          <div class="panel-head"><div><div class="panel-title">智能建议</div><div class="panel-desc">根据当前监控快照生成</div></div></div>
          ${suggestions}
        </div>
        <div class="panel">
          <div class="panel-head"><div><div class="panel-title">能力说明</div></div></div>
          <div class="cap-item"><span class="cap-icon">${I('search')}</span><div><b>查询分析</b><p>主机、服务、告警、巡检、K8S 资源状态</p></div></div>
          <div class="cap-item"><span class="cap-icon">${I('terminal')}</span><div><b>执行操作</b><p>Agent 模式下可执行命令、处置告警、调整配置</p></div></div>
          <div class="cap-item"><span class="cap-icon">${I('shield')}</span><div><b>全程审计</b><p>所有写操作记录操作人、目标与结果</p></div></div>
        </div>
      </aside>
    </div>
  </div>`;
}

/* ---------------------------- 发送逻辑 ---------------------------- */
async function sendChat(question) {
  const q = String(question || '').trim();
  if (!q || ASSISTANT.state.sending) return;
  ASSISTANT.state.sending = true;
  ASSISTANT.state.notice = '';
  const sendBtn = document.getElementById('chat-send');
  const input = document.getElementById('chat-input');
  if (sendBtn) sendBtn.disabled = true;
  if (input) input.disabled = true;

  // 历史上下文：只取最近 16 条，bot 映射为 assistant；不含当前问题与占位消息
  const history = ui.chat.filter(m => (m.role === 'user' || m.role === 'bot') && m.text && m.text !== '正在思考…')
    .slice(-16)
    .map(m => ({ role: m.role === 'bot' ? 'assistant' : 'user', text: String(m.text).slice(0, 2000) }));

  ui.chat.push({ role: 'user', text: q });
  const placeholder = { role: 'bot', text: '正在思考…' };
  ui.chat.push(placeholder);
  render();
  scrollChat();

  const agentMode = ASSISTANT.state.agentMode && ASSISTANT.state.hasLLM;
  try {
    if (agentMode) {
      const r = await api('/llm/agent', 'POST', { question: q, history });
      const i = ui.chat.indexOf(placeholder);
      if (i >= 0) ui.chat.splice(i, 1);
      ui.chat.push({ role: 'bot', text: r.answer, steps: r.steps || [], skills: r.skills || [] });
      if (r.finish_reason === 'builtin') { ASSISTANT.state.notice = r.answer; ASSISTANT.state.noticeKind = 'warn'; }
      else if (r.finish_reason === 'error') { ASSISTANT.state.notice = `Agent 调用失败：${r.error || '未知错误'}`; ASSISTANT.state.noticeKind = 'error'; }
      else if (r.finish_reason === 'timeout') { ASSISTANT.state.notice = 'Agent 执行超时（超过 300 秒），已展示已完成的操作步骤。'; ASSISTANT.state.noticeKind = 'warn'; }
    } else {
      const r = await api('/llm/chat', 'POST', { question: q, history });
      const i = ui.chat.indexOf(placeholder);
      if (i >= 0) ui.chat.splice(i, 1);
      ui.chat.push({ role: 'bot', text: r.answer });
      if (r.finish_reason === 'fallback') {
        ASSISTANT.state.notice = `⚠ 大模型（${r.provider}）调用异常：${r.error}，本条回答来自本地规则回退。请到「大模型配置」点「测试连接」排查地址 / 密钥 / 模型。`;
        ASSISTANT.state.noticeKind = 'warn';
      } else if (r.error) {
        ASSISTANT.state.notice = `注意：${r.error}`;
        ASSISTANT.state.noticeKind = 'warn';
      }
    }
  } catch (e) {
    const i = ui.chat.indexOf(placeholder);
    if (i >= 0) ui.chat.splice(i, 1);
    ui.chat.push({ role: 'bot', text: `请求失败：${e.message}` });
    ASSISTANT.state.notice = e.message;
    ASSISTANT.state.noticeKind = 'error';
  } finally {
    ui.chat = ui.chat.slice(-40);
    ASSISTANT.state.sending = false;
    if (sendBtn) sendBtn.disabled = false;
    if (input) { input.disabled = false; input.value = ''; autoGrow(input); }
    render();
    scrollChat();
    const box = document.getElementById('chat-input');
    if (box) box.focus();
  }
}

/* 输入框自动增高（最多 5 行） */
function autoGrow(el) {
  if (!el) return;
  el.style.height = 'auto';
  const h2 = Math.min(el.scrollHeight, 130);
  el.style.height = h2 + 'px';
}

/* ---------------------------- 事件 ---------------------------- */
document.addEventListener('submit', async (e) => {
  const form = e.target;
  if (form.id !== 'chat-form') return;
  e.preventDefault();
  const input = form.querySelector('#chat-input');
  if (input) await sendChat(input.value);
});

/* Enter 发送，Shift+Enter 换行；输入自适应高度 */
document.addEventListener('keydown', (e) => {
  if (e.target.id !== 'chat-input') return;
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    const form = e.target.closest('form');
    if (form) form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
  }
});
document.addEventListener('input', (e) => {
  if (e.target.id === 'chat-input') autoGrow(e.target);
});

/* Agent 模式开关 */
document.addEventListener('change', (e) => {
  if (e.target.id !== 'agent-mode') return;
  ASSISTANT.state.agentMode = e.target.checked;
  render();
});

/* 快捷指令 */
document.addEventListener('click', async (e) => {
  const clearBtn = e.target.closest('[data-action="chat-clear"]');
  if (clearBtn) {
    ui.chat = [];
    render();
    scrollChat();
    toast('对话上下文已清空');
    return;
  }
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
Object.assign(SUBTITLES, { assistant: '对话分析或在 Agent 模式下直接操作平台' });
