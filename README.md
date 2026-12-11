# 观星 Intelligent Ops · 运维管理系统

基于截图实现的可运行 **中文版全栈 MVP**。UI 采用原生 HTML/CSS/JS + Canvas，后端采用 Node.js 原生 HTTP 服务，**无 npm 第三方依赖**；数据持久化为 `data/store.json`，便于快速本地运行。

> **演示与真实数据的边界：** 演示模式第一次启动自动导入 24 台演示服务器、示例告警和 24 小时趋势数据。服务器的真实 CPU、内存、磁盘可通过附带 Linux Agent 接入；HTTP(S) 服务检查是真实网络请求；“AI 巡检”和运维问答目前是**规则引擎**，不是大模型；资源拓扑是基于资产清单的逻辑视图，不是网络自动发现。请勿将该 MVP 直接视为生产级 CMDB / AIOps 平台。

## 存储引擎（sqlite / PostgreSQL / MySQL）

平台数据（服务器、告警、监控、模板、规则、巡检、备份索引、日志、指标、设置）默认存入 **SQLite**（Node 22+ 内置 `node:sqlite`，零依赖），也可切换 PostgreSQL 或 MySQL：

```env
DB_DRIVER=sqlite          # 默认；数据文件在 DATA_DIR/guanxing.db（可用 SQLITE_PATH 覆盖）
# DB_DRIVER=pgsql
# DATABASE_URL=postgres://user:pass@127.0.0.1:5432/guanxing
# DB_DRIVER=mysql         # 需先 npm i mysql2
# DATABASE_URL=mysql://user:pass@127.0.0.1:3306/guanxing
```

- 三种引擎共用同一套表结构与列名；布尔在 sqlite/mysql 存 0/1、pg 存 BOOLEAN，JSON 列统一以文本存储。
- 写回经串行队列执行（sqlite 事务包裹；pg/mysql 逐表同步），失败只记录日志不阻塞接口。
- K8S 集群凭据仍独立存放于 `DATA_DIR/k8s-clusters.json`，与数据库引擎无关，不进入数据库与备份。
- pgsql 驱动已在项目 `node_modules` 中随附（`npm i pg`），mysql 驱动需在有网环境执行 `npm i mysql2`。

## 演示数据与正式模式

- 默认（`DEMO_MODE=0`）**不含任何演示数据**：首次初始化只有 3 条告警规则、1 个通用模板和一条系统日志。
- 需要演示数据时显式设置 `SEED_DEMO=1` 启动一次即可注入（仅首次空库时生效）。
- 正式模式强制要求 `ADMIN_PASSWORD`（≥12 位），未设置或过短时服务拒绝启动；所有接口（除 health/session/login）需登录。
- 切换正式模式后浏览器会进入登录页；会话 cookie 有效期 24 小时。

## 快速启动

要求 Node.js 20 或更新版本，Linux/macOS/Windows 均可运行服务端（Agent 仅 Linux）。

```bash
cd guanxing-intelligent-ops
cp .env.example .env   # Windows 可手动复制文件
npm start
# 浏览器打开 http://127.0.0.1:3000
```

无需执行 `npm install`。生产模式首次启动为空数据集，不会导入虚拟主机。默认 `DEMO_MODE=1` 为**无登录本地演示**，`HOST=127.0.0.1` 只监听本机，不应直接暴露公网。修改 `.env` 后重启服务。

### Docker 快速启动

安装 Docker 与 Compose 后，在项目目录执行：

```bash
docker compose up --build -d
# 打开 http://127.0.0.1:3000
```

Compose 默认仅把服务绑定到主机的 `127.0.0.1`，数据保存在 Docker 命名卷。部署公网时需单独配置 HTTPS 反向代理和鉴权，不要直接将演示模式端口发布到公网。

运行测试：

```bash
npm test
```

## 已实现模块

