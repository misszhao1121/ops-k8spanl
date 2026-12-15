'use strict';
/**
 * llm-agent.test.js — 运维 Agent：工具定义、工具执行器、调用循环（stub LLM，不联网）
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { runAgent, TOOLS, API_CATALOG, BLOCKED } = require('../llm-agent.js');

function makeDb() {
  return {
    servers: [
      { id: 's1', name: 'web-01', ip: '10.0.0.1', group: 'g1', os: 'Ubuntu 22.04', status: 'online', cpu: 30, memory: 40, disk: 50, lastSeen: new Date().toISOString(), agentId: 'agent-1' },
      { id: 's2', name: 'db-01', ip: '10.0.0.2', group: 'g1', os: 'CentOS 7', status: 'offline', cpu: 95, memory: 90, disk: 96, lastSeen: '2020-01-01T00:00:00.000Z' }
    ],
    alerts: [
      { id: 'a1', title: '磁盘空间不足', message: 'db-01 磁盘 96%', level: 'critical', status: 'open', source: '自动告警', createdAt: new Date().toISOString() }
    ],
    monitors: [{ id: 'm1', name: '门户', url: 'http://example.com', status: 'up', enabled: true, latency: 50, lastChecked: '', message: '' }],
    templates: [], rules: [], backups: [],
    settings: { appName: '观星' },
    meta: { demo: false },
    logs: [], metrics: [], inspections: [], llm_providers: []
  };
}

function makeStubHubs() {
  return {
    agentHub: {
      listAgents: () => [{ agentId: 'agent-1', hostname: 'web-01', name: 'web-01', online: true, lastSeenAt: '' }],
      dispatch: async (agentId, action, payload) => {
        if (action !== 'exec') throw new Error(`不支持 ${action}`);
        return { ok: true, exitCode: 0, stdout: `echo result`, stderr: '' };
      }
    },
    sshHub: {
      readServerSSH: (id) => id === 's1' ? { user: 'root', host: '10.0.0.1', port: 22 } : null,
      execCommand: async (id, cmd) => ({ code: 0, stdout: `$ ${cmd}\nOK`, stderr: '' })
    }
  };
}

function makeLog() {
  return (...args) => {};
}
function makeAudit() {
  const records = [];
  return { records, record: (r) => records.push(r) };
}

test('TOOLS 定义结构完整', () => {
  assert.ok(Array.isArray(TOOLS) && TOOLS.length >= 10, '至少 10 个工具');
  const names = TOOLS.map((t) => t.function.name);
  for (const expected of ['list_servers', 'get_server', 'list_alerts', 'acknowledge_alert', 'resolve_alert', 'run_inspection', 'list_monitors', 'check_monitor', 'create_backup', 'agent_exec', 'ssh_exec']) {
    assert.ok(names.includes(expected), `缺少工具 ${expected}`);
  }
  for (const t of TOOLS) {
    assert.equal(t.type, 'function');
    assert.ok(t.function.description.length > 5);
    assert.ok(t.function.parameters, `${t.function.name} 缺少 parameters`);
  }
});

test('BLOCKED 危险命令匹配', () => {
  assert.ok(BLOCKED.test('rm -rf /'));
  assert.ok(BLOCKED.test('sudo shutdown now'));
  assert.ok(BLOCKED.test('dd if=/dev/zero of=/dev/sda'));
  assert.ok(!BLOCKED.test('df -h'));
  assert.ok(!BLOCKED.test('systemctl status nginx'));
});

test('runAgent：无工具调用的纯文本回答', async () => {
  const db = makeDb();
  const { hubs } = { hubs: makeStubHubs() };
  const llmStub = {
    chatMessage: async () => ({ content: '平台运行正常，无需操作。', tool_calls: null, finish_reason: 'stop' })
  };
  const r = await runAgent({
    db: () => db, agentHub: hubs.agentHub, sshHub: hubs.sshHub,
    log: makeLog(), audit: makeAudit(), persist: () => {},
    runInspection: () => [], checkMonitor: () => Promise.resolve(), createBackup: () => ({ id: 'b1', name: 'x', createdAt: '' }),
    llm: llmStub, provider: { name: 'stub', api_key_encrypted: '', base_url: 'x', model: 'm', temperature: 0.7, timeout_sec: 10 },
    question: '平台怎么样', actor: 'admin', actorName: '管理员'
  });
  assert.equal(r.answer, '平台运行正常，无需操作。');
  assert.equal(r.finish_reason, 'stop');
  assert.equal(r.steps.length, 0);
});

test('runAgent：工具调用循环（list_servers → 最终回答）', async () => {
  const db = makeDb();
  const hubs = makeStubHubs();
  let call = 0;
  const llmStub = {
    chatMessage: async (provider, messages) => {
      call++;
      if (call === 1) {
        return {
          content: '',
          tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'list_servers', arguments: JSON.stringify({ status: 'offline' }) } }],
          finish_reason: 'tool_calls'
        };
      }
      assert.equal(call, 2);
      // 验证工具结果已回传：messages 里应有一条 role=tool
      const toolMsg = messages.find((m) => m.role === 'tool');
      assert.ok(toolMsg, '第二轮应有 tool 角色消息');
      assert.ok(toolMsg.content.includes('db-01'), '工具结果包含离线主机 db-01');
      return { content: '离线主机为 db-01（磁盘 96%），建议清理。', tool_calls: null, finish_reason: 'stop' };
    }
  };
  const r = await runAgent({
    db: () => db, agentHub: hubs.agentHub, sshHub: hubs.sshHub,
    log: makeLog(), audit: makeAudit(), persist: () => {},
    runInspection: () => [], checkMonitor: () => Promise.resolve(), createBackup: () => ({ id: 'b1', name: 'x', createdAt: '' }),
    llm: llmStub, provider: { name: 'stub', api_key_encrypted: '', base_url: 'x', model: 'm', temperature: 0.7, timeout_sec: 10 },
    question: '哪台主机离线', actor: 'admin', actorName: '管理员'
  });
  assert.equal(call, 2);
  assert.equal(r.steps.length, 1);
  assert.equal(r.steps[0].tool, 'list_servers');
  assert.equal(r.steps[0].args.status, 'offline');
  assert.equal(r.finish_reason, 'stop');
  assert.match(r.answer, /db-01/);
});

test('runAgent：危险命令被拒绝且写入审计', async () => {
  const db = makeDb();
  const hubs = makeStubHubs();
  const audit = makeAudit();
  const llmStub = {
    chatMessage: async (provider, messages) => {
      if (!messages.some((m) => m.role === 'tool')) {
        return {
          content: '',
          tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'agent_exec', arguments: JSON.stringify({ agent_id: 'agent-1', command: 'rm -rf /' }) } }],
          finish_reason: 'tool_calls'
        };
      }
      return { content: '危险命令已被安全策略拒绝，无需进一步操作。', tool_calls: null, finish_reason: 'stop' };
    }
  };
  const r = await runAgent({
    db: () => db, agentHub: hubs.agentHub, sshHub: hubs.sshHub,
    log: makeLog(), audit, persist: () => {},
    runInspection: () => [], checkMonitor: () => Promise.resolve(), createBackup: () => ({ id: 'b1', name: 'x', createdAt: '' }),
    llm: llmStub, provider: { name: 'stub', api_key_encrypted: '', base_url: 'x', model: 'm', temperature: 0.7, timeout_sec: 10 },
    question: '清空磁盘', actor: 'admin', actorName: '管理员'
  });
  assert.equal(r.steps[0].tool, 'agent_exec');
  assert.ok(r.steps[0].error, '步骤带错误');
  assert.match(r.steps[0].error, /安全策略拒绝/);
  assert.equal(audit.records.length, 1, '危险尝试也写审计');
  assert.equal(audit.records[0].result, 'failed');
});

test('runAgent：agent_exec 正常执行并审计', async () => {
  const db = makeDb();
  const hubs = makeStubHubs();
  const audit = makeAudit();
  const llmStub = {
    chatMessage: async (provider, messages) => {
      if (!messages.some((m) => m.role === 'tool')) {
        return {
          content: '',
          tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'agent_exec', arguments: JSON.stringify({ agent_id: 'agent-1', command: 'uptime' }) } }],
          finish_reason: 'tool_calls'
        };
      }
      return { content: '已通过 Agent 执行 uptime，主机在线。', tool_calls: null, finish_reason: 'stop' };
    }
  };
  const r = await runAgent({
    db: () => db, agentHub: hubs.agentHub, sshHub: hubs.sshHub,
    log: makeLog(), audit, persist: () => {},
    runInspection: () => [], checkMonitor: () => Promise.resolve(), createBackup: () => ({ id: 'b1', name: 'x', createdAt: '' }),
    llm: llmStub, provider: { name: 'stub', api_key_encrypted: '', base_url: 'x', model: 'm', temperature: 0.7, timeout_sec: 10 },
    question: '看看主机负载', actor: 'admin', actorName: '管理员'
  });
  assert.equal(r.steps[0].tool, 'agent_exec');
  assert.ok(r.steps[0].result.includes('echo result'));
  assert.equal(audit.records[0].action, 'llm-agent-exec');
  assert.equal(audit.records[0].result, 'success');
});

test('runAgent：告警处置（acknowledge_alert）并持久化状态', async () => {
  const db = makeDb();
  const hubs = makeStubHubs();
  const llmStub = {
    chatMessage: async (provider, messages) => {
      if (!messages.some((m) => m.role === 'tool')) {
        return {
          content: '',
          tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'acknowledge_alert', arguments: JSON.stringify({ alert_id: 'a1' }) } }],
          finish_reason: 'tool_calls'
        };
      }
      return { content: '已确认告警「磁盘空间不足」。', tool_calls: null, finish_reason: 'stop' };
    }
  };
  const r = await runAgent({
    db: () => db, agentHub: hubs.agentHub, sshHub: hubs.sshHub,
    log: makeLog(), audit: makeAudit(), persist: () => {},
    runInspection: () => [], checkMonitor: () => Promise.resolve(), createBackup: () => ({ id: 'b1', name: 'x', createdAt: '' }),
    llm: llmStub, provider: { name: 'stub', api_key_encrypted: '', base_url: 'x', model: 'm', temperature: 0.7, timeout_sec: 10 },
    question: '确认磁盘告警', actor: 'admin', actorName: '管理员'
  });
  assert.equal(db.alerts[0].status, 'acknowledged');
  assert.equal(r.steps[0].tool, 'acknowledge_alert');
});

test('runAgent：LLM 调用异常时回退并给出提示', async () => {
  const db = makeDb();
  const hubs = makeStubHubs();
  const llmStub = {
    chatMessage: async () => { throw new Error('大模型返回 503'); }
  };
  const r = await runAgent({
    db: () => db, agentHub: hubs.agentHub, sshHub: hubs.sshHub,
    log: makeLog(), audit: makeAudit(), persist: () => {},
    runInspection: () => [], checkMonitor: () => Promise.resolve(), createBackup: () => ({ id: 'b1', name: 'x', createdAt: '' }),
    llm: llmStub, provider: { name: 'stub', api_key_encrypted: '', base_url: 'x', model: 'm', temperature: 0.7, timeout_sec: 10 },
    question: '随便问', actor: 'admin', actorName: '管理员'
  });
  assert.equal(r.finish_reason, 'error');
  assert.match(r.answer, /失败|503/);
});

/* ---------------- call_api：全平台操控 ---------------- */

