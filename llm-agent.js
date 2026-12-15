'use strict';
/**
 * llm-agent.js — 运维 Agent：让大模型通过工具调用真正操作系统
 *
 * 工作方式（ReAct + Function Calling）：
 *   1. 用户在「观星 AI 运维」勾选 Agent 执行模式提问
 *   2. 服务端带 tools 定义调用大模型，模型决定调用哪个工具
 *   3. 执行工具（查服务器/告警/巡检/备份，或在 Agent 节点 / SSH 主机上执行命令）
 *   4. 把工具结果回传给模型，循环直到模型给出最终回答（上限 8 轮、总时长 120s）
 *
 * 安全约束：
 *   - 危险命令黑名单（rm -rf /、mkfs、shutdown 等）拒绝执行
 *   - 每次命令执行写审计日志（actor、命令内容截断）
 *   - Agent 节点必须在线；SSH 主机必须有凭据
 *   - 所有工具输出截断，防止上下文膨胀
 */
const { chatMessage, sanitize: llmSanitize } = require('./llm.js');

/** 危险命令黑名单（与 /api/agents/task 一致） */
const BLOCKED = /\b(rm\s+-rf\s+\/|mkfs|dd\s+if=|shutdown|reboot|halt|poweroff|:\(\)\s*\{)/i;

const MAX_ROUNDS = 24;
const DEADLINE_MS = 300000;
const TOOL_RESULT_LIMIT = 600;

function truncate(v, n = TOOL_RESULT_LIMIT) {
  let s;
  try { s = typeof v === 'string' ? v : JSON.stringify(v); } catch { s = String(v); }
  return s.length > n ? s.slice(0, n) + `…（已截断，共 ${s.length} 字符）` : s;
}

/** 工具定义（OpenAI function calling 格式） */
const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_servers',
      description: '列出平台已登记的服务器清单，含在线状态、CPU、内存、磁盘占用。需要了解主机资产、排查离线或高负载时调用。',
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['', 'online', 'offline'], description: '可选，按在线状态过滤' }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_server',
      description: '按名称或 IP 查询单台服务器的详细信息。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '服务器名称或 IP，如 LAPTOP-9D93B0HV 或 192.168.56.1' }
        },
        required: ['name'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_alerts',
      description: '列出平台告警。默认列出待处理告警，可按状态过滤。',
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['open', 'acknowledged', 'resolved', 'all'], description: '告警状态过滤，默认 open' }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'acknowledge_alert',
      description: '确认（acknowledge）一条告警，表示已知晓并开始处理。按告警 id 或标题定位。',
      parameters: {
        type: 'object',
        properties: {
          alert_id: { type: 'string', description: '告警 ID（来自 list_alerts 结果）' },
          title: { type: 'string', description: '告警标题（与 alert_id 二选一，按标题模糊匹配）' }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'resolve_alert',
      description: '恢复（resolve）一条告警，表示故障已排除。按告警 id 或标题定位。',
      parameters: {
        type: 'object',
        properties: {
          alert_id: { type: 'string', description: '告警 ID' },
          title: { type: 'string', description: '告警标题（二选一）' }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_inspection',
      description: '触发一次平台巡检（基于 Agent 心跳与资源阈值），返回生成的风险清单。排查离线节点、高负载、磁盘风险时调用。',
      parameters: { type: 'object', properties: {}, additionalProperties: false }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_monitors',
      description: '列出服务监控（HTTP 拨测）配置及其状态。',
      parameters: { type: 'object', properties: {}, additionalProperties: false }
    }
  },
  {
    type: 'function',
    function: {
      name: 'check_monitor',
      description: '对指定服务监控立即执行一次拨测。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '监控名称或 URL' }
        },
        required: ['name'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_backup',
      description: '创建一个平台配置快照（备份），用于恢复配置。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '可选，备份名称' }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'agent_exec',
      description: '在已接入并在线的 Agent 节点上执行一条 shell 命令（走 Agent 通道）。需要检查主机状态、看日志、排查服务时调用。命令会被安全策略检查。',
      parameters: {
        type: 'object',
        properties: {
          agent_id: { type: 'string', description: 'Agent 节点 ID（来自 list_servers 中服务器的 agentId）' },
          command: { type: 'string', description: '要执行的 shell 命令，尽量一条命令完成一件事' }
        },
        required: ['agent_id', 'command'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ssh_exec',
      description: '在配置了 SSH 凭据的服务器上执行一条 shell 命令（走系统 ssh）。需要主机配置了 SSH 私钥或密码。',
      parameters: {
        type: 'object',
        properties: {
          server: { type: 'string', description: '服务器名称或 IP' },
          command: { type: 'string', description: '要执行的 shell 命令' }
        },
        required: ['server', 'command'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'agent_kuboard_list',
      description: '列出某 Agent 节点上的 kuboard 资源（容器、工作负载等）。需要了解节点上的容器资源时调用。',
      parameters: {
        type: 'object',
        properties: {
          agent_id: { type: 'string', description: 'Agent 节点 ID' }
        },
        required: ['agent_id'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'call_api',
      description: '调用平台任意 HTTP API，覆盖平台全部功能：K8S 集群/节点/工作负载/容器组/服务与路由/存储/配置与密钥/事件/自定义资源/清单部署、Helm 应用市场、镜像仓库、采集数据源、变更审批、审计日志、用户与角色、告警规则、监控模板、备份、日志导出等。路径以 /api/ 开头，query 可直接拼在 path 里。不确定路径时先调用 platform_api_catalog 查询可用接口与参数。K8S 写操作必须在 body 里带 confirm:true。通过进程内调用执行，沿用当前登录用户的权限，所有写操作自动记录审计。',
      parameters: {
        type: 'object',
        properties: {
          method: { type: 'string', enum: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'], description: 'HTTP 方法' },
          path: { type: 'string', description: 'API 路径，以 /api/ 开头' },
          body: { type: 'object', description: '请求体（JSON 对象，可选）' },
          summary_fields: { type: 'array', items: { type: 'string' }, description: '可选，只返回结果的这些顶层字段以减少输出' }
        },
        required: ['method', 'path'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'platform_api_catalog',
      description: '查询平台 API 目录：返回可供 call_api 调用的接口、用途和参数说明。第一次操作不熟悉的模块前先调用一次；传入 module 可只看某个模块（k8s/registry/helm/collect/rbac/audit/ssh/agents/servers/monitors/alerts/backups/settings/change-plans/llm/diagnostics）。',
      parameters: {
        type: 'object',
        properties: {
          module: { type: 'string', description: '可选，模块名过滤' }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_skills',
      description: '检索历史沉淀的运维技能（技能记忆库）。任务涉及重复性运维流程时（如磁盘排查、离线排查、告警处置、K8S 发布流程）先检索，命中则直接复用其中的步骤，不必重新摸索。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要检索的场景描述，通常就是用户问题的关键词' },
          limit: { type: 'number', description: '返回条数，默认 3' }
        },
        required: ['query'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'save_skill',
      description: '把本次成功的运维流程保存为技能，供以后复用。步骤取自本次已执行的工具调用；关键词请用中文或英文的运维术语（如 磁盘、清理、离线、重启），便于下次检索命中。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '技能名称，简洁明确（如「MySQL 慢查询排查」）' },
          description: { type: 'string', description: '何时使用这个技能' },
          keywords: { type: 'array', items: { type: 'string' }, description: '检索关键词列表' },
          steps: { type: 'array', items: { type: 'object' }, description: '步骤列表，形如 [{tool:"agent_exec",args:{command:"df -h"}}]；可省略则自动取本次执行轨迹' }
        },
        required: ['name'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'update_skill',
      description: '更新已有技能（名称/描述/关键词/步骤/启用状态）。检索到技能但发现步骤需要改进时使用。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '技能 ID' },
          name: { type: 'string', description: '新名称' },
          description: { type: 'string', description: '新描述' },
          keywords: { type: 'array', items: { type: 'string' }, description: '新关键词列表' },
          steps: { type: 'array', items: { type: 'object' }, description: '新步骤列表' },
          enabled: { type: 'boolean', description: '启用/停用' }
        },
        required: ['id'],
        additionalProperties: false
      }
    }
  }
];

/* ---------------------- 平台 API 目录（供模型发现接口；路径均与 server.js / 各路由真实实现核对） ---------------------- */
const API_CATALOG = [
  { module: 'servers', method: 'GET', path: '/api/state', desc: '平台全量状态（servers/alerts/monitors/templates/rules/inspections/backups/logs/metrics）' },
  { module: 'servers', method: 'GET', path: '/api/dashboard', desc: '仪表盘汇总（在线数、告警分布、高负载主机、最近事件）' },
  { module: 'servers', method: 'POST', path: '/api/servers', desc: '添加服务器', body: { name: '主机名(必填)', ip: 'IP(必填，不可重复)', group: '分组', type: '类型', os: '系统', templateId: '监控模板ID', collect: { mode: 'ssh|grafana|zabbix', enabled: true } } },
  { module: 'servers', method: 'PATCH', path: '/api/servers/:id', desc: '编辑服务器', body: { name: '', ip: '', group: '', os: '', type: '', templateId: '', status: 'online|offline(手工标记)', collect: {} } },
  { module: 'servers', method: 'DELETE', path: '/api/servers/:id', desc: '删除服务器' },
  { module: 'servers', method: 'GET', path: '/api/reports/export', desc: '导出服务器清单 CSV' },
  { module: 'monitors', method: 'POST', path: '/api/monitors', desc: '新增服务监控（HTTP 拨测）', body: { name: '名称', url: 'http(s) 地址（默认不允许私网地址）', interval: '间隔秒 30~3600', expectedStatus: '期望状态码', enabled: true, serverId: '关联服务器' } },
  { module: 'monitors', method: 'PATCH', path: '/api/monitors/:id', desc: '编辑监控', body: { name: '', url: '', interval: 60, expectedStatus: 200, enabled: true, serverId: '' } },
  { module: 'monitors', method: 'POST', path: '/api/monitors/:id/check', desc: '立即拨测一次' },
  { module: 'monitors', method: 'DELETE', path: '/api/monitors/:id', desc: '删除监控' },
  { module: 'monitors', method: 'GET', path: '/api/state', desc: '查看监控列表（取结果里的 monitors 字段；平台没有单独的列表接口）' },
  { module: 'alerts', method: 'POST', path: '/api/alerts', desc: '人工创建告警', body: { title: '标题', message: '详情', serverId: '关联服务器', level: 'warning|critical' } },
  { module: 'alerts', method: 'PATCH', path: '/api/alerts/:id', desc: '更新告警状态', body: { status: 'open|acknowledged|resolved' } },
  { module: 'alerts', method: 'GET', path: '/api/state', desc: '查看告警列表（取结果里的 alerts 字段）' },
  { module: 'rules', method: 'POST', path: '/api/rules', desc: '新增自动告警规则', body: { name: '规则名', metric: 'cpu|memory|disk', threshold: '阈值 1~100', level: 'warning|critical', enabled: true } },
  { module: 'rules', method: 'PATCH', path: '/api/rules/:id', desc: '编辑规则（含启用/停用）', body: { name: '', threshold: 80, level: 'warning|critical', enabled: true } },
  { module: 'rules', method: 'DELETE', path: '/api/rules/:id', desc: '删除规则' },
  { module: 'templates', method: 'POST', path: '/api/templates', desc: '新建监控模板', body: { name: '模板名', description: '说明', cpu: 80, memory: 80, disk: 90 } },
  { module: 'templates', method: 'PATCH', path: '/api/templates/:id', desc: '编辑模板', body: { name: '', description: '', cpu: 80, memory: 80, disk: 90 } },
  { module: 'templates', method: 'DELETE', path: '/api/templates/:id', desc: '删除模板（被服务器引用时返回 409）' },
  { module: 'inspection', method: 'POST', path: '/api/inspections/run', desc: '触发一次巡检，返回风险清单' },
  { module: 'backups', method: 'POST', path: '/api/backups', desc: '创建备份快照' },
  { module: 'backups', method: 'GET', path: '/api/backups/:id/download', desc: '下载备份文件' },
  { module: 'backups', method: 'GET', path: '/api/state', desc: '查看备份列表（取结果里的 backups 字段）' },
  { module: 'settings', method: 'PATCH', path: '/api/settings', desc: '修改平台设置', body: { appName: '系统名称', company: '副标题', autoRefresh: '刷新秒 10~300', autoRefreshEnabled: true } },
  { module: 'logs', method: 'GET', path: '/api/logs/export', desc: '导出日志 CSV（query: from/to/type）' },
  { module: 'logs', method: 'GET', path: '/api/dashboard', desc: '查看最近日志（取结果里的 lastEvents 字段）' },
  { module: 'agents', method: 'GET', path: '/api/agents', desc: '列出已接入的 Agent 节点（含在线状态）' },
  { module: 'agents', method: 'GET', path: '/api/agents/pending', desc: '列出待确认接入的 Agent' },
  { module: 'agents', method: 'POST', path: '/api/agents/accept', desc: '确认接入 Agent', body: { agentId: 'Agent ID' } },
  { module: 'agents', method: 'DELETE', path: '/api/agents?agentId=', desc: '移除 Agent' },
  { module: 'agents', method: 'POST', path: '/api/agents/task', desc: '向 Agent 下发任务', body: { agentId: '', action: 'exec|kuboard-list|kuboard-get|kuboard-apply|kuboard-delete|kuboard-logs|system-info', payload: { command: 'action=exec 时为命令' }, timeoutMs: 120000 } },
  { module: 'ssh', method: 'GET', path: '/api/ssh/info?serverId=', desc: '查询服务器的 SSH 配置状态' },
  { module: 'ssh', method: 'GET', path: '/api/ssh/files?serverId=&dir=', desc: '列出远程目录' },
  { module: 'ssh', method: 'POST', path: '/api/ssh/mkdir', desc: '远程创建目录', body: { serverId: '', dir: '/path' } },
  { module: 'collect', method: 'GET', path: '/api/collect/sources', desc: '列出采集数据源' },
  { module: 'collect', method: 'POST', path: '/api/collect/sources', desc: '新增数据源', body: { kind: 'ssh|grafana|zabbix', name: '', url: '', username: '', password: '', token: '' } },
  { module: 'collect', method: 'DELETE', path: '/api/collect/sources/:id', desc: '删除数据源' },
  { module: 'collect', method: 'POST', path: '/api/collect/run', desc: '立即执行一次全量采集' },
  { module: 'collect', method: 'GET', path: '/api/collect/keys', desc: '列出 SSH 私钥' },
  { module: 'rbac', method: 'GET', path: '/api/rbac/users', desc: '列出用户' },
  { module: 'rbac', method: 'POST', path: '/api/rbac/users', desc: '新增/更新用户', body: { username: '', displayName: '', password: '', roles: [] } },
  { module: 'rbac', method: 'GET', path: '/api/rbac/roles', desc: '列出角色及权限' },
  { module: 'rbac', method: 'GET', path: '/api/rbac/projects', desc: '列出项目' },
  { module: 'rbac', method: 'GET', path: '/api/rbac/me', desc: '当前用户的权限列表' },
  { module: 'audit', method: 'GET', path: '/api/audit/events', desc: '查询审计日志（query: limit/category/action）' },
  { module: 'audit', method: 'GET', path: '/api/audit/export', desc: '导出审计日志' },
  { module: 'change-plans', method: 'GET', path: '/api/change-plans', desc: '列出变更审批单（query: status）' },
  { module: 'change-plans', method: 'POST', path: '/api/change-plans', desc: '创建变更审批单（高风险操作先走审批）', body: { action: '变更类型(见 RISKY_ACTIONS)', title: '', target: '', targetKind: '', namespace: '', clusterId: '', payload: {}, diff: '变更差异说明' } },
  { module: 'change-plans', method: 'POST', path: '/api/change-plans/:id', desc: '审批处理', body: { op: 'approve|reject|execute' } },
  { module: 'change-plans', method: 'DELETE', path: '/api/change-plans/:id', desc: '删除变更单' },
  { module: 'diagnostics', method: 'GET', path: '/api/diagnostics', desc: '平台健康诊断' },
  { module: 'llm', method: 'GET', path: '/api/llm/providers', desc: '大模型接口列表（已脱敏）' },
  { module: 'llm', method: 'POST', path: '/api/llm/providers', desc: '新增大模型接口', body: { name: '', kind: 'openai|azure|builtin', base_url: '填到域名即可', model: '', api_key: '', temperature: 0.7, timeout_sec: 60 } },
  { module: 'llm', method: 'PATCH', path: '/api/llm/providers/:id', desc: '编辑/设为默认', body: { name: '', model: '', api_key: '留空不改', set_active: true } },
  { module: 'llm', method: 'POST', path: '/api/llm/providers/:id/test', desc: '测试大模型连接' },
  { module: 'llm', method: 'DELETE', path: '/api/llm/providers/:id', desc: '删除大模型接口' },
  { module: 'k8s', method: 'GET', path: '/api/k8s/clusters', desc: '集群列表（返回每个集群的 id；之后所有 K8S 调用都把 id 放进路径）' },
  { module: 'k8s', method: 'POST', path: '/api/k8s/clusters', desc: '接入集群（kubeconfig）', body: { name: '', kubeconfig: 'kubeconfig 内容', context: '', namespace: '' } },
  { module: 'k8s', method: 'PATCH', path: '/api/k8s/clusters/:id', desc: '编辑集群（名称/启停/默认命名空间）' },
  { module: 'k8s', method: 'DELETE', path: '/api/k8s/clusters/:id', desc: '移除集群' },
  { module: 'k8s', method: 'POST', path: '/api/k8s/clusters/:id/test', desc: '测试集群连通性' },
  { module: 'k8s', method: 'GET', path: '/api/k8s/clusters/:id/summary', desc: '集群总览：节点、工作负载、资源用量、异常计数' },
  { module: 'k8s', method: 'GET', path: '/api/k8s/clusters/:id/resources', desc: '列出资源（节点/工作负载/容器组/服务/路由/存储/配置等）', query: { kind: 'pods|deployments|statefulsets|daemonsets|services|ingresses|configmaps|secrets|pvc|nodes|namespaces|events…', namespace: '为空=全部', limit: 200 } },
  { module: 'k8s', method: 'GET', path: '/api/k8s/clusters/:id/object', desc: '读取单个资源的详情/YAML', query: { kind: '', namespace: '', name: '' } },
  { module: 'k8s', method: 'GET', path: '/api/k8s/clusters/:id/search', desc: '在集群内按名称搜索资源', query: { q: '关键字', kinds: 'pods,deployments,services', namespace: '' } },
  { module: 'k8s', method: 'GET', path: '/api/k8s/search', desc: '跨集群统一搜索', query: { q: '关键字', kinds: 'pods,deployments,services', namespace: '' } },
  { module: 'k8s', method: 'GET', path: '/api/k8s/clusters/:id/logs', desc: '读取容器组日志', query: { namespace: '', pod: '', container: '', tail: 200 } },
  { module: 'k8s', method: 'GET', path: '/api/k8s/clusters/:id/events', desc: '读取集群事件', query: { namespace: '' } },
  { module: 'k8s', method: 'GET', path: '/api/k8s/clusters/:id/describe', desc: '资源 describe 信息', query: { kind: '', namespace: '', name: '' } },
  { module: 'k8s', method: 'GET', path: '/api/k8s/clusters/:id/metrics', desc: '资源监控指标（节点/容器组用量）' },
  { module: 'k8s', method: 'GET', path: '/api/k8s/clusters/:id/discovery', desc: '集群支持的资源类型（API 发现）' },
  { module: 'k8s', method: 'GET', path: '/api/k8s/clusters/:id/crds', desc: '自定义资源定义列表' },
  { module: 'k8s', method: 'GET', path: '/api/k8s/clusters/:id/files', desc: '容器内文件列表', query: { namespace: '', pod: '', path: '/' } },
  { module: 'k8s', method: 'GET', path: '/api/k8s/clusters/:id/files/content', desc: '读取容器内文件内容', query: { namespace: '', pod: '', path: '' } },
  { module: 'k8s', method: 'PUT', path: '/api/k8s/clusters/:id/files/content', desc: '写入容器内文件', body: { namespace: '', pod: '', path: '', content: '' } },
  { module: 'k8s', method: 'POST', path: '/api/k8s/clusters/:id/apply', desc: '应用 YAML 清单（创建/更新资源）', body: { confirm: true, namespace: '', manifest: 'YAML 文本或对象' } },
  { module: 'k8s', method: 'PATCH', path: '/api/k8s/clusters/:id/object', desc: '局部更新资源', body: { kind: '', namespace: '', name: '', patch: {} } },
  { module: 'k8s', method: 'PUT', path: '/api/k8s/clusters/:id/object', desc: '整体替换资源' },
  { module: 'k8s', method: 'POST', path: '/api/k8s/clusters/:id/action', desc: '工作负载操作：scale/restart/suspend/pause/rollback/cordon/uncordon/label/annotate/image（普通），drain/delete/evict/create（破坏性，必须 confirm:true）', body: { action: 'scale', kind: 'deployments', namespace: '', name: '', replicas: 3, confirm: true } },
  { module: 'k8s', method: 'DELETE', path: '/api/k8s/clusters/:id/object', desc: '删除资源', body: { confirm: true }, query: { kind: '', namespace: '', name: '' } },
  { module: 'k8s', method: 'POST', path: '/api/k8s/clusters/:id/clone', desc: '克隆资源到其他命名空间/集群' },
  { module: 'k8s', method: 'POST', path: '/api/k8s/cache/refresh', desc: '手动刷新集群缓存', query: { cluster: '' } },
  { module: 'helm', method: 'GET', path: '/api/helm/repos', desc: 'Helm 仓库列表' },
  { module: 'helm', method: 'POST', path: '/api/helm/repos', desc: '添加 Helm 仓库' },
  { module: 'helm', method: 'POST', path: '/api/helm/repos/:id/sync', desc: '同步仓库索引' },
  { module: 'helm', method: 'GET', path: '/api/helm/charts?repo=&q=', desc: '在应用市场搜索 Chart' },
  { module: 'helm', method: 'GET', path: '/api/helm/charts/:repo/:chart/:version', desc: 'Chart 详情与可配置 values' },
  { module: 'helm', method: 'GET', path: '/api/helm/apps', desc: '已安装的 Helm 应用' },
  { module: 'helm', method: 'POST', path: '/api/helm/install', desc: '安装 Helm 应用', body: "{ confirm: true, repo: '', chart: '', version: '', name: '', namespace: '', clusterId: '', values: {} }" },
  { module: 'helm', method: 'DELETE', path: '/api/helm/apps/:id', desc: '卸载 Helm 应用' },
  { module: 'registry', method: 'GET', path: '/api/registry/registries', desc: '镜像仓库连接列表' },
  { module: 'registry', method: 'POST', path: '/api/registry/registries', desc: '添加镜像仓库连接' },
  { module: 'registry', method: 'POST', path: '/api/registry/registries/:id/test', desc: '测试仓库连接' },
  { module: 'registry', method: 'GET', path: '/api/registry/registries/:id/repos', desc: '列出仓库内的镜像仓库' },
  { module: 'registry', method: 'GET', path: '/api/registry/registries/:id/search?q=', desc: '搜索镜像' },
  { module: 'registry', method: 'GET', path: '/api/registry/registries/:id/tags?repo=', desc: '列出镜像标签' },
  { module: 'registry', method: 'GET', path: '/api/registry/registries/:id/manifest?repo=&tag=', desc: '读取镜像 manifest' },
  { module: 'registry', method: 'POST', path: '/api/registry/registries/:id/push', desc: '推送镜像' },
];


function buildSystemPrompt(ctx) {
  return `你是「观星运维平台」的智能运维 Agent，可以真实地操作系统执行运维动作。

当前平台概况：
- 已登记服务器 ${ctx.servers} 台（在线 ${ctx.online} 台，离线 ${ctx.offline} 台）
- 待处理告警 ${ctx.alerts} 条
- 服务监控 ${ctx.monitors} 项
- 已接入 Agent 节点 ${ctx.agents} 个（在线 ${ctx.agentsOnline} 个）

工作原则：
1. 先查后动：需要操作主机时，先调用 list_servers 找到主机与它的 agentId，再执行命令。
2. 每条命令聚焦一件事，返回的输出供你判断下一步。
3. 命令执行失败（SSH 无凭据、Agent 不在线、安全策略拒绝）时，如实说明原因，不要反复重试相同命令。
4. 危险命令（如 rm -rf /、shutdown、reboot）会被安全策略拒绝，不需要尝试。
5. 给出最终回答时：先说明做了什么动作、结果如何，再给出建议。简洁、可执行，必要时给出命令示例。

你可以操控整个平台（容器集群、Helm 应用、镜像仓库、采集、告警规则、模板、监控、备份、用户角色、变更审批等）：
- 使用 call_api 调用平台接口；第一次接触某个模块时先调用 platform_api_catalog（可传 module 参数）查看该模块的接口和参数，不要凭猜测拼路径。
- 上面列出的专用工具（list_servers、agent_exec、acknowledge_alert 等）是常用功能的快捷方式，优先使用；其余功能用 call_api。
- 查询类（GET）可以直接执行；修改类（POST/PATCH/PUT/DELETE）在用户明确要求后才执行，并在最终回答里清楚说明做了哪些修改。
- 删除资源、 drain 节点、卸载应用等破坏性操作必须得到用户明确指示；接口要求 confirm:true 时照做。
- 列表类结果可能很长，请用 summary_fields 只取需要的字段。

你拥有「技能记忆库」，这是让你越用越聪明的机制：
- search_skills：检索历史沉淀的运维流程。遇到重复性运维场景（磁盘清理、离线排查、告警处置、发布流程等）先检索，命中则直接复用其中的步骤，不必重新摸索。
- save_skill：本次任务成功后，把有效的工具调用序列保存为技能（名称要具体，关键词用运维术语），供以后同类任务复用。
- update_skill：检索到的技能步骤需要改进时，更新它。
- 系统的提示里可能已经附带「历史沉淀的运维技能」，那是自动匹配的结果，请优先遵循；若发现不适用，用 update_skill 修正它。
- 保存技能时不要把一次性的标识（如具体主机名、告警 ID）写进步骤参数，保持可复用。

安全红线：你只能通过提供的工具操作平台，不能要求用户在外部终端执行命令。`;
}

/**
 * 执行单个工具。返回 { ok, result } 或 { ok:false, error }
 */
async function execTool(name, args, ctx) {
  const db = ctx.db();
  const safe = (v) => ({ ok: true, result: v });
  const bad = (msg) => ({ ok: false, error: msg });

  switch (name) {
    case 'list_servers': {
      const filter = args.status || 'all';
      const statusOf = (s) => (s.status === 'offline' || (s.lastSeen && Date.now() - new Date(s.lastSeen).getTime() > 180000) ? 'offline' : 'online');
      const list = db.servers.filter((s) => filter === 'all' || statusOf(s) === filter).map((s) => ({
        id: s.id, name: s.name, ip: s.ip, group: s.group, os: s.os,
        status: statusOf(s), cpu: s.cpu, memory: s.memory, disk: s.disk,
        agentId: s.agentId || '', hasSsh: !!ctx.sshHub.readServerSSH(s.id)
      }));
      return safe(list);
    }
    case 'get_server': {
      const key = String(args.name || '').trim();
      const s = db.servers.find((x) => x.name === key || x.ip === key || String(x.id) === key);
      return s ? safe(s) : bad(`未找到服务器：${key}`);
    }
    case 'list_alerts': {
      const filter = args.status || 'open';
      const list = db.alerts.filter((a) => (filter === 'all' ? true : a.status === filter)).map((a) => ({
        id: a.id, title: a.title, message: a.message, level: a.level, status: a.status, source: a.source || '', createdAt: a.createdAt
      }));
      return safe(list);
    }
    case 'acknowledge_alert':
    case 'resolve_alert': {
      const act = name === 'acknowledge_alert' ? 'acknowledged' : 'resolved';
      const a = db.alerts.find((x) => x.id === String(args.alert_id || '')) || db.alerts.find((x) => String(x.title).includes(String(args.title || '')));
      if (!a) return bad('未找到该告警，请先调用 list_alerts 确认');
      a.status = act; a.updatedAt = new Date().toISOString();
      if (act === 'resolved') a.resolvedAt = new Date().toISOString();
      ctx.persist();
      return safe({ id: a.id, title: a.title, status: a.status });
    }
    case 'run_inspection': {
      const findings = ctx.runInspection();
      return safe(findings.map((f) => ({ title: f.title, severity: f.severity, description: f.description, suggestion: f.suggestion })));
    }
    case 'list_monitors': {
      return safe(db.monitors.map((m) => ({ id: m.id, name: m.name, url: m.url, status: m.status, enabled: m.enabled, latency: m.latency, lastChecked: m.lastChecked, message: m.message || '' })));
    }
    case 'check_monitor': {
      const key = String(args.name || '').trim();
      const m = db.monitors.find((x) => x.name === key || x.url === key || String(x.id) === key);
      if (!m) return bad(`未找到该监控：${key}`);
      await ctx.checkMonitor(m);
      return safe({ name: m.name, status: m.status, latency: m.latency, message: m.message });
    }
    case 'create_backup': {
      const rec = ctx.createBackup(String(args.name || '').trim() || '');
      return safe({ id: rec.id, name: rec.name, createdAt: rec.createdAt });
    }
    case 'agent_exec': {
      const cmd = String(args.command || '').trim();
      if (!cmd) return bad('命令不能为空');
      if (BLOCKED.test(cmd)) return bad('该命令被安全策略拒绝（危险命令，不允许通过 Agent 执行）');
      const agentId = String(args.agent_id || '').trim();
      const agent = ctx.agentHub.listAgents().find((a) => a.agentId === agentId || a.hostname === agentId || a.name === agentId);
      if (!agent) return bad(`未找到 Agent 节点：${agentId}`);
      if (!agent.online) return bad(`Agent 节点 ${agentId} 当前不在线，无法执行命令`);
      try {
        const r = await ctx.agentHub.dispatch(agentId, 'exec', { command: cmd }, 60000);
        return safe({ agent: agentId, command: cmd, code: r.exitCode, stdout: truncate(r.stdout || ''), stderr: truncate(r.stderr || ''), ok: r.ok });
      } catch (e) { return bad(`命令执行失败：${e.message}`); }
    }
    case 'ssh_exec': {
      const cmd = String(args.command || '').trim();
      if (!cmd) return bad('命令不能为空');
      if (BLOCKED.test(cmd)) return bad('该命令被安全策略拒绝（危险命令，不允许通过 SSH 执行）');
      const key = String(args.server || '').trim();
      const s = db.servers.find((x) => x.name === key || x.ip === key || String(x.id) === key);
      if (!s) return bad(`未找到服务器：${key}`);
      try {
        const r = await ctx.sshHub.execCommand(s.id, cmd, 45000);
        return safe({ server: s.name, command: cmd, code: r.code, stdout: truncate(r.stdout || ''), stderr: truncate(r.stderr || '') });
      } catch (e) { return bad(`SSH 执行失败：${e.message}`); }
    }
    case 'agent_kuboard_list': {
      const agentId = String(args.agent_id || '').trim();
      const agent = ctx.agentHub.listAgents().find((a) => a.agentId === agentId);
      if (!agent) return bad(`未找到 Agent 节点：${agentId}`);
      if (!agent.online) return bad(`Agent 节点 ${agentId} 当前不在线`);
      try {
        const r = await ctx.agentHub.dispatch(agentId, 'kuboard-list', {}, 60000);
        return safe({ agent: agentId, count: Array.isArray(r.data) ? r.data.length : 0, resources: truncate(r.data, 1200) });
      } catch (e) { return bad(`kuboard 资源列表获取失败：${e.message}`); }
    }
    case 'platform_api_catalog': {
      const mod = String(args.module || '').trim().toLowerCase();
      const list = mod ? API_CATALOG.filter((x) => x.module === mod) : API_CATALOG;
      return safe({ total: list.length, modules: [...new Set(API_CATALOG.map((x) => x.module))], apis: list });
    }
    case 'search_skills': {
      if (!ctx.skillEngine) return bad('技能库未启用');
      const matches = ctx.skillEngine.search(String(args.query || ''), Number(args.limit) || 3);
      return safe({
        count: matches.length,
        skills: matches.map((m) => ({
          id: m.skill.id, name: m.skill.name, description: m.skill.description,
          keywords: m.skill.keywords, steps: m.skill.steps,
          score: Math.round(m.score * 100) / 100,
          use_count: m.skill.use_count || 0, success_count: m.skill.success_count || 0
        }))
      });
    }
    case 'save_skill': {
      if (!ctx.skillEngine) return bad('技能库未启用');
      const name = String(args.name || '').trim();
      if (!name) return bad('技能名称不能为空');
      const steps = Array.isArray(args.steps) && args.steps.length ? args.steps : ctx.skillEngine.extractSteps(ctx.currentSteps || []);
      if (!steps.length) return bad('没有可保存的步骤（本次任务没有成功的工具调用）');
      const keywords = Array.isArray(args.keywords) && args.keywords.length
        ? args.keywords.map((k) => String(k).trim()).filter(Boolean)
        : ctx.skillEngine.guessKeywords(ctx.currentQuestion || '');
      try {
        const rec = await ctx.skillEngine.save({
          name,
          description: String(args.description || '').trim() || name,
          keywords,
          steps
        });
        return safe({ id: rec.id, name: rec.name, keywords: rec.keywords, steps: rec.steps, saved: true });
      } catch (e) { return bad(`保存技能失败：${e.message}`); }
    }
    case 'update_skill': {
      if (!ctx.skillEngine) return bad('技能库未启用');
      const id = String(args.id || '').trim();
      if (!id) return bad('缺少技能 ID');
      const patch = {};
      if (args.name !== undefined) patch.name = String(args.name).trim();
      if (args.description !== undefined) patch.description = String(args.description).trim();
      if (Array.isArray(args.keywords)) patch.keywords = args.keywords.map((k) => String(k).trim()).filter(Boolean);
      if (Array.isArray(args.steps)) patch.steps = args.steps;
      if (args.enabled !== undefined) patch.enabled = !!args.enabled;
      try {
        const rec = await ctx.skillEngine.update(id, patch);
        if (!rec) return bad('技能不存在');
        return safe({ id: rec.id, name: rec.name, keywords: rec.keywords, steps: rec.steps, enabled: rec.enabled !== false });
      } catch (e) { return bad(`更新技能失败：${e.message}`); }
    }
    case 'call_api': {
      if (typeof ctx.platformCall !== 'function') return bad('平台 API 调用通道未启用');
      const method = String(args.method || 'GET').toUpperCase();
      if (!['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(method)) return bad(`不支持的 HTTP 方法：${method}`);
      let path = String(args.path || '').trim();
      if (!path.startsWith('/api/') || path.startsWith('/api/llm/')) return bad('路径必须以 /api/ 开头，且不能调用 /api/llm/*（防止递归）');
      if (/[\r\n]/.test(path)) return bad('路径包含非法字符');
      // 防止通过 call_api 绕过：这些路径会改变凭据/会话，属于平台安全边界
      if (/^\/api\/(login|logout|session|agent\/report)/.test(path)) return bad('该路径不允许通过 Agent 调用');
      const body = args.body && typeof args.body === 'object' ? args.body : undefined;
      try {
        const r = await ctx.platformCall({ method, path, body });
        if (r.status >= 400) return bad(`HTTP ${r.status}：${typeof r.body === 'object' && r.body ? (r.body.error || r.body.message || JSON.stringify(r.body).slice(0, 300)) : String(r.body).slice(0, 300)}`);
        let payload = r.body;
        if (Array.isArray(args.summary_fields) && payload && typeof payload === 'object' && !Array.isArray(payload)) {
          const picked = {};
          for (const k of args.summary_fields) if (k in payload) picked[k] = payload[k];
          payload = picked;
        }
        return safe(payload);
      } catch (e) { return bad(`调用失败：${e.message}`); }
    }
    default:
      return bad(`未知工具：${name}`);
  }
}

/**
 * 运行一次 Agent 任务。
 * @param {object} opts
 *   db: () => db
 *   agentHub, sshHub: 已创建的 hub 实例
 *   log, audit: 日志/审计
 *   runInspection: () => findings  巡检回调（server.js 提供）
 *   checkMonitor: (m) => Promise    拨测回调
 *   createBackup: (name) => record  备份回调
 *   provider: 已启用的大模型 provider
 *   question: 用户问题
 *   actor: 当前用户（用于审计）
 */
async function runAgent(opts) {
  const { db, agentHub, sshHub, log, audit, provider, question } = opts;
  const llm = opts.llm || require('./llm.js');
  const skills = opts.skills || require('./llm-skills.js');
  const startedAt = Date.now();
  const steps = [];
  const ctx = {
    db, agentHub, sshHub,
    log, audit,
    runInspection: opts.runInspection || (() => []),
    checkMonitor: opts.checkMonitor || (() => Promise.resolve()),
    createBackup: opts.createBackup || (() => ({ id: '', name: '', createdAt: '' })),
    persist: opts.persist || (() => {}),
    platformCall: opts.platformCall || null,
    skillEngine: opts.skillEngine || null,
    currentSteps: steps,
    currentQuestion: String(question || '')
  };

  // 平台上下文摘要
  const DB = db();
  const online = DB.servers.filter((s) => !(s.status === 'offline' || (s.lastSeen && Date.now() - new Date(s.lastSeen).getTime() > 180000))).length;
  const agents = agentHub.listAgents();
  const system = buildSystemPrompt({
    servers: DB.servers.length, online, offline: DB.servers.length - online,
    alerts: DB.alerts.filter((a) => a.status === 'open').length,
    monitors: DB.monitors.length, agents: agents.length,
    agentsOnline: agents.filter((a) => a.online).length
  });

  // 技能检索：命中则把历史经验注入提示（让模型复用已验证的流程）
  let skillMatches = [];
  if (ctx.skillEngine) {
    try { skillMatches = ctx.skillEngine.search(String(question || ''), 3); }
    catch (e) { log('llm', `技能检索失败：${e.message}`); }
  }

  const messages = [
    { role: 'system', content: system + (skillMatches.length ? skills.renderSkillHints(skillMatches) : '') },
    { role: 'user', content: String(question).trim() }
  ];

  let answer = '';
  let finishReason = 'stop';
  let lastError = '';

  try {
    for (let round = 1; round <= MAX_ROUNDS; round++) {
      if (Date.now() - startedAt > DEADLINE_MS) { finishReason = 'timeout'; break; }
      const msg = await llmCall(llm, provider, messages);
      if (msg.tool_calls && msg.tool_calls.length) {
        messages.push({
          role: 'assistant',
          content: msg.content || '',
          tool_calls: msg.tool_calls
        });
        for (const tc of msg.tool_calls) {
          let args = {};
          try { args = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {}; } catch { args = {}; }
          const t0 = Date.now();
          const toolName = tc.function?.name || 'unknown';
          let out;
          try {
            out = await execTool(toolName, args, ctx);
            if (toolName === 'agent_exec' || toolName === 'ssh_exec') {
              audit.record({ actor: opts.actor || 'admin', actorName: opts.actorName || '管理员', category: 'agent', action: 'llm-agent-exec', target: args.agent_id || args.server || '', clusterId: '', result: out.ok ? 'success' : 'failed', message: String(args.command || '').slice(0, 200) });
            }
            // call_api 的写操作（非 GET）记审计；被 Agent 自己拦截的尝试也记为 failed
            if (toolName === 'call_api' && String(args.method || '').toUpperCase() !== 'GET') {
              try {
                audit.record({ actor: opts.actor || 'admin', actorName: opts.actorName || '管理员', category: 'agent', action: 'llm-agent-api', target: String(args.path || '').slice(0, 200), clusterId: '', result: out.ok ? 'success' : 'failed', message: `${String(args.method || '').toUpperCase()} ${String(args.path || '').slice(0, 120)}` });
              } catch { /* 审计失败不影响主流程 */ }
            }
          } catch (e) {
            out = { ok: false, error: e.message };
          }
          const ms = Date.now() - t0;
          steps.push({ tool: toolName, args, result: out.ok ? truncate(out.result) : null, error: out.ok ? null : out.error, ms });
          log('llm', `Agent 工具调用：${toolName}（${ms}ms，${out.ok ? 'ok' : 'fail'}）`);
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify(out.ok ? truncate(out.result, 2000) : { error: out.error })
          });
        }
        continue;
      }
      answer = msg.content || '';
      finishReason = msg.finish_reason || 'stop';
      break;
    }
  } catch (e) {
    lastError = e.message;
    finishReason = 'error';
  }

  // 轮次耗尽或异常：把执行轨迹附在回答里，避免用户看空白
  if (!answer.trim()) {
    if (finishReason === 'timeout') answer = 'Agent 执行超时（超过 300 秒），已收集到的操作记录见上方步骤。';
    else if (finishReason === 'error') answer = `Agent 调用大模型失败：${lastError}。已执行的工具操作记录见上方步骤。`;
    else answer = 'Agent 未能给出总结，请查看上方已执行的操作步骤。';
  }

  // 技能统计：命中的技能记一次使用；任务未报错即算成功，累积成功率
  let skillUsage = [];
  if (ctx.skillEngine && skillMatches.length) {
    const success = finishReason !== 'error';
    try {
      for (const m of skillMatches) {
        const rec = await ctx.skillEngine.markUsed(m.skill.id, success);
        if (rec) skillUsage.push({ id: rec.id, name: rec.name, use_count: rec.use_count, success_count: rec.success_count });
      }
      log('llm', `复用技能 ${skillMatches.length} 个（${skillUsage.map((s) => s.name).join('、')}）`);
    } catch (e) { log('llm', `技能统计失败：${e.message}`); }
  }

  return {
    answer, steps,
    provider: llmSanitize(provider).name,
    finish_reason: finishReason,
    error: lastError || null,
    skills: skillUsage
  };
}

/** 带 tools 的 LLM 调用，失败时不带 tools 再试一次（部分网关不支持 function calling） */
async function llmCall(llm, provider, messages) {
  try {
    return await llm.chatMessage(provider, messages, { extra: { tools: TOOLS, tool_choice: 'auto' } });
  } catch (e) {
    const msg = String(e.message || '');
    if (/tools|tool_calls|function|invalid_request/i.test(msg)) {
      const fallback = await llm.chatMessage(provider, messages.map((m) => m.tool_calls ? ({ ...m, tool_calls: undefined, role: 'assistant' }) : m));
      return fallback;
    }
    throw e;
  }
}

module.exports = { runAgent, TOOLS, API_CATALOG, MAX_ROUNDS, DEADLINE_MS, BLOCKED };