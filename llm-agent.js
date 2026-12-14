'use strict';
/**
 * llm-agent.js — 运维 Agent：让大模型通过工具调用真正操作系统
 *
 * 工作方式（ReAct + Function Calling）：
 *   1. 用户在「观星 AI 运维」勾选 Agent 执行模式提问
 *   2. 服务端带 tools 定义调用大模型，模型决定调用哪个工具
 *   3. 执行工具（查服务器/告警/巡检/备份，或在 Agent 节点 / SSH 主机上执行命令）
 *   4. 把工具结果回传给模型，循环直到模型给出最终回答（上限 8 轮、总时长 120s）
 *
 * 安全约束：
 *   - 危险命令黑名单（rm -rf /、mkfs、shutdown 等）拒绝执行
 *   - 每次命令执行写审计日志（actor、命令内容截断）
 *   - Agent 节点必须在线；SSH 主机必须有凭据
 *   - 所有工具输出截断，防止上下文膨胀
 */
const { chatMessage, sanitize: llmSanitize } = require('./llm.js');

/** 危险命令黑名单（与 /api/agents/task 一致） */
const BLOCKED = /\b(rm\s+-rf\s+\/|mkfs|dd\s+if=|shutdown|reboot|halt|poweroff|:\(\)\s*\{)/i;

const MAX_ROUNDS = 8;
const DEADLINE_MS = 120000;
const TOOL_RESULT_LIMIT = 600;

function truncate(v, n = TOOL_RESULT_LIMIT) {
  let s;
  try { s = typeof v === 'string' ? v : JSON.stringify(v); } catch { s = String(v); }
  return s.length > n ? s.slice(0, n) + `…（已截断，共 ${s.length} 字符）` : s;
}

/** 工具定义（OpenAI function calling 格式） */
const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_servers',
      description: '列出平台已登记的服务器清单，含在线状态、CPU、内存、磁盘占用。需要了解主机资产、排查离线或高负载时调用。',
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['', 'online', 'offline'], description: '可选，按在线状态过滤' }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_server',
      description: '按名称或 IP 查询单台服务器的详细信息。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '服务器名称或 IP，如 LAPTOP-9D93B0HV 或 192.168.56.1' }
        },
        required: ['name'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_alerts',
      description: '列出平台告警。默认列出待处理告警，可按状态过滤。',
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['open', 'acknowledged', 'resolved', 'all'], description: '告警状态过滤，默认 open' }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'acknowledge_alert',
      description: '确认（acknowledge）一条告警，表示已知晓并开始处理。按告警 id 或标题定位。',
      parameters: {
        type: 'object',
        properties: {
          alert_id: { type: 'string', description: '告警 ID（来自 list_alerts 结果）' },
          title: { type: 'string', description: '告警标题（与 alert_id 二选一，按标题模糊匹配）' }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'resolve_alert',
      description: '恢复（resolve）一条告警，表示故障已排除。按告警 id 或标题定位。',
      parameters: {
        type: 'object',
        properties: {
          alert_id: { type: 'string', description: '告警 ID' },
          title: { type: 'string', description: '告警标题（二选一）' }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_inspection',
      description: '触发一次平台巡检（基于 Agent 心跳与资源阈值），返回生成的风险清单。排查离线节点、高负载、磁盘风险时调用。',
      parameters: { type: 'object', properties: {}, additionalProperties: false }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_monitors',
      description: '列出服务监控（HTTP 拨测）配置及其状态。',
      parameters: { type: 'object', properties: {}, additionalProperties: false }
    }
  },
  {
    type: 'function',
    function: {
      name: 'check_monitor',
      description: '对指定服务监控立即执行一次拨测。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '监控名称或 URL' }
        },
        required: ['name'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_backup',
      description: '创建一个平台配置快照（备份），用于恢复配置。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '可选，备份名称' }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'agent_exec',
      description: '在已接入并在线的 Agent 节点上执行一条 shell 命令（走 Agent 通道）。需要检查主机状态、看日志、排查服务时调用。命令会被安全策略检查。',
      parameters: {
        type: 'object',
        properties: {
          agent_id: { type: 'string', description: 'Agent 节点 ID（来自 list_servers 中服务器的 agentId）' },
          command: { type: 'string', description: '要执行的 shell 命令，尽量一条命令完成一件事' }
        },
        required: ['agent_id', 'command'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ssh_exec',
      description: '在配置了 SSH 凭据的服务器上执行一条 shell 命令（走系统 ssh）。需要主机配置了 SSH 私钥或密码。',
      parameters: {
        type: 'object',
        properties: {
          server: { type: 'string', description: '服务器名称或 IP' },
          command: { type: 'string', description: '要执行的 shell 命令' }
        },
        required: ['server', 'command'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'agent_kuboard_list',
      description: '列出某 Agent 节点上的 kuboard 资源（容器、工作负载等）。需要了解节点上的容器资源时调用。',
      parameters: {
        type: 'object',
        properties: {
          agent_id: { type: 'string', description: 'Agent 节点 ID' }
        },
        required: ['agent_id'],
        additionalProperties: false
      }
    }
  }
];

function buildSystemPrompt(ctx) {
  return `你是「观星运维平台」的智能运维 Agent，可以真实地操作系统执行运维动作。

当前平台概况：
- 已登记服务器 ${ctx.servers} 台（在线 ${ctx.online} 台，离线 ${ctx.offline} 台）
- 待处理告警 ${ctx.alerts} 条
- 服务监控 ${ctx.monitors} 项
- 已接入 Agent 节点 ${ctx.agents} 个（在线 ${ctx.agentsOnline} 个）

工作原则：
1. 先查后动：需要操作主机时，先调用 list_servers 找到主机与它的 agentId，再执行命令。
2. 每条命令聚焦一件事，返回的输出供你判断下一步。
3. 命令执行失败（SSH 无凭据、Agent 不在线、安全策略拒绝）时，如实说明原因，不要反复重试相同命令。
4. 危险命令（如 rm -rf /、shutdown、reboot）会被安全策略拒绝，不需要尝试。
5. 给出最终回答时：先说明做了什么动作、结果如何，再给出建议。简洁、可执行，必要时给出命令示例。

安全红线：你只能通过提供的工具操作平台，不能要求用户在外部终端执行命令。`;
}

/**
 * 执行单个工具。返回 { ok, result } 或 { ok:false, error }
 */
async function execTool(name, args, ctx) {
  const db = ctx.db();
  const safe = (v) => ({ ok: true, result: v });
  const bad = (msg) => ({ ok: false, error: msg });

  switch (name) {
    case 'list_servers': {
      const filter = args.status || 'all';
      const statusOf = (s) => (s.status === 'offline' || (s.lastSeen && Date.now() - new Date(s.lastSeen).getTime() > 180000) ? 'offline' : 'online');
      const list = db.servers.filter((s) => filter === 'all' || statusOf(s) === filter).map((s) => ({
        id: s.id, name: s.name, ip: s.ip, group: s.group, os: s.os,
        status: statusOf(s), cpu: s.cpu, memory: s.memory, disk: s.disk,
        agentId: s.agentId || '', hasSsh: !!ctx.sshHub.readServerSSH(s.id)
      }));
      return safe(list);
    }
    case 'get_server': {
      const key = String(args.name || '').trim();
      const s = db.servers.find((x) => x.name === key || x.ip === key || String(x.id) === key);
      return s ? safe(s) : bad(`未找到服务器：${key}`);
    }
    case 'list_alerts': {
      const filter = args.status || 'open';
      const list = db.alerts.filter((a) => (filter === 'all' ? true : a.status === filter)).map((a) => ({
        id: a.id, title: a.title, message: a.message, level: a.level, status: a.status, source: a.source || '', createdAt: a.createdAt
      }));
      return safe(list);
    }
    case 'acknowledge_alert':
    case 'resolve_alert': {
      const act = name === 'acknowledge_alert' ? 'acknowledged' : 'resolved';
      const a = db.alerts.find((x) => x.id === String(args.alert_id || '')) || db.alerts.find((x) => String(x.title).includes(String(args.title || '')));
      if (!a) return bad('未找到该告警，请先调用 list_alerts 确认');
      a.status = act; a.updatedAt = new Date().toISOString();
      if (act === 'resolved') a.resolvedAt = new Date().toISOString();
      ctx.persist();
      return safe({ id: a.id, title: a.title, status: a.status });
    }
    case 'run_inspection': {
      const findings = ctx.runInspection();
      return safe(findings.map((f) => ({ title: f.title, severity: f.severity, description: f.description, suggestion: f.suggestion })));
    }
    case 'list_monitors': {
      return safe(db.monitors.map((m) => ({ id: m.id, name: m.name, url: m.url, status: m.status, enabled: m.enabled, latency: m.latency, lastChecked: m.lastChecked, message: m.message || '' })));
    }
    case 'check_monitor': {
      const key = String(args.name || '').trim();
      const m = db.monitors.find((x) => x.name === key || x.url === key || String(x.id) === key);
      if (!m) return bad(`未找到该监控：${key}`);
      await ctx.checkMonitor(m);
      return safe({ name: m.name, status: m.status, latency: m.latency, message: m.message });
    }
    case 'create_backup': {
      const rec = ctx.createBackup(String(args.name || '').trim() || '');
      return safe({ id: rec.id, name: rec.name, createdAt: rec.createdAt });
    }
    case 'agent_exec': {
      const cmd = String(args.command || '').trim();
      if (!cmd) return bad('命令不能为空');
      if (BLOCKED.test(cmd)) return bad('该命令被安全策略拒绝（危险命令，不允许通过 Agent 执行）');
      const agentId = String(args.agent_id || '').trim();
      const agent = ctx.agentHub.listAgents().find((a) => a.agentId === agentId || a.hostname === agentId || a.name === agentId);
      if (!agent) return bad(`未找到 Agent 节点：${agentId}`);
      if (!agent.online) return bad(`Agent 节点 ${agentId} 当前不在线，无法执行命令`);
      try {
        const r = await ctx.agentHub.dispatch(agentId, 'exec', { command: cmd }, 60000);
        return safe({ agent: agentId, command: cmd, code: r.exitCode, stdout: truncate(r.stdout || ''), stderr: truncate(r.stderr || ''), ok: r.ok });
      } catch (e) { return bad(`命令执行失败：${e.message}`); }
    }
    case 'ssh_exec': {
      const cmd = String(args.command || '').trim();
      if (!cmd) return bad('命令不能为空');
      if (BLOCKED.test(cmd)) return bad('该命令被安全策略拒绝（危险命令，不允许通过 SSH 执行）');
      const key = String(args.server || '').trim();
      const s = db.servers.find((x) => x.name === key || x.ip === key || String(x.id) === key);
      if (!s) return bad(`未找到服务器：${key}`);
      try {
        const r = await ctx.sshHub.execCommand(s.id, cmd, 45000);
        return safe({ server: s.name, command: cmd, code: r.code, stdout: truncate(r.stdout || ''), stderr: truncate(r.stderr || '') });
      } catch (e) { return bad(`SSH 执行失败：${e.message}`); }
    }
    case 'agent_kuboard_list': {
      const agentId = String(args.agent_id || '').trim();
      const agent = ctx.agentHub.listAgents().find((a) => a.agentId === agentId);
      if (!agent) return bad(`未找到 Agent 节点：${agentId}`);
      if (!agent.online) return bad(`Agent 节点 ${agentId} 当前不在线`);
      try {
        const r = await ctx.agentHub.dispatch(agentId, 'kuboard-list', {}, 60000);
        return safe({ agent: agentId, count: Array.isArray(r.data) ? r.data.length : 0, resources: truncate(r.data, 1200) });
      } catch (e) { return bad(`kuboard 资源列表获取失败：${e.message}`); }
    }
    default:
      return bad(`未知工具：${name}`);
  }
}

/**
 * 运行一次 Agent 任务。
 * @param {object} opts
 *   db: () => db
 *   agentHub, sshHub: 已创建的 hub 实例
 *   log, audit: 日志/审计
 *   runInspection: () => findings  巡检回调（server.js 提供）
 *   checkMonitor: (m) => Promise    拨测回调
 *   createBackup: (name) => record  备份回调
 *   provider: 已启用的大模型 provider
 *   question: 用户问题
 *   actor: 当前用户（用于审计）
 */
async function runAgent(opts) {
  const { db, agentHub, sshHub, log, audit, provider, question } = opts;
  const llm = opts.llm || require('./llm.js');
  const startedAt = Date.now();
  const steps = [];
  const ctx = {
    db, agentHub, sshHub,
    log, audit,
    runInspection: opts.runInspection || (() => []),
    checkMonitor: opts.checkMonitor || (() => Promise.resolve()),
    createBackup: opts.createBackup || (() => ({ id: '', name: '', createdAt: '' })),
    persist: opts.persist || (() => {})
  };

  // 平台上下文摘要
  const DB = db();
  const online = DB.servers.filter((s) => !(s.status === 'offline' || (s.lastSeen && Date.now() - new Date(s.lastSeen).getTime() > 180000))).length;
  const agents = agentHub.listAgents();
  const system = buildSystemPrompt({
    servers: DB.servers.length, online, offline: DB.servers.length - online,
    alerts: DB.alerts.filter((a) => a.status === 'open').length,
    monitors: DB.monitors.length, agents: agents.length,
    agentsOnline: agents.filter((a) => a.online).length
  });

  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: String(question).trim() }
  ];

  let answer = '';
  let finishReason = 'stop';
  let lastError = '';

  try {
    for (let round = 1; round <= MAX_ROUNDS; round++) {
      if (Date.now() - startedAt > DEADLINE_MS) { finishReason = 'timeout'; break; }
      const msg = await llmCall(llm, provider, messages);
      if (msg.tool_calls && msg.tool_calls.length) {
        messages.push({
          role: 'assistant',
          content: msg.content || '',
          tool_calls: msg.tool_calls
        });
        for (const tc of msg.tool_calls) {
          let args = {};
          try { args = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {}; } catch { args = {}; }
          const t0 = Date.now();
          const toolName = tc.function?.name || 'unknown';
          let out;
          try {
            out = await execTool(toolName, args, ctx);
            if (toolName === 'agent_exec' || toolName === 'ssh_exec') {
              audit.record({ actor: opts.actor || 'admin', actorName: opts.actorName || '管理员', category: 'agent', action: 'llm-agent-exec', target: args.agent_id || args.server || '', clusterId: '', result: out.ok ? 'success' : 'failed', message: String(args.command || '').slice(0, 200) });
            }
          } catch (e) {
            out = { ok: false, error: e.message };
          }
          const ms = Date.now() - t0;
          steps.push({ tool: toolName, args, result: out.ok ? truncate(out.result) : null, error: out.ok ? null : out.error, ms });
          log('llm', `Agent 工具调用：${toolName}（${ms}ms，${out.ok ? 'ok' : 'fail'}）`);
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify(out.ok ? truncate(out.result, 2000) : { error: out.error })
          });
        }
        continue;
      }
      answer = msg.content || '';
      finishReason = msg.finish_reason || 'stop';
      break;
    }
  } catch (e) {
    lastError = e.message;
    finishReason = 'error';
  }

  // 轮次耗尽或异常：把执行轨迹附在回答里，避免用户看空白
  if (!answer.trim()) {
    if (finishReason === 'timeout') answer = 'Agent 执行超时（超过 120 秒），已收集到的操作记录见上方步骤。';
    else if (finishReason === 'error') answer = `Agent 调用大模型失败：${lastError}。已执行的工具操作记录见上方步骤。`;
    else answer = 'Agent 未能给出总结，请查看上方已执行的操作步骤。';
  }

  return { answer, steps, provider: llmSanitize(provider).name, finish_reason: finishReason, error: lastError || null };
}

/** 带 tools 的 LLM 调用，失败时不带 tools 再试一次（部分网关不支持 function calling） */
async function llmCall(llm, provider, messages) {
  try {
    return await llm.chatMessage(provider, messages, { extra: { tools: TOOLS, tool_choice: 'auto' } });
  } catch (e) {
    const msg = String(e.message || '');
    if (/tools|tool_calls|function|invalid_request/i.test(msg)) {
      const fallback = await llm.chatMessage(provider, messages.map((m) => m.tool_calls ? ({ ...m, tool_calls: undefined, role: 'assistant' }) : m));
      return fallback;
    }
    throw e;
  }
}

module.exports = { runAgent, TOOLS, MAX_ROUNDS, DEADLINE_MS, BLOCKED };
