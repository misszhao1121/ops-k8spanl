'use strict';
/**
 * registry.js — 观星运维平台 · 镜像仓库管理前端
 *
 * 页面：
 *   registry-connections  镜像仓库连接管理（新增/编辑/测试/删除）
 *   registry-images       镜像浏览：Harbor 式 项目 → 仓库 → 标签 三级钻取，上传与下载
 *
 * 以经典脚本方式挂载到 app.js 的全局环境（h / I / api / toast / modal / pages / SUBTITLES 等）。
 */
const REG = {
  state: {
    registries: [], activeId: '', view: 'connections',
    // 浏览状态（Harbor 式钻取）
    navFor: '', level: 'projects', harbor: null, harborReason: '',
    projects: [], projectsTotal: 0, projectsFor: '',
    project: '', repos: [], reposTotal: 0, reposFor: '', reposPage: 1,
    repo: '', repoFull: '', tags: [], tagsFor: '',
    listable: true, hint: '', reposError: '',
    searchQuery: '', searchTotal: null, searchResults: [],
    manualRepo: '', repoFilter: '',
    manifest: null, projectsList: [],
  }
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

/* ============================ 镜像浏览页（Harbor 式三级钻取） ============================ */
function regFmtSize(n) {
  const v = Number(n);
  if (!v || v <= 0) return '—';
  if (v >= 1073741824) return (v / 1073741824).toFixed(1) + ' GB';
  return (v / 1048576).toFixed(1) + ' MB';
}

async function registryImagesPage() {
  const data = await rapi('/registries');
  REG.state.registries = data.registries || [];
  const st = REG.state;
  if (!st.registries.length) {
    return `<div class="toolbar"><div><div class="content-title">镜像浏览</div></div>
        <button class="button primary" data-action="reg-add">${I('plus')} 接入仓库</button></div>
      <div class="panel"><div class="empty">还没有接入镜像仓库。先到「镜像仓库连接」添加连接，再回来浏览与传输镜像。</div></div>`;
  }
  const active = st.registries.find((r) => r.id === st.activeId) || st.registries[0];
  st.activeId = active.id;

  // 切换连接 / 首次进入：重置钻取状态
  if (st.navFor !== active.id) {
    st.navFor = active.id;
    st.level = 'projects';
    st.harbor = null; st.harborReason = '';
    st.projects = []; st.projectsTotal = 0; st.projectsFor = '';
    st.project = ''; st.repos = []; st.reposTotal = 0; st.reposFor = ''; st.reposPage = 1;
    st.repo = ''; st.repoFull = ''; st.tags = []; st.tagsFor = '';
    st.listable = true; st.hint = ''; st.reposError = '';
    st.searchQuery = ''; st.searchTotal = null; st.searchResults = [];
    st.manifest = null;
  }

  /* ---------- 自动加载：项目列表（Harbor）或 catalog（非 Harbor） ---------- */
  if (st.level === 'projects' && st.projectsFor !== active.id) {
    try {
      const r = await rapi(`/registries/${active.id}/harbor/projects?page=1&pageSize=100`);
      if (r.harbor) {
        st.harbor = true;
        st.projects = r.projects || [];
        st.projectsTotal = r.total || st.projects.length;
        st.projectsFor = active.id;
      } else {
        st.harbor = false;
        st.harborReason = r.reason || '';
        st.projectsFor = active.id;
      }
    } catch (e) {
      st.harbor = false; st.harborReason = e.message; st.projectsFor = active.id;
    }
    if (st.harbor !== true) {
      // 非 Harbor：回退 Registry v2 catalog
      try {
        const cat = await rapi(`/registries/${active.id}/repos`);
        st.repos = cat.repositories || [];
        st.listable = cat.listable !== false;
        st.hint = cat.hint || '';
        st.reposFor = active.id;
      } catch (e) {
        st.repos = []; st.listable = false; st.reposError = e.message;
      }
    }
  }

  /* ---------- 按需加载：仓库列表 ---------- */
  const reposKey = `${active.id}|${st.project}|${st.reposPage}`;
  if (st.level === 'repos' && st.reposFor !== reposKey && st.harbor === true) {
    try {
      const r = await rapi(`/registries/${active.id}/harbor/repos?project=${encodeURIComponent(st.project)}&page=${st.reposPage}&pageSize=100`);
      const list = r.repositories || [];
      if (st.reposPage === 1) st.repos = list; else st.repos = st.repos.concat(list);
      st.reposTotal = r.total || st.repos.length;
      st.reposFor = reposKey;
    } catch (e) { st.reposError = e.message; st.reposFor = reposKey; }
  }

  /* ---------- 按需加载：标签列表 ---------- */
  const tagsKey = `${active.id}|${st.project}|${st.repoFull}`;
  if (st.level === 'tags' && st.tagsFor !== tagsKey) {
    try {
      if (st.harbor === true && st.project) {
        const r = await rapi(`/registries/${active.id}/harbor/tags?project=${encodeURIComponent(st.project)}&repo=${encodeURIComponent(st.repo)}`);
        st.tags = r.tags || [];
      } else {
        const r = await rapi(`/registries/${active.id}/tags?repo=${encodeURIComponent(st.repoFull)}&n=500`);
        st.tags = (r.tags || []).map((t) => ({ name: t, cached: null }));
      }
      st.tagsFor = tagsKey;
    } catch (e) { st.tags = []; st.tagsFor = tagsKey; st.tagsError = e.message; }
  }

  /* ---------- 顶部工具栏 ---------- */
  const picker = `<select class="select" id="reg-pick">${st.registries.map((r) => `<option value="${h(r.id)}" ${r.id === active.id ? 'selected' : ''}>${h(r.name)} · ${h(r.url)}</option>`).join('')}</select>`;
  const toolbar = `<div class="toolbar"><div class="toolbar-left">${picker}
      <button class="button small" data-action="reg-refresh">${I('refresh')} 刷新</button></div>
      <div class="toolbar-right"><button class="button" data-action="reg-upload" data-id="${h(active.id)}">${I('plus')} 上传镜像</button>
      <button class="button" data-action="reg-switch">${I('box')} 仓库连接</button></div></div>`;

  /* ---------- 搜索框（Harbor /search，按关键字找仓库） ---------- */
  const searchBox = `<div class="reg-searchbar"><div class="toolbar-left">
      <input class="input search" id="reg-search-q" placeholder="搜索镜像仓库，如 nginx、zot、exam-system" value="${h(st.searchQuery || '')}"/>
      <button class="button small primary" data-action="reg-search">${I('search')} 搜索</button>
      ${st.searchQuery ? `<button class="button small" data-action="reg-search-clear">清除搜索</button>` : ''}</div>
      <div class="toolbar-right"><span class="k8s-meta">${st.searchQuery ? `匹配 ${st.searchTotal} 个仓库` : '输入关键字跨项目查找仓库，或直接点下方项目浏览'}</span></div></div>`;

  /* ---------- 直接输入仓库路径（非 Harbor / 无列举权限时的兜底入口） ---------- */
  const manualBox = `<div class="reg-manualbar"><div class="toolbar-left">
      <input class="input search" id="reg-manual-repo" placeholder="直接输入仓库路径查看版本，如 ghcr.io/project-zot/zot 或 library/nginx" value="${h(st.manualRepo || '')}"/>
      <button class="button small" data-action="reg-manual">查看版本</button></div></div>`;

  /* ---------- 搜索结果（有搜索词时显示在列表上方） ---------- */
  let searchHtml = '';
  if (st.searchQuery && st.searchResults.length) {
    const srows = st.searchResults.map((r) => {
      const full = r.name || '';
      const proj = r.project || full.split('/')[0];
      const repoPath = full.indexOf(proj + '/') === 0 ? full.slice(proj.length + 1) : full;
      return `<tr>
        <td class="name-col"><b>${h(full)}</b></td>
        <td>${h(proj)}</td>
        <td><span class="k8s-sub">${(r.tags || []).slice(0, 5).map((t) => h(t)).join('、') || '—'}${(r.tags || []).length > 5 ? ` 等 ${r.tags.length} 个` : ''}</span></td>
        <td><button class="button small primary" data-action="reg-open-repo" data-project="${h(proj)}" data-repo="${h(repoPath)}" data-full="${h(full)}">查看版本</button></td>
      </tr>`;
    }).join('');
    searchHtml = `<div class="panel table-shell" style="padding:0;margin-bottom:12px">
      <div class="reg-panel-head">${I('search')} 搜索结果 · ${st.searchResults.length} 个仓库</div>
      <table class="data-table"><thead><tr><th>仓库</th><th>项目</th><th>标签</th><th>操作</th></tr></thead><tbody>${srows}</tbody></table></div>`;
  }

  /* ---------- 面包屑 ---------- */
  let crumb = '';
  const projLabel = st.project ? `项目 ${st.project}` : '';
  if (st.level === 'projects') {
    crumb = st.harbor === true
      ? `<div class="reg-crumb"><b>全部项目</b><span class="reg-crumb-count">${st.projectsTotal} 个项目</span></div>`
      : `<div class="reg-crumb"><b>仓库列表</b></div>`;
  } else if (st.level === 'repos') {
    crumb = `<div class="reg-crumb"><a class="reg-crumb-link" data-action="reg-back-projects">全部项目</a><span class="reg-crumb-sep">/</span><b>${h(st.project)}</b><span class="reg-crumb-count">${st.reposTotal} 个仓库</span></div>`;
  } else {
    const backLevel = st.harbor === true ? 'repos' : 'projects';
    crumb = `<div class="reg-crumb"><a class="reg-crumb-link" data-action="reg-back-projects">全部项目</a>${st.harbor === true ? `<span class="reg-crumb-sep">/</span><a class="reg-crumb-link" data-action="reg-back-repos">${h(st.project)}</a>` : ''}<span class="reg-crumb-sep">/</span><b>${h(st.repo)}</b><span class="reg-crumb-count">${st.tags.length} 个标签</span></div>`;
  }

  /* ---------- 主体内容 ---------- */
  let body = '';

  if (st.level === 'projects') {
    if (st.harbor === true) {
      // 项目卡片网格（Harbor 风格）
      const cards = st.projects.map((p) => `<div class="reg-project-card" data-action="reg-open-project" data-project="${h(p.name)}" data-name="${h(p.name)}">
          <div class="reg-proj-top"><span class="reg-proj-icon">${I('box')}</span><b class="reg-proj-name">${h(p.name)}</b>${p.public ? '<span class="badge green">公开</span>' : '<span class="badge">私有</span>'}</div>
          <div class="reg-proj-meta"><span>${h(p.repoCount)} 个仓库</span>${p.updateTime ? `<span>更新于 ${fmt(p.updateTime)}</span>` : ''}</div>
        </div>`).join('');
      body = `<div class="reg-project-toolbar"><input class="input search" id="reg-proj-filter" placeholder="筛选项目名，如 ai、ghcr.io" value="${h(st.projectsList || '')}"/></div>
        <div class="reg-projects" id="reg-projects">${cards || '<div class="empty">仓库中没有项目</div>'}</div>`;
    } else {
      // 非 Harbor：catalog 仓库列表（旧行为）
      const repoRows = st.repos.map((repo) => {
        const full = typeof repo === 'string' ? repo : repo.name;
        const proj = full.split('/')[0];
        const repoPath = full.indexOf(proj + '/') === 0 ? full.slice(proj.length + 1) : full;
        return `<tr>
          <td class="name-col"><b>${h(full)}</b></td>
          <td>${h(proj)}</td>
          <td><div class="inline-actions">
            <button class="button small primary" data-action="reg-open-repo" data-project="${h(proj)}" data-repo="${h(repoPath)}" data-full="${h(full)}">查看版本</button>
          </div></td></tr>`;
      }).join('');
      body = `${st.listable === false ? `<div class="mode-bar">${I('info')} ${h(st.hint || '当前账号无法列举仓库目录（缺少 catalog 权限），请使用上方搜索或直接输入仓库路径。')}</div>` : ''}
        ${st.reposError ? `<div class="mode-bar">${I('alert')} 读取仓库列表失败：${h(st.reposError)}</div>` : ''}
        <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>仓库</th><th>项目</th><th>操作</th></tr></thead>
        <tbody>${repoRows || `<tr><td colspan="3"><div class="empty">仓库为空或无读取权限，请使用上方搜索或直接输入仓库路径</div></td></tr>`}</tbody></table></div>`;
    }
  } else if (st.level === 'repos') {
    const rows = st.repos.map((r) => `<tr>
        <td class="name-col"><b>${h(r.name)}</b></td>
        <td>${h(r.artifactCount == null ? '—' : r.artifactCount)}</td>
        <td>${h(r.pullCount == null ? '—' : r.pullCount)}</td>
        <td>${r.updateTime ? fmt(r.updateTime) : '—'}</td>
        <td><button class="button small primary" data-action="reg-open-repo" data-project="${h(st.project)}" data-repo="${h(r.name)}" data-full="${h(r.fullName || (st.project + '/' + r.name))}">查看版本</button></td>
      </tr>`).join('');
    const more = st.repos.length < st.reposTotal
      ? `<div style="text-align:center;padding:12px"><button class="button" data-action="reg-more-repos">加载更多（已显示 ${st.repos.length} / ${st.reposTotal}）</button></div>` : '';
    body = `${st.reposError ? `<div class="mode-bar">${I('alert')} ${h(st.reposError)}</div>` : ''}
      <div class="reg-project-toolbar"><input class="input search" id="reg-repo-filter" placeholder="筛选仓库名，如 zot、exam" value=""/></div>
      <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>仓库</th><th>制品数</th><th>拉取次数</th><th>最近更新</th><th>操作</th></tr></thead>
      <tbody id="reg-repo-tbody">${rows || '<tr><td colspan="5"><div class="empty">该项目下没有仓库</div></td></tr>'}</tbody></table></div>${more}`;
  } else {
    // tags view
    const rows = st.tags.map((t) => {
      const plats = (t.platforms || []).join('、');
      const cachedTag = t.cached === true ? '<span class="badge green">已缓存</span>' : (t.cached === false ? '<span class="badge">按需拉取</span>' : '');
      return `<tr>
        <td class="reg-tag-name ${t.cached === true ? 'cached' : ''}">${h(t.name)}</td>
        <td class="reg-tag-meta">${regFmtSize(t.size)}</td>
        <td class="reg-tag-digest">${t.digest ? `<span title="${h(t.digest)}">${h(String(t.digest).slice(0, 20))}…</span>` : '—'}</td>
        <td class="reg-tag-meta">${plats ? h(plats) : '—'}</td>
        <td class="reg-tag-meta">${t.pushTime ? fmt(t.pushTime) : '—'}</td>
        <td class="reg-tag-status">${cachedTag}</td>
        <td class="reg-tag-actions"><div class="inline-actions">
          <button class="button small" data-action="reg-detail" data-repo="${h(st.repoFull)}" data-tag="${h(t.name)}">详情</button>
          <button class="button small primary" data-action="reg-pull" data-repo="${h(st.repoFull)}" data-tag="${h(t.name)}">${I('download')} 下载</button>
        </div></td></tr>`;
    }).join('');
    body = `${st.tagsError ? `<div class="mode-bar">${I('alert')} 读取标签失败：${h(st.tagsError)}</div>` : ''}
      <div class="reg-repo-head"><div><div class="reg-repo-title">${h(st.repoFull)}</div><div class="k8s-sub">${st.harbor === true ? '已缓存制品显示大小/摘要/平台与推送时间；其余标签按需从上游拉取后也可直接下载' : '点击「详情」查看镜像层结构，点击「下载」导出 docker-archive'}</div></div>
      <div class="toolbar-left"><input class="input search" id="reg-tag-filter" placeholder="筛选标签名，如 v2.0、latest" value=""/></div></div>
      <div class="panel table-shell reg-tags-panel" style="padding:0"><table class="data-table reg-tag-table"><thead><tr>
        <th>标签</th><th class="reg-tag-col-size">大小</th><th class="reg-tag-col-digest">摘要</th><th class="reg-tag-col-platform">平台</th>
        <th class="reg-tag-col-time">推送时间</th><th class="reg-tag-col-status">状态</th><th class="reg-tag-col-actions">操作</th></tr></thead>
      <tbody id="reg-tag-tbody">${rows || '<tr><td colspan="7"><div class="empty">该仓库没有可列出的标签</div></td></tr>'}</tbody></table></div>`;
  }

  /* ---------- 镜像详情面板（manifest） ---------- */
  const mf = st.manifest;
  const mfHTML = mf ? `<div class="panel" style="margin-top:12px"><div class="panel-head"><div><div class="panel-title">镜像详情 · ${h(mf.repo)}:${h(mf.reference)}</div>
      <div class="panel-desc">${h(mf.mediaType)} · ${mf.isList ? `${(mf.platforms || []).length} 个平台（多架构）` : `${(mf.layers || []).length} 层`}</div></div>
      <button class="button small" data-action="reg-detail-close">收起</button></div>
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
  ], mf.layers || [], '无层信息')}</div>` : '';

  return `${toolbar}${searchBox}
    ${manualBox}
    ${searchHtml}
    ${crumb}
    ${body}
    ${mfHTML}
    <p class="page-notice" style="margin-top:12px">${st.harbor === true ? '已接入 Harbor，自动列出全部项目与仓库，逐级点进入即可看到镜像版本并下载。' : '当前仓库不支持 Harbor API 自动列举，可用上方搜索或「直接输入仓库路径」定位镜像。'}</p>`;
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

// 解析用户输入的仓库路径：project/repoPath（Harbor）或完整仓库名
function splitRepoPath(full) {
  const parts = String(full || '').split('/').filter(Boolean);
  if (parts.length <= 1) return { project: parts[0] || '', repoPath: parts[0] || '' };
  // Harbor：第一段是项目（ghcr.io / ai / library 等），其余是项目内路径
  return { project: parts[0], repoPath: parts.slice(1).join('/') };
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
  'reg-browse': (el) => {
    REG.state.activeId = el.dataset.id;
    REG.state.navFor = '';   // 强制重置钻取状态
    REG.state.manifest = null;
    if (window.go) window.go('registry-images'); else refreshView();
  },
  'reg-switch': () => { if (window.go) window.go('registry-connections'); else refreshView(); },

  /* 三级钻取导航 */
  'reg-open-project': (el) => {
    const st = REG.state;
    st.project = el.dataset.project;
    st.level = 'repos';
    st.repos = []; st.reposTotal = 0; st.reposFor = ''; st.reposPage = 1;
    st.reposError = '';
    st.manifest = null;
    refreshView();
  },
  'reg-open-repo': (el) => {
    const st = REG.state;
    let project = el.dataset.project || '';
    let repo = el.dataset.repo || '';
    const full = el.dataset.full || (project ? project + '/' + repo : repo);
    if (!project) {
      const sp = splitRepoPath(full);
      project = sp.project; repo = sp.repoPath;
    }
    st.project = project;
    st.repo = repo;
    st.repoFull = full;
    st.level = 'tags';
    st.tags = []; st.tagsFor = ''; st.tagsError = '';
    st.manifest = null;
    refreshView();
  },
  'reg-back-projects': () => {
    const st = REG.state;
    st.level = 'projects'; st.project = ''; st.repo = ''; st.repoFull = '';
    st.tags = []; st.tagsFor = ''; st.manifest = null;
    refreshView();
  },
  'reg-back-repos': () => {
    const st = REG.state;
    st.level = 'repos'; st.repo = ''; st.repoFull = '';
    st.tags = []; st.tagsFor = ''; st.manifest = null;
    refreshView();
  },
  'reg-more-repos': () => {
    const st = REG.state;
    st.reposPage = (st.reposPage || 1) + 1;
    st.reposFor = '';   // 触发加载下一页
    refreshView();
  },
  'reg-refresh': () => {
    const st = REG.state;
    st.projectsFor = ''; st.reposFor = ''; st.tagsFor = '';
    st.projects = []; st.repos = []; st.tags = []; st.manifest = null;
    st.reposPage = 1; st.tagsError = ''; st.reposError = '';
    refreshView();
  },

  /* 搜索 */
  'reg-search': async () => {
    const input = document.getElementById('reg-search-q');
    const q = (input && input.value || '').trim();
    if (!q) return toast('请输入搜索关键字', true);
    const st = REG.state;
    st.searchQuery = q;
    toast('正在搜索…');
    try {
      const data = await rapi(`/registries/${st.activeId}/search?q=${encodeURIComponent(q)}&limit=100`);
      st.searchResults = data.repositories || [];
      st.searchTotal = data.total || st.searchResults.length;
      refreshView();
      toast(`找到 ${st.searchResults.length} 个匹配仓库`);
    } catch (e) {
      st.searchResults = []; st.searchTotal = 0;
      refreshView();
      toast(e.message, true);
    }
  },
  'reg-search-clear': () => {
    const st = REG.state;
    st.searchQuery = ''; st.searchTotal = null; st.searchResults = [];
    refreshView();
  },

  /* 直接输入仓库路径（兼容不可列举/非 Harbor 情况） */
  'reg-manual': async (el) => {
    const input = document.getElementById('reg-manual-repo');
    const full = (input && input.value || '').trim();
    if (!full) return toast('请输入仓库路径', true);
    const st = REG.state;
    const sp = splitRepoPath(full);
    st.project = sp.project; st.repo = sp.repoPath; st.repoFull = full;
    st.level = 'tags'; st.tags = []; st.tagsFor = ''; st.tagsError = ''; st.manifest = null;
    st.manualRepo = full;
    refreshView();
  },

  /* 详情（manifest） */
  'reg-detail': async (el) => {
    const id = REG.state.activeId;
    try {
      const data = await rapi(`/registries/${id}/manifest?repo=${encodeURIComponent(el.dataset.repo)}&tag=${encodeURIComponent(el.dataset.tag)}`);
      REG.state.manifest = data;
      refreshView();
    } catch (e) { toast(e.message, true); }
  },
  'reg-detail-close': () => { REG.state.manifest = null; refreshView(); },

  /* 下载镜像（与之前一致：多架构弹平台选择 → 流式导出 docker-archive） */
  'reg-pull': async (el) => {
    const id = REG.state.activeId;
    const repo = el.dataset.repo;
    const tag = el.dataset.tag || 'latest';
    if (!repo) return toast('请先选择仓库', true);
    let platform = el.dataset.platform || '';
    if (!platform) {
      try {
        const mf = await rapi(`/registries/${id}/manifest?repo=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag)}`);
        if (mf.isList && (mf.platforms || []).length > 1) {
          const picked = await pickPlatform(mf.platforms);
          if (!picked) return;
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
        REG.state.projectsFor = ''; refreshView();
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
  'registry-connections': '镜像仓库地址、账号与连接测试', 'registry-images': '按项目浏览仓库与镜像版本，一键下载'
});

/* 挂载：连接选择器 + 客户端筛选 */
REG.mount = (page) => {
  const content = document.getElementById('content');
  if (!content) return;
  const pick = content.querySelector('#reg-pick');
  if (pick) pick.addEventListener('change', () => {
    REG.state.activeId = pick.value;
    REG.state.navFor = '';   // 触发重新加载新连接的浏览状态
    REG.state.manifest = null;
    refreshView();
  });
  // 项目名筛选（客户端过滤卡片，不重渲染以保持输入焦点）
  const projFilter = content.querySelector('#reg-proj-filter');
  if (projFilter) projFilter.addEventListener('input', () => {
    const kw = projFilter.value.trim().toLowerCase();
    content.querySelectorAll('.reg-project-card').forEach((c) => {
      c.style.display = (!kw || (c.dataset.name || '').toLowerCase().includes(kw)) ? '' : 'none';
    });
  });
  // 仓库名筛选
  const repoFilter = content.querySelector('#reg-repo-filter');
  if (repoFilter) repoFilter.addEventListener('input', () => {
    const kw = repoFilter.value.trim().toLowerCase();
    content.querySelectorAll('#reg-repo-tbody tr').forEach((tr) => {
      tr.style.display = (!kw || tr.textContent.toLowerCase().includes(kw)) ? '' : 'none';
    });
  });
  // 标签筛选
  const tagFilter = content.querySelector('#reg-tag-filter');
  if (tagFilter) tagFilter.addEventListener('input', () => {
    const kw = tagFilter.value.trim().toLowerCase();
    content.querySelectorAll('#reg-tag-tbody tr').forEach((tr) => {
      tr.style.display = (!kw || tr.textContent.toLowerCase().includes(kw)) ? '' : 'none';
    });
  });
};
