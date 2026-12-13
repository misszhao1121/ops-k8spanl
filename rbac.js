'use strict';
/**
 * rbac.js — 用户 / 角色 / 项目级授权（参考 Kuboard 的 RBAC 模型）
 *
 * 模型：
 *   用户(User)      登录账号，绑定一个或多个角色
 *   角色(Role)      一组权限点（k8s 资源动词 + 平台功能点）+ 可授予的项目范围
 *   项目(Project)   K8s 命名空间（project），角色在项目上被授权
 *
 * 权限点格式：
 *   k8s:<资源组>:<资源>:<动词>      例 k8s:apps:deployments:update
 *   cluster:<动作>                   例 cluster:read / cluster:write
 *   platform:<功能>                  例 platform:users / platform:settings
 *
 * 超级管理员(platform-admin)拥有全部权限；旧版单密码登录作为内置管理员保留，
 * 便于平滑升级。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/* ============================ 内置角色 ============================ */
const BUILTIN_ROLES = [
  {
    id: 'role-platform-admin', name: '平台管理员', builtin: true,
    description: '拥有平台全部权限（集群接入、用户管理、系统设置、备份等）',
    permissions: ['*'], projects: '*'
  },
  {
    id: 'role-cluster-admin', name: '集群管理员', builtin: true,
    description: '管理指定集群内的全部资源，可查看集群与节点',
    permissions: ['cluster:*', 'k8s:*:*:*', 'platform:audit-read', 'platform:servers-write', 'platform:monitors-write', 'platform:alerts-write', 'platform:rules-write', 'platform:templates-write', 'platform:backup-write', 'platform:collect-write'],
    projects: '*'
  },
  {
    id: 'role-developer', name: '开发者', builtin: true,
    description: '在授权项目内管理工作负载与容器组，可查看日志与终端',
    permissions: [
      'cluster:read',
      'k8s:apps:deployments:*', 'k8s:apps:statefulsets:*', 'k8s:apps:daemonsets:*', 'k8s:batch:jobs:*', 'k8s:batch:cronjobs:*',
      'k8s:core:pods:*', 'k8s:core:events:read', 'k8s:core:configmaps:*', 'k8s:core:secrets:*',
      'k8s:core:services:*', 'k8s:networking:ingresses:*', 'k8s:core:pods/exec:create', 'k8s:core:pods/log:read',
      'k8s:storage:persistentvolumeclaims:*', 'k8s:apps:replicasets:read',
      'platform:servers-write', 'platform:alerts-write', 'platform:monitors-write', 'platform:backup-write'
    ],
    projects: '*'
  },
  {
    id: 'role-viewer', name: '只读观察者', builtin: true,
    description: '查看集群状态与资源，不能做任何修改',
    permissions: ['cluster:read', 'k8s:*:*:read', 'k8s:core:events:read', 'k8s:core:pods/log:read', 'platform:audit-read'],
    projects: '*'
  }
];

/* ============================ 权限匹配 ============================ */
function permMatch(granted, required) {
  if (!granted || !required) return false;
  if (granted === '*') return true;
  const g = String(granted).split(':');
  const r = String(required).split(':');
  if (g.length !== r.length) return false;
  // 逐段比较：'*' 或具体值必须匹配；空段视为通配（兼容 k8s:core:pods:* 形式）
  for (let i = 0; i < g.length; i++) {
    if (g[i] === '*') continue;
    if (g[i] === '' && i === g.length - 1) continue;   // 末尾动词省略 → 视为通配
    if (g[i] !== r[i]) return false;
  }
  return true;
}

/** 用户在项目范围内拥有的有效权限集合 */
function effectivePermissions(user, roles) {
  const out = new Set();
  if (!user) return out;
  for (const rid of user.roles || []) {
    const role = roles.find((r) => r.id === rid);
    if (!role) continue;
    for (const p of role.permissions || []) out.add(p);
  }
  return out;
}

/** 判断用户是否具备某权限点（project 范围内） */
function can(user, roles, permission, project) {
  const perms = effectivePermissions(user, roles);
  for (const p of perms) if (permMatch(p, permission)) return true;
  // 项目级授权：用户被直接授予项目权限时生效
  if (project && user && user.projectGrants) {
    const g = user.projectGrants.find((x) => x.project === project);
    if (g) for (const p of g.permissions || []) if (permMatch(p, permission)) return true;
  }
  return false;
}

