'use strict';
/**
 * agent-ui.js — Agent 接入管理前端
 *
 * 页面：
 *   agent-nodes   Agent 节点：待确认探测列表、已接入节点、在线状态
 *   agent-console 节点控制台：执行命令、管理 kuboard 资源
 */
const AG = { state: { agents: [], pending: [], stats: null, tokenConfigured: false, actions: {}, selected: '' } };
window.AG = AG;

const agApi = (path, method = 'GET', data) => api('/agents' + path, method, data);

/* ============================ Agent 节点页 ============================ */
async function agentNodesPage() {
  let data = { agents: [], pending: [], stats: {}, tokenConfigured: false, actions: {} };
  let error = '';
  try { data = await agApi(''); }
  catch (e) { error = e.message; }
  AG.state.agents = data.agents || [];
  AG.state.pending = data.pending || [];
  AG.state.stats = data.stats || {};
  AG.state.tokenConfigured = !!data.tokenConfigured;
  AG.state.actions = data.actions || {};

  const pendingRows = AG.state.pending.map((a) => `<tr>
    <td class="name-col"><b>${h(a.hostname || a.agentId)}</b><div class="k8s-sub">${h(a.agentId)}</div></td>
    <td>${h(a.ip || '—')}</td>
    <td>${h(a.os || '—')}</td>
    <td>${h(a.arch || '—')}</td>
    <td>${a.kubelet ? (a.kubelet.healthy ? chip('kubelet 正常', 'green') : chip('kubelet 未就绪', 'amber')) : '—'}</td>
    <td>${a.metrics ? `CPU ${a.metrics.cpu ?? '—'}% / 内存 ${a.metrics.memory ?? '—'}%` : '—'}</td>
    <td>${a.online ? chip('在线', 'green') : chip('离线', 'amber')}</td>
    <td><div class="inline-actions">
      <button class="button small primary" data-action="ag-accept" data-id="${h(a.agentId)}">接入</button>
    </div></td></tr>`).join('');

  const agentRows = AG.state.agents.map((a) => `<tr>
    <td class="name-col"><b>${h(a.name)}</b><div class="k8s-sub">${h(a.agentId)}</div></td>
    <td>${h(a.ip || '—')}<div class="k8s-sub">${h(a.group || '')}</div></td>
    <td>${h(a.os || '—')}</td>
    <td>${a.metrics ? `CPU ${a.metrics.cpu ?? '—'}% / 内存 ${a.metrics.memory ?? '—'}% / 磁盘 ${a.metrics.disk ?? '—'}%` : '—'}</td>
    <td>${a.online ? chip('在线', 'green') : chip('离线', 'red')}</td>
    <td>${a.lastSeenAt ? ago(a.lastSeenAt) : '—'}</td>
    <td><div class="inline-actions">
      <button class="button small primary" data-action="ag-console" data-id="${h(a.agentId)}">控制台</button>
      <button class="button small" data-action="ag-info" data-id="${h(a.agentId)}">详情</button>
      <button class="button small danger" data-action="ag-remove" data-id="${h(a.agentId)}">${I('trash')}</button>
    </div></td></tr>`).join('');

  return `<div class="toolbar"><div><div class="content-title">Agent 节点</div>
      <div class="content-note">Agent 部署在目标节点上，主动连接平台并上报系统与 kuboard 资源；探测到的新节点需由您确认接入。</div></div>
      <div class="toolbar-right">
        <span class="k8s-meta">在线 ${AG.state.stats.online || 0} / 已接入 ${AG.state.stats.total || 0}${AG.state.stats.pending ? ` · 待确认 ${AG.state.stats.pending}` : ''}</span>
        <button class="button" data-action="ag-install-guide">${I('info')} 部署说明</button>
      </div></div>
    ${error ? `<div class="mode-bar">${I('alert')} ${h(error)}</div>` : ''}
    ${!AG.state.tokenConfigured ? `<div class="mode-bar">${I('alert')} 服务端未配置 AGENT_TOKEN 环境变量，Agent 无法接入。请在 .env 中设置至少 16 位的 AGENT_TOKEN 后重启服务。</div>` : ''}
    <div class="wl-sub-title">待确认接入（探测到的新节点）</div>
    <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>主机名</th><th>IP</th><th>系统</th><th>架构</th><th>kubelet</th><th>负载</th><th>状态</th><th>操作</th></tr></thead>
      <tbody>${pendingRows || '<tr><td colspan="8"><div class="empty">暂无待确认的 Agent。部署 Agent 并启动后会自动出现在这里。</div></td></tr>'}</tbody></table></div>
    <div class="wl-sub-title">已接入节点</div>
    <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>名称</th><th>IP / 分组</th><th>系统</th><th>负载</th><th>状态</th><th>最近心跳</th><th>操作</th></tr></thead>
      <tbody>${agentRows || '<tr><td colspan="7"><div class="empty">还没有接入任何 Agent 节点</div></td></tr>'}</tbody></table></div>`;
}

