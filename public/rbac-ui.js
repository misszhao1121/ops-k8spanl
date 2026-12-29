'use strict';
/**
 * rbac-ui.js — 用户 / 角色 / 项目 管理前端（Kuboard 式 RBAC）
 *
 * 页面：
 *   rbac-users    用户管理（新增/编辑/禁用/重置密码/分配角色）
 *   rbac-roles    角色管理（权限点与项目范围）
 */
const RBAC = { state: { users: [], roles: [], projects: [], me: null } };
window.RBAC = RBAC;

const rbApi = (path, method = 'GET', data) => api('/rbac' + path, method, data);

/* 权限点分组（供角色编辑时的可选项） */
const PERM_GROUPS = [
  { title: '集群', items: [['cluster:read', '查看集群与节点'], ['cluster:write', '接入/修改集群']] },
  { title: '工作负载', items: [['k8s:apps:deployments:*', 'Deployment 全部操作'], ['k8s:apps:statefulsets:*', 'StatefulSet 全部操作'], ['k8s:apps:daemonsets:*', 'DaemonSet 全部操作'], ['k8s:batch:jobs:*', 'Job 全部操作'], ['k8s:batch:cronjobs:*', 'CronJob 全部操作'], ['k8s:apps:replicasets:read', '查看 ReplicaSet']] },
  { title: '容器与配置', items: [['k8s:core:pods:*', 'Pod 全部操作'], ['k8s:core:pods/exec:create', '进入容器终端'], ['k8s:core:pods/log:read', '查看容器日志'], ['k8s:core:configmaps:*', 'ConfigMap 全部操作'], ['k8s:core:secrets:*', 'Secret 全部操作'], ['k8s:core:services:*', 'Service 全部操作'], ['k8s:networking:ingresses:*', 'Ingress 全部操作'], ['k8s:core:events:read', '查看事件'], ['k8s:storage:persistentvolumeclaims:*', 'PVC 全部操作']] },
  { title: '平台功能', items: [['platform:servers-write', '管理服务器'], ['platform:monitors-write', '管理服务监控'], ['platform:alerts-write', '管理告警'], ['platform:rules-write', '管理告警规则'], ['platform:templates-write', '管理监控模板'], ['platform:backup-write', '创建备份'], ['platform:collect-write', '管理采集源与私钥'], ['platform:settings', '修改系统设置'], ['platform:users', '管理用户'], ['platform:roles', '管理角色'], ['platform:projects', '管理项目'], ['platform:audit-read', '查看审计日志']] }
];

/* ============================ 用户管理 ============================ */
async function rbacUsersPage() {
  const [data, me, projData] = await Promise.all([
    rbApi('/users'),
    rbApi('/me').catch(() => ({ user: null, permissions: [] })),
    rbApi('/projects').catch(() => ({ projects: [] }))
  ]);
  RBAC.state.users = data.users || [];
  RBAC.state.roles = data.roles || [];
  RBAC.state.projects = projData.projects || [];
  RBAC.state.me = me.user || null;
  const roleName = (id) => { const r = RBAC.state.roles.find((x) => x.id === id); return r ? r.name : id; };
  const rows = RBAC.state.users.map((u) => `<tr>
    <td class="name-col"><b>${h(u.displayName || u.username)}</b><div class="k8s-sub">${h(u.username)}${u.builtin ? ' · 内置' : ''}</div></td>
    <td>${(u.roles || []).map((r) => chip(roleName(r))).join('') || '—'}</td>
    <td>${u.email ? h(u.email) : '—'}</td>
    <td>${u.enabled === false ? chip('已禁用', 'red') : chip('启用', 'green')}</td>
    <td>${u.lastLoginAt ? fmtFull(u.lastLoginAt) : '从未登录'}</td>
    <td><div class="inline-actions">
      <button class="button small" data-action="rbac-user-edit" data-id="${h(u.id)}">编辑</button>
      ${u.builtin ? '' : `<button class="button small" data-action="rbac-user-pw" data-id="${h(u.id)}">重置密码</button><button class="button small danger" data-action="rbac-user-del" data-id="${h(u.id)}">${I('trash')}</button>`}
    </div></td></tr>`).join('');
  const isAdmin = (RBAC.state.me && RBAC.state.me.builtin) || (RBAC.state.me && (RBAC.state.me.roles || []).includes('role-platform-admin'));
  return `<div class="toolbar"><div><div class="content-title">用户管理</div>
      <div class="content-note">用户凭据保存在服务端 data/rbac.json（scrypt 加盐哈希），不进入数据库与备份快照。</div></div>
      ${isAdmin ? '<button class="button primary" data-action="rbac-user-add">' + I('plus') + ' 新增用户</button>' : ''}</div>
    <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>用户</th><th>角色</th><th>邮箱</th><th>状态</th><th>最近登录</th><th>操作</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="6" class="empty">暂无用户</td></tr>'}</tbody></table></div>
    <p class="page-notice" style="margin-top:12px">内置管理员使用环境变量 <code>ADMIN_PASSWORD</code> 登录（不填用户名）；其他用户在登录页填写「用户名 + 密码」。</p>`;
}

