'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const net = require('node:net');
const dns = require('node:dns').promises;
const { createK8sRouter } = require('./k8s-api');
const { createRegistryRouter } = require('./registry-api');
const { createCollectorStore, grafanaDatasources, zabbixHosts, zabbixLogin } = require('./collector');
const { runCollection } = require('./collector-runner');
const { createAuditStore, RISKY_ACTIONS } = require('./audit');
const { runDiagnostics } = require('./diagnostics');
const { createHelmRouter } = require('./helm-api');
const { createAgentHub } = require('./agent-hub');
const { handleAgentUpgrade } = require('./agent-ws');
const { createSSHHub } = require('./ssh-hub');
const rbac = require('./rbac');

// Tiny .env loader: no third-party dependencies, OS environment always takes priority.
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
}
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const DEMO = process.env.DEMO_MODE !== '0';
const DATA_DIR = path.resolve(__dirname, process.env.DATA_DIR || 'data');
const DB_FILE = path.join(DATA_DIR, 'store.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const FRONTEND = path.join(__dirname, 'public');
const startedAt = Date.now();
const sessions = new Map();
const attempts = new Map();
const STALE_MS = 180000;
const makeId = (prefix) => `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
const iso = () => new Date().toISOString();
const bounded = (value, min, max, fallback) => Number.isFinite(Number(value)) ? Math.max(min, Math.min(max, Number(value))) : fallback;
const clean = (v, n = 140) => String(v === undefined || v === null ? '' : v).trim().slice(0, n);
// 主机采集配置清洗：只允许白名单字段，避免任意内容入库
function normalizeCollect(o) {
  if (!o || typeof o !== 'object') return null;
  const mode = ['ssh', 'agent', 'grafana', 'zabbix'].includes(o.mode) ? o.mode : 'agent';
  const out = { mode, enabled: o.enabled !== false, interval: bounded(o.interval, 30, 86400, 600) };
  if (mode === 'ssh') {
    const s = o.ssh || {};
    out.ssh = {
      host: clean(s.host, 120), port: bounded(s.port, 1, 65535, 22),
      user: clean(s.user, 60) || 'root', password: s.password ? String(s.password).slice(0, 200) : '',
      keyPath: clean(s.keyPath, 300), keyId: clean(s.keyId, 60), command: clean(s.command, 1000)
    };
    // 私钥内容不入库：只保留 keyId 引用；粘贴的私钥内容由前端先上传到 /api/collect/keys
    delete out.ssh.keyContent;
  }
  if (mode === 'grafana') {
    const g = o.grafana || {};
    out.grafana = { sourceId: clean(g.sourceId, 60), datasource: clean(g.datasource, 80), expr: clean(g.expr, 500), hostLabel: clean(g.hostLabel, 60) || 'instance' };
  }
  if (mode === 'zabbix') {
    const z = o.zabbix || {};
    out.zabbix = { sourceId: clean(z.sourceId, 60), hostid: clean(z.hostid, 60) };
  }
  return out;
}
const dlMap = new Map();   // 临时下载链接：id → {path,filename,expires}
const fmtFullLocal = (t) => { const d = new Date(t); return isNaN(d) ? String(t ?? '') : d.toLocaleString('zh-CN', { hour12: false, timeZone: process.env.TZ || 'Asia/Shanghai' }); };
/** 解析 multipart/form-data 上传（仅用于 SSH 文件上传）。 */
function multipart(req) {
  return new Promise((resolve, reject) => {
    const ct = req.headers['content-type'] || '';
    const m = /boundary=(.+)(?:;|$)/i.exec(ct);
    if (!m) return reject(new Error('非 multipart 请求'));
    const boundary = '--' + m[1];
    let buf = Buffer.alloc(0);
    req.on('data', (c) => { buf = Buffer.concat([buf, c]); });
    req.on('end', () => {
      const text = buf.toString('utf8');
      const parts = text.split(boundary).slice(1, -1);
      const out = {};
      for (const part of parts) {
        const [head, body] = part.split('\r\n\r\n', 2);
        const cd = /content-disposition:\s*form-data;\s*name="([^"]+)"(?:;\s*filename="([^"]*)")?/i.exec(head);
        if (!cd) continue;
        const key = cd[1];
        if (cd[2]) {  // 文件字段
          const bodyBuf = Buffer.from(body.slice(0, body.length - 2), 'utf8');
          const tmp = path.join(DATA_DIR, '.ssh-uploads', crypto.randomBytes(16).toString('hex'));
          fs.mkdirSync(path.dirname(tmp), { recursive: true });
          fs.writeFileSync(tmp, bodyBuf);
          out[key] = { filename: cd[2], path: tmp, size: bodyBuf.length };
        } else { out[key] = body.slice(0, body.length - 2); }
      }
      resolve(out);
    });
    req.on('error', reject);
  });
}
fs.mkdirSync(BACKUP_DIR, { recursive: true });

// 首次初始化模板。演示数据只在显式设置 SEED_DEMO=1 时注入（默认不含任何演示数据）。
function seed() {
  const base = { version:1, settings:{appName:'观星',autoRefresh:30,company:'INTELLIGENT OPS',globalThresholds:{cpu:80,memory:80,disk:90}}, servers:[], alerts:[], monitors:[], templates:[{id:'tpl-default',name:'通用 Linux 模板',description:'CPU、内存、磁盘基础阈值监控',cpu:80,memory:80,disk:90,createdAt:iso()}], rules:[{id:'rule-cpu',name:'CPU 使用率过高',metric:'cpu',operator:'gte',threshold:80,level:'warning',enabled:true},{id:'rule-memory',name:'内存使用率过高',metric:'memory',operator:'gte',threshold:85,level:'warning',enabled:true},{id:'rule-disk',name:'磁盘空间不足',metric:'disk',operator:'gte',threshold:90,level:'critical',enabled:true}], inspections:[], metrics:{fleet:[]}, backups:[], logs:[{id:'log-1',time:iso(),type:'system',message:'平台初始化完成',actor:'system'}] };
  if (process.env.SEED_DEMO !== '1') return base;
  // —— 以下为可选演示数据（SEED_DEMO=1 才会写入）——
  const roles = ['核心网关', '应用服务', '数据库', '缓存节点', '存储服务器', '任务调度'];
  const servers = Array.from({ length: 24 }, (_, i) => {
    const id = `node-${String(i + 1).padStart(2, '0')}`;
    return { id, name: `${['prod','ops','db','cache','storage','app'][i % 6]}-${String(i + 1).padStart(2, '0')}`, ip: `10.20.${Math.floor(i / 12) + 1}.${20 + i}`, group: i < 12 ? '生产环境' : '基础设施', type: roles[i % roles.length], os: i % 4 === 0 ? 'Ubuntu 24.04' : 'Rocky Linux 9', status: i === 23 ? 'offline' : 'online', demo: true, cpu: +(4.8 + i * .82 % 20).toFixed(1), memory: +(28 + i * 1.96 % 47).toFixed(1), disk: +(44 + i * 1.34 % 38).toFixed(1), lastSeen: new Date(Date.now() - (i === 23 ? 3600000 : 65000)).toISOString(), templateId: 'tpl-default', tags: ['生产', i % 3 === 0 ? '重要' : '标准'], createdAt: iso() };
  });
  servers[6].disk = 97.8;
  servers[14].disk = 94.1;
  const recentMetrics = Array.from({ length: 24 }, (_, i) => ({ time: new Date(Date.now() - (23 - i) * 3600000).toISOString(), cpu: +(5.0 + Math.sin(i * .45) * .6 + i * .02).toFixed(1), memory: +(28.2 + Math.sin(i * .23) * .4).toFixed(1), disk: +(43 + i * .025).toFixed(1) }));
  const alerts = [
    { id:'alert-a1', serverId:'node-07', title:'239预备删除', message:'巡检发现 1 项明确异常，请优先核对服务进程与变更记录。', level:'critical', status:'open', source:'规则巡检', createdAt:new Date(Date.now()-120000).toISOString() },
    { id:'alert-a2', serverId:'node-15', title:'达梦', message:'系统盘 98.5%，达到严重阈值 90.0%。', level:'critical', status:'open', source:'磁盘监控', createdAt:new Date(Date.now()-220000).toISOString() },
    { id:'alert-a3', serverId:'node-24', title:'AI 巡检发现严重风险', message:'离线节点持续未上报，建议检查网络与 agent 服务。', level:'critical', status:'open', source:'规则巡检', createdAt:new Date(Date.now()-84000000).toISOString() },
    { id:'alert-a4', serverId:'node-07', title:'测试mysql5.6', message:'测试mysql5.6 已超过 120 秒未上报心跳。', level:'warning', status:'open', source:'服务监控', createdAt:new Date(Date.now()-86500000).toISOString() },
    ...Array.from({ length: 16 }, (_, i) => ({ id:`old-${i}`, serverId: servers[i % 23].id, title:'历史资源指标告警', message:'告警已恢复正常。', level:i%3?'warning':'critical', status:'resolved', source:'历史记录', createdAt:new Date(Date.now()-(i+2)*86400000).toISOString(), resolvedAt:iso() }))
  ];
  return { ...base, servers, alerts, monitors:[{id:'service-01', name:'平台 HTTPS 健康检查',url:'https://example.com',interval:60,expectedStatus:200,status:'up',enabled:true,lastChecked:iso(),latency:42,demo:true,serverId:'node-01'}], templates:[...base.templates,{id:'tpl-db',name:'数据库高可用模板',description:'数据库节点的更严格资源阈值',cpu:70,memory:75,disk:85,createdAt:iso()}], inspections:[{id:'risk-1',serverId:'node-24',title:'离线主机风险',severity:'critical',description:'node-24 超过三分钟未上报心跳。',suggestion:'检查主机电源、网络可达性和监控 Agent。',time:iso()}], metrics:{fleet:recentMetrics}, logs:[...base.logs,{id:'log-2',time:iso(),type:'system',message:'已注入演示数据（SEED_DEMO=1）',actor:'system'}] };
}
function blank() { const fresh=seed();return {...fresh,servers:[],alerts:[],monitors:[],inspections:[],metrics:{fleet:[]},logs:[{id:makeId('log'),time:iso(),type:'system',message:'生产模式初始化完成',actor:'system'}]}; }
// 存储层：默认 SQLite（node:sqlite 内置，零依赖），可选 PostgreSQL / MySQL。
// DB_DRIVER=sqlite|pgsql|mysql；pgsql/mysql 通过 DATABASE_URL 连接。
const { Store, DEFAULT_SETTINGS } = require('./store.js');
const store = new Store();
let db = null;
// 仅在（且只在）首次初始化空库时作为模板使用：正式模式下不含任何演示数据。
function productionTemplate() { return { ...blank(), logs: [{ id:makeId('log'), time:iso(), type:'system', message:'平台初始化完成（正式模式）', actor:'system' }] }; }
async function initStorage() {
  await store.connect({ DATA_DIR });
  const loaded = await store.load();
  if (loaded && loaded.meta && loaded.meta.initialized) {
    db = loaded;                                   // 已有数据：直接使用
    db.settings = Object.assign({}, DEFAULT_SETTINGS, db.settings || {});
    if (!db.llm_providers || !db.llm_providers.length) {
      db.llm_providers = [{ id: 'builtin', name: '观星本地规则', kind: 'builtin', api_key_encrypted: '', base_url: '', model: 'builtin', temperature: 0.7, timeout_sec: 30, is_active: true, created_at: iso() }];
      log('settings','自动补录默认大模型接口（本地规则）');
    }
    if (!db.llm_skills || !db.llm_skills.length) {
      const now = iso();
      db.llm_skills = skillLib.DEFAULT_SKILLS.map((s) => ({ ...s, use_count: 0, success_count: 0, enabled: true, created_at: now, updated_at: now }));
      log('settings',`自动补录 ${db.llm_skills.length} 个内置运维技能`);
    } else {
      // 归一化历史技能：keywords 曾以 JSON 字符串入库、created_at 缺失，这里统一修正
      let fixed = 0;
      db.llm_skills = db.llm_skills.map((s) => {
        const n = skillNormalize(s);
        const before = JSON.stringify(s.keywords);
        if (before !== JSON.stringify(n.keywords) || !s.created_at) fixed++;
        return { ...n, id: s.id };
      });
      if (fixed) { log('settings',`修正 ${fixed} 条技能数据（关键词格式/时间字段）`); await store.saveAll(db); await store.queue; }
    }
    console.log(`[DB] 已加载数据：服务器 ${db.servers.length}，告警 ${db.alerts.length}，日志 ${db.logs.length}`);
    return;
  }
  // 空库：演示模式注入演示数据，正式模式从空白开始
  db = DEMO ? seed() : productionTemplate();
  db.meta = { version: 1, initialized: true, createdAt: iso(), seededDemo: DEMO };
  db.settings = Object.assign({}, DEFAULT_SETTINGS, db.settings || {});
  if (!db.llm_providers || !db.llm_providers.length) {
    db.llm_providers = [{ id: 'builtin', name: '观星本地规则', kind: 'builtin', api_key_encrypted: '', base_url: '', model: 'builtin', temperature: 0.7, timeout_sec: 30, is_active: true, created_at: iso() }];
  }
  if (!db.llm_skills || !db.llm_skills.length) {
    const now = iso();
    db.llm_skills = skillLib.DEFAULT_SKILLS.map((s) => ({ ...s, use_count: 0, success_count: 0, enabled: true, created_at: now, updated_at: now }));
  }
  await store.saveAll(db); await store.queue;
  console.log(DEMO ? '[DB] 初始化演示数据集' : '[DB] 初始化正式（空白）数据集');
}
function persist() { store.saveAll(db); }
function persistSync() { try { store.saveAll(db); store.queue; } catch { /* 尽力而为 */ } }
function log(type, message, actor='admin') { db.logs.unshift({ id:makeId('log'), time:iso(), type, message:clean(message,600), actor }); db.logs=db.logs.slice(0,2000); }
// K8S 可视化管理模块：集群凭据独立保存在 DATA_DIR/k8s-clusters.json，
// 因此既不进入 store.json，也不会被 /api/state 或“备份巡检”快照带出。
// 审计存储：记录变更操作（K8S 写操作、平台配置变更等）
const audit = createAuditStore(DATA_DIR);
// 最近一次定时采集的结果（供健康诊断展示）
let lastCollectResult = null;
// Agent 接入中心：节点管控、任务下发、探测确认
const agentHub = createAgentHub({ DATA_DIR, env: process.env, log });
// SSH 通道：服务器终端与文件管理
const sshHub = createSSHHub({ DATA_DIR, db: () => db, env: process.env, log });
// 大模型代理：第三方接口 + 本地规则回退
const llm = require('./llm.js');
// 运维 Agent：大模型工具调用循环（可执行命令、处置告警等）
const runAgent = require('./llm-agent.js').runAgent;
// 技能记忆库：让 Agent 复用历史沉淀的运维流程（越用越聪明）
const skillLib = require('./llm-skills.js');

/** 技能关键词归一化：兼容历史脏数据（字符串 / JSON 字符串） */
function skillKeywords(raw) {
  if (Array.isArray(raw)) return raw.map((k) => clean(k, 40)).filter(Boolean);
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (!t) return [];
    if (t.startsWith('[')) { try { const p = JSON.parse(t); if (Array.isArray(p)) return p.map((k) => clean(k, 40)).filter(Boolean); } catch { /* 落回逗号切分 */ } }
    return t.split(/[,，;；\s]+/).map((k) => k.trim()).filter(Boolean);
  }
  return [];
}

/** 技能记录归一化：统一字段命名与类型 */
function skillNormalize(s) {
  return {
    id: s.id,
    name: String(s.name || ''),
    description: String(s.description || ''),
    keywords: skillKeywords(s.keywords),
    steps: Array.isArray(s.steps) ? s.steps : (typeof s.steps === 'string' ? (() => { try { const p = JSON.parse(s.steps); return Array.isArray(p) ? p : []; } catch { return []; } })() : []),
    use_count: Number(s.use_count ?? s.useCount) || 0,
    success_count: Number(s.success_count ?? s.successCount) || 0,
    enabled: s.enabled === undefined ? true : !!s.enabled,
    created_at: s.created_at || s.createdAt || iso(),
    updated_at: s.updated_at || s.updatedAt || iso()
  };
}

/** 技能引擎：读写 db.llm_skills，检索/统计复用 llm-skills.js 的纯函数 */
const skillEngine = {
  /** 当前全部技能（数据库优先，缺省时用内置模板） */
  all() {
    const list = Array.isArray(db.llm_skills) && db.llm_skills.length ? db.llm_skills : skillLib.DEFAULT_SKILLS;
    return list.map(skillNormalize);
  },
  /** 检索命中技能 */
  search(query, limit = 3) {
    return skillLib.searchSkills(this.all(), query, limit);
  },
  /** 从执行轨迹提取步骤（供模型 save_skill 参考） */
  extractSteps(steps) { return skillLib.extractSteps(steps); },
  /** 猜测关键词 */
  guessKeywords(q) { return skillLib.guessKeywords(q); },
  /** 新增技能 */
  async save(rec) {
    if (!Array.isArray(db.llm_skills)) db.llm_skills = [];
    const now = iso();
    const item = {
      id: makeId('skill'),
      name: clean(rec.name, 120) || '未命名技能',
      description: clean(rec.description, 500) || '',
      keywords: skillKeywords(rec.keywords),
      steps: Array.isArray(rec.steps) ? rec.steps.slice(0, 12) : [],
      use_count: 0,
      success_count: 0,
      enabled: true,
      created_at: now,
      updated_at: now
    };
    db.llm_skills.unshift(item);
    log('llm', `新增技能 ${item.name}（${item.keywords.length} 个关键词）`);
    persist();
    return item;
  },
  /** 更新技能 */
  async update(id, patch) {
    if (!Array.isArray(db.llm_skills)) db.llm_skills = [];
    const rec = db.llm_skills.find((s) => s.id === id);
    if (!rec) return null;
    if (patch.name !== undefined) rec.name = clean(patch.name, 120) || rec.name;
    if (patch.description !== undefined) rec.description = clean(patch.description, 500);
    if (patch.keywords !== undefined) rec.keywords = skillKeywords(patch.keywords);
    if (patch.steps !== undefined) rec.steps = Array.isArray(patch.steps) ? patch.steps.slice(0, 12) : [];
    if (patch.enabled !== undefined) rec.enabled = !!patch.enabled;
    rec.updated_at = iso();
    log('llm', `更新技能 ${rec.name}`);
    persist();
    return skillNormalize(rec);
  },
  /** 标记使用：成功则 success_count +1 */
  async markUsed(id, success) {
    if (!Array.isArray(db.llm_skills)) db.llm_skills = [];
    const rec = db.llm_skills.find((s) => s.id === id);
    if (!rec) return null;
    rec.use_count = (Number(rec.use_count) || 0) + 1;
    if (success) rec.success_count = (Number(rec.success_count) || 0) + 1;
    rec.updated_at = iso();
    persist();
    return skillNormalize(rec);
  },
  /** 删除技能 */
  async remove(id) {
    if (!Array.isArray(db.llm_skills)) db.llm_skills = [];
    const i = db.llm_skills.findIndex((s) => s.id === id);
    if (i < 0) return false;
    const name = db.llm_skills[i].name;
    db.llm_skills.splice(i, 1);
    log('llm', `删除技能 ${name}`);
    persist();
    return true;
  }
};
const k8s = createK8sRouter({
  audit, getDb: () => db, persist, log, DATA_DIR, env: process.env });
const registry = createRegistryRouter({ DATA_DIR, env: process.env, log, requireAuth, send, fail, readBody: body, bodyBuffer });
const helm = createHelmRouter({ DATA_DIR, env: process.env, log, requireAuth, send, fail, readBody: body });
const collectorStore = createCollectorStore(DATA_DIR);
// RBAC：内置角色 + 内置管理员（单密码模式，兼容升级）
const RBAC_STORE = rbac.createRbacStore(DATA_DIR);
RBAC_STORE.seed();
if (!RBAC_STORE.findUserByName('admin')) {
  RBAC_STORE.saveUser({
    id: 'builtin-admin', username: 'admin', displayName: '平台管理员',
    roles: ['role-platform-admin'], enabled: true, builtin: true,
    createdAt: new Date().toISOString()
  });
}
function send(res, status, data, headers={}) { if(res.headersSent||res.writableEnded)return; res.writeHead(status, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store', ...headers }); res.end(JSON.stringify(data)); }
function fail(res, code, error) { return send(res, code, { error }); }
async function body(req) { let value=''; for await (const chunk of req) { value += chunk; if (value.length>1024*1024) throw new Error('请求体过大'); } if (!value) return {}; try { return JSON.parse(value); } catch { throw new Error('JSON 格式错误'); } }
// 二进制请求体（镜像 tar 上传）：按字节上限读取，base64 编码返回
async function bodyBuffer(req, maxBytes) {
  const chunks = []; let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error(`请求体过大（上限 ${Math.round(maxBytes / 1048576)}MB）`);
    chunks.push(chunk);
  }
  return { buffer: Buffer.concat(chunks), size: total };
}
function cookie(req) { const m=(req.headers.cookie||'').match(/(?:^|;\s*)gx_session=([^;]*)/); return m?.[1] || ''; }
// 会话：{ userId, exp, admin }；兼容旧的纯字符串 token（内置管理员）
function sessionInfo(req) {
  const v = sessions.get(cookie(req));
  if (!v) return null;
  if (typeof v === 'object') {
    if (v.exp && v.exp < Date.now()) { sessions.delete(cookie(req)); return null; }
    return v;
  }
  if (v < Date.now()) { sessions.delete(cookie(req)); return null; }
  return { userId: null, admin: true, exp: v };
}
function authorized(req) { if (DEMO) return true; return !!sessionInfo(req); }
function currentUser(req) {
  const s = sessionInfo(req);
  if (!s) return null;
  if (s.admin || !s.userId) return { id: 'builtin-admin', username: 'admin', displayName: '平台管理员', roles: ['role-platform-admin'], enabled: true, builtin: true };
  const u = RBAC_STORE.findUser(s.userId);
  return u && u.enabled !== false ? u : null;
}
/** 权限判定：内置管理员与 DEMO 拥有全部权限 */
function userCan(req, permission, project) {
  if (DEMO) return true;
  const u = currentUser(req);
  if (!u) return false;
  if (u.builtin) return true;
  return rbac.can(u, RBAC_STORE.listRoles(), permission, project);
}
function requireAuth(req,res) { if (!authorized(req)) {fail(res,401,'未登录，请先登录管理后台');return false;} return true; }
/** 需要某权限点，否则 403 */
function requirePerm(req,res,permission,project) {
  if (!userCan(req, permission, project)) { fail(res,403,'没有权限执行该操作（需要 ' + permission + '）'); return false; }
  return true;
}
function sessionCookie(value, clear=false) {return `gx_session=${value}; Path=/; HttpOnly; SameSite=Strict${process.env.COOKIE_SECURE==='1'?'; Secure':''}; ${clear?'Max-Age=0':'Max-Age=86400'}`;}
function isPrivateIp(host) { if(host==='localhost'||host.endsWith('.localhost')||host.endsWith('.local')) return true; const ip=net.isIP(host.replace(/^\[|\]$/g,'')); if(ip===6) return host==='::1'||host.startsWith('fc')||host.startsWith('fd')||host.startsWith('fe80')||host==='::'; if(ip===4){const p=host.split('.').map(Number);return p[0]===10||p[0]===127||p[0]===0||p[0]>=224||(p[0]===192&&p[1]===168)||(p[0]===172&&p[1]>=16&&p[1]<=31)||(p[0]===169&&p[1]===254)||(p[0]===100&&p[1]>=64&&p[1]<=127);} return false; }
function validateMonitorUrl(raw) { try {const u=new URL(raw); if(!['http:','https:'].includes(u.protocol)||u.username||u.password) throw 0; if(process.env.ALLOW_PRIVATE_MONITORS!=='1'&&isPrivateIp(u.hostname)) throw 0; return u.toString();} catch{ throw new Error('请输入有效的 HTTP(S) 网址；默认不允许私网地址');} }
function serverStatus(s){if(DEMO && s.demo)return s.status;return s.status==='offline'||(s.lastSeen && Date.now()-new Date(s.lastSeen).getTime()>STALE_MS)?'offline':'online';}
function cardData(){const online=db.servers.filter(s=>serverStatus(s)==='online').length;const open=db.alerts.filter(a=>a.status==='open');const critical=open.filter(a=>a.level==='critical').length;return {serverCount:db.servers.length,online,offline:db.servers.length-online,serviceCount:db.monitors.length,serviceEnabled:db.monitors.filter(m=>m.enabled).length,serviceHealthy:db.monitors.filter(m=>m.enabled&&m.status==='up').length,openAlerts:open.length,criticalAlerts:critical,warningAlerts:open.length-critical,riskCount:db.inspections.filter(i=>i.severity==='critical').length,summaryHealth:db.monitors.filter(m=>m.enabled).every(m=>m.status==='up')?100:Math.round(db.monitors.filter(m=>m.status==='up').length/Math.max(1,db.monitors.filter(m=>m.enabled).length)*100)};}
function thresholdFor(server,metric){const template=db.templates.find(t=>t.id===server.templateId);return template?.[metric] ?? db.settings.globalThresholds[metric] ?? 90;}
function evaluateMetrics(s) {for(const rule of db.rules.filter(r=>r.enabled)){const val=s[rule.metric];if(Number(val)<Number(rule.threshold))continue; const key=`metric:${rule.id}:${s.id}`; if(db.alerts.some(a=>a.sourceKey===key&&a.status==='open'))continue;db.alerts.unshift({id:makeId('alert'),serverId:s.id,title:`${s.name} ${rule.name}`,message:`${rule.metric.toUpperCase()} ${val}% 已达到阈值 ${rule.threshold}%`,level:rule.level,status:'open',source:'自动告警',sourceKey:key,createdAt:iso()});log('alert',`${s.name} 触发自动告警：${rule.name}`,'monitor');} }
function publicState(){const cleanSettings=(({id,...rest})=>rest)(Object.assign({},DEFAULT_SETTINGS,db.settings));return { ...db, settings:cleanSettings, metrics:db.metrics, k8sClusters:k8s.count(), meta:{demo:DEMO,uptimeSeconds:Math.floor((Date.now()-startedAt)/1000),agentConfigured:!!process.env.AGENT_TOKEN,monitorEnabled:process.env.MONITOR_ENABLED==='1',k8sMutations:process.env.K8S_ALLOW_MUTATIONS!=='0',storage:store.name,serverTime:iso()} };}
/** 本地规则问答（大模型不可用时的回脱）。 */
function assistantReply(question){const q=String(question||'').toLowerCase();if(/离线|失联|心跳/.test(q)){const servers=db.servers.filter(s=>serverStatus(s)==='offline');return `当前有 ${servers.length} 台离线主机：${servers.map(s=>`${s.name} (${s.ip})`).join('、')||'无'}。\n建议检查主机网络、SSH 连通性、Agent 进程及接入令牌。`;}if(/磁盘|容量|存储/.test(q)){const x=db.servers.filter(s=>s.disk>=85).sort((a,b)=>b.disk-a.disk);return `磁盘占用较高的节点：${x.map(s=>`${s.name} ${s.disk}%`).join('、')||'暂无'}。\n建议清理非关键日志，确认文件系统空间和备份归档策略。`;}if(/告警|故障/.test(q)){const a=db.alerts.filter(x=>x.status==='open');return `当前待处理告警 ${a.length} 条，其中严重 ${a.filter(x=>x.level==='critical').length} 条。\n优先事件：${a.slice(0,4).map(x=>x.title).join('、')||'无'}。\n请到“告警中心”确认或标记恢复。`;}if(/巡检|建议|风险/.test(q)){return `当前巡检记录 ${db.inspections.length} 项。建议依次处理：\n1. 离线节点和业务可用性；\n2. 磁盘阈值超过 90% 的主机；\n3. 持续 CPU / 内存高负载；\n4. 验证近期备份快照。\n你可以进入“AI 巡检中心”执行新的规则扫描。`;}return `目前已登记 ${db.servers.length} 台服务器，在线 ${db.servers.filter(s=>serverStatus(s)==='online').length} 台，待处理告警 ${db.alerts.filter(a=>a.status==='open').length} 条。\n我可以根据当前平台数据回答“离线主机”“磁盘风险”“当前告警”和“巡检建议”等问题。此功能为规则问答，并非接入大模型的生成式 AI。`;}
function inspect(){const findings=[];for(const s of db.servers){const off=serverStatus(s)==='offline'; if(off)findings.push({id:makeId('risk'),serverId:s.id,title:'节点离线风险',severity:'critical',description:`${s.name} 心跳超时或已标记离线。`,suggestion:'检查网络、电源、防火墙及 Agent 服务。',time:iso()});for(const metric of ['cpu','memory','disk']){const val=Number(s[metric]);const limit=thresholdFor(s,metric); if(val>=limit)findings.push({id:makeId('risk'),serverId:s.id,title:`${{cpu:'CPU',memory:'内存',disk:'磁盘'}[metric]}负载偏高`,severity:val>=limit+5?'critical':'warning',description:`${s.name} 当前 ${val}%，阈值 ${limit}%。`,suggestion:metric==='disk'?'清理日志、检查大文件并评估磁盘扩容。':metric==='cpu'?'定位高 CPU 进程，分析负载和近期发布。':'排查内存泄漏并评估扩容。',time:iso()});}}
for(const m of db.monitors.filter(m=>m.enabled&&m.status==='down'))findings.push({id:makeId('risk'),serverId:m.serverId||'',title:'服务可用性风险',severity:'critical',description:`服务 ${m.name} 当前不可达。`,suggestion:'检查服务健康、证书、域名解析与网络链路。',time:iso()}); db.inspections=findings;log('inspection',`完成规则巡检，共发现 ${findings.length} 项风险`,'inspection');persist();return findings;}
async function checkMonitor(m){m.lastChecked=iso();m.demo=false;try {if(process.env.ALLOW_PRIVATE_MONITORS!=='1'){const host=new URL(m.url).hostname;const answers=await dns.lookup(host,{all:true});if(answers.some(a=>isPrivateIp(a.address)))throw new Error('DNS 解析至私网地址，检查已阻止');}const started=Date.now();const result=await fetch(m.url,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(5000),headers:{'User-Agent':'GuanXing-Monitor/1.0'}});m.latency=Date.now()-started;m.httpStatus=result.status;m.status=result.status===Number(m.expectedStatus)?'up':'down';m.message=`HTTP ${result.status}`;}catch(e){m.status='down';m.latency=null;m.message=clean(e.message,150);}if(m.status==='down'&&!db.alerts.some(a=>a.sourceKey===`monitor:${m.id}`&&a.status==='open')){db.alerts.unshift({id:makeId('alert'),serverId:m.serverId,title:`服务异常：${m.name}`,message:m.message,level:'critical',status:'open',source:'服务监控',sourceKey:`monitor:${m.id}`,createdAt:iso()});log('alert',`服务 ${m.name} 检测失败：${m.message}`,'monitor');}persist();return m;}
function updateReport(payload){const s=db.servers.find(x=>x.id===payload.id||x.ip===payload.ip);if(!s)throw new Error('未找到主机，请先在服务器管理中创建对应 ID 或 IP');for(const key of ['cpu','memory','disk'])if(payload[key]!==undefined)s[key]=bounded(payload[key],0,100,s[key]);s.status='online';s.demo=false;s.lastSeen=iso();if(payload.hostname)s.hostname=clean(payload.hostname,90);if(payload.os)s.os=clean(payload.os,90);const point={time:iso(),cpu:s.cpu,memory:s.memory,disk:s.disk};if(!db.metrics[s.id])db.metrics[s.id]=[];db.metrics[s.id].push(point);db.metrics[s.id]=db.metrics[s.id].slice(-288);const online=db.servers.filter(x=>serverStatus(x)==='online');db.metrics.fleet.push({time:point.time,cpu:+(online.reduce((n,x)=>n+x.cpu,0)/Math.max(1,online.length)).toFixed(1),memory:+(online.reduce((n,x)=>n+x.memory,0)/Math.max(1,online.length)).toFixed(1),disk:+(online.reduce((n,x)=>n+x.disk,0)/Math.max(1,online.length)).toFixed(1)});db.metrics.fleet=db.metrics.fleet.slice(-288);evaluateMetrics(s);persist();return s;}
const contentType={'.html':'text/html','.css':'text/css','.js':'application/javascript','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon'};
// 静态资源一律 no-store：平台自带样式与脚本总共不足 300KB，本地/内网访问零开销，
// 彻底避免「更新后浏览器仍用旧缓存」导致页面样式错乱的问题。
function staticFile(req,res,pathName){let asset=pathName==='/'?'/index.html':pathName;if(!/^\/[a-zA-Z0-9._/-]+$/.test(asset)||asset.includes('..'))return fail(res,404,'Not found');const file=path.resolve(FRONTEND,'.'+asset);if(!file.startsWith(FRONTEND+path.sep))return fail(res,404,'Not found');try{const stats=fs.statSync(file);if(!stats.isFile())throw new Error();res.writeHead(200,{'Content-Type':`${contentType[path.extname(file)]||'application/octet-stream'}; charset=utf-8`,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});fs.createReadStream(file).pipe(res);}catch{fail(res,404,'页面不存在');}}
function downloadBackup(req,res,id){const row=db.backups.find(b=>b.id===id);if(!row)return fail(res,404,'备份不存在');const file=path.join(BACKUP_DIR,`${id}.json`);if(!fs.existsSync(file))return fail(res,404,'备份文件丢失');res.writeHead(200,{'Content-Type':'application/json','Content-Disposition':`attachment; filename="guanxing-backup-${id}.json"`,'Cache-Control':'no-store'});fs.createReadStream(file).pipe(res);}
/**
 * 进程内调用平台 API（供运维 Agent 的 call_api 工具使用）。
 * 用伪造的 req/res 走一遍真实路由：权限校验、参数校验、审计、K8S 确认机制全部原样生效。
 * 身份取自透传的会话 cookie（即发起对话的登录用户），不提升权限。
 */
async function platformCall({ method, path, body, cookieHeader }) {
  const result = { status: 0, body: null, headers: {} };
  const fakeRes = {
    statusCode: 200, headersSent: false, writableEnded: false,
    setHeader(k, v) { result.headers[String(k).toLowerCase()] = v; },
    getHeader(k) { return result.headers[String(k).toLowerCase()]; },
    removeHeader(k) { delete result.headers[String(k).toLowerCase()]; },
    writeHead(status, headers) { this.statusCode = status; if (headers) for (const [k, v] of Object.entries(headers)) result.headers[String(k).toLowerCase()] = v; this.headersSent = true; },
    write(chunk) { result.body = (result.body || '') + (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)); return true; },
    end(chunk) { if (chunk !== undefined && chunk !== null) this.write(chunk); this.headersSent = true; this.writableEnded = true; },
    on() { return this; }, once() { return this; }, emit() { return false; }, setTimeout() { return this; }
  };
  const req = {
    method: String(method || 'GET').toUpperCase(),
    url: path,
    headers: { host: `127.0.0.1:${PORT}`, 'content-type': 'application/json', ...(cookieHeader ? { cookie: String(cookieHeader) } : {}) },
    socket: { remoteAddress: '127.0.0.1' },
    [Symbol.asyncIterator]: body === undefined ? (async function* () {}) : (async function* () { yield Buffer.from(JSON.stringify(body)); })
  };
  // K8S/registry/helm 路由的审计取 req.__user；这里按透传的会话解析出真实用户
  try { const u = currentUser(req); if (u) req.__user = { id: u.id, username: u.username, displayName: u.displayName || u.username }; } catch { /* 鉴权失败时由路由自己返回 401 */ }
  try {
    await handleRequest(req, fakeRes);
  } catch (e) {
    result.status = fakeRes.statusCode >= 400 ? fakeRes.statusCode : 500;
    result.body = { error: e.message };
    return result;
  }
  result.status = fakeRes.statusCode || 200;
  if (typeof result.body === 'string') { try { result.body = JSON.parse(result.body); } catch { /* 保留文本（如 CSV） */ } }
  return result;
}
const server = http.createServer(handleRequest);
async function handleRequest(req,res) {
  res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Frame-Options','DENY');res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
  const url=new URL(req.url, `http://${req.headers.host||'localhost'}`);const p=url.pathname;
  if(!p.startsWith('/api/')) return req.method==='GET'?staticFile(req,res,p):fail(res,405,'Method not allowed');
  try {
    if(req.method==='GET'&&p==='/api/health')return send(res,200,{ok:true,time:iso(),uptimeSeconds:Math.floor((Date.now()-startedAt)/1000)});
    if(req.method==='GET'&&p==='/api/session'){const u=currentUser(req);return send(res,200,{authenticated:authorized(req),demo:DEMO,user:u?{id:u.id,username:u.username,displayName:u.displayName||u.username,roles:u.roles||[],builtin:!!u.builtin}:null});}
    if(req.method==='POST'&&p==='/api/login'){
      if(DEMO)return send(res,200,{ok:true,demo:true});
      const ip=req.socket.remoteAddress||'unknown';const rec=attempts.get(ip)||{count:0,until:0};if(rec.until>Date.now())return fail(res,429,'尝试过多，请稍后再试');
      const data=await body(req);
      const username=clean(data.username,60).toLowerCase();
      const candidate=String(data.password||'');
      let user=null;
      if(username){
        // RBAC 用户登录
        const found=RBAC_STORE.findUserByName(username);
        if(found&&found.enabled!==false&&found.passwordHash&&rbac.verifyPassword(candidate,found.passwordSalt,found.passwordHash)){
          user=found;
          RBAC_STORE.saveUser({...found,lastLoginAt:new Date().toISOString()});
          log('rbac',`用户 ${found.username} 登录成功`,'rbac');
        }
      }else{
        // 内置管理员：沿用 ADMIN_PASSWORD
        const pass=String(process.env.ADMIN_PASSWORD||'');const x=Buffer.from(candidate),y=Buffer.from(pass);
        if(pass.length>=12&&x.length===y.length&&crypto.timingSafeEqual(x,y))user={id:'builtin-admin',username:'admin',displayName:'平台管理员',roles:['role-platform-admin'],builtin:true};
      }
      if(!user){
        rec.count++;if(rec.count>=5){rec.until=Date.now()+300000;rec.count=0;}attempts.set(ip,rec);
        return fail(res,401,username?'用户名或密码错误':'密码错误');
      }
      attempts.delete(ip);
      const token=crypto.randomBytes(32).toString('hex');
      sessions.set(token,{userId:user.id==='builtin-admin'?null:user.id,admin:user.builtin===true,exp:Date.now()+86400000});
      return send(res,200,{ok:true,user:{id:user.id,username:user.username,displayName:user.displayName||user.username,roles:user.roles||[],builtin:!!user.builtin}},{'Set-Cookie':sessionCookie(token)});
    }
    if(req.method==='POST'&&p==='/api/logout'){sessions.delete(cookie(req));return send(res,200,{ok:true},{'Set-Cookie':sessionCookie('',true)});}
    if(req.method==='POST'&&p==='/api/agent/report'){
      const secret=process.env.AGENT_TOKEN||'';const authorization=req.headers.authorization||'';
      const actual=authorization.startsWith('Bearer ')?authorization.slice(7):'';
      if(!secret||!actual||actual.length!==secret.length||!crypto.timingSafeEqual(Buffer.from(actual),Buffer.from(secret)))return fail(res,401,'Agent Token 无效');
      const updated=updateReport(await body(req));return send(res,200,{ok:true,id:updated.id,time:updated.lastSeen});
    }
    if(!requireAuth(req,res))return;
    /* ---------------- RBAC：用户 / 角色 / 项目 ---------------- */
    if(req.method==='GET'&&p==='/api/rbac/users'){
      if(!requirePerm(req,res,'platform:users'))return;
      return send(res,200,{users:RBAC_STORE.listUsers(),roles:RBAC_STORE.listRoles()});
    }
    if(req.method==='POST'&&p==='/api/rbac/users'){
      if(!requirePerm(req,res,'platform:users'))return;
      const o=await body(req);
      const username=clean(o.username,60).toLowerCase();
      if(!/^[a-z0-9][a-z0-9._-]{1,58}[a-z0-9]$/.test(username))return fail(res,400,'用户名需为 3~60 位小写字母、数字、点、下划线或短横线');
      if(RBAC_STORE.findUserByName(username))return fail(res,409,'用户名已存在');
      const pass=String(o.password||'');
      if(pass.length<8)return fail(res,400,'密码至少 8 位');
      const {salt,hash}=rbac.hashPassword(pass);
      const rec=RBAC_STORE.saveUser({id:'usr_'+crypto.randomBytes(6).toString('hex'),username,displayName:clean(o.displayName,60)||username,email:clean(o.email,120),roles:Array.isArray(o.roles)?o.roles.map(x=>clean(x,40)).filter(Boolean):['role-viewer'],projectGrants:Array.isArray(o.projectGrants)?o.projectGrants:[],passwordSalt:salt,passwordHash:hash,enabled:o.enabled!==false,createdAt:new Date().toISOString()});
      log('rbac',`新增用户 ${username}`,'rbac');
      return send(res,201,{ok:true,user:{id:rec.id,username:rec.username,displayName:rec.displayName,roles:rec.roles,enabled:rec.enabled}});
    }
    const rbacUser=p.match(/^\/api\/rbac\/users\/([\w-]+)$/);
    if(rbacUser&&['PATCH','DELETE'].includes(req.method)){
      if(!requirePerm(req,res,'platform:users'))return;
      const u=RBAC_STORE.findUser(rbacUser[1]);
      if(!u)return fail(res,404,'用户不存在');
      if(req.method==='DELETE'){if(u.builtin)return fail(res,400,'内置管理员不可删除');RBAC_STORE.removeUser(u.id);log('rbac',`删除用户 ${u.username}`,'rbac');return send(res,200,{ok:true});}
      const o=await body(req);
      const patch={};
      if(o.displayName!==undefined)patch.displayName=clean(o.displayName,60);
      if(o.email!==undefined)patch.email=clean(o.email,120);
      if(o.roles!==undefined)patch.roles=Array.isArray(o.roles)?o.roles.map(x=>clean(x,40)).filter(Boolean):u.roles;
      if(o.enabled!==undefined)patch.enabled=!!o.enabled;
      if(o.projectGrants!==undefined)patch.projectGrants=Array.isArray(o.projectGrants)?o.projectGrants:u.projectGrants;
      if(o.password){if(String(o.password).length<8)return fail(res,400,'密码至少 8 位');const{ salt, hash }=rbac.hashPassword(o.password);patch.passwordSalt=salt;patch.passwordHash=hash;}
      RBAC_STORE.saveUser({...u,...patch});
      log('rbac',`修改用户 ${u.username}`,'rbac');
      return send(res,200,{ok:true,user:{id:u.id,username:u.username,displayName:patch.displayName??u.displayName,roles:patch.roles??u.roles,enabled:patch.enabled??u.enabled}});
    }
    if(req.method==='GET'&&p==='/api/rbac/roles'){
      if(!requirePerm(req,res,'platform:roles'))return;
      return send(res,200,{roles:RBAC_STORE.listRoles()});
    }
    if(req.method==='POST'&&p==='/api/rbac/roles'){
      if(!requirePerm(req,res,'platform:roles'))return;
      const o=await body(req);
      const name=clean(o.name,60);
      if(!name)return fail(res,400,'请填写角色名称');
      const rec=RBAC_STORE.saveRole({id:'role_'+crypto.randomBytes(5).toString('hex'),name,description:clean(o.description,200),permissions:Array.isArray(o.permissions)?o.permissions.map(x=>clean(x,60)).filter(Boolean):[],projects:o.projects==='*'?'*':(Array.isArray(o.projects)?o.projects.map(x=>clean(x,120)).filter(Boolean):[]),builtin:false,createdAt:new Date().toISOString()});
      log('rbac',`新增角色 ${name}`,'rbac');
      return send(res,201,{ok:true,role:rec});
    }
    const rbacRole=p.match(/^\/api\/rbac\/roles\/([\w-]+)$/);
    if(rbacRole&&['PATCH','DELETE'].includes(req.method)){
      if(!requirePerm(req,res,'platform:roles'))return;
      const role=RBAC_STORE.findRole(rbacRole[1]);
      if(!role)return fail(res,404,'角色不存在');
      if(req.method==='DELETE'){if(role.builtin)return fail(res,400,'内置角色不可删除');RBAC_STORE.removeRole(role.id);return send(res,200,{ok:true});}
      const o=await body(req);
      const patch={};
      if(o.name!==undefined)patch.name=clean(o.name,60);
      if(o.description!==undefined)patch.description=clean(o.description,200);
      if(o.permissions!==undefined)patch.permissions=Array.isArray(o.permissions)?o.permissions.map(x=>clean(x,60)).filter(Boolean):role.permissions;
      if(o.projects!==undefined)patch.projects=o.projects==='*'?'*':(Array.isArray(o.projects)?o.projects.map(x=>clean(x,120)).filter(Boolean):role.projects);
      const rec=RBAC_STORE.saveRole({...role,...patch});
      return send(res,200,{ok:true,role:rec});
    }
    if(req.method==='GET'&&p==='/api/rbac/projects'){
      return send(res,200,{projects:RBAC_STORE.listProjects()});
    }
    if(req.method==='POST'&&p==='/api/rbac/projects'){
      if(!requirePerm(req,res,'platform:projects'))return;
      const o=await body(req);
      const name=clean(o.name,120);
      if(!name)return fail(res,400,'请填写项目（命名空间）名称');
      const rec=RBAC_STORE.saveProject({name,displayName:clean(o.displayName,120)||name,clusterId:clean(o.clusterId,60),description:clean(o.description,300),createdAt:new Date().toISOString()});
      return send(res,201,{ok:true,project:rec});
    }
    const rbacProj=p.match(/^\/api\/rbac\/projects\/([\w.\-]+)$/);
    if(rbacProj&&req.method==='DELETE'){
      if(!requirePerm(req,res,'platform:projects'))return;
      RBAC_STORE.removeProject(rbacProj[1]);
      return send(res,200,{ok:true});
    }
    /* ---------------- Agent 接入 ---------------- */
    if(req.method==='GET'&&p==='/api/agents'){
      return send(res,200,{
        agents:agentHub.listAgents(),
        pending:agentHub.listPending(),
        stats:agentHub.stats(),
        tokenConfigured:agentHub.tokenConfigured(),
        actions:agentHub.TASK_ACTIONS
      });
    }
    if(req.method==='GET'&&p==='/api/agents/info'){
      const q=new URL(req.url,'http://x').searchParams;
      const info=agentHub.info(clean(q.get('agentId'),64));
      if(!info)return fail(res,404,'Agent 不存在');
      return send(res,200,info);
    }
    if(req.method==='POST'&&p==='/api/agents/accept'){
      const o=await body(req);
      const agentId=clean(o.agentId,64);
      if(!agentId)return fail(res,400,'请选择 Agent');
      try{
        const rec=agentHub.accept(agentId,{name:o.name,ip:o.ip,group:o.group});
        // 接入后同步为正式主机（供监控与采集使用）
        const existing=db.servers.find(s=>s.agentId===agentId);
        if(existing){
          existing.name=rec.name; existing.ip=rec.ip||existing.ip; existing.group=rec.group||existing.group;
          existing.status='online'; existing.lastSeen=iso(); existing.demo=false;
          persist();
        }else{
          db.servers.unshift({
            id:makeId('server'),agentId,name:rec.name,ip:rec.ip||'',group:rec.group||'Agent 节点',
            type:'Agent 节点',os:rec.os||'',cpu:0,memory:0,disk:0,status:'online',
            lastSeen:iso(),demo:false,createdAt:iso(),templateId:'tpl-default'
          });
          persist();
          log('agent',`主机 ${rec.name} 已由 Agent 接入`);
        }
        return send(res,200,{ok:true,agent:rec});
      }catch(e){return fail(res,400,e.message);}
    }
    if(req.method==='DELETE'&&p==='/api/agents'){
      const q=new URL(req.url,'http://x').searchParams;
      const agentId=clean(q.get('agentId'),64);
      if(!agentId)return fail(res,400,'缺少 agentId');
      const removed=agentHub.remove(agentId);
      const srv=db.servers.find(s=>s.agentId===agentId);
      if(srv){db.servers=db.servers.filter(s=>s.agentId!==agentId);persist();log('agent',`移除 Agent 主机 ${srv.name}`);}
      return send(res,200,{ok:true,removed});
    }
    if(req.method==='POST'&&p==='/api/agents/task'){
      const o=await body(req);
      const agentId=clean(o.agentId,64);
      if(!agentId)return fail(res,400,'缺少 agentId');
      const action=clean(o.action,40);
      if(!agentHub.TASK_ACTIONS[action])return fail(res,400,'不支持的任务类型');
      const payload=o.payload&&typeof o.payload==='object'?o.payload:{};
      // 命令执行有额外安全约束
      if(action==='exec'){
        const cmd=String(payload.command||'').trim();
        if(!cmd)return fail(res,400,'请填写要执行的命令');
        if(cmd.length>2000)return fail(res,400,'命令过长');
        const blocked=/\b(rm\s+-rf\s+\/|mkfs|dd\s+if=|shutdown|reboot|halt|poweroff|:\(\)\s*\{)/i;
        if(blocked.test(cmd))return fail(res,403,'该命令被安全策略拒绝');
      }
      try{
        const r=await agentHub.dispatch(agentId,action,payload,Number(o.timeoutMs)||120000);
        if(audit)audit.record({actor:currentUser(req)?currentUser(req).username:'admin',actorName:currentUser(req)?currentUser(req).displayName:'管理员',category:'agent',action:'agent-'+action,target:agentId,clusterId:'',result:r.ok?'success':'failed',message:action==='exec'?String(payload.command||'').slice(0,200):(r.stdout||'').slice(0,200)});
        return send(res,200,{ok:true,result:r});
      }catch(e){return fail(res,502,e.message);}
    }
    if(req.method==='GET'&&p==='/api/agents/pending'){
      return send(res,200,{pending:agentHub.listPending()});
    }
    /* ---------------- SSH 通道 ---------------- */
    if(req.method==='GET'&&p==='/api/ssh/stats'){
      return send(res,200,sshHub.stats());
    }
    if(req.method==='GET'&&p==='/api/ssh/info'){
      const q=new URL(req.url,'http://x').searchParams;
      const serverId=clean(q.get('serverId'),64);
      if(!serverId)return fail(res,400,'缺少 serverId');
      const s=db.servers.find(x=>x.id===serverId);
      if(!s)return fail(res,404,'服务器不存在');
      return send(res,200,{server:{...s,collect:s.collect}});
    }
    if(req.method==='POST'&&p==='/api/ssh/ticket'){
      const o=await body(req);
      const serverId=clean(o.serverId,64);
      if(!serverId)return fail(res,400,'缺少 serverId');
      if(!requirePerm(req,res,'platform:servers-write'))return;
      const cfg=sshHub.readServerSSH(serverId);
      if(!cfg)return fail(res,403,'该主机未配置 SSH 凭据');
      const ticket=sshHub.issueTicket(serverId,currentUser(req)?currentUser(req).id:'admin');
      return send(res,200,{ok:true,ticket});
    }
    if(req.method==='GET'&&p==='/api/ssh/files'){
      const q=new URL(req.url,'http://x').searchParams;
      const serverId=clean(q.get('serverId'),64);
      const dir=clean(q.get('dir')||'/',2000);
      if(!serverId)return fail(res,400,'缺少 serverId');
      if(!requirePerm(req,res,'platform:servers-read'))return;
      const r=await sshHub.listFiles(serverId,dir);
      if(r.error)return fail(res,400,r.error);
      return send(res,200,{files:r.files});
    }
    if(req.method==='POST'&&p==='/api/ssh/download'){
      const o=await body(req);
      const serverId=clean(o.serverId,64);
      const dir=clean(o.dir,2000);
      if(!serverId||!dir)return fail(res,400,'缺少参数');
      if(!requirePerm(req,res,'platform:servers-read'))return;
      try{
        const dl=await sshHub.downloadFile(serverId,dir);
        // 返回临时下载链接（5 分钟有效），避免把二进制塞进 JSON
        const dlId=makeId('dl');
        dlMap.set(dlId,{path:dl.path,expires:Date.now()+5*60*1000});
        return send(res,200,{ok:true,blobUrl:'/api/ssh/dl/'+dlId,filename:path.basename(dir),size:dl.size});
      }catch(e){return fail(res,502,e.message);}
    }
    if(req.method==='GET'&&/^\/api\/ssh\/dl\/(\w+)$/.test(p)){
      const id=p.match(/^\/api\/ssh\/dl\/(\w+)$/)[1];
      const rec=dlMap.get(id);
      if(!rec||Date.now()>rec.expires){dlMap.delete(id);return fail(res,404,'下载链接已过期');}
      if(!fs.existsSync(rec.path)){dlMap.delete(id);return fail(res,404,'文件不存在');}
      try{
        const st=fs.statSync(rec.path);
        res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':`attachment; filename="${encodeURIComponent(rec.filename||'file')}"`,'Cache-Control':'no-store','Content-Length':st.size});
        const rs=fs.createReadStream(rec.path);
        rs.pipe(res);
        rs.on('end',()=>{try{fs.unlinkSync(rec.path);}catch{}});
      }catch(e){dlMap.delete(id);return fail(res,500,e.message);}
      dlMap.delete(id);
      return;
    }
    if(req.method==='POST'&&p==='/api/ssh/upload'){
      const form=await multipart(req);
      const serverId=clean(form.serverId,64);
      const dir=clean(form.dir,2000);
      if(!serverId||!dir||!form.file||!form.file.filename)return fail(res,400,'缺少参数');
      if(!requirePerm(req,res,'platform:servers-write'))return;
      try{
        await sshHub.uploadFile(serverId,form.file.filename,dir);
        try{fs.unlinkSync(form.file.filename);}catch{/* 忽略 */}
        return send(res,200,{ok:true});
      }catch(e){try{fs.unlinkSync(form.file.filename);}catch{}return fail(res,502,e.message);}
    }
    if(req.method==='POST'&&p==='/api/ssh/mkdir'){
      const o=await body(req);
      const serverId=clean(o.serverId,64);
      const dir=clean(o.dir,2000);
      if(!serverId||!dir)return fail(res,400,'缺少参数');
      if(!requirePerm(req,res,'platform:servers-write'))return;
      const cfg=sshHub.readServerSSH(serverId);
      if(!cfg)return fail(res,403,'该主机未配置 SSH 凭据');
      const {args,keyFile,user,host}=sshHub.buildSSHArgs(cfg);
      return new Promise((resolve,reject)=>{
        const child=spawn('ssh',[...args,user+'@'+host,'mkdir','-p',dir],{timeout:15000});
        let err='';child.stderr.on('data',(d)=>err+=d.toString('utf8'));
        child.on('close',(code)=>{
          if(keyFile&&keyFile.startsWith(DATA_DIR))try{fs.unlinkSync(keyFile);}catch{}
          if(code!==0)resolve(fail(res,400,err.trim()||`mkdir 失败`));
          else resolve(send(res,200,{ok:true}));
        });
        child.on('error',(e)=>{if(keyFile&&keyFile.startsWith(DATA_DIR))try{fs.unlinkSync(keyFile);}catch{}resolve(fail(res,502,e.message));});
      });
    }
    /* ---------------- 大模型代理 ---------------- */
    if(req.method==='GET'&&p==='/api/llm/providers'){
      if(!requirePerm(req,res,'platform:settings'))return;
      return send(res,200,{providers:(db.llm_providers||[]).map(llm.sanitize)});
    }
    /* ---------------- 技能记忆库 ---------------- */
    if(req.method==='GET'&&p==='/api/llm/skills'){
      if(!requirePerm(req,res,'platform:settings'))return;
      const list=skillEngine.all().map((s)=>({...s,rate:(Number(s.use_count)||0)>0?Math.round((Number(s.success_count)||0)/(Number(s.use_count)||1)*100):null}));
      return send(res,200,{skills:list});
    }
    if(req.method==='POST'&&p==='/api/llm/skills'){
      if(!requirePerm(req,res,'platform:settings'))return;
      const o=await body(req);
      if(!clean(o.name))return fail(res,400,'技能名称必填');
      const steps=Array.isArray(o.steps)?o.steps.filter((x)=>x&&x.tool):[];
      const rec=await skillEngine.save({
        name:o.name, description:o.description,
        keywords:skillKeywords(o.keywords),
        steps
      });
      return send(res,201,rec);
    }
    if(req.method==='PATCH'&&/^\/api\/llm\/skills\/\w+$/.test(p)){
      if(!requirePerm(req,res,'platform:settings'))return;
      const o=await body(req);
      const rec=await skillEngine.update(p.split('/').pop(),o);
      if(!rec)return fail(res,404,'技能不存在');
      return send(res,200,rec);
    }
    if(req.method==='DELETE'&&/^\/api\/llm\/skills\/\w+$/.test(p)){
      if(!requirePerm(req,res,'platform:settings'))return;
      const ok=await skillEngine.remove(p.split('/').pop());
      if(!ok)return fail(res,404,'技能不存在');
      return send(res,200,{ok:true});
    }
    /* 技能检索（供前端预览匹配效果） */
    if(req.method==='GET'&&p==='/api/llm/skills/search'){
      if(!requirePerm(req,res,'platform:settings'))return;
      const q=new URL(req.url,'http://x').searchParams.get('q')||'';
      const matches=skillEngine.search(q,Math.min(10,Number(new URL(req.url,'http://x').searchParams.get('limit'))||5));
      return send(res,200,{query:q,matches:matches.map((m)=>({...m.skill,score:Math.round(m.score*100)/100}))});
    }
    if(req.method==='POST'&&p==='/api/llm/providers'){
      if(!requirePerm(req,res,'platform:settings'))return;
      const o=await body(req);
      const kind=['builtin','openai','azure'].includes(o.kind)?o.kind:'builtin';
      if(kind!=='builtin'&&!clean(o.base_url))return fail(res,400,'接口地址必填');
      if(kind!=='builtin'&&!clean(o.model))return fail(res,400,'模型名称必填');
      const enc=kind==='builtin'?{encrypted:'',scheme:'none'}:llm.encryptKey(clean(o.api_key||''));
      const rec={id:makeId('llm'),name:clean(o.name)||'新接口',kind,api_key_encrypted:enc.encrypted,base_url:clean(o.base_url),model:clean(o.model),temperature:bounded(o.temperature,0,2,0.7),timeout_sec:bounded(o.timeout_sec,5,300,60),is_active:!!o.is_active,created_at:iso()};
      db.llm_providers=[rec,...(db.llm_providers||[])];
      log('llm',`新增大模型接口 ${rec.name}（${rec.kind}）`);
      persist();return send(res,201,llm.sanitize(rec));
    }
    if(req.method==='PATCH'&&/^\/api\/llm\/providers\/\w+$/.test(p)){
      if(!requirePerm(req,res,'platform:settings'))return;
      const id=p.split('/').pop();
      const rec=(db.llm_providers||[]).find(x=>x.id===id);
      if(!rec)return fail(res,404,'接口不存在');
      const o=await body(req);
      if(o.name!==undefined)rec.name=clean(o.name)||'新接口';
      if(o.kind!==undefined)rec.kind=['builtin','openai','azure'].includes(o.kind)?o.kind:'builtin';
      if(o.base_url!==undefined)rec.base_url=clean(o.base_url);
      if(o.model!==undefined)rec.model=clean(o.model);
      if(o.temperature!==undefined)rec.temperature=bounded(o.temperature,0,2,0.7);
      if(o.timeout_sec!==undefined)rec.timeout_sec=bounded(o.timeout_sec,5,300,60);
      if(o.is_active!==undefined)rec.is_active=!!o.is_active;
      if(o.api_key&&o.api_key.trim()){const e=llm.encryptKey(clean(o.api_key));rec.api_key_encrypted=e.encrypted;}
      if(o.set_active!==undefined){
        if(o.set_active){for(const x of db.llm_providers||[])x.is_active=false;}
        rec.is_active=!!o.set_active;
      }
      log('llm',`更新大模型接口 ${rec.name}`);
      persist();return send(res,200,llm.sanitize(rec));
    }
    if(req.method==='DELETE'&&/^\/api\/llm\/providers\/\w+$/.test(p)){
      if(!requirePerm(req,res,'platform:settings'))return;
      const i=(db.llm_providers||[]).findIndex(x=>x.id===p.split('/').pop());
      if(i<0)return fail(res,404,'接口不存在');
      const name=db.llm_providers[i].name;
      db.llm_providers.splice(i,1);
      log('llm',`删除大模型接口 ${name}`);
      persist();return send(res,200,{ok:true});
    }
    /* 连接测试：用一条极短消息验证地址/密钥/模型是否可用，失败返回具体原因 */
    if(req.method==='POST'&&/^\/api\/llm\/providers\/\w+\/test$/.test(p)){
      if(!requirePerm(req,res,'platform:settings'))return;
      const rec=(db.llm_providers||[]).find(x=>x.id===p.split('/')[4]);
      if(!rec)return fail(res,404,'接口不存在');
      if(rec.kind==='builtin')return send(res,200,{ok:true,reply:'内置本地规则接口，无需连接测试。',provider:rec.name});
      if(!rec.base_url)return send(res,200,{ok:false,error:'未配置接口地址',provider:rec.name});
      if(!rec.model)return send(res,200,{ok:false,error:'未配置模型名称',provider:rec.name});
      if(!rec.api_key_encrypted)return send(res,200,{ok:false,error:'未配置 API 密钥',provider:rec.name});
      try{
        const started=Date.now();
        const reply=await llm.chatComplete(rec,[{role:'user',content:'连接测试，请只回复：OK'}],{});
        log('llm',`连接测试成功 ${rec.name}（${Date.now()-started}ms）`);
        const text=String(reply).trim();
        // 空正文：网络/鉴权已通过，可能该模型把输出预算用于推理思考
        return send(res,200,{ok:true,reply:text||'（模型已响应但未返回正文：连接与鉴权正常；若为推理模型属正常现象）',empty:text==='',latency:Date.now()-started,provider:rec.name});
      }catch(e){
        log('llm',`连接测试失败 ${rec.name}：${e.message}`);
        return send(res,200,{ok:false,error:e.message,provider:rec.name});
      }
    }
    if(req.method==='POST'&&p==='/api/llm/chat'){
      const o=await body(req);
      const q=clean(o.question,4000);
      if(!q)return fail(res,400,'问题不能为空');
      const active=(db.llm_providers||[]).find(x=>x.is_active);
      if(!active||active.kind==='builtin'){
        const reply=assistantReply(q);
        return send(res,200,{answer:reply,provider:'builtin',finish_reason:'builtin'});
      }
      const messages=[{role:'system',content:`你是一名运维助手，基于以下平台数据作答。当前有 ${db.servers.length} 台服务器、${db.monitors.length} 项服务监控、${db.alerts.filter(a=>a.status==='open').length} 条待处理告警。回答要简洁、可操作，优先给出具体命令或检查步骤。`},{role:'user',content:q}];
      const extra=o.extra||{};
      try{
        const answer=await llm.chatComplete(active,messages,{extra});
        return send(res,200,{answer,provider:active.name,finish_reason:'stop'});
      }catch(e){
        log('llm',`大模型 ${active.name} 调用失败：${e.message}`);
        const fallback=assistantReply(q);
        return send(res,200,{answer:fallback,provider:'builtin',finish_reason:'fallback',error:e.message});
      }
    }
    /* Agent 执行模式：大模型通过工具调用真正操作系统（命令执行/告警处置/巡检/备份） */
    if(req.method==='POST'&&p==='/api/llm/agent'){
      if(!requirePerm(req,res,'platform:settings'))return;
      const o=await body(req);
      const q=clean(o.question,2000);
      if(!q)return fail(res,400,'问题不能为空');
      const active=(db.llm_providers||[]).find(x=>x.is_active);
      if(!active||active.kind==='builtin'){
        return send(res,200,{answer:'Agent 执行模式需要先在「大模型配置」接入并启用一个真实大模型接口（当前使用本地规则引擎，无法执行操作）。',steps:[],provider:'builtin',finish_reason:'builtin'});
      }
      const user=currentUser(req);
      try{
        const r=await runAgent({
          db:()=>db, agentHub, sshHub, log, audit,
          runInspection:()=>{const findings=inspect();log('inspection',`Agent 触发巡检，发现 ${findings.length} 个风险项`);persist();return findings;},
          checkMonitor:(m)=>checkMonitor(m),
          createBackup:(name)=>{const rec={id:makeId('bk'),name:name||`快照 ${new Date().toLocaleString('zh-CN',{hour12:false})}`,createdAt:iso(),data:JSON.parse(JSON.stringify({servers:db.servers,monitors:db.monitors,templates:db.templates,rules:db.rules,settings:db.settings}))};db.backups.unshift(rec);persist();log('backup',`Agent 创建备份快照 ${rec.name}`);return rec;},
          persist, provider:active,
          question:q,
          actor:user?user.username:'admin', actorName:user?user.displayName||user.username:'管理员',
          // 进程内调用平台 API：透传当前用户的会话 cookie，鉴权/权限/审计与浏览器请求完全一致
          platformCall:({method,path,body})=>platformCall({method,path,body,cookieHeader:req.headers.cookie}),
          // 技能记忆库：检索历史沉淀流程 → 提示模型复用 → 统计成功率
          skillEngine
        });
        log('llm',`Agent 任务完成（${r.steps.length} 次工具调用，finish=${r.finish_reason}）`);
        return send(res,200,r);
      }catch(e){
        log('llm',`Agent 任务异常：${e.message}`);
        return fail(res,502,e.message);
      }
    }
    /* SSE 流式问答：返回 text/event-stream，前端逐段追加 */
    if(req.method==='POST'&&p==='/api/llm/chat/stream'){
      const o=await body(req);
      const q=clean(o.question,4000);
      if(!q)return fail(res,400,'问题不能为空');
      const active=(db.llm_providers||[]).find(x=>x.is_active);
      if(!active||active.kind==='builtin'){
        res.setHeader('Content-Type','text/event-stream');
        res.setHeader('Cache-Control','no-cache');
        res.write('data:'+JSON.stringify({text:assistantReply(q),provider:'builtin'})+'\n\n');
        res.end();return;
      }
      res.setHeader('Content-Type','text/event-stream');
      res.setHeader('Cache-Control','no-cache');
      const messages=[{role:'system',content:`你是一名运维助手，基于平台数据作答。当前有 ${db.servers.length} 台服务器、${db.monitors.length} 项服务监控、${db.alerts.filter(a=>a.status==='open').length} 条待处理告警。回答要简洁、可操作，优先给出具体命令或检查步骤。`},{role:'user',content:q}];
      const stream=llm.chatStream(active,messages,{extra:o.extra||{}});
      stream.readable.pipe(res,{end:false});
      stream.readable.on('end',()=>{res.end();});
      stream.promise.catch((e)=>{
        log('llm',`流式问答失败：${e.message}`);
        if(!res.writableEnded)res.write('data:'+JSON.stringify({text:'',error:e.message,provider:'builtin'})+'\n\n');
        res.end();
      });
      return;
    }
    /* ---------------- 健康诊断 ---------------- */
    if(req.method==='GET'&&p==='/api/diagnostics'){
      if(!requirePerm(req,res,'platform:audit-read'))return;
      const result=await runDiagnostics({
        DATA_DIR, env: process.env,
        clusters: k8s.list ? k8s.list() : [],
        collectorStore, db,
        uptimeSeconds: Math.floor((Date.now()-startedAt)/1000),
        storageName: store.name,
        collectLast: lastCollectResult
      });
      return send(res,200,result);
    }
    /* ---------------- 审计日志 ---------------- */
    if(req.method==='GET'&&p==='/api/audit/events'){
      if(!requirePerm(req,res,'platform:audit-read'))return;
      const q=new URL(req.url,'http://x').searchParams;
      const data=audit.list({
        actor:clean(q.get('actor'),60), action:clean(q.get('action'),60), category:clean(q.get('category'),40),
        result:clean(q.get('result'),20), q:clean(q.get('q'),120), from:q.get('from')||'', to:q.get('to')||'',
        limit:Number(q.get('limit'))||200
      });
      return send(res,200,{...data,stats:audit.stats(),riskyActions:RISKY_ACTIONS});
    }
    if(req.method==='GET'&&p==='/api/audit/export'){
      if(!requirePerm(req,res,'platform:audit-read'))return;
      const text=audit.exportText({limit:Number(new URL(req.url,'http://x').searchParams.get('limit'))||1000});
      res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="guanxing-audit.csv"','Cache-Control':'no-store'});
      return res.end('\uFEFF'+text);
    }
    /* ---------------- 变更计划（审批流） ---------------- */
    if(req.method==='GET'&&p==='/api/change-plans'){
      return send(res,200,{plans:audit.listPlans({status:clean(new URL(req.url,'http://x').searchParams.get('status'),20)})});
    }
    if(req.method==='POST'&&p==='/api/change-plans'){
      const o=await body(req);
      const action=clean(o.action,40);
      if(!RISKY_ACTIONS[action])return fail(res,400,'不支持的变更类型');
      const u=currentUser(req);
      const plan=audit.createPlan({
        title:clean(o.title,120)||RISKY_ACTIONS[action].title,
        action, target:clean(o.target,200), targetKind:clean(o.targetKind,60),
        namespace:clean(o.namespace,120), clusterId:clean(o.clusterId,60),
        createdBy:u?u.username:'admin', createdByName:u?(u.displayName||u.username):'管理员',
        payload:o.payload||{}, snapshot:o.snapshot||null, diff:clean(o.diff,8000), risk:'high'
      });
      log('audit',`创建变更计划：${plan.title}（${plan.target}）`);
      return send(res,201,{ok:true,plan});
    }
    const planId=p.match(/^\/api\/change-plans\/([\w-]+)$/);
    if(planId&&['POST','DELETE'].includes(req.method)){
      const plan=audit.findPlan(planId[1]);
      if(!plan)return fail(res,404,'变更计划不存在');
      const u=currentUser(req);
      const actor=u?u.username:'admin';
      if(req.method==='DELETE'){
        if(!requirePerm(req,res,'platform:audit-read'))return;
        audit.removePlan(plan.id);return send(res,200,{ok:true});
      }
      const o=await body(req).catch(()=>({}));
      const op=clean(o.op,30);
      if(op==='approve'){
        if(plan.status!=='pending')return fail(res,400,`该计划已${plan.status==='approved'?'审批':'处理'}，无法重复审批`);
        if(plan.createdBy===actor&&!userCan(req,'platform:change-approve-self'))return fail(res,403,'不能审批自己提交的变更计划');
        audit.updatePlan(plan.id,{status:'approved',approvedBy:actor,approvedAt:new Date().toISOString(),reason:clean(o.reason,300)});
        log('audit',`审批通过变更计划：${plan.title}`);
        return send(res,200,{ok:true,plan:audit.findPlan(plan.id)});
      }
      if(op==='reject'){
        if(plan.status!=='pending')return fail(res,400,'该计划已处理，无法重复操作');
        audit.updatePlan(plan.id,{status:'rejected',rejectedBy:actor,rejectedAt:new Date().toISOString(),reason:clean(o.reason,300)});
        log('audit',`驳回变更计划：${plan.title}`);
        return send(res,200,{ok:true,plan:audit.findPlan(plan.id)});
      }
      if(op==='rollback'){
        if(plan.status!=='executed')return fail(res,400,'仅已执行的计划可回滚');
        if(!requirePerm(req,res,'platform:change-approve'))return;
        audit.updatePlan(plan.id,{status:'rolled-back'});
        return send(res,200,{ok:true,plan:audit.findPlan(plan.id),message:'已标记为回滚（需按快照手工恢复）'});
      }
      return fail(res,400,'op 需为 approve / reject / rollback');
    }
    if(req.method==='GET'&&p==='/api/rbac/me'){
      const u=currentUser(req);
      if(!u)return fail(res,401,'未登录');
      const roles=RBAC_STORE.listRoles();
      const perms=new Set();
      if(u.builtin){perms.add('*');}else{for(const rid of u.roles||[]){const role=roles.find(r=>r.id===rid);if(role)for(const pm of role.permissions||[])perms.add(pm);}}
      return send(res,200,{user:{id:u.id,username:u.username,displayName:u.displayName||u.username,roles:u.roles||[],builtin:!!u.builtin},permissions:[...perms],projects:rbac.allowedProjects(u,roles,RBAC_STORE.listProjects())});
    }
    if(p==='/api/k8s'||p.startsWith('/api/k8s/')){if(await k8s(req,res,url,{send,fail,readBody:body,query:url.searchParams}))return;}
    if(p==='/api/registry'||p.startsWith('/api/registry/')){if(await registry(req,res,url,{send,fail,readBody:body,bodyBuffer,query:url.searchParams}))return;}
    if(p==='/api/helm'||p.startsWith('/api/helm/')){if(await helm(req,res,url,{send,fail,readBody:body,query:url.searchParams}))return;}
    /* ---------------- 主机采集（SSH 探测 / Grafana / Zabbix） ---------------- */
    if(req.method==='GET'&&p==='/api/collect/sources')return send(res,200,{sources:collectorStore.list()});
    /* ---- SSH 私钥管理：上传文件或粘贴内容，内容仅存服务端 ---- */
    if(req.method==='GET'&&p==='/api/collect/keys')return send(res,200,{keys:collectorStore.listKeys()});
    if(req.method==='POST'&&p==='/api/collect/keys'){if(!requirePerm(req,res,'platform:collect-write'))return;
      const o=await body(req);
      let content=String(o.content||'');
      if(o.base64){try{content=Buffer.from(String(o.base64),'base64').toString('utf8');}catch{return fail(res,400,'私钥文件解析失败');}}
      if(!content.trim())return fail(res,400,'请上传私钥文件或粘贴私钥内容');
      try{
        const rec=collectorStore.saveKey(clean(o.name,90),content);
        log('collector',`保存 SSH 私钥 ${rec.name}（${rec.type}${rec.bits?' '+rec.bits+'bit':''}）`);
        return send(res,201,{ok:true,key:rec});
      }catch(e){return fail(res,400,e.message);}
    }
    const colKey=p.match(/^\/api\/collect\/keys\/([\w-]+)$/);
    if(colKey&&req.method==='DELETE'){
      if(!collectorStore.removeKey(colKey[1]))return fail(res,404,'私钥不存在');
      log('collector',`删除 SSH 私钥 ${colKey[1]}`);
      return send(res,200,{ok:true});
    }
    if(req.method==='POST'&&p==='/api/collect/sources'){if(!requirePerm(req,res,'platform:collect-write'))return;
      const o=await body(req);
      const kind=['grafana','zabbix'].includes(o.kind)?o.kind:null;
      if(!kind)return fail(res,400,'采集源类型必须是 grafana 或 zabbix');
      if(!clean(o.url))return fail(res,400,'请填写采集源地址');
      const rec=collectorStore.save({kind,name:clean(o.name)||kind,url:clean(o.url),username:clean(o.username),password:o.password?String(o.password):'',token:o.token?String(o.token):'',datasource:clean(o.datasource),query:o.query?String(o.query):'',hostLabel:clean(o.hostLabel)});
      log('collector',`新增${kind==='grafana'?'Grafana':'Zabbix'}采集源 ${rec.name}`);
      persist();return send(res,201,{ok:true,source:{...rec,password:undefined,token:undefined}});
    }
    const colSrc=p.match(/^\/api\/collect\/sources\/([\w-]+)(\/test)?$/);
    if(colSrc&&['PATCH','DELETE'].includes(req.method)){
      const src=collectorStore.find(colSrc[1]);
      if(!src)return fail(res,404,'采集源不存在');
      if(req.method==='DELETE'){collectorStore.remove(src.id);log('collector',`删除采集源 ${src.name}`);persist();return send(res,200,{ok:true});}
      const o=await body(req);
      collectorStore.save({...src,...o,id:src.id});
      persist();return send(res,200,{ok:true});
    }
    if(colSrc&&req.method==='POST'&&colSrc[2]==='/test'){
      const src=collectorStore.find(colSrc[1]);
      if(!src)return fail(res,404,'采集源不存在');
      try{
        if(src.kind==='grafana'){const ds=await grafanaDatasources(src);return send(res,200,{ok:true,kind:'grafana',datasources:ds});}
        const hosts=await zabbixHosts(src,src.token);
        return send(res,200,{ok:true,kind:'zabbix',hosts:hosts.slice(0,50),hostCount:hosts.length});
      }catch(e){return fail(res,502,`采集源测试失败：${e.message}`);}
    }
    if(req.method==='GET'&&p==='/api/collect/sources/grafana/datasources'){
      const src=collectorStore.find(url.searchParams.get('id')||'');
      if(!src)return fail(res,404,'采集源不存在');
      try{return send(res,200,{datasources:await grafanaDatasources(src)});}
      catch(e){return fail(res,502,`读取数据源失败：${e.message}`);}
    }
    if(req.method==='GET'&&p==='/api/collect/sources/zabbix/hosts'){
      const src=collectorStore.find(url.searchParams.get('id')||'');
      if(!src)return fail(res,404,'采集源不存在');
      try{const hosts=await zabbixHosts(src,src.token);return send(res,200,{hosts,hostCount:hosts.length});}
      catch(e){return fail(res,502,`读取 Zabbix 主机失败：${e.message}`);}
    }
    if(req.method==='POST'&&p==='/api/collect/run'){
      const r=await runCollection({db,collectorStore,log,persist});
      lastCollectResult={...r,at:new Date().toISOString()};
      return send(res,200,{ok:true,...r});
    }
    const srvProbe=p.match(/^\/api\/servers\/([a-zA-Z0-9_-]+)\/probe$/);
    if(srvProbe&&req.method==='POST'){
      const s=db.servers.find(x=>x.id===srvProbe[1]);
      if(!s)return fail(res,404,'主机不存在');
      const sc=(s.collect&&s.collect.ssh)||{};
      let keyContent='';
      if(sc.keyId){const k=collectorStore.findKey(sc.keyId);if(k)keyContent=k.content;}
      const {sshProbe}=require('./collector.js');
      const r=await sshProbe({...sc,host:sc.host||s.ip,keyContent},log);
      if(!r.ok)return fail(res,502,`SSH 探测失败：${r.error}`);
      return send(res,200,{ok:true,...r});
    }
    if(req.method==='GET'&&p==='/api/state')return send(res,200,publicState());
    if(req.method==='GET'&&p==='/api/dashboard')return send(res,200,{...cardData(),lastEvents:db.logs.slice(0,12),highLoad:[...db.servers].sort((a,b)=>b.disk-a.disk).slice(0,5),alerts:db.alerts.filter(a=>a.status==='open').slice(0,6),inspections:db.inspections.slice(0,8),fleetMetrics:db.metrics.fleet,alertDistribution:{critical:db.alerts.filter(a=>a.level==='critical'&&a.status==='open').length,warning:db.alerts.filter(a=>a.level==='warning'&&a.status==='open').length,resolved:db.alerts.filter(a=>a.status==='resolved').length,acknowledged:db.alerts.filter(a=>a.status==='acknowledged').length}});
    if(req.method==='POST'&&p==='/api/servers'){if(!requirePerm(req,res,'platform:servers-write'))return;const o=await body(req);if(!clean(o.name)||!clean(o.ip))return fail(res,400,'主机名称和 IP 必填');if(db.servers.some(s=>s.ip===clean(o.ip)))return fail(res,409,'IP 地址已存在');const obj={id:makeId('node'),name:clean(o.name),ip:clean(o.ip),group:clean(o.group)||'未分组',type:clean(o.type)||'服务器',os:clean(o.os)||'Linux',status:'offline',cpu:0,memory:0,disk:0,lastSeen:null,templateId:clean(o.templateId)||'tpl-default',tags:[],createdAt:iso()};if(o.collect)obj.collect=normalizeCollect(o.collect);db.servers.unshift(obj);log('server',`添加服务器 ${obj.name} (${obj.ip})`);persist();return send(res,201,obj);}
    const srv=p.match(/^\/api\/servers\/([a-zA-Z0-9_-]+)$/);
    if(srv&&['PATCH','DELETE'].includes(req.method)){const idx=db.servers.findIndex(s=>s.id===srv[1]);if(idx<0)return fail(res,404,'服务器不存在');const target=db.servers[idx];if(req.method==='DELETE'){db.servers.splice(idx,1);log('server',`删除服务器 ${target.name}`);persist();return send(res,200,{ok:true});}const o=await body(req);for(const key of ['name','ip','group','type','os','templateId'])if(o[key]!==undefined)target[key]=clean(o[key]);if(o.status==='offline'||o.status==='online')target.status=o.status;if(o.collect!==undefined)target.collect=normalizeCollect(o.collect);log('server',`修改服务器 ${target.name}`);persist();return send(res,200,target);}
    if(req.method==='POST'&&p==='/api/monitors'){if(!requirePerm(req,res,'platform:monitors-write'))return;const o=await body(req);const obj={id:makeId('service'),name:clean(o.name)||'未命名服务',url:validateMonitorUrl(o.url),interval:bounded(o.interval,30,3600,60),expectedStatus:bounded(o.expectedStatus,100,599,200),enabled:!!o.enabled,status:'unknown',lastChecked:null,latency:null,serverId:clean(o.serverId)};db.monitors.push(obj);log('monitor',`新增服务监控 ${obj.name}`);persist();return send(res,201,obj);}
    const mon=p.match(/^\/api\/monitors\/([\w-]+)(\/check)?$/);
    if(mon){const m=db.monitors.find(x=>x.id===mon[1]);if(!m)return fail(res,404,'监控不存在');if(req.method==='POST'&&mon[2]==='/check')return send(res,200,await checkMonitor(m));if(req.method==='PATCH'&&!mon[2]){const o=await body(req);if(o.url!==undefined)m.url=validateMonitorUrl(o.url);for(const k of ['name','serverId'])if(o[k]!==undefined)m[k]=clean(o[k]);if(o.enabled!==undefined)m.enabled=!!o.enabled;if(o.interval!==undefined)m.interval=bounded(o.interval,30,3600,60);if(o.expectedStatus!==undefined)m.expectedStatus=bounded(o.expectedStatus,100,599,200);persist();return send(res,200,m);}if(req.method==='DELETE'&&!mon[2]){db.monitors=db.monitors.filter(x=>x.id!==m.id);log('monitor',`删除服务监控 ${m.name}`);persist();return send(res,200,{ok:true});}}
    if(req.method==='POST'&&p==='/api/alerts'){if(!requirePerm(req,res,'platform:alerts-write'))return;const o=await body(req);const item={id:makeId('alert'),title:clean(o.title)||'人工告警',message:clean(o.message,500),serverId:clean(o.serverId),level:o.level==='critical'?'critical':'warning',status:'open',source:'人工创建',createdAt:iso()};db.alerts.unshift(item);log('alert',`创建告警 ${item.title}`);persist();return send(res,201,item);}
    const alert=p.match(/^\/api\/alerts\/([\w-]+)$/);if(req.method==='PATCH'&&alert){const a=db.alerts.find(x=>x.id===alert[1]);if(!a)return fail(res,404,'告警不存在');const o=await body(req);if(!['open','acknowledged','resolved'].includes(o.status))return fail(res,400,'状态无效');a.status=o.status;a.updatedAt=iso();if(o.status==='resolved')a.resolvedAt=iso();log('alert',`将告警 ${a.title} 标记为 ${o.status}`);persist();return send(res,200,a);}
    if(req.method==='POST'&&p==='/api/rules'){if(!requirePerm(req,res,'platform:rules-write'))return;const o=await body(req);if(!['cpu','memory','disk'].includes(o.metric))return fail(res,400,'指标必须是 CPU、内存或磁盘');const item={id:makeId('rule'),name:clean(o.name)||'自定义告警规则',metric:o.metric,operator:'gte',threshold:bounded(o.threshold,1,100,80),level:o.level==='critical'?'critical':'warning',enabled:o.enabled!==false};db.rules.push(item);log('rule',`新增规则 ${item.name}`);persist();return send(res,201,item);}
    const rule=p.match(/^\/api\/rules\/([\w-]+)$/);if(rule){const r=db.rules.find(x=>x.id===rule[1]);if(!r)return fail(res,404,'规则不存在');if(req.method==='PATCH'){const o=await body(req);if(o.name!==undefined)r.name=clean(o.name);if(o.threshold!==undefined)r.threshold=bounded(o.threshold,1,100,r.threshold);if(o.enabled!==undefined)r.enabled=!!o.enabled;if(o.level!==undefined&&['warning','critical'].includes(o.level))r.level=o.level;persist();return send(res,200,r);}if(req.method==='DELETE'){db.rules=db.rules.filter(x=>x.id!==r.id);log('rule',`删除规则 ${r.name}`);persist();return send(res,200,{ok:true});}}
    if(req.method==='POST'&&p==='/api/templates'){if(!requirePerm(req,res,'platform:templates-write'))return;const o=await body(req);const t={id:makeId('tpl'),name:clean(o.name)||'新模板',description:clean(o.description,300),cpu:bounded(o.cpu,1,100,80),memory:bounded(o.memory,1,100,80),disk:bounded(o.disk,1,100,90),createdAt:iso()};db.templates.push(t);log('template',`创建模板 ${t.name}`);persist();return send(res,201,t);}
    const tpl=p.match(/^\/api\/templates\/([\w-]+)$/);if(tpl){const t=db.templates.find(x=>x.id===tpl[1]);if(!t)return fail(res,404,'模板不存在');if(req.method==='PATCH'){const o=await body(req);for(const k of ['name','description'])if(o[k]!==undefined)t[k]=clean(o[k]);for(const k of ['cpu','memory','disk'])if(o[k]!==undefined)t[k]=bounded(o[k],1,100,t[k]);persist();return send(res,200,t);}if(req.method==='DELETE'){if(db.servers.some(s=>s.templateId===t.id))return fail(res,409,'模板正在被服务器使用');db.templates=db.templates.filter(x=>x.id!==t.id);persist();return send(res,200,{ok:true});}}
    if(req.method==='POST'&&p==='/api/inspections/run')return send(res,200,{findings:inspect(),time:iso(),engine:'rules'});
    if(req.method==='POST'&&p==='/api/backups'){if(!requirePerm(req,res,'platform:backup-write'))return;const id=makeId('backup');const destination=path.join(BACKUP_DIR,`${id}.json`);const metadata={id,createdAt:iso(),name:`运维数据快照 ${new Date().toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}`,size:0};db.backups.unshift(metadata);log('backup',`创建备份 ${id}`);const snapshot={...db,meta:{...(db.meta||{}),exportedAt:iso()}};await store.queue;fs.writeFileSync(destination,JSON.stringify(snapshot,null,2));metadata.size=fs.statSync(destination).size;persist();return send(res,201,metadata);}
    const backup=p.match(/^\/api\/backups\/([\w-]+)\/download$/);if(backup&&req.method==='GET')return downloadBackup(req,res,backup[1]);
    if(req.method==='PATCH'&&p==='/api/settings'){if(!requirePerm(req,res,'platform:settings'))return;const o=await body(req);if(o.appName!==undefined)db.settings.appName=clean(o.appName,40)||'观星';if(o.company!==undefined)db.settings.company=clean(o.company,80);if(o.autoRefresh!==undefined)db.settings.autoRefresh=bounded(o.autoRefresh,10,300,30);if(o.autoRefreshEnabled!==undefined)db.settings.autoRefreshEnabled=!!o.autoRefreshEnabled;log('settings','平台设置已更新');persist();return send(res,200,(({id,...rest})=>rest)(db.settings));}
    if(req.method==='GET'&&p==='/api/reports/export'){const rows=[['名称','IP','分组','状态','CPU %','内存 %','磁盘 %','最后心跳'],...db.servers.map(s=>[s.name,s.ip,s.group,serverStatus(s),s.cpu,s.memory,s.disk,s.lastSeen||''])];const csv='\uFEFF'+rows.map(r=>r.map(v=>'"'+String(v).replace(/"/g,'""')+'"').join(',')).join('\r\n');res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="guanxing-servers.csv"'});return res.end(csv);}
    if(req.method==='GET'&&p==='/api/logs/export'){
      // 日志导出：支持 from/to（ISO 或 yyyy-MM-dd）与 type 过滤，时间倒序输出 CSV
      const q=url.searchParams;
      const parseTime=(v,endOfDay)=>{if(!v)return null;let t=Date.parse(v);if(Number.isNaN(t))return null;/* 纯日期按本地时区当天起止 */if(/^\d{4}-\d{2}-\d{2}$/.test(v))t=Date.parse(v+(endOfDay?'T23:59:59.999':'T00:00:00'));return t;};
      const from=parseTime(q.get('from'),false);const to=parseTime(q.get('to'),true);const type=clean(q.get('type'),40);
      const rows=db.logs.filter(l=>{const t=Date.parse(l.time);if(from&&t<from)return false;if(to&&t>to)return false;if(type&&type!=='all'&&l.type!==type)return false;return true;});
      const stamp=new Date().toISOString().slice(0,19).replace(/[:T]/g,'-');
      const csv='\uFEFF'+[['时间','类型','内容','来源'],...rows.map(l=>[fmtFullLocal(l.time),l.type,l.message,l.actor]).map(r=>r.map(v=>'"'+String(v??'').replace(/"/g,'""')+'"').join(','))].join('\r\n');
      log('backup',`导出日志 ${rows.length} 条（${from||to?`${q.get('from')||''}~${q.get('to')||''}`:'全部'}${type&&type!=='all'?'，类型 '+type:''}）`);
      persist();
      res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':`attachment; filename="guanxing-logs-${stamp}.csv"`,'Cache-Control':'no-store'});
      return res.end(csv);
    }
    return fail(res,404,'接口不存在');
  } catch(e){console.error('[API Error]',e);return fail(res,e.message?.includes('请求体过大')?413:400,e.message||'服务器错误');}
}
// 进入容器终端：WebSocket 升级走独立通道。浏览器无法为 WebSocket 附加 Authorization，
// 因此先用 /api/k8s/clusters/:id/exec-ticket 换取一次性票据，再连接 /api/k8s/exec?t=<ticket>。
server.on('upgrade',(req,socket,head)=>{
  // 三个通道依次尝试；每个通道自己 catch 错误，不影响下一个
  try {
    const handled = handleAgentUpgrade({hub:agentHub,env:process.env,log},req,socket);
    if(!handled){
      try { if(sshHub.handleUpgrade(req,socket)){return;} } catch(e){ console.error('[WS Upgrade ssh]',e.message); }
      try { if(k8s.upgrade(req,socket,{authorized})){return;} } catch(e){ console.error('[WS Upgrade k8s]',e.message); }
    }
  } catch(e){ console.error('[WS Upgrade]',e.message); }
  try{socket.destroy();}catch{}
});
// 初始化存储后再监听：避免启动早期数据未就绪时处理请求。
if (DEMO) {
  console.warn('警告：当前为演示模式（DEMO_MODE=1），无需登录且含示例数据，请勿暴露公网。');
}
if (!DEMO && (!process.env.ADMIN_PASSWORD || String(process.env.ADMIN_PASSWORD).length < 12)) {
  console.error('拒绝启动：正式模式（DEMO_MODE=0）要求在环境变量或 .env 中设置至少 12 位的 ADMIN_PASSWORD。');
  process.exit(1);
}
initStorage().then(() => {
  server.listen(PORT,HOST,()=>{console.log(`\n观星 Intelligent Ops ${DEMO?'[演示模式]':'[鉴权模式]'}\n地址: http://${HOST}:${PORT}\n存储: ${store.name}${store.file ? ' (' + store.file + ')' : ''}\n`);if(!DEMO)console.log('登录密码来自环境变量 ADMIN_PASSWORD。');if(DEMO&&HOST!=='127.0.0.1'&&HOST!=='localhost')console.warn('警告：演示模式无鉴权，请勿直接暴露公网。');});
}).catch((e)=>{console.error('存储初始化失败，服务未启动：',e);process.exit(1);});
if(process.env.MONITOR_ENABLED==='1')setInterval(()=>{if(!db)return;for(const m of db.monitors.filter(m=>m.enabled)){const due=!m.lastChecked||Date.now()-new Date(m.lastChecked).getTime()>=m.interval*1000;if(due)checkMonitor(m).catch(console.error);}},30000).unref();
// 主机采集调度：SSH 探测 / Grafana / Zabbix 周期性拉取（非 Agent 首选方式）
if(process.env.COLLECT_ENABLED!=='0')setInterval(()=>{if(!db)return;if(!db.servers.some(s=>s.collect&&s.collect.enabled!==false&&['ssh','grafana','zabbix'].includes(s.collect.mode)))return;runCollection({db,collectorStore,log,persist}).then(r=>{lastCollectResult={...r,at:new Date().toISOString()};}).catch(e=>{lastCollectResult={probed:0,updated:0,failed:1,errors:[e.message],at:new Date().toISOString()};console.error('[collector]',e.message);});},Math.max(30,Number(process.env.COLLECT_INTERVAL)||60)*1000).unref();
setInterval(()=>{for(const [key,until] of sessions)if(until<Date.now())sessions.delete(key);},3600000).unref();
module.exports={server};
