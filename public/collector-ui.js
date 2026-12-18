'use strict';
/**
 * collector-ui.js — 主机采集方式配置（SSH 探测 / Grafana / Zabbix）与采集源管理
 *
 * 页面：
 *   collect-sources  采集源管理（Grafana / Zabbix 连接）
 *   collect-hosts    主机采集配置总览（一览各主机的采集方式与状态）
 */
const COL = {
  state: { sources: [], mode: 'ssh', editing: null }
};
window.COL = COL;

const colApi = (path, method = 'GET', data) => api('/collect' + path, method, data);

/* ============================ 采集源管理页 ============================ */
async function collectSourcesPage() {
  const data = await colApi('/sources');
  COL.state.sources = data.sources || [];
  const rows = COL.state.sources.map((s) => `<tr>
    <td class="name-col"><b>${h(s.name)}</b><div class="k8s-sub">${s.kind === 'grafana' ? 'Grafana' : 'Zabbix'}</div></td>
    <td>${h(s.url)}</td>
    <td>${h(s.username || '—')}${s.datasource ? `<div class="k8s-sub">数据源 ${h(s.datasource)}</div>` : ''}</td>
    <td>${s.tokenSet ? chip('已配置', 'green') : chip('未配置', 'amber')}</td>
    <td>${fmt(s.createdAt)}</td>
    <td><div class="inline-actions">
      <button class="button small" data-action="col-test" data-id="${h(s.id)}">测试连接</button>
      <button class="button small" data-action="col-edit" data-id="${h(s.id)}">编辑</button>
      <button class="button small danger" data-action="col-del" data-id="${h(s.id)}">${I('trash')}</button>
    </div></td></tr>`).join('');
  return `<div class="toolbar"><div><div class="content-title">监控数据源接入</div>
      <div class="content-note">把 Grafana（Prometheus 数据源）或 Zabbix 的监控数据接入平台，与 SSH 探测、Agent 上报并列为主机指标来源。凭据保存在服务端 data/collector-credentials.json。</div></div>
      <button class="button primary" data-action="col-add">${I('plus')} 接入数据源</button></div>
    <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>名称</th><th>地址</th><th>账号 / 数据源</th><th>凭据</th><th>创建时间</th><th>操作</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="6"><div class="empty">还没有接入数据源。点击右上角「接入数据源」添加 Grafana 或 Zabbix。</div></td></tr>'}</tbody></table></div>
    <p class="page-notice" style="margin-top:12px">Grafana 走统一查询接口 <code>/api/ds/query</code>（需 Prometheus 数据源）；Zabbix 走 JSON-RPC 接口 <code>/api_jsonrpc.php</code>。接入后在「服务器管理」里为每台主机选择采集方式即可。</p>`;
}

/* ============================ 采集源表单 ============================ */
function colSourceForm(existing) {
  const s = existing || { kind: 'grafana', name: '', url: '', username: '', token: '', datasource: '', query: '', hostLabel: 'instance' };
  const isG = s.kind === 'grafana';
  modal(existing ? `编辑数据源 · ${s.name}` : '接入监控数据源', `
    <form id="col-form" class="form-stack">
      <div class="field"><label>数据源类型</label>
        <select class="select" name="kind" id="col-kind">
          <option value="grafana" ${isG ? 'selected' : ''}>Grafana（Prometheus 数据源）</option>
          <option value="zabbix" ${!isG ? 'selected' : ''}>Zabbix</option>
        </select></div>
      <div class="field"><label>名称</label><input class="input" name="name" required value="${h(s.name)}" placeholder="公司 Grafana"/></div>
      <div class="field"><label>地址</label><input class="input" name="url" required value="${h(s.url)}" placeholder="https://grafana.example.com 或 https://zabbix.example.com/api_jsonrpc.php"/></div>
      <div class="field"><label>账号 / 用户名</label><input class="input" name="username" value="${h(s.username || '')}"/></div>
      <div class="field"><label>密码 / API Token</label><input class="input" type="password" name="token" value="" placeholder="${existing ? '留空表示不修改' : 'Grafana Service Account Token 或 Zabbix API Token'}"/></div>
      <div id="col-grafana-fields">
        <div class="field"><label>Prometheus 数据源 UID</label><input class="input" name="datasource" value="${h(s.datasource || '')}" placeholder="prom-uid（可留空，默认数据源）"/></div>
        <div class="field"><label>默认查询表达式（PromQL）</label><input class="input" name="query" value="${h(s.query || '')}" placeholder='instance_cpu_usage{instance="$host"}'/></div>
        <div class="field"><label>主机标识标签</label><input class="input" name="hostLabel" value="${h(s.hostLabel || 'instance')}" placeholder="instance"/></div>
      </div>
      <div class="modal-footer"><button class="button" type="button" data-action="close-modal">取消</button>
        <button class="button primary" type="submit">${I('check')} 保存</button></div>
    </form>`, async (data) => {
    if (existing) await colApi(`/sources/${existing.id}`, 'PATCH', data);
    else await colApi('/sources', 'POST', data);
    toast(existing ? '数据源已更新' : '数据源已接入');
    refreshView();
  }, 640);
}