/* ============================ 角色管理 ============================ */
async function rbacRolesPage() {
  const [data, me] = await Promise.all([
    rbApi('/roles').catch(() => ({ roles: [] })),
    rbApi('/me').catch(() => ({ user: null }))
  ]);
  RBAC.state.roles = data.roles || [];
  const isAdmin = (me.user && (me.user.builtin || (me.user.roles || []).includes('role-platform-admin')));
  const rows = RBAC.state.roles.map((r) => `<tr>
    <td class="name-col"><b>${h(r.name)}</b>${r.builtin ? chip('内置', 'blue') : ''}<div class="k8s-sub">${h(r.description || '')}</div></td>
    <td><span class="k8s-sub">${(r.permissions || []).length} 个权限点</span><div class="k8s-sub">${(r.permissions || []).slice(0, 4).map((p) => h(p)).join('、')}${r.permissions && r.permissions.length > 4 ? ' …' : ''}</div></td>
    <td>${r.projects === '*' ? chip('全部项目', 'green') : (r.projects || []).map((p) => chip(h(p))).join('') || '—'}</td>
    <td><div class="inline-actions">
      <button class="button small" data-action="rbac-role-edit" data-id="${h(r.id)}">编辑</button>
      ${r.builtin ? '' : `<button class="button small danger" data-action="rbac-role-del" data-id="${h(r.id)}">${I('trash')}</button>`}
    </div></td></tr>`).join('');
  return `<div class="toolbar"><div><div class="content-title">角色管理</div>
      <div class="content-note">角色是一组权限点 + 项目范围；用户绑定角色后即生效。权限点格式 <code>k8s:资源组:资源:动词</code>、<code>cluster:动作</code>、<code>platform:功能</code>，<code>*</code> 表示全部。</div></div>
      ${isAdmin ? '<button class="button primary" data-action="rbac-role-add">' + I('plus') + ' 新增角色</button>' : ''}</div>
    <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr><th>角色</th><th>权限点</th><th>项目范围</th><th>操作</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="4" class="empty">暂无角色</td></tr>'}</tbody></table></div>`;
}

/* ============================ 表单 ============================ */
function rbacUserForm(existing) {
  const u = existing || { username: '', displayName: '', email: '', roles: ['role-viewer'], enabled: true };
  const roles = RBAC.state.roles || [];
  const projects = RBAC.state.projects || [];
  // 项目级授权行：每行一个项目 + 多个权限点
  const grantRows = ((u.projectGrants || []).map((g, gi) => {
    const perms = (g.permissions || []).join(',');
    const opts = projects.map((p) => `<option value="${h(p.id)}" ${g.project === p.id ? 'selected' : ''}>${h(p.name || p.id)}</option>`).join('');
    return `<div class="k8s-check" style="display:flex;gap:6px;align-items:center;margin-bottom:6px" data-grant-row>
      <select class="select" name="grant_project_${gi}">${opts}</select>
      <input class="input" name="grant_perms_${gi}" value="${h(perms)}" placeholder="权限点，逗号分隔"/>
      <button type="button" class="button danger ghost" data-action="rbac-grant-del">${I('trash')}</button>
    </div>`;
  }).join('') || '<div class="k8s-sub">未配置项目级授权</div>');
  // 追加空白行供新增
  const blankIdx = (u.projectGrants || []).length;
  const roleBoxes = roles.map((r) => `<label class="k8s-check" style="display:flex;align-items:center;gap:8px;padding:4px 0">
    <input type="checkbox" name="role_${h(r.id)}" ${(u.roles || []).includes(r.id) ? 'checked' : ''}/> ${h(r.name)}<span class="muted" style="font-size:11px">${h(r.description || '')}</span></label>`).join('');
  modal(existing ? `编辑用户 · ${u.username}` : '新增用户', `
    <form id="modal-form" class="form-stack">
      ${existing ? '' : '<div class="field"><label>用户名</label><input class="input" name="username" required placeholder="zhangsan"/><div class="field-help">3~60 位小写字母、数字、点、下划线或短横线</div></div>'}
      <div class="field"><label>显示名称</label><input class="input" name="displayName" value="${h(u.displayName || '')}" placeholder="张三"/></div>
      <div class="field"><label>邮箱</label><input class="input" name="email" value="${h(u.email || '')}"/></div>
      <div class="field"><label>${existing ? '新密码（留空不修改）' : '密码'}</label><input class="input" type="password" name="password" ${existing ? '' : 'required'} placeholder="至少 8 位"/></div>
      <div class="field"><label>角色</label>${roleBoxes}</div>
      <div class="field"><label>项目级授权</label>
        <div class="field-help">在指定项目上额外授予权限点，与角色权限叠加生效。</div>
        <div id="grant-rows">${grantRows}</div>
        <button type="button" class="button small" data-action="rbac-grant-add">${I('plus')} 添加项目授权</button>
      </div>
      <div class="field"><label>状态</label><label class="k8s-check" style="display:flex;align-items:center;gap:8px">
        <input type="checkbox" name="enabled" ${u.enabled !== false ? 'checked' : ''}/> 启用该账号</label></div>
      <div class="modal-footer"><button class="button" type="button" data-action="close-modal">取消</button>
        <button class="button primary" type="submit">${I('check')} 保存</button></div>
    </form>`, async (data) => {
    const roles2 = Object.keys(data).filter((k) => k.startsWith('role_')).map((k) => k.slice(5));
    // 组装项目级授权
    const grants = [];
    document.querySelectorAll('[data-grant-row]').forEach((row) => {
      const proj = (row.querySelector('select[name^="grant_project_"]') || {}).value || '';
      const permText = (row.querySelector('input[name^="grant_perms_"]') || {}).value || '';
      const perms = String(permText).split(',').map((x) => x.trim()).filter(Boolean);
      if (proj && perms.length) grants.push({ project: proj, permissions: perms });
    });
    const payload = { displayName: data.displayName, email: data.email, roles: roles2, enabled: !!data.enabled, projectGrants: grants };
    if (data.password) payload.password = data.password;
    if (!existing) payload.username = data.username;
    if (existing) await rbApi(`/users/${existing.id}`, 'PATCH', payload);
    else await rbApi('/users', 'POST', payload);
    toast(existing ? '用户已更新' : '用户已创建');
    refreshView();
  }, 560);
}