| 模块 | 功能 | 数据来源 |
| --- | --- | --- |
| 运行总览 | 顶部 KPI、24 小时资源折线图、告警分布、核心资源状态、风险与高负载节点、最新动态 | 演示种子 / Agent / API |
| 服务器 | 搜索、筛选、新增、编辑、删除、详情、分组、模板关联、指标与心跳 | 真实 CRUD + Agent 上报 |
| 服务监控 | HTTP(S) URL 登记、修改、启停、手动检测、响应时间、自动异常告警 | 真实 HTTP 检测 |
| 监控模板 | 增删改、阈值配置、服务器关联 | 持久化数据 |
| 资源拓扑 | 可点击的服务器逻辑拓扑，在线离线颜色区分 | 资产清单推导 |
| 观星 AI 运维 | 运维建议、本地规则问答、跳转巡检 | **规则引擎，非大模型** |
| AI 巡检中心 | 执行 CPU / 内存 / 磁盘 / 心跳 / 服务状态检测并生成建议 | **规则引擎** |
| 日志中心 | 平台审计/操作事件、搜索、类型筛选、CSV 导出 | 持久化数据 |
| 备份巡检 | 手动 JSON 快照、列表、下载 | 本地文件 |
| 告警中心 | 人工告警、严重等级、确认、恢复、重新打开、搜索筛选 | 持久化数据 |
| 告警规则 | CPU、内存、磁盘的阈值规则 CRUD、启停与 Agent 到达时触发 | 规则评估 |
| 分析报告 | 可用率快照、告警总量、资源分组、趋势分析、资产 CSV | 汇总数据 |
| 平台健康 | API、在线主机、运行时间、Agent 配置状态、上线自检 | 服务运行状态 |
| 系统设置 | 平台品牌、标题、自动刷新频率；鉴权模式退出登录 | 持久化数据 |

## K8S 可视化管理（容器平台）

新增「容器平台」分组，直连 kube-apiserver（无需安装 kubectl），支持多集群：

| 页面 | 能力 |
| --- | --- |
| 集群接入 | 粘贴 kubeconfig 接入多个集群；测试连接、切换 context、编辑备注、移除 |
| 集群总览 | 版本、节点/容器组健康、CPU·内存实时用量与 Requests、工作负载异常、命名空间负载、最近事件 |
| 节点管理 | 角色、地址、系统/运行时、实时与请求水位、Pod 数、封锁/解除封锁、驱逐、标签、详情与事件、**节点终端（宿主机 chroot）** |
| 工作负载 | Deployment / StatefulSet / DaemonSet / ReplicaSet / Job / CronJob；副本调整、滚动重启、暂停恢复、镜像变更、回滚（含版本历史）、删除 |
| 容器组 | 状态归一化（CrashLoopBackOff / ImagePullBackOff / Evicted 等）、实时 CPU·内存、容器明细、日志查看与过滤、**进入容器终端（可选 bash / sh 等）**、**文件管理（查看/编辑/上传/下载/删除/重命名/新建目录）**、事件、YAML |
| 服务与路由 | Service（含 Endpoints 后端挂载、HPA）、Ingress 转发规则与 TLS、EndpointSlice |
| 存储管理 | PVC / PV / StorageClass / VolumeAttachment，未绑定 PVC 高亮提示 |
| 配置与密钥 | ConfigMap、Secret（默认不展示值）、ServiceAccount、RBAC 角色与绑定、LimitRange、ResourceQuota、PDB |
| 事件中心 | 跨命名空间事件流，按级别/命名空间/关键字过滤，CSV 导出 |
| 自定义资源 | 列出 CRD 并直接浏览其实例（自动资源发现，含 HelmChart 等 operator 资源） |
| 清单部署 | 多文档 YAML apply（等价 kubectl apply）、dry-run 校验、从集群复制现有对象改写 |
| API 调试台 | 任意路径的 GET/POST/PUT/PATCH/DELETE，支持 JSON 与 YAML，用于排查 CRD 与 subresource |

### 进入容器终端（kubectl exec 等价）

容器组列表、工作负载详情的关联 Pod 表格、以及节点 Pod 列表都有「终端」按钮：

1. 点击后系统会在该容器内执行一次只读探测（`[ -x /bin/bash ] && …`），**列出容器里真实存在的 shell** 供选择：`/bin/bash`、`/bin/sh`、`/bin/zsh`、`/bin/dash`、`/bin/ash`（Alpine）、`/busybox`、`/bin/tcsh`、`/bin/csh`、`/bin/ksh`。探测失败时回退到 `/bin/sh`、`/bin/bash`，也可手动填写其它路径。
2. 多容器 Pod 会先让你选容器。
3. 确认后打开内嵌终端（自研 vt100 渲染器，无第三方依赖）：支持颜色与加粗、备用屏（vim / top / less 可用）、光标定位、窗口尺寸实时回传（改变浏览器窗口大小会同步 `resize`）、`Ctrl+C` 中断、`Ctrl+D` 退出、粘贴、选中文字后 `Ctrl+C` 复制、以及“复制画面 / 清屏 / 重新适配”。输入 `exit` 退出。

