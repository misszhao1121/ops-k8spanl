# 观星运维平台 · Go 重构方案与进展

> 目标：后端用 Go 重写，**前端完全不变**（43 个页面、全部 API 契约、WebSocket 协议保持一致）。
> 状态：阶段 1 完成（骨架 + 存储 + 认证 + 核心 API），已通过真实数据双跑验证。

## 目录结构

```
guanxing-go/
├─ cmd/server/main.go        # 主程序：路由注册、静态资源、启动
├─ internal/
│  ├─ config/                # .env / 环境变量加载（OS 优先）
│  ├─ store/                 # SQLite 存储层：建表、迁移、Upsert
│  ├─ db/                    # 业务数据模型（内存集合 + 异步落盘）
│  └─ httpapi/               # 路由、响应助手、认证会话
└─ bin/guanxing-go.exe       # 构建产物
```

## 已完成的等价能力

| 能力 | Node 版 | Go 版 | 状态 |
|---|---|---|---|
| 配置加载（.env + OS 优先） | `server.js` | `internal/config` | ✅ |
| SQLite 建表 + 列迁移 | `store.js` | `internal/store` | ✅ 表结构完全一致 |
| 整库加载 / 保存 | `store.load/saveAll` | `internal/db` | ✅ 共用同一个 guanxing.db，零数据迁移 |
| 会话登录（cookie） | `server.js` | `internal/httpapi/auth.go` | ✅ |
| 静态文件服务 | `staticFile` | `cmd/server/static.go` | ✅ 目录穿越防护 |
| `/api/health` `/api/session` `/api/login` `/api/logout` | `server.js` | `cmd/server` | ✅ 契约一致 |
| `/api/state` `/api/dashboard` | `server.js` | `cmd/server` | ✅ 字段名零差异 |
| 服务器/监控/告警/规则/模板/巡检/备份/设置 | `server.js` | `cmd/server/business.go` | ✅ |
| 大模型接口 CRUD + 连接测试 | `server.js` | `cmd/server/llmroutes.go` | ✅ |
| 技能库 CRUD + 检索 | `server.js` | `cmd/server/skills.go` | ✅ |
| `/api/llm/chat` 问答 | `llm.js` | `internal/llm` | ✅ |
| `/api/llm/agent` Agent 执行 | `llm-agent.js` | `internal/agent` | ✅ 17 工具 + function calling |
| `/api/llm/agent/stream` SSE 流式 | （Node 未实现） | `cmd/server/llmroutes.go` | ✅ Go 侧新增 |
| RBAC 用户/角色/项目/权限 | `rbac.js` | `internal/rbac` | ✅ scrypt 参数与 Node 一致，可互验 |
| 审计日志 + 变更审批 | `audit.js` | `internal/audit` | ✅ |
| Agent 节点管理 + WebSocket | `agent-hub.js` `agent-ws.js` | `internal/agentws` | ✅ 协议一致（gx-agent.v1） |
| 采集数据源 / SSH 私钥 | `collector.js` | `cmd/server/platform.go` | ✅ |
| SSH 终端与文件管理 | `ssh-hub.js` | `internal/sshhub` | ✅ 复用系统 ssh/scp |
| 镜像仓库（Registry） | `registry-api.js` + `registry-client.js` | `internal/registry` | ✅ 真实 Harbor 验证 |
| Helm | `helm-api.js` + `helm.js` | `internal/helm` | ✅ |
| 采集执行器（SSH/Grafana/Zabbix） | `collector.js` | `internal/collector` | ✅ |
| **K8S（改用官方 client-go）** | `k8s-api.js` + `k8s-client.js` | `internal/k8s` | ✅ 真实集群验证 |
| K8S 终端 exec（WebSocket + SPDY） | `k8s-api.js` | `internal/k8s/execws.go` | ✅ 真机实测可用 |
| K8S 容器文件管理 | `k8s-api.js` | `internal/k8s/files.go` | ✅ |
| 平台诊断 | `diagnostics.js` | `cmd/server/diagnostics.go` | ✅ 15 项检查 |
| 镜像仓库凭据 / 镜像搜索 | `registry-api.js` | `internal/registry` | ✅ Harbor Search 对齐 |

**生产已由 Go 版接管（端口 3000）**，Node 版保留用于一键回退。

### Go 测试覆盖