/* ============================ 主机采集配置（表单内嵌） ============================ */
/**
 * 在主机表单中渲染采集方式区块，并随「采集方式」切换显示对应字段。
 * 返回 { fields, mount(root, host) }，供 serverForm 集成。
 */
function collectFields(host) {
  const c = (host && host.collect) || {};
  const mode = c.mode || 'ssh';
  const srcs = COL.state.sources || [];
  const grafanaOpts = [['', '（未选择）'], ...srcs.filter((s) => s.kind === 'grafana').map((s) => [s.id, `${s.name}（${s.url}）`])];
  const zabbixOpts = [['', '（未选择）'], ...srcs.filter((s) => s.kind === 'zabbix').map((s) => [s.id, `${s.name}（${s.url}）`])];
  const fields = [
    { name: 'collectMode', label: '采集方式', type: 'select', options: [
      ['ssh', 'SSH 探测（推荐，无需安装 Agent）'],
      ['grafana', 'Grafana 接入'],
      ['zabbix', 'Zabbix 接入'],
      ['agent', 'Agent 主动上报']
    ] },
    { name: 'collectEnabled', label: '启用采集', type: 'checkbox', default: true },
    // SSH
    { name: 'sshHost', label: 'SSH 主机（留空则用上面的主机 IP）', ph: '10.0.0.5' },
    { name: 'sshPort', label: 'SSH 端口', ph: '22' },
    { name: 'sshUser', label: 'SSH 用户', ph: 'root' },
    { name: 'sshPassword', label: 'SSH 密码', type: 'password', ph: '（配置密码后使用密码认证，不使用私钥）' },
    { name: 'sshKeyId', label: 'SSH 私钥（已保存）', type: 'select', options: [['', '（不使用私钥）']] },
    { name: 'sshKeyUpload', label: '上传私钥文件', type: 'file', accept: '.pem,.key,text/plain', ph: '选择 .pem / id_rsa 文件' },
    { name: 'sshKeyPaste', label: '或粘贴私钥内容', type: 'textarea', ph: '-----BEGIN OPENSSH PRIVATE KEY-----\n...\n-----END OPENSSH PRIVATE KEY-----' },
    { name: 'sshKeyPath', label: '服务器上的私钥路径（不用上传时直接填）', ph: '/root/.ssh/id_rsa' },
    { name: 'sshCommand', label: '自定义探测命令（留空用内置）', ph: 'echo "GX|cpu=10|mem=20|disk=30"' },
    // Grafana
    { name: 'grafanaSourceId', label: 'Grafana 数据源', type: 'select', options: grafanaOpts },
    { name: 'grafanaDatasource', label: 'Prometheus 数据源 UID', ph: 'prom-uid' },
    { name: 'grafanaExpr', label: '查询表达式（PromQL）', ph: 'instance_cpu_usage{instance="$host"}' },
    { name: 'grafanaHostLabel', label: '主机标识标签', ph: 'instance' },
    // Zabbix
    { name: 'zabbixSourceId', label: 'Zabbix 数据源', type: 'select', options: zabbixOpts },
    { name: 'zabbixHostid', label: 'Zabbix 主机 ID（hostid）', ph: '101' }
  ];
  // 表单读写助手：collect 与 mount 共用，因此定义在 collectFields 作用域
  let formRoot = null;
  const val = (n, d = '') => { const el = formRoot && formRoot.querySelector(`[name="${n}"]`); return el ? el.value : d; };
  const chk = (n) => { const el = formRoot && formRoot.querySelector(`[name="${n}"]`); return el ? el.checked : false; };
  const set = (n, v) => { const el = formRoot && formRoot.querySelector(`[name="${n}"]`); if (el) el.value = v; };
  const setChk = (n, v) => { const el = formRoot && formRoot.querySelector(`[name="${n}"]`); if (el) el.checked = !!v; };

  const mount = (root, h2) => {
    formRoot = root;
    const cur = (h2 && h2.collect) || {};
    const curMode = cur.mode || 'ssh';
    const modeSel = root.querySelector('[name="collectMode"]');
    if (modeSel) modeSel.value = curMode;
    setChk('collectEnabled', cur.enabled !== false);
    set('sshHost', (cur.ssh && cur.ssh.host) || '');
    set('sshPort', (cur.ssh && cur.ssh.port) || 22);
    set('sshUser', (cur.ssh && cur.ssh.user) || 'root');
    set('sshPassword', '');
    // 密码不回显明文：已配置时提示「已设置」，留空保存表示不修改
    const pwEl = root.querySelector('[name="sshPassword"]');
    if (pwEl) {
      const already = !!(cur.ssh && (cur.ssh.passwordSet || cur.ssh.password));
      pwEl.placeholder = already ? '（密码已设置，留空则保持不变）' : '（配置密码后使用密码认证，不使用私钥）';
      let tip = pwEl.parentElement && pwEl.parentElement.querySelector('.field-help.gx-pw-tip');
      if (already) {
        if (!tip) {
          tip = document.createElement('div');
          tip.className = 'field-help gx-pw-tip';
          pwEl.parentElement.appendChild(tip);
        }
        tip.textContent = '该主机已配置 SSH 密码，保存时留空即保持不变；填写新值则覆盖。';
      } else if (tip) {
        tip.remove();
      }
    }
    set('sshKeyId', (cur.ssh && cur.ssh.keyId) || '');
    set('sshKeyPath', (cur.ssh && cur.ssh.keyPath) || '');
    set('sshKeyPaste', '');

    // 私钥：上传文件 / 粘贴内容 → 保存到服务端（仅返回元信息，不回显内容）
    const keyFileInput = root.querySelector('[name="sshKeyUpload"]');
    if (keyFileInput) {
      keyFileInput.addEventListener('change', async () => {
        const file = keyFileInput.files && keyFileInput.files[0];
        if (!file) return;
        if (file.size > 64 * 1024) return toast('私钥文件过大（上限 64KB）', true);
        try {
          const buf = await file.arrayBuffer();
          let bin = '';
          const bytes = new Uint8Array(buf);
          for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
          const rec = await colApi('/keys', 'POST', { name: file.name, base64: btoa(bin) });
          const sel = root.querySelector('[name="sshKeyId"]');
          if (sel) { sel.innerHTML = `<option value="">（不使用私钥）</option><option value="${h(rec.key.id)}" selected>${h(rec.key.name)}（${h(rec.key.type)}）</option>`; sel.value = rec.key.id; }
          toast(`私钥已保存：${rec.key.name}${rec.key.fingerprint ? ' · ' + rec.key.fingerprint.slice(0, 24) + '…' : ''}`);
        } catch (e) { toast(e.message, true); }
      });
    }
    // 私钥下拉：读取已保存的私钥列表
    const fillKeys = (keys, keep) => {
      const sel = root.querySelector('[name="sshKeyId"]');
      if (!sel) return;
      sel.innerHTML = '<option value="">（不使用私钥）</option>' + (keys || []).map((k) => `<option value="${h(k.id)}">${h(k.name)}（${h(k.type || '')}${k.bits ? ' ' + k.bits + 'bit' : ''}）</option>`).join('');
      sel.value = keep || sel.value || '';
    };
    colApi('/keys').then((d) => { COL.state.keys = d.keys || []; fillKeys(COL.state.keys, (cur.ssh && cur.ssh.keyId) || ''); }).catch(() => { /* 忽略 */ });
    set('sshCommand', (cur.ssh && cur.ssh.command) || '');
    set('grafanaSourceId', (cur.grafana && cur.grafana.sourceId) || '');
    set('grafanaDatasource', (cur.grafana && cur.grafana.datasource) || '');
    set('grafanaExpr', (cur.grafana && cur.grafana.expr) || '');
    set('grafanaHostLabel', (cur.grafana && cur.grafana.hostLabel) || 'instance');
    set('zabbixSourceId', (cur.zabbix && cur.zabbix.sourceId) || '');
    set('zabbixHostid', (cur.zabbix && cur.zabbix.hostid) || '');

    // 按模式显示/隐藏相关字段
    const apply = () => {
      const m = modeSel ? modeSel.value : 'ssh';
      const show = (names, on) => names.forEach((n) => {
        const el = root.querySelector(`[name="${n}"]`);
        const box = el ? el.closest('.field') : null;
        if (box) box.style.display = on ? '' : 'none';
      });
      show(['sshHost', 'sshPort', 'sshUser', 'sshPassword', 'sshKeyId', 'sshKeyUpload', 'sshKeyPaste', 'sshKeyPath', 'sshCommand'], m === 'ssh');
      show(['grafanaSourceId', 'grafanaDatasource', 'grafanaExpr', 'grafanaHostLabel'], m === 'grafana');
      show(['zabbixSourceId', 'zabbixHostid'], m === 'zabbix');
    };
    if (modeSel) modeSel.addEventListener('change', apply);
    apply();

    // 采集源下拉：读接口补齐（页面刚打开时 sources 可能未加载）
    if (!srcs.length) {
      colApi('/sources').then((d) => {
        COL.state.sources = d.sources || [];
        const fill = (name, kind) => {
          const sel = root.querySelector(`[name="${name}"]`);
          if (!sel) return;
          const list = COL.state.sources.filter((s) => s.kind === kind);
          if (!list.length) return;
          const cur = sel.value;
          sel.innerHTML = '<option value="">（未选择）</option>' + list.map((s) => `<option value="${h(s.id)}">${h(s.name)}（${h(s.url)}）</option>`).join('');
          sel.value = cur;
        };
        fill('grafanaSourceId', 'grafana');
        fill('zabbixSourceId', 'zabbix');
      }).catch(() => { /* 忽略 */ });
    }
  };
  const collect = async (root) => {
    if (root) formRoot = root;
    const mode = val('collectMode', 'ssh');
    const enabled = chk('collectEnabled');
    const out = { mode, enabled };
    if (mode === 'ssh') {
      // 粘贴的私钥内容：先上传到服务端保存，再以 keyId 引用（内容不入主机记录）
      let keyId = val('sshKeyId');
      const pasteEl = root.querySelector('[name="sshKeyPaste"]');
      const pasted = pasteEl ? pasteEl.value.trim() : '';
      if (pasted) {
        try {
          const rec = await colApi('/keys', 'POST', { name: `pasted-${Date.now()}`, content: pasted });
          keyId = rec.key.id;
          toast('私钥内容已保存');
        } catch (e) { throw new Error('私钥内容保存失败：' + e.message); }
      }
      out.ssh = {
        host: val('sshHost'), port: Number(val('sshPort')) || 22, user: val('sshUser') || 'root',
        password: val('sshPassword'), keyId, keyPath: val('sshKeyPath'), command: val('sshCommand')
      };
    }
    if (mode === 'grafana') {
      out.grafana = {
        sourceId: val('grafanaSourceId'), datasource: val('grafanaDatasource'),
        expr: val('grafanaExpr'), hostLabel: val('grafanaHostLabel') || 'instance'
      };
    }
    if (mode === 'zabbix') {
      out.zabbix = { sourceId: val('zabbixSourceId'), hostid: val('zabbixHostid') };
    }
    return out;
  };
  return { fields, mount, collect };
}

