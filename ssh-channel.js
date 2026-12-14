'use strict';
/**
 * ssh-channel.js — 把 SSH 进程 stdin/stdout 映射到 WebSocket 通道
 *
 * 帧格式：首字节 = 通道号，后续 = UTF-8 负载
 *   0 = shell stdin（浏览器 → ssh）
 *   1 = shell stdout（ssh → 浏览器）
 *   2 = stderr
 *   4 = 控制（resize 等，JSON）
 *   25 = 连接已建立（服务端 → 浏览器）
 *   26 = 会话结束
 *   27 = 通道异常
 *
 * openSSHChannel({executable, args, user, host, env, log}) → {ee, send, close, proc}
 *   ee 派发 'ready' | 'data' ({channel,payload}) | 'close' ({code,signal}) | 'error' (Error)
 */
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');

function openSSHChannel(opts) {
  const { executable = 'ssh', args = [], user, host, env = process.env, log } = opts;
  const ee = new EventEmitter();
  let closed = false;
  const child = spawn(executable, args, {
    windowsHide: true, shell: false,
    env: { ...env, SSH_ASKPASS: '', DISPLAY: ':0' }
  });
  const closeAll = (code, signal) => {
    if (closed) return; closed = true;
    try { child.stdin.end(); } catch { /* 忽略 */ }
    try { child.kill(); } catch { /* 忽略 */ }
    setImmediate(() => ee.emit('close', { code, signal }));
  };
  child.on('error', (e) => { closeAll(null, null); ee.emit('error', e); });
  child.on('close', (code, signal) => { closeAll(code, signal); });
  child.stdout.on('data', (d) => ee.emit('data', { channel: 1, payload: Buffer.from(d) }));
  child.stderr.on('data', (d) => ee.emit('data', { channel: 2, payload: Buffer.from(d) }));
  // 进程启动后立即通知上层（用 setImmediate 让调用方有机会先注册监听）
  setImmediate(() => ee.emit('ready'));
  log && log('ssh', `SSH 通道已启动 ${executable} ${args.join(' ')}（${user}@${host}）`);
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
