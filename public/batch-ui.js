'use strict';
/**
 * batch-ui.js — 批量标签/注解编辑 + 克隆工作负载（Kuboard 运维能力）
 *
 * 入口：
 *   - 工作负载列表勾选后「批量编辑标签/注解」
 *   - 行内「克隆」按钮
 */
const BATCH = { state: { selected: new Map(), mode: 'label' } };
window.BATCH = BATCH;

/** 记录当前页勾选的资源：key = kind|namespace|name */
function batchKey(kind, ns, name) { return `${kind}|${ns || ''}|${name}`; }
function batchToggle(kind, ns, name, on) {
  const k = batchKey(kind, ns, name);
  if (on) BATCH.state.selected.set(k, { kind, namespace: ns || '', name });
  else BATCH.state.selected.delete(k);
}
function batchClear() { BATCH.state.selected.clear(); }
function batchItems() { return [...BATCH.state.selected.values()]; }

/* ============================ 批量编辑对话框 ============================ */
function openBatchMetaDialog(mode) {
  const items = batchItems();
  if (!items.length) return toast('请先勾选要编辑的资源', true);
  const isLabel = mode !== 'annotate';
  const listHtml = items.map((it) => `<tr>
    <td>${h(it.kind)}</td><td>${h(it.namespace || '—')}</td><td><b>${h(it.name)}</b></td></tr>`).join('');
  modal(`批量${isLabel ? '标签' : '注解'}编辑（${items.length} 个资源）`, `
    <form id="modal-form" class="form-stack">
      <div class="field"><label>操作模式</label>
        <select class="select" name="mode"><option value="label" ${isLabel ? 'selected' : ''}>设置标签</option><option value="annotate" ${!isLabel ? 'selected' : ''}>设置注解</option></select></div>
      <div class="field"><label>键值对（每行一条：key=value；值为空表示删除该键）</label>
        <textarea class="textarea" name="patch" rows="6" spellcheck="false" placeholder="app=my-app&#10;env=prod&#10;owner="></textarea>
        <div class="field-help">键需符合 K8S 规范（字母数字开头，可含 - . _ /）。留空的值表示删除该键。</div></div>
      <div class="field"><label>要删除的键（逗号分隔，可选）</label>
        <input class="input" name="remove" placeholder="old-label, deprecated"/></div>
      <div class="field"><label>目标资源</label>
        <div class="panel table-shell" style="max-height:200px;overflow:auto;padding:0"><table class="data-table"><thead><tr><th>类型</th><th>命名空间</th><th>名称</th></tr></thead><tbody>${listHtml}</tbody></table></div></div>
      <div class="modal-footer"><button class="button" type="button" data-action="close-modal">取消</button>
        <button class="button primary" type="submit">${I('check')} 应用到 ${items.length} 个资源</button></div>
    </form>`, async (data) => {
    const patch = {};
    for (const line of String(data.patch || '').split('\n')) {
      const s = line.trim();
      if (!s) continue;
      const idx = s.indexOf('=');
      if (idx < 0) throw new Error(`格式错误：${s}（应为 key=value）`);
      const k = s.slice(0, idx).trim();
      const v = s.slice(idx + 1).trim();
      if (!k) throw new Error(`格式错误：${s}`);
      patch[k] = v;
    }
    const remove = String(data.remove || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!Object.keys(patch).length && !remove.length) throw new Error('请填写要修改的键值或要删除的键');
    const res = await kapi(`/clusters/${cid()}/batch-meta`, 'POST', {
      mode: data.mode === 'annotate' ? 'annotate' : 'label',
      items: batchItems(), patch, remove
    });
    if (res.succeeded < res.total) {
      toast(`完成 ${res.succeeded}/${res.total}，失败 ${res.total - res.succeeded} 个`, true);
    } else {
      toast(`已更新 ${res.succeeded} 个资源的${data.mode === 'annotate' ? '注解' : '标签'}`);
    }
    batchClear();
    refreshView();
  }, 720);
}

/* ============================ 克隆对话框 ============================ */
function openCloneDialog(kind, ns, name) {
  modal(`克隆 ${kind} · ${ns}/${name}`, `
    <form id="modal-form" class="form-stack">
      <div class="field"><label>新资源名称</label><input class="input" name="newName" required placeholder="${h(name)}-copy"/>
        <div class="field-help">仅小写字母、数字、点与短横线。</div></div>
      <div class="field"><label>目标命名空间</label><input class="input" name="namespace" value="${h(ns || '')}"/></div>
      ${['deployments', 'statefulsets', 'jobs', 'cronjobs'].includes(kind) ? `<div class="field"><label>副本数</label><input class="input" type="number" name="replicas" min="0" max="2000" placeholder="沿用原设置"/></div>` : ''}
      <div class="field"><label>标签处理</label>
        <label class="k8s-check" style="display:flex;align-items:center;gap:8px"><input type="checkbox" name="stripLabels" checked/> 加上「gx-cloned-from」来源标记</label>
        <label class="k8s-check" style="display:flex;align-items:center;gap:8px"><input type="checkbox" name="renameLabels" checked/> 模板标签中的同名标签同步改名</label></div>
      <div class="field"><label>说明</label>
        <div class="field-help">克隆会复制原资源的完整配置（不含状态与服务器生成字段），并跳过 selector 中与旧名称绑定的部分。Service 克隆不会复制 ClusterIP。</div></div>
      <div class="modal-footer"><button class="button" type="button" data-action="close-modal">取消</button>
        <button class="button primary" type="submit">${I('check')} 克隆</button></div>
    </form>`, async (data) => {
    const res = await kapi(`/clusters/${cid()}/clone`, 'POST', {
      kind, name, namespace: ns, newName: data.newName,
      targetNamespace: data.namespace,
      replicas: data.replicas === '' || data.replicas === undefined ? undefined : Number(data.replicas),
      stripLabels: data.stripLabels !== false,
      renameLabels: data.renameLabels !== false
    });
    toast(res.message || '克隆成功');
    refreshView();
  }, 620);
}

/* ============================ 交互 ============================ */
const batchClicks = {
  'k8s-batch-label': () => openBatchMetaDialog('label'),
  'k8s-batch-annotate': () => openBatchMetaDialog('annotate'),
  'k8s-batch-clear': () => { batchClear(); toast('已清空选择'); refreshView(); },
  'k8s-clone': (el) => openCloneDialog(el.dataset.kind, el.dataset.ns, el.dataset.name)
};

BATCH.clicks = batchClicks;
// 暴露给 app.js 的 change 处理器
window.BATCH = BATCH;
BATCH.batchToggle = batchToggle;
BATCH.batchClear = batchClear;
BATCH.batchItems = batchItems;