/* ============================ SSH 私钥管理页 ============================ */
async function collectKeysPage() {
  const data = await colApi('/keys');
  COL.state.keys = data.keys || [];
  const rows = COL.state.keys.map((k) => `<tr>
    <td class="name-col"><b>${h(k.name)}</b><div class="k8s-sub">${h(k.type || '未知格式')}${k.bits ? ' · ' + k.bits + ' bit' : ''}</div></td>
    <td><span class="k8s-sub">${h(k.fingerprint || '—')}</span></td>
    <td>${fmt(k.createdAt)}</td>
    <td><div class="inline-actions"><button class="button small danger" data-action="col-key-del" data-id="${h(k.id)}">${I('trash')} 删除</button></div></td>
  </tr>`).join('');
  return `<div class="toolbar"><div><div class="content-title">SSH 私钥</div>
      <div class="content-note">私钥内容仅保存在服务端（data/ssh-keys/，权限 0600），不会出现在主机记录、/api/state 与备份快照中。</div></div>
      <button class="button primary" data-action="col-key-add">${I('plus')} 添加私钥</button></div>
    <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>名称</th><th>指纹</th><th>创建时间</th><th>操作</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="4"><div class="empty">还没有保存私钥。点击「添加私钥」上传文件或粘贴内容。</div></td></tr>'}</tbody></table></div>
    <p class="page-notice" style="margin-top:12px">在主机配置的 SSH 采集方式里，可直接选择这里的私钥；私钥内容不会被回显，只以指纹标识。</p>`;
}

