'use strict';
/**
 * agent-hub.js — Agent 接入与节点管控中心
 *
 * 职责：
 *   - Agent 注册与心跳（WebSocket 长连接，带 Token 鉴权）
 *   - 任务下发与结果回传（执行命令、管理 kuboard 资源）
 *   - 探测结果暂存 → 由用户在界面上确认是否接入为正式主机
 *
 * 协议（WebSocket 子协议 gx-agent.v1，JSON 文本帧）：
 *   Agent → 平台  {type:'hello', agentId, hostname, os, arch, version, token}
 *                {type:'heartbeat', metrics:{cpu,memory,disk,load,uptime}, kubelet:{...}, kuboard:{...}}
 *                {type:'task-result', taskId, ok, stdout, stderr, exitCode, data}
 *   平台 → Agent  {type:'welcome', agentId, heartbeatInterval}
 *                {type:'task', taskId, action, payload}
 *                {type:'ping'}
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/** 任务类型 */
const TASK_ACTIONS = {
  'exec': '执行命令',
  'kuboard-list': '列出 kuboard 资源',
  'kuboard-get': '读取 kuboard 资源详情',
  'kuboard-apply': '创建/更新 kuboard 资源',
  'kuboard-delete': '删除 kuboard 资源',
  'kuboard-logs': '读取 kuboard 资源日志',
  'system-info': '采集系统信息'
};