/* ============================ 节点控制台 ============================ */
async function agentConsolePage() {
  const agentId = AG.state.selected;
  if (!agentId) {
    return `<div class="toolbar"><div><div class="content-title">节点控制台</div></div></div>
      <div class="panel"><div class="empty">请先在「Agent 节点」页选择一个节点进入控制台</div></div>`;
  }
  const info = await agApi(`/info?agentId=${encodeURIComponent(agentId)}`).catch((e) => ({ error: e.message }));
  if (info.error) {
    return `<div class="toolbar"><div><div class="content-title">节点控制台</div></div></div>
      <div class="panel"><div class="empty">${h(info.error)}</div></div>`;
  }
  const meta = info.meta || {};
  const m = meta.metrics || {};
  const actions = AG.state.actions || {};
  return `<div class="toolbar"><div><div class="content-title">节点控制台 · ${h(meta.hostname || agentId)}</div>
      <div class="content-note">${h(meta.ip || '')} ${h(meta.os || '')} · ${h(meta.arch || '')} ${info.online ? '<span class="green">在线</span>' : '<span class="red">离线</span>'}</div></div>
      <div class="toolbar-right"><button class="button" data-action="ag-console-back">${I('refresh')} 返回节点列表</button></div></div>
    <div class="info-cards">
      <div class="info-card"><div class="info-card-label">CPU</div><div class="info-card-number">${m.cpu ?? '—'}%</div><div class="info-card-foot">负载 ${m.load1 ?? '—'}</div></div>
      <div class="info-card"><div class="info-card-label">内存</div><div class="info-card-number">${m.memory ?? '—'}%</div><div class="info-card-foot">${meta.kubelet ? (meta.kubelet.healthy ? 'kubelet 正常' : 'kubelet 未就绪') : 'kubelet 未知'}</div></div>
      <div class="info-card"><div class="info-card-label">磁盘</div><div class="info-card-number">${m.disk ?? '—'}%</div><div class="info-card-foot">运行 ${m.uptime ? Math.round(m.uptime / 3600) + ' 小时' : '—'}</div></div>
      <div class="info-card"><div class="info-card-label">进程</div><div class="info-card-number">${m.processes ?? '—'}</div><div class="info-card-foot">Agent 版本 ${h(meta.version || '—')}</div></div>
    </div>
    <div class="settings-grid">
      <section class="panel"><div class="panel-head"><div><div class="panel-title">执行命令</div><div class="panel-desc">在目标节点上以 Agent 运行用户身份执行</div></div></div>
        <form id="ag-exec-form" class="form-stack">
          <div class="field"><label>命令</label><input class="input" name="command" value="uname -a" placeholder="df -h; uptime"/></div>
          <div class="field"><label>超时（秒）</label><input class="input" type="number" name="timeout" min="1" max="600" value="60"/></div>
          <div><button class="button primary" type="submit">${I('check')} 执行</button></div>
        </form>
        <div id="ag-exec-output" style="margin-top:12px"><div class="empty">执行结果会显示在这里</div></div>
      </section>
      <section class="panel"><div class="panel-head"><div><div class="panel-title">kuboard 资源</div><div class="panel-desc">查看与管理该节点上 kuboard 命名空间的资源</div></div></div>
        <div class="field"><label>命名空间</label><input class="input" id="ag-kb-ns" value="kuboard"/></div>
        <div style="margin-top:10px"><button class="button" data-action="ag-kb-list">${I('refresh')} 列出资源</button></div>
        <div id="ag-kb-output" style="margin-top:12px"><div class="empty">点击「列出资源」查看</div></div>
      </section>
    </div>`;
}

