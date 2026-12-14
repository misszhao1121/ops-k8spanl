'use strict';
/**
const h = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

 * llm-ui.js — 第三方大模型接口配置
 *
 * 页面：
 *   llm-providers  配置第三方大模型（地址、密钥、模型、温度、超时），设为默认
 */
const LLM = { state: { providers: [], editing: null } };
window.LLM = LLM;

const llmApi = (path, method = 'GET', data) => api('/llm' + path, method, data);

async function llmProvidersPage() {
  try {
    const r = await llmApi('/providers');
    LLM.state.providers = r.providers || [];
  } catch (e) {
    LLM.state.providers = [{ id: 'builtin', name: '观星本地规则', kind: 'builtin', base_url: '', model: 'builtin', temperature: 0.7, timeout_sec: 30, is_active: true }];
  }
  const active = LLM.state.providers.find((p) => p.is_active);
  return `<div class="toolbar"><div><div class="content-title">大模型接口配置</div>
      <div class="content-note">配置第三方大模型后，「观星 AI 运维」问答框将调用真实生成模型；未配置时自动回退本地规则问答。</div></div>
      <div class="toolbar-right"><button class="button primary" data-action="llm-new">${I('plus')} 添加接口</button></div></div>
    <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>接口名称</th><th>类型</th><th>接口地址</th><th>模型</th><th>温度</th><th>状态</th><th>操作</th></tr></thead>
    <tbody>${LLM.state.providers.map((p) => `<tr><td class="strong">${h(p.name)}</td><td>${kindLabel(p.kind)}</td><td>${h(p.base_url || '本地')}</td><td>${h(p.model)}</td><td>${p.temperature}</td><td>${p.is_active ? '<span class="badge green">默认</span>' : '<span class="badge">备用</span>'}</td><td><div class="inline-actions">
      <button class="button small" data-action="llm-test" data-id="${h(p.id)}">${I('refresh')} 测试连接</button>
      <button class="button small" data-action="llm-edit" data-id="${h(p.id)}">${I('edit')}</button>
      ${!p.is_active ? `<button class="button small" data-action="llm-set" data-id="${h(p.id)}">${I('check')} 设为默认</button>` : ''}
      <button class="button small danger" data-action="llm-delete" data-id="${h(p.id)}">${I('trash')}</button>
    </div></td></tr>`).join('') || '<tr><td colspan="7"><div class="empty">尚未配置任何接口，使用本地规则问答</div></td>'}</tbody></table></div>
    <div class="page-notice" style="margin-top:12px">提示：接口地址填到域名即可（如 <code>https://api.moonshot.cn</code> 或 <code>https://api.openai.com/v1</code> 均可识别），平台自动拼接 <code>/v1/chat/completions</code>。配置后请点「测试连接」验证地址与密钥。</div>`;
}

function kindLabel(k) {
  return { builtin: '本地规则', openai: 'OpenAI 兼容', azure: 'Azure OpenAI' }[k] || k;
}

const llmClicks = {
  'llm-new': () => llmModal(null),
  'llm-test': async (el) => {
    const p = LLM.state.providers.find((x) => x.id === el.dataset.id);
    if (!p) return;
    toast(`正在测试「${p.name}」…`);
    try {
      const r = await llmApi(`/providers/${p.id}/test`, 'POST', {});
      if (r.ok) {
        modal(`连接测试成功 · ${h(r.provider)}`, `<div class="form-stack"><div class="settings-row"><span>结果</span><span class="green">连接成功${r.latency ? `（${r.latency}ms）` : ''}</span></div><div class="settings-row"><span>模型回复</span><span>${h(r.reply)}</span></div></div><div class="modal-footer"><button class="button primary" data-action="close-modal">好的</button></div>`, null, 460);
      } else {
        modal(`连接测试失败 · ${h(r.provider)}`, `<div class="form-stack"><div class="page-notice" style="color:#c0392b"><b>${h(r.error)}</b></div><div class="field-help">常见原因：接口地址填错（填到域名即可，无需带 /chat/completions）、API 密钥无效或欠费、模型名称不存在、服务器网络无法访问该地址、超时过短。</div></div><div class="modal-footer"><button class="button primary" data-action="close-modal">知道了</button></div>`, null, 520);
      }
    } catch (e) { toast(e.message, true); }
  },
  'llm-edit': async (el) => {
    const p = LLM.state.providers.find((x) => x.id === el.dataset.id);
    if (!p) return;
    llmModal(p);
  },
  'llm-set': async (el) => {
    try {
      await llmApi(`/providers/${el.dataset.id}`, 'PATCH', { set_active: true });
      toast('已设为默认接口');
      refreshView();
    } catch (e) { toast(e.message, true); }
  },
  'llm-delete': async (el) => {
    if (!confirm('确定删除该接口？')) return;
    try {
      await llmApi(`/providers/${el.dataset.id}`, 'DELETE');
      toast('已删除');
      refreshView();
    } catch (e) { toast(e.message, true); }
  }
};

