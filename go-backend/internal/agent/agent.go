// Package agent 实现运维 Agent：大模型通过工具调用真正操作系统。
//
// 与 Node 版 llm-agent.js 行为一致：
//   - ReAct + Function Calling 循环（上限 24 轮 / 总时长 300 秒）
//   - 17 个运维工具：查询、告警处置、巡检、拨测、备份、命令执行、
//     call_api（全平台）、API 目录、技能检索与沉淀
//   - 危险命令黑名单拦截、命令执行写审计
//   - 任务前检索技能注入提示，任务后统计使用与成功率
package agent

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

const (
	// MaxRounds 工具调用循环上限。
	MaxRounds = 24
	// Deadline 任务总时长上限。
	Deadline = 300 * time.Second
	// toolResultLimit 工具结果回传长度上限。
	toolResultLimit = 600
	// stepLimit 单次执行的步骤记录上限。
	stepLimit = 6
)

// blockedPattern 是危险命令黑名单（与 Node 版一致）。
var blockedPattern = []string{
	`rm\s+-rf\s+/`, `mkfs`, `dd\s+if=`, `shutdown`, `reboot`, `halt`, `poweroff`, `:\(\)\s*\{`,
}

// IsBlocked 判断命令是否命中危险黑名单。
func IsBlocked(cmd string) bool {
	low := strings.ToLower(cmd)
	for _, p := range blockedPattern {
		if matchRegex(low, p) {
			return true
		}
	}
	return false
}

// Tool 是函数调用工具定义。
type Tool struct {
	Type     string       `json:"type"`
	Function ToolFunction `json:"function"`
}

// ToolFunction 是工具的函数签名与说明。
type ToolFunction struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	Parameters  map[string]any `json:"parameters"`
}

// Step 是一次工具调用记录。
type Step struct {
	Tool   string         `json:"tool"`
	Args   map[string]any `json:"args"`
	Result any            `json:"result"`
	Error  string         `json:"error,omitempty"`
	MS     int64          `json:"ms"`
}

// Event 是 Agent 执行过程中发出的事件（用于 SSE 实时推送）。
type Event struct {
	Type   string `json:"type"` // start | skills | step | finish
	Step   *Step  `json:"step,omitempty"`
	Skills any    `json:"skills,omitempty"`
	Answer string `json:"answer,omitempty"`
	Reason string `json:"finish_reason,omitempty"`
	Error  string `json:"error,omitempty"`
}

// Result 是一次 Agent 任务的最终结果。
type Result struct {
	Answer       string       `json:"answer"`
	Steps        []Step       `json:"steps"`
	Provider     string       `json:"provider"`
	FinishReason string       `json:"finish_reason"`
	Error        string       `json:"error"`
	Skills       []SkillUsage `json:"skills"`
}

// SkillUsage 是一次技能复用统计。
type SkillUsage struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	UseCount     int    `json:"use_count"`
	SuccessCount int    `json:"success_count"`
}

