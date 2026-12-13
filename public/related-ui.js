'use strict';
/**
 * related-ui.js — 工作负载的关联资源联动编辑（Kuboard 式）
 *
 * 在「编辑工作负载」弹窗中新增「关联资源」页签：
 *   - ConfigMap：键值对编辑（新增/修改/删除），可创建缺失的 ConfigMap
 *   - Secret：键值对编辑（明文展示，保存时自动 base64），可创建缺失的 Secret
 *   - Service：类型（ClusterIP/NodePort/LoadBalancer）、端口、selector、标签
 *   - PVC：只读展示（容量、状态、访问模式），并给出创建入口提示
 *
 * 保存时与工作负载的 patch 一并提交（关联资源先保存，工作负载后保存）。
 */
const REL = { state: { data: null, loading: false } };
window.REL = REL;

/* ============================ 数据加载 ============================ */
async function loadRelated(kind, name, namespace) {
  const p = new URLSearchParams({ kind: String(kind).toLowerCase() + 's', name, namespace });
  const d = await kapi(`/clusters/${cid()}/related?${p}`);
  REL.state.data = d;
  return d;
}

/* ============================ 渲染 ============================ */
function renderRelatedSection(d) {
  if (!d) return '<div class="empty">正在读取关联资源…</div>';
  const cmBlock = d.configMaps.length
    ? d.configMaps.map((cm) => `
      <div class="wl-ccard" data-cm="${h(cm.name)}">
        <div class="wl-cc-head"><b>${h(cm.name)}</b>${cm.exists ? chip('已存在', 'green') : chip('不存在', 'amber')}${cm.immutable ? chip('immutable', 'blue') : ''}</div>
        ${cm.exists ? `<div class="field"><label>配置项（键值对）</label>${KV_TABLE_HTML(`cm_${cm.name.replace(/[^\w]/g, '_')}`, cm.data, { kTitle: '键', vTitle: '值' })}</div>` : '<div class="field-help">该 ConfigMap 不存在，保存时将自动创建。</div>'}
      </div>`).join('')
    : '<div class="empty">该工作负载未引用 ConfigMap</div>';

  const secretBlock = d.secrets.length
    ? d.secrets.map((s) => `
      <div class="wl-ccard" data-secret="${h(s.name)}">
        <div class="wl-cc-head"><b>${h(s.name)}</b>${s.exists ? chip('已存在', 'green') : chip('不存在', 'amber')}${s.type && s.type !== 'Opaque' ? chip(h(s.type), 'blue') : ''}</div>
        ${s.exists ? `<div class="field"><label>配置项（键值对，明文）</label>${KV_TABLE_HTML(`sec_${s.name.replace(/[^\w]/g, '_')}`, s.data, { kTitle: '键', vTitle: '值' })}</div>` : '<div class="field-help">该 Secret 不存在，保存时将自动创建（Opaque 类型）。</div>'}
      </div>`).join('')
    : '<div class="empty">该工作负载未引用 Secret</div>';

  const svcBlock = d.services.length
    ? d.services.map((s) => `
      <div class="wl-ccard" data-svc="${h(s.name)}">
        <div class="wl-cc-head"><b>${h(s.name)}</b>${chip(s.type, s.type === 'LoadBalancer' ? 'blue' : s.type === 'NodePort' ? 'amber' : '')}</div>
        <div class="wl-grid3">
          <div class="field"><label>Service 类型</label><select class="select" name="svctype_${h(s.name.replace(/[^\w]/g, '_'))}">
            ${['ClusterIP', 'NodePort', 'LoadBalancer'].map((t) => `<option ${s.type === t ? 'selected' : ''}>${t}</option>`).join('')}
          </select></div>
          <div class="field"><label>ClusterIP</label><input class="input" value="${h(s.clusterIP)}" disabled/></div>
          <div class="field"><label>selector（JSON）</label><input class="input" name="svcsel_${h(s.name.replace(/[^\w]/g, '_'))}" value="${h(JSON.stringify(s.selector || {}))}"/></div>
        </div>
        <div class="field"><label>端口</label>${MULTI_TABLE_HTML(`svcports_${s.name.replace(/[^\w]/g, '_')}`, SVC_PORT_COLS)}
          <div class="field-help">端口行：名称 / 服务端口 / 目标端口 / 节点端口 / 协议。NodePort 类型需填写节点端口。</div></div>
      </div>`).join('')
    : '<div class="empty">未找到与该工作负载匹配的 Service（按 Pod 标签匹配 selector）</div>';

  const pvcBlock = d.pvcs.length
    ? `<div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>PVC 名称</th><th>只读</th><th>说明</th></tr></thead>
        <tbody>${d.pvcs.map((p) => `<tr><td><b>${h(p.name)}</b></td><td>${p.readOnly ? '是' : '否'}</td><td><span class="k8s-sub">在「存储管理」页可调整容量与访问模式</span></td></tr>`).join('')}</tbody></table></div>`
    : '<div class="empty">该工作负载未使用持久卷</div>';

  return `
    <div class="page-notice" style="margin-bottom:12px">关联资源与本工作负载一并保存：修改 ConfigMap / Secret 的内容、或 Service 的类型与端口，保存时一起提交。不存在的 ConfigMap / Secret 会被自动创建。</div>
    <div class="wl-sub-title">ConfigMap（${d.configMaps.length}）</div>${cmBlock}
    <div class="wl-sub-title">Secret（${d.secrets.length}）</div>${secretBlock}
    <div class="wl-sub-title">Service（${d.services.length}）</div>${svcBlock}
    <div class="wl-sub-title">持久卷声明 PVC（${d.pvcs.length}）</div>${pvcBlock}`;
}