/** 私钥上传/粘贴弹窗 */
function colKeyForm() {
  modal('添加 SSH 私钥', `
    <form id="col-key-form" class="form-stack">
      <div class="field"><label>名称</label><input class="input" name="name" value="deploy-key" placeholder="便于识别的名称"/></div>
      <div class="field"><label>上传私钥文件</label><input class="input" type="file" name="file" accept=".pem,.key,text/plain"/></div>
      <div class="field"><label>或粘贴私钥内容</label><textarea class="textarea" name="content" rows="10" spellcheck="false" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----\n...\n-----END OPENSSH PRIVATE KEY-----"></textarea>
        <div class="field-help">内容仅保存到服务端，不会回显；请确保对应公钥已加入目标主机的 authorized_keys。</div></div>
      <div class="modal-footer"><button class="button" type="button" data-action="close-modal">取消</button>
        <button class="button primary" type="submit">${I('check')} 保存私钥</button></div>
    </form>`, async (data) => {
    let content = data.content || '';
    const file = data.__files && data.__files.file;
    if (!content.trim() && file) {
      try {
        content = await new Promise((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(String(fr.result || ''));
          fr.onerror = () => reject(new Error('读取私钥文件失败'));
          fr.readAsText(file);
        });
      } catch (e) { throw e; }
    }
    if (!content.trim()) throw new Error('请上传私钥文件或粘贴私钥内容');
    const rec = await colApi('/keys', 'POST', { name: data.name || 'ssh-key', content });
    toast(`私钥已保存${rec.key.fingerprint ? '：' + rec.key.fingerprint.slice(0, 26) + '…' : ''}`);
    refreshView();
  }, 660);
}

