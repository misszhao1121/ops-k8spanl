'use strict';
/**
 * registry.js — 观星运维平台 · 镜像仓库管理前端
 *
 * 页面：
 *   registry-connections  镜像仓库连接管理（新增/编辑/测试/删除）
 *   registry-images       镜像浏览、上传与下载
 *
 * 以经典脚本方式挂载到 app.js 的全局环境（h / I / api / toast / modal / pages / SUBTITLES 等）。
 */
const REG = {
  state: { registries: [], activeId: '', repos: [], tags: [], manifest: null, view: 'connections' }
};
window.REG = REG;

const rapi = (path, method = 'GET', data) => api('/registry' + path, method, data);

/* ============================ 仓库连接页 ============================ */
async function registryConnectionsPage() {
  const data = await rapi('/registries');
  REG.state.registries = data.registries || [];
  const rows = REG.state.registries.map((r) => `<tr>
    <td class="name-col"><b>${h(r.name)}</b>${r.remark ? `<div class="k8s-sub">${h(r.remark)}</div>` : ''}</td>
    <td>${h(r.url)}${r.insecure ? chip('HTTP 明文', 'amber') : ''}${r.tlsInsecure ? chip('跳过证书校验', 'amber') : ''}</td>
    <td>${h(r.username || '—')}</td>
    <td>${r.defaultRegistry ? `<span class="k8s-sub">${h(r.defaultRegistry)}</span>` : '—'}</td>
    <td>${fmt(r.createdAt)}</td>
    <td><div class="inline-actions">
      <button class="button small" data-action="reg-test" data-id="${h(r.id)}">测试连接</button>
      <button class="button small" data-action="reg-browse" data-id="${h(r.id)}">浏览镜像</button>
      <button class="button small" data-action="reg-edit" data-id="${h(r.id)}">编辑</button>
      <button class="button small danger" data-action="reg-del" data-id="${h(r.id)}">${I('trash')}</button>
    </div></td></tr>`).join('');
  return `<div class="toolbar"><div><div class="content-title">镜像仓库连接</div>
      <div class="content-note">支持 Docker Registry v2（Harbor / registry:2 / 云厂商镜像仓库）。凭据保存在服务端 data/registry-credentials.json，不进入 /api/state 与备份快照。</div></div>
      <button class="button primary" data-action="reg-add">${I('plus')} 接入仓库</button></div>
    <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>名称</th><th>地址</th><th>账号</th><th>默认镜像域名</th><th>创建时间</th><th>操作</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="6"><div class="empty">还没有接入镜像仓库。点击右上角「接入仓库」添加第一个连接。</div></td></tr>'}</tbody></table></div>
    <p class="page-notice" style="margin-top:12px">
      连接后可在「镜像浏览」中查看仓库目录与标签，支持<b>下载镜像</b>（导出为 docker-archive，<code>docker load</code> 可直接导入）与<b>上传镜像</b>（<code>docker save</code> 导出的 tar 推送到仓库）。
    </p>`;
}

function registryForm(existing) {
  const r = existing || { name: '', url: '', username: '', password: '', insecure: false, tlsInsecure: false, defaultRegistry: '', remark: '' };
  // 注意：formModal 用 initial 对象回填字段（不是字段上的 value 属性）
  const initial = {
    name: r.name, url: r.url, username: r.username, password: '',
    defaultRegistry: r.defaultRegistry || '', remark: r.remark || '',
    insecure: r.insecure, tlsInsecure: r.tlsInsecure
  };
  formModal(existing ? `编辑仓库连接 · ${r.name}` : '接入镜像仓库', [
    { name: 'name', label: '连接名称', required: true, help: '便于识别的名称，例如「公司 Harbor」' },
    { name: 'url', label: '仓库地址', required: true, help: '如 harbor.innoai.tech 或 https://harbor.innoai.tech（可含路径前缀）' },
    { name: 'username', label: '账号', help: 'Harbor 机器人账号或用户名' },
    { name: 'password', label: '密码 / Token', type: 'password', help: existing ? '留空表示不修改' : '私有仓库必填' },
    { name: 'defaultRegistry', label: '默认镜像域名', help: '推送镜像时使用的前缀，如 harbor.innoai.tech' },
    { name: 'remark', label: '备注' },
    { name: 'insecure', label: '使用 HTTP 明文连接', type: 'checkbox' },
    { name: 'tlsInsecure', label: '跳过 TLS 证书校验（自签名）', type: 'checkbox' }
  ], initial, async (data) => {
    if (existing) {
      await rapi(`/registries/${existing.id}`, 'PUT', data);
      toast('仓库连接已更新');
    } else {
      await rapi('/registries', 'POST', data);
      toast('镜像仓库接入成功');
    }
    REG.state.view = 'connections';
    refreshView();
  }, 620);
}

