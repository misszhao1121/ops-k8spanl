'use strict';
/**
 * k8s-api.js — 观星运维平台 · K8S 可视化管理后端路由
 *
 * 职责
 *   1. 集群接入：界面内维护多份 kubeconfig。凭据独立存放于 DATA_DIR/k8s-clusters.json，
 *      不进入 store.json，因此 /api/state 与「备份巡检」快照都不会带上密钥。
 *   2. 资源可视化：集群总览、节点、命名空间、工作负载、容器组、服务与路由、存储、
 *      配置与密钥、RBAC、CRD/自定义资源、事件、metrics-server 实时用量。
 *   3. 管理动作：扩缩容、滚动重启、暂停/恢复、回滚、镜像变更、节点封锁/解除/驱逐、
 *      标签注解、对象删除、清单 apply、以及任意 API 调试台。
 *   4. 安全边界：
 *      - K8S_ALLOW_MUTATIONS=0 可一键切换为纯只读；
 *      - 破坏性动作（删除、驱逐、apply、任意写）必须显式 confirm=true；
 *      - 全部动作写入日志中心（type=k8s），可在「日志中心」检索与导出；
 *      - 集群地址默认要求 HTTPS（K8S_ALLOW_HTTP_CLUSTERS=1 放宽）；
 *      - 服务端文件导入默认关闭（K8S_ALLOW_FILE_IMPORT=1 开启）；
 *      - 凭据导出默认关闭（K8S_ALLOW_EXPORT=1 开启）。
 *
 * 仅使用 Node.js 标准库，不引入任何第三方依赖。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { K8sClient, parseKubeconfig, buildConnection, yamlParse, yamlStringify, wsAccept, wsReject, channelFrame, channelParse, resizeFrame, CHANNEL, BASE64_PROTOCOL } = require('./k8s-client');
const { ClusterCache, searchAcrossClusters } = require('./cluster-cache');

/* -------------------------------- 基础工具 -------------------------------- */
const newId = (p) => `${p}_${crypto.randomBytes(5).toString('hex')}`;
const nowIso = () => new Date().toISOString();
// 资源类型 → kind 映射（apiserver List 的 item 不带 kind 字段，需要按资源类型推导）
const RESOURCE_KIND = {
  deployments: 'Deployment', statefulsets: 'StatefulSet', daemonsets: 'DaemonSet',
  replicasets: 'ReplicaSet', replicationcontrollers: 'ReplicationController',
  jobs: 'Job', cronjobs: 'CronJob'
};
const trim = (v, n = 200) => String(v === undefined || v === null ? '' : v).trim().slice(0, n);
const SAFE_NAME = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/i;
const assertSegment = (value, label) => {
  const v = String(value ?? '');
  if (!SAFE_NAME.test(v) || !v || v.length > 253) throw new Error(`${label}不合法：${v.slice(0, 40)}`);
  return v;
};
const httpError = (message, status) => { const e = new Error(message); e.status = status || 400; return e; };

