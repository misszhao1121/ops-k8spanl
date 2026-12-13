'use strict';
/**
 * pod-detail.js — Kuboard 风格的容器组（Pod）详情与调试容器
 *
 * 参考 Kuboard V4 容器组页的能力：
 *   - 概览：状态、所在节点、副本（期望/就绪/可用）、资源用量（当前 / 目标）
 *   - 容器列表：状态、镜像、重启次数、端口、命令
 *   - 关联资源：存储卷、配置引用（ConfigMap/Secret 脱敏）
 *   - 调试容器：注入 ephemeral container（K8s 1.23+）、列出已有调试容器、进入调试终端
 *   - 操作：查看日志、进入终端、查看事件、删除
 */
const POD = { state: { detail: null, debugContainers: [], tab: 'overview' } };
window.POD = POD;

const podApi = (path, method = 'GET', data) => api('/k8s' + path, method, data);

/* ============================ 容器组详情面板 ============================ */
async function openPodDetail(name, namespace) {
  POD.state.name = name;
  POD.state.namespace = namespace;
  POD.state.tab = 'overview';
  POD.state.debugContainers = [];
  modal(`容器组 · ${namespace}/${name}`, '<div class="empty">正在读取…</div>', null, 1000);
  let obj;
  try {
    const r = await podApi(`/clusters/${cid()}/object?kind=pods&name=${encodeURIComponent(name)}&namespace=${encodeURIComponent(namespace)}`);
    obj = r.object || {};
  } catch (e) {
    modal('读取失败', `<div class="empty">${h(e.message)}</div><div class="modal-footer"><button class="button" data-action="close-modal">关闭</button></div>`, null, 560);
    return;
  }
  const spec = obj.spec || {};
  const status = obj.status || {};
  const podMeta = obj.metadata || {};
  const containers = spec.containers || [];
  const statuses = status.containerStatuses || [];
  const ephemeral = spec.ephemeralContainers || [];
  const ephStatus = status.ephemeralContainerStatuses || [];
  const volumes = spec.volumes || [];
  const volumeMounts = (containers[0] && containers[0].volumeMounts) || [];

  // 资源用量：requests/limits 与实测值
  const sum = (list, fn) => list.reduce((n, c) => n + (fn(c) || 0), 0);
  const parseCpu = (q) => {
    if (!q) return 0;
    if (String(q).endsWith('m')) return parseFloat(q) || 0;
    if (String(q).endsWith('n')) return (parseFloat(q) || 0) / 1e6;
    return (parseFloat(q) || 0) * 1000;
  };
  const parseMem = (q) => {
    if (!q) return 0;
    const m = /^([\d.]+)([A-Za-z]*)$/.exec(String(q).trim());
    if (!m) return 0;
    const v = parseFloat(m[1]) || 0;
    const u = m[2].toUpperCase();
    const mult = { '': 1, K: 1024, M: 1048576, G: 1073741824, T: 1099511627776, KI: 1024, MI: 1048576, GI: 1073741824 }[u] || 1;
    return v * mult;
  };
  const reqCpu = sum(containers, (c) => parseCpu(c.resources?.requests?.cpu));
  const reqMem = sum(containers, (c) => parseMem(c.resources?.requests?.memory));
  const limCpu = sum(containers, (c) => parseCpu(c.resources?.limits?.cpu));
  const limMem = sum(containers, (c) => parseMem(c.resources?.limits?.memory));

  const readyCount = statuses.filter((c) => c.ready).length;
  const totalC = containers.length + ephemeral.length;
  const restartTotal = statuses.reduce((n, c) => n + (c.restartCount || 0), 0);
  const podPhase = status.phase || 'Unknown';
  const phaseCn = { Running: '运行中', Pending: '等待中', Succeeded: '已完成', Failed: '失败', Unknown: '未知' }[podPhase] || podPhase;

  // 关联资源（Kuboard 的「关联资源」区）
  const cfgRefs = (volumes || []).filter((v) => v.configMap).map((v) => `ConfigMap ${v.configMap.name}`);
  const secretRefs = (volumes || []).filter((v) => v.secret).map((v) => `Secret ${v.secret.secretName}`);

  const containerRows = containers.map((c) => {
    const st = statuses.find((x) => x.name === c.name) || {};
    const stCn = st.state?.running ? '运行中' : st.state?.waiting?.reason || st.state?.terminated?.reason || '未知';
    return `<tr>
      <td class="name-col"><b>${h(c.name)}</b></td>
      <td><span class="k8s-msg" title="${h(c.image)}">${h(c.image)}</span></td>
      <td>${st.ready ? chip('就绪', 'green') : chip(stCn, stCn === '运行中' ? 'green' : 'amber')}</td>
      <td>${st.restartCount || 0}</td>
      <td>${(c.ports || []).map((p) => `${h(p.name || '')}${p.name ? ':' : ''}${h(p.containerPort)}/${h(p.protocol || 'TCP')}`).join('、') || '—'}</td>
      <td><span class="k8s-sub">${h((c.command || []).join(' ') || (c.args || []).join(' ') || '—')}</span></td>
      <td><div class="inline-actions">
        <button class="button small" data-action="k8s-logs" data-name="${h(podMeta.name)}" data-ns="${h(podMeta.namespace)}" data-containers="${h(c.name)}">${I('list')} 日志</button>
        <button class="button small" data-action="k8s-terminal" data-name="${h(podMeta.name)}" data-ns="${h(podMeta.namespace)}" data-containers="${h(c.name)}">${I('box')} 终端</button>
        <button class="button small" data-action="k8s-files" data-name="${h(podMeta.name)}" data-ns="${h(podMeta.namespace)}" data-containers="${h(c.name)}">${I('folder')} 文件</button>
      </div></td></tr>`;
  }).join('');

  const ephRows = ephemeral.map((c) => {
    const st = ephStatus.find((x) => x.name === c.name) || {};
    return `<tr>
      <td class="name-col"><b>${h(c.name)}</b>${c.targetContainerName ? `<div class="k8s-sub">目标 ${h(c.targetContainerName)}</div>` : ''}</td>
      <td><span class="k8s-msg">${h(c.image)}</span></td>
      <td>${st.state?.running ? chip('运行中', 'green') : chip(st.state?.waiting?.reason || st.state?.terminated?.reason || '等待中', 'amber')}</td>
      <td>${h((c.command || []).join(' ') || '—')}</td>
      <td><div class="inline-actions">
        <button class="button small" data-action="k8s-terminal" data-name="${h(podMeta.name)}" data-ns="${h(podMeta.namespace)}" data-containers="${h(c.name)}">${I('box')} 进入终端</button>
      </div></td></tr>`;
  }).join('');

  const body = `
    <div class="wl-tabs">
      <button class="tab ${POD.state.tab === 'overview' ? 'active' : ''}" data-action="pod-tab" data-tab="overview">概览</button>
      <button class="tab ${POD.state.tab === 'containers' ? 'active' : ''}" data-action="pod-tab" data-tab="containers">容器（${totalC}）</button>
      <button class="tab ${POD.state.tab === 'debug' ? 'active' : ''}" data-action="pod-tab" data-tab="debug">调试容器（${ephemeral.length}）</button>
      <button class="tab ${POD.state.tab === 'related' ? 'active' : ''}" data-action="pod-tab" data-tab="related">关联资源</button>
      <button class="tab ${POD.state.tab === 'yaml' ? 'active' : ''}" data-action="pod-tab" data-tab="yaml">YAML</button>
    </div>
    <div id="pod-tab-body">${renderPodTab()}</div>`;

  function renderPodTab() {
    if (POD.state.tab === 'overview') {
      return `<div class="detail-grid">
        <div><dt>状态</dt><dd>${h(phaseCn)}</dd></div>
        <div><dt>所在节点</dt><dd>${h(spec.nodeName || '—')}</dd></div>
        <div><dt>就绪副本</dt><dd>${readyCount}/${totalC}</dd></div>
        <div><dt>重启次数</dt><dd>${restartTotal}</dd></div>
        <div><dt>Pod IP</dt><dd>${h(status.podIP || '—')}</dd></div>
        <div><dt>QoS</dt><dd>${h(status.qosClass || '—')}</dd></div>
        <div><dt>CPU 请求 / 上限</dt><dd>${h(cpuText(reqCpu))} / ${h(cpuText(limCpu))}</dd></div>
        <div><dt>内存请求 / 上限</dt><dd>${h(memText(reqMem))} / ${h(memText(limMem))}</dd></div>
        <div><dt>ServiceAccount</dt><dd>${h(spec.serviceAccountName || 'default')}</dd></div>
        <div><dt>创建时间</dt><dd>${h(podMeta.creationTimestamp ? fmtFull(podMeta.creationTimestamp) : '—')}</dd></div>
      </div>
      ${(status.conditions || []).length ? `<div class="wl-sub-title">状态条件</div>${(status.conditions || []).map((c) => `<div class="settings-row"><span>${h(c.type)}</span><span class="${c.status === 'True' ? 'green' : c.status === 'False' ? 'red' : 'amber'}">${h(c.status)}${c.reason ? ' (' + h(c.reason) + ')' : ''}</span></div>`).join('')}` : ''}
      <div class="wl-sub-title">标签 / 注解</div>
      <div class="k8s-labels">${Object.entries(podMeta.labels || {}).map(([k, v]) => chip(`${k}=${v}`)).join('') || '<span class="muted">无</span>'}</div>`;
    }
    if (POD.state.tab === 'containers') {
      return `<div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>容器</th><th>镜像</th><th>状态</th><th>重启</th><th>端口</th><th>命令</th><th>操作</th></tr></thead>
        <tbody>${containerRows || '<tr><td colspan="7" class="empty">无容器</td></tr>'}</tbody></table></div>`;
    }
    if (POD.state.tab === 'debug') {
      return `<div class="page-notice" style="margin-bottom:12px">调试容器（ephemeral container）用于临时排查问题：注入到正在运行的容器组中，不重建 Pod，随 Pod 一起销毁。需要集群版本 ≥ 1.23。</div>
        <div class="toolbar" style="margin-bottom:10px"><div class="toolbar-left"><span class="k8s-meta">已有 ${ephemeral.length} 个调试容器</span></div>
          <div class="toolbar-right"><button class="button primary" data-action="pod-debug-inject" data-name="${h(podMeta.name)}" data-ns="${h(podMeta.namespace)}">${I('plus')} 注入调试容器</button></div></div>
        <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>名称</th><th>镜像</th><th>状态</th><th>命令</th><th>操作</th></tr></thead>
          <tbody>${ephRows || '<tr><td colspan="5" class="empty">还没有调试容器</td></tr>'}</tbody></table></div>`;
    }
    if (POD.state.tab === 'related') {
      return `<div class="wl-sub-title">存储卷</div>
        <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>名称</th><th>类型</th><th>来源</th></tr></thead>
          <tbody>${volumes.map((v) => `<tr><td class="name-col"><b>${h(v.name)}</b></td>
            <td>${v.emptyDir ? chip('emptyDir', 'blue') : v.hostPath ? chip('hostPath', 'amber') : v.persistentVolumeClaim ? chip('PVC', 'green') : v.configMap ? chip('ConfigMap') : v.secret ? chip('Secret') : chip('其它')}</td>
            <td>${h(v.emptyDir ? '临时目录' : v.hostPath ? v.hostPath.path : v.persistentVolumeClaim ? v.persistentVolumeClaim.claimName : v.configMap ? v.configMap.name : v.secret ? v.secret.secretName : '—')}</td></tr>`).join('') || '<tr><td colspan="3" class="empty">无存储卷</td></tr>'}</tbody></table></div>
        <div class="wl-sub-title">挂载点</div>
        <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>卷</th><th>路径</th><th>只读</th></tr></thead>
          <tbody>${volumeMounts.map((m) => `<tr><td>${h(m.name)}</td><td>${h(m.mountPath)}</td><td>${m.readOnly ? '是' : '否'}</td></tr>`).join('') || '<tr><td colspan="3" class="empty">无挂载</td></tr>'}</tbody></table></div>
        ${(cfgRefs.length || secretRefs.length) ? `<div class="wl-sub-title">配置引用</div><div class="k8s-labels">${[...cfgRefs, ...secretRefs].map((x) => chip(x)).join('')}</div>
          <div class="page-notice">Secret 的 value 不在此展示明文，请到 YAML 页签查看。</div>` : ''}`;
    }
    return codeBlock(JSON.stringify(obj, null, 2), 'Pod YAML');
  }

  modal(`容器组 · ${namespace}/${name}`, body, null, 1000);
  // 页签与动作绑定
  modalRoot.querySelectorAll('[data-action="pod-tab"]').forEach((btn) => btn.addEventListener('click', () => {
    POD.state.tab = btn.dataset.tab;
    modalRoot.querySelectorAll('.wl-tabs .tab').forEach((x) => x.classList.toggle('active', x === btn));
    const bodyEl = document.getElementById('pod-tab-body');
    if (bodyEl) bodyEl.innerHTML = renderPodTab();
  }));
}

