'use strict';
/**
const h = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

 * ssh-ui.js — 服务器 SSH 终端与文件管理
 *
 * 页面：
 *   ssh-terminal  服务器 SSH 终端（左侧文件树 + 右侧终端，支持上传/下载）
 */
const SSH = { state: { serverId: null, cwd: '/', uploading: false } };
window.SSH = SSH;

const sshApi = (path, method = 'GET', data) => api('/ssh' + path, method, data);

/* ============================ SSH 终端页 ============================ */
async function sshTerminalPage() {
  const id = SSH.state.serverId;
  if (!id) return `<div class="panel"><div class="empty">请先在服务器列表点击「SSH 终端」</div></div>`;

  const server = (store.servers.find((s) => String(s.id) === String(id)) || {});
  const collect = server.collect || {};
  const ssh = collect.ssh || {};

  return `<div class="toolbar"><div><div class="content-title">SSH 终端 · ${h(server.name || id)}</div>
      <div class="content-note">${h(server.ip || '')} · ${h(ssh.user || 'root')}@${h(ssh.host || server.ip || '')}:${h(ssh.port || 22)} · ${server.status === 'online' ? '<span class="green">在线</span>' : '<span class="red">离线</span>'}</div></div>
      <div class="toolbar-right"><button class="button" data-action="ssh-back">${I('refresh')} 返回服务器列表</button></div></div>
    <div class="grid-2" style="grid-template-columns:280px 1fr;gap:0">
      <section class="panel" style="border-right:1px solid #e2eaf5;border-radius:0;border-top-left-radius:12px;border-bottom-left-radius:12px;margin:0">
        <div class="panel-head"><div><div class="panel-title">文件</div><div class="panel-desc">${h(SSH.state.cwd)}</div></div></div>
        <div class="toolbar" style="padding:0 12px;margin-bottom:8px"><button class="button small" data-action="ssh-refresh">${I('refresh')}</button>
          <button class="button small" data-action="ssh-upload"><input type="file" id="ssh-upload-input" style="display:none" multiple/>${I('plus')} 上传</button>
          <button class="button small" data-action="ssh-mkdir">新建目录</button></div>
        <div id="ssh-file-tree" class="file-tree">${await fileTreeHTML(id, SSH.state.cwd)}</div>
      </section>
      <section class="panel" style="margin:0;border-left:0;border-radius:0;border-top-right-radius:12px;border-bottom-right-radius:12px">
        <div class="panel-head"><div><div class="panel-title">终端</div><div class="panel-desc">等同于在主机上执行 shell，所有操作直接作用于该主机</div></div></div>
        <div class="k8s-term-bar"><span class="k8s-meta">${I('server')} ${h(server.name)}</span>
          <span class="k8s-term-status" id="ssh-term-status">正在建立连接…</span>
          <div class="inline-actions"><button class="button small" id="ssh-term-copy">${I('clipboard')} 复制画面</button><button class="button small" id="ssh-term-clear">清屏</button><button class="button small" id="ssh-term-fit">重新适配</button></div></div>
        <div class="k8s-term-host" id="ssh-term-host" aria-label="SSH 终端"></div>
        <div class="page-notice mt12">提示：输入 <code>exit</code> 退出会话；Ctrl+C 发送中断，选中文字后 Ctrl+C 为复制。</div>
      </section>
    </div>`;
}

async function fileTreeHTML(serverId, dir) {
  try {
    const r = await sshApi(`/files?serverId=${encodeURIComponent(serverId)}&dir=${encodeURIComponent(dir)}`);
    if (r.error) return `<div class="empty">${h(r.error)}</div>`;
    const entries = r.entries || r.files || [];
    const isDir = (f) => f.isDir === true || f.type === 'dir';
    const dirs = entries.filter(isDir).sort((a, b) => a.name.localeCompare(b.name));
    const files = entries.filter((f) => !isDir(f)).sort((a, b) => a.name.localeCompare(b.name));
    // 子目录一律生成绝对路径（dir === '/' 时拼上根），避免相对路径导致远端 ls 落在 home 下
    const joinPath = (base, name) => (base === '/' ? '/' + name : base + '/' + name);
    const up = dir === '/' ? '' : `<div class="file-item" data-action="ssh-cd" data-dir="${h(encodeDir(dir.replace(/\/+$/,'').split('/').slice(0,-1).join('/') || '/'))}"><span class="file-icon">${I('arrow')}</span><span class="file-name">..</span></div>`;
    return up + dirs.map((f) => `<div class="file-item" data-action="ssh-cd" data-dir="${h(encodeDir(joinPath(dir, f.name)))}"><span class="file-icon">${I('menu')}</span><span class="file-name">${h(f.name)}</span><span class="file-meta">${f.size}B</span></div>`).join('') +
      files.map((f) => `<div class="file-item" data-action="ssh-file" data-path="${h(encodePath(joinPath(dir, f.name)))}" data-size="${f.size}"><span class="file-icon">${I('list')}</span><span class="file-name">${h(f.name)}</span><span class="file-meta">${fmtSize(f.size)}</span>
        <div class="inline-actions"><button class="button small" data-action="ssh-download" data-path="${h(encodePath(joinPath(dir, f.name)))}">${I('download')}</button></div></div>`).join('') || '<div class="empty">空目录</div>';
  } catch (e) { return `<div class="empty">${h(e.message)}</div>`; }
}