/* ============================ 交互 ============================ */
const agClicks = {
  'ag-accept': (el) => {
    const agentId = el.dataset.id;
    const p = AG.state.pending.find((x) => x.agentId === agentId) || {};
    modal('接入 Agent 节点', `
      <form id="modal-form" class="form-stack">
        <div class="field"><label>主机名称</label><input class="input" name="name" value="${h(p.hostname || agentId)}" required/></div>
        <div class="field"><label>IP 地址</label><input class="input" name="ip" value="${h(p.ip || '')}"/></div>
        <div class="field"><label>分组</label><input class="input" name="group" value="Agent 节点"/></div>
        <div class="field"><label>探测信息</label>
          <div class="k8s-sub">系统 ${h(p.os || '未知')} · 架构 ${h(p.arch || '未知')} · 主机名 ${h(p.hostname || agentId)}</div></div>
        <div class="modal-footer"><button class="button" type="button" data-action="close-modal">取消</button>
          <button class="button primary" type="submit">${I('check')} 确认接入</button></div>
      </form>`, async (data) => {
      await agApi('/accept', 'POST', { agentId, name: data.name, ip: data.ip, group: data.group });
      toast('节点已接入，可在「服务器管理」中查看');
      refreshView();
    }, 560);
  },
  'ag-remove': (el) => {
    const agentId = el.dataset.id;
    const a = AG.state.agents.find((x) => x.agentId === agentId);
    if (!a) return;
    if (!confirm(`确认移除 Agent 节点「${a.name}」？\n该节点将同时从服务器列表中移除。`)) return;
    agApi(`?agentId=${encodeURIComponent(agentId)}`, 'DELETE').then(() => { toast('已移除'); refreshView(); }).catch((e) => toast(e.message, true));
  },
  'ag-console': (el) => {
    AG.state.selected = el.dataset.id;
    if (window.go) window.go('agent-console'); else refreshView();
  },
  'ag-console-back': () => {
    AG.state.selected = '';
    if (window.go) window.go('agent-nodes'); else refreshView();
  },
  'ag-info': async (el) => {
    const info = await agApi(`/info?agentId=${encodeURIComponent(el.dataset.id)}`).catch((e) => ({ error: e.message }));
    if (info.error) return toast(info.error, true);
    const meta = info.meta || {};
    modal(`Agent 详情 · ${h(meta.hostname || el.dataset.id)}`, `
      <div class="detail-grid">
        <div><dt>节点 ID</dt><dd>${h(meta.agentId)}</dd></div>
        <div><dt>主机名</dt><dd>${h(meta.hostname || '—')}</dd></div>
        <div><dt>IP</dt><dd>${h(meta.ip || '—')}</dd></div>
        <div><dt>系统</dt><dd>${h(meta.os || '—')}</dd></div>
        <div><dt>架构</dt><dd>${h(meta.arch || '—')}</dd></div>
        <div><dt>版本</dt><dd>${h(meta.version || '—')}</dd></div>
        <div><dt>状态</dt><dd>${info.online ? '在线' : '离线'}</dd></div>
        <div><dt>最近心跳</dt><dd>${info.lastSeenAt ? fmtFull(info.lastSeenAt) : '—'}</dd></div>
      </div>
      <div class="wl-sub-title">kubelet 探测</div>
      <pre class="code-block">${h(JSON.stringify(meta.kubelet || {}, null, 2))}</pre>
      <div class="wl-sub-title">最近指标</div>
      <pre class="code-block">${h(JSON.stringify(meta.metrics || {}, null, 2))}</pre>
      <div class="modal-footer"><button class="button" data-action="close-modal">关闭</button></div>`, null, 640);
  },
  'ag-kb-list': async (el) => {
    const agentId = AG.state.selected;
    if (!agentId) return toast('请先选择节点', true);
    const ns = (document.getElementById('ag-kb-ns') || {}).value || 'kuboard';
    const out = document.getElementById('ag-kb-output');
    if (out) out.innerHTML = '<div class="k8s-loading">正在读取…</div>';
    try {
      const r = await agApi('/task', 'POST', { agentId, action: 'kuboard-list', payload: { namespace: ns } });
      const data = (r.result && r.result.data) || {};
      const html = Object.keys(data).filter((k) => !k.endsWith('_error')).map((k) => {
        const items = data[k] || [];
        return `<div class="wl-sub-title">${h(k)}（${items.length}）</div>
          <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>名称</th><th>命名空间</th><th>就绪</th><th>镜像</th></tr></thead>
            <tbody>${items.map((it) => `<tr><td><b>${h(it.name)}</b></td><td>${h(it.namespace || '')}</td><td>${h(it.ready || '')}</td><td><span class="k8s-msg">${h(it.image || '')}</span></td></tr>`).join('') || '<tr><td colspan="4" class="empty">无</td></tr>'}</tbody></table></div>`;
      }).join('');
      if (out) out.innerHTML = html || '<div class="empty">未返回资源</div>';
    } catch (e) {
      if (out) out.innerHTML = `<div class="empty">${h(e.message)}</div>`;
    }
  },
  'ag-install-guide': () => {
    modal('Agent 部署说明', `
      <p class="page-notice">把 <b>agent/agent.js</b> 复制到目标节点，安装 Node.js 18+ 后运行。Agent 主动连接平台（无需平台能反向访问节点）。</p>
      <div style="background:#102541;color:#dceafa;padding:16px;border-radius:9px;font:12px/1.9 monospace;overflow:auto;white-space:pre-wrap"># 1. 上传 Agent
scp agent/agent.js user@node:/opt/guanxing-agent/agent.js

# 2. 在节点上启动
export GUANXING_SERVER="http://平台地址:3000"
export GUANXING_AGENT_TOKEN="与平台 .env 中的 AGENT_TOKEN 一致"
export GUANXING_NODE_ID="node-01"
node /opt/guanxing-agent/agent.js

# 3. systemd 托管（可选）
cat &gt; /etc/systemd/system/guanxing-agent.service &lt;&lt;EOF
[Unit]
Description=GuanXing Ops Agent
After=network.target

[Service]
Environment=GUANXING_SERVER=http://平台地址:3000
Environment=GUANXING_AGENT_TOKEN=您的Token
Environment=GUANXING_NODE_ID=node-01
ExecStart=/usr/bin/node /opt/guanxing-agent/agent.js
Restart=always

[Install]
WantedBy=multi-user.target
EOF
systemctl enable --now guanxing-agent</div>
      <p class="page-notice" style="margin-top:12px">Agent 上线后会出现在「待确认接入」列表，点击「接入」后成为正式主机，并可在控制台执行命令、管理 kuboard 资源。</p>
      <div class="modal-footer"><button class="button primary" data-action="close-modal">知道了</button></div>`, null, 720);
  }
};

