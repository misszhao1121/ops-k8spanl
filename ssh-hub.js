'use strict';
/**
 * ssh-hub.js — 服务器 SSH 终端与文件管理通道
 *
 * 职责：
 *   - WebSocket 升级（/api/ssh/ws?serverId=<id>&ticket=<一次性票据>）
 *   - 用系统 ssh/sftp 客户端连接目标主机（零第三方依赖）
 *   - 文件树枚举、上传、下载、mkdir
 *
 * 安全：
 *   - 票据一次性、5 分钟过期、单次使用
 *   - 只允许已配置 SSH 凭据的主机（私钥由服务端保管，不暴露给前端）
 *   - 命令执行有超时与输出截断
 *   - 临时私钥在使用后立即删除
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { openSSHChannel } = require('./ssh-channel');

function createSSHHub({ DATA_DIR, db, env, log }) {
  const TICKETS = new Map();
  const SESSIONS = new Map();
  const TICKET_TTL = 5 * 60 * 1000;
  const SESSION_TIMEOUT = 10 * 60 * 1000;

  function clean(v, n = 255) {
    return String(v === undefined || v === null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n);
  }

  /** 生成一次性票据 */
  function issueTicket(serverId, userId) {
    const ticket = crypto.randomBytes(24).toString('base64url');
    TICKETS.set(ticket, { serverId, userId, createdAt: Date.now() });
    if (TICKETS.size > 1000) {
      const now = Date.now();
      for (const [t, v] of TICKETS) if (now - v.createdAt > TICKET_TTL) TICKETS.delete(t);
    }
    return ticket;
  }

  function consumeTicket(ticket) {
    const t = TICKETS.get(ticket);
    if (!t) return null;
    if (Date.now() - t.createdAt > TICKET_TTL) { TICKETS.delete(ticket); return null; }
    TICKETS.delete(ticket);
    return t;
  }

  /** 读取某台主机的 SSH 凭据（仅服务端可见） */
  function readServerSSH(serverId) {
    const servers = (typeof db === 'function' ? db() : db) || {};
    const srvs = (servers.servers && Array.isArray(servers.servers)) ? servers.servers : (Array.isArray(servers) ? servers : []);
    let s = srvs.find((x) => x.id === serverId);
    if (!s) {
      const serversFile = path.join(DATA_DIR, 'servers.json');
      try {
        const d = JSON.parse(fs.readFileSync(serversFile, 'utf8'));
        const arr = Array.isArray(d.servers) ? d.servers : (Array.isArray(d) ? d : []);
        s = arr.find((x) => x.id === serverId);
      } catch { return null; }
    }
    if (!s) return null;
    const collect = s.collect || {};
    if (collect.mode !== 'ssh') return null;
    const ssh = collect.ssh || {};
    return {
      host: clean(ssh.host) || clean(s.ip),
      port: Number(ssh.port) || 22,
      user: clean(ssh.user) || 'root',
      password: ssh.password || '',
      keyId: ssh.keyId || '',
      keyPath: ssh.keyPath || ''
    };
  }

  /** 列出私钥（仅读 id/name，不含内容） */
  function listKeys() {
    const keysFile = path.join(DATA_DIR, 'ssh-keys.json');
    try {
      const d = JSON.parse(fs.readFileSync(keysFile, 'utf8'));
      return Array.isArray(d.keys) ? d.keys.map((k) => ({ id: k.id, name: k.name, type: k.type, bits: k.bits, fingerprint: k.fingerprint })) : [];
    } catch { return []; }
  }

  /** 读取私钥内容 */
  function readKeyContent(keyId) {
    const keysFile = path.join(DATA_DIR, 'ssh-keys.json');
    try {
      const d = JSON.parse(fs.readFileSync(keysFile, 'utf8'));
      const keys = Array.isArray(d.keys) ? d.keys : [];
      const k = keys.find((x) => x.id === keyId);
      if (!k) return null;
      const p = path.join(DATA_DIR, 'ssh-keys', k.filename || (k.id + '.pem'));
      return fs.readFileSync(p, 'utf8');
    } catch { return null; }
  }

  /** 构建 ssh 参数（含凭据） */
  function buildSSHArgs(cfg) {
    const args = ['-o', 'BatchMode=no', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
      '-o', 'UserKnownHostsFile=NUL', '-o', 'StrictHostKeyChecking=no', '-o', 'LogLevel=ERROR', '-T', '-p', String(cfg.port)];
    // 有密码时尝试 sshpass（若存在）；否则走私钥
    let keyFile = null;
    if (cfg.keyPath && fs.existsSync(cfg.keyPath)) keyFile = cfg.keyPath;
    else if (cfg.keyId) {
      const content = readKeyContent(cfg.keyId);
      if (content) {
        const tmp = path.join(DATA_DIR, '.ssh-tmp', crypto.createHash('sha256').update(cfg.keyId).digest('hex') + '.pem');
        fs.mkdirSync(path.dirname(tmp), { recursive: true });
        fs.writeFileSync(tmp, content, { mode: 0o600 });
        keyFile = tmp;
      }
    }
    if (keyFile) args.push('-i', keyFile);
    return { args, keyFile, user: cfg.user, host: cfg.host };
  }

  /** 清理临时私钥 */
  function cleanupKey(keyFile) {
    if (keyFile && keyFile.startsWith(DATA_DIR)) { try { fs.unlinkSync(keyFile); } catch { /* 忽略 */ } }
  }

  const hub = {
    issueTicket,
    consumeTicket,
    readServerSSH,
    listKeys,
    buildSSHArgs,   // 仅测试用，不通过 API 暴露

    /** 建立 SSH 会话（返回 {sessionId, error}） */
    openSession(serverId, userId) {
      const cfg = this.readServerSSH(serverId);
      if (!cfg) return { error: '该主机未配置 SSH 凭据，或主机不存在' };
      const { args, keyFile, user, host } = buildSSHArgs(cfg);
      return { sessionId: 'ssh_' + crypto.randomBytes(8).toString('hex'), cfg, args, keyFile, user, host };
    },

    closeSession(sessionId) {
      const s = SESSIONS.get(sessionId);
      if (s) {
        try { if (s.channel) s.channel.close(); } catch { /* 忽略 */ }
        cleanupKey(s.keyFile);
        SESSIONS.delete(sessionId);
      }
    },

    /** 处理 WebSocket 升级（返回 Promise<boolean>，可链式 .catch） */
    async handleUpgrade(req, socket) {
      const url = new URL(req.url, 'http://x');
      if (url.pathname !== '/api/ssh/ws') return false;
      const ticket = url.searchParams.get('ticket');
      const serverId = clean(url.searchParams.get('serverId'), 64);
      const t = this.consumeTicket(ticket);
      if (!t || t.serverId !== serverId) {
        try { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); socket.end(); } catch { /* 忽略 */ }
        return true;
      }
      const sess = this.openSession(serverId, t.userId);
      if (sess.error) {
        try { socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); socket.end(); } catch { /* 忽略 */ }
        log('ssh', `SSH 连接被拒（${serverId}）：${sess.error}`);
        return true;
      }
      SESSIONS.set(sess.sessionId, { ...sess, connectedAt: Date.now() });
      log('ssh', `SSH 会话建立：${sess.user}@${sess.host}:${sess.cfg.port}（serverId ${serverId}）`);

      // 建立 SSH 通道
      const ch = openSSHChannel({ executable: 'ssh', args: sess.args, user: sess.user, host: sess.host, log });
      sess.channel = ch;

      // WebSocket 二进制帧：首字节 = 通道号
      socket.on('data', (buf) => {
        if (!buf || buf.length < 1) return;
        const channel = buf[0];
        const payload = buf.length > 1 ? buf.subarray(1) : Buffer.alloc(0);
        try { ch.send(channel, payload); } catch { /* 忽略 */ }
      });
      socket.on('close', () => { ch.close(); });
      socket.on('error', () => { ch.close(); });

      // 通道数据回推给浏览器
      ch.ee.on('data', ({ channel, payload }) => {
        const frame = Buffer.alloc(payload.length + 1);
        frame[0] = channel; frame.set(payload, 1);
        try { socket.write(frame); } catch { ch.close(); }
      });
      ch.ee.on('ready', () => {
        socket.write(Buffer.from([0x19]));   // 帧 25 = 连接已建立（前端识别）
      });
      ch.ee.on('close', ({ code, signal }) => {
        log('ssh', `SSH 会话结束（${sess.sessionId}）code=${code} signal=${signal}`);
        cleanupKey(sess.keyFile);
        SESSIONS.delete(sess.sessionId);
        try { socket.write(Buffer.from([0x1a])); } catch { /* 忽略 */ }   // 帧 26 = 会话结束
        try { socket.end(); } catch { /* 忽略 */ }
      });
      ch.ee.on('error', (e) => {
        log('ssh', `SSH 通道异常（${sess.sessionId}）：${e.message}`);
        try { socket.write(Buffer.from([0x1b])); } catch { /* 忽略 */ }   // 帧 27 = 错误
        try { socket.end(); } catch { /* 忽略 */ }
      });

      return true;
    },

    /** 文件树枚举 */
    listFiles(serverId, remotePath) {
      const cfg = this.readServerSSH(serverId);
      if (!cfg) return Promise.resolve({ error: '该主机未配置 SSH 凭据' });
      const { args, keyFile } = buildSSHArgs(cfg);
      const cmd = `cd ${remotePath} && ls -la`;
      return new Promise((resolve) => {
        const child = spawn('ssh', [...args, `${cfg.user}@${cfg.host}`, cmd], { timeout: 15000, shell: false });
        let out = '', err = '';
        child.stdout.on('data', (d) => out += d.toString('utf8'));
        child.stderr.on('data', (d) => err += d.toString('utf8'));
        child.on('close', (code) => {
          cleanupKey(keyFile);
          if (code !== 0) return resolve({ error: err.trim() || `退出码 ${code}` });
          resolve({ files: parseLS(out) });
        });
        child.on('error', (e) => { cleanupKey(keyFile); resolve({ error: e.message }); });
      });
    },

    /** 下载文件（返回 {path, size, filename}，流式写到临时文件供前端拉取） */
    downloadFile(serverId, remotePath) {
      const cfg = this.readServerSSH(serverId);
      if (!cfg) return Promise.reject(new Error('该主机未配置 SSH 凭据'));
      const { args, keyFile } = buildSSHArgs(cfg);
      const tmpDir = path.join(DATA_DIR, 'ssh-downloads');
      fs.mkdirSync(tmpDir, { recursive: true });
      const local = path.join(tmpDir, crypto.randomBytes(12).toString('hex') + path.basename(remotePath));
      return new Promise((resolve, reject) => {
        const child = spawn('scp', [...args, `${cfg.user}@${cfg.host}:${remotePath}`, local], { timeout: 120000, shell: false });
        let err = '';
        child.stderr.on('data', (d) => err += d.toString('utf8'));
        child.on('close', (code) => {
          cleanupKey(keyFile);
          if (code !== 0) { try { fs.unlinkSync(local); } catch { /* 忽略 */ } return reject(new Error(err.trim() || `scp 失败`)); }
          fs.stat(local, (e, st) => {
            if (e) { try { fs.unlinkSync(local); } catch { /* 忽略 */ } return reject(e); }
            resolve({ path: local, size: st.size, filename: path.basename(remotePath) });
          });
        });
        child.on('error', (e) => { cleanupKey(keyFile); try { fs.unlinkSync(local); } catch { /* 忽略 */ } reject(e); });
      });
    },

    /** 上传文件（本地文件 → 远程路径） */
    uploadFile(serverId, localPath, remotePath) {
      const cfg = this.readServerSSH(serverId);
      if (!cfg) return Promise.reject(new Error('该主机未配置 SSH 凭据'));
      const { args, keyFile } = buildSSHArgs(cfg);
      return new Promise((resolve, reject) => {
        const child = spawn('scp', [...args, localPath, `${cfg.user}@${cfg.host}:${remotePath}`], { timeout: 120000, shell: false });
        let err = '';
        child.stderr.on('data', (d) => err += d.toString('utf8'));
        child.on('close', (code) => {
          cleanupKey(keyFile);
          if (code !== 0) return reject(new Error(err.trim() || `scp 上传失败`));
          resolve({ ok: true });
        });
        child.on('error', (e) => { cleanupKey(keyFile); reject(e); });
      });
    },

    /** 创建远程目录 */
    mkdir(serverId, dir) {
      const cfg = this.readServerSSH(serverId);
      if (!cfg) return Promise.reject(new Error('该主机未配置 SSH 凭据'));
      const { args, keyFile } = buildSSHArgs(cfg);
      return new Promise((resolve, reject) => {
        const child = spawn('ssh', [...args, `${cfg.user}@${cfg.host}`, 'mkdir', '-p', dir], { timeout: 15000, shell: false });
        let err = '';
        child.stderr.on('data', (d) => err += d.toString('utf8'));
        child.on('close', (code) => {
          cleanupKey(keyFile);
          if (code !== 0) return reject(new Error(err.trim() || `mkdir 失败`));
          resolve({ ok: true });
        });
        child.on('error', (e) => { cleanupKey(keyFile); reject(e); });
      });
    },

    /**
     * 在远程主机执行一条命令（一次性，非交互）。
     * 返回 { code, stdout, stderr }，不抛错（除非凭据缺失/进程失败）。
     * 命令过长、超时、输出超限都有保护。
     */
    execCommand(serverId, command, timeoutMs = 30000) {
      const cfg = this.readServerSSH(serverId);
      if (!cfg) return Promise.reject(new Error('该主机未配置 SSH 凭据，无法执行命令'));
      if (String(command || '').length > 2000) return Promise.reject(new Error('命令过长（上限 2000 字符）'));
      const { args, keyFile } = buildSSHArgs(cfg);
      return new Promise((resolve, reject) => {
        const child = spawn('ssh', [...args, `${cfg.user}@${cfg.host}`, String(command)], { timeout: Math.min(Math.max(timeoutMs, 5000), 60000), shell: false });
        let out = '', err = '';
        child.stdout.on('data', (d) => { if (out.length < 8192) out += d.toString('utf8'); });
        child.stderr.on('data', (d) => { if (err.length < 4096) err += d.toString('utf8'); });
        const onClose = (code) => { cleanupKey(keyFile); resolve({ code, stdout: out.slice(0, 8192), stderr: err.slice(0, 4096) }); };
        child.on('close', onClose);
        child.on('error', (e) => { cleanupKey(keyFile); reject(e); });
      });
    },

    stats: () => ({ tickets: TICKETS.size, sessions: SESSIONS.size })
  };

  return hub;
}

/** 解析 ls -la 输出 */
function parseLS(text) {
  const lines = text.split('\n').filter((l) => l.trim());
  return lines.map((l) => {
    const m = /^([dl-][rwxst-]{9})\s+(\d+)\s+(\S+)\s+(\S+)\s+(\d+)\s+(\S+\s+\d{1,2}\s+\d{2}:\d{2})\s+(.+)$/.exec(l);
    if (!m) return { name: l.trim(), type: 'unknown', size: 0 };
    const isDir = m[1][0] === 'd';
    const parts = m[6].split(/\s+/);
    const name = m[7] || parts.pop() || '';
    return {
      name, type: isDir ? 'dir' : 'file', mode: m[1], links: Number(m[2]), owner: m[3], group: m[4],
      size: Number(m[5]), mtime: parts.join(' ')
    };
  });
}

module.exports = { createSSHHub, parseLS };