/* ============================ 镜像浏览页 ============================ */
async function registryImagesPage() {
  const data = await rapi('/registries');
  REG.state.registries = data.registries || [];
  if (!REG.state.registries.length) {
    return `<div class="toolbar"><div><div class="content-title">镜像浏览</div></div>
        <button class="button primary" data-action="reg-add">${I('plus')} 接入仓库</button></div>
      <div class="panel"><div class="empty">还没有接入镜像仓库。先到「镜像仓库连接」添加连接，再回来浏览与传输镜像。</div></div>`;
  }
  const active = REG.state.registries.find((r) => r.id === REG.state.activeId) || REG.state.registries[0];
  REG.state.activeId = active.id;
  if (!REG.state.repos.length || REG.state.reposFor !== active.id) {
    try {
      const repos = await rapi(`/registries/${active.id}/repos`);
      REG.state.repos = repos.repositories || [];
      REG.state.reposFor = active.id;
      REG.state.listable = repos.listable !== false;
      REG.state.hint = repos.hint || '';
    } catch (e) {
      REG.state.repos = [];
      REG.state.reposFor = active.id;
      REG.state.listable = false;
      REG.state.hint = '';
      REG.state.reposError = e.message;
    }
  }
  const picker = `<select class="select" id="reg-pick">${REG.state.registries.map((r) => `<option value="${h(r.id)}" ${r.id === active.id ? 'selected' : ''}>${h(r.name)} · ${h(r.url)}</option>`).join('')}</select>`;
  const manual = `<div class="toolbar" style="margin-top:10px"><div class="toolbar-left">
      <input class="input search" id="reg-manual-repo" placeholder="直接输入仓库路径，如 library/nginx 或 team/api" value="${h(REG.state.manualRepo || '')}"/>
      <button class="button small" data-action="reg-manual">查看标签</button></div>
      <div class="toolbar-right"><span class="k8s-meta">输入完整仓库路径可直接查看标签并下载镜像</span></div></div>`;
  const searchBox = `<div class="toolbar" style="margin-top:10px"><div class="toolbar-left">
      <input class="input search" id="reg-search-q" placeholder="关键字模糊搜索镜像，如 nginx、sentry、ai-adapter" value="${h(REG.state.searchQuery || '')}"/>
      <button class="button small primary" data-action="reg-search">${I('search')} 搜索</button>
      ${REG.state.searchQuery ? `<button class="button small" data-action="reg-search-clear">清除</button>` : ''}</div>
      <div class="toolbar-right"><span class="k8s-meta">${REG.state.searchTotal !== null ? `匹配 ${REG.state.searchTotal} 个仓库` : '按关键字查找所有匹配镜像'}</span></div></div>`;
  const repoRows = REG.state.repos.map((repo) => `<tr>
    <td class="name-col"><b>${h(repo.name)}</b>${repo.project ? `<div class="k8s-sub">项目 ${h(repo.project)}</div>` : ''}</td>
    <td><span class="k8s-sub">${(repo.tags || []).slice(0, 6).map((t) => h(t)).join('、') || '—'}${repo.tags && repo.tags.length > 6 ? ` 等 ${repo.tags.length} 个标签` : ''}</span></td>
    <td><div class="inline-actions">
      <button class="button small" data-action="reg-tags" data-repo="${h(repo.name)}">标签</button>
      <button class="button small primary" data-action="reg-pull" data-repo="${h(repo.name)}">${I('download')} 下载镜像</button>
    </div></td></tr>`).join('');
  const tagRows = REG.state.tags.map((t) => `<tr>
    <td class="name-col"><b>${h(t.tag)}</b></td>
    <td>${t.size ? (t.size / 1048576).toFixed(1) + ' MB' : '—'}</td>
    <td>${t.digest ? `<span class="k8s-sub">${h(String(t.digest).slice(0, 26))}…</span>` : '—'}</td>
    <td>${t.updatedAt ? fmt(t.updatedAt) : '—'}</td>
    <td><div class="inline-actions">
      <button class="button small" data-action="reg-detail" data-repo="${h(t.repo)}" data-tag="${h(t.tag)}">详情</button>
      <button class="button small primary" data-action="reg-pull" data-repo="${h(t.repo)}" data-tag="${h(t.tag)}">${I('download')} 下载</button>
    </div></td></tr>`).join('');
  const mf = REG.state.manifest;
  const mfHTML = mf ? `<div class="panel" style="margin-top:12px"><div class="panel-head"><div><div class="panel-title">镜像详情 · ${h(mf.repo)}:${h(mf.reference)}</div>
      <div class="panel-desc">${h(mf.mediaType)} · ${mf.isList ? `${(mf.platforms || []).length} 个平台（多架构）` : `${mf.layers.length} 层`}</div></div></div>
      ${mf.isList ? `<div class="page-notice" style="margin-bottom:10px">多架构镜像：下载时需选择平台（下载按钮会弹出选择框）。</div>
      ${tableHTML([
    { title: '平台', render: (p) => `<b>${h(p.platform)}</b>` },
    { title: '系统 / 架构', render: (p) => `${h(p.os || '—')} / ${h(p.arch || '—')}` },
    { title: 'Digest', render: (p) => `<span class="k8s-sub">${h(String(p.digest || '').slice(0, 26))}…</span>` },
    { title: '操作', render: (p) => `<button class="button small primary" data-action="reg-pull" data-repo="${h(mf.repo)}" data-tag="${h(mf.reference)}" data-platform="${h(p.platform)}">${I('download')} 下载此平台</button>` }
  ], mf.platforms || [], '无平台信息')}` : tableHTML([
    { title: '层', render: (l) => `<span class="k8s-sub">${h(String(l.digest).slice(0, 26))}…</span>` },
    { title: '大小', render: (l) => l.size ? (l.size / 1048576).toFixed(1) + ' MB' : '—' },
    { title: '平台', render: (l) => h(l.platform || '—') },
    { title: '类型', render: (l) => h(String(l.mediaType || '').split('.').pop()) }
  ], mf.layers, '无层信息')}</div>` : '';
  return `<div class="toolbar"><div class="toolbar-left">${picker}
      <input class="input search" placeholder="筛选仓库名，如 nginx" data-reg-filter="repo" value="${h(REG.state.repoFilter || '')}"/>
      <button class="button small" data-action="reg-refresh">${I('refresh')}</button></div>
      <div class="toolbar-right"><button class="button" data-action="reg-upload" data-id="${h(active.id)}">${I('plus')} 上传镜像</button>
      <button class="button" data-action="reg-switch">${I('box')} 仓库连接</button></div></div>
    ${REG.state.reposError ? `<div class="mode-bar">${I('alert')} 读取仓库列表失败：${h(REG.state.reposError)}</div>` : ''}
    ${REG.state.listable === false ? `<div class="mode-bar">${I('info')} ${h(REG.state.hint || '当前账号无法列举仓库目录（缺少 catalog 权限），请使用下方搜索或直接输入仓库路径。')}</div>` : ''}
    ${searchBox}
    ${manual}
    <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>仓库</th><th>标签</th><th>操作</th></tr></thead>
      <tbody>${repoRows || `<tr><td colspan="3"><div class="empty">${REG.state.searchQuery ? '没有匹配的镜像，换个关键字试试' : (REG.state.listable === false ? '当前账号无法列举仓库，请使用上方搜索或输入仓库路径' : '仓库为空或无读取权限')}</div></td></tr>`}</tbody></table></div>
    ${REG.state.tags.length ? `<div class="panel table-shell" style="padding:0;margin-top:12px"><table class="data-table"><thead><tr><th>标签</th><th>大小</th><th>Digest</th><th>更新时间</th><th>操作</th></tr></thead>
      <tbody>${tagRows}</tbody></table></div>` : ''}
    ${mfHTML}`;
}

