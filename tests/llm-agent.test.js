'use strict';
/**
 * llm-agent.test.js — 运维 Agent：工具定义、工具执行器、调用循环（stub LLM，不联网）
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { runAgent, TOOLS, BLOCKED } = require('../llm-agent.js');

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