function rbacRoleForm(existing) {
  const r = existing || { name: '', description: '', permissions: ['cluster:read'], projects: '*' };
  const perms = new Set(r.permissions || []);
  const groups = PERM_GROUPS.map((g) => `<div class="wl-sub-title">${h(g.title)}</div>
    ${g.items.map(([p, label]) => `<label class="k8s-check" style="display:flex;align-items:center;gap:8px;padding:3px 0">
      <input type="checkbox" name="perm_${h(p.replace(/[^a-zA-Z0-9:_-]/g, '_'))}" ${perms.has(p) ? 'checked' : ''}/> ${h(label)}<span class="k8s-sub">${h(p)}</span></label>`).join('')}`).join('');
  modal(existing ? `编辑角色 · ${r.name}` : '新增角色', `
    <form id="modal-form" class="form-stack">
      <div class="field"><label>角色名称</label><input class="input" name="name" required value="${h(r.name)}" placeholder="运维工程师"/></div>
      <div class="field"><label>描述</label><input class="input" name="description" value="${h(r.description || '')}"/></div>
      <div class="field"><label>权限点</label><div class="kv-table" style="max-height:320px;overflow:auto">${groups}</div></div>
      <div class="field"><label>项目范围</label>
        <select class="select" name="projects"><option value="*" ${r.projects === '*' ? 'selected' : ''}>全部项目</option>
        <option value="" ${r.projects !== '*' ? 'selected' : ''}>按项目授权（在下方填写）</option></select>
        <input class="input" name="projectList" style="margin-top:8px" placeholder="逗号分隔的命名空间，如 prod,staging" value="${h(Array.isArray(r.projects) ? r.projects.join(',') : '')}"/>
        <div class="field-help">命名空间即 K8s 项目。选择「全部项目」时不生效此项。</div></div>
      <div class="modal-footer"><button class="button" type="button" data-action="close-modal">取消</button>
        <button class="button primary" type="submit">${I('check')} 保存</button></div>
    </form>`, async (data) => {
    const perms2 = Object.keys(data).filter((k) => k.startsWith('perm_')).filter((k) => data[k]).map((k) => k.slice(5).replace(/_/g, ':').replace(/:/g, ':'));
    // 还原权限点（编码时把非字母数字冒号换成 _，这里按 PERM_GROUPS 反查更可靠）
    const allowed = new Set(PERM_GROUPS.flatMap((g) => g.items.map(([p]) => p)));
    const selected = [];
    for (const g of PERM_GROUPS) for (const [p] of g.items) {
      const key = 'perm_' + p.replace(/[^a-zA-Z0-9:_-]/g, '_');
      if (data[key]) selected.push(p);
    }
    const projects = data.projects === '*' ? '*' : String(data.projectList || '').split(',').map((x) => x.trim()).filter(Boolean);
    await rbApi(existing ? `/roles/${existing.id}` : '/roles', existing ? 'PATCH' : 'POST', {
      name: data.name, description: data.description, permissions: selected, projects
    });
    toast(existing ? '角色已更新' : '角色已创建');
    refreshView();
  }, 640);
}

