# 数据与凭据（不入库）

本仓库**只包含源码**，不包含任何运行数据与凭据。

| 内容 | 说明 | 本地位置 |
| --- | --- | --- |
| `.env` | 管理员密码、数据库连接串等环境变量 | 部署目录根（已 `.gitignore`） |
| `data/guanxing.db` | SQLite 数据库（服务器/告警/日志等业务数据） | `DATA_DIR` 指定目录（已 `.gitignore`） |
| `data/k8s-clusters.json` | 集群 kubeconfig（含 Bearer Token / 客户端证书） | `DATA_DIR` 指定目录（已 `.gitignore`） |
| `data/backups/` | 运维数据快照 | `DATA_DIR` 指定目录（已 `.gitignore`） |
| `node_modules/` | 依赖 | 本地安装（已 `.gitignore`） |

## 首次部署

```bash
cp .env.example .env
# 编辑 .env，至少设置：
#   DEMO_MODE=0
#   ADMIN_PASSWORD=<至少 12 位强密码>
#   DATA_DIR=<数据目录>        # 数据库与集群凭据都写在这里
node server.js
```

数据目录建议放在仓库之外（例如 `/var/lib/guanxing`），避免误提交。

## 仓库内容

- `server.js` — HTTP 服务、鉴权、静态资源、REST API
- `store.js` — 存储抽象层（sqlite / pgsql / mysql）
- `k8s-api.js` — Kubernetes 可视化管理后端（资源查询、可视化编辑、终端、文件管理、节点调试）
- `k8s-client.js` — 零依赖 K8s 客户端（kubeconfig 解析、TLS/代理、WebSocket、YAML）
- `public/` — 前端（原生 JS，无构建步骤）
- `tests/` — 102 项测试
- `agent/agent.py` — Linux 主机指标采集 Agent