function encodePath(p) { return encodeURIComponent(p); }
function encodeDir(d) { return encodeURIComponent(d); }
function fmtSize(n) {
  const u = ['B', 'KB', 'MB', 'GB']; let i = 0; let v = Number(n) || 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return i === 0 ? v + ' ' + u[0] : v.toFixed(1) + ' ' + u[i];
}

/* ============================ 交互 ============================ */
const sshClicks = {
  'ssh-terminal': (el) => { SSH.state.serverId = el.dataset.id; SSH.state.cwd = '/'; if (window.go) window.go('ssh-terminal'); else location.reload(); },
  'ssh-back': () => { SSH.state.serverId = ''; if (window.go) window.go('servers'); else location.reload(); },
  'ssh-refresh': async () => {
    const tree = document.getElementById('ssh-file-tree');
    if (tree) tree.innerHTML = '<div class="k8s-loading">正在读取…</div>';
    const html = await fileTreeHTML(SSH.state.serverId, SSH.state.cwd);
    if (tree) tree.innerHTML = html;
  },
  'ssh-cd': async (el) => {
    SSH.state.cwd = decodeURIComponent(el.dataset.dir);
    const tree = document.getElementById('ssh-file-tree');
    const desc = tree?.closest('section')?.querySelector('.panel-desc');
    if (desc) desc.textContent = SSH.state.cwd;
    if (tree) tree.innerHTML = await fileTreeHTML(SSH.state.serverId, SSH.state.cwd);
  },
  'ssh-mkdir': () => {
    modal('新建目录', `
      <form id="modal-form" class="form-stack">
        <div class="field"><label>目录路径</label><input class="input" name="dir" value="${h(SSH.state.cwd)}" required/></div>
        <div class="field"><label>名称</label><input class="input" name="name" required/></div>
        <div class="modal-footer"><button class="button" type="button" data-action="close-modal">取消</button>
          <button class="button primary" type="submit">${I('check')} 创建</button></div>
      </form>`, async (data) => {
      const remote = data.dir.endsWith('/') ? data.dir + data.name : data.dir + '/' + data.name;
      await sshApi('/mkdir', 'POST', { serverId: SSH.state.serverId, dir: remote });
      toast('目录已创建');
      SSH.state.cwd = remote;
      const tree = document.getElementById('ssh-file-tree');
      if (tree) tree.innerHTML = '<div class="k8s-loading">正在读取…</div>';
      fileTreeHTML(SSH.state.serverId, SSH.state.cwd).then((html) => { if (tree) tree.innerHTML = html; });
    }, 480);
  },
  'ssh-download': async (el) => {
    const path = decodeURIComponent(el.dataset.path);
    try {
      const r = await sshApi('/download', 'POST', { serverId: SSH.state.serverId, path });
      if (r.error) throw new Error(r.error);
      const a = document.createElement('a');
      a.href = r.blobUrl; a.download = r.filename; a.click();
      toast('下载已开始');
    } catch (e) { toast(e.message, true); }
  },
  'ssh-upload': () => { document.getElementById('ssh-upload-input').click(); },
  'ssh-file': (el) => {
    const path = decodeURIComponent(el.dataset.path);
    modal(`文件 · ${path}`, `
      <div class="detail-grid">
        <div><dt>路径</dt><dd>${h(path)}</dd></div>
        <div><dt>大小</dt><dd>${h(el.dataset.size)}</dd></div>
      </div>
      <div class="modal-footer"><button class="button" data-action="close-modal">关闭</button>
        <button class="button primary" data-action="ssh-download" data-path="${h(el.dataset.path)}">${I('download')} 下载</button></div>`, null, 480);
  }
};

SSH.clicks = sshClicks;

// 终端页渲染完成后自动建立连接（与 K8S.mount / REG.mount 同模式）
SSH.mount = (page) => { if (page === 'ssh-terminal' && SSH.state.serverId) openSSHTerminal(SSH.state.serverId); };