// Tools 返回全部工具定义。
func Tools() []Tool {
	p := func(desc string, props map[string]any, required ...string) map[string]any {
		m := map[string]any{"type": "object", "properties": props, "additionalProperties": false}
		if len(required) > 0 {
			m["required"] = required
		}
		return m
	}
	str := func(desc string) map[string]any {
		return map[string]any{"type": "string", "description": desc}
	}
	return []Tool{
		{Type: "function", Function: ToolFunction{
			Name:        "list_servers",
			Description: "列出平台已登记的服务器清单，含在线状态、CPU、内存、磁盘占用。需要了解主机资产、排查离线或高负载时调用。",
			Parameters: p("列出服务器", map[string]any{
				"status": map[string]any{"type": "string", "enum": []string{"", "online", "offline"}, "description": "可选，按在线状态过滤"},
			}),
		}},
		{Type: "function", Function: ToolFunction{
			Name:        "get_server",
			Description: "按名称或 IP 查询单台服务器的详细信息。",
			Parameters: p("查询服务器", map[string]any{
				"name": str("服务器名称或 IP，如 web-01 或 192.168.1.10"),
			}, "name"),
		}},
		{Type: "function", Function: ToolFunction{
			Name:        "list_alerts",
			Description: "列出平台告警。默认列出待处理告警，可按状态过滤。",
			Parameters: p("列出告警", map[string]any{
				"status": map[string]any{"type": "string", "enum": []string{"open", "acknowledged", "resolved", "all"}, "description": "告警状态过滤，默认 open"},
			}),
		}},
		{Type: "function", Function: ToolFunction{
			Name:        "acknowledge_alert",
			Description: "确认（acknowledge）一条告警，表示已知晓并开始处理。按告警 id 或标题定位。",
			Parameters: p("确认告警", map[string]any{
				"alert_id": str("告警 ID（来自 list_alerts 结果）"),
				"title":    str("告警标题（与 alert_id 二选一，按标题模糊匹配）"),
			}),
		}},
		{Type: "function", Function: ToolFunction{
			Name:        "resolve_alert",
			Description: "恢复（resolve）一条告警，表示故障已排除。按告警 id 或标题定位。",
			Parameters: p("恢复告警", map[string]any{
				"alert_id": str("告警 ID"),
				"title":    str("告警标题（二选一）"),
			}),
		}},
		{Type: "function", Function: ToolFunction{
			Name:        "run_inspection",
			Description: "触发一次平台巡检（基于 Agent 心跳与资源阈值），返回生成的风险清单。排查离线节点、高负载、磁盘风险时调用。",
			Parameters:  p("触发巡检", map[string]any{}),
		}},
		{Type: "function", Function: ToolFunction{
			Name:        "list_monitors",
			Description: "列出服务监控（HTTP 拨测）配置及其状态。",
			Parameters:  p("列出监控", map[string]any{}),
		}},
		{Type: "function", Function: ToolFunction{
			Name:        "check_monitor",
			Description: "对指定服务监控立即执行一次拨测。",
			Parameters:  p("拨测", map[string]any{"name": str("监控名称或 URL")}, "name"),
		}},
		{Type: "function", Function: ToolFunction{
			Name:        "create_backup",
			Description: "创建一个平台配置快照（备份），用于恢复配置。",
			Parameters:  p("创建备份", map[string]any{"name": str("可选，备份名称")}),
		}},
		{Type: "function", Function: ToolFunction{
			Name:        "agent_exec",
			Description: "在已接入并在线的 Agent 节点上执行一条 shell 命令（走 Agent 通道）。需要检查主机状态、看日志、排查服务时调用。命令会被安全策略检查。",
			Parameters: p("Agent 执行命令", map[string]any{
				"agent_id": str("Agent 节点 ID（来自 list_servers 中服务器的 agentId）"),
				"command":  str("要执行的 shell 命令，尽量一条命令完成一件事"),
			}, "agent_id", "command"),
		}},
		{Type: "function", Function: ToolFunction{
			Name:        "ssh_exec",
			Description: "在配置了 SSH 凭据的服务器上执行一条 shell 命令（走系统 ssh）。需要主机配置了 SSH 私钥或密码。",
			Parameters: p("SSH 执行命令", map[string]any{
				"server":  str("服务器名称或 IP"),
				"command": str("要执行的 shell 命令"),
			}, "server", "command"),
		}},
		{Type: "function", Function: ToolFunction{
			Name:        "agent_kuboard_list",
			Description: "列出某 Agent 节点上的 kuboard 资源（容器、工作负载等）。需要了解节点上的容器资源时调用。",
			Parameters:  p("列出 kuboard 资源", map[string]any{"agent_id": str("Agent 节点 ID")}, "agent_id"),
		}},
		{Type: "function", Function: ToolFunction{
			Name:        "call_api",
			Description: "调用平台任意 HTTP API，覆盖平台全部功能：K8S 集群/节点/工作负载/容器组/服务与路由/存储/配置与密钥/事件/自定义资源/清单部署、Helm 应用市场、镜像仓库、采集数据源、变更审批、审计日志、用户与角色、告警规则、监控模板、备份、日志导出等。路径以 /api/ 开头，query 可直接拼在 path 里。不确定路径时先调用 platform_api_catalog 查询可用接口与参数。K8S 写操作必须在 body 里带 confirm:true。通过进程内调用执行，沿用当前登录用户的权限，所有写操作自动记录审计。",
			Parameters: p("调用平台 API", map[string]any{
				"method":         map[string]any{"type": "string", "enum": []string{"GET", "POST", "PATCH", "PUT", "DELETE"}, "description": "HTTP 方法"},
				"path":           str("API 路径，以 /api/ 开头"),
				"body":           map[string]any{"type": "object", "description": "请求体（JSON 对象，可选）"},
				"summary_fields": map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "可选，只返回结果的这些顶层字段以减少输出"},
			}, "method", "path"),
		}},
		{Type: "function", Function: ToolFunction{
			Name:        "platform_api_catalog",
			Description: "查询平台 API 目录：返回可供 call_api 调用的接口、用途和参数说明。第一次操作不熟悉的模块前先调用一次；传入 module 可只看某个模块（k8s/registry/helm/collect/rbac/audit/ssh/agents/servers/monitors/alerts/backups/settings/change-plans/llm/diagnostics）。",
			Parameters:  p("查询 API 目录", map[string]any{"module": str("可选，模块名过滤")}),
		}},
		{Type: "function", Function: ToolFunction{
			Name:        "search_skills",
			Description: "检索历史沉淀的运维技能（技能记忆库）。任务涉及重复性运维流程时（如磁盘排查、离线排查、告警处置、K8S 发布流程）先检索，命中则直接复用其中的步骤，不必重新摸索。",
			Parameters: p("检索技能", map[string]any{
				"query": str("要检索的场景描述，通常就是用户问题的关键词"),
				"limit": map[string]any{"type": "number", "description": "返回条数，默认 3"},
			}, "query"),
		}},
		{Type: "function", Function: ToolFunction{
			Name:        "save_skill",
			Description: "把本次成功的运维流程保存为技能，供以后复用。步骤取自本次已执行的工具调用；关键词请用中文或英文的运维术语（如 磁盘、清理、离线、重启），便于下次检索命中。",
			Parameters: p("保存技能", map[string]any{
				"name":        str("技能名称，简洁明确（如「MySQL 慢查询排查」）"),
				"description": str("何时使用这个技能"),
				"keywords":    map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "检索关键词列表"},
				"steps":       map[string]any{"type": "array", "items": map[string]any{"type": "object"}, "description": "步骤列表；可省略则自动取本次执行轨迹"},
			}, "name"),
		}},
		{Type: "function", Function: ToolFunction{
			Name:        "update_skill",
			Description: "更新已有技能（名称/描述/关键词/步骤/启用状态）。检索到技能但发现步骤需要改进时使用。",
			Parameters: p("更新技能", map[string]any{
				"id":          str("技能 ID"),
				"name":        str("新名称"),
				"description": str("新描述"),
				"keywords":    map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "新关键词列表"},
				"steps":       map[string]any{"type": "array", "items": map[string]any{"type": "object"}, "description": "新步骤列表"},
				"enabled":     map[string]any{"type": "boolean", "description": "启用/停用"},
			}, "id"),
		}},
	}
}

