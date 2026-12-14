'use strict';
/**
 * 测试辅助：最小 WebSocket 客户端（用于模拟 Agent 连接平台）
 */
const http = require('node:http');
const crypto = require('node:crypto');

/**
 * 连接平台 Agent 通道
 * @returns {Promise<{send,close,onMessage,on}>} 连接对象
 */
function connectAgent(base, token, agentId, opts = {}) {
  const u = new URL(base);
  const key = crypto.randomBytes(16).toString('base64');
  const headers = {
    Connection: 'Upgrade', Upgrade: 'websocket',
    'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Protocol': 'gx-agent.v1',
    'User-Agent': 'GuanXing-Agent-Test/1.0'
  };
  const path = `/api/agent/ws?token=${encodeURIComponent(token)}&agentId=${encodeURIComponent(agentId)}`;
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: u.hostname, port: u.port || 80, path, headers, timeout: 10000 }, (res) => {
      let body = '';
      res.on('data', (c) => body += c);
      res.on('end', () => reject(new Error(`握手失败：HTTP ${res.statusCode} ${body.slice(0, 120)}`)));
    });
    req.on('upgrade', (res, socket) => {
      socket.setNoDelay(true);
      const handlers = { message: [] };
      let buf = Buffer.alloc(0);

      const send = (obj) => {
        const payload = Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8');
        const mask = crypto.randomBytes(4);
        const len = payload.length;
        let header;
        if (len < 126) header = Buffer.from([0x81, 0x80 | len]);
        else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 0xfe; header.writeUInt16BE(len, 2); }
        else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 0xff; header.writeBigUInt64BE(BigInt(len), 2); }
        const masked = Buffer.alloc(len);
        for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
        socket.write(Buffer.concat([header, mask, masked]));
      };

      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (true) {
          if (buf.length < 2) return;
          const b0 = buf[0], b1 = buf[1];
          const opcode = b0 & 0x0f;
          let len = b1 & 0x7f;
          let offset = 2;
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4; }
          else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); offset = 10; }
          const masked = (b1 & 0x80) === 0x80;
          let mask = null;
          if (masked) { if (buf.length < offset + 4) return; mask = buf.subarray(offset, offset + 4); offset += 4; }
          if (buf.length < offset + len) return;
          let payload = buf.subarray(offset, offset + len);
          if (mask) { const out = Buffer.alloc(len); for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i % 4]; payload = out; }
          buf = buf.subarray(offset + len);
          if (opcode === 0x8) { try { socket.end(); } catch { /* 忽略 */ } return; }
          if (opcode === 0x1 || opcode === 0x2) {
            const text = payload.toString('utf8');
            for (const fn of handlers.message) { try { fn(text); } catch { /* 忽略 */ } }
          }
        }
      });

      // 上报 hello
      send({
        type: 'hello', agentId, hostname: opts.hostname || 'live-host', ip: opts.ip || '10.0.0.9',
        os: opts.os || 'Linux', arch: opts.arch || 'x64', version: '1.0.0',
        kubelet: { healthy: true, endpoint: 'https://127.0.0.1:10250' }
      });

      // 自动响应任务（模拟真实 Agent 的行为）
      handlers.message.push((text) => {
        let msg; try { msg = JSON.parse(text); } catch { return; }
        if (msg.type !== 'task') return;
        if (opts.onTask) { opts.onTask(msg, send); return; }
        // 默认：执行 echo 形式的命令
        const cmd = String((msg.payload && msg.payload.command) || '').trim();
        const out = cmd.startsWith('echo ') ? cmd.slice(5) + '\n' : '';
        send({ type: 'task-result', taskId: msg.taskId, ok: true, stdout: out, stderr: '', exitCode: 0 });
      });

      resolve({
        send,
        onMessage: (fn) => handlers.message.push(fn),
        close: () => { try { socket.end(); } catch { /* 忽略 */ } },
        socket
      });
    });
    req.on('error', (e) => reject(e));
    req.on('timeout', () => { req.destroy(new Error('连接超时')); });
    req.end();
  });
}

module.exports = { connectAgent };