function createAgentHub({ DATA_DIR, env, log }) {
  const AGENT_FILE = path.join(DATA_DIR, 'agents.json');
  const TOKEN = String(env.AGENT_TOKEN || '');

  /* ---------- 持久化：已确认接入的主机 ---------- */
  const readFile = () => {
    try { const d = JSON.parse(fs.readFileSync(AGENT_FILE, 'utf8')); return { agents: d.agents || [], pending: d.pending || [] }; }
    catch { return { agents: [], pending: [] }; }
  };
  const writeFile = (d) => {
    try {
      fs.mkdirSync(path.dirname(AGENT_FILE), { recursive: true });
      fs.writeFileSync(AGENT_FILE, JSON.stringify(d, null, 2), 'utf8');
      try { fs.chmodSync(AGENT_FILE, 0o600); } catch { /* Windows 忽略 */ }
    } catch { /* 忽略 */ }
  };

  /** 在线连接表：agentId → { conn, agent, connectedAt, lastSeen, meta } */
  const connections = new Map();
  /** 任务表：taskId → { resolve, reject, agentId, createdAt, timer } */
  const tasks = new Map();
  const HEARTBEAT_TIMEOUT = 90000;
  const TASK_TIMEOUT = 120000;

  function agentTokenOk(token) {
    if (!TOKEN) return false;
    const a = Buffer.from(String(token || ''));
    const b = Buffer.from(TOKEN);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  const hub = {
    TASK_ACTIONS,
    file: AGENT_FILE,
    tokenConfigured: () => !!TOKEN,
    tokenOk: agentTokenOk,

    /** 已确认接入的 Agent */
    listAgents: () => readFile().agents.map((a) => ({
      ...a,
      online: connections.has(a.agentId),
      lastSeenAt: connections.get(a.agentId)?.lastSeen || a.lastSeenAt || ''
    })),

    /** 待确认（探测到但用户未接入） */
    listPending: () => {
      const d = readFile();
      const seen = new Set();
      const out = [];
      for (const c of connections.values()) {
        if (!c.discovered) continue;
        if (seen.has(c.agentId)) continue;
        seen.add(c.agentId);
        out.push({ ...c.meta, agentId: c.agentId, online: true, lastSeenAt: c.lastSeen, discoveredAt: c.discoveredAt });
      }
      // 离线但未确认的探测记录
      for (const p of d.pending) {
        if (seen.has(p.agentId)) continue;
        out.push({ ...p, online: false });
      }
      return out;
    },

    /** 用户确认接入：把 Agent 登记为正式主机 */
    accept: (agentId, options = {}) => {
      const conn = connections.get(agentId);
      const meta = conn ? conn.meta : (readFile().pending.find((p) => p.agentId === agentId) || null);
      if (!meta) throw new Error('Agent 不存在或已离线');
      const d = readFile();
      d.pending = d.pending.filter((p) => p.agentId !== agentId);
      const rec = {
        agentId,
        name: clean(options.name) || meta.hostname || agentId,
        ip: clean(options.ip) || meta.ip || '',
        group: clean(options.group) || 'Agent 节点',
        os: meta.os || '', arch: meta.arch || '', version: meta.version || '',
        acceptedAt: new Date().toISOString(),
        lastSeenAt: conn ? conn.lastSeen : ''
      };
      d.agents = d.agents.filter((a) => a.agentId !== agentId);
      d.agents.push(rec);
      writeFile(d);
      if (conn) { conn.accepted = true; conn.discovered = false; }
      log('agent', `确认接入 Agent 节点：${rec.name}（${rec.ip || agentId}）`);
      return rec;
    },

    /** 移除已接入的 Agent */
    remove: (agentId) => {
      const d = readFile();
      const before = d.agents.length;
      d.agents = d.agents.filter((a) => a.agentId !== agentId);
      writeFile(d);
      return d.agents.length !== before;
    },

    /** 下发任务并等待结果 */
    dispatch: (agentId, action, payload = {}, timeoutMs = TASK_TIMEOUT) => {
      const conn = connections.get(agentId);
      if (!conn) return Promise.reject(new Error('Agent 不在线'));
      if (!TASK_ACTIONS[action]) return Promise.reject(new Error(`不支持的任务类型：${action}`));
      const taskId = `task_${crypto.randomBytes(8).toString('hex')}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          tasks.delete(taskId);
          reject(new Error('任务执行超时'));
        }, timeoutMs);
        tasks.set(taskId, { resolve, reject, agentId, createdAt: Date.now(), timer });
        const frame = JSON.stringify({ type: 'task', taskId, action, payload });
        try { conn.conn.send(frame); }
        catch (e) { clearTimeout(timer); tasks.delete(taskId); reject(new Error('下发任务失败：' + e.message)); }
      });
    },

    /** 处理 Agent 上报的消息 */
    handleMessage: (agentId, raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      const conn = connections.get(agentId);
      if (!conn) return;
      conn.lastSeen = Date.now();
      if (msg.type === 'hello') {
        conn.meta = {
          agentId: msg.agentId || agentId,
          hostname: clean(msg.hostname) || agentId,
          ip: clean(msg.ip) || '',
          os: clean(msg.os) || '', arch: clean(msg.arch) || '',
          version: clean(msg.version) || '',
          kubelet: msg.kubelet || null,
          kuboard: msg.kuboard || null
        };
        conn.discovered = true;
        conn.discoveredAt = conn.discoveredAt || Date.now();
        // 记录到待确认列表（离线时也能看到）
        const d = readFile();
        d.pending = d.pending.filter((p) => p.agentId !== conn.meta.agentId);
        d.pending.push({ ...conn.meta, agentId: conn.meta.agentId, discoveredAt: conn.discoveredAt });
        writeFile(d);
        log('agent', `Agent 上线：${conn.meta.hostname}（${conn.meta.os || '未知系统'}）`);
        return;
      }
      if (msg.type === 'heartbeat') {
        conn.meta = { ...conn.meta, ...(msg.metrics ? { metrics: msg.metrics } : {}), ...(msg.kubelet ? { kubelet: msg.kubelet } : {}), ...(msg.kuboard ? { kuboard: msg.kuboard } : {}) };
        const d = readFile();
        const p = d.pending.find((x) => x.agentId === conn.meta.agentId);
        if (p) { p.lastSeenAt = conn.lastSeen; p.metrics = msg.metrics || p.metrics; writeFile(d); }
        const a = d.agents.find((x) => x.agentId === conn.meta.agentId);
        if (a) { a.lastSeenAt = conn.lastSeen; a.metrics = msg.metrics || a.metrics; writeFile(d); }
        return;
      }
      if (msg.type === 'task-result') {
        const t = tasks.get(msg.taskId);
        if (!t) return;
        clearTimeout(t.timer);
        tasks.delete(msg.taskId);
        t.resolve({ ok: msg.ok !== false, stdout: msg.stdout || '', stderr: msg.stderr || '', exitCode: msg.exitCode ?? 0, data: msg.data || null });
      }
    },

    /** 注册连接（由 WebSocket 升级时调用） */
    register: (agentId, conn, meta = {}) => {
      const existing = connections.get(agentId);
      if (existing) { try { existing.conn.close(); } catch { /* 忽略 */ } }
      const rec = {
        conn, agentId, meta: { agentId, hostname: agentId, ...meta },
        connectedAt: Date.now(), lastSeen: Date.now(), discovered: true, discoveredAt: Date.now(), accepted: false
      };
      connections.set(agentId, rec);
      // 已接入的 Agent 保持接入状态
      const d = readFile();
      const a = d.agents.find((x) => x.agentId === agentId);
      if (a) { rec.accepted = true; rec.discovered = false; rec.meta = { ...rec.meta, ...a }; }
      return rec;
    },

    unregister: (agentId) => {
      const c = connections.get(agentId);
      connections.delete(agentId);
      if (c) {
        // 取消该 Agent 尚未完成的任务
        for (const [taskId, t] of tasks) {
          if (t.agentId !== agentId) continue;
          clearTimeout(t.timer);
          tasks.delete(taskId);
          t.reject(new Error('Agent 断开连接'));
        }
      }
    },

    /** 清理超时的连接 */
    sweep: () => {
      const now = Date.now();
      for (const [agentId, c] of connections) {
        if (now - c.lastSeen > HEARTBEAT_TIMEOUT) {
          log('agent', `Agent 心跳超时，断开连接：${c.meta.hostname || agentId}`);
          try { c.conn.close(); } catch { /* 忽略 */ }
          this.unregister(agentId);
        }
      }
    },

    stats: () => ({
      online: connections.size,
      total: readFile().agents.length,
      pending: hub.listPending().length,
      runningTasks: tasks.size
    }),

    /** 读取某个 Agent 的实时信息 */
    info: (agentId) => {
      const c = connections.get(agentId);
      const d = readFile();
      const saved = d.agents.find((a) => a.agentId === agentId) || d.pending.find((p) => p.agentId === agentId);
      if (!c && !saved) return null;
      return {
        agentId,
        online: !!c,
        meta: c ? c.meta : saved,
        lastSeenAt: c ? c.lastSeen : (saved && saved.lastSeenAt) || ''
      };
    }
  };

  const clean = (v, n = 120) => String(v === undefined || v === null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n);
  return hub;
}

module.exports = { createAgentHub, TASK_ACTIONS };
