'use strict';
/**
 * RBAC 测试：权限匹配、密码哈希、用户/角色/项目存储、登录与鉴权、越权拦截。
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const rbac = require('../rbac.js');
const { freePort } = require('./free-port');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-rbac-'));
let port = 0; let base = ''; let child = null;

after(async () => {
  if (child) child.kill();
  await new Promise((r) => setTimeout(r, 300));
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* 忽略 */ }
});

async function boot() {
  if (base) return;
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DEMO_MODE: '0', ADMIN_PASSWORD: 'Admin_Test_Password_123', DATA_DIR: tmp, MONITOR_ENABLED: '0', COLLECT_ENABLED: '0' },
    stdio: 'ignore'
  });
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(base + '/api/health'); if (r.ok) return; } catch { /* 等待 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('服务启动超时');
}
async function api(p, method = 'GET', data, cookie) {
  const opt = { method, headers: {} };
  if (data !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(data); }
  if (cookie) opt.headers.Cookie = cookie;
  const r = await fetch(base + p, opt);
  const text = await r.text();
  let payload = null; try { payload = JSON.parse(text); } catch { /* 忽略 */ }
  return { status: r.status, payload, text, setCookie: r.headers.get('set-cookie') };
}

/* ==================== 单元测试 ==================== */
test('权限点匹配：通配与精确', () => {
  assert.equal(rbac.permMatch('*', 'platform:users'), true);
  assert.equal(rbac.permMatch('platform:*', 'platform:users'), true);
  assert.equal(rbac.permMatch('platform:users', 'platform:users'), true);
  assert.equal(rbac.permMatch('platform:users', 'platform:roles'), false);
  assert.equal(rbac.permMatch('k8s:core:pods:*', 'k8s:core:pods:delete'), true);
  assert.equal(rbac.permMatch('k8s:core:pods:*', 'k8s:core:secrets:delete'), false);
  assert.equal(rbac.permMatch('k8s:*:*:*', 'k8s:apps:deployments:update'), true);
});

test('密码哈希：scrypt 加盐，验证正确', () => {
  const { salt, hash } = rbac.hashPassword('MyPass123!');
  assert.ok(salt && hash);
  assert.equal(rbac.verifyPassword('MyPass123!', salt, hash), true);
  assert.equal(rbac.verifyPassword('wrong', salt, hash), false);
  // 相同密码两次哈希结果不同（盐随机）
  const b = rbac.hashPassword('MyPass123!');
  assert.notEqual(b.hash, hash);
});

test('用户与角色存储：新增、修改、删除、内置保护', () => {
  const store = rbac.createRbacStore(tmp);
  store.seed();
  assert.ok(store.listRoles().length >= 4, '应初始化内置角色');
  const { salt, hash } = rbac.hashPassword('secret123');
  const u = store.saveUser({ id: 'u1', username: 'zhang', displayName: '张三', roles: ['role-viewer'], passwordSalt: salt, passwordHash: hash, enabled: true });
  assert.equal(store.findUserByName('zhang').displayName, '张三');
  assert.equal(store.listUsers().length, 1);
  // 内置角色不可删
  assert.equal(store.removeRole('role-platform-admin'), false);
  assert.equal(store.removeRole('role-viewer'), false, '内置的只读观察者角色也不可删');
  // 自定义角色可删，且会从用户上摘除
  store.saveRole({ id: 'role-custom', name: '临时角色', permissions: ['cluster:read'], projects: '*' });
  assert.equal(store.removeRole('role-custom'), true);
  // 用户删除
  assert.equal(store.removeUser('u1'), true);
  assert.equal(store.listUsers().length, 0);
});

test('项目范围：角色限定项目时只允许这些项目', () => {
  const roles = [{ id: 'r1', permissions: ['cluster:read'], projects: ['prod'] }];
  const user = { id: 'u1', roles: ['r1'] };
  const all = [{ name: 'prod' }, { name: 'staging' }, { name: 'dev' }];
  const allowed = rbac.allowedProjects(user, roles, all);
  assert.equal(allowed.length, 1);
  assert.equal(allowed[0].name, 'prod');
  // '*' 表示全部
  const roles2 = [{ id: 'r2', permissions: [], projects: '*' }];
  assert.equal(rbac.allowedProjects({ id: 'u2', roles: ['r2'] }, roles2, all).length, 3);
});