/* 上传文件处理 */
document.addEventListener('change', async (e) => {
  const input = e.target;
  if (input.id !== 'ssh-upload-input' || !input.files || !input.files.length) return;
  if (SSH.uploading) return;
  SSH.uploading = true;
  const tree = document.getElementById('ssh-file-tree');
  try {
    for (const file of input.files) {
      const remote = SSH.state.cwd.endsWith('/') ? SSH.state.cwd + file.name : SSH.state.cwd + '/' + file.name;
      const form = new FormData();
      form.append('serverId', SSH.state.serverId);
      form.append('dir', remote);
      form.append('file', file);
      const r = await api('/ssh/upload', 'POST', form);
      if (r.error) throw new Error(r.error);
      toast(`已上传 ${file.name}`);
    }
    if (tree) tree.innerHTML = await fileTreeHTML(SSH.state.serverId, SSH.state.cwd);
  } catch (err) {
    toast(err.message, true);
  } finally {
    SSH.uploading = false;
    input.value = '';
  }
});

/* 终端建立 */
/** 组装 v4 通道帧：首字节为通道号，其余为 UTF-8 负载。 */
function channelBytes(channel, text) {
  const body = new TextEncoder().encode(String(text));
  const out = new Uint8Array(body.length + 1);
  out[0] = channel; out.set(body, 1);
  return out;
}

async function openSSHTerminal(serverId) {
  const host = document.getElementById('ssh-term-host');
  const status = document.getElementById('ssh-term-status');
  if (!window.GxTerm) { status.textContent = '终端模块未加载'; return; }

  // 先获取一次性票据
  let ticket;
  try {
    const r = await sshApi('/ticket', 'POST', { serverId });
    if (!r.ticket) throw new Error(r.error || '获取票据失败');
    ticket = r.ticket;
  } catch (e) {
    status.textContent = e.message; status.classList.add('bad');
    return;
  }

  const term = window.GxTerm.create(host, { onSend() {}, onResize() {} });
  term.fit();
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/api/ssh/ws?serverId=${encodeURIComponent(serverId)}&ticket=${encodeURIComponent(ticket)}`);
  ws.binaryType = 'arraybuffer';

  // 键盘输入 → 通道帧 0
  host.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter') { ws.send(channelBytes(0, '\r')); e.preventDefault(); }
    else if (e.key === 'Backspace') { ws.send(channelBytes(0, '\x7f')); e.preventDefault(); }
    else if (e.key === 'Tab') { ws.send(channelBytes(0, '\t')); e.preventDefault(); }
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) { ws.send(channelBytes(0, e.key)); e.preventDefault(); }
    else if (e.ctrlKey && e.key === 'c') { ws.send(channelBytes(0, '\x03')); }   // Ctrl+C 发中断
  });
  host.addEventListener('paste', (e) => {
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData('text');
    if (text) ws.send(channelBytes(0, text));
  });

  ws.addEventListener('open', () => {
    status.textContent = '已连接'; status.classList.add('ok');
    term.fit(); ws.send(channelBytes(4, JSON.stringify({ Cols: term.screen.cols, Rows: term.screen.rows })));
    host.focus();
  });
  ws.addEventListener('message', (ev) => {
    const bytes = new Uint8Array(ev.data);
    if (!bytes.length) return;
    const channel = bytes[0];
    const payload = bytes.length > 1 ? bytes.subarray(1) : new Uint8Array(0);
    if (channel === 1 || channel === 2) {
      term.feed(new TextDecoder('utf8', { fatal: false }).decode(payload));
    } else if (channel === 25) {
      status.textContent = '已连接'; status.classList.add('ok');
      ws.send(channelBytes(4, JSON.stringify({ Cols: term.screen.cols, Rows: term.screen.rows })));
      host.focus();
    } else if (channel === 26) {
      status.classList.remove('ok'); status.classList.add('bad');
      status.textContent = '会话已结束';
    } else if (channel === 27) {
      status.classList.remove('ok'); status.classList.add('bad');
      status.textContent = '连接异常';
    }
  });
  ws.addEventListener('error', () => { status.textContent = '连接异常'; status.classList.add('bad'); });
  ws.addEventListener('close', (ev) => {
    status.classList.remove('ok'); status.classList.add('bad');
    status.textContent = ev.code === 1000 ? '会话已结束' : `已断开（code ${ev.code}）`;
  });

  const copy = document.getElementById('ssh-term-copy');
  if (copy) copy.addEventListener('click', () => {
    navigator.clipboard.writeText(term.text()).then(() => toast('已复制终端画面')).catch(() => toast('浏览器拒绝剪贴板访问', true));
  });
  const clear = document.getElementById('ssh-term-clear');
  if (clear) clear.addEventListener('click', () => { term.feed('\x1b[2J\x1b[H'); });
  const refit = document.getElementById('ssh-term-fit');
  if (refit) refit.addEventListener('click', () => { term.fit(); term.paint(); toast(`已适配为 ${term.screen.cols}×${term.screen.rows}`); });
}

/* 注册页面与点击 */
Object.assign(pages, { 'ssh-terminal': sshTerminalPage });
Object.assign(SUBTITLES, { 'ssh-terminal': '在目标服务器上执行命令、浏览与管理文件' });