/** 用户可访问的项目列表（'*' 表示全部） */
function allowedProjects(user, roles, allProjects) {
  const set = new Set();
  let all = false;
  for (const rid of user.roles || []) {
    const role = roles.find((r) => r.id === rid);
    if (!role) continue;
    if (role.projects === '*') { all = true; continue; }
    for (const p of role.projects || []) set.add(String(p));
  }
  if (user && user.projectGrants) for (const g of user.projectGrants) set.add(String(g.project));
  if (all) return allProjects;
  // allProjects 可能是字符串或对象，两种都按名称比较
  return allProjects.filter((p) => set.has(String(typeof p === 'string' ? p : (p.name || p)))) ;
}

/* ============================ 密码 ============================ */
function hashPassword(password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), s, 32).toString('hex');
  return { salt: s, hash };
}
function verifyPassword(password, salt, hash) {
  try {
    const calc = crypto.scryptSync(String(password), salt, 32);
    const known = Buffer.from(String(hash), 'hex');
    return calc.length === known.length && crypto.timingSafeEqual(calc, known);
  } catch { return false; }
}

/* ============================ 存储 ============================ */
function createRbacStore(DATA_DIR) {
  const FILE = path.join(DATA_DIR, 'rbac.json');
  const read = () => {
    try {
      const d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      return {
        users: d.users || [], roles: d.roles || [],
        projects: d.projects || [], sessions: d.sessions || {}
      };
    } catch { return { users: [], roles: [], projects: [], sessions: {} }; }
  };
  const write = (d) => {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(d, null, 2), 'utf8');
    try { fs.chmodSync(FILE, 0o600); } catch { /* Windows 忽略 */ }
  };
  const seed = () => {
    const d = read();
    if (!d.roles.length) {
      d.roles = BUILTIN_ROLES.map((r) => ({ ...r }));
      write(d);
    }
    return d;
  };
  return {
    file: FILE,
    read, write, seed,
    listUsers: () => read().users.map((u) => ({
      id: u.id, username: u.username, displayName: u.displayName || u.username,
      email: u.email || '', roles: u.roles || [], projectGrants: u.projectGrants || [],
      enabled: u.enabled !== false, builtin: !!u.builtin, lastLoginAt: u.lastLoginAt || '', createdAt: u.createdAt
    })),
    findUser: (id) => read().users.find((u) => u.id === id) || null,
    findUserByName: (name) => read().users.find((u) => u.username === String(name || '').toLowerCase()) || null,
    rawUsers: () => read().users,
    listRoles: () => read().roles,
    findRole: (id) => read().roles.find((r) => r.id === id) || null,
    saveRole: (role) => {
      const d = read();
      const i = d.roles.findIndex((r) => r.id === role.id);
      if (i >= 0) d.roles[i] = { ...d.roles[i], ...role }; else d.roles.push(role);
      write(d);
      return role;
    },
    removeRole: (id) => {
      const d = read();
      const role = d.roles.find((r) => r.id === id);
      if (!role || role.builtin) return false;
      d.roles = d.roles.filter((r) => r.id !== id);
      for (const u of d.users) u.roles = (u.roles || []).filter((r) => r !== id);
      write(d);
      return true;
    },
    saveUser: (u) => {
      const d = read();
      const i = d.users.findIndex((x) => x.id === u.id);
      if (i >= 0) d.users[i] = { ...d.users[i], ...u }; else d.users.push(u);
      write(d);
      return u;
    },
    removeUser: (id) => {
      const d = read();
      const u = d.users.find((x) => x.id === id);
      if (!u || u.builtin) return false;
      d.users = d.users.filter((x) => x.id !== id);
      write(d);
      return true;
    },
    listProjects: () => read().projects,
    saveProject: (p) => {
      const d = read();
      const i = d.projects.findIndex((x) => x.name === p.name);
      if (i >= 0) d.projects[i] = { ...d.projects[i], ...p }; else d.projects.push(p);
      write(d);
      return p;
    },
    removeProject: (name) => {
      const d = read();
      const before = d.projects.length;
      d.projects = d.projects.filter((p) => p.name !== name);
      write(d);
      return d.projects.length !== before;
    }
  };
}

module.exports = {
  BUILTIN_ROLES, permMatch, effectivePermissions, can, allowedProjects,
  hashPassword, verifyPassword, createRbacStore
};