/* ============================ 注入调试容器 ============================ */
function openDebugInjectDialog(podName, namespace) {
  const containers = (POD.state.detail && POD.state.detail.containers) || [];
  modal('注入调试容器', `
    <form id="modal-form" class="form-stack">
      <div class="field"><label>调试镜像</label><input class="input" name="image" required value="busybox:1.36" placeholder="busybox:1.36"/>
        <div class="field-help">用于临时排查的镜像，需在目标节点可拉取。</div></div>
      <div class="field"><label>容器名称</label><input class="input" name="name" value="debugger" placeholder="debugger"/></div>
      <div class="field"><label>Shell 命令</label><input class="input" name="command" value="/bin/sh" placeholder="/bin/sh 或 sh -c 'ls /'"/>
        <div class="field-help">多个参数用空格分隔；调试容器启动后不可修改命令。</div></div>
      <div class="field"><label>目标容器（可选）</label><select class="select" name="target">
        <option value="">（不指定）</option>
        ${containers.map((c) => `<option value="${h(c.name)}">${h(c.name)}</option>`).join('')}
      </select><div class="field-help">指定后调试容器会加入该容器的命名空间（进程命名空间共享）。</div></div>
      <div class="modal-footer"><button class="button" type="button" data-action="close-modal">取消</button>
        <button class="button primary" type="submit">${I('check')} 确认注入</button></div>
    </form>`, async (data) => {
    const command = String(data.command || '/bin/sh').trim().split(/\s+/);
    const r = await podApi(`/clusters/${cid()}/pods/ephemeral`, 'POST', {
      namespace, pod: podName,
      image: data.image, name: data.name || 'debugger',
      command, target: data.target ? [data.target] : [], stdin: true, tty: true
    });
    toast('调试容器已注入，正在等待启动…');
    closeModal();
    // 轮询调试容器状态
    await waitDebugContainer(podName, namespace, data.name || 'debugger');
  }, 560);
}

/** 等待调试容器进入 Running */
async function waitDebugContainer(podName, namespace, name) {
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const r = await podApi(`/clusters/${cid()}/pods/ephemeral?namespace=${encodeURIComponent(namespace)}&pod=${encodeURIComponent(podName)}`);
      const hit = (r.containers || []).find((c) => c.name === name);
      if (hit && hit.state === 'Running') {
        toast(`调试容器 ${name} 已就绪`);
        return hit;
      }
      if (hit && /Error|ErrImagePull|CreateContainerConfigError/i.test(hit.state)) {
        toast(`调试容器启动失败：${hit.state}${hit.stateMessage ? ' ' + hit.stateMessage : ''}`, true);
        return hit;
      }
    } catch { /* 继续等待 */ }
  }
  toast('调试容器启动超时，请稍后在容器组详情查看状态', true);
  return null;
}

/* ============================ 交互 ============================ */
const podClicks = {
  'pod-detail': (el) => openPodDetail(el.dataset.name, el.dataset.ns),
  'pod-debug-inject': (el) => openDebugInjectDialog(el.dataset.name, el.dataset.ns),
  'k8s-pod-detail': (el) => openPodDetail(el.dataset.name, el.dataset.ns)
};

POD.clicks = podClicks;
