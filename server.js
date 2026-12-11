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
const fmtFullLocal = (t) => { const d = new Date(t); return isNaN(d) ? String(t ?? '') : d.toLocaleString('zh-CN', { hour12: false, timeZone: process.env.TZ || 'Asia/Shanghai' }); };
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
    console.log(`[DB] 已加载数据：服务器 ${db.servers.length}，告警 ${db.alerts.length}，日志 ${db.logs.length}`);
    return;
  }
  // 空库：演示模式注入演示数据，正式模式从空白开始
  db = DEMO ? seed() : productionTemplate();
  db.meta = { version: 1, initialized: true, createdAt: iso(), seededDemo: DEMO };
  db.settings = Object.assign({}, DEFAULT_SETTINGS, db.settings || {});
  await store.saveAll(db); await store.queue;
  console.log(DEMO ? '[DB] 初始化演示数据集' : '[DB] 初始化正式（空白）数据集');
}
function persist() { store.saveAll(db); }
function persistSync() { try { store.saveAll(db); store.queue; } catch { /* 尽力而为 */ } }
function log(type, message, actor='admin') { db.logs.unshift({ id:makeId('log'), time:iso(), type, message:clean(message,600), actor }); db.logs=db.logs.slice(0,2000); }
// K8S 可视化管理模块：集群凭据独立保存在 DATA_DIR/k8s-clusters.json，
// 因此既不进入 store.json，也不会被 /api/state 或“备份巡检”快照带出。
const k8s = createK8sRouter({ getDb: () => db, persist, log, DATA_DIR, env: process.env });
const registry = createRegistryRouter({ DATA_DIR, env: process.env, log, requireAuth, send, fail, readBody: body, bodyBuffer });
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
function authorized(req) { if (DEMO) return true; const v=sessions.get(cookie(req)); if(!v) return false; if(v<Date.now()){sessions.delete(cookie(req));return false;} return true; }
function requireAuth(req,res) { if (!authorized(req)) {fail(res,401,'未登录，请先登录管理后台');return false;} return true; }
function sessionCookie(value, clear=false) {return `gx_session=${value}; Path=/; HttpOnly; SameSite=Strict${process.env.COOKIE_SECURE==='1'?'; Secure':''}; ${clear?'Max-Age=0':'Max-Age=86400'}`;}
function isPrivateIp(host) { if(host==='localhost'||host.endsWith('.localhost')||host.endsWith('.local')) return true; const ip=net.isIP(host.replace(/^\[|\]$/g,'')); if(ip===6) return host==='::1'||host.startsWith('fc')||host.startsWith('fd')||host.startsWith('fe80')||host==='::'; if(ip===4){const p=host.split('.').map(Number);return p[0]===10||p[0]===127||p[0]===0||p[0]>=224||(p[0]===192&&p[1]===168)||(p[0]===172&&p[1]>=16&&p[1]<=31)||(p[0]===169&&p[1]===254)||(p[0]===100&&p[1]>=64&&p[1]<=127);} return false; }
function validateMonitorUrl(raw) { try {const u=new URL(raw); if(!['http:','https:'].includes(u.protocol)||u.username||u.password) throw 0; if(process.env.ALLOW_PRIVATE_MONITORS!=='1'&&isPrivateIp(u.hostname)) throw 0; return u.toString();} catch{ throw new Error('请输入有效的 HTTP(S) 网址；默认不允许私网地址');} }
function serverStatus(s){if(DEMO && s.demo)return s.status;return s.status==='offline'||(s.lastSeen && Date.now()-new Date(s.lastSeen).getTime()>STALE_MS)?'offline':'online';}
function cardData(){const online=db.servers.filter(s=>serverStatus(s)==='online').length;const open=db.alerts.filter(a=>a.status==='open');const critical=open.filter(a=>a.level==='critical').length;return {serverCount:db.servers.length,online,offline:db.servers.length-online,serviceCount:db.monitors.length,serviceEnabled:db.monitors.filter(m=>m.enabled).length,serviceHealthy:db.monitors.filter(m=>m.enabled&&m.status==='up').length,openAlerts:open.length,criticalAlerts:critical,warningAlerts:open.length-critical,riskCount:db.inspections.filter(i=>i.severity==='critical').length,summaryHealth:db.monitors.filter(m=>m.enabled).every(m=>m.status==='up')?100:Math.round(db.monitors.filter(m=>m.status==='up').length/Math.max(1,db.monitors.filter(m=>m.enabled).length)*100)};}
function thresholdFor(server,metric){const template=db.templates.find(t=>t.id===server.templateId);return template?.[metric] ?? db.settings.globalThresholds[metric] ?? 90;}
function evaluateMetrics(s) {for(const rule of db.rules.filter(r=>r.enabled)){const val=s[rule.metric];if(Number(val)<Number(rule.threshold))continue; const key=`metric:${rule.id}:${s.id}`; if(db.alerts.some(a=>a.sourceKey===key&&a.status==='open'))continue;db.alerts.unshift({id:makeId('alert'),serverId:s.id,title:`${s.name} ${rule.name}`,message:`${rule.metric.toUpperCase()} ${val}% 已达到阈值 ${rule.threshold}%`,level:rule.level,status:'open',source:'自动告警',sourceKey:key,createdAt:iso()});log('alert',`${s.name} 触发自动告警：${rule.name}`,'monitor');} }
function publicState(){const cleanSettings=(({id,...rest})=>rest)(Object.assign({},DEFAULT_SETTINGS,db.settings));return { ...db, settings:cleanSettings, metrics:db.metrics, k8sClusters:k8s.count(), meta:{demo:DEMO,uptimeSeconds:Math.floor((Date.now()-startedAt)/1000),agentConfigured:!!process.env.AGENT_TOKEN,monitorEnabled:process.env.MONITOR_ENABLED==='1',k8sMutations:process.env.K8S_ALLOW_MUTATIONS!=='0',storage:store.name,serverTime:iso()} };}
function inspect(){const findings=[];for(const s of db.servers){const off=serverStatus(s)==='offline'; if(off)findings.push({id:makeId('risk'),serverId:s.id,title:'节点离线风险',severity:'critical',description:`${s.name} 心跳超时或已标记离线。`,suggestion:'检查网络、电源、防火墙及 Agent 服务。',time:iso()});for(const metric of ['cpu','memory','disk']){const val=Number(s[metric]);const limit=thresholdFor(s,metric); if(val>=limit)findings.push({id:makeId('risk'),serverId:s.id,title:`${{cpu:'CPU',memory:'内存',disk:'磁盘'}[metric]}负载偏高`,severity:val>=limit+5?'critical':'warning',description:`${s.name} 当前 ${val}%，阈值 ${limit}%。`,suggestion:metric==='disk'?'清理日志、检查大文件并评估磁盘扩容。':metric==='cpu'?'定位高 CPU 进程，分析负载和近期发布。':'排查内存泄漏并评估扩容。',time:iso()});}}
for(const m of db.monitors.filter(m=>m.enabled&&m.status==='down'))findings.push({id:makeId('risk'),serverId:m.serverId||'',title:'服务可用性风险',severity:'critical',description:`服务 ${m.name} 当前不可达。`,suggestion:'检查服务健康、证书、域名解析与网络链路。',time:iso()}); db.inspections=findings;log('inspection',`完成规则巡检，共发现 ${findings.length} 项风险`,'inspection');persist();return findings;}
async function checkMonitor(m){m.lastChecked=iso();m.demo=false;try {if(process.env.ALLOW_PRIVATE_MONITORS!=='1'){const host=new URL(m.url).hostname;const answers=await dns.lookup(host,{all:true});if(answers.some(a=>isPrivateIp(a.address)))throw new Error('DNS 解析至私网地址，检查已阻止');}const started=Date.now();const result=await fetch(m.url,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(5000),headers:{'User-Agent':'GuanXing-Monitor/1.0'}});m.latency=Date.now()-started;m.httpStatus=result.status;m.status=result.status===Number(m.expectedStatus)?'up':'down';m.message=`HTTP ${result.status}`;}catch(e){m.status='down';m.latency=null;m.message=clean(e.message,150);}if(m.status==='down'&&!db.alerts.some(a=>a.sourceKey===`monitor:${m.id}`&&a.status==='open')){db.alerts.unshift({id:makeId('alert'),serverId:m.serverId,title:`服务异常：${m.name}`,message:m.message,level:'critical',status:'open',source:'服务监控',sourceKey:`monitor:${m.id}`,createdAt:iso()});log('alert',`服务 ${m.name} 检测失败：${m.message}`,'monitor');}persist();return m;}
function updateReport(payload){const s=db.servers.find(x=>x.id===payload.id||x.ip===payload.ip);if(!s)throw new Error('未找到主机，请先在服务器管理中创建对应 ID 或 IP');for(const key of ['cpu','memory','disk'])if(payload[key]!==undefined)s[key]=bounded(payload[key],0,100,s[key]);s.status='online';s.demo=false;s.lastSeen=iso();if(payload.hostname)s.hostname=clean(payload.hostname,90);if(payload.os)s.os=clean(payload.os,90);const point={time:iso(),cpu:s.cpu,memory:s.memory,disk:s.disk};if(!db.metrics[s.id])db.metrics[s.id]=[];db.metrics[s.id].push(point);db.metrics[s.id]=db.metrics[s.id].slice(-288);const online=db.servers.filter(x=>serverStatus(x)==='online');db.metrics.fleet.push({time:point.time,cpu:+(online.reduce((n,x)=>n+x.cpu,0)/Math.max(1,online.length)).toFixed(1),memory:+(online.reduce((n,x)=>n+x.memory,0)/Math.max(1,online.length)).toFixed(1),disk:+(online.reduce((n,x)=>n+x.disk,0)/Math.max(1,online.length)).toFixed(1)});db.metrics.fleet=db.metrics.fleet.slice(-288);evaluateMetrics(s);persist();return s;}
const contentType={'.html':'text/html','.css':'text/css','.js':'application/javascript','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon'};
// 静态资源一律 no-store：平台自带样式与脚本总共不足 300KB，本地/内网访问零开销，
// 彻底避免「更新后浏览器仍用旧缓存」导致页面样式错乱的问题。
function staticFile(req,res,pathName){let asset=pathName==='/'?'/index.html':pathName;if(!/^\/[a-zA-Z0-9._/-]+$/.test(asset)||asset.includes('..'))return fail(res,404,'Not found');const file=path.resolve(FRONTEND,'.'+asset);if(!file.startsWith(FRONTEND+path.sep))return fail(res,404,'Not found');try{const stats=fs.statSync(file);if(!stats.isFile())throw new Error();res.writeHead(200,{'Content-Type':`${contentType[path.extname(file)]||'application/octet-stream'}; charset=utf-8`,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});fs.createReadStream(file).pipe(res);}catch{fail(res,404,'页面不存在');}}
function downloadBackup(req,res,id){const row=db.backups.find(b=>b.id===id);if(!row)return fail(res,404,'备份不存在');const file=path.join(BACKUP_DIR,`${id}.json`);if(!fs.existsSync(file))return fail(res,404,'备份文件丢失');res.writeHead(200,{'Content-Type':'application/json','Content-Disposition':`attachment; filename="guanxing-backup-${id}.json"`,'Cache-Control':'no-store'});fs.createReadStream(file).pipe(res);}
const server = http.createServer(async(req,res)=>{
  res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Frame-Options','DENY');res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
  const url=new URL(req.url, `http://${req.headers.host||'localhost'}`);const p=url.pathname;
  if(!p.startsWith('/api/')) return req.method==='GET'?staticFile(req,res,p):fail(res,405,'Method not allowed');
  try {
    if(req.method==='GET'&&p==='/api/health')return send(res,200,{ok:true,time:iso(),uptimeSeconds:Math.floor((Date.now()-startedAt)/1000)});
    if(req.method==='GET'&&p==='/api/session')return send(res,200,{authenticated:authorized(req),demo:DEMO});
    if(req.method==='POST'&&p==='/api/login'){
      if(DEMO)return send(res,200,{ok:true,demo:true});
      const ip=req.socket.remoteAddress||'unknown';const rec=attempts.get(ip)||{count:0,until:0};if(rec.until>Date.now())return fail(res,429,'尝试过多，请稍后再试');
      const data=await body(req);const pass=String(process.env.ADMIN_PASSWORD||'');const candidate=String(data.password||'');const x=Buffer.from(candidate),y=Buffer.from(pass);const ok=pass.length>=12&&x.length===y.length&&crypto.timingSafeEqual(x,y);
      if(!ok){rec.count++;if(rec.count>=5){rec.until=Date.now()+300000;rec.count=0;}attempts.set(ip,rec);return fail(res,401,'密码错误');}
      attempts.delete(ip);const token=crypto.randomBytes(32).toString('hex');sessions.set(token,Date.now()+86400000);return send(res,200,{ok:true},{'Set-Cookie':sessionCookie(token)});
    }
    if(req.method==='POST'&&p==='/api/logout'){sessions.delete(cookie(req));return send(res,200,{ok:true},{'Set-Cookie':sessionCookie('',true)});}
    if(req.method==='POST'&&p==='/api/agent/report'){
      const secret=process.env.AGENT_TOKEN||'';const authorization=req.headers.authorization||'';
      const actual=authorization.startsWith('Bearer ')?authorization.slice(7):'';
      if(!secret||!actual||actual.length!==secret.length||!crypto.timingSafeEqual(Buffer.from(actual),Buffer.from(secret)))return fail(res,401,'Agent Token 无效');
      const updated=updateReport(await body(req));return send(res,200,{ok:true,id:updated.id,time:updated.lastSeen});
    }
    if(!requireAuth(req,res))return;
    if(p==='/api/k8s'||p.startsWith('/api/k8s/')){if(await k8s(req,res,url,{send,fail,readBody:body,query:url.searchParams}))return;}
    if(p==='/api/registry'||p.startsWith('/api/registry/')){if(await registry(req,res,url,{send,fail,readBody:body,bodyBuffer,query:url.searchParams}))return;}
    if(req.method==='GET'&&p==='/api/state')return send(res,200,publicState());
    if(req.method==='GET'&&p==='/api/dashboard')return send(res,200,{...cardData(),lastEvents:db.logs.slice(0,12),highLoad:[...db.servers].sort((a,b)=>b.disk-a.disk).slice(0,5),alerts:db.alerts.filter(a=>a.status==='open').slice(0,6),inspections:db.inspections.slice(0,8),fleetMetrics:db.metrics.fleet,alertDistribution:{critical:db.alerts.filter(a=>a.level==='critical'&&a.status==='open').length,warning:db.alerts.filter(a=>a.level==='warning'&&a.status==='open').length,resolved:db.alerts.filter(a=>a.status==='resolved').length,acknowledged:db.alerts.filter(a=>a.status==='acknowledged').length}});
    if(req.method==='POST'&&p==='/api/servers'){const o=await body(req);if(!clean(o.name)||!clean(o.ip))return fail(res,400,'主机名称和 IP 必填');if(db.servers.some(s=>s.ip===clean(o.ip)))return fail(res,409,'IP 地址已存在');const obj={id:makeId('node'),name:clean(o.name),ip:clean(o.ip),group:clean(o.group)||'未分组',type:clean(o.type)||'服务器',os:clean(o.os)||'Linux',status:'offline',cpu:0,memory:0,disk:0,lastSeen:null,templateId:clean(o.templateId)||'tpl-default',tags:[],createdAt:iso()};db.servers.unshift(obj);log('server',`添加服务器 ${obj.name} (${obj.ip})`);persist();return send(res,201,obj);}
    const srv=p.match(/^\/api\/servers\/([a-zA-Z0-9_-]+)$/);
    if(srv&&['PATCH','DELETE'].includes(req.method)){const idx=db.servers.findIndex(s=>s.id===srv[1]);if(idx<0)return fail(res,404,'服务器不存在');const target=db.servers[idx];if(req.method==='DELETE'){db.servers.splice(idx,1);log('server',`删除服务器 ${target.name}`);persist();return send(res,200,{ok:true});}const o=await body(req);for(const key of ['name','ip','group','type','os','templateId'])if(o[key]!==undefined)target[key]=clean(o[key]);if(o.status==='offline'||o.status==='online')target.status=o.status;log('server',`修改服务器 ${target.name}`);persist();return send(res,200,target);}
    if(req.method==='POST'&&p==='/api/monitors'){const o=await body(req);const obj={id:makeId('service'),name:clean(o.name)||'未命名服务',url:validateMonitorUrl(o.url),interval:bounded(o.interval,30,3600,60),expectedStatus:bounded(o.expectedStatus,100,599,200),enabled:!!o.enabled,status:'unknown',lastChecked:null,latency:null,serverId:clean(o.serverId)};db.monitors.push(obj);log('monitor',`新增服务监控 ${obj.name}`);persist();return send(res,201,obj);}
    const mon=p.match(/^\/api\/monitors\/([\w-]+)(\/check)?$/);
    if(mon){const m=db.monitors.find(x=>x.id===mon[1]);if(!m)return fail(res,404,'监控不存在');if(req.method==='POST'&&mon[2]==='/check')return send(res,200,await checkMonitor(m));if(req.method==='PATCH'&&!mon[2]){const o=await body(req);if(o.url!==undefined)m.url=validateMonitorUrl(o.url);for(const k of ['name','serverId'])if(o[k]!==undefined)m[k]=clean(o[k]);if(o.enabled!==undefined)m.enabled=!!o.enabled;if(o.interval!==undefined)m.interval=bounded(o.interval,30,3600,60);if(o.expectedStatus!==undefined)m.expectedStatus=bounded(o.expectedStatus,100,599,200);persist();return send(res,200,m);}if(req.method==='DELETE'&&!mon[2]){db.monitors=db.monitors.filter(x=>x.id!==m.id);log('monitor',`删除服务监控 ${m.name}`);persist();return send(res,200,{ok:true});}}
    if(req.method==='POST'&&p==='/api/alerts'){const o=await body(req);const item={id:makeId('alert'),title:clean(o.title)||'人工告警',message:clean(o.message,500),serverId:clean(o.serverId),level:o.level==='critical'?'critical':'warning',status:'open',source:'人工创建',createdAt:iso()};db.alerts.unshift(item);log('alert',`创建告警 ${item.title}`);persist();return send(res,201,item);}
    const alert=p.match(/^\/api\/alerts\/([\w-]+)$/);if(req.method==='PATCH'&&alert){const a=db.alerts.find(x=>x.id===alert[1]);if(!a)return fail(res,404,'告警不存在');const o=await body(req);if(!['open','acknowledged','resolved'].includes(o.status))return fail(res,400,'状态无效');a.status=o.status;a.updatedAt=iso();if(o.status==='resolved')a.resolvedAt=iso();log('alert',`将告警 ${a.title} 标记为 ${o.status}`);persist();return send(res,200,a);}
    if(req.method==='POST'&&p==='/api/rules'){const o=await body(req);if(!['cpu','memory','disk'].includes(o.metric))return fail(res,400,'指标必须是 CPU、内存或磁盘');const item={id:makeId('rule'),name:clean(o.name)||'自定义告警规则',metric:o.metric,operator:'gte',threshold:bounded(o.threshold,1,100,80),level:o.level==='critical'?'critical':'warning',enabled:o.enabled!==false};db.rules.push(item);log('rule',`新增规则 ${item.name}`);persist();return send(res,201,item);}
    const rule=p.match(/^\/api\/rules\/([\w-]+)$/);if(rule){const r=db.rules.find(x=>x.id===rule[1]);if(!r)return fail(res,404,'规则不存在');if(req.method==='PATCH'){const o=await body(req);if(o.name!==undefined)r.name=clean(o.name);if(o.threshold!==undefined)r.threshold=bounded(o.threshold,1,100,r.threshold);if(o.enabled!==undefined)r.enabled=!!o.enabled;if(o.level!==undefined&&['warning','critical'].includes(o.level))r.level=o.level;persist();return send(res,200,r);}if(req.method==='DELETE'){db.rules=db.rules.filter(x=>x.id!==r.id);log('rule',`删除规则 ${r.name}`);persist();return send(res,200,{ok:true});}}
    if(req.method==='POST'&&p==='/api/templates'){const o=await body(req);const t={id:makeId('tpl'),name:clean(o.name)||'新模板',description:clean(o.description,300),cpu:bounded(o.cpu,1,100,80),memory:bounded(o.memory,1,100,80),disk:bounded(o.disk,1,100,90),createdAt:iso()};db.templates.push(t);log('template',`创建模板 ${t.name}`);persist();return send(res,201,t);}
    const tpl=p.match(/^\/api\/templates\/([\w-]+)$/);if(tpl){const t=db.templates.find(x=>x.id===tpl[1]);if(!t)return fail(res,404,'模板不存在');if(req.method==='PATCH'){const o=await body(req);for(const k of ['name','description'])if(o[k]!==undefined)t[k]=clean(o[k]);for(const k of ['cpu','memory','disk'])if(o[k]!==undefined)t[k]=bounded(o[k],1,100,t[k]);persist();return send(res,200,t);}if(req.method==='DELETE'){if(db.servers.some(s=>s.templateId===t.id))return fail(res,409,'模板正在被服务器使用');db.templates=db.templates.filter(x=>x.id!==t.id);persist();return send(res,200,{ok:true});}}
    if(req.method==='POST'&&p==='/api/inspections/run')return send(res,200,{findings:inspect(),time:iso(),engine:'rules'});
    if(req.method==='POST'&&p==='/api/backups'){const id=makeId('backup');const destination=path.join(BACKUP_DIR,`${id}.json`);const metadata={id,createdAt:iso(),name:`运维数据快照 ${new Date().toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}`,size:0};db.backups.unshift(metadata);log('backup',`创建备份 ${id}`);const snapshot={...db,meta:{...(db.meta||{}),exportedAt:iso()}};await store.queue;fs.writeFileSync(destination,JSON.stringify(snapshot,null,2));metadata.size=fs.statSync(destination).size;persist();return send(res,201,metadata);}
    const backup=p.match(/^\/api\/backups\/([\w-]+)\/download$/);if(backup&&req.method==='GET')return downloadBackup(req,res,backup[1]);
    if(req.method==='PATCH'&&p==='/api/settings'){const o=await body(req);if(o.appName!==undefined)db.settings.appName=clean(o.appName,40)||'观星';if(o.company!==undefined)db.settings.company=clean(o.company,80);if(o.autoRefresh!==undefined)db.settings.autoRefresh=bounded(o.autoRefresh,10,300,30);if(o.autoRefreshEnabled!==undefined)db.settings.autoRefreshEnabled=!!o.autoRefreshEnabled;log('settings','平台设置已更新');persist();return send(res,200,(({id,...rest})=>rest)(db.settings));}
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
});
// 进入容器终端：WebSocket 升级走独立通道。浏览器无法为 WebSocket 附加 Authorization，
// 因此先用 /api/k8s/clusters/:id/exec-ticket 换取一次性票据，再连接 /api/k8s/exec?t=<ticket>。
server.on('upgrade',(req,socket,head)=>{
  k8s.upgrade(req,socket,{authorized}).then((handled)=>{if(!handled){try{socket.destroy();}catch{}}}).catch((e)=>{console.error('[WS Upgrade]',e.message);try{socket.destroy();}catch{}});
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
setInterval(()=>{for(const [key,until] of sessions)if(until<Date.now())sessions.delete(key);},3600000).unref();
module.exports={server};
