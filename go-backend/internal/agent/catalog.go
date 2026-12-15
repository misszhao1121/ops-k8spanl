package agent

import "regexp"

// matchRegex 判断字符串是否匹配正则（编译失败按不匹配处理）。
func matchRegex(s, pattern string) bool {
	re, err := regexp.Compile(pattern)
	if err != nil {
		return false
	}
	return re.MatchString(s)
}

// APICatalogEntry 是 API 目录中的一条接口说明。
type APICatalogEntry struct {
	Module string         `json:"module"`
	Method string         `json:"method"`
	Path   string         `json:"path"`
	Desc   string         `json:"desc"`
	Body   map[string]any `json:"body,omitempty"`
	Query  map[string]any `json:"query,omitempty"`
}

// APICatalog 列出可供 call_api 调用的接口（路径均与现有实现核对过）。
var APICatalog = []APICatalogEntry{
	{Module: "servers", Method: "GET", Path: "/api/state", Desc: "平台全量状态（servers/alerts/monitors/templates/rules/inspections/backups/logs/metrics）"},
	{Module: "servers", Method: "GET", Path: "/api/dashboard", Desc: "仪表盘汇总（在线数、告警分布、高负载主机、最近事件）"},
	{Module: "servers", Method: "POST", Path: "/api/servers", Desc: "添加服务器", Body: map[string]any{"name": "主机名(必填)", "ip": "IP(必填，不可重复)", "group": "分组", "type": "类型", "os": "系统", "templateId": "监控模板ID"}},
	{Module: "servers", Method: "PATCH", Path: "/api/servers/:id", Desc: "编辑服务器"},
	{Module: "servers", Method: "DELETE", Path: "/api/servers/:id", Desc: "删除服务器"},
	{Module: "servers", Method: "GET", Path: "/api/reports/export", Desc: "导出服务器清单 CSV"},
	{Module: "monitors", Method: "POST", Path: "/api/monitors", Desc: "新增服务监控（HTTP 拨测）", Body: map[string]any{"name": "名称", "url": "http(s) 地址", "interval": "间隔秒 30~3600", "expectedStatus": "期望状态码", "enabled": true}},
	{Module: "monitors", Method: "PATCH", Path: "/api/monitors/:id", Desc: "编辑监控"},
	{Module: "monitors", Method: "POST", Path: "/api/monitors/:id/check", Desc: "立即拨测一次"},
	{Module: "monitors", Method: "DELETE", Path: "/api/monitors/:id", Desc: "删除监控"},
	{Module: "alerts", Method: "POST", Path: "/api/alerts", Desc: "人工创建告警", Body: map[string]any{"title": "标题", "message": "详情", "serverId": "关联服务器", "level": "warning|critical"}},
	{Module: "alerts", Method: "PATCH", Path: "/api/alerts/:id", Desc: "更新告警状态", Body: map[string]any{"status": "open|acknowledged|resolved"}},
	{Module: "rules", Method: "POST", Path: "/api/rules", Desc: "新增自动告警规则", Body: map[string]any{"name": "规则名", "metric": "cpu|memory|disk", "threshold": "阈值 1~100", "level": "warning|critical", "enabled": true}},
	{Module: "rules", Method: "PATCH", Path: "/api/rules/:id", Desc: "编辑规则（含启用/停用）"},
	{Module: "rules", Method: "DELETE", Path: "/api/rules/:id", Desc: "删除规则"},
	{Module: "templates", Method: "POST", Path: "/api/templates", Desc: "新建监控模板", Body: map[string]any{"name": "模板名", "description": "说明", "cpu": 80, "memory": 80, "disk": 90}},
	{Module: "templates", Method: "PATCH", Path: "/api/templates/:id", Desc: "编辑模板"},
	{Module: "templates", Method: "DELETE", Path: "/api/templates/:id", Desc: "删除模板"},
	{Module: "inspection", Method: "POST", Path: "/api/inspections/run", Desc: "触发一次巡检，返回风险清单"},
	{Module: "backups", Method: "POST", Path: "/api/backups", Desc: "创建备份快照"},
	{Module: "backups", Method: "GET", Path: "/api/backups/:id/download", Desc: "下载备份文件"},
	{Module: "settings", Method: "PATCH", Path: "/api/settings", Desc: "修改平台设置", Body: map[string]any{"appName": "系统名称", "company": "副标题", "autoRefresh": "刷新秒 10~300", "autoRefreshEnabled": true}},
	{Module: "logs", Method: "GET", Path: "/api/logs/export", Desc: "导出日志 CSV（query: from/to/type）"},
	{Module: "agents", Method: "GET", Path: "/api/agents", Desc: "列出已接入的 Agent 节点（含在线状态）"},
	{Module: "agents", Method: "GET", Path: "/api/agents/pending", Desc: "列出待确认接入的 Agent"},
	{Module: "agents", Method: "POST", Path: "/api/agents/accept", Desc: "确认接入 Agent", Body: map[string]any{"agentId": "Agent ID"}},
	{Module: "agents", Method: "DELETE", Path: "/api/agents", Desc: "移除 Agent（query: agentId）"},
	{Module: "agents", Method: "POST", Path: "/api/agents/task", Desc: "向 Agent 下发任务", Body: map[string]any{"agentId": "", "action": "exec|kuboard-list|kuboard-get|kuboard-apply|kuboard-delete|kuboard-logs|system-info", "payload": map[string]any{"command": "命令"}}},
	{Module: "ssh", Method: "GET", Path: "/api/ssh/info", Desc: "查询服务器的 SSH 配置状态（query: serverId）"},
	{Module: "ssh", Method: "GET", Path: "/api/ssh/files", Desc: "列出远程目录（query: serverId, dir）"},
	{Module: "ssh", Method: "POST", Path: "/api/ssh/mkdir", Desc: "远程创建目录", Body: map[string]any{"serverId": "", "dir": "/path"}},
	{Module: "collect", Method: "GET", Path: "/api/collect/sources", Desc: "列出采集数据源"},
	{Module: "collect", Method: "POST", Path: "/api/collect/sources", Desc: "新增数据源"},
	{Module: "collect", Method: "DELETE", Path: "/api/collect/sources/:id", Desc: "删除数据源"},
	{Module: "collect", Method: "POST", Path: "/api/collect/run", Desc: "立即执行一次全量采集"},
	{Module: "collect", Method: "GET", Path: "/api/collect/keys", Desc: "列出 SSH 私钥"},
	{Module: "rbac", Method: "GET", Path: "/api/rbac/users", Desc: "列出用户"},
	{Module: "rbac", Method: "POST", Path: "/api/rbac/users", Desc: "新增/更新用户"},
	{Module: "rbac", Method: "GET", Path: "/api/rbac/roles", Desc: "列出角色及权限"},
	{Module: "rbac", Method: "GET", Path: "/api/rbac/projects", Desc: "列出项目"},
	{Module: "rbac", Method: "GET", Path: "/api/rbac/me", Desc: "当前用户的权限列表"},
	{Module: "audit", Method: "GET", Path: "/api/audit/events", Desc: "查询审计日志（query: limit/category/action）"},
	{Module: "audit", Method: "GET", Path: "/api/audit/export", Desc: "导出审计日志"},
	{Module: "change-plans", Method: "GET", Path: "/api/change-plans", Desc: "列出变更审批单"},
	{Module: "change-plans", Method: "POST", Path: "/api/change-plans", Desc: "创建变更审批单"},
	{Module: "change-plans", Method: "POST", Path: "/api/change-plans/:id", Desc: "审批处理", Body: map[string]any{"op": "approve|reject|execute"}},
	{Module: "diagnostics", Method: "GET", Path: "/api/diagnostics", Desc: "平台健康诊断"},
	{Module: "llm", Method: "GET", Path: "/api/llm/providers", Desc: "大模型接口列表（已脱敏）"},
	{Module: "llm", Method: "POST", Path: "/api/llm/providers", Desc: "新增大模型接口"},
	{Module: "llm", Method: "PATCH", Path: "/api/llm/providers/:id", Desc: "编辑/设为默认"},
	{Module: "llm", Method: "POST", Path: "/api/llm/providers/:id/test", Desc: "测试大模型连接"},
	{Module: "llm", Method: "DELETE", Path: "/api/llm/providers/:id", Desc: "删除大模型接口"},
	{Module: "k8s", Method: "GET", Path: "/api/k8s/clusters", Desc: "集群列表（返回每个集群的 id）"},
	{Module: "k8s", Method: "POST", Path: "/api/k8s/clusters", Desc: "接入集群（kubeconfig）"},
	{Module: "k8s", Method: "PATCH", Path: "/api/k8s/clusters/:id", Desc: "编辑集群"},
	{Module: "k8s", Method: "DELETE", Path: "/api/k8s/clusters/:id", Desc: "移除集群"},
	{Module: "k8s", Method: "GET", Path: "/api/k8s/clusters/:id/summary", Desc: "集群总览：节点、工作负载、资源用量、异常计数"},
	{Module: "k8s", Method: "GET", Path: "/api/k8s/clusters/:id/resources", Desc: "列出资源", Query: map[string]any{"kind": "pods|deployments|services|nodes|…", "namespace": "为空=全部", "limit": 200}},
	{Module: "k8s", Method: "GET", Path: "/api/k8s/clusters/:id/object", Desc: "读取单个资源详情/YAML", Query: map[string]any{"kind": "", "namespace": "", "name": ""}},
	{Module: "k8s", Method: "GET", Path: "/api/k8s/clusters/:id/logs", Desc: "读取容器组日志", Query: map[string]any{"namespace": "", "pod": "", "container": "", "tail": 200}},
	{Module: "k8s", Method: "GET", Path: "/api/k8s/clusters/:id/events", Desc: "读取集群事件"},
	{Module: "k8s", Method: "POST", Path: "/api/k8s/clusters/:id/apply", Desc: "应用 YAML 清单", Body: map[string]any{"confirm": true, "namespace": "", "manifest": "YAML 文本或对象"}},
	{Module: "k8s", Method: "POST", Path: "/api/k8s/clusters/:id/action", Desc: "工作负载操作：scale/restart/…（破坏性需 confirm:true）", Body: map[string]any{"action": "scale", "kind": "deployments", "namespace": "", "name": "", "replicas": 3, "confirm": true}},
	{Module: "k8s", Method: "DELETE", Path: "/api/k8s/clusters/:id/object", Desc: "删除资源", Body: map[string]any{"confirm": true}},
	{Module: "helm", Method: "GET", Path: "/api/helm/repos", Desc: "Helm 仓库列表"},
	{Module: "helm", Method: "GET", Path: "/api/helm/charts", Desc: "在应用市场搜索 Chart（query: repo, q）"},
	{Module: "helm", Method: "GET", Path: "/api/helm/apps", Desc: "已安装的 Helm 应用"},
	{Module: "helm", Method: "POST", Path: "/api/helm/install", Desc: "安装 Helm 应用", Body: map[string]any{"confirm": true, "repo": "", "chart": "", "name": "", "namespace": "", "clusterId": "", "values": map[string]any{}}},
	{Module: "helm", Method: "DELETE", Path: "/api/helm/apps/:id", Desc: "卸载 Helm 应用"},
	{Module: "registry", Method: "GET", Path: "/api/registry/registries", Desc: "镜像仓库连接列表"},
	{Module: "registry", Method: "GET", Path: "/api/registry/registries/:id/repos", Desc: "列出仓库内的镜像仓库"},
	{Module: "registry", Method: "GET", Path: "/api/registry/registries/:id/search", Desc: "搜索镜像"},
	{Module: "registry", Method: "GET", Path: "/api/registry/registries/:id/tags", Desc: "列出镜像标签"},
}

// CatalogModules 返回全部模块名。
func CatalogModules() []string {
	seen := map[string]bool{}
	out := []string{}
	for _, e := range APICatalog {
		if !seen[e.Module] {
			seen[e.Module] = true
			out = append(out, e.Module)
		}
	}
	return out
}

// CatalogByModule 按模块过滤目录。
func CatalogByModule(module string) []APICatalogEntry {
	if module == "" {
		return APICatalog
	}
	out := []APICatalogEntry{}
	for _, e := range APICatalog {
		if e.Module == module {
			out = append(out, e)
		}
	}
	return out
}