/* ============================ 交互 ============================ */
const rbacClicks = {
  'rbac-user-add': () => rbacUserForm(null),
  'rbac-user-edit': (el) => { const u = RBAC.state.users.find((x) => x.id === el.dataset.id); if (u) rbacUserForm(u); },
  'rbac-user-pw': (el) => {
    const u = RBAC.state.users.find((x) => x.id === el.dataset.id);
    if (!u) return;
    const pw = prompt(`为「${u.username}」设置新密码（至少 8 位）：`);
    if (!pw) return;
    rbApi(`/users/${u.id}`, 'PATCH', { password: pw }).then(() => toast('密码已重置')).catch((e) => toast(e.message, true));
  },
  'rbac-user-del': (el) => {
    const u = RBAC.state.users.find((x) => x.id === el.dataset.id);
    if (!u) return;
    if (!confirm(`确认删除用户「${u.username}」？`)) return;
    rbApi(`/users/${u.id}`, 'DELETE').then(() => { toast('用户已删除'); refreshView(); }).catch((e) => toast(e.message, true));
  },
  'rbac-role-add': () => rbacRoleForm(null),
  'rbac-role-edit': (el) => { const r = RBAC.state.roles.find((x) => x.id === el.dataset.id); if (r) rbacRoleForm(r); },
  'rbac-role-del': (el) => {
    const r = RBAC.state.roles.find((x) => x.id === el.dataset.id);
    if (!r) return;
    if (!confirm(`确认删除角色「${r.name}」？`)) return;
    rbApi(`/roles/${r.id}`, 'DELETE').then(() => { toast('角色已删除'); refreshView(); }).catch((e) => toast(e.message, true));
  },
  'rbac-grant-add': () => {
    // 追加一行空白项目授权
    const box = document.getElementById('grant-rows');
    if (!box) return;
    const projects = RBAC.state.projects || [];
    const opts = projects.map((p) => `<option value="${h(p.id)}">${h(p.name || p.id)}</option>`).join('');
    const idx = box.querySelectorAll('[data-grant-row]').length;
    const row = document.createElement('div');
    row.className = 'k8s-check';
    row.style.cssText = 'display:flex;gap:6px;align-items:center;margin-bottom:6px';
    row.setAttribute('data-grant-row', '');
    row.innerHTML = `<select class="select" name="grant_project_${idx}">${opts}</select>
      <input class="input" name="grant_perms_${idx}" placeholder="权限点，逗号分隔"/>
      <button type="button" class="button danger ghost" data-action="rbac-grant-del">${I('trash')}</button>`;
    box.appendChild(row);
  },
  'rbac-grant-del': (el) => {
    const row = el.closest('[data-grant-row]');
    if (row) row.remove();
  },

};

RBAC.clicks = rbacClicks;
Object.assign(pages, { 'rbac-users': rbacUsersPage, 'rbac-roles': rbacRolesPage });
Object.assign(SUBTITLES, {
  'rbac-users': '平台用户、角色分配与账号状态',
  'rbac-roles': '角色权限点与项目（命名空间）范围'
});


/* 模态框内的项目授权行交互。
   注意：模态框渲染在 #modal-root，不在 app.js 的 #root 点击委托范围内，
   因此这里单独绑定 document 级监听。 */
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  if (action !== 'rbac-grant-add' && action !== 'rbac-grant-del') return;
  e.preventDefault();
  if (action === 'rbac-grant-add') {
    const box = document.getElementById('grant-rows');
    if (!box) return;
    const projects = RBAC.state.projects || [];
    const opts = projects.map((p) => `<option value="${h(p.id)}">${h(p.name || p.id)}</option>`).join('');
    const idx = box.querySelectorAll('[data-grant-row]').length;
    const row = document.createElement('div');
    row.className = 'k8s-check';
    row.style.cssText = 'display:flex;gap:6px;align-items:center;margin-bottom:6px';
    row.setAttribute('data-grant-row', '');
    row.innerHTML = `<select class="select" name="grant_project_${idx}">${opts}</select>
      <input class="input" name="grant_perms_${idx}" placeholder="权限点，逗号分隔"/>
      <button type="button" class="button danger ghost" data-action="rbac-grant-del">${I('trash')}</button>`;
    box.appendChild(row);
    return;
  }
  // 删除行
  const row = el.closest('[data-grant-row]');
  if (row) row.remove();
});