实现要点：浏览器无法为 WebSocket 附加 `Authorization`，因此先用已鉴权的 HTTP 请求换取 **60 秒有效的一次性票据**，再用票据建立 `/api/k8s/exec?t=…` 通道；平台作为中继，在浏览器与 kube-apiserver 之间转发 `v4.channel.k8s.io`（必要时自动回退 `base64.channel.k8s.io`）通道帧。空闲 30 分钟自动断开，每集群最多 8 个并发终端。

> **安全提示**：进入容器等同于在该容器内执行任意命令，可以绕过“只读模式”直接改文件系统，因此它与写操作**共用同一个开关**：`K8S_ALLOW_MUTATIONS=0` 时终端按钮被禁用，`/shells` 与 `/exec-ticket` 返回 403，WebSocket 升级也会被拒绝。所有 shell 探测与进入终端的动作都写入日志中心（类型 `k8s`）。终端不经过平台执行任何“预设命令”，输入什么完全由操作者决定，请务必在授权范围内操作。


### 接入集群

1. 打开「容器平台 → 集群接入 → 接入集群」，粘贴 kubeconfig 全文（Rancher 下载的 `https://mgr…/k8s/clusters/c-xxx` 形式可直接使用）。
2. 支持 token、客户端证书、`username/password`、`exec` 插件（`aws eks get-token`、`gke-gcloud-auth-plugin`、`kubelogin` 等）、`insecure-skip-tls-verify`、`proxy-url` 与 `HTTPS_PROXY` / `NO_PROXY` 环境变量（HTTP CONNECT 与 SOCKS5 隧道）。
3. 一个 kubeconfig 中的多个 context 会列在集群表中，可在页面顶部下拉直接切换。

### 凭据与安全边界

- 集群凭据单独保存在 `DATA_DIR/k8s-clusters.json`，**不进入 `store.json`**，因此 `/api/state` 与「备份巡检」快照都不会带出密钥；前端接口返回的凭据字段一律脱敏（只回传“已配置 CA/证书/Token”这类布尔摘要）。
- 破坏性动作（删除、驱逐、apply、调试台写请求、整体 PUT）需要界面勾选确认，服务端强制校验 `confirm=true`。
- 所有 K8S 操作写入「日志中心」（类型 `k8s`），可检索与导出。
- 环境变量：

```env
K8S_ALLOW_MUTATIONS=1      # 0 = 纯只读模式，任何变更请求返回 403（默认 1）
K8S_ALLOW_FILE_IMPORT=0    # 1 = 允许在界面填写服务器本机路径导入 kubeconfig（有任意文件读取风险）
K8S_ALLOW_EXPORT=0         # 1 = 允许在界面导出已保存的 kubeconfig（明文）
K8S_ALLOW_HTTP_CLUSTERS=0  # 1 = 允许接入 http:// 集群地址（默认强制 https）
```

- `k8s-clusters.json` 含明文凭据，请按密钥文件标准控制权限（Linux 建议 `chmod 600`），并将其纳入独立备份；公网部署务必关闭 `DEMO_MODE` 并配置 HTTPS。
- 终端已知限制：仅走 WebSocket 通道（`v4.channel.k8s.io`，必要时回退 `base64.channel.k8s.io`），未实现 kubectl 也会协商的 SPDY 备用通道——主流集群与 Rancher 代理均支持 WebSocket；终端为固定网格渲染，**没有回看缓冲区（scrollback）**，历史输出被滚出屏幕后无法上翻，需要历史记录时请用「容器日志」；中文等宽字符按单格处理，个别全屏程序（如 `vim` 的双宽对齐）可能有轻微错位；未做终端会话录制；仅实现 `exec`，未实现 `attach`/`port-forward`。
- 其它依赖：实时指标依赖集群的 metrics-server；事件保留时长受 kube-apiserver `--event-ttl` 限制（默认约 1 小时）；资源发现结果缓存 2 分钟。


## 接入真实 Linux 监控