function llmModal(provider) {
  const isNew = !provider;
  const p = provider || { kind: 'openai', name: '', base_url: '', model: '', temperature: 0.7, timeout_sec: 60, is_active: false };
  const kindOpts = [
    { value: 'builtin', label: '本地规则（内置，无需密钥）' },
    { value: 'openai', label: 'OpenAI 兼容接口（标准 /v1/chat/completions）' },
    { value: 'azure', label: 'Azure OpenAI' }
  ];
  modal(isNew ? '添加大模型接口' : `编辑接口 · ${h(p.name)}`, `
    <form id="modal-form" class="form-stack">
      <div class="field"><label>接口名称</label><input class="input" name="name" value="${h(p.name)}" required/></div>
      <div class="field"><label>接口类型</label><select class="select" name="kind">${kindOpts.map((o) => `<option value="${o.value}"${o.value===p.kind?' selected':''}>${o.label}</option>`).join('')}</select></div>
      <div class="field" id="llm-field-base"><label>接口地址</label><input class="input" name="base_url" placeholder="例如 https://api.openai.com" value="${h(p.base_url)}" required/></div>
      <div class="field" id="llm-field-model"><label>模型名称</label><input class="input" name="model" placeholder="例如 gpt-4o-mini" value="${h(p.model)}" required/></div>
      <div class="field" id="llm-field-key"><label>API 密钥</label><input class="input" name="api_key" type="password" placeholder="${isNew ? '请输入密钥' : '留空表示不修改'}" autocomplete="off"/></div>
      <div class="field"><label>温度（Temperature）</label><input type="number" step="0.1" min="0" max="2" class="input" name="temperature" value="${p.temperature}"/></div>
      <div class="field"><label>超时（秒）</label><input type="number" min="5" max="300" class="input" name="timeout_sec" value="${p.timeout_sec}"/></div>
      <div class="field"><label><input type="checkbox" name="is_active"${p.is_active ? ' checked' : ''}/> 设为默认接口</label></div>
      <div class="modal-footer"><button class="button" type="button" data-action="close-modal">取消</button>
        <button class="button primary" type="submit">${I('check')} ${isNew ? '添加' : '保存'}</button></div>
    </form>`, async (data) => {
    const kind = data.kind;
    if (kind === 'builtin') { data.base_url = ''; data.model = 'builtin'; }
    if (!data.api_key) delete data.api_key;
    if (isNew) {
      await llmApi('/providers', 'POST', data);
    } else {
      await llmApi(`/providers/${provider.id}`, 'PATCH', data);
    }
    toast(isNew ? '接口已添加' : '接口已更新');
    refreshView();
  }, 520);

  // 切换类型时隐藏/显示地址与模型字段
  const kindSel = document.querySelector('#modal-form [name="kind"]');
  const toggle = () => {
    const k = kindSel.value;
    const show = k !== 'builtin';
    document.getElementById('llm-field-base').style.display = show ? '' : 'none';
    document.getElementById('llm-field-model').style.display = show ? '' : 'none';
    document.getElementById('llm-field-key').style.display = show ? '' : 'none';
  };
  kindSel.addEventListener('change', toggle);
  toggle();
}

LLM.clicks = llmClicks;
Object.assign(pages, { 'llm-providers': llmProvidersPage });
Object.assign(SUBTITLES, { 'llm-providers': '配置第三方大模型接口地址与密钥' });
