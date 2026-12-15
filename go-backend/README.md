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
| `/api/health` `/api/session` `/api/login` `/api/logout` | `server.js` | `cmd/server` | ✅ 契约一致 |
| `/api/state` `/api/dashboard` | `server.js` | `cmd/server` | ✅ 字段名零差异 |
| `/api/llm/providers` CRUD + 连接测试 | `server.js` | `cmd/server/llmroutes.go` | ✅ 契约一致 |
| `/api/llm/skills` CRUD + 检索 | `server.js` | `cmd/server/skills.go` | ✅ 契约一致（含 rate/createdAt 字段） |
| `/api/llm/chat` 问答 | `llm.js` | `internal/llm` | ✅ |
| `/api/llm/agent` Agent 执行 | `llm-agent.js` | `internal/agent` | ✅ 17 工具 + function calling |
| `/api/llm/agent/stream` SSE 流式 | （Node 未实现） | `cmd/server/llmroutes.go` | ✅ Go 侧新增 |
| 技能库检索 / 成功率加权 | `llm-skills.js` | `internal/skills` | ✅ 行为一致 |
| 告警规则增删 | `server.js` | `cmd/server` | ✅ |

### Go 测试覆盖

```
internal/llm     7 例：地址归一化、密钥加解密、tool_calls 解析、SSE、Azure 路径、HTTP 错误
internal/skills 10 例：检索命中、成功率加权、停用过滤、提示渲染、步骤提取、关键词猜测
internal/agent   9 例：工具定义、危险命令、工具循环、技能注入与统计、越界拦截、LLM 异常
internal/db      1 例：写入→重开→读回
```

`go vet ./...` 无告警，`go test ./...` 全绿。

## 尚未迁移（按优先级）

| 模块 | Node 版规模 | 难度 | 说明 |
|---|---|---|---|
| SSH 终端/文件 | `ssh-hub.js` 294 + `ssh-channel.js` 48 | 中 | 走系统 ssh/scp，Go 侧调 os/exec |
| Agent WebSocket | `agent-hub.js` 232 + `agent-ws.js` | 中 | 需保持与 agent/agent.py 的帧协议一致 |
| Registry | `registry-api.js` 396 + `registry-client.js` 485 | 中 | 镜像仓库 HTTP API |
| Helm | `helm-api.js` 192 + `helm.js` 278 | 中 | |
| K8S | `k8s-api.js` 1925 + `k8s-client.js` 781 | 高 | 建议改用官方 client-go，避免手写 kubeconfig/TLS |
| RBAC / 审计 / 巡检 / 采集 | 合计 ~1500 行 | 中 | |
| 静态文件服务 | `staticFile` | 低 | 前端资源直接复用现有 public/ 目录 |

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

## 切换方案（灰度）

1. Go 版补齐剩余模块，全部 API 用契约测试对齐
2. Node 与 Go 用**同一套 API 契约用例**双跑，逐字段比对
3. 停 Node → 起 Go（独占数据库）→ 前端零改动验证 43 个页面
4. 保留 Node 版可执行文件，一行命令回退：

```powershell
# 回退到 Node 版
Get-NetTCPConnection -LocalPort 3000 -State Listen | % { Stop-Process -Id $_.OwningProcess -Force }
cd E:\industai\guanxing-intelligent-ops; node server.js
```

## 构建与运行

```powershell
cd E:\industai\worker_space\guanxing-go
go build -o bin\guanxing-go.exe .\cmd\server
go test ./...

# 以部署目录的配置启动（换端口并行验证）
$env:PORT="3100"
.\bin\guanxing-go.exe -dir E:\industai\guanxing-intelligent-ops
```

## 依赖

- `modernc.org/sqlite` — 纯 Go SQLite（无需 CGO，适配当前 GOARCH=386 环境）
- `golang.org/x/crypto` — 密码哈希等
- `gopkg.in/yaml.v3` — kubeconfig 解析（K8S 阶段使用）

> 注：当前 Go 工具链为 `GOARCH=386`（32 位）。部分现代库只出 amd64/arm64，
> 选依赖时需确认；正式部署建议安装 64 位 Go 并交叉编译 `GOARCH=amd64`。