1. 在服务端的 `.env` 中设置随机的 `AGENT_TOKEN`，并配置真实的服务端地址和 HTTPS。
2. 在管理后台「服务器」中先创建服务器；记下详情中该服务器的 ID，例如 `node-01`。
3. 将 `agent/agent.py` 复制到这台 Linux 主机，运行：

```bash
export GUANXING_SERVER='https://ops.example.com'
export GUANXING_NODE_ID='node-01'
export GUANXING_AGENT_TOKEN='与后端环境变量相同的令牌'
python3 agent/agent.py --once
# 连续上报（建议 systemd 管理，默认每 60 秒）：
python3 agent/agent.py --interval 60
```

Agent 仅依赖 Python 3 标准库，读取 `/proc/stat`、`/proc/meminfo` 和 `shutil.disk_usage('/')`，使用 token 调用 `POST /api/agent/report`。要求提供 Node ID 或匹配 IP；未知主机不会自动入库。默认 **3 分钟以上无心跳** 会在 UI 中显示离线。Agent 仅上报指标，不会执行远程命令。

手动通过 curl 接入第三方监控（适合验证）：

```bash
curl -X POST http://127.0.0.1:3000/api/agent/report \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $AGENT_TOKEN" \
  -d '{"id":"node-01","cpu":21.4,"memory":48.5,"disk":62.1}'
```

## HTTP 服务监控

后台新建 HTTP(S) 监控后点击「立即检查」将请求 URL，检查响应码及耗时；检查失败会创建告警。要启用服务端每 30 秒轮询到期的启用监控，在 `.env` 中设置：

```env
MONITOR_ENABLED=1
```

监控项可独立配置周期（30-3600 秒）。默认阻止 localhost、常见私网/保留 IP 的直接访问，并检查域名解析所得 IP；如必须检查内网服务，可以**在可信私网部署环境**设置 `ALLOW_PRIVATE_MONITORS=1`。此 MVP 已阻止私网地址直接输入及多数 DNS 私网解析场景，但未实现绑定已验证的目标 IP 或出口沙箱，仍可能受到 DNS 重绑定等复杂 SSRF 攻击；生产环境必须配置网络层 egress ACL。默认不会自动发起监控请求。

## 关闭演示模式 / 开启管理密码

公网或局域网多人访问时，请将 `.env` 修改为：

```env
DEMO_MODE=0
HOST=0.0.0.0
PORT=3000
ADMIN_PASSWORD=设置至少12位的高强度随机密码
AGENT_TOKEN=设置独立随机长令牌
MONITOR_ENABLED=1
COOKIE_SECURE=1
```

通过 **HTTPS 反向代理** 转发 3000 端口，请配置 TLS；`COOKIE_SECURE=1` 要求浏览器通过 HTTPS 访问。登录会产生安全随机、HttpOnly、SameSite=Strict session cookie，进程重启后失效。请为管理后台配置 IP 白名单、防火墙，并使用外部网关/身份管理系统加强权限控制。此 MVP 只有单个管理员身份，不包含 RBAC、LDAP、SSO、审计不可变存储或分布式高可用。

## API 概览

