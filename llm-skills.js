'use strict';
/**
 * llm-skills.js — Agent 技能记忆库
 *
 * 理念：让大模型「越用越聪明」——
 *   1. Agent 每完成一次运维任务，把有效的工具调用序列沉淀为「技能」
 *      （search_skills 查已有、save_skill 保存新技能）
 *   2. 下次遇到相似任务，runAgent 自动检索命中技能，把步骤作为提示注入，
 *      模型直接复用经验，不必重新摸索
 *   3. 每次使用技能都记录 use_count，任务成功后累加 success_count；
 *      检索排序按成功率加权——用过且有效的技能排前面，长期失败的技能
 *      权重下降，模型自然「学会」哪些经验可靠
 *
 * 纯函数实现，零第三方依赖。
 */

/** 技能默认条目（首次初始化时写入） */
const DEFAULT_SKILLS = [
  {
    id: 'skill_disk_check',
    name: '磁盘占用排查',
    description: '当用户问磁盘/空间/清理时：先查各主机磁盘占用，再对超阈值主机执行 df -h 与 du 定位大目录',
    keywords: '磁盘,空间,占用,清理,disk,storage,du,df',
    steps: [
      { tool: 'call_api', args: { method: 'GET', path: '/api/state', summary_fields: ['servers'] } },
      { tool: 'agent_exec', args: { command: 'df -h' } },
      { tool: 'agent_exec', args: { command: 'du -sh /var/log/* 2>/dev/null | sort -h | tail -10' } }
    ]
  },
  {
    id: 'skill_offline_server',
    name: '离线主机排查',
    description: '当用户问离线/失联/连不上时：查主机状态与最近心跳，再登机检查网络与 Agent 服务',
    keywords: '离线,失联,心跳,连不上,offline,unreachable',
    steps: [
      { tool: 'call_api', args: { method: 'GET', path: '/api/state', summary_fields: ['servers'] } },
      { tool: 'agent_exec', args: { command: 'systemctl is-active guanxing-agent 2>/dev/null; ping -c2 -W2 <ip>' } }
    ]
  },
  {
    id: 'skill_alert_triage',
    name: '告警批量处置',
    description: '当用户要求处理/确认告警时：先列待处理告警，再逐条确认，最后触发一次巡检复核',
    keywords: '告警,确认,处理,恢复,alert,ack,resolve',
    steps: [
      { tool: 'call_api', args: { method: 'GET', path: '/api/state', summary_fields: ['alerts'] } },
      { tool: 'call_api', args: { method: 'PATCH', path: '/api/alerts/:id', body: { status: 'acknowledged' } } },
      { tool: 'call_api', args: { method: 'POST', path: '/api/inspections/run' } }
    ]
  }
];

/** 归一化关键词列表：兼容数组 / 逗号分隔字符串 / JSON 字符串 */
function keywordsOf(skill) {
  const raw = skill.keywords;
  if (Array.isArray(raw)) return raw.map((s) => String(s).toLowerCase().trim()).filter(Boolean);
  if (typeof raw !== 'string') return [];
  const t = raw.trim();
  if (!t) return [];
  if (t.startsWith('[')) {
    try {
      const parsed = JSON.parse(t);
      if (Array.isArray(parsed)) return parsed.map((s) => String(s).toLowerCase().trim()).filter(Boolean);
    } catch { /* 落回逗号切分 */ }
  }
  return t.split(/[,，;；\s]+/).map((s) => s.toLowerCase().trim()).filter(Boolean);
}

/**
 * 检索技能：按关键词命中数 + 成功率权重打分排序。
 * @param {Array} skills 技能列表
 * @param {string} query 用户问题
 * @param {number} limit 返回条数
 */