/* ============================ 交互 ============================ */
/**
 * 多架构镜像的平台选择框。返回 Promise<string|null>（选中的 platform，如 linux/amd64）。
 */
function pickPlatform(platforms) {
  return new Promise((resolve) => {
    const rows = platforms.map((p, i) => `<tr>
      <td class="name-col"><b>${h(p.platform)}</b></td>
      <td>${h(p.os || '—')} / ${h(p.arch || '—')}</td>
      <td><span class="k8s-sub">${h(String(p.digest || '').slice(0, 26))}…</span></td>
      <td><button class="button small primary" data-plat="${h(p.platform)}" data-i="${i}">选择</button></td></tr>`).join('');
    modal('选择镜像平台', `<div class="page-notice" style="margin-bottom:12px">该镜像是<b>多架构</b>（manifest list），下载时需要指定目标平台。常见对应关系：linux/amd64 → x86_64 主机；linux/arm64 → ARM 主机。</div>
      <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>平台</th><th>系统 / 架构</th><th>Digest</th><th>操作</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
      <div class="modal-footer"><button class="button" data-action="close-modal">取消</button></div>`, null, 720);
    const root = document.getElementById('modal-root');
    root.querySelectorAll('[data-plat]').forEach((btn) => btn.addEventListener('click', () => {
      const val = btn.dataset.plat;
      closeModal();
      resolve(val);
    }));
    // 取消 / 关闭弹窗 → 返回 null
    const observer = new MutationObserver(() => {
      if (!document.getElementById('modal-root').innerHTML.trim()) { observer.disconnect(); resolve(null); }
    });
    observer.observe(document.getElementById('modal-root'), { childList: true, subtree: true });
  });
}