除 `/api/health`、`/api/session`、`/api/login`、`/api/agent/report` 外，所有 API 仅演示模式或登录后可访问。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/state` | 当前完整前台数据 |
| GET | `/api/dashboard` | 汇总 KPI 与趋势 |
| POST/PATCH/DELETE | `/api/servers`、`/api/servers/:id` | 主机管理 |
| POST | `/api/agent/report` | Linux Agent 带 Bearer Token 上报 |
| POST/PATCH/DELETE | `/api/monitors`、`/api/monitors/:id` | 服务监控配置 |
| POST | `/api/monitors/:id/check` | 发起 HTTP 检查 |
| POST/PATCH | `/api/alerts`、`/api/alerts/:id` | 创建 / 处理告警 |
| POST/PATCH/DELETE | `/api/rules`、`/api/rules/:id` | 告警规则 |
| POST/PATCH/DELETE | `/api/templates`、`/api/templates/:id` | 监控模板 |
| POST | `/api/inspections/run` | 规则巡检 |
| POST | `/api/backups` | 创建平台 JSON 数据快照 |
| GET | `/api/backups/:id/download` | 下载快照 |
| PATCH | `/api/settings` | 平台基本设置 |
| GET | `/api/reports/export` | 导出服务器资产 CSV |
| GET | `/api/health` | 服务健康探针 |

K8S 接口统一挂在 `/api/k8s` 前缀下（同样受登录鉴权保护，凭据永不下发到前端）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET / POST | `/api/k8s/clusters` | 集群列表 / 导入 kubeconfig |
| PATCH / DELETE | `/api/k8s/clusters/:id` | 修改集群 / 移除凭据（需 confirm） |
| POST | `/api/k8s/clusters/:id/test` | 连通性与版本探测 |
| GET | `/api/k8s/clusters/:id/summary` | 集群总览（节点、容量、指标、事件） |
| GET | `/api/k8s/clusters/:id/resources` | 任意资源列表（kind / namespace / labelSelector） |
| GET | `/api/k8s/clusters/:id/object` `describe` `logs` `events` `metrics` `discovery` `crds` `search` | 单对象 / 详情 / 日志 / 事件 / 指标 / 资源发现 / CRD / 搜索 |
| PATCH / PUT / DELETE | `/api/k8s/clusters/:id/object` | 修改 / 整体替换 / 删除对象（写操作需 confirm） |
| POST | `/api/k8s/clusters/:id/apply` | 多文档 YAML 清单（支持 dryRun） |
| GET | `/api/k8s/clusters/:id/shells` | 探测容器内可用 shell（只读探测） |
| POST | `/api/k8s/clusters/:id/exec-ticket` | 换取一次性终端票据（60 秒有效） |
| WS | `/api/k8s/exec?t=<ticket>` | 进入容器终端（v4 通道中继，需票据 + 登录态） |
| POST | `/api/k8s/clusters/:id/action` | scale / restart / rollback / revisions / pause / suspend / cordon / uncordon / drain / image / label / annotate |
| POST | `/api/k8s/clusters/:id/raw` | API 调试台（任意路径与方法） |

## 文件结构

```text
guanxing-intelligent-ops/
├── server.js               Node.js API / 登录 / 持久化 / 监控
├── k8s-api.js              K8S 模块路由（集群接入、资源、动作、exec 中继、审计）
├── k8s-client.js           kubeconfig 解析 + 零依赖 K8s HTTP/WebSocket 客户端（含 YAML 子集）
├── Dockerfile / compose.yaml 容器启动配置
├── public/
│   ├── index.html           前台入口
│   ├── style.css            完整响应式中文 UI
│   ├── app.js               页面、图表和交互逻辑
│   ├── k8s.js               容器平台页面（12 个视图）
│   └── term.js              终端仿真器（vt100 网格 + 浏览器绑定层）
├── agent/agent.py          Linux 指标采集器
├── tests/server.test.js    API 自动测试
├── tests/k8s.test.js       K8S 模块测试（内置假 API Server，不连接真实集群）
├── tests/ws.test.js        WebSocket 编解码与 exec 通道（与 Node 内置实现交叉验证）
├── tests/term.test.js      终端仿真器单元测试
├── tests/term-dom.test.js  终端浏览器绑定层测试（DOM 桩）
├── tests/exec.test.js      进入容器终端端到端测试（假 apiserver + 真实 WebSocket）
├── data/                   启动自动生成 store.json；k8s-clusters.json 保存集群凭据
├── .env.example            环境变量示例
└── package.json            无第三方依赖
```

## 已知限制与下一步生产化

- 使用本地 JSON 文件，不适合多实例并发写入；建议升级为 PostgreSQL、Redis、事务与完整审计流水。
- Linux Agent 采样当前 `/` 文件系统；如果需要多磁盘、CPU 核心、网卡、进程、系统日志、网络带宽等指标，应扩展 Agent / 使用 Prometheus exporters。
- 历史数据只按最近 288 条记录存储，演示趋势由种子数据构造；真实生产需要时间序列数据库（Prometheus / VictoriaMetrics）。
- 当前巡检通过明确阈值规则输出风险，没有大模型；需要真正 AI 时再接入受控 LLM 端点、操作审批、知识库和工单链路。
- 自动探测仅支持 GET 与预期 HTTP 状态码；尚不支持 TCP、ICMP、TLS 到期检查、DNS 检查及复杂服务发现。
- 目前仅手动快照，尚未支持自动定时备份、保留策略、加密和一键恢复。
- 自带简单会话鉴权，仅适合 MVP。正式环境应接入统一身份验证、权限管理、反向代理限流、网络隔离、CSRF 防护及可观测性服务。

未经生产安全审查前，建议仅在内网测试。
