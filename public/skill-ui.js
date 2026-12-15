'use strict';
/**
 * skill-ui.js — 运维技能记忆库
 *
 * 页面：
 *   llm-skills  查看/编辑 Agent 的技能记忆（沉淀自历史运维任务）
 *
 * 技能由 Agent 在任务中自动沉淀（save_skill），也可在此手工新增/编辑。
 * 每次复用会累计使用次数与成功率，检索排序按成功率加权。
 */
const SKILL = { state: { skills: [], search: '', testQuery: '' } };
window.SKILL = SKILL;

const skillApi = (path, method = 'GET', data) => api('/llm/skills' + path, method, data);

/** 关键词归一化：兼容数组 / 逗号分隔字符串 / JSON 字符串（防止脏数据导致渲染崩溃） */
function skillKeywords(raw) {
  if (Array.isArray(raw)) return raw.map((k) => String(k).trim()).filter(Boolean);
  if (typeof raw !== 'string') return [];
  const t = raw.trim();
  if (!t) return [];
  if (t.startsWith('[')) { try { const p = JSON.parse(t); if (Array.isArray(p)) return p.map((k) => String(k).trim()).filter(Boolean); } catch { /* 落回切分 */ } }
  return t.split(/[,，;；\s]+/).map((k) => k.trim()).filter(Boolean);
}

async function llmSkillsPage() {
  try {
    const r = await skillApi('');
    SKILL.state.skills = r.skills || [];
  } catch (e) { SKILL.state.skills = []; }

  const q = SKILL.state.search.trim().toLowerCase();
  const list = q
    ? SKILL.state.skills.filter((s) => `${s.name} ${s.description} ${skillKeywords(s.keywords).join(' ')}`.toLowerCase().includes(q))
    : SKILL.state.skills;

  const rows = list.map((s) => {
    const uses = Number(s.use_count) || 0;
    const ok = Number(s.success_count) || 0;
    const rate = uses > 0 ? Math.round((ok / uses) * 100) : null;
    const rateColor = rate === null ? 'muted' : rate >= 80 ? 'green' : rate >= 50 ? 'amber' : 'red';
    const kws = skillKeywords(s.keywords);
    const steps = Array.isArray(s.steps) ? s.steps : [];
    return `<tr>
      <td class="strong">${h(s.name)}<div class="muted" style="font-size:11px;font-weight:400;margin-top:3px">${h(s.description || '')}</div></td>
      <td>${kws.slice(0, 6).map((k) => `<span class="kw-tag">${h(k)}</span>`).join(' ') || '<span class="muted">—</span>'}</td>
      <td>${steps.length}</td>
      <td>${uses}</td>
      <td class="${rateColor}">${rate === null ? '未使用' : rate + '%'}</td>
      <td>${s.enabled === false ? '<span class="badge">停用</span>' : '<span class="badge green">启用</span>'}</td>
      <td><div class="inline-actions">
        <button class="button small" data-action="skill-edit" data-id="${h(s.id)}">${I('edit')}</button>
        <button class="button small" data-action="skill-toggle" data-id="${h(s.id)}">${s.enabled === false ? '启用' : '停用'}</button>
        <button class="button small danger" data-action="skill-delete" data-id="${h(s.id)}">${I('trash')}</button>
      </div></td>
    </tr>`;
  }).join('');

  return `<div class="toolbar"><div>
      <div class="content-title">运维技能记忆库</div>
      <div class="content-note">Agent 每完成一次运维任务会把有效流程沉淀为技能，下次遇到相似场景自动复用。使用次数与成功率会持续累积并影响检索排序。</div></div>
      <div class="toolbar-right">
        <input class="input search" placeholder="搜索技能名称 / 关键词" value="${h(SKILL.state.search)}" data-filter="skillSearch"/>
        <button class="button" data-action="skill-test">${I('search')} 测试匹配</button>
        <button class="button primary" data-action="skill-new">${I('plus')} 新增技能</button>
      </div></div>
    <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr>
      <th>技能名称</th><th>关键词</th><th>步骤</th><th>使用次数</th><th>成功率</th><th>状态</th><th>操作</th>
    </tr></thead><tbody>${rows || '<tr><td colspan="7"><div class="empty">暂无技能。让 Agent 完成几次运维任务后，它会把流程自动沉淀到这里</div></td></tr>'}</tbody></table></div>
    <div id="skill-test-result"></div>
    <div class="page-notice" style="margin-top:12px">提示：技能由 Agent 自动维护——它在任务中调用 <code>save_skill</code> 保存流程，用 <code>search_skills</code> 复用历史经验。停用的技能不会参与匹配。</div>`;
}