/* ============================ 交互 ============================ */
const colClicks = {
  'col-add': () => colSourceForm(null),
  'col-key-add': () => colKeyForm(),
  'col-key-del': (el) => {
    const k = (COL.state.keys || []).find((x) => x.id === el.dataset.id);
    if (!k) return;
    if (!confirm(`确认删除私钥「${k.name}」？\n使用该私钥的主机将无法进行 SSH 探测。`)) return;
    colApi(`/keys/${el.dataset.id}`, 'DELETE').then(() => { toast('私钥已删除'); refreshView(); }).catch((e) => toast(e.message, true));
  },
  'col-edit': (el) => {
    const s = COL.state.sources.find((x) => x.id === el.dataset.id);
    if (s) colSourceForm(s);
  },
  'col-del': (el) => {
    const s = COL.state.sources.find((x) => x.id === el.dataset.id);
    if (!s) return;
    if (!confirm(`确认删除数据源「${s.name}」？\n已使用该数据源的主机将无法自动采集。`)) return;
    colApi(`/sources/${s.id}`, 'DELETE').then(() => { toast('已删除'); refreshView(); }).catch((e) => toast(e.message, true));
  },
  'col-test': (el) => {
    const btn = el; const old = btn.textContent;
    btn.disabled = true; btn.textContent = '测试中…';
    colApi(`/sources/${el.dataset.id}/test`, 'POST', {}).then((r) => {
      if (r.kind === 'grafana') toast(`连接成功：${(r.datasources || []).length} 个数据源`);
      else toast(`连接成功：${r.hostCount} 台主机`);
    }).catch((e) => toast(e.message, true)).finally(() => { btn.disabled = false; btn.textContent = old; });
  },
  'collect-now': async (el) => {
    const btn = el; const old = btn.textContent;
    btn.disabled = true; btn.textContent = '采集中…';
    try {
      const r = await colApi('/run', 'POST', {});
      toast(`采集完成：更新 ${r.updated} 台，失败 ${r.failed} 台${r.errors && r.errors.length ? '（' + r.errors.slice(0, 2).join('；') + '）' : ''}`);
      await refresh(true);
    } catch (e) { toast(e.message, true); }
    finally { btn.disabled = false; btn.textContent = old; }
  },
  'collect-probe': async (el) => {
    const btn = el; const old = btn.textContent;
    btn.disabled = true; btn.textContent = '探测中…';
    try {
      const r = await api(`/servers/${el.dataset.id}/probe`, 'POST', {});
      toast(`探测成功：CPU ${r.cpu ?? '—'}% / 内存 ${r.memory ?? '—'}% / 磁盘 ${r.disk ?? '—'}%`);
    } catch (e) { toast(e.message, true); }
    finally { btn.disabled = false; btn.textContent = old; }
  }
};