/** Service 端口列定义 */
const SVC_PORT_COLS = [
  { key: 'name', label: '名称', width: '90px' },
  { key: 'port', label: '服务端口', width: '90px' },
  { key: 'targetPort', label: '目标端口', width: '90px' },
  { key: 'nodePort', label: '节点端口', width: '90px' },
  { key: 'protocol', label: '协议', width: '80px', options: [['TCP', 'TCP'], ['UDP', 'UDP'], ['SCTP', 'SCTP']] }
];

/* ============================ 收集变更 ============================ */
/**
 * 收集关联资源的 patch 列表
 * @returns [{ kind, name, namespace, patch }]
 */
function collectRelatedPatches(d, ns) {
  const out = [];
  if (!d) return out;
  const root = modalRoot;

  // ConfigMap
  for (const cm of d.configMaps) {
    const id = `cm_${cm.name.replace(/[^\w]/g, '_')}`;
    const box = root.querySelector('#' + id + '-body');
    if (!box) continue;
    const next = kvCollect(root, id);
    const orig = cm.data || {};
    if (JSON.stringify(next) === JSON.stringify(orig)) continue;
    if (!cm.exists) {
      // 新建 ConfigMap
      out.push({ kind: 'configmaps', name: cm.name, namespace: ns, patch: { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: cm.name, namespace: ns }, data: next }, create: true });
    } else {
      out.push({ kind: 'configmaps', name: cm.name, namespace: ns, patch: { data: next } });
    }
  }

  // Secret
  for (const s of d.secrets) {
    const id = `sec_${s.name.replace(/[^\w]/g, '_')}`;
    const box = root.querySelector('#' + id + '-body');
    if (!box) continue;
    const next = kvCollect(root, id);
    const orig = s.data || {};
    if (JSON.stringify(next) === JSON.stringify(orig)) continue;
    const b64 = {};
    for (const [k, v] of Object.entries(next)) b64[k] = Buffer.from(String(v), 'utf8').toString('base64');
    if (!s.exists) {
      out.push({ kind: 'secrets', name: s.name, namespace: ns, patch: { apiVersion: 'v1', kind: 'Secret', metadata: { name: s.name, namespace: ns }, type: 'Opaque', data: b64 }, create: true });
    } else {
      out.push({ kind: 'secrets', name: s.name, namespace: ns, patch: { data: b64 } });
    }
  }

  // Service
  for (const svc of d.services) {
    const key = svc.name.replace(/[^\w]/g, '_');
    const typeEl = root.querySelector(`[name="svctype_${key}"]`);
    const selEl = root.querySelector(`[name="svcsel_${key}"]`);
    if (!typeEl) continue;
    const patch = { spec: {} };
    if (typeEl.value !== svc.type) patch.spec.type = typeEl.value;
    if (selEl) {
      let sel = svc.selector;
      try { sel = JSON.parse(selEl.value || '{}'); } catch { sel = svc.selector; }
      if (JSON.stringify(sel) !== JSON.stringify(svc.selector || {})) patch.spec.selector = sel;
    }
    const portRows = multiCollect(root, `svcports_${key}`, SVC_PORT_COLS);
    const origPorts = (svc.ports || []).map((p) => `${p.name || ''}:${p.port}:${p.targetPort}:${p.protocol || 'TCP'}`).join('|');
    const nowPorts = portRows.filter((p) => p.port).map((p) => `${p.name || ''}:${p.port}:${p.targetPort}:${p.protocol || 'TCP'}`).join('|');
    if (origPorts !== nowPorts) {
      patch.spec.ports = portRows.filter((p) => p.port).map((p) => ({
        ...(p.name ? { name: p.name } : {}),
        port: Number(p.port),
        ...(p.targetPort ? { targetPort: /^\d+$/.test(String(p.targetPort)) ? Number(p.targetPort) : p.targetPort } : {}),
        ...(p.nodePort ? { nodePort: Number(p.nodePort) } : {}),
        protocol: p.protocol || 'TCP'
      }));
    }
    // 类型从非 NodePort 变为 NodePort/LoadBalancer 时清理 clusterIP
    if (patch.spec.type && patch.spec.type !== svc.type && svc.type === 'ClusterIP' && (patch.spec.type === 'NodePort' || patch.spec.type === 'LoadBalancer')) {
      patch.spec.clusterIP = null;
    }
    if (!Object.keys(patch.spec).length) continue;
    out.push({ kind: 'services', name: svc.name, namespace: ns, patch });
  }

  return out;
}