function skillModal(skill) {
  const isNew = !skill;
  const s = skill || { name: '', description: '', keywords: [], steps: [] };
  const stepsArr = Array.isArray(s.steps) ? s.steps : [];
  const stepsText = stepsArr.map((st) => {
    const args = st.args && typeof st.args === 'object' ? Object.entries(st.args).map(([k, v]) => `${k}: ${v}`).join(', ') : '';
    return `${st.tool}${args ? ` (${args})` : ''}`;
  }).join('\n');

  modal(isNew ? '新增技能' : `编辑技能 · ${h(s.name)}`, `
    <form id="modal-form" class="form-stack">
      <div class="field"><label>技能名称</label><input class="input" name="name" required value="${h(s.name)}" placeholder="例如：MySQL 慢查询排查"/></div>
      <div class="field"><label>适用场景描述</label><textarea class="textarea" name="description" placeholder="什么情况下使用这个技能">${h(s.description || '')}</textarea></div>
      <div class="field"><label>关键词（逗号分隔，用于检索命中）</label><input class="input" name="keywords" value="${h(skillKeywords(s.keywords).join(', '))}" placeholder="mysql, 慢查询, 索引"/></div>
      <div class="field"><label>步骤（每行一步，格式：工具名 (参数)）</label>
        <textarea class="textarea" name="steps" rows="5" placeholder="agent_exec (command: df -h)&#10;call_api (method: GET, path: /api/state)">${h(stepsText)}</textarea>
        <div class="field-help">仅用于展示与检索；实际执行由 Agent 依据场景决定。</div></div>
      <div class="modal-footer"><button class="button" type="button" data-action="close-modal">取消</button>
        <button class="button primary" type="submit">${I('check')} ${isNew ? '新增' : '保存'}</button></div>
    </form>`, async (data) => {
    const keywords = String(data.keywords || '').split(/[,，;；\s]+/).map((k) => k.trim()).filter(Boolean);
    const steps = String(data.steps || '').split('\n').map((line) => {
      const t = line.trim();
      if (!t) return null;
      const m = t.match(/^(\w+)\s*(?:\((.*)\))?$/);
      if (!m) return null;
      const args = {};
      if (m[2]) {
        for (const pair of m[2].split(',')) {
          const i = pair.indexOf(':');
          if (i > 0) args[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
        }
      }
      return { tool: m[1], args };
    }).filter(Boolean);
    if (isNew) await skillApi('', 'POST', { name: data.name, description: data.description, keywords, steps });
    else await skillApi(`/${skill.id}`, 'PATCH', { name: data.name, description: data.description, keywords, steps });
    toast(isNew ? '技能已新增' : '技能已更新');
    refreshView();
  }, 560);
}

const skillClicks = {
  'skill-new': () => skillModal(null),
  'skill-edit': (el) => {
    const s = SKILL.state.skills.find((x) => x.id === el.dataset.id);
    if (s) skillModal(s);
  },
  'skill-toggle': async (el) => {
    const s = SKILL.state.skills.find((x) => x.id === el.dataset.id);
    if (!s) return;
    try {
      await skillApi(`/${s.id}`, 'PATCH', { enabled: s.enabled === false });
      toast(s.enabled === false ? '技能已启用' : '技能已停用');
      refreshView();
    } catch (e) { toast(e.message, true); }
  },
  'skill-delete': async (el) => {
    if (!confirm('确定删除该技能？')) return;
    try {
      await skillApi(`/${el.dataset.id}`, 'DELETE');
      toast('技能已删除');
      refreshView();
    } catch (e) { toast(e.message, true); }
  },
  'skill-test': async () => {
    const q = window.prompt('输入一个场景描述，测试会命中哪些技能：', SKILL.state.testQuery || '清理服务器磁盘空间');
    if (q === null) return;
    SKILL.state.testQuery = q;
    try {
      const r = await skillApi('/search?q=' + encodeURIComponent(q) + '&limit=5');
      const box = document.getElementById('skill-test-result');
      if (!box) return;
      box.innerHTML = r.matches.length
        ? `<div class="panel" style="margin-top:14px"><div class="panel-head"><div><div class="panel-title">匹配结果</div><div class="panel-desc">查询「${h(r.query)}」</div></div></div>
            ${r.matches.map((m, i) => `<div class="risk-card compact"><b style="color:#2875ff">#${i + 1} ${h(m.name)}</b><span class="badge">匹配分 ${m.score}</span><p>${h(m.description || '')}</p></div>`).join('')}</div>`
        : `<div class="panel" style="margin-top:14px"><div class="empty">没有命中技能——可以补充关键词，或让 Agent 执行一次后自动沉淀</div></div>`;
    } catch (e) { toast(e.message, true); }
  }
};

SKILL.clicks = skillClicks;
Object.assign(pages, { 'llm-skills': llmSkillsPage });
Object.assign(SUBTITLES, { 'llm-skills': 'Agent 沉淀的可复用运维流程' });

/* 搜索框过滤 */
document.addEventListener('input', (e) => {
  if (e.target.dataset.filter !== 'skillSearch') return;
  SKILL.state.search = e.target.value;
  const box = document.getElementById('content');
  if (box && currentPage === 'llm-skills') { const pos = e.target.selectionStart; render(); const el = document.querySelector('[data-filter="skillSearch"]'); if (el) { el.focus(); el.setSelectionRange(pos, pos); } }
});