/* 页面与副标题注册 */
COL.clicks = colClicks;
// 供 app.js 的 serverForm 使用
COL.fields = (host) => collectFields(host);
Object.assign(pages, {
  'collect-sources': collectSourcesPage, 'collect-hosts': collectHostsPage, 'collect-keys': collectKeysPage
});
Object.assign(SUBTITLES, {
  'collect-sources': '接入 Grafana / Zabbix 作为主机监控数据来源',
  'collect-hosts': '各主机的采集方式与最近采集状态',
  'collect-keys': '管理用于 SSH 探测的私钥（仅存服务端）'
});

/* 主机采集配置总览页 */
async function collectHostsPage() {
  const state = await api('/state');
  const servers = state.servers || [];
  const rows = servers.map((s) => {
    const c = s.collect || {};
    const modeLabel = { ssh: 'SSH 探测', grafana: 'Grafana', zabbix: 'Zabbix', agent: 'Agent 上报' }[c.mode] || 'Agent 上报';
    return `<tr>
      <td class="name-col"><b>${h(s.name)}</b><div class="k8s-sub">${h(s.ip)}</div></td>
      <td>${chip(modeLabel, c.mode === 'ssh' ? 'green' : c.mode === 'agent' ? '' : 'blue')}${c.enabled === false ? chip('已停用', 'amber') : ''}</td>
      <td>${c.mode === 'ssh' ? `${h((c.ssh && c.ssh.user) || 'root')}@${h((c.ssh && c.ssh.host) || s.ip)}:${h((c.ssh && c.ssh.port) || 22)}` : c.mode === 'grafana' ? h((c.grafana && c.grafana.expr) || '默认表达式') : c.mode === 'zabbix' ? `hostid ${h((c.zabbix && c.zabbix.hostid) || '-')}` : '主机 Agent 主动上报'}</td>
      <td>${s.status === 'online' ? chip('在线', 'green') : chip('离线', 'red')}</td>
      <td>${s.cpu ?? '—'}% / ${s.memory ?? '—'}% / ${s.disk ?? '—'}%</td>
      <td>${s.lastSeen ? fmtFull(s.lastSeen) : '—'}</td>
      <td><div class="inline-actions">
        ${c.mode === 'ssh' ? `<button class="button small" data-action="collect-probe" data-id="${h(s.id)}">立即探测</button>` : ''}
        <button class="button small" data-action="server-edit" data-id="${h(s.id)}">配置</button>
      </div></td></tr>`;
  }).join('');
  const modes = servers.reduce((acc, s) => { const m = (s.collect || {}).mode || 'agent'; acc[m] = (acc[m] || 0) + 1; return acc; }, {});
  return `<div class="toolbar"><div><div class="content-title">主机采集配置</div>
      <div class="content-note">SSH 探测为首选（平台主动连主机，无需安装 Agent）；也支持 Grafana / Zabbix 接入与 Agent 主动上报。</div></div>
      <div class="toolbar-right"><button class="button" data-action="collect-now">${I('refresh')} 立即采集一轮</button>
      <button class="button" data-action="go" data-page="collect-sources">${I('settings')} 数据源管理</button></div></div>
    <div class="info-cards">
      <div class="info-card"><div class="info-card-label">SSH 探测</div><div class="info-card-number">${modes.ssh || 0}</div><div class="info-card-foot">平台主动探测</div></div>
      <div class="info-card"><div class="info-card-label">Grafana 接入</div><div class="info-card-number">${modes.grafana || 0}</div><div class="info-card-foot">Prometheus 数据源</div></div>
      <div class="info-card"><div class="info-card-label">Zabbix 接入</div><div class="info-card-number">${modes.zabbix || 0}</div><div class="info-card-foot">Zabbix API</div></div>
      <div class="info-card"><div class="info-card-label">Agent 上报</div><div class="info-card-number">${modes.agent || 0}</div><div class="info-card-foot">主机主动推送</div></div>
    </div>
    <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>主机</th><th>采集方式</th><th>采集配置</th><th>状态</th><th>CPU / 内存 / 磁盘</th><th>最近采集</th><th>操作</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="7"><div class="empty">还没有主机</div></td></tr>'}</tbody></table></div>`;
}