const regClicks = {
  'reg-add': () => registryForm(null),
  'reg-edit': (el) => {
    const r = REG.state.registries.find((x) => x.id === el.dataset.id);
    if (r) registryForm(r);
  },
  'reg-del': (el) => {
    const r = REG.state.registries.find((x) => x.id === el.dataset.id);
    if (!r) return;
    if (!confirm(`确认删除仓库连接「${r.name}」？\n该操作只删除本地凭据，不影响仓库内的镜像。`)) return;
    rapi(`/registries/${r.id}`, 'DELETE').then(() => { toast('已删除'); refreshView(); }).catch((e) => toast(e.message, true));
  },
  'reg-test': (el) => {
    const btn = el;
    const old = btn.textContent;
    btn.disabled = true; btn.textContent = '测试中…';
    rapi(`/registries/${el.dataset.id}/test`, 'POST', {}).then((r) => {
      toast(`连接成功：${r.repoCount ? r.repoCount + ' 个仓库' : '仓库可访问'}${r.ping && r.ping.authRequired ? '（需要认证，凭据有效）' : ''}`);
    }).catch((e) => toast(e.message, true)).finally(() => { btn.disabled = false; btn.textContent = old; });
  },
  'reg-browse': (el) => { REG.state.activeId = el.dataset.id; REG.state.repos = []; REG.state.tags = []; REG.state.manifest = null; go('registry-images'); },
  'reg-switch': () => go('registry-connections'),
  'reg-search': async () => {
    const input = document.getElementById('reg-search-q');
    const q = (input && input.value || '').trim();
    if (!q) return toast('请输入搜索关键字', true);
    REG.state.searchQuery = q;
    toast('正在搜索…');
    try {
      const data = await rapi(`/registries/${REG.state.activeId}/search?q=${encodeURIComponent(q)}&limit=100`);
      REG.state.repos = data.repositories || [];
      REG.state.searchTotal = data.total || REG.state.repos.length;
      REG.state.reposError = '';
      REG.state.listable = true;   // 搜索模式不再显示「无法列举」提示
      refreshView();
      toast(`找到 ${REG.state.repos.length} 个匹配仓库`);
    } catch (e) {
      REG.state.reposError = e.message;
      REG.state.repos = [];
      refreshView();
      toast(e.message, true);
    }
  },
  'reg-search-clear': () => {
    REG.state.searchQuery = '';
    REG.state.searchTotal = null;
    REG.state.repos = [];
    REG.state.reposFor = '';
    refreshView();
  },
  'reg-manual': async (el) => {
    const input = document.getElementById('reg-manual-repo');
    const repo = (input && input.value || '').trim();
    if (!repo) return toast('请输入仓库路径', true);
    REG.state.manualRepo = repo;
    // 走搜索接口：完整路径会被直接解析（覆盖不可列举但按仓库授权的项目）
    REG.state.searchQuery = repo;
    try {
      const data = await rapi(`/registries/${REG.state.activeId}/search?q=${encodeURIComponent(repo)}&limit=100`);
      REG.state.repos = (data.repositories || []).filter((r) => r.name === repo || r.name.endsWith(repo));
      if (!REG.state.repos.length) REG.state.repos = [{ name: repo, tags: [] }];
      REG.state.searchTotal = REG.state.repos.length;
      REG.state.listable = true;
      REG.state.reposError = '';
      refreshView();
      toast(REG.state.repos.length ? '已定位仓库' : '未找到该仓库（可能无权限）');
    } catch (e) { toast(e.message, true); }
  },
  'reg-refresh': () => { REG.state.repos = []; REG.state.tags = []; refreshView(); },
  'reg-tags': async (el) => {
    const id = REG.state.activeId;
    try {
      const data = await rapi(`/registries/${id}/tags?repo=${encodeURIComponent(el.dataset.repo)}`);
      REG.state.tags = (data.tags || []).map((t) => ({
        repo: el.dataset.repo,
        tag: typeof t === 'string' ? t : (t.name || t.tag || ''),
        digest: typeof t === 'string' ? '' : (t.digest || ''),
        size: typeof t === 'string' ? 0 : Number(t.size || 0),
        updatedAt: typeof t === 'string' ? '' : (t.last_modified || t.updatedAt || '')
      })).filter((t) => t.tag);
      REG.state.manifest = null;
      refreshView();
    } catch (e) { toast(e.message, true); }
  },
  'reg-detail': async (el) => {
    const id = REG.state.activeId;
    try {
      const data = await rapi(`/registries/${id}/manifest?repo=${encodeURIComponent(el.dataset.repo)}&tag=${encodeURIComponent(el.dataset.tag)}`);
      REG.state.manifest = data;
      refreshView();
    } catch (e) { toast(e.message, true); }
  },
  'reg-pull': async (el) => {
    const id = REG.state.activeId;
    const repo = el.dataset.repo;
    const tag = el.dataset.tag || 'latest';
    if (!repo) return toast('请先选择仓库', true);
    let platform = el.dataset.platform || '';
    // 多架构镜像：先读 manifest，若含多个平台则弹选择框
    if (!platform) {
      try {
        const mf = await rapi(`/registries/${id}/manifest?repo=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag)}`);
        if (mf.isList && (mf.platforms || []).length > 1) {
          const picked = await pickPlatform(mf.platforms);
          if (!picked) return;                       // 用户取消
          platform = picked;
        }
      } catch (e) { /* 读不到 manifest 时按单架构继续下载 */ }
    }
    const platformNote = platform ? `\n平台：${platform}` : '';
    if (!confirm(`确认下载镜像 ${repo}:${tag}？${platformNote}\n将导出为 docker-archive（tar）文件，可用 docker load 导入。`)) return;
    toast('正在下载镜像，请稍候…');
    try {
      const qs = new URLSearchParams({ repo, tag });
      if (platform) qs.set('platform', platform);
      const res = await fetch(`/api/registry/registries/${id}/pull?${qs}`, { headers: { Cookie: document.cookie } });
      if (!res.ok) { const t = await res.json().catch(() => ({})); throw new Error(t.error || `下载失败（${res.status}）`); }
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${repo.replace(/[\\/]/g, '_')}-${tag}${platform ? '-' + platform.replace(/[\\/]/g, '_') : ''}.tar`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      toast(`镜像已下载（${(blob.size / 1048576).toFixed(1)} MB${platform ? '，平台 ' + platform : ''}）`);
    } catch (e) { toast(e.message, true); }
  },
  'reg-upload': (el) => {
    const id = el.dataset.id || REG.state.activeId;
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.tar,.tar.gz,.tgz';
    input.addEventListener('change', async () => {
      const file = input.files[0];
      if (!file) return;
      const repo = prompt(`上传到哪个仓库路径？\n例如 library/nginx（将推送 ${file.name}）`, '');
      if (!repo) return;
      const tag = prompt('标签（tag）', 'latest');
      if (!tag) return;
      if (!confirm(`确认上传 ${file.name}（${(file.size / 1048576).toFixed(1)} MB）到 ${repo}:${tag}？`)) return;
      toast('正在上传镜像…');
      try {
        const buf = await file.arrayBuffer();
        const q = new URLSearchParams({ repo, tag, confirm: '1' });
        const res = await fetch(`/api/registry/registries/${id}/push?${q}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream', Cookie: document.cookie },
          body: buf
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `上传失败（${res.status}）`);
        toast(`上传完成：${(data.tags || []).join(', ')}`);
        REG.state.repos = []; refreshView();
      } catch (e) { toast(e.message, true); }
    });
    input.click();
  }
};

/* 页面与副标题注册 */
REG.clicks = regClicks;
Object.assign(pages, {
  'registry-connections': registryConnectionsPage, 'registry-images': registryImagesPage
});
Object.assign(SUBTITLES, {
  'registry-connections': '镜像仓库地址、账号与连接测试', 'registry-images': '浏览仓库镜像，支持上传与下载'
});

/* 挂载：绑定选择器与筛选框 */
REG.mount = (page) => {
  const content = document.getElementById('content');
  if (!content) return;
  const pick = content.querySelector('#reg-pick');
  if (pick) pick.addEventListener('change', () => { REG.state.activeId = pick.value; REG.state.repos = []; REG.state.tags = []; REG.state.manifest = null; refreshView(); });
};