function searchSkills(skills, query, limit = 3) {
  const q = String(query || '').toLowerCase();
  const list = Array.isArray(skills) ? skills : [];
  const scored = [];
  for (const s of list) {
    if (s.enabled === false) continue;
    const kws = keywordsOf(s);
    if (!kws.length) continue;
    let hits = 0;
    for (const k of kws) {
      if (!k) continue;
      if (q.includes(k)) { hits += 2; continue; }
      // 宽松匹配：中文按 2 字窗口，英文按词根
      if (k.length >= 2 && q.includes(k.slice(0, 2)) && /[\u4e00-\u9fa5]/.test(k)) hits += 0.5;
      else if (k.length >= 4 && q.includes(k.slice(0, 4))) hits += 0.5;
    }
    if (!hits) continue;
    const uses = Number(s.use_count) || 0;
    const ok = Number(s.success_count) || 0;
    // 成功率权重：没用过给 0.8 基础分；用过按成功率 0~1 折算，最多 1.5 倍
    const rate = uses > 0 ? ok / uses : 0.8;
    const weight = 0.6 + Math.min(1, rate) * 0.9;
    scored.push({ skill: s, score: hits * weight, hits });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

/**
 * 把命中的技能渲染成提示片段（注入 system prompt）。
 */
function renderSkillHints(matches) {
  if (!matches || !matches.length) return '';
  const lines = matches.map((m, i) => {
    const s = m.skill;
    const steps = (Array.isArray(s.steps) ? s.steps : [])
      .map((st, idx) => {
        const args = st.args && typeof st.args === 'object' ? Object.entries(st.args).map(([k, v]) => `${k}=${v}`).join(', ') : '';
        return `   ${idx + 1}. ${st.tool}${args ? `(${args})` : ''}`;
      }).join('\n');
    const rate = (Number(s.use_count) || 0) > 0
      ? `历史成功率 ${Math.round((Number(s.success_count) || 0) / (Number(s.use_count) || 1) * 100)}%（用过 ${s.use_count} 次）`
      : '新技能（尚无使用记录）';
    return `${i + 1}. 【${s.name}】${s.description}\n${steps || '   （无固定步骤，按需判断）'}\n   适用性：${rate}`;
  });
  return `
以下是历史沉淀的运维技能（来自本平台过往成功任务）。命中时请优先复用其中的步骤与命令，把变量替换为本次的实际值；技能不适用时可自由调整，但不要偏离安全约束：
${lines.join('\n')}
`;
}

/**
 * 从一次执行轨迹中自动提取候选技能（供服务端自动沉淀 / 模型 save_skill 参考）。
 * 只保留工具调用序列与关键参数，便于复用。
 */
function extractSteps(steps, limit = 6) {
  const out = [];
  for (const s of (steps || []).slice(0, limit)) {
    if (!s || !s.tool || s.error) continue;
    const args = s.args && typeof s.args === 'object' ? s.args : {};
    // 去掉一次性标识参数，避免污染技能
    const clean = {};
    for (const [k, v] of Object.entries(args)) {
      if (k === 'id' || k === 'agent_id' || k === 'alert_id' || k === 'server' || k === 'name') continue;
      clean[k] = v;
    }
    out.push({ tool: s.tool, args: clean });
  }
  return out;
}

/** 从问题文本里猜关键词（用于自动沉淀技能时填充 keywords） */
function guessKeywords(question, limit = 6) {
  const q = String(question || '');
  const stop = new Set(['的', '了', '和', '与', '请', '帮我', '我要', '我想', '怎么', '如何', '什么', '可以', '需要', '现在', '一下', '这个', '那个', '是否', '有', '在']);
  const tokens = [];
  // 中文：按 2~4 字滑窗取候选词
  const cn = q.match(/[\u4e00-\u9fa5]+/g) || [];
  for (const seg of cn) {
    for (let len = 2; len <= 4 && len < seg.length; len++) {
      for (let i = 0; i + len <= seg.length; i++) {
        const w = seg.slice(i, i + len);
        if (!stop.has(w)) tokens.push(w);
      }
    }
  }
  // 英文：按词
  for (const w of (q.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) || [])) {
    if (!stop.has(w)) tokens.push(w);
  }
  // 频次排序
  const freq = new Map();
  for (const t of tokens) freq.set(t, (freq.get(t) || 0) + 1);
  const sorted = [...freq.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
  const picked = [];
  for (const [t] of sorted) {
    if (picked.length >= limit) break;
    // 去掉被已选词包含的短词
    if (picked.some((p) => p.includes(t))) continue;
    picked.push(t);
  }
  return picked;
}

module.exports = { DEFAULT_SKILLS, searchSkills, renderSkillHints, extractSteps, guessKeywords, keywordsOf };