function stubForTools(toolCalls, finalText) {
  let called = false;
  return {
    chatMessage: async (provider, messages) => {
      if (called || messages.some((m) => m.role === 'tool')) return { content: finalText, tool_calls: null, finish_reason: 'stop' };
      called = true;
      return { content: '', tool_calls: toolCalls.map((c, i) => ({ id: `tc${i + 1}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })), finish_reason: 'tool_calls' };
    }
  };
}

test('platform_api_catalog：返回模块清单，可按模块过滤', async () => {
  const db = makeDb();
  const hubs = makeStubHubs();
  const r = await runAgent({
    db: () => db, agentHub: hubs.agentHub, sshHub: hubs.sshHub,
    log: makeLog(), audit: makeAudit(), persist: () => {},
    llm: stubForTools([{ name: 'platform_api_catalog', args: { module: 'k8s' } }], 'ok'),
    provider: { name: 'stub', api_key_encrypted: '', base_url: 'x', model: 'm', temperature: 0.7, timeout_sec: 10 },
    question: '有哪些 k8s 接口', actor: 'admin', actorName: '管理员'
  });
  const shown = String(r.steps[0].result);
  // 展示用结果经过截断，只验证关键内容；过滤逻辑用 API_CATALOG 直接验证
  assert.match(shown, /"module":"k8s"/, '返回 k8s 模块条目');
  assert.ok(!/"module":"helm"/.test(shown.split('"apis":')[1] || ''), 'apis 里不含其他模块');
  const k8sApis = API_CATALOG.filter((a) => a.module === 'k8s');
  assert.ok(k8sApis.length >= 15, 'k8s 模块接口数量');
  assert.ok(k8sApis.some((a) => a.path === '/api/k8s/clusters'), '集群列表路径');
  assert.ok(k8sApis.some((a) => a.path.includes('/action') && /confirm/.test(JSON.stringify(a.body)), '写操作标注 confirm'));
  const mods = new Set(API_CATALOG.map((a) => a.module));
  for (const m of ['servers', 'monitors', 'alerts', 'rules', 'templates', 'backups', 'agents', 'ssh', 'collect', 'rbac', 'audit', 'change-plans', 'k8s', 'helm', 'registry', 'llm']) assert.ok(mods.has(m), `缺少模块 ${m}`);
  // 目录里每条路径都以 /api/ 开头，body/query 为对象字面量
  for (const a of API_CATALOG) assert.ok(a.path.startsWith('/api/'), `非法路径 ${a.path}`);
});

test('call_api：进程内调用，结果回传模型', async () => {
  const db = makeDb();
  const hubs = makeStubHubs();
  const seen = [];
  const r = await runAgent({
    db: () => db, agentHub: hubs.agentHub, sshHub: hubs.sshHub,
    log: makeLog(), audit: makeAudit(), persist: () => {},
    platformCall: async (c) => { seen.push(c); return { status: 200, body: { servers: db.servers.length } }; },
    llm: stubForTools([{ name: 'call_api', args: { method: 'GET', path: '/api/state', summary_fields: ['servers'] } }], '共 2 台'),
    provider: { name: 'stub', api_key_encrypted: '', base_url: 'x', model: 'm', temperature: 0.7, timeout_sec: 10 },
    question: '几台服务器', actor: 'admin', actorName: '管理员'
  });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { method: 'GET', path: '/api/state', body: undefined });
  assert.equal(String(r.steps[0].result), '{"servers":2}', 'summary_fields 生效且结果回传');
});

test('call_api：拦截越界路径（非 /api、llm 递归、登录会话）', async () => {
  const db = makeDb();
  const hubs = makeStubHubs();
  let invoked = 0;
  const blockedPaths = ['/etc/passwd', '/api/llm/chat', '/api/login', '/api/agent/report'];
  const r = await runAgent({
    db: () => db, agentHub: hubs.agentHub, sshHub: hubs.sshHub,
    log: makeLog(), audit: makeAudit(), persist: () => {},
    platformCall: async () => { invoked++; return { status: 200, body: {} }; },
    llm: stubForTools(blockedPaths.map((path) => ({ name: 'call_api', args: { method: 'POST', path } })), 'done'),
    provider: { name: 'stub', api_key_encrypted: '', base_url: 'x', model: 'm', temperature: 0.7, timeout_sec: 10 },
    question: 'x', actor: 'admin', actorName: '管理员'
  });
  assert.equal(invoked, 0, '越界路径不应真正调用平台');
  assert.equal(r.steps.length, 4);
  assert.ok(r.steps.every((s) => s.error), '每个都被拒绝');
});

test('call_api：上游 4xx 以错误形式返回给模型，不抛出', async () => {
  const db = makeDb();
  const hubs = makeStubHubs();
  const r = await runAgent({
    db: () => db, agentHub: hubs.agentHub, sshHub: hubs.sshHub,
    log: makeLog(), audit: makeAudit(), persist: () => {},
    platformCall: async () => ({ status: 403, body: { error: '没有权限' } }),
    llm: stubForTools([{ name: 'call_api', args: { method: 'DELETE', path: '/api/servers/s1' } }], '无权限'),
    provider: { name: 'stub', api_key_encrypted: '', base_url: 'x', model: 'm', temperature: 0.7, timeout_sec: 10 },
    question: 'x', actor: 'admin', actorName: '管理员'
  });
  assert.match(r.steps[0].error, /HTTP 403.*没有权限/);
});

test('call_api：写操作写审计，读操作不写', async () => {
  const db = makeDb();
  const hubs = makeStubHubs();
  const audit = makeAudit();
  const base = {
    db: () => db, agentHub: hubs.agentHub, sshHub: hubs.sshHub,
    log: makeLog(), audit, persist: () => {},
    platformCall: async () => ({ status: 200, body: { ok: true } }),
    provider: { name: 'stub', api_key_encrypted: '', base_url: 'x', model: 'm', temperature: 0.7, timeout_sec: 10 },
    question: 'x', actor: 'admin', actorName: '管理员'
  };
  await runAgent({ ...base, llm: stubForTools([{ name: 'call_api', args: { method: 'GET', path: '/api/state' } }], 'ok') });
  assert.equal(audit.records.length, 0, 'GET 不审计');
  await runAgent({ ...base, llm: stubForTools([{ name: 'call_api', args: { method: 'PATCH', path: '/api/settings', body: { appName: 'x' } } }], 'ok') });
  assert.equal(audit.records.length, 1, 'PATCH 审计');
  assert.equal(audit.records[0].action, 'llm-agent-api');
  assert.equal(audit.records[0].result, 'success');
});

test('TOOLS：包含 call_api 与 platform_api_catalog', () => {
  const names = TOOLS.map((t) => t.function.name);
  assert.ok(names.includes('call_api'));
  assert.ok(names.includes('platform_api_catalog'));
});

/* ---------------- 技能记忆库 ---------------- */

function makeSkillEngine(overrides = {}) {
  const skills = [
    { id: 'sk1', name: '磁盘排查', description: '磁盘占用排查', keywords: ['磁盘', '清理'], steps: [{ tool: 'agent_exec', args: { command: 'df -h' } }], use_count: 0, success_count: 0, enabled: true },
    { id: 'sk2', name: '离线排查', description: '离线主机排查', keywords: ['离线'], steps: [], use_count: 0, success_count: 0, enabled: true }
  ];
  const saved = [];
  const used = [];
  return {
    skills, saved, used,
    search: (q, limit) => require('../llm-skills.js').searchSkills(skills, q, limit),
    extractSteps: (steps) => require('../llm-skills.js').extractSteps(steps),
    guessKeywords: (q) => require('../llm-skills.js').guessKeywords(q),
    save: async (rec) => { const item = { id: 'sk_new', use_count: 0, success_count: 0, enabled: true, ...rec }; saved.push(item); skills.unshift(item); return item; },
    update: async (id, patch) => { const s = skills.find((x) => x.id === id); if (!s) return null; Object.assign(s, patch); return s; },
    markUsed: async (id, success) => { const s = skills.find((x) => x.id === id); if (!s) return null; s.use_count++; if (success) s.success_count++; used.push({ id, success }); return s; },
    ...overrides
  };
}

test('Agent：search_skills 检索到历史技能', async () => {
  const db = makeDb();
  const hubs = makeStubHubs();
  const engine = makeSkillEngine();
  const r = await runAgent({
    db: () => db, agentHub: hubs.agentHub, sshHub: hubs.sshHub,
    log: makeLog(), audit: makeAudit(), persist: () => {},
    skillEngine: engine,
    llm: stubForTools([{ name: 'search_skills', args: { query: '磁盘清理' } }], '找到磁盘技能'),
    provider: { name: 'stub', api_key_encrypted: '', base_url: 'x', model: 'm', temperature: 0.7, timeout_sec: 10 },
    question: '磁盘清理', actor: 'admin', actorName: '管理员'
  });
  assert.equal(r.steps[0].tool, 'search_skills');
  assert.match(String(r.steps[0].result), /磁盘排查/);
});

test('Agent：save_skill 把执行轨迹沉淀为技能', async () => {
  const db = makeDb();
  const hubs = makeStubHubs();
  const engine = makeSkillEngine();
  const r = await runAgent({
    db: () => db, agentHub: hubs.agentHub, sshHub: hubs.sshHub,
    log: makeLog(), audit: makeAudit(), persist: () => {},
    skillEngine: engine,
    llm: stubForTools([
      { name: 'agent_exec', args: { agent_id: 'agent-1', command: 'df -h' } },
      { name: 'save_skill', args: { name: 'MySQL 慢查询排查', keywords: ['mysql', '慢查询'] } }
    ], '已保存技能'),
    provider: { name: 'stub', api_key_encrypted: '', base_url: 'x', model: 'm', temperature: 0.7, timeout_sec: 10 },
    question: '排查慢查询', actor: 'admin', actorName: '管理员'
  });
  assert.equal(engine.saved.length, 1);
  assert.equal(engine.saved[0].name, 'MySQL 慢查询排查');
  assert.deepEqual(engine.saved[0].keywords, ['mysql', '慢查询']);
  assert.ok(engine.saved[0].steps.length >= 1, '步骤取自本次执行轨迹');
  assert.equal(engine.saved[0].steps[0].tool, 'agent_exec');
});

test('Agent：命中技能时自动统计使用与成功率', async () => {
  const db = makeDb();
  const hubs = makeStubHubs();
  const engine = makeSkillEngine();
  const r = await runAgent({
    db: () => db, agentHub: hubs.agentHub, sshHub: hubs.sshHub,
    log: makeLog(), audit: makeAudit(), persist: () => {},
    skillEngine: engine,
    llm: stubForTools([], '已按技能执行'),
    provider: { name: 'stub', api_key_encrypted: '', base_url: 'x', model: 'm', temperature: 0.7, timeout_sec: 10 },
    question: '帮我清理磁盘空间', actor: 'admin', actorName: '管理员'
  });
  assert.equal(engine.used.length, 1, '命中技能被记录使用');
  assert.equal(engine.used[0].id, 'sk1');
  assert.equal(engine.used[0].success, true, '任务成功计成功');
  assert.equal(r.skills.length, 1);
  assert.equal(r.skills[0].use_count, 1);
});

test('Agent：命中技能时注入提示词', async () => {
  const db = makeDb();
  const hubs = makeStubHubs();
  const engine = makeSkillEngine();
  let systemPrompt = '';
  const llmStub = {
    chatMessage: async (provider, messages) => { systemPrompt = messages[0].content; return { content: '好', tool_calls: null, finish_reason: 'stop' }; }
  };
  await runAgent({
    db: () => db, agentHub: hubs.agentHub, sshHub: hubs.sshHub,
    log: makeLog(), audit: makeAudit(), persist: () => {},
    skillEngine: engine,
    llm: llmStub,
    provider: { name: 'stub', api_key_encrypted: '', base_url: 'x', model: 'm', temperature: 0.7, timeout_sec: 10 },
    question: '磁盘空间清理', actor: 'admin', actorName: '管理员'
  });
  assert.match(systemPrompt, /历史沉淀的运维技能/, '提示词包含技能段');
  assert.match(systemPrompt, /磁盘排查/, '提示词包含命中技能名');
});

test('TOOLS：包含技能相关工具', () => {
  const names = TOOLS.map((t) => t.function.name);
  assert.ok(names.includes('search_skills'));
  assert.ok(names.includes('save_skill'));
  assert.ok(names.includes('update_skill'));
});