```
internal/llm       7 例：地址归一化、密钥加解密、tool_calls 解析、SSE、Azure 路径、HTTP 错误
internal/skills   10 例：检索命中、成功率加权、停用过滤、提示渲染、步骤提取、关键词猜测
internal/agent     9 例：工具定义、危险命令、工具循环、技能注入与统计、越界拦截、LLM 异常
internal/rbac      6 例：权限匹配、内置角色、有效权限、密码加解密、项目范围、持久化
internal/audit     5 例：记录与过滤、统计、导出、变更单生命周期
internal/registry  8 例：挑战解析、Bearer 流程、catalog、digest、镜像引用解析、Store
internal/helm      5 例：index 解析、版本排序、拉取索引、Store
internal/collector 6 例：SSH 缺参、Grafana 帧解析、Zabbix、Store、指纹
internal/store     4 例：JSON 列解码、行解码、未知表、多轮编码幂等性（关键回归）
internal/db        1 例：写入→重开→读回
```

`go vet ./...` 无告警，`go test ./...` 全绿（55 例）。

## 关键结论（踩过的坑）

### 1. 两套服务不能同时写同一个 SQLite 文件 ⚠️

Node 版与 Go 版都把整个库读进内存，任何写操作后 `persist()` 会把**整个内存快照**写回 SQLite。
因此**两进程同时运行会互相覆盖数据**（实测：Go 写入的规则被 Node 的 persist 覆盖）。

**规则**：灰度切换时必须**独占**数据库 —— 停 Node 再起 Go（或反之），不可并行写。
（若将来要并行，需改成行级增量写或引入文件锁。）

### 2. `metrics` 表的排序列

Node 版 SQLite（`node:sqlite`）支持 `ORDER BY seq`（rowid 别名）；
`modernc.org/sqlite` 不认 `seq`，Go 版改用 `ORDER BY rowid`，插入顺序一致。

### 3. `metrics` 之外的坑：包级变量遮蔽

Go 里 `cfg, err := config.Load(dir)` 会**创建局部变量遮蔽包级 `cfg`**，导致运行时空指针。
必须写成 `loaded, err := ...; cfg = loaded`。

### 4. 路由中间件按注册顺序生效

公开接口（login/health）必须在 `Use(requireAuth)` **之前**注册，
否则登录接口自己会被鉴权拦截（Go 的 `Router.Use` 已改为只影响后续注册的路由）。

### 5. 部署目录与工作目录分离

Go 版通过 `-dir` 参数指定部署目录（读取该目录的 `.env` 与 `data/`），
不能假设 `.env` 在进程工作目录。

### 6. Windows 控制台编码

Go 的 `log` 输出中文在 Windows 控制台是 GBK，管道里会乱码。
不影响功能；如需可加 `SetConsoleOutputCP(65001)` 或改用英文日志。

### 7. store 的键名约定：驼峰优先

`store.js` / `internal/store` 写入时用 `row[camel(col)]` 取值。
`KEYMAP` 中 `createdAt → created_at` 意味着**行对象必须用驼峰键 `createdAt`**，
否则该列会写成 NULL（曾导致 Node 版技能的 `created_at` 全为 null）。

Go 版 `rowValue()` 兼容驼峰与蛇形两种键名，避免同类问题。

### 8. 技能/大模型接口的时间字段

API 输出统一为**驼峰** `createdAt` / `updatedAt`（与 Node 版 `{...row}` 透传一致），
数据库列为蛇形 `created_at` / `updated_at`。

### 9. Agent 工具参数缺失的坑

Go 的 `fmt.Sprint(nil)` 得到 `"<nil>"`（不是空串）。
若直接用作过滤条件（如 `status != "<nil>"`），会导致列表查询全部落空。
统一用 `argStr()` 读取参数，缺失返回空串。

### 10. 同轮重复工具调用

模型可能对同一工具重复调用（如连续 3 次 `list_servers`）。
Go 版在单次任务内按「工具名 + 参数」缓存结果，第二次起直接复用，
既省时间也减少模型上下文膨胀。

## 切换状态（已执行灰度切换）

1. ✅ 全部模块迁移完成（LLM/Agent/技能库、RBAC/审计/审批、SSH、Registry、Helm、
   采集执行器、K8S、诊断）
2. ✅ Node 与 Go 用同一套 API 契约用例双跑，逐字段比对（45/45 一致）
3. ✅ 停 Node → 起 Go（独占数据库）→ 生产端口 3000 由 Go 接管
4. 保留 Node 版可执行文件，一键回退：