AG.clicks = agClicks;
Object.assign(pages, { 'agent-nodes': agentNodesPage, 'agent-console': agentConsolePage });
Object.assign(SUBTITLES, {
  'agent-nodes': 'Agent 节点接入：探测确认、在线状态与负载',
  'agent-console': '在目标节点上执行命令、管理 kuboard 资源'
});

/* 控制台命令表单提交 */
document.addEventListener('submit', async (e) => {
  const form = e.target;
  if (!form || form.id !== 'ag-exec-form') return;
  e.preventDefault();
  const agentId = AG.state.selected;
  if (!agentId) return toast('请先选择节点', true);
  const fd = new FormData(form);
  const out = document.getElementById('ag-exec-output');
  if (out) out.innerHTML = '<div class="k8s-loading">正在执行…</div>';
  try {
    const r = await agApi('/task', 'POST', {
      agentId, action: 'exec',
      payload: { command: String(fd.get('command') || ''), timeoutMs: Number(fd.get('timeout') || 60) * 1000 }
    });
    const res = r.result || {};
    if (out) {
      out.innerHTML = `<div class="page-notice">退出码 ${res.exitCode ?? '—'} · ${res.ok ? '成功' : '失败'}</div>
        ${res.stdout ? `<div class="wl-sub-title">标准输出</div><pre class="code-block">${h(res.stdout)}</pre>` : ''}
        ${res.stderr ? `<div class="wl-sub-title">错误输出</div><pre class="code-block">${h(res.stderr)}</pre>` : ''}`;
    }
  } catch (e) {
    if (out) out.innerHTML = `<div class="empty">${h(e.message)}</div>`;
  }
});
