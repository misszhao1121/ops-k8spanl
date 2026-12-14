'use strict';
/**
 * ssh-channel.js — 把 SSH 进程 stdin/stdout 映射到 WebSocket 通道
 *
 * 帧格式：首字节 = 通道号，后续 = UTF-8 负载
 *   0 = shell stdin（浏览器 → ssh）
 *   1 = shell stdout（ssh → 浏览器）
 *   2 = stderr
 *   4 = 控制（resize 等，JSON）
 *   9 = 关闭（空负载）
 *
 * 返回 EventEmitter，派发：
 *   'ready'   — ssh 进程已启动
 *   'data'    — {channel, payload}
 *   'close'   — {code, signal}
 *   'error'   — Error
 */
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');

function openSSHChannel(args, user, host, log) {
  const ee = new EventEmitter();
  let closed = false;
  const child = spawn('ssh', args, {
    windowsHide: true, shell: false,
    env: { ...process.env, SSH_ASKPASS: '', DISPLAY: ':0' }
  });
  const closeAll = (code, signal) => {
    if (closed) return; closed = true;
    try { child.stdin.end(); } catch { /* 忽略 */ }
    try { child.kill(); } catch { /* 忽略 */ }
    ee.emit('close', { code, signal });
  };
  child.on('error', (e) => { closeAll(null, null); ee.emit('error', e); });
  child.on('close', (code, signal) => { closeAll(code, signal); });
  child.stdout.on('data', (d) => ee.emit('data', { channel: 1, payload: d }));
  child.stderr.on('data', (d) => ee.emit('data', { channel: 2, payload: d }));
  // 启动后立即通知前端连接已建立
  setImmediate(() => ee.emit('ready'));
  return {
    ee,
    send(channel, payload) {
      if (channel === 0 && !closed) {
        try { child.stdin.write(Buffer.isBuffer(payload) ? payload : String(payload)); } catch { /* 忽略 */ }
      }
    },
    close() { closeAll(null, null); },
    get proc() { return child; }
  };
}

module.exports = { openSSHChannel };