```powershell
# 回退到 Node 版（先停 Go）
Get-Process -Name guanxing-go -EA SilentlyContinue | Stop-Process -Force
cd E:\industai\guanxing-intelligent-ops
$env:PORT = "3000"; node server.js
```

## 验证（已完成）

| 项目 | 结果 |
|---|---|
| **全量 API 契约对比（Node 3000 vs Go 3100）** | **45/45 端点顶层字段全部一致** |
| K8S 资源行字段（12 类） | pods/nodes/deployments/statefulsets/daemonsets/jobs/cronjobs/services/ingresses/configmaps/secrets/persistentvolumeclaims 全部一致 |
| K8S 核心端点（7 个） | contexts/discovery/object/logs/crds/events/summary 全部一致 |
| 真实 K8S 集群 | 5 节点 / 71 命名空间 / 560+ Pod，与 Node 版完全一致 |
| 终端 exec | WebSocket 带 v4.channel.k8s.io 子协议，真实执行命令并回显 ✅ |
| 容器文件管理 | 列目录 22 项，kind/size/mtime/mode 正确 ✅ |
| 真实 Harbor 镜像仓库 | 连接测试 OK、搜索命中 14 个镜像（与 Node 一致） |
| **生产验证（Go 接管 3000）** | 核心 API 23/23、静态资源 4/4、K8S、exec、文件管理全部正常 |
| 浏览器实测 | headless Chrome 登录后无 JS 错误，主界面完整渲染（54 导航项） |
| Go 单测 | 55 例全绿，`go vet` 无告警 |

### 启动方式

```powershell
# 生产（当前：Go 版已接管 3000）
cd E:\industai\guanxing-intelligent-ops
$env:PORT = "3000"
.\guanxing-go.exe -dir E:\industai\guanxing-intelligent-ops

# 回退到 Node 版（先停 Go，再起 Node；两版不可同时写同一个 SQLite）
```

## 构建与运行

```powershell
cd E:\industai\worker_space\guanxing-go
go build -o bin\guanxing-go.exe .\cmd\server
go test ./...
```

## 依赖

- `modernc.org/sqlite` — 纯 Go SQLite（无需 CGO，适配当前 GOARCH=386 环境）
- `golang.org/x/crypto` — scrypt 密码哈希
- `github.com/gorilla/websocket` — Agent WebSocket 与 K8S exec WebSocket
- `gopkg.in/yaml.v3` — Helm index / kubeconfig 解析
- `k8s.io/client-go`、`k8s.io/api`、`k8s.io/apimachinery`、
  `k8s.io/apiextensions-apiserver` — K8S 官方客户端

> 注：当前 Go 工具链为 `GOARCH=386`（32 位）。client-go 在 386 下已实测可正常
> 编译并连接真实集群；正式部署仍建议安装 64 位 Go 并交叉编译 `GOARCH=amd64`。

## 关键教训（本次灰度切换踩的坑）

### ⚠️ JSON 列读回必须按列类型解码（严重，曾损坏数据）

Go 版 `ScanRows` 一度把 `json` 列当普通字符串读出，而写库时 `valueForCell`
又做 `json.Marshal` —— 每轮「读→写」多包一层转义，5 轮后数据变成
`"\"\\\"\\\\\\\"...`。`bool` 列同样被读成 0/1 而非布尔值。

**修复**：`store.Table()` 读取整表后按表定义逐列解码（json → Unmarshal，
bool → truthy），新增 `TableOne()`；并修复了存量数据
（备份保留在 `guanxing.db.bak-20261217-111244`）。
新增 `internal/store/rows_test.go` 4 例回归测试（含多轮编码幂等性）。

**教训**：ORM/存储层的「类型语义」必须与 Node 版严格对齐，不能只看表结构；
灰度切换后一定要对 JSON 列做一次真实数据核验。

## 构建与运行

```powershell
cd E:\industai\worker_space\guanxing-go
go build -o bin\guanxing-go.exe .\cmd\server
go test ./...
```

## 依赖

- `modernc.org/sqlite` — 纯 Go SQLite（无需 CGO，适配当前 GOARCH=386 环境）
- `golang.org/x/crypto` — scrypt 密码哈希
- `github.com/gorilla/websocket` — Agent WebSocket 服务端

> 注：当前 Go 工具链为 `GOARCH=386`（32 位）。部分现代库只出 amd64/arm64，
> 选依赖时需确认；正式部署建议安装 64 位 Go 并交叉编译 `GOARCH=amd64`。