/* ==================== 接口测试 ==================== */
test('管理员登录（单密码）成功并返回用户信息', async () => {
  await boot();
  const r = await api('/api/login', 'POST', { password: 'Admin_Test_Password_123' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.payload.user.builtin, true);
  assert.equal(r.payload.user.username, 'admin');
  const cookie = r.setCookie.split(';')[0];
  const s = await api('/api/session', 'GET', undefined, cookie);
  assert.equal(s.payload.authenticated, true);
  assert.equal(s.payload.user.username, 'admin');
});

test('管理员可创建用户，用户可用用户名+密码登录', async () => {
  await boot();
  const login = await api('/api/login', 'POST', { password: 'Admin_Test_Password_123' });
  const cookie = login.setCookie.split(';')[0];
  const created = await api('/api/rbac/users', 'POST', {
    username: 'lisi', displayName: '李四', password: 'User_Pass_123', roles: ['role-viewer']
  }, cookie);
  assert.equal(created.status, 201, created.text);
  assert.equal(created.payload.user.username, 'lisi');
  // 密码不返回
  assert.equal(created.payload.user.passwordHash, undefined);
  // 新用户登录
  const ul = await api('/api/login', 'POST', { username: 'lisi', password: 'User_Pass_123' });
  assert.equal(ul.status, 200, ul.text);
  assert.equal(ul.payload.user.username, 'lisi');
  assert.equal(ul.payload.user.builtin, false);
  // 错误密码
  const bad = await api('/api/login', 'POST', { username: 'lisi', password: 'nope' });
  assert.equal(bad.status, 401);
});

test('只读用户被禁止写操作（403），管理员允许', async () => {
  await boot();
  const admin = await api('/api/login', 'POST', { password: 'Admin_Test_Password_123' });
  const adminCookie = admin.setCookie.split(';')[0];
  await api('/api/rbac/users', 'POST', { username: 'viewer1', password: 'Viewer_Pass_123', roles: ['role-viewer'] }, adminCookie);
  const viewer = await api('/api/login', 'POST', { username: 'viewer1', password: 'Viewer_Pass_123' });
  const viewerCookie = viewer.setCookie.split(';')[0];
  // 只读用户不能改系统设置
  const denied = await api('/api/settings', 'PATCH', { appName: 'X' }, viewerCookie);
  assert.equal(denied.status, 403, denied.text);
  assert.match(denied.payload.error || '', /权限/);
  // 也不能管理用户
  const denied2 = await api('/api/rbac/users', 'POST', { username: 'x2', password: '12345678' }, viewerCookie);
  assert.equal(denied2.status, 403);
  // 管理员可以
  const ok = await api('/api/settings', 'PATCH', { appName: '观星测试' }, adminCookie);
  assert.equal(ok.status, 200, ok.text);
});

test('角色可自定义权限点并即时生效', async () => {
  await boot();
  const admin = await api('/api/login', 'POST', { password: 'Admin_Test_Password_123' });
  const cookie = admin.setCookie.split(';')[0];
  // 新建只允许改服务器的角色
  const role = await api('/api/rbac/roles', 'POST', {
    name: '运维专员', description: '只能管服务器', permissions: ['platform:servers-write'], projects: '*'
  }, cookie);
  assert.equal(role.status, 201, role.text);
  const roleId = role.payload.role.id;
  // 建用户绑定该角色
  await api('/api/rbac/users', 'POST', { username: 'ops1', password: 'Ops_Pass_123', roles: [roleId] }, cookie);
  const ops = await api('/api/login', 'POST', { username: 'ops1', password: 'Ops_Pass_123' });
  const opsCookie = ops.setCookie.split(';')[0];
  // 能改服务器
  const s1 = await api('/api/servers', 'POST', { name: 'rbac-host', ip: '10.10.10.10' }, opsCookie);
  assert.equal(s1.status, 201, s1.text);
  // 不能改设置
  const s2 = await api('/api/settings', 'PATCH', { appName: 'no' }, opsCookie);
  assert.equal(s2.status, 403);
  // /api/rbac/me 反映权限
  const me = await api('/api/rbac/me', 'GET', undefined, opsCookie);
  assert.equal(me.status, 200);
  assert.ok(me.payload.permissions.includes('platform:servers-write'));
});

test('用户可禁用；禁用后无法登录', async () => {
  await boot();
  const admin = await api('/api/login', 'POST', { password: 'Admin_Test_Password_123' });
  const cookie = admin.setCookie.split(';')[0];
  const created = await api('/api/rbac/users', 'POST', { username: 'temp1', password: 'Temp_Pass_123', roles: ['role-viewer'] }, cookie);
  const id = created.payload.user.id;
  const patched = await api(`/api/rbac/users/${id}`, 'PATCH', { enabled: false }, cookie);
  assert.equal(patched.status, 200);
  const login = await api('/api/login', 'POST', { username: 'temp1', password: 'Temp_Pass_123' });
  assert.equal(login.status, 401, '禁用后不应能登录');
});

test('内置管理员不可删除，用户名唯一', async () => {
  await boot();
  const admin = await api('/api/login', 'POST', { password: 'Admin_Test_Password_123' });
  const cookie = admin.setCookie.split(';')[0];
  const dup = await api('/api/rbac/users', 'POST', { username: 'admin', password: 'Whatever_123' }, cookie);
  assert.equal(dup.status, 409, '用户名重复应 409');
  const users = await api('/api/rbac/users', 'GET', undefined, cookie);
  const builtin = users.payload.users.find((u) => u.builtin);
  assert.ok(builtin, '应有内置管理员');
  const del = await api(`/api/rbac/users/${builtin.id}`, 'DELETE', undefined, cookie);
  assert.equal(del.status, 400, '内置管理员不可删除');
});
