'use strict';
/**
 * agent-ws.js — Agent WebSocket 通道（服务端侧）
 *
 * 连接路径：ws(s)://<host>/api/agent/ws?token=<AGENT_TOKEN>&agentId=<id>
 * 子协议：gx-agent.v1（纯 JSON 文本帧）
 */
const { wsAccept, wsReject } = require('./k8s-client');

/**
 * 处理 Agent 的 WebSocket 升级
 * @param {object} ctx { hub, env, log }
 * @returns {Promise<boolean>} 是否已处理
 */
function handleAgentUpgrade(ctx, req, socket) {
  const { hub, log } = ctx;
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { wsReject(socket, 400, 'Bad Request'); return Promise.resolve(true); }
  if (url.pathname !== '/api/agent/ws') return Promise.resolve(false);

  const token = url.searchParams.get('token') || '';
  const agentId = String(url.searchParams.get('agentId') || '').trim();
  if (!hub.tokenConfigured()) { wsReject(socket, 503, 'Agent Token not configured'); return Promise.resolve(true); }
  if (!hub.tokenOk(token)) { wsReject(socket, 401, 'Unauthorized'); return Promise.resolve(true); }
  if (!agentId || !/^[\w.-]{1,64}$/.test(agentId)) { wsReject(socket, 400, 'Bad agentId'); return Promise.resolve(true); }

  const conn = wsAccept(req, socket, ['gx-agent.v1']);
  if (!conn) return Promise.resolve(true);

  hub.register(agentId, conn, { hostname: agentId });
  safeSend(conn, JSON.stringify({ type: 'welcome', agentId, heartbeatInterval: 30000 }));

  // WsConn 以 'data' 事件派发（payload, opcode）
  conn.on('data', (payload, opcode) => {
    if (opcode !== 1 && opcode !== 2) return;   // 只处理文本帧
    const text = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload);
    try { hub.handleMessage(agentId, text); }
    catch (e) { log('agent', `处理 Agent 消息失败：${e.message}`); }
  });
  conn.on('close', () => { hub.unregister(agentId); });
  conn.on('error', (e) => { log('agent', `Agent 连接异常：${e.message}`); hub.unregister(agentId); });

  // 定期 ping，及时发现半开连接
  const pingTimer = setInterval(() => {
    safeSend(conn, JSON.stringify({ type: 'ping', at: Date.now() }));
  }, 30000);
  if (pingTimer.unref) pingTimer.unref();
  conn.on('close', () => clearInterval(pingTimer));

  return Promise.resolve(true);
}

/** 安全发送：socket 可能已关闭，不要抛异常。 */
function safeSend(conn, text) {
  try { conn.send(text); } catch { /* 忽略 */ }
}

module.exports = { handleAgentUpgrade };