/* ============================ 初始化交互 ============================ */
/** 在关联资源页签首次打开时加载数据并渲染 */
function setupRelatedSection(kind, name, namespace, onReady) {
  const sec = modalRoot.querySelector('[data-sec="related"]');
  if (!sec) return;
  const box = sec.querySelector('#wl-related-body');
  const load = async () => {
    if (!REL.state.loading) {
      REL.state.loading = true;
      try {
        const d = await loadRelated(kind, name, namespace);
        box.innerHTML = renderRelatedSection(d);
        // 初始化 KV / 多列表格
        for (const cm of d.configMaps) {
          const id = `cm_${cm.name.replace(/[^\w]/g, '_')}`;
          const el = modalRoot.querySelector('#' + id + '-body');
          if (el) { el.innerHTML = kvRowsHtml(id, cm.data || {}); }
        }
        for (const s of d.secrets) {
          const id = `sec_${s.name.replace(/[^\w]/g, '_')}`;
          const el = modalRoot.querySelector('#' + id + '-body');
          if (el) { el.innerHTML = kvRowsHtml(id, s.data || {}); }
        }
        for (const svc of d.services) {
          const key = svc.name.replace(/[^\w]/g, '_');
          const el = modalRoot.querySelector(`#svcports_${key}-body`);
          if (el) {
            el.innerHTML = multiRowsHtml(`svcports_${key}`, (svc.ports || []).map((p) => ({
              name: p.name || '', port: String(p.port ?? ''), targetPort: String(p.targetPort ?? ''),
              nodePort: p.nodePort ? String(p.nodePort) : '', protocol: p.protocol || 'TCP'
            })), SVC_PORT_COLS);
          }
        }
        bindRelatedAdders(d);
        if (onReady) onReady(d);
      } catch (e) {
        box.innerHTML = `<div class="empty">读取关联资源失败：${h(e.message)}</div>`;
      } finally { REL.state.loading = false; }
    }
  };
  return load;
}

/** KV 表格行 HTML（复用 app.js 的 KV_ROW_HTML） */
function kvRowsHtml(id, pairs) {
  const entries = Object.entries(pairs || {});
  if (!entries.length) return '<div class="kv-empty">暂无数据，点「添加一行」新增</div>';
  return entries.map(([k, v], i) => KV_ROW_HTML(id, k, v, i, {})).join('');
}

/** 多列表格行 HTML */
function multiRowsHtml(id, rows, cols) {
  if (!rows.length) return '<div class="kv-empty">暂无端口，点「添加一行」新增</div>';
  return rows.map((v, i) => MULTI_ROW_HTML(id, v, cols, i)).join('');
}

/** 绑定「添加一行」按钮 */
function bindRelatedAdders(d) {
  modalRoot.querySelectorAll('[data-kv-add]').forEach((btn) => btn.addEventListener('click', () => {
    const id = btn.dataset.kvAdd;
    const box = modalRoot.querySelector('#' + id + '-body');
    if (!box) return;
    const empty = box.querySelector('.kv-empty');
    if (empty) empty.remove();
    const holder = document.createElement('div');
    holder.innerHTML = KV_ROW_HTML(id, '', '', (window.__kvSeq = (window.__kvSeq || {})), {});
    // 使用递增序号
    const seq = (window.__kvSeq[id] = (window.__kvSeq[id] || 0) + 1);
    holder.innerHTML = KV_ROW_HTML(id, '', '', seq, {});
    box.appendChild(holder.firstElementChild);
  }));
  modalRoot.querySelectorAll('[data-kv-del]').forEach((btn) => btn.addEventListener('click', () => {
    const id = btn.dataset.kvDel;
    const box = modalRoot.querySelector('#' + id + '-body');
    const row = btn.closest ? btn.closest('.kv-row') : null;
    if (row) row.remove();
    if (box && !box.querySelector('.kv-row')) box.innerHTML = '<div class="kv-empty">暂无数据，点「添加一行」新增</div>';
  }));
  modalRoot.querySelectorAll('[data-multi-add]').forEach((btn) => btn.addEventListener('click', () => {
    const id = btn.dataset.multiAdd;
    const box = modalRoot.querySelector('#' + id + '-body');
    if (!box) return;
    const empty = box.querySelector('.kv-empty');
    if (empty) empty.remove();
    const holder = document.createElement('div');
    const cols = SVC_PORT_COLS;
    const def = {};
    cols.forEach((c) => { if (c.options) def[c.key] = c.options[0][0]; });
    const seq = (window.__multiSeq = window.__multiSeq || {});
    seq[id] = (seq[id] || 0) + 1;
    holder.innerHTML = MULTI_ROW_HTML(id, def, cols, seq[id]);
    box.appendChild(holder.firstElementChild);
  }));
  modalRoot.querySelectorAll('[data-multi-del]').forEach((btn) => btn.addEventListener('click', () => {
    const id = btn.dataset.multiDel;
    const box = modalRoot.querySelector('#' + id + '-body');
    const row = btn.closest ? btn.closest('.kv-row') : null;
    if (row) row.remove();
    if (box && !box.querySelector('.kv-row')) box.innerHTML = '<div class="kv-empty">暂无端口，点「添加一行」新增</div>';
  }));
}