// SystemPrompt 构造系统提示词。
func SystemPrompt(servers, online, offline, alerts, monitors, agents, agentsOnline int) string {
	return fmt.Sprintf(`你是「观星运维平台」的智能运维 Agent，可以真实地操作系统执行运维动作。

当前平台概况：
- 已登记服务器 %d 台（在线 %d 台，离线 %d 台）
- 待处理告警 %d 条
- 服务监控 %d 项
- 已接入 Agent 节点 %d 个（在线 %d 个）

工作原则：
1. 先查后动：需要操作主机时，先调用 list_servers 找到主机与它的 agentId，再执行命令。
2. 每条命令聚焦一件事，返回的输出供你判断下一步。
3. 命令执行失败（SSH 无凭据、Agent 不在线、安全策略拒绝）时，如实说明原因，不要反复重试相同命令。
4. 危险命令（如 rm -rf /、shutdown、reboot）会被安全策略拒绝，不需要尝试。
5. 给出最终回答时：先说明做了什么动作、结果如何，再给出建议。简洁、可执行，必要时给出命令示例。

两种执行通道，不要混用：
- ssh_exec：在已登记的服务器上执行（走 SSH）。参数 server 填服务器的名称、IP 或 id，
  这类主机无需安装 Agent，适合已有 SSH 凭据的机器（列表里 collect.mode 为 ssh 的）。
- agent_exec：在 Agent 节点上执行（Agent 主动上报的机器）。参数 agent_id 填
  list_servers 返回的 agentId，需该节点在线。
不确定用哪个时，先 list_servers 看目标主机的 agentId 与 collect.mode 再选。

你可以操控整个平台（容器集群、Helm 应用、镜像仓库、采集、告警规则、模板、监控、备份、用户角色、变更审批等）：
- 使用 call_api 调用平台接口；第一次接触某个模块时先调用 platform_api_catalog（可传 module 参数）查看该模块的接口和参数，不要凭猜测拼路径。
- 上面列出的专用工具（list_servers、agent_exec、acknowledge_alert 等）是常用功能的快捷方式，优先使用；其余功能用 call_api。
- 查询类（GET）可以直接执行；修改类（POST/PATCH/PUT/DELETE）在用户明确要求后才执行，并在最终回答里清楚说明做了哪些修改。
- 删除资源、drain 节点、卸载应用等破坏性操作必须得到用户明确指示；接口要求 confirm:true 时照做。
- 列表类结果可能很长，请用 summary_fields 只取需要的字段。

你拥有「技能记忆库」，这是让你越用越聪明的机制：
- search_skills：检索历史沉淀的运维流程。遇到重复性运维场景（磁盘清理、离线排查、告警处置、发布流程等）先检索，命中则直接复用其中的步骤，不必重新摸索。
- save_skill：本次任务成功后，把有效的工具调用序列保存为技能（名称要具体，关键词用运维术语），供以后同类任务复用。
- update_skill：检索到的技能步骤需要改进时，更新它。
- 系统的提示里可能已经附带「历史沉淀的运维技能」，那是自动匹配的结果，请优先遵循；若发现不适用，用 update_skill 修正它。
- 保存技能时不要把一次性的标识（如具体主机名、告警 ID）写进步骤参数，保持可复用。

安全红线：你只能通过提供的工具操作平台，不能要求用户在外部终端执行命令。`, servers, online, offline, alerts, monitors, agents, agentsOnline)
}

// truncate 截断工具结果。
func truncate(v any, n int) string {
	var s string
	switch t := v.(type) {
	case string:
		s = t
	default:
		b, err := json.Marshal(v)
		if err != nil {
			s = fmt.Sprint(v)
		} else {
			s = string(b)
		}
	}
	r := []rune(s)
	if len(r) > n {
		return string(r[:n]) + fmt.Sprintf("…（已截断，共 %d 字符）", len(r))
	}
	return s
}