/** Kubernetes 数量单位 → 十进制数值（'100m'→0.1，'1Ki'→1024，'1234567n'→1.23e-3）。 */
function parseQuantity(raw) {
  if (raw === null || raw === undefined) return 0;
  const s = String(raw).trim();
  if (!s) return 0;
  const m = s.match(/^([+-]?(?:\d+\.?\d*|\.\d+))(e[+-]?\d+|[Ee][+-]?\d+|[KMGTPE]i|[nµmKMGTPE])?$/);
  if (!m) return 0;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return 0;
  const suffix = m[2] || '';
  const binary = { Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, Pi: 1024 ** 5, Ei: 1024 ** 6 };
  const decimal = { n: 1e-9, 'µ': 1e-6, u: 1e-6, m: 1e-3, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18 };
  if (binary[suffix]) return n * binary[suffix];
  if (decimal[suffix]) return n * decimal[suffix];
  return n;
}
/** CPU 数量 → 毫核（millicores）。 */
const cpuMillis = (q) => Math.round(parseQuantity(q) * 1000);
/** 内存数量 → 字节。 */
const memBytes = (q) => Math.round(parseQuantity(q));
const fmtMem = (bytes) => {
  const n = Number(bytes) || 0;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)}Gi`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(0)}Mi`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)}Ki`;
  return String(n);
};
const fmtCpu = (millis) => (Number(millis) >= 1000 ? `${(Number(millis) / 1000).toFixed(2)} 核` : `${Math.round(Number(millis) || 0)}m`);
const pct = (used, total) => (total > 0 ? Math.min(100, Math.round((used / total) * 1000) / 10) : 0);
const ageSeconds = (ts) => { const t = Date.parse(ts); return Number.isFinite(t) ? Math.max(0, Math.round((Date.now() - t) / 1000)) : null; };
const labelPairs = (obj) => Object.entries(obj || {}).map(([k, v]) => `${k}=${v}`).join(',');

/* ------------------------------ kubeconfig 摘要 ------------------------------ */
function kubeconfigSummary(text, baseDir) {
  const parsed = parseKubeconfig(text, baseDir);
  const c = parsed.selected;
  let auth = '未配置凭据';
  if (c.token) auth = 'Bearer Token';
  else if (c.certData) auth = '客户端证书';
  else if (c.exec) auth = `exec 插件（${c.exec.command || '未知'}）`;
  else if (c.username && c.password) auth = 'Basic 认证';
  else if (c.tokenFile) auth = 'Token 文件';
  return { parsed, auth, insecure: !!c.insecure, server: c.server, contexts: parsed.contexts.map((x) => ({ name: x.name, cluster: x.cluster, user: x.user, namespace: x.namespace })) };
}

/* --------------------------- 资源发现（Discovery） --------------------------- */
const DISCOVERY_TTL = 120000;
const discoveryCache = new Map();

async function discover(client, force) {
  const key = `${client.conn.server}|${client.conn.contextName}`;
  const cached = discoveryCache.get(key);
  if (!force && cached && Date.now() - cached.at < DISCOVERY_TTL) {
    // 复制一份，避免调用方给 map 附加标记后污染缓存（标记不可枚举）
    const copy = Object.assign({}, cached.map);
    try { Object.defineProperty(copy, '_netError', { value: null, enumerable: false, configurable: true, writable: true }); } catch { /* 忽略 */ }
    return copy;
  }
  const map = {};
  const add = (group, version, resources) => {
    for (const it of resources || []) {
      const resource = typeof it?.name === 'string' ? it.name : '';
      if (!resource || resource.includes('/')) continue;
      const kind = it.kind || resource.replace(/s$/, '');
      const entry = { resource, group, version, namespaced: !!it.namespaced, verbs: it.verbs || [], kind };
      const aliases = [resource, kind, kind.toLowerCase(), resource.replace(/s$/, ''), ...(it.shortNames || []).map((s) => String(s).toLowerCase())];
      if (group) { aliases.push(`${resource}.${group}`, `${kind}.${group}`.toLowerCase()); }
      for (const alias of aliases) if (alias && !map[alias]) map[alias] = entry;
    }
  };
  // 记录首次网络失败原因：用于区分「集群不可达」与「资源类型不存在」
  // 只有核心 API 也失败才算集群不可达（部分集群不提供 /apis 聚合接口）
  let netError = null;
  const core = await client.request('/api/v1').catch((e) => { netError = netError || e; return null; });
  if (core) add('', 'v1', core.resources);
  const groupsDoc = await client.request('/apis').catch((e) => {
    if (!core) netError = netError || e;   // 核心 API 也不可用 → 集群不可达
    return { groups: [] };
  });
  const preferred = (groupsDoc.groups || []).map((g) => g?.preferredVersion?.groupVersion).filter(Boolean);
  for (let i = 0; i < preferred.length; i += 10) {
    await Promise.all(preferred.slice(i, i + 10).map(async (gv) => {
      const doc = await client.request(`/apis/${gv}`).catch(() => null);
      if (doc?.resources) add(gv.split('/')[0], gv.split('/')[1], doc.resources);
    }));
  }
  // 网络失败时不缓存发现结果：避免集群恢复后仍返回旧的空 map / 旧错误标记
  if (!netError) discoveryCache.set(key, { at: Date.now(), map });
  // 用不可枚举属性挂载错误标记，避免被 Object.values(map) 当成资源条目遍历
  try { Object.defineProperty(map, '_netError', { value: netError ? (netError.message || String(netError)) : null, enumerable: false, configurable: true, writable: true }); }
  catch { map._netError = netError ? (netError.message || String(netError)) : null; }
  return map;}

function resolveKind(map, kind) {
  const raw = String(kind || '').trim();
  const info = map[raw.toLowerCase()] || map[raw];
  if (!info) {
    // 集群不可达时不要误报「未知的资源类型」：资源发现本身就失败了
    if (map && map._netError) {
      const msg = String(map._netError);
      const timeout = /超时|timeout|ETIMEDOUT|ECONN/i.test(msg);
      throw httpError(timeout ? `集群连接超时：${msg}` : `无法访问集群 API：${msg}`, 502);
    }
    throw httpError(`未知的资源类型「${raw}」。该集群未提供此资源，或当前凭据无权访问 /apis。可在 API 调试台中直接请求完整路径。`, 400);
  }
  return info;
}

function buildPath(info, namespace, name, sub) {
  const api = info.group ? `/apis/${info.group}/${info.version}` : `/api/${info.version}`;
  let p = info.namespaced ? `${api}/namespaces/${assertSegment(namespace || 'default', '命名空间')}/${info.resource}` : `${api}/${info.resource}`;
  if (name) p += `/${assertSegment(name, '资源名称')}`;
  if (sub) p += `/${assertSegment(sub, '子资源')}`;
  return p;
}

/* ------------------------------- 指标采集 ------------------------------- */
async function safeJson(client, p, timeout) { try { return await client.request(p, { timeout: timeout || 15000 }); } catch { return null; } }

async function collectMetrics(client) {
  const nodes = await safeJson(client, '/apis/metrics.k8s.io/v1beta1/nodes');
  const pods = await safeJson(client, '/apis/metrics.k8s.io/v1beta1/pods', 20000);
  const nodeUsage = {}; const podUsage = {};
  for (const n of nodes?.items || []) nodeUsage[n.metadata?.name] = { cpuM: cpuMillis(n.usage?.cpu), mem: memBytes(n.usage?.memory), window: n.window || '' };
  for (const p of pods?.items || []) {
    let cpu = 0; let mem = 0;
    for (const c of p.containers || []) { cpu += cpuMillis(c.usage?.cpu); mem += memBytes(c.usage?.memory); }
    podUsage[`${p.metadata?.namespace}/${p.metadata?.name}`] = { cpuM: cpu, mem, containers: p.containers || [] };
  }
  return { available: !!(nodes || pods), nodeUsage, podUsage, collectedAt: nowIso() };
}

/* ------------------------------ 状态归一化 ------------------------------ */
const nodeStatus = (node) => { const c = (node.status?.conditions || []).find((x) => x.type === 'Ready'); return c && c.status === 'True' ? 'Ready' : c ? 'NotReady' : 'Unknown'; };
const nodeRoles = (node) => Object.keys(node.metadata?.labels || {}).filter((k) => k.startsWith('node-role.kubernetes.io/')).map((k) => k.split('/')[1]).filter(Boolean);

function podPhase(pod) {
  if (pod.status?.phase === 'Failed' && pod.status?.reason === 'Evicted') return 'Evicted';
  const waiting = [...(pod.status?.containerStatuses || []), ...(pod.status?.initContainerStatuses || [])].map((c) => c.state?.waiting?.reason).filter(Boolean);
  if (waiting.includes('CrashLoopBackOff')) return 'CrashLoopBackOff';
  if (waiting.includes('ImagePullBackOff') || waiting.includes('ErrImagePull') || waiting.includes('InvalidImageName')) return 'ImagePullBackOff';
  if (waiting.includes('CreateContainerConfigError') || waiting.includes('RunContainerError')) return 'ConfigError';
  if (waiting.includes('PodInitializing')) return 'Initializing';
  if (pod.status?.phase === 'Pending') return waiting.length ? 'Scheduling' : 'Pending';
  return pod.status?.phase || 'Unknown';
}
const podReady = (pod) => `${(pod.status?.containerStatuses || []).filter((c) => c.ready).length}/${(pod.spec?.containers || []).length}`;
const podRestarts = (pod) => (pod.status?.containerStatuses || []).reduce((n, c) => n + (Number(c.restartCount) || 0), 0);
const podOwners = (pod) => (pod.metadata?.ownerReferences || []).map((o) => `${o.kind}/${o.name}`).join('、');

function requestsOf(pod) {
  let cpuM = 0; let mem = 0; let cpuLimitM = 0; let memLimit = 0;
  for (const c of pod.spec?.containers || []) {
    cpuM += cpuMillis(c.resources?.requests?.cpu); mem += memBytes(c.resources?.requests?.memory);
    cpuLimitM += cpuMillis(c.resources?.limits?.cpu); memLimit += memBytes(c.resources?.limits?.memory);
  }
  return { cpuM, mem, cpuLimitM, memLimit };
}

function workloadReady(kind, item) {
  const s = item.status || {};
  if (kind === 'Deployment' || kind === 'ReplicaSet' || kind === 'ReplicationController') return `${s.readyReplicas || 0}/${item.spec?.replicas ?? s.replicas ?? 0}`;
  if (kind === 'StatefulSet') return `${s.readyReplicas || 0}/${item.spec?.replicas ?? 1}`;
  if (kind === 'DaemonSet') return `${s.numberReady || 0}/${s.desiredNumberScheduled || 0}`;
  if (kind === 'Job') return `${s.succeeded || 0}/${item.spec?.completions || item.spec?.parallelism || 1}`;
  if (kind === 'CronJob') return `${s.active || 0} 运行中`;
  return '—';
}
function workloadAbnormal(kind, item) {
  const s = item.status || {};
  if (kind === 'Deployment' || kind === 'ReplicaSet') return (item.spec?.replicas || 0) > 0 && (s.readyReplicas || 0) < (item.spec?.replicas || 0);
  if (kind === 'StatefulSet') return (s.readyReplicas || 0) < (item.spec?.replicas ?? 1);
  if (kind === 'DaemonSet') return (s.numberReady || 0) < (s.desiredNumberScheduled || 0);
  if (kind === 'Job') return !!s.failed;
  if (kind === 'CronJob') return !!item.spec?.suspend;
  return false;
}
const serviceEndpoints = (svc) => (svc.spec?.ports || []).map((p) => `${p.name ? p.name + ':' : ''}${p.port}${p.targetPort && p.targetPort !== p.port ? `→${p.targetPort}` : ''}${p.nodePort ? `:${p.nodePort}` : ''}/${p.protocol || 'TCP'}`).join('，');
const ingressHosts = (ing) => (ing.spec?.rules || []).map((r) => r.host || '*').join('、');

function flattenEvents(items) {
  return (items || []).map((e) => ({
    id: e.metadata?.uid || `${e.involvedObject?.namespace}/${e.involvedObject?.name}/${e.reason}/${e.count}`,
    time: e.lastTimestamp || e.eventTime || e.firstTimestamp || e.metadata?.creationTimestamp,
    firstTime: e.firstTimestamp || '', type: e.type || 'Normal', reason: e.reason || '',
    object: `${e.involvedObject?.kind || ''}/${e.involvedObject?.name || ''}`, namespace: e.involvedObject?.namespace || e.metadata?.namespace || '',
    message: trim(e.message, 500), count: e.count || 1, source: e.source?.component || e.reportingComponent || '',
    componentName: e.source?.component || '', host: e.source?.host || ''
  })).sort((a, b) => Date.parse(b.time || 0) - Date.parse(a.time || 0));
}

function podView(pod, metrics) {
  const key = `${pod.metadata?.namespace}/${pod.metadata?.name}`;
  const u = metrics?.podUsage?.[key] || { cpuM: 0, mem: 0 };
  return {
    name: pod.metadata?.name, namespace: pod.metadata?.namespace, uid: pod.metadata?.uid,
    phase: podPhase(pod), rawPhase: pod.status?.phase || '', ready: podReady(pod),
    readyCount: (pod.status?.containerStatuses || []).filter((c) => c.ready).length, containerCount: (pod.spec?.containers || []).length,
    restarts: podRestarts(pod), node: pod.spec?.nodeName || '', podIP: pod.status?.podIP || '', hostIP: pod.status?.hostIP || '',
    qos: pod.status?.qosClass || '', priority: pod.spec?.priority || 0, serviceAccount: pod.spec?.serviceAccountName || '',
    owner: podOwners(pod), ownerKind: (pod.metadata?.ownerReferences || [])[0]?.kind || '', ownerName: (pod.metadata?.ownerReferences || [])[0]?.name || '',
    labels: pod.metadata?.labels || {}, createdAt: pod.metadata?.creationTimestamp, age: ageSeconds(pod.metadata?.creationTimestamp),
    startTime: pod.status?.startTime || '', message: trim(pod.status?.message, 300), reason: pod.status?.reason || '',
    conditions: (pod.status?.conditions || []).map((c) => ({ type: c.type, status: c.status, reason: c.reason || '', message: trim(c.message, 200) })),
    usage: { cpuM: u.cpuM, mem: u.mem }, requests: requestsOf(pod),
    containers: (pod.spec?.containers || []).map((c) => {
      const st = (pod.status?.containerStatuses || []).find((x) => x.name === c.name) || {};
      const cu = (metrics?.podUsage?.[key]?.containers || []).find((x) => x.name === c.name) || {};
      return {
        name: c.name, image: c.image, imageID: st.imageID || '', ready: !!st.ready, restarts: st.restartCount || 0,
        state: st.state?.running ? 'Running' : st.state?.waiting?.reason || st.state?.terminated?.reason || 'Unknown',
        stateMessage: trim(st.state?.waiting?.message || st.state?.terminated?.message || '', 300),
        startedAt: st.state?.running?.startedAt || '', finishedAt: st.state?.terminated?.finishedAt || '',
        exitCode: st.state?.terminated?.exitCode ?? '', signal: st.state?.terminated?.signal ?? '',
        requests: c.resources?.requests || {}, limits: c.resources?.limits || {},
        usage: { cpuM: cpuMillis(cu.usage?.cpu), mem: memBytes(cu.usage?.memory) },
        ports: (c.ports || []).map((p) => `${p.containerPort}/${p.protocol || 'TCP'}`).join('、'),
        volumeMounts: (c.volumeMounts || []).map((v) => `${v.name}→${v.mountPath}`),
        readiness: !!c.readinessProbe, liveness: !!c.livenessProbe, startup: !!c.startupProbe
      };
    }),
    initContainers: (pod.spec?.initContainers || []).map((c) => {
      const st = (pod.status?.initContainerStatuses || []).find((x) => x.name === c.name) || {};
      return { name: c.name, image: c.image, state: st.state?.terminated ? 'Completed' : st.state?.waiting?.reason || 'Running', restarts: st.restartCount || 0 };
    }),
    volumes: (pod.spec?.volumes || []).map((v) => ({ name: v.name, type: Object.keys(v).find((k) => k !== 'name') || '', detail: v.persistentVolumeClaim?.claimName || v.configMap?.name || v.secret?.secretName || v.hostPath?.path || v.emptyDir ? '(emptyDir)' : '' }))
  };
}

function summarizeCustom(obj) {
  const st = obj.status || {}; const out = {};
  for (const k of ['phase', 'ready', 'state', 'status', 'version', 'replicas', 'availableReplicas', 'message', 'conditions']) {
    if (st[k] === undefined) continue;
    if (Array.isArray(st[k])) out[k] = st[k].slice(0, 3).map((c) => `${c.type || ''}=${c.status || ''}`).filter(Boolean).join(' ');
    else if (st[k] && typeof st[k] === 'object') out[k] = JSON.stringify(st[k]).slice(0, 90);
    else out[k] = String(st[k]).slice(0, 90);
  }
  for (const k of ['image', 'host', 'url', 'schedule', 'replicas', 'version', 'size', 'suspend']) {
    const v = obj.spec?.[k];
    if (v !== undefined && typeof v !== 'object') out[`spec.${k}`] = String(v).slice(0, 90);
  }
  if (obj.spec?.scaleTargetRef) out.target = `${obj.spec.scaleTargetRef.kind || ''}/${obj.spec.scaleTargetRef.name || ''}`;
  if (obj.spec?.minReplicas !== undefined || obj.spec?.maxReplicas !== undefined) out.range = `${obj.spec.minReplicas ?? '—'}~${obj.spec.maxReplicas ?? '—'}`;
  if (Array.isArray(obj.spec?.metrics)) out['spec.metrics'] = obj.spec.metrics.map((x) => `${x.type}${x.resource ? `:${x.resource.name}=${x.resource.target?.averageUtilization ?? x.resource.target?.averageValue ?? ''}%` : ''}`).join(',').slice(0, 90);
  if (obj.status?.currentReplicas !== undefined) out.current = `${obj.status.currentReplicas ?? 0}/${obj.status.desiredReplicas ?? ''}`;
  return out;
}

/* --------------------------------- 路由工厂 --------------------------------- */
/**
 * @param {{getDb:function, persist:function, log:function, DATA_DIR:string, env:object}} deps
 * @returns {(req,res,url,ctx)=>Promise<boolean>}
 */
function createK8sRouter(deps) {
  const { getDb, persist, log, env } = deps;
  const DATA_DIR = path.resolve(deps.DATA_DIR);
  const CLUSTER_FILE = path.join(DATA_DIR, 'k8s-clusters.json');
  // 集群资源缓存：降低 apiserver 压力并支撑跨集群聚合搜索
  const cache = new ClusterCache({ DATA_DIR, ttl: Number(env.K8S_CACHE_TTL) || 60000, log });
  // 审计：记录 K8S 写操作（操作人 / 对象 / 动作 / 结果）
  const audit = deps.audit || null;
  const actorOf = (req) => ({
    actor: (req && req.__user && req.__user.username) || 'admin',
    actorName: (req && req.__user && (req.__user.displayName || req.__user.username)) || '管理员',
    ip: (req && req.socket && req.socket.remoteAddress) || ''
  });
  let clusters = load();
  const clientCache = new Map();

  function load() {
    try { const raw = JSON.parse(fs.readFileSync(CLUSTER_FILE, 'utf8')); if (Array.isArray(raw.clusters)) return raw.clusters; } catch { /* 首次运行 */ }
    return [];
  }
  function save() {
    try {
      const temp = `${CLUSTER_FILE}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ version: 1, updatedAt: nowIso(), clusters }, null, 2));
      fs.renameSync(temp, CLUSTER_FILE);
    } catch (e) { console.error('[K8S] 凭据文件写入失败：', e.message); throw httpError('集群凭据保存失败：' + e.message, 500); }
  }
  const find = (id) => { const c = clusters.find((x) => x.id === id); if (!c) throw httpError('集群不存在或已被移除，请重新选择', 404); return c; };

  /** 取地址的协议部分（不能用 /^https:$/ 去 test 整个 URL）。 */
  const protocolOf = (raw) => { try { return new URL(String(raw || '')).protocol.toLowerCase(); } catch { return ''; } };

  function clientOf(cluster, contextOverride) {
    const name = trim(contextOverride || cluster.context || '', 120);
    const fingerprint = `${cluster.id}|${name}|${crypto.createHash('sha1').update(cluster.kubeconfig || '').digest('hex').slice(0, 12)}|${cluster.updatedAt || ''}`;
    const cached = clientCache.get(fingerprint);
    if (cached) return cached;
    const parsed = parseKubeconfig(cluster.kubeconfig, cluster.baseDir);
    const conn = buildConnection(parsed.doc, name || parsed.currentContext, cluster.baseDir);
    if (cluster.namespace) conn.namespace = cluster.namespace;
    const protocol = protocolOf(conn.server);
    if (!protocol) throw httpError(`集群地址无法解析：${conn.server || '(空)'}`, 400);
    if (protocol !== 'https:' && protocol !== 'http:') throw httpError(`集群地址协议不支持：${protocol}（仅支持 https / http）`, 400);
    if (protocol === 'http:' && env.K8S_ALLOW_HTTP_CLUSTERS !== '1') throw httpError('该集群地址使用 http:// 明文，Token 与证书会明文传输。请改用 https 的 kubeconfig；确认为可信内网后，在服务端 .env 设置 K8S_ALLOW_HTTP_CLUSTERS=1 并重启服务。', 403);
    const client = new K8sClient(conn);
    client.clusterId = cluster.id;
    clientCache.set(fingerprint, client);
    if (clientCache.size > 24) clientCache.delete(clientCache.keys().next().value);
    return client;
  }

  const mutationsAllowed = () => env.K8S_ALLOW_MUTATIONS !== '0';
  function needConfirm(payload, message) {
    if (!mutationsAllowed()) throw httpError('平台当前为只读模式（K8S_ALLOW_MUTATIONS=0），该操作已被阻止', 403);
    if (!payload || payload.confirm !== true) throw httpError(message || '该操作会改变集群状态，请勾选确认后重试', 409);
  }

  /* --------------------------- 集群视图（脱敏） --------------------------- */
  function viewOf(cluster) {
    const view = {
      id: cluster.id, name: cluster.name, remark: cluster.remark || '', context: cluster.context || '', namespace: cluster.namespace || 'default',
      createdAt: cluster.createdAt, updatedAt: cluster.updatedAt, lastCheck: cluster.lastCheck || null, lastError: cluster.lastError || '',
      lastVersion: cluster.lastVersion || '', server: cluster.server || '', contexts: [], auth: '', insecure: false
    };
    try {
      const info = kubeconfigSummary(cluster.kubeconfig, cluster.baseDir);
      view.auth = info.auth; view.insecure = info.insecure; view.server = info.server; view.contexts = info.contexts;
      view.protocol = protocolOf(info.server); view.plainHttp = view.protocol === 'http:';
      if (!view.context) view.context = info.parsed.currentContext;
      if (!view.namespace) view.namespace = info.parsed.selected.namespace || 'default';
    } catch (e) { view.parseError = trim(e.message, 200); }
    return view;
  }

  async function probe(cluster) {
    const view = viewOf(cluster);
    if (view.parseError) { view.healthy = false; view.lastError = view.parseError; }
    else {
      try {
        const client = clientOf(cluster);
        const version = await client.request('/version', { timeout: 10000 });
        const nodes = await client.request('/api/v1/nodes', { timeout: 10000 }).catch(() => ({ items: [] }));
        const ns = await client.request('/api/v1/namespaces', { timeout: 10000 }).catch(() => ({ items: [] }));
        const metrics = await client.request('/apis/metrics.k8s.io/v1beta1/nodes', { timeout: 8000 }).catch(() => null);
        view.healthy = true;
        view.version = version.gitVersion || `v${version.major}.${version.minor}`;
        view.buildDate = version.buildDate || '';
        view.platform = version.platform || '';
        view.nodeCount = (nodes.items || []).length;
        view.namespaceCount = (ns.items || []).length;
        view.namespaces = (ns.items || []).map((x) => x.metadata?.name).sort();
        view.metricsAvailable = !!metrics;
        view.lastError = '';
      } catch (e) { view.healthy = false; view.lastError = trim(e.message, 240); }
    }
    cluster.lastCheck = nowIso(); cluster.lastError = view.lastError || ''; cluster.lastVersion = view.version || '';
    save();
    return view;
  }

  /* ------------------------------ 通用列表封装 ------------------------------ */
  async function fetchList(client, map, kind, opts = {}) {
    const info = resolveKind(map, kind);
    const query = [];
    if (opts.label) query.push(`labelSelector=${encodeURIComponent(opts.label)}`);
    if (opts.field) query.push(`fieldSelector=${encodeURIComponent(opts.field)}`);
    query.push(`limit=${Math.min(5000, Math.max(1, Number(opts.limit || 1000)))}`);
    if (opts.continue) query.push(`continue=${encodeURIComponent(opts.continue)}`);
    // 未指定命名空间时走「全命名空间」路径：/apis/<group>/<version>/<resource>
    const api = info.group ? `/apis/${info.group}/${info.version}` : `/api/${info.version}`;
    const p = info.namespaced ? (opts.namespace ? `${api}/namespaces/${assertSegment(opts.namespace, '命名空间')}/${info.resource}` : `${api}/${info.resource}`) : `${api}/${info.resource}`;
    const doc = await client.request(p + (query.length ? `?${query.join('&')}` : ''), { timeout: Number(opts.timeout || 20000) });
    return { info, doc, items: doc.items || [], remaining: doc.metadata?.remainingItemCount || 0, continueToken: doc.metadata?.continue || '' };
  }

  /* ================================ 路由 ================================ */
  const routes = [];
  const on = (method, pattern, handler) => routes.push({ method, pattern, handler });

  /* ---------- 集群接入管理 ---------- */
  on('GET', /^\/clusters$/, async () => ({ clusters: clusters.map(viewOf), mutations: mutationsAllowed(), fileImport: env.K8S_ALLOW_FILE_IMPORT === '1', exportEnabled: env.K8S_ALLOW_EXPORT === '1' }));


  /* ---------- 跨集群统一视图 ---------- */
  on('GET', /^\/search$/, async (req, res, url, m, { query, fail }) => {
    const q = trim(query.get('q'), 120);
    const kinds = String(query.get('kinds') || 'deployments,pods,services').split(',').map((s) => s.trim()).filter(Boolean);
    const namespace = trim(query.get('namespace'), 120);
    const limit = Math.min(200, Number(query.get('limit')) || 50);
    const list = clusters.filter((c) => c.enabled !== false);
    if (!list.length) return { query: q, total: 0, results: [], clusters: 0 };
    const loaderFor = async (c, kind, opts) => {
      const client = clientOf(c);
      const result = await fetchList(client, await discover(client), kind, { namespace: opts.namespace || '', limit: kind === 'pods' ? 800 : 500 });
      return { rows: result.items, meta: result };
    };
    try {
      const results = await searchAcrossClusters(cache, list, { query: q, kinds, namespace, limit, loaderFor });
      return { query: q, kinds, total: results.length, clusters: list.length, results };
    } catch (e) { return fail(res, e.status || 502, `跨集群搜索失败：${e.message}`); }
  });

  /* ---------- 缓存状态与手动同步 ---------- */
  on('GET', /^\/cache$/, async () => ({
    entries: cache.stats(),
    clusters: clusters.map((c) => ({ id: c.id, name: c.name, server: c.server })),
    ttl: Number(env.K8S_CACHE_TTL) || 60000
  }));
  on('POST', /^\/cache\/refresh$/, async (req, res, url, m, { query, fail }) => {
    const clusterId = trim(query.get('cluster'), 60);
    const target = clusterId ? clusters.find((c) => c.id === clusterId) : null;
    if (clusterId && !target) return fail(res, 404, '集群不存在');
    const list = target ? [target] : clusters;
    let refreshed = 0, failed = 0;
    for (const c of list) {
      cache.clearCluster(c.id);
      for (const kind of ['deployments', 'pods', 'services', 'nodes']) {
        try {
          const client = clientOf(c);
          const result = await fetchList(client, await discover(client), kind, { limit: kind === 'pods' ? 3000 : 1500 });
          cache.write(`${c.id}|${kind}|||${kind === 'pods' ? 3000 : 1500}`, result.items, result);
          refreshed++;
        } catch (e) { failed++; }
      }
    }
    log('k8s', `缓存同步完成：刷新 ${refreshed} 项，失败 ${failed} 项`);
    return { ok: true, refreshed, failed };
  });
  on('POST', /^\/clusters$/, async (req, res, url, m, { readBody, fail }) => {
    const o = await readBody(req);
    const name = trim(o.name, 40);
    if (!name) return fail(res, 400, '请填写集群名称');
    if (clusters.some((c) => c.name === name)) return fail(res, 409, '同名集群已存在，请换一个名称');
    let text = String(o.kubeconfig || '');
    let baseDir = '';
    if (!text.trim() && o.path) {
      if (env.K8S_ALLOW_FILE_IMPORT !== '1') return fail(res, 403, '服务端文件导入未开启：请粘贴 kubeconfig 内容，或由运维在服务端设置 K8S_ALLOW_FILE_IMPORT=1');
      const abs = path.resolve(String(o.path));
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return fail(res, 404, `文件不存在：${abs}`);
      if (fs.statSync(abs).size > 512 * 1024) return fail(res, 400, 'kubeconfig 文件超过 512KB，已拒绝');
      text = fs.readFileSync(abs, 'utf8'); baseDir = path.dirname(abs);
    }
    let info;
    try { info = kubeconfigSummary(text, baseDir); } catch (e) { return fail(res, 400, e.message); }
    const chosen = trim(o.context, 120) || info.parsed.currentContext;
    const record = {
      id: newId('k8s'), name, remark: trim(o.remark, 200), kubeconfig: text, baseDir,
      context: chosen, namespace: trim(o.namespace, 120) || info.parsed.selected.namespace || 'default',
      server: info.server, createdAt: nowIso(), updatedAt: nowIso(), lastCheck: null, lastError: '', lastVersion: ''
    };
    if (o.test !== false) {
      try {
        const client = clientOf(record);
        const v = await client.request('/version', { timeout: 12000 });
        record.lastVersion = v.gitVersion || `v${v.major}.${v.minor}`; record.lastError = '';
      } catch (e) { record.lastError = trim(e.message, 240); }
      record.lastCheck = nowIso();
    }
    clusters.unshift(record); save();
    getDb().k8sClusterCount = clusters.length; persist();
    log('k8s', `接入 K8S 集群「${name}」（${info.server}，认证方式 ${info.auth}）${record.lastError ? '连接失败：' + record.lastError : '连接成功：' + record.lastVersion}`, 'k8s');
    return { cluster: viewOf(record), warning: record.lastError || '', healthy: !record.lastError };
  });

  on('PATCH', /^\/clusters\/([\w-]+)$/, async (req, res, url, m, { readBody, fail }) => {
    const c = find(m[1]); const o = await readBody(req);
    if (o.name !== undefined) { const n = trim(o.name, 40); if (!n) return fail(res, 400, '集群名称不能为空'); if (clusters.some((x) => x !== c && x.name === n)) return fail(res, 409, '同名集群已存在'); c.name = n; }
    if (o.remark !== undefined) c.remark = trim(o.remark, 200);
    if (o.namespace !== undefined) c.namespace = trim(o.namespace, 120) || 'default';
    if (o.context) c.context = trim(o.context, 120);
    if (o.kubeconfig && String(o.kubeconfig).trim()) {
      let info; try { info = kubeconfigSummary(o.kubeconfig, c.baseDir); } catch (e) { return fail(res, 400, e.message); }
      c.kubeconfig = String(o.kubeconfig); c.server = info.server;
      if (!o.context) c.context = info.parsed.currentContext;
      c.updatedAt = nowIso(); clientCache.delete(c.id);
    }
    save();
    log('k8s', `更新集群接入「${c.name}」（context=${c.context}，namespace=${c.namespace}）`, 'k8s');
    return { cluster: viewOf(c) };
  });

  on('DELETE', /^\/clusters\/([\w-]+)$/, async (req, res, url, m, { readBody, fail }) => {
    const o = await readBody(req).catch(() => ({}));
    if (o.confirm !== true) return fail(res, 409, '请确认移除该集群接入（仅删除平台内保存的凭据，不会影响集群本身）');
    const idx = clusters.findIndex((x) => x.id === m[1]);
    if (idx < 0) return fail(res, 404, '集群不存在');
    const [removed] = clusters.splice(idx, 1);
    clientCache.delete(removed.id);
    for (const [key, value] of clientCache) if (value.clusterId === removed.id) clientCache.delete(key);
    save(); getDb().k8sClusterCount = clusters.length; persist();
    log('k8s', `移除 K8S 集群接入「${removed.name}」`, 'k8s');
    return { ok: true };
  });

  on('POST', /^\/clusters\/([\w-]+)\/test$/, async (req, res, url, m, { fail }) => {
    const c = find(m[1]);
    const view = await probe(c);
    log('k8s', `测试集群连接「${c.name}」：${view.healthy ? `成功（${view.version}，${view.nodeCount} 节点）` : '失败：' + view.lastError}`, 'k8s');
    return view;
  });

  on('GET', /^\/clusters\/([\w-]+)\/kubeconfig$/, async (req, res, url, m, { fail }) => {
    const c = find(m[1]);
    if (env.K8S_ALLOW_EXPORT !== '1') return fail(res, 403, '凭据导出未开启。确认需要后在服务端设置 K8S_ALLOW_EXPORT=1（凭据明文保存在 ' + CLUSTER_FILE + '，也可直接到服务器上用 scp 取回）。');
    log('k8s', `导出集群「${c.name}」的 kubeconfig`, 'k8s');
    return { name: c.name, context: c.context, kubeconfig: c.kubeconfig };
  });

  on('GET', /^\/clusters\/([\w-]+)\/contexts$/, async (req, res, url, m) => {
    const c = find(m[1]); const info = kubeconfigSummary(c.kubeconfig, c.baseDir);
    return { contexts: info.contexts, current: info.parsed.currentContext };
  });

  /* ---------- 集群总览 ---------- */
  on('GET', /^\/clusters\/([\w-]+)\/summary$/, async (req, res, url, m, { query, fail }) => {
    const cluster = find(m[1]);
    let client; try { client = clientOf(cluster, query.get('context')); } catch (e) { return fail(res, e.status || 400, e.message); }
    const map = await discover(client);
    const list = async (kind, opts) => { try { return await fetchList(client, map, kind, opts || {}); } catch (e) { return { items: [], _error: trim(e.message, 160) }; } };
    const [nodesDoc, nsDoc, podsDoc, depDoc, stsDoc, dsDoc, jobDoc, cronDoc, svcDoc, ingDoc, pvcDoc, scDoc, evDoc, metrics] = await Promise.all([
      list('nodes'), list('namespaces'), list('pods', { limit: 3000 }), list('deployments'), list('statefulsets'), list('daemonsets'),
      list('jobs', { limit: 300 }), list('cronjobs'), list('services'), list('ingresses'), list('persistentvolumeclaims'), list('storageclasses', { limit: 100 }),
      client.request('/api/v1/events?limit=300', { timeout: 15000 }).catch(() => ({ items: [] })), collectMetrics(client)
    ]);
    const nodes = nodesDoc.items || []; const pods = podsDoc.items || [];
    const cap = { cpuM: 0, mem: 0, allocCpuM: 0, allocMem: 0 };
    const nodeList = nodes.map((n) => {
      const allocCpuM = cpuMillis(n.status?.allocatable?.cpu); const allocMem = memBytes(n.status?.allocatable?.memory);
      cap.cpuM += cpuMillis(n.status?.capacity?.cpu); cap.mem += memBytes(n.status?.capacity?.memory);
      cap.allocCpuM += allocCpuM; cap.allocMem += allocMem;
      const usage = metrics.nodeUsage[n.metadata?.name] || { cpuM: 0, mem: 0 };
      const requested = pods.filter((p) => p.spec?.nodeName === n.metadata?.name).reduce((acc, p) => { const r = requestsOf(p); acc.cpuM += r.cpuM; acc.mem += r.mem; return acc; }, { cpuM: 0, mem: 0 });
      return {
        name: n.metadata?.name, status: nodeStatus(n), roles: nodeRoles(n), unschedulable: !!n.spec?.unschedulable,
        conditions: (n.status?.conditions || []).map((c) => ({ type: c.type, status: c.status, reason: c.reason || '', message: trim(c.message, 160) })),
        addresses: (n.status?.addresses || []).map((a) => `${a.type} ${a.address}`).join(' · '),
        version: n.status?.nodeInfo?.kubeletVersion || '', os: n.status?.nodeInfo?.osImage || '', runtime: n.status?.nodeInfo?.containerRuntimeVersion || '',
        arch: n.status?.nodeInfo?.architecture || '', kernel: n.status?.nodeInfo?.kernelVersion || '', bootTime: n.status?.nodeInfo?.bootTime || '',
        createdAt: n.metadata?.creationTimestamp, age: ageSeconds(n.metadata?.creationTimestamp),
        capacity: n.status?.capacity || {}, allocatable: n.status?.allocatable || {},
        alloc: { cpuM: allocCpuM, mem: allocMem },
        usage: { cpuM: usage.cpuM, mem: usage.mem, cpuPct: pct(usage.cpuM, allocCpuM), memPct: pct(usage.mem, allocMem) },
        requested: { cpuM: requested.cpuM, mem: requested.mem, cpuPct: pct(requested.cpuM, allocCpuM), memPct: pct(requested.mem, allocMem) },
        podCount: pods.filter((p) => p.spec?.nodeName === n.metadata?.name).length,
        labels: n.metadata?.labels || {}
      };
    });
    const phaseCount = {}; for (const p of pods) { const k = podPhase(p); phaseCount[k] = (phaseCount[k] || 0) + 1; }
    const requests = pods.reduce((acc, p) => { const r = requestsOf(p); acc.cpuM += r.cpuM; acc.mem += r.mem; acc.cpuLimitM += r.cpuLimitM; acc.memLimit += r.memLimit; return acc; }, { cpuM: 0, mem: 0, cpuLimitM: 0, memLimit: 0 });
    const abnormalOf = (kind, doc) => (doc.items || []).filter((i) => workloadAbnormal(kind, i)).map((i) => `${i.metadata?.namespace}/${i.metadata?.name}`).slice(0, 15);
    const nsPods = {}; for (const p of pods) nsPods[p.metadata?.namespace] = (nsPods[p.metadata?.namespace] || 0) + 1;
    return {
      cluster: { id: cluster.id, name: cluster.name, server: client.conn.server, context: client.conn.contextName, namespace: client.conn.namespace, auth: kubeconfigSummary(cluster.kubeconfig, cluster.baseDir).auth },
      version: await client.request('/version', { timeout: 8000 }).catch(() => ({})),
      health: {
        nodes: nodeList.length, nodesReady: nodeList.filter((n) => n.status === 'Ready').length, nodesSchedulingDisabled: nodeList.filter((n) => n.unschedulable).length,
        pods: pods.length, podsRunning: pods.filter((p) => p.status?.phase === 'Running').length,
        podsAbnormal: Object.entries(phaseCount).filter(([k]) => !['Running', 'Succeeded'].includes(k)).reduce((n, [, v]) => n + v, 0),
        namespaces: (nsDoc.items || []).length, services: (svcDoc.items || []).length, ingresses: (ingDoc.items || []).length,
        pvcs: (pvcDoc.items || []).length, pvcsPending: (pvcDoc.items || []).filter((x) => x.status?.phase !== 'Bound').length,
        warnings: flattenEvents(evDoc.items || []).filter((e) => e.type === 'Warning').length,
        metricsAvailable: metrics.available, storageClasses: (scDoc.items || []).length
      },
      capacity: cap, requests,
      usage: { cpuM: nodeList.reduce((n, x) => n + x.usage.cpuM, 0), mem: nodeList.reduce((n, x) => n + x.usage.mem, 0) },
      nodes: nodeList,
      namespaces: (nsDoc.items || []).map((n) => ({ name: n.metadata?.name, status: n.status?.phase || 'Active', createdAt: n.metadata?.creationTimestamp, age: ageSeconds(n.metadata?.creationTimestamp), pods: nsPods[n.metadata?.name] || 0, labels: n.metadata?.labels || {} })).sort((a, b) => b.pods - a.pods),
      workloads: [
        { kind: 'Deployment', total: (depDoc.items || []).length, abnormal: abnormalOf('Deployment', depDoc), error: depDoc._error || '' },
        { kind: 'StatefulSet', total: (stsDoc.items || []).length, abnormal: abnormalOf('StatefulSet', stsDoc), error: stsDoc._error || '' },
        { kind: 'DaemonSet', total: (dsDoc.items || []).length, abnormal: abnormalOf('DaemonSet', dsDoc), error: dsDoc._error || '' },
        { kind: 'Job', total: (jobDoc.items || []).length, abnormal: abnormalOf('Job', jobDoc), error: jobDoc._error || '' },
        { kind: 'CronJob', total: (cronDoc.items || []).length, abnormal: abnormalOf('CronJob', cronDoc), error: cronDoc._error || '' }
      ],
      phaseCount,
      hotPods: pods.map((p) => { const u = metrics.podUsage[`${p.metadata?.namespace}/${p.metadata?.name}`] || { cpuM: 0, mem: 0 }; return { name: p.metadata?.name, namespace: p.metadata?.namespace, phase: podPhase(p), ready: podReady(p), restarts: podRestarts(p), node: p.spec?.nodeName || '', cpuM: u.cpuM, mem: u.mem }; })
        .sort((a, b) => (b.restarts - a.restarts) || (b.cpuM - a.cpuM)).slice(0, 12),
      events: flattenEvents(evDoc.items || []).slice(0, 30),
      errors: { nodes: nodesDoc._error || '', pods: podsDoc._error || '', deployments: depDoc._error || '', ingresses: ingDoc._error || '' },
      metricsCollectedAt: metrics.collectedAt, collectedAt: nowIso()
    };
  });

  /* ---------- 资源发现 / CRD ---------- */
  on('GET', /^\/clusters\/([\w-]+)\/discovery$/, async (req, res, url, m, { query, fail }) => {
    let client; try { client = clientOf(find(m[1]), query.get('context')); } catch (e) { return fail(res, e.status || 400, e.message); }
    const map = await discover(client, query.get('refresh') === '1');
    const uniq = new Map();
    for (const info of Object.values(map)) { if (!info || info === map._netError) continue; if (!uniq.has(info.group + '/' + info.resource)) uniq.set(info.group + '/' + info.resource, info); }
    const groups = {};
    for (const info of uniq.values()) {
      const g = info.group || 'core';
      (groups[g] = groups[g] || []).push({ resource: info.resource, kind: info.kind, namespaced: info.namespaced, verbs: info.verbs, version: info.version });
    }
    for (const g of Object.keys(groups)) groups[g].sort((a, b) => a.kind.localeCompare(b.kind));
    return { groups, total: uniq.size, groupCount: Object.keys(groups).length };
  });

  on('GET', /^\/clusters\/([\w-]+)\/crds$/, async (req, res, url, m, { fail }) => {
    const client = clientOf(find(m[1]));
    const doc = await client.request('/apis/apiextensions.k8s.io/v1/customresourcedefinitions?limit=600', { timeout: 25000 }).catch((e) => ({ _error: trim(e.message, 200), items: [] }));
    return {
      error: doc._error || '',
      crds: (doc.items || []).map((c) => ({
        name: c.metadata?.name, group: c.spec?.group || '', kind: c.spec?.names?.kind || '', plural: c.spec?.names?.plural || '',
        singular: c.spec?.names?.singular || '', shortNames: (c.spec?.names?.shortNames || []).join(','), scope: c.spec?.scope || 'Namespaced',
        version: (c.spec?.versions || []).filter((v) => v.served).map((v) => v.name).join(','), storedVersion: (c.spec?.versions || []).find((v) => v.storage)?.name || '',
        conditions: (c.status?.established ? ['Established=True'] : (c.status?.conditions || []).map((x) => `${x.type}=${x.status}`)),
        createdAt: c.metadata?.creationTimestamp, age: ageSeconds(c.metadata?.creationTimestamp)
      })).sort((a, b) => (a.group + a.kind).localeCompare(b.group + b.kind))
    };
  });

  /* ---------- 统一资源列表 ---------- */
  on('GET', /^\/clusters\/([\w-]+)\/resources$/, async (req, res, url, m, { query, fail }) => {
    const cluster = find(m[1]);
    let client; try { client = clientOf(cluster, query.get('context')); } catch (e) { return fail(res, e.status || 400, e.message); }
    const kind = query.get('kind') || 'pods';
    const namespace = trim(query.get('namespace'), 120);
    const label = query.get('label') || '';
    const field = query.get('field') || '';
    const limit = query.get('limit') || (kind === 'pods' ? 3000 : 1500);
    const cont = query.get('continue') || '';
    // 参数预检：资源类型非法时直接 400，不进入缓存（避免把参数错误缓存成集群故障）
    // 注意：集群不可达时 discovery 会抛错，此时应报 502 而不是「未知的资源类型」
    try {
      const map = await discover(client);
      resolveKind(map, kind);
    } catch (e) {
      if (/未知的资源类型/.test(e.message || '')) return fail(res, 400, e.message);
      return fail(res, e.status || 502, `读取集群资源失败：${e.message}`);
    }
    // 缓存键：含过滤条件，避免不同过滤串用同一份缓存
    const cacheKey = `${cluster.id}|${kind}|${namespace}|${label}|${field}|${limit}`;
    const loader = async () => {
      const result = await fetchList(client, await discover(client), kind, { namespace, label, field, limit, continue: cont });
      return { rows: result.items, meta: result };
    };
    let entry;
    const force = query.get('refresh') === '1';
    try {
      // 等待首次加载完成：否则页面首次打开会拿到空列表（缓存正在后台刷新）
      entry = force ? await cache.refresh(cacheKey, loader) : await cache.get(cacheKey, loader, { wait: true });
    } catch (e) { return fail(res, e.status || 400, e.message); }
    if (entry.error && !entry.rows.length) {
      // 参数非法（未知的资源类型等）保持 400；真正的集群读取失败用 502
      const isBadRequest = /未知的资源类型|资源名称|命名空间/.test(entry.error);
      if (isBadRequest) return fail(res, 400, entry.error);
      const timeout = /超时|timeout|ETIMEDOUT|ECONN/i.test(entry.error);
      return fail(res, 502, timeout
        ? `集群「${cluster.name}」连接超时：${entry.error}。请检查集群网络是否可达后重试。`
        : `读取集群资源失败：${entry.error}`);
    }
    // 缓存命中时 meta 保存了 fetchList 的完整返回（含 info/items/remaining）；未命中时用 rows 兜底
    const result = (entry.meta && entry.meta.info) ? entry.meta : { items: entry.rows || [], remaining: 0, continueToken: '' };
    const items = result.items || entry.rows || [];
    const info = result.info || { kind: '', resource: kind, group: '', version: '', namespaced: true, verbs: [] };
    const resource = info.resource;
    const metrics = ['pods', 'nodes', 'deployments', 'statefulsets', 'daemonsets'].includes(resource) ? await collectMetrics(client) : { podUsage: {}, nodeUsage: {}, available: false };
    let rows = [];
    if (resource === 'pods') rows = items.map((p) => podView(p, metrics));
    else if (resource === 'nodes') rows = items.map((n) => ({ name: n.metadata?.name, status: nodeStatus(n), roles: nodeRoles(n), unschedulable: !!n.spec?.unschedulable, version: n.status?.nodeInfo?.kubeletVersion, os: n.status?.nodeInfo?.osImage, runtime: n.status?.nodeInfo?.containerRuntimeVersion, addresses: (n.status?.addresses || []).map((a) => `${a.type} ${a.address}`).join(' · '), capacity: n.status?.capacity, allocatable: n.status?.allocatable, alloc: { cpuM: cpuMillis(n.status?.allocatable?.cpu), mem: memBytes(n.status?.allocatable?.memory) }, usage: metrics.nodeUsage[n.metadata?.name] || { cpuM: 0, mem: 0 }, age: ageSeconds(n.metadata?.creationTimestamp), labels: n.metadata?.labels || {}, conditions: (n.status?.conditions || []).filter((c) => c.status !== 'False' && c.type !== 'Ready').map((c) => ({ type: c.type, status: c.status, reason: c.reason || '' })) }));
    else if (['deployments', 'statefulsets', 'daemonsets', 'replicasets', 'replicationcontrollers', 'jobs', 'cronjobs'].includes(resource)) rows = items.map((w) => ({
      name: w.metadata?.name, namespace: w.metadata?.namespace,
      // List 响应里的 item 不含 kind 字段（只有列表级 kind=xxxList），这里按资源类型推导，
      // 否则前端按 kind 分支渲染（编辑/副本/重启/回滚）会全部落空。
      kind: w.kind && !/List$/.test(w.kind) ? w.kind : (RESOURCE_KIND[resource] || ''),
      uid: w.metadata?.uid, ready: workloadReady(w.kind || RESOURCE_KIND[resource], w),
      replicas: w.spec?.replicas ?? w.status?.replicas ?? (RESOURCE_KIND[resource] === 'DaemonSet' ? w.status?.desiredNumberScheduled : undefined),
      images: [...new Set(((w.spec?.template?.spec?.containers || w.spec?.jobTemplate?.spec?.template?.spec?.containers || []).map((c) => c.image)))],
      strategy: w.spec?.strategy?.type || w.spec?.updateStrategy?.type || '', restart: w.spec?.template?.spec?.restartPolicy || '',
      createdAt: w.metadata?.creationTimestamp, age: ageSeconds(w.metadata?.creationTimestamp), labels: w.metadata?.labels || {},
      annotations: Object.keys(w.metadata?.annotations || {}).length,
      conditions: (w.status?.conditions || []).map((c) => ({ type: c.type, status: c.status, reason: c.reason || '', message: trim(c.message, 240), lastTime: c.lastTransitionTime || '' })),
      abnormal: workloadAbnormal(RESOURCE_KIND[resource] || w.kind || '', w), schedule: w.spec?.schedule || '', suspend: !!w.spec?.suspend,
      lastSchedule: w.status?.lastScheduleTime || '', concurrency: w.spec?.concurrencyPolicy || '',
      completions: w.spec?.completions, parallelism: w.spec?.parallelism, failed: w.status?.failed || 0, succeeded: w.status?.succeeded || 0,
      revision: w.metadata?.annotations?.['deployment.kubernetes.io/revision'] || '', paused: !!w.spec?.paused,
      selector: labelPairs(w.spec?.selector?.matchLabels), containerCount: (w.spec?.template?.spec?.containers || []).length
    }));
    else if (resource === 'services') rows = items.map((s) => ({ name: s.metadata?.name, namespace: s.metadata?.namespace, uid: s.metadata?.uid, type: s.spec?.type || 'ClusterIP', clusterIP: s.spec?.clusterIP || '', externalName: s.spec?.externalName || '', externalIPs: (s.spec?.externalIPs || []).join(','), loadBalancer: (s.status?.loadBalancer?.ingress || []).map((i) => i.ip || i.hostname).join(','), ports: serviceEndpoints(s), selector: labelPairs(s.spec?.selector), sessionAffinity: s.spec?.sessionAffinity || 'None', createdAt: s.metadata?.creationTimestamp, age: ageSeconds(s.metadata?.creationTimestamp), labels: s.metadata?.labels || {} }));
    else if (resource === 'ingresses') rows = items.map((i) => ({ name: i.metadata?.name, namespace: i.metadata?.namespace, uid: i.metadata?.uid, class: i.spec?.ingressClassName || '', hosts: ingressHosts(i), addresses: (i.status?.loadBalancer?.ingress || []).map((x) => `${x.ip || x.hostname}`).join(','), rules: (i.spec?.rules || []).map((r) => ({ host: r.host || '*', paths: (r.http?.paths || []).map((pp) => `${pp.path || '/'} → ${pp.backend?.service?.name || 'default'}:${pp.backend?.service?.port?.number ?? pp.backend?.service?.port?.name ?? ''}`) })), tls: (i.spec?.tls || []).map((t) => `${(t.hosts || []).join(',')}→${t.secretName || ''}`), createdAt: i.metadata?.creationTimestamp, age: ageSeconds(i.metadata?.creationTimestamp) }));
    else if (resource === 'persistentvolumeclaims') rows = items.map((p) => ({ name: p.metadata?.name, namespace: p.metadata?.namespace, uid: p.metadata?.uid, status: p.status?.phase || 'Pending', volume: p.spec?.volumeName || '', capacity: p.status?.capacity?.storage || p.spec?.resources?.requests?.storage || '', want: p.spec?.resources?.requests?.storage || '', accessModes: (p.spec?.accessModes || []).join(','), useModes: (p.status?.accessModes || []).join(','), storageClass: p.spec?.storageClassName || '', volumeMode: p.spec?.volumeMode || 'Filesystem', selector: labelPairs(p.spec?.selector?.matchLabels), createdAt: p.metadata?.creationTimestamp, age: ageSeconds(p.metadata?.creationTimestamp), reasons: (p.status?.conditions || []).map((c) => `${c.type}:${c.reason || c.message || ''}`).join('; ') }));
    else if (resource === 'persistentvolumes') rows = items.map((p) => ({ name: p.metadata?.name, uid: p.metadata?.uid, status: p.status?.phase || '', capacity: p.spec?.capacity?.storage || '', accessModes: (p.spec?.accessModes || []).join(','), storageClass: p.spec?.storageClassName || '', claim: p.spec?.claimRef ? `${p.spec.claimRef.namespace}/${p.spec.claimRef.name}` : '未绑定', reclaim: p.spec?.persistentVolumeReclaimPolicy || '', driver: p.spec?.csi?.driver || Object.keys(p.spec || {}).find((k) => ['hostPath', 'nfs', 'local', 'cephfs', 'glusterfs'].includes(k)) || '', path: p.spec?.hostPath?.path || p.spec?.nfs?.server || p.spec?.local?.path || p.spec?.csi?.volumeHandle || '', createdAt: p.metadata?.creationTimestamp, age: ageSeconds(p.metadata?.creationTimestamp) }));
    else if (resource === 'storageclasses') rows = items.map((s) => ({ name: s.metadata?.name, uid: s.metadata?.uid, provisioner: s.provisioner || '', reclaim: s.reclaimPolicy || 'Delete', volumeBinding: s.volumeBindingMode || 'Immediate', default: s.metadata?.annotations?.['storageclass.kubernetes.io/is-default-class'] === 'true' || s.metadata?.annotations?.['storageclass.beta.kubernetes.io/is-default-class'] === 'true', allowExpand: !!s.allowVolumeExpansion, parameters: Object.keys(s.parameters || {}).length, createdAt: s.metadata?.creationTimestamp, age: ageSeconds(s.metadata?.creationTimestamp) }));
    else if (resource === 'configmaps') rows = items.map((c) => ({ name: c.metadata?.name, namespace: c.metadata?.namespace, uid: c.metadata?.uid, keys: Object.keys(c.data || {}).length + Object.keys(c.binaryData || {}).length, keyNames: Object.keys(c.data || {}).slice(0, 24), bytes: JSON.stringify(c.data || {}).length, immutable: !!c.immutable, createdAt: c.metadata?.creationTimestamp, age: ageSeconds(c.metadata?.creationTimestamp), labels: c.metadata?.labels || {} }));
    else if (resource === 'secrets') rows = items.map((s) => ({ name: s.metadata?.name, namespace: s.metadata?.namespace, uid: s.metadata?.uid, type: s.type || 'Opaque', keys: Object.keys(s.data || {}).length, keyNames: Object.keys(s.data || {}).slice(0, 24), bytes: Object.values(s.data || {}).reduce((n, v) => n + String(v).length, 0), createdAt: s.metadata?.creationTimestamp, age: ageSeconds(s.metadata?.creationTimestamp), labels: s.metadata?.labels || {} }));
    else if (resource === 'namespaces') rows = items.map((n) => ({ name: n.metadata?.name, uid: n.metadata?.uid, status: n.status?.phase || 'Active', createdAt: n.metadata?.creationTimestamp, age: ageSeconds(n.metadata?.creationTimestamp), labels: n.metadata?.labels || {} }));
    else if (resource === 'events' || resource === 'event') rows = flattenEvents(items);
    else if (['serviceaccounts'].includes(resource)) rows = items.map((a) => ({ name: a.metadata?.name, namespace: a.metadata?.namespace, uid: a.metadata?.uid, secrets: (a.secrets || []).length, imagePullSecrets: (a.imagePullSecrets || []).length, autoMount: a.automountServiceAccountToken !== false, createdAt: a.metadata?.creationTimestamp, age: ageSeconds(a.metadata?.creationTimestamp) }));
    else if (['roles', 'clusterroles', 'rolebindings', 'clusterrolebindings'].includes(resource)) rows = items.map((r) => ({
      name: r.metadata?.name, namespace: r.metadata?.namespace || '', uid: r.metadata?.uid, isCluster: !!r.rules,
      rules: (r.rules || []).slice(0, 20).map((x) => `${(x.apiGroups || ['']).join('+') || 'core'} / ${(x.resources || []).join(',') || '*'} / ${(x.verbs || []).join(',')}`),
      ruleCount: (r.rules || []).length, roleRef: r.roleRef ? `${r.roleRef.kind}/${r.roleRef.name}` : '',
      subjects: (r.subjects || []).map((s) => `${s.kind}:${s.name}${s.namespace ? '.' + s.namespace : ''}`).slice(0, 12), subjectCount: (r.subjects || []).length,
      createdAt: r.metadata?.creationTimestamp, age: ageSeconds(r.metadata?.creationTimestamp), labels: r.metadata?.labels || {}
    }));
    else rows = items.map((x) => ({ name: x.metadata?.name, namespace: x.metadata?.namespace || '', uid: x.metadata?.uid, phase: x.status?.phase || (x.status?.conditions || []).find((c) => c.type === 'Ready')?.status || '', ready: '', createdAt: x.metadata?.creationTimestamp, age: ageSeconds(x.metadata?.creationTimestamp), extra: summarizeCustom(x), labels: x.metadata?.labels || {} }));
    return {
      kind: info.kind, resource, group: info.group, version: info.version, namespaced: info.namespaced, verbs: info.verbs,
      namespace, rows, total: rows.length, remaining: result.remaining, continueToken: result.continueToken,
      metricsAvailable: metrics.available, serverTime: nowIso(),
      cachedAt: entry.at || 0, stale: !!(entry.at && (Date.now() - entry.at) > (Number(env.K8S_CACHE_TTL) || 60000))
    };
  });

  /* ---------- 单对象 / 子资源 / 详情 ---------- */
  on('GET', /^\/clusters\/([\w-]+)\/object$/, async (req, res, url, m, { query, fail }) => {
    let client; try { client = clientOf(find(m[1]), query.get('context')); } catch (e) { return fail(res, e.status || 400, e.message); }
    let info; try { info = resolveKind(await discover(client), query.get('kind') || 'pods'); } catch (e) { return fail(res, 400, e.message); }
    try {
      const obj = await client.request(buildPath(info, query.get('namespace') || (info.namespaced ? 'default' : ''), assertSegment(query.get('name'), '资源名称'), ''), { timeout: 20000 });
      if (info.resource === 'secrets') log('k8s', `查看 Secret ${obj?.metadata?.namespace || ''}/${obj?.metadata?.name} 的数据内容`, 'k8s');
      return { kind: info.kind, resource: info.resource, group: info.group, version: info.version, namespaced: info.namespaced, object: obj, yaml: yamlStringify(obj) };
    } catch (e) { return fail(res, e.status || 400, e.message); }
  });

  on('GET', /^\/clusters\/([\w-]+)\/subresource$/, async (req, res, url, m, { query, fail }) => {
    let client; try { client = clientOf(find(m[1]), query.get('context')); } catch (e) { return fail(res, e.status || 400, e.message); }
    let info; try { info = resolveKind(await discover(client), query.get('kind') || 'pods'); } catch (e) { return fail(res, 400, e.message); }
    const sub = query.get('sub') || 'status';
    if (!/^[a-z][a-z-]{0,30}$/.test(sub)) return fail(res, 400, '子资源名称不合法');
    try {
      const obj = await client.request(buildPath(info, query.get('namespace') || 'default', assertSegment(query.get('name'), '资源名称'), sub), { timeout: 20000 });
      return { sub, object: obj, yaml: yamlStringify(obj) };
    } catch (e) { return fail(res, e.status || 400, e.message); }
  });

  on('GET', /^\/clusters\/([\w-]+)\/describe$/, async (req, res, url, m, { query, fail }) => {
    let client; try { client = clientOf(find(m[1]), query.get('context')); } catch (e) { return fail(res, e.status || 400, e.message); }
    const map = await discover(client);
    let info; try { info = resolveKind(map, query.get('kind') || 'pods'); } catch (e) { return fail(res, 400, e.message); }
    const name = assertSegment(query.get('name'), '资源名称');
    const ns = trim(query.get('namespace'), 120) || (info.namespaced ? 'default' : '');
    try {
      const obj = await client.request(buildPath(info, ns, name, ''), { timeout: 20000 });
      const related = [];
      const eventPath = `${info.namespaced ? `/api/v1/namespaces/${ns || 'default'}` : '/api/v1'}/events?fieldSelector=involvedObject.name%3D${encodeURIComponent(name)}&limit=100`;
      const events = await client.request(eventPath, { timeout: 15000 }).catch(() => ({ items: [] }));
      related.push({ group: '', resource: 'events', kind: 'Event', items: flattenEvents(events.items || []) });
      if (info.resource === 'pods') {
        for (const vol of obj.spec?.volumes || []) {
          const ref = vol.persistentVolumeClaim ? ['persistentvolumeclaims', vol.persistentVolumeClaim.claimName] : vol.configMap ? ['configmaps', vol.configMap.name] : vol.secret ? ['secrets', vol.secret.secretName] : null;
          if (!ref) continue;
          try {
            const i2 = resolveKind(map, ref[0]);
            const o2 = await client.request(buildPath(i2, obj.metadata?.namespace, assertSegment(ref[1], '名称'), ''), { timeout: 12000 });
            related.push({ group: i2.group, resource: i2.resource, kind: i2.kind, items: [o2] });
          } catch { /* 忽略缺失引用 */ }
        }
      } else if (['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'Job'].includes(obj.kind)) {
        const selector = labelPairs(obj.spec?.selector?.matchLabels);
        const pods = await client.request(`/api/v1/namespaces/${obj.metadata?.namespace}/pods${selector ? `?labelSelector=${encodeURIComponent(selector)}&` : '?'}limit=300`, { timeout: 20000 }).catch(() => ({ items: [] }));
        const metrics = await collectMetrics(client);
        related.push({ group: '', resource: 'pods', kind: 'Pod', items: pods.items.map((p) => podView(p, metrics)) });
        if (obj.kind === 'Deployment') {
          const rs = await client.request(`/apis/apps/v1/namespaces/${obj.metadata?.namespace}/replicasets?labelSelector=${encodeURIComponent(selector)}&limit=60`, { timeout: 20000 }).catch(() => ({ items: [] }));
          related.push({ group: 'apps', resource: 'replicasets', kind: 'ReplicaSet', items: rs.items.map((r) => ({ name: r.metadata?.name, revision: Number(r.metadata?.annotations?.['deployment.kubernetes.io/revision'] || 0), replicas: r.spec?.replicas || 0, ready: r.status?.readyReplicas || 0, images: (r.spec?.template?.spec?.containers || []).map((c) => c.image), createdAt: r.metadata?.creationTimestamp, age: ageSeconds(r.metadata?.creationTimestamp) })).sort((a, b) => b.revision - a.revision) });
        }
      } else if (obj.kind === 'Service') {
        const eps = await client.request(`/api/v1/namespaces/${obj.metadata?.namespace}/endpoints/${obj.metadata?.name}`, { timeout: 15000 }).catch(() => null);
        if (eps) related.push({ group: '', resource: 'endpoints', kind: 'Endpoints', items: [{ name: eps.metadata?.name, subsets: (eps.subsets || []).map((s) => ({ addresses: (s.addresses || []).map((a) => a.ip).join(','), notReady: (s.notReady || []).map((a) => a.ip).join(','), ports: (s.ports || []).map((p) => `${p.name || ''}:${p.port}`.replace(/^:/, '')).join('、') })) }] });
        const hpa = await client.request(`/apis/autoscaling/v2/namespaces/${obj.metadata?.namespace}/horizontalpodautoscalers?limit=100`, { timeout: 15000 }).catch(() => null);
        if (hpa?.items?.length) related.push({ group: 'autoscaling', resource: 'horizontalpodautoscalers', kind: 'HorizontalPodAutoscaler', items: hpa.items.map((h) => ({ name: h.metadata?.name, target: `${h.spec?.scaleTargetRef?.kind}/${h.spec?.scaleTargetRef?.name}`, min: h.spec?.minReplicas, max: h.spec?.maxReplicas, current: h.status?.currentReplicas, desired: h.status?.desiredReplicas, metrics: (h.spec?.metrics || []).map((x) => `${x.type}:${x.resource?.name || ''}=${x.resource?.target?.averageUtilization || ''}%`), conditions: (h.status?.conditions || []).map((c) => `${c.type}=${c.status}`) })) });
      } else if (obj.kind === 'Namespace') {
        const pods = await client.request(`/api/v1/namespaces/${name}/pods?limit=500`, { timeout: 20000 }).catch(() => ({ items: [] }));
        const metrics = await collectMetrics(client);
        related.push({ group: '', resource: 'pods', kind: 'Pod', items: pods.items.map((p) => podView(p, metrics)) });
      }
      return { kind: info.kind, resource: info.resource, object: obj, yaml: yamlStringify(obj), related };
    } catch (e) { return fail(res, e.status || 400, e.message); }
  });

  /* ---------- 容器日志 ---------- */
  on('GET', /^\/clusters\/([\w-]+)\/logs$/, async (req, res, url, m, { query, fail }) => {
    let client; try { client = clientOf(find(m[1]), query.get('context')); } catch (e) { return fail(res, e.status || 400, e.message); }
    const ns = assertSegment(query.get('namespace') || 'default', '命名空间');
    const pod = assertSegment(query.get('pod') || query.get('name'), 'Pod 名称');
    const tail = Math.min(5000, Math.max(1, Number(query.get('tail') || 500)));
    const parts = [`tailLines=${tail}`];
    if (query.get('container')) parts.push(`container=${encodeURIComponent(assertSegment(query.get('container'), '容器名'))}`);
    if (query.get('previous') === '1') parts.push('previous=true');
    if (query.get('timestamps') === '1') parts.push('timestamps=true');
    if (query.get('sinceSeconds')) parts.push(`sinceSeconds=${Math.min(604800, Math.max(1, Number(query.get('sinceSeconds'))))}`);
    try {
      const out = await client.request(`/api/v1/namespaces/${ns}/pods/${pod}/log?${parts.join('&')}`, { raw: true, timeout: 25000 });
      const text = String(out.text || '');
      const lines = text.split('\n'); if (lines.length && lines[lines.length - 1] === '') lines.pop();
      log('k8s', `查看容器日志 ${ns}/${pod}${query.get('container') ? `（${query.get('container')}）` : ''}，最近 ${lines.length} 行`, 'k8s');
      return { pod, namespace: ns, container: query.get('container') || '', lines: lines.length, bytes: Buffer.byteLength(text), truncated: lines.length >= tail, text };
    } catch (e) { return fail(res, e.status || 400, e.message); }
  });

  /* ---------- 事件 ---------- */
  on('GET', /^\/clusters\/([\w-]+)\/events$/, async (req, res, url, m, { query, fail }) => {
    let client; try { client = clientOf(find(m[1]), query.get('context')); } catch (e) { return fail(res, e.status || 400, e.message); }
    const ns = trim(query.get('namespace'), 120);
    const fields = [];
    if (query.get('type')) fields.push(`type=${encodeURIComponent(query.get('type'))}`);
    if (query.get('involvedName')) fields.push(`involvedObject.name=${encodeURIComponent(assertSegment(query.get('involvedName'), '名称'))}`);
    if (query.get('involvedKind')) fields.push(`involvedObject.kind=${encodeURIComponent(assertSegment(query.get('involvedKind'), '类型'))}`);
    const params = [`limit=${Math.min(1000, Math.max(1, Number(query.get('limit') || 500)))}`];
    if (fields.length) params.push(`fieldSelector=${encodeURIComponent(fields.join(','))}`);
    const base = ns ? `/api/v1/namespaces/${assertSegment(ns, '命名空间')}/events` : '/api/v1/events';
    try {
      const doc = await client.request(`${base}?${params.join('&')}`, { timeout: 20000 });
      const events = flattenEvents(doc.items || []);
      return { events, total: events.length, warnings: events.filter((e) => e.type === 'Warning').length };
    } catch (e) { return fail(res, e.status || 400, e.message); }
  });

  /* ---------- 实时用量 ---------- */
  on('GET', /^\/clusters\/([\w-]+)\/metrics$/, async (req, res, url, m, { query, fail }) => {
    let client; try { client = clientOf(find(m[1]), query.get('context')); } catch (e) { return fail(res, e.status || 400, e.message); }
    const metrics = await collectMetrics(client);
    if (!metrics.available) return fail(res, 409, '集群未部署 metrics-server（metrics.k8s.io 不可用），无法采集实时用量。可先安装 metrics-server 再刷新。');
    const ns = trim(query.get('namespace'), 120);
    const podsDoc = await client.request(ns ? `/api/v1/namespaces/${assertSegment(ns, '命名空间')}/pods?limit=2000` : '/api/v1/pods?limit=3000', { timeout: 25000 }).catch(() => ({ items: [] }));
    const nodesDoc = await client.request('/api/v1/nodes', { timeout: 20000 }).catch(() => ({ items: [] }));
    return {
      collectedAt: metrics.collectedAt,
      nodes: (nodesDoc.items || []).map((n) => {
        const allocCpuM = cpuMillis(n.status?.allocatable?.cpu); const allocMem = memBytes(n.status?.allocatable?.memory);
        const u = metrics.nodeUsage[n.metadata?.name] || { cpuM: 0, mem: 0 };
        return { name: n.metadata?.name, cpuM: u.cpuM, mem: u.mem, allocCpuM, allocMem, cpuPct: pct(u.cpuM, allocCpuM), memPct: pct(u.mem, allocMem), status: nodeStatus(n) };
      }).sort((a, b) => b.cpuPct - a.cpuPct),
      pods: (podsDoc.items || []).filter((p) => p.status?.phase === 'Running').map((p) => {
        const u = metrics.podUsage[`${p.metadata?.namespace}/${p.metadata?.name}`] || { cpuM: 0, mem: 0 };
        const r = requestsOf(p);
        return { name: p.metadata?.name, namespace: p.metadata?.namespace, node: p.spec?.nodeName || '', cpuM: u.cpuM, mem: u.mem, requestCpuM: r.cpuM, requestMem: r.mem, cpuPct: pct(u.cpuM, r.cpuM || 1), memPct: pct(u.mem, r.mem || 1), restarts: podRestarts(p) };
      }).sort((a, b) => b.cpuM - a.cpuM).slice(0, 300)
    };
  });

  /* ---------- 全局搜索 ---------- */
  on('GET', /^\/clusters\/([\w-]+)\/search$/, async (req, res, url, m, { query, fail }) => {
    const cluster = find(m[1]);
    let client; try { client = clientOf(cluster, query.get('context')); } catch (e) { return fail(res, e.status || 400, e.message); }
    const keyword = trim(query.get('q'), 80).toLowerCase();
    if (!keyword) return fail(res, 400, '请输入搜索关键字');
    const map = await discover(client);
    const kinds = ['pods', 'deployments', 'statefulsets', 'daemonsets', 'services', 'ingresses', 'configmaps', 'secrets', 'persistentvolumeclaims', 'nodes', 'namespaces', 'jobs', 'cronjobs'];
    const hits = []; const denied = [];
    await Promise.all(kinds.map(async (kind) => {
      const info = map[kind]; if (!info) return;
      try {
        const doc = await fetchList(client, map, kind, { limit: 1500 });
        for (const item of doc.items || []) {
          const hay = `${item.metadata?.name} ${item.metadata?.namespace} ${labelPairs(item.metadata?.labels)} ${item.spec?.clusterIP || ''} ${JSON.stringify(item.spec?.hosts || '')} ${item.spec?.image || ''}`.toLowerCase();
          if (hay.includes(keyword)) hits.push({ kind: info.kind, resource: info.resource, namespaced: info.namespaced, name: item.metadata?.name, namespace: item.metadata?.namespace || '', phase: item.status?.phase || '', age: ageSeconds(item.metadata?.creationTimestamp) });
        }
      } catch (e) { if (e.status === 403) denied.push(kind); }
    }));
    return { keyword, hits: hits.slice(0, 300), total: hits.length, denied };
  });

  /* ---------- 写操作：补丁 / 整体更新 / 删除 ---------- */
  on('PATCH', /^\/clusters\/([\w-]+)\/object$/, async (req, res, url, m, { readBody, fail }) => {
    let client; try { client = clientOf(find(m[1])); } catch (e) { return fail(res, e.status || 400, e.message); }
    const o = await readBody(req);
    try { needConfirm(o, '该操作会修改集群对象，请勾选确认后重试'); } catch (e) { return fail(res, e.status, e.message); }
    let info; try { info = resolveKind(await discover(client), o.kind || 'pods'); } catch (e) { return fail(res, 400, e.message); }
    const patch = o.patch ?? o.object;
    if (!patch || typeof patch !== 'object') return fail(res, 400, '缺少 patch 内容');
    const allowedTypes = ['application/merge-patch+json', 'application/strategic-merge-patch+json', 'application/json-patch+json', 'application/json'];
    const contentType = allowedTypes.includes(o.contentType) ? o.contentType : 'application/merge-patch+json';
    const ns = o.namespace || (info.namespaced ? 'default' : '');
    try {
      const result = await client.request(buildPath(info, ns, assertSegment(o.name, '资源名称'), o.subresource || ''), { method: 'PATCH', body: patch, contentType, timeout: 25000 });
      log('k8s', `修改 ${info.kind} ${ns ? ns + '/' : ''}${o.name}（${contentType}）`, 'k8s');
      return { ok: true, object: result };
    } catch (e) { return fail(res, e.status || 400, e.message); }
  });

  /**
   * 同步 Service（供工作负载编辑器的「暴露方式」使用）。
   * mode: ClusterIP / NodePort / LoadBalancer；ports: [{ port, targetPort, nodePort, name, protocol }]
   * 不存在则创建，存在则按 strategic-merge-patch 更新（端口按 name/port 合并）。
   */
  on('POST', /^\/clusters\/([\w-]+)\/service-sync$/, async (req, res, url, m, { readBody, fail }) => {
    let client; try { client = clientOf(find(m[1])); } catch (e) { return fail(res, e.status || 400, e.message); }
    const o = await readBody(req);
    try { needConfirm(o, '创建或修改 Service 会影响集群流量，请勾选确认后重试'); } catch (e) { return fail(res, e.status, e.message); }
    const name = assertSegment(o.name, 'Service 名称');
    const ns = assertSegment(o.namespace || 'default', '命名空间');
    const mode = ['ClusterIP', 'NodePort', 'LoadBalancer'].includes(o.mode) ? o.mode : 'ClusterIP';
    const selector = (o.selector && typeof o.selector === 'object') ? o.selector : {};
    const ports = (Array.isArray(o.ports) ? o.ports : []).map((p) => ({
      name: p.name || undefined,
      port: Number(p.port) || 80,
      targetPort: p.targetPort !== undefined && p.targetPort !== '' ? (Number.isFinite(Number(p.targetPort)) ? Number(p.targetPort) : p.targetPort) : (Number(p.port) || 80),
      protocol: p.protocol || 'TCP',
      ...(mode === 'NodePort' && p.nodePort ? { nodePort: Number(p.nodePort) } : {}),
      ...(mode === 'LoadBalancer' ? {} : {})
    })).filter((p) => p.port > 0);
    const svcPath = `/api/v1/namespaces/${ns}/services`;
    const spec = { type: mode, selector, ports };
    const existing = await client.request(`${svcPath}/${name}`, { timeout: 12000 }).catch(() => null);
    if (!existing) {
      const manifest = {
        apiVersion: 'v1', kind: 'Service',
        metadata: { name, namespace: ns, labels: (o.labels && typeof o.labels === 'object') ? o.labels : {} },
        spec
      };
      try {
        const created = await client.request(svcPath, { method: 'POST', body: manifest, timeout: 20000 });
        log('k8s', `创建 Service ${ns}/${name}（${mode}）`, 'k8s');
        return { ok: true, action: 'created', object: created };
      } catch (e) { return fail(res, e.status || 400, `创建 Service 失败：${e.message}`); }
    }
    // 已存在：按 strategic-merge-patch 更新 type/ports/selector
    const patch = { spec };
    try {
      const patched = await client.request(`${svcPath}/${name}`, { method: 'PATCH', body: patch, contentType: 'application/strategic-merge-patch+json', timeout: 20000 });
      log('k8s', `更新 Service ${ns}/${name}（${mode}）`, 'k8s');
      return { ok: true, action: 'updated', object: patched };
    } catch (e) { return fail(res, e.status || 400, `更新 Service 失败：${e.message}`); }
  });

  on('PUT', /^\/clusters\/([\w-]+)\/object$/, async (req, res, url, m, { readBody, fail }) => {
    let client; try { client = clientOf(find(m[1])); } catch (e) { return fail(res, e.status || 400, e.message); }
    const o = await readBody(req);
    try { needConfirm(o, '整体替换对象风险较高，请勾选确认后重试'); } catch (e) { return fail(res, e.status, e.message); }
    const body = o.object || (typeof o.yaml === 'string' && o.yaml.trim() ? yamlParse(o.yaml) : null);
    if (!body || !body.kind || !body.metadata?.name) return fail(res, 400, '缺少完整资源对象（需 apiVersion / kind / metadata.name）');
    let info; try { info = resolveKind(await discover(client), body.kind); } catch (e) { return fail(res, 400, e.message); }
    const ns = body.metadata.namespace || (info.namespaced ? 'default' : '');
    body.metadata.namespace = ns;
    try {
      if (!body.metadata.resourceVersion) {
        const current = await client.request(buildPath(info, ns, body.metadata.name, ''), { timeout: 20000 }).catch(() => null);
        if (!current) return fail(res, 404, `对象不存在：${info.kind} ${ns ? ns + '/' : ''}${body.metadata.name}`);
        body.metadata.resourceVersion = current.metadata.resourceVersion;
      }
      const result = await client.request(buildPath(info, ns, body.metadata.name, ''), { method: 'PUT', body, timeout: 25000 });
      log('k8s', `整体更新 ${info.kind} ${ns ? ns + '/' : ''}${body.metadata.name}`, 'k8s');
      return { ok: true, object: result };
    } catch (e) { return fail(res, e.status || 400, e.message); }
  });

  on('DELETE', /^\/clusters\/([\w-]+)\/object$/, async (req, res, url, m, { readBody, query, fail }) => {
    let client; try { client = clientOf(find(m[1])); } catch (e) { return fail(res, e.status || 400, e.message); }
    const o = Object.assign({}, Object.fromEntries(query.entries()), await readBody(req).catch(() => ({})));
    const kind = o.kind || 'pods';
    const name = assertSegment(o.name, '资源名称');
    try { needConfirm(o, `删除 ${kind}/${name} 属于破坏性操作，请勾选确认后重试`); } catch (e) { return fail(res, e.status, e.message); }
    let info; try { info = resolveKind(await discover(client), kind); } catch (e) { return fail(res, 400, e.message); }
    const ns = info.namespaced ? (o.namespace || 'default') : '';
    if (info.resource === 'pods') {
      const pod = await client.request(buildPath(info, ns, name, ''), { timeout: 20000 }).catch(() => null);
      const owner = (pod?.metadata?.ownerReferences || [])[0];
      if (owner && !['ReplicaSet', 'ReplicationController'].includes(owner.kind)) log('k8s', `注意：Pod ${ns}/${name} 由 ${owner.kind}/${owner.name} 管理，删除后会被重建`, 'k8s');
    }
    try {
      const grace = Number(o.graceSeconds ?? 30);
      const body = { kind: 'DeleteOptions', apiVersion: 'v1', propagationPolicy: ['Background', 'Foreground', 'Orphan'].includes(o.propagation) ? o.propagation : 'Background', gracePeriodSeconds: Number.isFinite(grace) ? Math.max(0, Math.min(600, grace)) : 30 };
      const result = await client.request(buildPath(info, ns, name, ''), { method: 'DELETE', body, timeout: 25000 });
      log('k8s', `删除 ${info.kind} ${ns ? ns + '/' : ''}${name}（传播 ${body.propagationPolicy}，宽限 ${body.gracePeriodSeconds}s）`, 'k8s');
      if (audit) audit.record({ ...actorOf(req), category: 'k8s', action: 'delete-resource', target: `${info.kind} ${ns ? ns + '/' : ''}${name}`, targetKind: info.kind, namespace: ns, clusterId: find(m[1]).id, result: 'success', message: `传播策略 ${body.propagationPolicy}，宽限 ${body.gracePeriodSeconds}s` });
      return { ok: true, object: result, status: result?.status === 'Success' ? '已删除' : '删除请求已提交' };
    } catch (e) {
      if (audit) audit.record({ ...actorOf(req), category: 'k8s', action: 'delete-resource', target: `${info.kind} ${ns ? ns + '/' : ''}${name}`, targetKind: info.kind, namespace: ns, clusterId: find(m[1]).id, result: 'failed', message: e.message });
      return fail(res, e.status || 400, e.message);
    }
  });

  /* ---------- 关联资源批量保存（工作负载联动编辑） ---------- */
  on('POST', /^\/clusters\/([\w-]+)\/related-save$/, async (req, res, url, m, { readBody, fail }) => {
    const cluster = find(m[1]);
    let client; try { client = clientOf(cluster); } catch (e) { return fail(res, e.status || 400, e.message); }
    const o = await readBody(req);
    const items = Array.isArray(o.items) ? o.items.slice(0, 30) : [];
    if (!items.length) return fail(res, 400, '没有要保存的关联资源');
    const map = await discover(client);
    const results = [];
    for (const it of items) {
      const kind = trim(it.kind, 60);
      const name = assertSegment(it.name, '资源名称');
      const ns = trim(it.namespace, 120) || cluster.namespace || 'default';
      const patch = it.patch && typeof it.patch === 'object' ? it.patch : {};
      if (!Object.keys(patch).length) { results.push({ kind, name, namespace: ns, ok: true, skipped: true, message: '无变更' }); continue; }
      let info; try { info = resolveKind(map, kind); } catch (e) { results.push({ kind, name, namespace: ns, ok: false, error: e.message }); continue; }
      try {
        // strategic-merge-patch 不会删除缺失的键：需把被删的键显式置 null
        let body = patch;
        if ((info.resource === 'configmaps' || info.resource === 'secrets') && patch.data && typeof patch.data === 'object') {
          try {
            const cur = await client.request(buildPath(info, ns, name, ''), { timeout: 12000 });
            const curData = cur && cur.data && typeof cur.data === 'object' ? cur.data : {};
            const nextData = patch.data;
            const removed = Object.keys(curData).filter((k) => !(k in nextData));
            if (removed.length) {
              const merged = { ...nextData };
              for (const k of removed) merged[k] = null;   // null 表示删除该键
              body = { ...patch, data: merged };
            }
          } catch { /* 读取当前对象失败则按原样提交 */ }
        }
        const object = await client.request(buildPath(info, info.namespaced ? ns : '', name, ''), {
          method: 'PATCH', body,
          contentType: 'application/strategic-merge-patch+json', timeout: 20000
        });
        results.push({ kind, name, namespace: ns, ok: true });
        if (audit) audit.record({
          ...actorOf(req), category: 'k8s', action: 'update-related-resource',
          target: `${info.kind} ${ns}/${name}`, targetKind: info.kind, namespace: ns, clusterId: cluster.id,
          result: 'success', message: '关联资源随工作负载一并更新',
          changes: Object.keys(patch).map((k) => ({ field: k, from: '', to: '' }))
        });
      } catch (e) {
        results.push({ kind, name, namespace: ns, ok: false, error: trim(e.message, 200) });
        if (audit) audit.record({
          ...actorOf(req), category: 'k8s', action: 'update-related-resource',
          target: `${info.kind} ${ns}/${name}`, targetKind: info.kind, namespace: ns, clusterId: cluster.id,
          result: 'failed', message: trim(e.message, 200)
        });
      }
    }
    const okCount = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok);
    log('k8s', `关联资源保存：成功 ${okCount}/${results.length}`, 'k8s');
    return { ok: failed.length === 0, total: results.length, succeeded: okCount, results };
  });

  /* ---------- 读取工作负载的关联资源（ConfigMap / Secret / Service / PVC / Ingress） ---------- */
  on('GET', /^\/clusters\/([\w-]+)\/related$/, async (req, res, url, m, { query, fail }) => {
    const cluster = find(m[1]);
    let client; try { client = clientOf(cluster); } catch (e) { return fail(res, e.status || 400, e.message); }
    const kind = trim(query.get('kind'), 60) || 'deployments';
    const name = assertSegment(query.get('name'), '资源名称');
    const ns = trim(query.get('namespace'), 120) || cluster.namespace || 'default';
    let info; try { info = resolveKind(await discover(client), kind); } catch (e) { return fail(res, e.status || 400, e.message); }
    let obj;
    try { obj = await client.request(buildPath(info, info.namespaced ? ns : '', name, ''), { timeout: 20000 }); }
    catch (e) { return fail(res, e.status || 400, e.message); }
    const spec = obj.spec || {};
    const podSpec = (spec.jobTemplate && spec.jobTemplate.spec && spec.jobTemplate.spec.template && spec.jobTemplate.spec.template.spec) || spec.template && spec.template.spec || {};
    const podMeta = (spec.jobTemplate && spec.jobTemplate.spec && spec.jobTemplate.spec.template && spec.jobTemplate.spec.template.metadata) || (spec.template && spec.template.metadata) || {};

    // 1) ConfigMap / Secret 引用：来自 volume、envFrom、env.valueFrom
    const cmNames = new Set();
    const secretNames = new Set();
    for (const v of (podSpec.volumes || [])) {
      if (v.configMap && v.configMap.name) cmNames.add(v.configMap.name);
      if (v.secret && v.secret.secretName) secretNames.add(v.secret.secretName);
      if (v.projected && Array.isArray(v.projected.sources)) {
        for (const s of v.projected.sources) {
          if (s.configMap && s.configMap.name) cmNames.add(s.configMap.name);
          if (s.secret && s.secret.name) secretNames.add(s.secret.name);
        }
      }
    }
    const containers = [...(podSpec.containers || []), ...(podSpec.initContainers || [])];
    for (const c of containers) {
      for (const ef of (c.envFrom || [])) {
        if (ef.configMapRef && ef.configMapRef.name) cmNames.add(ef.configMapRef.name);
        if (ef.secretRef && ef.secretRef.name) secretNames.add(ef.secretRef.name);
      }
      for (const e of (c.env || [])) {
        if (e.valueFrom && e.valueFrom.configMapKeyRef && e.valueFrom.configMapKeyRef.name) cmNames.add(e.valueFrom.configMapKeyRef.name);
        if (e.valueFrom && e.valueFrom.secretKeyRef && e.valueFrom.secretKeyRef.name) secretNames.add(e.valueFrom.secretKeyRef.name);
      }
    }
    // 2) Service：按 selector 匹配本工作负载的 Pod 标签
    const selector = (spec.selector && spec.selector.matchLabels) || {};
    const podLabels = podMeta.labels || {};
    const svcCandidates = [];
    try {
      const list = await client.request(`/api/v1/namespaces/${ns}/services`, { timeout: 15000 });
      for (const s of (list.items || [])) {
        const sel = s.spec && s.spec.selector || {};
        const keys = Object.keys(sel);
        if (!keys.length) continue;
        // selector 的每个键都存在于 Pod 标签且值一致 → 命中
        const hit = keys.every((k) => podLabels[k] !== undefined && String(podLabels[k]) === String(sel[k]));
        if (hit) svcCandidates.push({
          name: s.metadata.name, type: s.spec.type || 'ClusterIP',
          clusterIP: s.spec.clusterIP || '', ports: (s.spec.ports || []).map((p) => ({ name: p.name || '', port: p.port, targetPort: p.targetPort, nodePort: p.nodePort || '', protocol: p.protocol || 'TCP' })),
          selector: sel, labels: s.metadata.labels || {}, createdAt: s.metadata.creationTimestamp
        });
      }
    } catch { /* 无权限时忽略 */ }
    // 3) PVC：来自 volume
    const pvcNames = (podSpec.volumes || []).filter((v) => v.persistentVolumeClaim && v.persistentVolumeClaim.claimName)
      .map((v) => ({ name: v.persistentVolumeClaim.claimName, readOnly: !!v.persistentVolumeClaim.readOnly }));

    // 读取 ConfigMap / Secret 内容
    const readCm = async (n) => {
      try {
        const cm = await client.request(`/api/v1/namespaces/${ns}/configmaps/${n}`, { timeout: 12000 });
        return { name: n, exists: true, data: cm.data || {}, binaryData: Object.keys(cm.binaryData || {}), immutable: !!cm.immutable, createdAt: cm.metadata && cm.metadata.creationTimestamp };
      } catch (e) { return { name: n, exists: false, error: trim(e.message, 120), data: {} }; }
    };
    const readSecret = async (n) => {
      try {
        const s = await client.request(`/api/v1/namespaces/${ns}/secrets/${n}`, { timeout: 12000 });
        const raw = s.data || {};
        const decoded = {};
        for (const [k, v] of Object.entries(raw)) {
          try { decoded[k] = Buffer.from(String(v), 'base64').toString('utf8'); } catch { decoded[k] = '(base64 解码失败)'; }
        }
        return { name: n, exists: true, type: s.type || 'Opaque', data: decoded, createdAt: s.metadata && s.metadata.creationTimestamp };
      } catch (e) { return { name: n, exists: false, error: trim(e.message, 120), data: {} }; }
    };

    const configMaps = await Promise.all([...cmNames].map(readCm));
    const secrets = await Promise.all([...secretNames].map(readSecret));
    return {
      namespace: ns,
      workload: { kind: info.kind, name },
      configMaps, secrets, services: svcCandidates, pvcs: pvcNames,
      podLabels, selector
    };
  });

  /* ---------- 批量标签/注解编辑 ---------- */
  on('POST', /^\/clusters\/([\w-]+)\/batch-meta$/, async (req, res, url, m, { readBody, fail }) => {
    const cluster = find(m[1]);
    let client; try { client = clientOf(cluster); } catch (e) { return fail(res, e.status || 400, e.message); }
    const o = await readBody(req);
    const mode = trim(o.mode, 20);                  // label | annotate
    if (!['label', 'annotate'].includes(mode)) return fail(res, 400, 'mode 需为 label 或 annotate');
    const items = Array.isArray(o.items) ? o.items.slice(0, 200) : [];
    if (!items.length) return fail(res, 400, '请选择至少一个资源');
    const patchMap = o.patch && typeof o.patch === 'object' ? o.patch : {};
    const removeKeys = Array.isArray(o.remove) ? o.remove.map((k) => trim(k, 120)).filter(Boolean) : [];
    if (!Object.keys(patchMap).length && !removeKeys.length) return fail(res, 400, '没有要修改的内容');
    for (const k of Object.keys(patchMap)) {
      if (!/^[A-Za-z0-9]([-A-Za-z0-9./_]*[A-Za-z0-9])?$/.test(k)) return fail(res, 400, `键不合法：${k}`);
    }
    const map = await discover(client);
    const results = [];
    for (const it of items) {
      const kind = trim(it.kind, 60);
      const name = assertSegment(it.name, '资源名称');
      const ns = trim(it.namespace, 120) || cluster.namespace || 'default';
      let info; try { info = resolveKind(map, kind); } catch (e) { results.push({ kind, name, namespace: ns, ok: false, error: e.message }); continue; }
      const field = mode === 'label' ? 'labels' : 'annotations';
      const patch = {};
      for (const [k, v] of Object.entries(patchMap)) {
        patch[k] = v === null || v === '' ? null : String(v).slice(0, mode === 'label' ? 200 : 4000);
      }
      for (const k of removeKeys) patch[k] = null;
      try {
        await client.request(buildPath(info, info.namespaced ? ns : '', name, ''), {
          method: 'PATCH', body: { metadata: { [field]: patch } },
          contentType: 'application/merge-patch+json', timeout: 20000
        });
        results.push({ kind, name, namespace: ns, ok: true });
      } catch (e) {
        results.push({ kind, name, namespace: ns, ok: false, error: trim(e.message, 200) });
      }
    }
    const okCount = results.filter((r) => r.ok).length;
    log('k8s', `批量更新 ${mode === 'label' ? '标签' : '注解'}：成功 ${okCount}/${results.length}`, 'k8s');
    if (audit) audit.record({
      ...actorOf(req), category: 'k8s', action: 'batch-update-meta', target: `${results.length} 个资源`,
      namespace: '', clusterId: cluster.id, result: okCount === results.length ? 'success' : 'failed',
      message: `批量${mode === 'label' ? '标签' : '注解'}：成功 ${okCount}/${results.length}`,
      changes: Object.entries(patchMap).map(([k, v]) => ({ field: `${mode}.${k}`, from: '', to: v }))
    });
    return { ok: okCount === results.length, total: results.length, succeeded: okCount, results };
  });

  /* ---------- 克隆工作负载 ---------- */
  on('POST', /^\/clusters\/([\w-]+)\/clone$/, async (req, res, url, m, { readBody, fail }) => {
    const cluster = find(m[1]);
    let client; try { client = clientOf(cluster); } catch (e) { return fail(res, e.status || 400, e.message); }
    const o = await readBody(req);
    const kind = trim(o.kind, 60) || 'deployments';
    const name = assertSegment(o.name, '资源名称');
    const ns = trim(o.namespace, 120) || cluster.namespace || 'default';
    const newName = trim(o.newName, 120);
    if (!newName) return fail(res, 400, '请填写新名称');
    if (!/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/.test(newName)) return fail(res, 400, '新名称需为小写字母、数字、点或短横线');
    const map = await discover(client);
    let info; try { info = resolveKind(map, kind); } catch (e) { return fail(res, 400, e.message); }
    if (!['deployments', 'statefulsets', 'daemonsets', 'jobs', 'cronjobs', 'services'].includes(info.resource)) {
      return fail(res, 400, `暂不支持克隆 ${info.kind}`);
    }
    // 目标已存在则拒绝
    const exists = await client.request(buildPath(info, info.namespaced ? ns : '', newName, ''), { timeout: 10000 }).then(() => true).catch(() => false);
    if (exists) return fail(res, 409, `目标 ${newName} 已存在`);
    const src = await client.request(buildPath(info, info.namespaced ? ns : '', name, ''), { timeout: 20000 });
    const copy = JSON.parse(JSON.stringify(src));
    // 清理服务端生成的字段
    delete copy.metadata.uid;
    delete copy.metadata.resourceVersion;
    delete copy.metadata.generation;
    delete copy.metadata.creationTimestamp;
    delete copy.metadata.selfLink;
    delete copy.metadata.managedFields;
    delete copy.metadata.ownerReferences;
    delete copy.metadata.finalizers;
    delete copy.status;
    copy.metadata.name = newName;
    copy.metadata.namespace = ns;
    if (copy.metadata.labels) {
      copy.metadata.labels = { ...copy.metadata.labels };
      delete copy.metadata.labels['pod-template-hash'];
      delete copy.metadata.labels['controller-revision-hash'];
      if (o.stripLabels !== false) copy.metadata.labels['gx-cloned-from'] = name;
    } else copy.metadata.labels = { 'gx-cloned-from': name };
    if (copy.metadata.annotations) {
      copy.metadata.annotations = { ...copy.metadata.annotations };
      delete copy.metadata.annotations['deployment.kubernetes.io/revision'];
      delete copy.metadata.annotations['kubectl.kubernetes.io/last-applied-configuration'];
    }
    // 副本数可覆盖
    if (o.replicas !== undefined && copy.spec && copy.spec.replicas !== undefined) {
      const r = Number(o.replicas);
      if (!Number.isInteger(r) || r < 0 || r > 2000) return fail(res, 400, '副本数需为 0~2000 的整数');
      copy.spec.replicas = r;
    }
    // 清理 Service 的 selector 与 ClusterIP
    if (info.resource === 'services' && copy.spec) {
      delete copy.spec.clusterIP;
      delete copy.spec.clusterIPs;
      if (o.newSelector !== false && copy.spec.selector) copy.spec.selector = { ...copy.spec.selector };
    }
    // selector 里的 app 名跟着改（Deployment 等）
    const templateMeta = copy.spec?.template?.metadata;
    if (templateMeta && templateMeta.labels && o.renameLabels !== false) {
      templateMeta.labels = { ...templateMeta.labels };
      for (const k of Object.keys(templateMeta.labels)) {
        if (templateMeta.labels[k] === name) templateMeta.labels[k] = newName;
      }
    }
    const object = await client.request(buildPath(info, info.namespaced ? ns : '', '', ''), {
      method: 'POST', body: copy, timeout: 25000
    });
    log('k8s', `克隆 ${info.kind} ${ns}/${name} → ${newName}`, 'k8s');
    if (audit) audit.record({
      ...actorOf(req), category: 'k8s', action: 'clone-workload',
      target: `${info.kind} ${ns}/${newName}`, targetKind: info.kind, namespace: ns, clusterId: cluster.id,
      result: 'success', message: `克隆自 ${ns}/${name}`
    });
    return { ok: true, message: `已克隆 ${info.kind} ${ns}/${name} → ${newName}`, object };
  });

  /* ---------- 清单 apply ---------- */
  on('POST', /^\/clusters\/([\w-]+)\/apply$/, async (req, res, url, m, { readBody, fail }) => {
    const cluster = find(m[1]);
    let client; try { client = clientOf(cluster); } catch (e) { return fail(res, e.status || 400, e.message); }
    const o = await readBody(req);
    try { needConfirm(o, 'apply 会创建或修改集群对象，请勾选确认后重试'); } catch (e) { return fail(res, e.status, e.message); }
    const parsed = (typeof o.yaml === 'string' && o.yaml.trim()) ? yamlParse(o.yaml) : o.object;
    const list = (Array.isArray(parsed) ? parsed : [parsed]).filter((x) => x && typeof x === 'object' && x.apiVersion && x.kind && x.metadata?.name);
    if (!list.length) return fail(res, 400, '未解析到合法清单：每个对象都需要 apiVersion、kind、metadata.name');
    if (list.length > 60) return fail(res, 400, '单次最多提交 60 个对象');
    const map = await discover(client);
    const results = [];
    for (const body of list) {
      let info;
      try { info = resolveKind(map, body.kind); } catch (e) { results.push({ kind: body.kind, name: body.metadata?.name, ok: false, error: e.message }); continue; }
      try {
        body.metadata = body.metadata || {};
        if (info.namespaced && !body.metadata.namespace) body.metadata.namespace = o.namespace || cluster.namespace || 'default';
        const dry = o.dryRun ? '?dryRun=All' : '';
        const existing = await client.request(buildPath(info, body.metadata.namespace, assertSegment(body.metadata.name, '资源名称'), ''), { timeout: 20000 }).catch((err) => { if (err.status === 404) return null; throw err; });
        if (existing) {
          body.metadata.resourceVersion = existing.metadata.resourceVersion;
          const merged = await client.request(buildPath(info, body.metadata.namespace, body.metadata.name, '') + dry, { method: 'PUT', body, timeout: 25000 });
          results.push({ kind: info.kind, name: body.metadata.name, namespace: body.metadata.namespace || '', ok: true, action: o.dryRun ? 'dry-run(已存在)' : 'configured', object: merged });
        } else {
          const created = await client.request(buildPath(info, body.metadata.namespace, '', '') + dry, { method: 'POST', body, timeout: 25000 });
          results.push({ kind: info.kind, name: body.metadata.name, namespace: body.metadata.namespace || '', ok: true, action: o.dryRun ? 'dry-run(将创建)' : 'created', object: created });
        }
      } catch (e) { results.push({ kind: body.kind, name: body.metadata?.name, ok: false, error: trim(e.message, 300) }); }
    }
    const okCount = results.filter((r) => r.ok).length;
    log('k8s', `应用清单：${list.length} 个对象，成功 ${okCount}${o.dryRun ? '（dry-run，未写入）' : ''}`, 'k8s');
    return { results, ok: okCount === results.length, okCount, total: results.length };
  });

  /* ---------- 动作端点（扩缩容 / 重启 / 回滚 / 驱逐 …） ---------- */
  on('POST', /^\/clusters\/([\w-]+)\/action$/, async (req, res, url, m, { readBody, fail }) => {
    const cluster = find(m[1]);
    let client; try { client = clientOf(cluster); } catch (e) { return fail(res, e.status || 400, e.message); }
    const o = await readBody(req);
    const action = trim(o.action, 40).toLowerCase();
    if (!action) return fail(res, 400, '缺少 action');
    const map = await discover(client);
    let info; try { info = resolveKind(map, o.kind || 'deployments'); } catch (e) { return fail(res, 400, e.message); }
    const name = assertSegment(o.name, '资源名称');
    const ns = trim(o.namespace, 120) || cluster.namespace || 'default';
    const target = `${info.kind} ${info.namespaced ? ns + '/' : ''}${name}`;
    const safeActions = ['scale', 'restart', 'suspend', 'pause', 'rollback', 'revisions', 'cordon', 'uncordon', 'label', 'annotate', 'image'];
    if (safeActions.includes(action)) { if (!mutationsAllowed()) return fail(res, 403, '平台当前为只读模式（K8S_ALLOW_MUTATIONS=0），该操作已被阻止'); }
    else if (['drain', 'delete', 'evict', 'create'].includes(action)) { try { needConfirm(o, `${action} 属于破坏性操作，请勾选确认后重试`); } catch (e) { return fail(res, e.status, e.message); } }
    else return fail(res, 400, `不支持的操作：${action}`);
    const auditCtx = { ...actorOf(req), category: 'k8s', action, target, targetKind: info.kind, namespace: ns, clusterId: cluster.id };
    try {
      if (action === 'scale') {
        const replicas = Number(o.replicas);
        if (!Number.isInteger(replicas) || replicas < 0 || replicas > 2000) return fail(res, 400, '副本数需为 0~2000 的整数');
        if (!['Deployment', 'StatefulSet', 'ReplicaSet', 'ReplicationController'].includes(info.kind)) return fail(res, 400, `${info.kind} 不支持调整副本数`);
        const object = await client.request(buildPath(info, ns, name, 'scale'), { method: 'PATCH', body: { spec: { replicas } }, contentType: 'application/merge-patch+json', timeout: 20000 });
        log('k8s', `调整 ${target} 副本数 → ${replicas}`, 'k8s');
        if (audit) audit.record({ ...auditCtx, action: 'scale-workload', target, targetKind: info.kind, namespace: ns, clusterId: cluster.id, result: 'success', message: `副本数 ${replicas}`, changes: [{ field: 'spec.replicas', from: null, to: replicas }] });
        return { ok: true, action, message: `已将 ${target} 副本数调整为 ${replicas}`, object };
      }
      if (action === 'restart') {
        if (!['Deployment', 'StatefulSet', 'DaemonSet'].includes(info.kind)) return fail(res, 400, `${info.kind} 不支持滚动重启`);
        const stamp = nowIso();
        const object = await client.request(buildPath(info, ns, name, ''), { method: 'PATCH', contentType: 'application/strategic-merge-patch+json', body: { spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': stamp } } } } }, timeout: 25000 });
        log('k8s', `滚动重启 ${target}`, 'k8s');
        if (audit) audit.record({ ...auditCtx, action: 'restart-workload', target, targetKind: info.kind, namespace: ns, clusterId: cluster.id, result: 'success', message: '滚动重启' });
        return { ok: true, action, message: `已触发 ${target} 滚动重启（restartedAt=${stamp}）`, object };
      }
      if (action === 'suspend') {
        if (info.kind !== 'CronJob') return fail(res, 400, '仅 CronJob 支持暂停/恢复');
        const object = await client.request(buildPath(info, ns, name, ''), { method: 'PATCH', body: { spec: { suspend: !!o.suspend } }, contentType: 'application/merge-patch+json', timeout: 20000 });
        log('k8s', `${o.suspend ? '暂停' : '恢复'} ${target}`, 'k8s');
        return { ok: true, action, message: `已${o.suspend ? '暂停' : '恢复'} ${target}`, object };
      }
      if (action === 'pause') {
        if (info.kind !== 'Deployment') return fail(res, 400, '仅 Deployment 支持暂停滚动更新');
        const object = await client.request(buildPath(info, ns, name, ''), { method: 'PATCH', body: { spec: { paused: !!o.paused } }, contentType: 'application/merge-patch+json', timeout: 20000 });
        log('k8s', `${o.paused ? '暂停' : '恢复'} ${target} 的滚动更新`, 'k8s');
        return { ok: true, action, message: `已${o.paused ? '暂停' : '恢复'} ${target} 滚动更新`, object };
      }
      if (action === 'revisions' || action === 'rollback') {
        if (info.kind !== 'Deployment') return fail(res, 400, '仅 Deployment 支持版本查看与回滚');
        const dep = await client.request(buildPath(info, ns, name, ''), { timeout: 20000 });
        const selector = labelPairs(dep.spec?.selector?.matchLabels);
        const rs = await client.request(`/apis/apps/v1/namespaces/${ns}/replicasets${selector ? `?labelSelector=${encodeURIComponent(selector)}&` : '?'}limit=80`, { timeout: 20000 });
        const revisions = (rs.items || []).map((r) => ({
          name: r.metadata?.name, revision: Number(r.metadata?.annotations?.['deployment.kubernetes.io/revision'] || 0),
          replicas: r.spec?.replicas || 0, ready: r.status?.readyReplicas || 0, images: (r.spec?.template?.spec?.containers || []).map((c) => c.image),
          cause: r.metadata?.annotations?.['kubernetes.io/change-cause'] || '', createdAt: r.metadata?.creationTimestamp, age: ageSeconds(r.metadata?.creationTimestamp)
        })).sort((a, b) => b.revision - a.revision);
        const currentRevision = Number(dep.metadata?.annotations?.['deployment.kubernetes.io/revision'] || revisions[0]?.revision || 0);
        if (action === 'revisions') return { ok: true, action, currentRevision, revisions };
        const chosen = o.revision ? revisions.find((r) => r.revision === Number(o.revision)) : revisions.filter((r) => r.revision < currentRevision)[0];
        if (!chosen) return fail(res, 400, `未找到目标版本。当前 revision=${currentRevision}，可用版本：${revisions.map((r) => r.revision).join(', ') || '无'}`);
        const rsObj = (rs.items || []).find((r) => r.metadata?.name === chosen.name);
        const template = JSON.parse(JSON.stringify(rsObj.spec.template));
        if (template.metadata) delete template.metadata.annotations?.['kubectl.kubernetes.io/restartedAt'];
        const object = await client.request(buildPath(info, ns, name, ''), {
          method: 'PATCH', contentType: 'application/strategic-merge-patch+json', timeout: 25000,
          body: { spec: { template }, metadata: { annotations: { 'kubernetes.io/change-cause': trim(o.cause, 200) || `观星平台回滚至 revision ${chosen.revision}` } } }
        });
        log('k8s', `回滚 ${target} → ${chosen.name}（revision ${chosen.revision}）`, 'k8s');
        return { ok: true, action, message: `已回滚 ${target} 到 revision ${chosen.revision}（${chosen.name}）`, currentRevision, revisions, object };
      }
      if (action === 'cordon' || action === 'uncordon') {
        if (info.kind !== 'Node') return fail(res, 400, '仅节点支持封锁 / 解除封锁');
        const object = await client.request(buildPath(info, '', name, ''), { method: 'PATCH', body: { spec: { unschedulable: action === 'cordon' } }, contentType: 'application/merge-patch+json', timeout: 20000 });
        log('k8s', `${action === 'cordon' ? '封锁' : '解除封锁'}节点 ${name}`, 'k8s');
        return { ok: true, action, message: `节点 ${name} 已${action === 'cordon' ? '封锁（不再调度新 Pod）' : '恢复调度'}`, object };
      }
      if (action === 'drain') {
        if (info.kind !== 'Node') return fail(res, 400, '仅节点支持驱逐');
        const pods = await client.request(`/api/v1/pods?fieldSelector=spec.nodeName%3D${encodeURIComponent(name)}&limit=3000`, { timeout: 30000 });
        const evicted = []; const skipped = []; const failed = [];
        for (const pod of pods.items || []) {
          const pn = pod.metadata?.name; const pns = pod.metadata?.namespace;
          const owner = (pod.metadata?.ownerReferences || [])[0];
          if (pod.status?.phase === 'Succeeded' || pod.status?.phase === 'Failed') { skipped.push({ pod: `${pns}/${pn}`, reason: '已结束（Succeeded/Failed）' }); continue; }
          if (pod.metadata?.annotations?.['kubernetes.io/config.mirror']) { skipped.push({ pod: `${pns}/${pn}`, reason: '静态镜像 Pod' }); continue; }
          if (owner?.kind === 'DaemonSet' && !o.force) { skipped.push({ pod: `${pns}/${pn}`, reason: 'DaemonSet 管理（未勾选强制）' }); continue; }
          if (!owner && !o.force) { skipped.push({ pod: `${pns}/${pn}`, reason: '无控制器管理，驱逐后不会重建' }); continue; }
          const grace = Math.max(0, Math.min(600, Number(o.graceSeconds ?? 30)));
          try {
            await client.request(`/api/v1/namespaces/${pns}/pods/${pn}/eviction`, { method: 'CREATE', body: { apiVersion: 'policy/v1', kind: 'Eviction', metadata: { name: pn, namespace: pns }, deleteOptions: { gracePeriodSeconds: grace } }, timeout: 25000 });
            evicted.push(`${pns}/${pn}`);
          } catch (e) {
            if (e.status === 404 || e.status === 403) {
              try { await client.request(`/api/v1/namespaces/${pns}/pods/${pn}`, { method: 'DELETE', body: { kind: 'DeleteOptions', apiVersion: 'v1', gracePeriodSeconds: grace }, timeout: 25000 }); evicted.push(`${pns}/${pn}（降级为直接删除）`); }
              catch (e2) { failed.push({ pod: `${pns}/${pn}`, error: trim(e2.message, 200) }); }
            } else failed.push({ pod: `${pns}/${pn}`, error: trim(e.message, 200) });
          }
        }
        log('k8s', `驱逐节点 ${name}：迁移 ${evicted.length}，跳过 ${skipped.length}，失败 ${failed.length}`, 'k8s');
        return { ok: failed.length === 0, action, message: `节点 ${name} 驱逐完成：迁移 ${evicted.length} 个 Pod，跳过 ${skipped.length} 个，失败 ${failed.length} 个`, evicted, skipped, failed };
      }
      if (action === 'label' || action === 'annotate') {
        const source = action === 'label' ? o.labels : o.annotations;
        if (!source || typeof source !== 'object' || !Object.keys(source).length) return fail(res, 400, `缺少 ${action} 内容`);
        const patch = {};
        for (const [k, v] of Object.entries(source)) {
          if (!/^[A-Za-z0-9]([-A-Za-z0-9./_]*[A-Za-z0-9])?$/.test(k)) return fail(res, 400, `键不合法：${k}`);
          patch[k] = v === null || v === '' ? null : String(v).slice(0, action === 'label' ? 200 : 4000);
        }
        const object = await client.request(buildPath(info, info.namespaced ? ns : '', name, ''), { method: 'PATCH', body: { metadata: { [action === 'label' ? 'labels' : 'annotations']: patch } }, contentType: 'application/merge-patch+json', timeout: 20000 });
        log('k8s', `更新 ${target} 的${action === 'label' ? '标签' : '注解'}（${Object.keys(patch).length} 项）`, 'k8s');
        return { ok: true, action, message: `已更新 ${target} 的${action === 'label' ? '标签' : '注解'}`, object };
      }
      if (action === 'image') {
        const image = trim(o.image, 500);
        if (!image) return fail(res, 400, '请填写完整镜像地址');
        const obj = await client.request(buildPath(info, info.namespaced ? ns : '', name, ''), { timeout: 20000 });
        const containers = obj.spec?.template?.spec?.containers || obj.spec?.containers || obj.spec?.jobTemplate?.spec?.template?.spec?.containers;
        if (!Array.isArray(containers) || !containers.length) return fail(res, 400, '该资源没有可修改的容器列表');
        const chosen = containers.find((c) => c.name === o.container) || containers[0];
        const previous = chosen.image;
        chosen.image = image;
        const object = await client.request(buildPath(info, info.namespaced ? ns : '', name, ''), { method: 'PUT', body: obj, timeout: 25000 });
        log('k8s', `变更 ${target} 容器 ${chosen.name} 镜像：${previous} → ${image}`, 'k8s');
        if (audit) audit.record({ ...auditCtx, action: 'update-image', target, targetKind: info.kind, namespace: ns, clusterId: cluster.id, result: 'success', message: `镜像 ${previous} → ${image}`, changes: [{ field: `container:${chosen.name}.image`, from: previous || '', to: image }] });
        return { ok: true, action, message: `已设置 ${chosen.name} 镜像为 ${image}（原 ${previous}）`, object };
      }
      if (action === 'create') {
        const body = o.object || (typeof o.yaml === 'string' ? yamlParse(o.yaml) : null);
        if (!body?.kind || !body?.apiVersion) return fail(res, 400, '缺少 apiVersion / kind');
        const i2 = resolveKind(map, body.kind);
        body.metadata = body.metadata || {};
        if (i2.namespaced && !body.metadata.namespace) body.metadata.namespace = ns;
        const object = await client.request(buildPath(i2, body.metadata.namespace, '', ''), { method: 'POST', body, timeout: 25000 });
        log('k8s', `创建 ${i2.kind} ${body.metadata.namespace || ''}/${body.metadata.name}`, 'k8s');
        return { ok: true, action, message: `已创建 ${i2.kind} ${body.metadata.name}`, object };
      }
      return fail(res, 400, `未实现的操作：${action}`);
    } catch (e) { return fail(res, e.status || 400, e.message); }
  });

  /* ---------- API 调试台 ---------- */
  on('POST', /^\/clusters\/([\w-]+)\/raw$/, async (req, res, url, m, { readBody, fail }) => {
    let client; try { client = clientOf(find(m[1])); } catch (e) { return fail(res, e.status || 400, e.message); }
    const o = await readBody(req);
    const rawPath = String(o.path || '').trim();
    if (!rawPath.startsWith('/') || rawPath.includes('..') || rawPath.includes('//')) return fail(res, 400, 'path 必须以单个 / 开头，且不能包含 .. 或 //');
    if (rawPath.includes('serviceaccounts') && rawPath.includes('/token')) return fail(res, 400, '禁止通过调试台签发 ServiceAccount Token');
    const method = String(o.method || 'GET').toUpperCase();
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return fail(res, 400, '不支持的 HTTP 方法');
    if (method !== 'GET') { try { needConfirm(o, '调试台写操作会直接改动集群，请勾选确认后重试'); } catch (e) { return fail(res, e.status, e.message); } }
    const allowedTypes = ['application/json', 'application/yaml', 'application/merge-patch+json', 'application/strategic-merge-patch+json', 'application/json-patch+json', 'application/apply-patch+yaml'];
    const contentType = o.contentType && allowedTypes.includes(o.contentType) ? o.contentType : 'application/json';
    try {
      const result = await client.request(rawPath, { method, body: o.body, contentType, raw: contentType === 'application/yaml', timeout: Math.min(60000, Math.max(2000, Number(o.timeout || 20000))) });
      log('k8s', `API 调试台 ${method} ${rawPath}`, 'k8s');
      if (typeof result === 'object' && result?.text !== undefined) return { ok: true, status: result.status, text: result.text };
      return { ok: true, status: 200, data: result };
    } catch (e) { return fail(res, e.status || 400, e.message); }
  });

  /* ---------- 进入容器终端：探测 shell + 领取一次性票据 ---------- */
  // 进入容器等价于在容器内执行任意命令，可以绕过「只读模式」修改文件系统，
  // 因此与写操作共用同一个开关。
  function execGuard(env) {
    if (env.K8S_ALLOW_MUTATIONS === '0') throw httpError('平台当前为只读模式（K8S_ALLOW_MUTATIONS=0），已进入容器终端的权限被阻止', 403);
  }
  on('GET', /^\/clusters\/([\w-]+)\/shells$/, async (req, res, url, m, { query, fail }) => {
    const cluster = find(m[1]);
    try { execGuard(env); } catch (e) { return fail(res, e.status, e.message); }
    let client; try { client = clientOf(cluster, query.get('context')); } catch (e) { return fail(res, e.status || 400, e.message); }
    const namespace = assertSegment(query.get('namespace') || cluster.namespace || 'default', '命名空间');
    const pod = assertSegment(query.get('pod'), 'Pod 名称');
    const container = assertSegment(query.get('container'), '容器名');
    const result = await probeShells(client, namespace, pod, container);
    return { namespace, pod, container, shells: result.shells, probed: result.probed, fallback: DEFAULT_SHELLS.slice(), tty: true };
  });

  /* ---------- 注入调试容器（ephemeral containers，K8s 1.23+） ---------- */
  on('POST', /^\/clusters\/([\w-]+)\/pods\/ephemeral$/, async (req, res, url, m, { readBody, fail }) => {
    let client; try { client = clientOf(find(m[1])); } catch (e) { return fail(res, e.status || 400, e.message); }
    const o = await readBody(req);
    try { execGuard(env); } catch (e) { return fail(res, e.status, e.message); }
    const namespace = assertSegment(o.namespace || 'default', '命名空间');
    const pod = assertSegment(o.pod, 'Pod 名称');
    const image = trim(o.image, 200);
    if (!image) return fail(res, 400, '请填写调试镜像');
    const containerName = trim(o.name, 60) || 'debugger';
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(containerName)) return fail(res, 400, '调试容器名称不合法');
    const command = Array.isArray(o.command) && o.command.length
      ? o.command.map((c) => String(c).slice(0, 200))
      : ['/bin/sh'];
    const target = Array.isArray(o.target) && o.target.length ? o.target : [];
    // 校验集群版本（ephemeral containers 需要 1.23+）
    // 注意：K8sClient.request 返回的是响应体本身（可能带 status/headers），兼容两种形态
    let version = '';
    try {
      const v = await client.request('/version', { timeout: 8000 });
      const raw = (v && (v.gitVersion || (v.body && v.body.gitVersion) || (typeof v === 'string' ? v : ''))) || '';
      version = String(raw).replace(/^v/, '').split('-')[0];
    } catch { /* 取不到版本时不阻断 */ }
    // 版本比较：主.次 >= 1.23（1.20 与 1.23 的 major 都是 1，需比较次版本号）
    const verMatch = /^(\d+)\.(\d+)/.exec(version);
    if (verMatch) {
      const major = Number(verMatch[1]);
      const minor = Number(verMatch[2]);
      const tooOld = major < 1 || (major === 1 && minor < 23);
      if (tooOld) return fail(res, 400, `集群版本 ${version} 过低，不支持临时容器（需 1.23+）`);
    }
    // 已存在同名调试容器则提示
    const podRaw = await client.request(`/api/v1/namespaces/${namespace}/pods/${pod}`, { timeout: 12000 }).catch(() => null);
    if (!podRaw) return fail(res, 404, '容器组不存在或无权访问');
    const podObj = (podRaw.body && podRaw.body.kind) ? podRaw.body : podRaw;
    const existing = (podObj.spec?.ephemeralContainers || []).find((c) => c.name === containerName);
    if (existing) return fail(res, 409, `容器组中已有同名调试容器「${containerName}」`);
    const ephemeral = {
      name: containerName,
      image,
      ...(target.length ? { targetContainerName: target[0] } : {}),
      ...(o.stdin !== false ? { stdin: true, stdinOnce: false } : {}),
      ...(o.tty ? { tty: true } : {}),
      ...(command.length ? { command } : {})
    };
    // 通过 ephemeralcontainers 子资源 PATCH 注入
    const patch = { spec: { ephemeralContainers: [ephemeral] } };
    try {
      const result = await client.request(`/api/v1/namespaces/${namespace}/pods/${pod}/ephemeralcontainers`, {
        method: 'PATCH', body: patch, contentType: 'application/strategic-merge-patch+json', timeout: 20000
      });
      log('k8s', `注入调试容器 ${namespace}/${pod} → ${containerName}（镜像 ${image}）`);
      return { ok: true, container: ephemeral, object: result };
    } catch (e) {
      const msg = String(e.message || '');
      if (/ephemeral container|Forbidden|not found|invalid/i.test(msg)) {
        return fail(res, e.status || 400, `注入调试容器失败：${msg}。请确认集群版本 ≥ 1.23 且当前账号具备 pods/ephemeralcontainers 权限。`);
      }
      return fail(res, e.status || 400, `注入调试容器失败：${msg}`);
    }
  });

  /** 列出 Pod 的调试容器（ephemeral containers） */
  on('GET', /^\/clusters\/([\w-]+)\/pods\/ephemeral$/, async (req, res, url, m, { query, fail }) => {
    let client; try { client = clientOf(find(m[1])); } catch (e) { return fail(res, e.status || 400, e.message); }
    const namespace = assertSegment(query.get('namespace') || 'default', '命名空间');
    const pod = assertSegment(query.get('pod'), 'Pod 名称');
    try {
      const raw = await client.request(`/api/v1/namespaces/${namespace}/pods/${pod}`, { timeout: 12000 });
      const obj = (raw && raw.body && raw.body.kind) ? raw.body : (raw || {});
      const list = (obj.spec && obj.spec.ephemeralContainers) || [];
      const statuses = (obj.status && obj.status.ephemeralContainerStatuses) || [];
      return {
        containers: list.map((c) => {
          const st = statuses.find((s) => s.name === c.name) || {};
          return {
            name: c.name, image: c.image, target: c.targetContainerName || '',
            command: c.command || [], state: st.state?.running ? 'Running' : st.state?.waiting?.reason || st.state?.terminated?.reason || 'Unknown',
            stateMessage: trim(st.state?.waiting?.message || st.state?.terminated?.message || '', 200),
            ready: !!st.ready, startedAt: st.state?.running?.startedAt || ''
          };
        })
      };
    } catch (e) { return fail(res, e.status || 502, `读取调试容器失败：${e.message}`); }
  });

  on('POST', /^\/clusters\/([\w-]+)\/exec-ticket$/, async (req, res, url, m, { readBody, fail }) => {
    const cluster = find(m[1]);
    try { execGuard(env); } catch (e) { return fail(res, e.status, e.message); }
    const o = await readBody(req);
    let client; try { client = clientOf(cluster, o.context); } catch (e) { return fail(res, e.status || 400, e.message); }
    try { return await issueExecTicket(cluster, o, client); } catch (e) { return fail(res, e.status || 400, e.message); }
  });

  /* ---------- Pod 文件管理（经 exec 执行容器内命令，读写走 base64 流） ---------- */
  const shq = (s) => `'` + String(s).replace(/'/g, `'\''`) + `'`;   // 单引号安全包裹
  /** 校验容器内绝对路径：必须以 / 开头，逐段归一化，不允许 .. 逃逸与控制字符。 */
  function safeContainerPath(raw) {
    const p = String(raw || '');
    if (!p.startsWith('/')) throw httpError('路径必须是容器内的绝对路径（以 / 开头）', 400);
    if (/[\x00-\x1f\x7f]/.test(p)) throw httpError('路径包含非法字符', 400);
    const parts = [];
    for (const seg of p.split('/')) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') { parts.pop(); continue; }
      parts.push(seg);
    }
    return '/' + parts.join('/');
  }

  on('GET', /^\/clusters\/([\w-]+)\/files$/, async (req, res, url, m, { query, fail }) => {
    const cluster = find(m[1]);
    let client; try { client = clientOf(cluster, query.get('context')); } catch (e) { return fail(res, e.status || 400, e.message); }
    const namespace = assertSegment(query.get('namespace') || cluster.namespace || 'default', '命名空间');
    const pod = assertSegment(query.get('pod'), 'Pod 名称');
    const container = assertSegment(query.get('container'), '容器名');
    let dir;
    try { dir = safeContainerPath(query.get('path') || '/'); } catch (e) { return fail(res, e.status, e.message); }
    // 列出目录项（-p 让目录带尾斜杠）；兼容 GNU ls 与 busybox ls
    const script = `ls -1ap ${shq(dir)} 2>/dev/null; exit 0`;
    const listing = await execCapture(client, namespace, pod, container, ['/bin/sh', '-c', script], { timeout: 15000 }).catch((e) => ({ error: e.message, stdout: Buffer.alloc(0), stderr: '' }));
    if (listing.error) return fail(res, 502, `容器内命令执行失败：${listing.error}`);
    if ((listing.stderr || '').includes('No such file') || (listing.stderr || '').includes('not found')) return fail(res, 404, `目录不存在：${dir}`);
    const names = String(listing.stdout).split('\n').map((s) => s.trim()).filter((s) => s && s !== './' && s !== '../');
    // 逐项 stat 取类型/大小/时间（busybox stat 支持 -c）
    const quoted = names.map((n) => shq(dir === '/' ? '/' + n : dir.replace(/\/$/, '') + '/' + n)).join(' ');
    const statScript = `for f in ${quoted}; do stat -c '%F|%s|%Y|%A|%n' "$f" 2>/dev/null || echo "unknown|0|0||$f"; done; exit 0`;
    const stats = await execCapture(client, namespace, pod, container, ['/bin/sh', '-c', statScript], { timeout: 25000 }).catch(() => null);
    const statMap = new Map();
    if (stats && stats.stdout) {
      for (const line of stats.stdout.toString('utf8').split('\n')) {
        const parts = line.split('|');
        if (parts.length < 5) continue;
        const kindStr = parts[0].toLowerCase();
        statMap.set(parts.slice(4).join('|').replace(/\/+$/, ''), {
          kind: kindStr.includes('directory') ? 'dir' : kindStr.includes('link') ? 'symlink' : kindStr.includes('regular') ? 'file' : 'other',
          size: Number(parts[1]) || 0,
          mtime: Number(parts[2]) ? Number(parts[2]) * 1000 : null,
          mode: parts[3] || ''
        });
      }
    }
    const rows = names.map((name) => {
      const isDir = name.endsWith('/');
      const bare = isDir ? name.slice(0, -1) : name;
      const fullPath = dir === '/' ? '/' + bare : dir.replace(/\/$/, '') + '/' + bare;
      const st = statMap.get(bare) || statMap.get(fullPath) || { kind: isDir ? 'dir' : 'file', size: 0, mtime: null, mode: '' };
      return { name: bare, path: fullPath, kind: isDir ? 'dir' : st.kind, size: st.size, mtime: st.mtime ? new Date(st.mtime).toISOString() : null, mode: st.mode };
    });
    rows.sort((a, b) => (a.kind === 'dir' ? 0 : 1) - (b.kind === 'dir' ? 0 : 1) || a.name.localeCompare(b.name));
    log('k8s', `浏览容器文件 ${namespace}/${pod}/${container}:${dir}（${rows.length} 项）`, 'k8s');
    return { namespace, pod, container, path: dir, entries: rows, total: rows.length };
  });

  /** 读文件：base64 传输（二进制安全）；download=1 时直接以附件返回。 */
  on('GET', /^\/clusters\/([\w-]+)\/files\/content$/, async (req, res, url, m, { query, fail }) => {
    const cluster = find(m[1]);
    let client; try { client = clientOf(cluster, query.get('context')); } catch (e) { return fail(res, e.status || 400, e.message); }
    const namespace = assertSegment(query.get('namespace') || cluster.namespace || 'default', '命名空间');
    const pod = assertSegment(query.get('pod'), 'Pod 名称');
    const container = assertSegment(query.get('container'), '容器名');
    let file;
    try { file = safeContainerPath(query.get('path')); } catch (e) { return fail(res, e.status, e.message); }
    const maxBytes = Math.min(16 * 1024 * 1024, Math.max(1024, Number(query.get('max') || 2 * 1024 * 1024)));
    const out = await execCapture(client, namespace, pod, container, ['/bin/sh', '-c', `base64 ${shq(file)} 2>/dev/null || base64 < ${shq(file)} || { cat ${shq(file)}; }`], { timeout: 30000, maxBytes: Math.ceil(maxBytes * 1.5) }).catch((e) => ({ error: e.message }));
    if (out.error) return fail(res, 502, `读取失败：${out.error}`);
    if (out.code !== 0) return fail(res, 404, trim((out.stderr || `容器返回退出码 ${out.code}`).slice(0, 200)) || '文件不存在或不可读');
    // base64 不可用时退回 cat 的原始字节；判定依据：内容是否为纯 base64 字符集
    let buf = out.stdout;
    const text = buf.toString('utf8');
    const compact = text.replace(/\s/g, '');
    if (compact.length > 8 && /^[A-Za-z0-9+/=]+$/.test(compact)) {
      try { const decoded = Buffer.from(compact, 'base64'); if (decoded.length) buf = decoded; } catch { /* 保留原文 */ }
    }
    let truncated = false;
    if (buf.length > maxBytes) { buf = buf.subarray(0, maxBytes); truncated = true; }
    log('k8s', `读取容器文件 ${namespace}/${pod}/${container}:${file}（${buf.length} 字节）`, 'k8s');
    if (query.get('download') === '1') {
      const name = file.split('/').pop() || 'file';
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, 'Cache-Control': 'no-store' });
      return res.end(buf);
    }
    return { namespace, pod, container, path: file, size: buf.length, truncated, encoding: 'base64', content: buf.toString('base64') };
  });

  /** 写文件：内容 base64 后经 stdin 泵入 `base64 -d > file`，避免任何 shell 转义问题。 */
  on('PUT', /^\/clusters\/([\w-]+)\/files\/content$/, async (req, res, url, m, { readBody, fail }) => {
    const cluster = find(m[1]);
    let client; try { client = clientOf(cluster); } catch (e) { return fail(res, e.status || 400, e.message); }
    try { if (!mutationsAllowed()) throw httpError('平台当前为只读模式（K8S_ALLOW_MUTATIONS=0），文件写入已被阻止', 403); } catch (e) { return fail(res, e.status, e.message); }
    const o = await readBody(req);
    if (o.confirm !== true) return fail(res, 409, '写入容器文件会改变容器状态，请确认后重试');
    let file;
    try { file = safeContainerPath(o.path); } catch (e) { return fail(res, e.status, e.message); }
    const content = Buffer.from(String(o.content || ''), 'base64');
    if (content.length > 32 * 1024 * 1024) return fail(res, 413, '单次写入上限 32MB（经 exec stdin 传输）');
    const namespace = assertSegment(o.namespace || cluster.namespace || 'default', '命名空间');
    const pod = assertSegment(o.pod, 'Pod 名称');
    const container = assertSegment(o.container, '容器名');
    const ok = await new Promise((resolve) => {
      let settled = false;
      let connRef = null;
      const finish = (v) => { if (settled) return; settled = true; clearTimeout(timer); if (connRef) { try { connRef.close(); } catch { /* 忽略 */ } } resolve(v); };
      const timer = setTimeout(() => finish(false), 60000);
      openExec(client, namespace, pod, container, ['/bin/sh', '-c', `base64 -d > ${shq(file)} 2>/dev/null || openssl base64 -d -A > ${shq(file)} || base64 -D > ${shq(file)}`], { tty: false }).then(({ conn, isBase64 }) => {
        connRef = conn;
        let pending = content;
        let stderrText = '';
        conn.on('data', (payload) => {
          const { channel, payload: body } = channelParse(payload, isBase64);
          if (channel === CHANNEL.STDERR) stderrText += body.toString('utf8');
        });
        conn.on('close', () => finish(stderrText ? false : true));
        conn.on('error', () => finish(false));
        // 分块泵入 base64 文本，最后发 EOF（Ctrl+D）
        const CHUNK = 16 * 1024;
        const pump = () => {
          while (pending.length) {
            const slice = pending.subarray(0, CHUNK); pending = pending.subarray(CHUNK);
            if (!conn.send(channelFrame(CHANNEL.STDIN, Buffer.from(slice.toString('base64'), 'utf8'), isBase64))) return finish(false);
          }
          conn.send(channelFrame(CHANNEL.STDIN, Buffer.from('\n', 'utf8'), isBase64));
          conn.send(channelFrame(CHANNEL.STDIN, Buffer.from('\x04', 'utf8'), isBase64));
        };
        pump();
      }).catch(() => finish(false));
    });
    if (!ok) return fail(res, 502, '写入失败：容器内缺少 base64/openssl 命令，或目标路径不可写');
    log('k8s', `写入容器文件 ${namespace}/${pod}/${container}:${file}（${content.length} 字节）`, 'k8s');
    return { ok: true, path: file, size: content.length };
  });

  /** 删除 / 建目录 / 重命名：白名单命令模板 + 单引号转义。 */
  on('POST', /^\/clusters\/([\w-]+)\/files\/op$/, async (req, res, url, m, { readBody, fail }) => {
    const cluster = find(m[1]);
    let client; try { client = clientOf(cluster); } catch (e) { return fail(res, e.status || 400, e.message); }
    try { if (!mutationsAllowed()) throw httpError('平台当前为只读模式（K8S_ALLOW_MUTATIONS=0），文件操作已被阻止', 403); } catch (e) { return fail(res, e.status, e.message); }
    const o = await readBody(req);
    if (o.confirm !== true) return fail(res, 409, '该操作会改变容器文件系统，请确认后重试');
    const namespace = assertSegment(o.namespace || cluster.namespace || 'default', '命名空间');
    const pod = assertSegment(o.pod, 'Pod 名称');
    const container = assertSegment(o.container, '容器名');
    let target; let dest;
    try { target = safeContainerPath(o.path); if (o.dest !== undefined && o.dest !== '') dest = safeContainerPath(o.dest); } catch (e) { return fail(res, e.status, e.message); }
    let script;
    const op = String(o.op || '');
    if (op === 'delete') script = `rm -rf ${shq(target)}`;
    else if (op === 'delete-file') script = `rm -f ${shq(target)}`;
    else if (op === 'mkdir') script = `mkdir -p ${shq(target)}`;
    else if (op === 'rename') { if (!dest) return fail(res, 400, '重命名需要 dest 目标路径'); script = `mv ${shq(target)} ${shq(dest)}`; }
    else return fail(res, 400, `不支持的操作：${op}（可选 delete / delete-file / mkdir / rename）`);
    const out = await execCapture(client, namespace, pod, container, ['/bin/sh', '-c', `${script}; echo "EXIT:$?"`], { timeout: 15000 }).catch((e) => ({ error: e.message }));
    if (out.error) return fail(res, 502, `执行失败：${out.error}`);
    const exitMatch = /EXIT:(\d+)/.exec(out.stdout.toString('utf8'));
    const code = exitMatch ? Number(exitMatch[1]) : (out.code || 0);
    if (code !== 0) return fail(res, 400, trim((out.stderr || `容器返回退出码 ${code}`).slice(0, 200)) || '操作失败');
    log('k8s', `容器文件操作 ${op} ${namespace}/${pod}/${container}:${target}${dest ? ' → ' + dest : ''}`, 'k8s');
    return { ok: true, op, path: target, dest: dest || undefined };
  });

  /* --------------------------- 进入容器终端（exec） --------------------------- */
  const EXEC_TTL = 60000;            // 一次性票据有效期
  const EXEC_IDLE_MS = 30 * 60000;   // 空闲断开
  const EXEC_MAX_PER_CLUSTER = 8;    // 每集群并发上限
  const execTickets = new Map();     // token -> {clusterId, namespace, pod, container, command, tty, createdAt}
  const execSessions = [];           // 活跃会话，用于统一回收

  const SHELL_CANDIDATES = [
    ['/bin/bash', 'bash'], ['/bin/sh', 'sh'], ['/bin/zsh', 'zsh'], ['/bin/dash', 'dash'],
    ['/busybox', 'busybox sh'], ['/bin/ash', 'ash'], ['/bin/tcsh', 'tcsh'], ['/bin/csh', 'csh'], ['/bin/ksh', 'ksh']
  ];
  const DEFAULT_SHELLS = ['/bin/sh', '/bin/bash'];

  /** 打开一条到集群的上行 exec 通道。 */
  async function openExec(client, namespace, pod, container, command, { tty = true, cols = 100, rows = 28 } = {}) {
    const parts = [`container=${encodeURIComponent(assertSegment(container, '容器名'))}`, `stdin=true`, `stdout=true`, `stderr=true`];
    if (tty) parts.push('tty=true');
    for (const c of command) parts.push(`command=${encodeURIComponent(c)}`);
    const { conn, protocol } = await client.upgrade(`/api/v1/namespaces/${assertSegment(namespace, '命名空间')}/pods/${assertSegment(pod, 'Pod 名称')}/exec?${parts.join('&')}`, ['v4.channel.k8s.io', BASE64_PROTOCOL]);
    const isBase64 = protocol === BASE64_PROTOCOL;
    if (tty) { try { conn.send(resizeFrame(cols, rows, isBase64)); } catch { /* 忽略 */ } }
    return { conn, protocol, isBase64 };
  }

  /** 探测容器里可用的 shell（只读取文件系统，不改动任何东西）。 */
  async function probeShells(client, namespace, pod, container) {
    log('k8s', `探测容器可用 shell ${namespace}/${pod}/${container}`, 'k8s');
    const script = SHELL_CANDIDATES.map(([bin]) => `[ -x ${bin} ] && printf '%s\\n' ${bin}`).join('; ');
    const res = await execCapture(client, namespace, pod, container, ['/bin/sh', '-c', script], { timeout: 6000 }).catch(() => null);
    if (!res) return { shells: DEFAULT_SHELLS.slice(), probed: false };
    const found = String(res.stdout).split('\n').map((s) => s.trim()).filter((s) => /^\/[A-Za-z0-9._/-]+$/.test(s));
    const ordered = SHELL_CANDIDATES.map(([bin]) => bin).filter((bin) => found.includes(bin));
    return { shells: ordered.length ? ordered : DEFAULT_SHELLS.slice(), probed: true };
  }

  /**
   * 执行一条命令并完整收集 stdout / stderr / 退出码（无 tty，二进制安全）。
   * 返回 { stdout:Buffer, stderr:string, code:number|null, reason:string }。
   * 这是 shell 探测、文件浏览与上传下载共用的底座。
   */
  function execCapture(client, namespace, pod, container, command, { timeout = 20000, maxBytes = 64 * 1024 * 1024 } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); try { conn.close(); } catch { /* 忽略 */ } fn(v); };
      const timer = setTimeout(() => finish(reject, new Error(`命令执行超时（${timeout}ms）`)), timeout);
      openExec(client, namespace, pod, container, command, { tty: false }).then(({ conn, isBase64 }) => {
        const stdout = []; let stdoutLen = 0;
        const stderr = [];
        let errStatus = null;
        conn.on('data', (payload) => {
          const { channel, payload: body } = channelParse(payload, isBase64);
          if (channel === CHANNEL.STDOUT) {
            stdout.push(body); stdoutLen += body.length;
            if (stdoutLen > maxBytes) finish(reject, new Error(`输出超过 ${Math.round(maxBytes / 1048576)}MB 上限，已中止`));
          } else if (channel === CHANNEL.STDERR) stderr.push(body);
          else if (channel === CHANNEL.ERROR) {
            try { errStatus = JSON.parse(body.toString('utf8')); } catch { errStatus = { message: body.toString('utf8') }; }
          }
        });
        conn.on('close', () => {
          const status = errStatus || {};
          const code = typeof status.code === 'number' ? status.code : (status.reason === 'NonZeroExitCode' ? 1 : 0);
          finish(resolve, { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString('utf8'), code, reason: status.reason || '' });
        });
        conn.on('error', (e) => finish(reject, e));
      }).catch((e) => finish(reject, e));
    });
  }

  function issueExecTicket(cluster, o, client) {
    const token = crypto.randomBytes(24).toString('hex');
    // 票据里带上浏览器实测的窗口尺寸，pty 一建立就是正确大小，避免首屏错乱换行。
    const cols = Math.max(20, Math.min(500, Number(o.cols) || 100));
    const rows = Math.max(8, Math.min(200, Number(o.rows) || 28));
    const shell = String(o.shell || '/bin/sh').trim();
    const candidate = SHELL_CANDIDATES.find(([path]) => path === shell);
    if (!candidate) throw httpError(`不允许的 shell：${shell}（仅支持 ${SHELL_CANDIDATES.map(([p]) => p).join(' / ')}）`, 400);

    // 节点模式：创建一次性调试 Pod（特权容器挂载宿主机根目录），进入后 chroot 到宿主机。
    if (o.node) {
      const nodeName = assertSegment(o.node, '节点名称');
      execTickets.set(token, { clusterId: cluster.id, type: 'node', nodeName, namespace: '', pod: '', container: '', shell, command: [], tty: o.tty !== false, cols, rows, createdAt: Date.now(), ready: null });
      const ready = ensureNodeDebugPod(client, cluster, nodeName, shell);
      ready.catch(() => { }); // 票据可能无人使用；拒绝留待 upgrade 时处理，避免未处理拒绝导致进程退出
      execTickets.get(token).ready = ready;
      if (execTickets.size > 200) {
        for (const [key, value] of execTickets) if (Date.now() - value.createdAt > EXEC_TTL) execTickets.delete(key);
      }
      return { token, type: 'node', nodeName, clusterId: cluster.id, namespace: '', pod: '', container: '', shell, command: [], tty: o.tty !== false, cols, rows, createdAt: Date.now() };
    }

    const pod = assertSegment(o.pod, 'Pod 名称');
    const namespace = assertSegment(o.namespace || cluster.namespace || 'default', '命名空间');
    const container = assertSegment(o.container || '', '容器名');
    const command = candidate[0] === '/busybox' ? ['/busybox', 'sh'] : [candidate[0]];
    execTickets.set(token, { clusterId: cluster.id, namespace, pod, container, command, tty: o.tty !== false, cols, rows, createdAt: Date.now() });
    if (execTickets.size > 200) {
      for (const [key, value] of execTickets) if (Date.now() - value.createdAt > EXEC_TTL) execTickets.delete(key);
    }
    return { token, command: command.join(' '), shell, namespace, pod, container, cols, rows };
  }

  /* -------- 节点调试 Pod（kubectl debug node/<name> 的等价实现） -------- */
  const NODE_DEBUG_LABEL = 'app';
  const NODE_DEBUG_VALUE = 'guanxing-node-debug';
  function nodeDebugName(nodeName) {
    const safe = nodeName.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40).replace(/^-+|-+$/g, '') || 'node';
    return `gx-node-debug-${safe}-${crypto.randomBytes(3).toString('hex')}`;
  }
  /** 清理孤儿调试 Pod：平台创建但超过 2 小时仍存在的。 */
  async function sweepNodeDebugPods(client) {
    try {
      const ns = process.env.K8S_NODE_DEBUG_NAMESPACE || 'default';
      const doc = await client.request(`/api/v1/namespaces/${ns}/pods?labelSelector=${encodeURIComponent('app=guanxing-node-debug')}`, { timeout: 10000 }).catch(() => null);
      for (const pod of (doc && doc.items) || []) {
        const created = Date.parse(pod.metadata?.creationTimestamp || '') || 0;
        if (Date.now() - created > 2 * 3600 * 1000) {
          await client.request(`/api/v1/namespaces/${ns}/pods/${pod.metadata.name}`, { method: 'DELETE', body: { kind: 'DeleteOptions', apiVersion: 'v1', gracePeriodSeconds: 0 }, timeout: 10000 }).catch(() => { });
        }
      }
    } catch { /* 清理失败不影响主流程 */ }
  }
  /** 创建（或复用）节点的调试 Pod 并等待其 Running。返回 {name, namespace}。 */
  async function ensureNodeDebugPod(client, cluster, nodeName, shell) {
    const namespace = process.env.K8S_NODE_DEBUG_NAMESPACE || cluster.namespace || 'default';
    const image = process.env.K8S_NODE_DEBUG_IMAGE || 'busybox:1.36';
    await sweepNodeDebugPods(client);
    const name = nodeDebugName(nodeName);
    const manifest = {
      apiVersion: 'v1', kind: 'Pod',
      metadata: { name, namespace, labels: { [NODE_DEBUG_LABEL]: NODE_DEBUG_VALUE, node: nodeName }, annotations: { 'guanxing.io/purpose': 'node-terminal', 'guanxing.io/created-by': '观星运维平台' } },
      spec: {
        restartPolicy: 'Never', nodeName, hostPID: true, hostNetwork: true,
        tolerations: [{ operator: 'Exists' }],
        containers: [{
          name: 'debug', image,
          command: ['/bin/sh', '-c', 'sleep 7200'],
          securityContext: { privileged: true },
          volumeMounts: [{ name: 'host-root', mountPath: '/host' }]
        }],
        volumes: [{ name: 'host-root', hostPath: { path: '/', type: 'Directory' } }]
      }
    };
    await client.request(`/api/v1/namespaces/${namespace}/pods`, { method: 'POST', body: manifest, timeout: 20000 });
    // 等待容器进入 Running（最长 60 秒；拉镜像可能较慢）
    const deadline = Date.now() + 60000;
    let lastPhase = '';
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1500));
      const pod = await client.request(`/api/v1/namespaces/${namespace}/pods/${name}`, { timeout: 10000 }).catch(() => null);
      if (!pod) continue;
      lastPhase = pod.status?.phase || '';
      const running = (pod.status?.containerStatuses || []).some((c) => c.state?.running);
      if (running) return { name, namespace, image, created: true };
      if (pod.status?.phase === 'Failed') {
        const reason = pod.status?.containerStatuses?.[0]?.state?.waiting?.reason || pod.status?.reason || '启动失败';
        throw httpError(`调试 Pod 启动失败（${reason}）。常见原因：节点无法拉取镜像 ${image}，可在服务端设置 K8S_NODE_DEBUG_IMAGE 指定节点可达的镜像。`, 502);
      }
    }
    throw httpError(`调试 Pod 未能在 60 秒内进入 Running（当前状态 ${lastPhase || '未知'}）。可在服务端设置 K8S_NODE_DEBUG_IMAGE 指定节点可拉取的镜像。`, 504);
  }
  /** 删除节点调试 Pod（会话结束时调用；失败静默，另有孤儿清扫兜底）。 */
  function deleteNodeDebugPod(client, namespace, name) {
    return client.request(`/api/v1/namespaces/${namespace}/pods/${name}`, { method: 'DELETE', body: { kind: 'DeleteOptions', apiVersion: 'v1', gracePeriodSeconds: 0 }, timeout: 10000 }).catch(() => { });
  }

  function consumeTicket(token) {
    const record = execTickets.get(String(token || ''));
    if (!record) return null;
    execTickets.delete(String(token)); // 一次性
    if (Date.now() - record.createdAt > EXEC_TTL) return null;
    return record;
  }

  /**
   * 处理 /api/k8s/exec 的 WebSocket 升级。
   * 鉴权：必须已通过平台会话（cookie / 演示模式），且携带一次性票据。
   * @returns {Promise<boolean>} 是否消费了该升级请求
   */
  async function handleExecUpgrade(req, socket, ctx) {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/api/k8s/exec') return false;
    if (!ctx.authorized(req)) { console.error('[exec-ws] 拒绝：未登录'); wsReject(socket, 401, 'Unauthorized'); return true; }
    const record = consumeTicket(url.searchParams.get('t'));
    if (!record) { console.error('[exec-ws] 拒绝：票据无效或已过期'); wsReject(socket, 403, 'Forbidden'); return true; }
    // 票据签发时已校验只读开关；此处再挡一次，防止开关在拿到票据后被切换。
    if (!mutationsAllowed()) { console.error('[exec-ws] 拒绝：只读模式'); wsReject(socket, 403, 'Forbidden'); return true; }
    const cluster = clusters.find((c) => c.id === record.clusterId);
    if (!cluster) { wsReject(socket, 404, 'Not Found'); return true; }

    let client;
    try { client = clientOf(cluster); } catch (e) { wsReject(socket, e.status === 403 ? 403 : 400, 'Bad Request'); return true; }
    const active = execSessions.filter((s) => s.clusterId === cluster.id).length;
    if (active >= EXEC_MAX_PER_CLUSTER) { wsReject(socket, 429, 'Too Many Requests'); return true; }

    const browser = wsAccept(req, socket, ['v4.channel.k8s.io', BASE64_PROTOCOL]);
    if (!browser) return true;
    const label = record.type === 'node' ? `节点 ${record.nodeName}` : `${record.namespace}/${record.pod}/${record.container}`;
    if (record.type !== 'node') log('k8s', `进入容器终端 ${label}（${record.command.join(' ')}）`, 'k8s');

    let upstream = null;
    let closed = false;
    let idle = null;
    let heartbeat = null;
    const teardown = (notice) => {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      if (idle) clearTimeout(idle);
      const index = execSessions.findIndex((s) => s.socket === socket);
      if (index >= 0) execSessions.splice(index, 1);
      if (notice) { try { browser.send(Buffer.from(notice, 'utf8')); } catch { /* 忽略 */ } }
      try { browser.close(); } catch { /* 忽略 */ }
      if (upstream) { try { upstream.close(); } catch { /* 忽略 */ } }
      if (record.cleanup) { try { record.cleanup(); } catch { /* 忽略 */ } }
      try { socket.destroy(); } catch { /* 忽略 */ }
    };
    const touch = () => { if (idle) clearTimeout(idle); idle = setTimeout(() => teardown('\r\n\x1b[33m[因空闲超时已断开，请重新进入]\x1b[0m\r\n'), EXEC_IDLE_MS); };

    execSessions.push({ clusterId: cluster.id, label, socket, teardown });
    touch();
    heartbeat = setInterval(() => { try { browser.ping(); } catch { /* 忽略 */ } }, 30000);

    browser.on('data', async (payload) => {
      touch();
      if (!upstream) return;
      const { channel, payload: body } = channelParse(payload, false);
      if (channel === CHANNEL.STDIN) { try { upstream.send(channelFrame(CHANNEL.STDIN, body, upstream.isBase64)); } catch { /* 忽略 */ } return; }
      if (channel === CHANNEL.RESIZE) {
        // 兼容大写（client-go TermSizeMessage）与小写两种字段名
        try {
          const size = JSON.parse(body.toString('utf8'));
          const cols = size.Cols || size.cols || 0;
          const rows = size.Rows || size.rows || 0;
          if (cols && rows) upstream.send(resizeFrame(cols, rows, upstream.isBase64));
        } catch { /* 忽略 */ }
        return;
      }
    });
    browser.on('close', () => teardown());
    browser.on('error', () => teardown());

    try {
      // 节点模式：先等待调试 Pod 就绪，exec 进调试容器后 chroot 到宿主机根目录。
      if (record.type === 'node') {
        const info = await record.ready;
        if (closed) { await deleteNodeDebugPod(client, info.namespace, info.name); return true; }
        const chrootShell = `chroot /host ${record.shell} || chroot /host /bin/sh`;
        record.namespace = info.namespace; record.pod = info.name; record.container = 'debug';
        record.command = ['/bin/sh', '-c', chrootShell];
        record.cleanup = () => deleteNodeDebugPod(client, info.namespace, info.name);
        log('k8s', `进入节点终端 ${record.nodeName}（调试 Pod ${info.name}，镜像 ${info.image}，chroot /host）`, 'k8s');
      }
      const opened = await openExec(client, record.namespace, record.pod, record.container, record.command, { tty: record.tty, cols: record.cols || 100, rows: record.rows || 28 });
      if (closed) { try { opened.conn.close(); } catch { /* 忽略 */ } if (record.cleanup) record.cleanup(); return true; }
      upstream = opened.conn;
      upstream.isBase64 = opened.isBase64;
      upstream.on('data', (raw) => {
        touch();
        const { channel, payload: body } = channelParse(raw, opened.isBase64);
        if (channel === CHANNEL.STDOUT || channel === CHANNEL.STDERR) { try { browser.send(body); } catch { /* 忽略 */ } return; }
        if (channel === CHANNEL.ERROR) {
          let message = '';
          try { const status = JSON.parse(body.toString()); message = status.message || status.reason || ''; } catch { message = body.toString(); }
          teardown(`\r\n\x1b[31m[集群结束会话：${message || '命令已退出'}]\x1b[0m\r\n`);
          return;
        }
      });
      upstream.on('close', (code) => teardown(`\r\n\x1b[33m[连接已关闭 code=${code}]\x1b[0m\r\n`));
      upstream.on('error', (e) => teardown(`\r\n\x1b[31m[集群连接错误：${(e && e.message || '未知').replace(/\x1b\[[0-9;]*m/g, '').slice(0, 200)}]\x1b[0m\r\n`));
    } catch (e) {
      if (record.cleanup) record.cleanup();
      teardown(`\r\n\x1b[31m[无法进入容器：${(e.message || '未知错误').slice(0, 300)}]\x1b[0m\r\n`);
    }
    return true;
  };

  /* --------------------------- 入口 --------------------------- */
  const handle = async function handleK8s(req, res, url, ctx) {
    const sub = url.pathname.replace(/^\/api\/k8s/, '') || '/';
    for (const route of routes) {
      if (route.method !== req.method) continue;
      const m = sub.match(route.pattern);
      if (!m) continue;
      try {
        const out = await route.handler(req, res, url, m, Object.assign({}, ctx, { query: url.searchParams }));
        // 路由内部可能已自行应答（例如校验失败时直接 fail），此处不能重复写入。
        if (!res.headersSent && !res.writableEnded) ctx.send(res, 200, out === undefined ? { ok: true } : out);
      } catch (e) {
        console.error('[K8S]', req.method, sub, e.message);
        if (!res.headersSent && !res.writableEnded) ctx.fail(res, e.status || 400, e.message || '容器服务接口异常');
      }
      return true;
    }
    return false;
  };
  handle.count = () => clusters.length;
  handle.list = () => clusters.map((c) => ({ ...c }));
  handle.mutationsAllowed = mutationsAllowed;
  handle.cache = cache;
  handle.credentialFile = CLUSTER_FILE;
  handle.upgrade = handleExecUpgrade;
  handle.closeAllExec = () => { for (const s of execSessions.slice()) { try { s.teardown(); } catch { /* 忽略 */ } } };
  return handle;
}

module.exports = { createK8sRouter, parseQuantity, cpuMillis, memBytes, fmtMem, fmtCpu, podPhase, nodeStatus, nodeRoles, workloadReady, workloadAbnormal, requestsOf, flattenEvents, ageSeconds, yamlParse, yamlStringify, kubeconfigSummary, resolveKind, buildPath, pct };
