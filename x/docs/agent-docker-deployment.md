# 面向 Agent 的 X Docker 部署操作手册

> 本文的「Agent」指被要求执行部署的自动化智能体，不是 X Agent 池中的 opencode profile。
>
> 目标：让 Agent 在最少人工确认下，可重复、可验证地完成 X 单节点 Docker 部署，并保留回滚和排障证据。

## 1. 适用范围

适用于：

- 在单台 Linux 主机上用 Docker Compose 部署一个 X 节点。
- X 连接 opencode：可以是 Compose 自带的 `opencode-1/2`（可选），也可以是外部已有的 opencode。
- Web 接入端与管理端拆分为两个端口：`8788`（聊天/WS/业务 API）和 `8789`（管理页面/管理 API）。
- 需要后续接入 Peer、使用 Web/API、动态管理 Agent 池。

不适用于：

- Kubernetes/Helm、多机自动扩缩容、服务发现。
- 由 X 拉起或重启 opencode 容器；X 只连接已存在的 opencode。
- 多跳联邦；当前协议只支持 A→B 一跳。

当前相关文件：

| 文件 | 作用 |
|---|---|
| `Dockerfile` | X 的 Node 24 Alpine 多阶段构建 |
| `docker-compose.yml` | `x` + `opencode-1` + `opencode-2` |
| `config/x.json` | X 主配置、Web/Admin 端口、Token、内置决策 Base URL |
| `config/agents.json` | 初始 opencode 实例清单 |
| `config/profiles.json` | 运行后由 Agent 池管理生成/维护，可能含 Token |
| `config/peers.json` | Peer 节点与公钥 |
| `config/keys/identity.json` | 本节点 RSA 身份，必须备份 |
| `web/index.html` | Web 接入页面（聊天） |
| `web/admin.html` | 管理端页面（Peer / Agent 池 / 指标） |
| `data/x.db` | SQLite 运行数据，位于 Docker volume |

## 2. 执行前检查

Agent 必须先确认以下条件，缺失时停止并询问用户：

1. 已取得仓库目录，默认在 `agentSchool/x`。
2. 宿主机已安装 Docker Engine 和 Compose v2：
   ```bash
   docker version
   docker compose version
   ```
3. 目标端口可用。Compose 默认把宿主机 `8788`（Web 接入）和 `8789`（管理端）映射到 X：
   ```bash
   ss -ltnp | grep -E ':(8788|8789)' || true
   ```
4. 已取得**内置决策 Agent 的 Base URL**。它必须由用户明确提供；不得改用第一个 agent 的地址，也不得自行猜测。
5. 已确认 opencode 的协议版本和认证方式：
   - v1：可选 Bearer `token`；
   - v2：HTTP Basic，用户名固定 `opencode`，需要用户提供 `password`；
   - 不确定时用 `version: auto` 探测 `/api/info`。
6. 已确认是否需要公网访问、域名和 TLS。若需要公网，要求用户提供域名/证书方案，不要自行假设；管理端 `8789` 尤其不应默认暴露公网。
7. 已确认 `authToken` 的来源。可以让用户提供，或生成后写入配置，但禁止把 Token 打印到日志、提交到 Git 或发到聊天中。
8. 已确认是否允许重启现有节点。若容器已经在运行，部署动作可能中断会话，必须先获得确认。

Agent 禁止执行：

- `docker compose down -v`：会删除 SQLite 和 workspace volume。
- 覆盖 `config/keys/identity.json`：会导致 Peer 指纹校验失败。
- 把 `config/profiles.json`、`config/keys/` 提交到 Git。
- 将 `opencode` 的 `4097` 端口暴露到公网。
- 将管理端 `8789` 无保护地暴露到公网；如必须远程访问，要求用户配置 TLS/反向代理/来源限制。
- 在未确认的情况下修改已有 `authToken`、Peer 公钥或生产配置。
- 自行给内置 `x-router` 填 Base URL，或把第一个 agent 的 Base URL 当作内置决策地址。

## 3. 部署流程

### 3.1 进入目录并检查工作区

```bash
cd agentSchool/x
pwd
git status --short
docker compose config -q
```

预期：

- `pwd` 以 `/x` 结尾。
- `git status` 中没有与本次部署无关的未提交改动；若有，先向用户确认，不要擅自清理。
- `docker compose config -q` 退出码为 0。

### 3.2 初始化配置与身份

如果 `config/x.json` 或 `config/keys/identity.json` 不存在，优先在宿主机用 Node 初始化：

```bash
npm install
npm run init -- --port 8788 --admin-port 8789 --decision-base-url http://opencode-1:4097
# 省略 --node-id 会自动生成随机 nodeId；不要复制其他实例的 x.json
```

如果宿主机没有 Node，可先用 Docker 构建 X 镜像再执行 init：

```bash
docker compose build x
docker compose run --rm --no-deps --entrypoint node \
  x dist/src/main.js init --dir /app/config --port 8788 --admin-port 8789 \
  --decision-base-url http://opencode-1:4097
```

初始化后必须检查：

```bash
ls -l config/keys/identity.json
```

`identity.json` 权限应为 `0600`。如果 config 目录由宿主机其他用户维护，记录实际属主，不要随意 `chmod 777`。

### 3.3 修改主配置

编辑 `config/x.json`，至少确认：

| 字段 | 要求 |
|---|---|
| `nodeId` | 联邦内唯一；`init` 默认自动生成随机值，不要复制其他实例的配置 |
| `host` | 容器内监听用 `0.0.0.0` |
| `port` | Web 接入端口，默认 `8788`；若修改，必须同步修改 Compose 端口映射 |
| `adminPort` | 管理端端口，默认 `8789`；Peer/Agent/指标只在该端口提供 |
| `authToken` | 强随机值，禁止保留 `change-me` |
| `dataDir` | 容器内保持 `data` 或绝对路径；需与 volume 对应 |
| `routing.peerSelection.decisionBaseUrl` | **必填**，内置决策 Agent `x-router` 的 Base URL；首次启动前由用户填写 |

生成强 Token 的示例（不要把输出写入日志）：

```bash
openssl rand -hex 32
```

将结果写入 `config/x.json` 的 `authToken`。若用户在受控环境提供了 Token，直接使用用户值。

内置决策 Agent 的 Base URL 也必须写入 `config/x.json`：

```json
{
  "routing": {
    "peerSelection": {
      "provider": "agent-pool",
      "decisionProfile": "x-router",
      "decisionBaseUrl": "http://opencode-1:4097"
    }
  }
}
```

注意：

- `decisionBaseUrl` 必须由用户提供，不能省略，也不能用第一个 agent 代替。
- 如果已有 `config/profiles.json` 且其中存在 `x-router.baseUrl`，可以沿用；否则启动会报 `missing built-in decision agent base URL`。
- 启动后可在管理端 `http://<host>:8789` 的「Agent 池」修改内置决策 Agent 的 Base URL。

### 3.4 配置 opencode 地址

先确认 opencode 是外部已有实例，还是使用 Compose 自带的可选实例：

- 外部实例：填写 X 容器可访问的地址（例如 `http://10.0.0.5:4097` 或内网 DNS）；不要写 `127.0.0.1`。
- Compose 自带实例：使用服务名 `http://opencode-1:4097` / `http://opencode-2:4097`，并确保启动时带了 `--profile opencode`。

编辑 `config/agents.json`：

```json
{
  "instances": [
    {
      "id": "oc-1",
      "baseUrl": "http://opencode-1:4097",
      "tags": ["default"],
      "maxConcurrency": 2,
      "enabled": true
    }
  ]
}
```

如果需要第二个实例，可增加：

```json
{
  "id": "oc-2",
  "baseUrl": "http://opencode-2:4097",
  "tags": ["gpu"],
  "maxConcurrency": 1,
  "enabled": true
}
```

注意：

- 不要写 `http://127.0.0.1:4097`，那会指向 X 容器自身。
- 同一 opencode 进程可由多个 profile 共享，但 `instanceId` 要一致。
- v1 有访问 Token 时，在实例配置中增加 `token`（Bearer）。
- v2 使用 `password`（Basic，用户名固定 `opencode`），建议明确写 `version: "v2"`；不确定时写 `version: "auto"`。
- v2 示例：

```json
{
  "id": "oc-v2",
  "baseUrl": "http://opencode-1:4097",
  "password": "<opencode-v2-password>",
  "version": "v2",
  "tags": ["default"],
  "maxConcurrency": 2,
  "enabled": true
}
```

- 不要在未确认的情况下把 X 的 `authToken` 填到 opencode 的 `password`/`token` 字段；两者是不同系统。
- 内置 `x-router` 不是普通实例：Profile ID/实例 ID 固定，其他配置（Base URL、模型、标签、并发、认证、启停等）均可在管理端编辑；不可删除。

### 3.5 确认 OpenCode 1.x / 2.x 协议

X 的 `OpencodeClient` 支持：

| 版本 | 认证 | 主要接口 | 事件 |
|---|---|---|---|
| v1 | `Authorization: Bearer <token>` | `/session`、`/session/:id/message`、`/abort`、`/permissions/:id` | `/event` |
| v2 | `Authorization: Basic base64(opencode:<password>)` | `/api/session`、`/api/session/:id/prompt`、`/interrupt`、`/permission/:id/reply`、`/form/:id/reply` | `/api/event` |

- `version=auto` 时先请求 `/api/info`，版本以 `2` 开头走 v2，否则走 v1。
- v2 的 prompt 是异步的，X 依赖 `/api/event` 的流式事件；如果事件流被代理缓冲，前端会表现为“没有流式输出”。
- v2 的 `password` 不是 X 的 `authToken`，必须来自 opencode 2.x 部署侧。
- X 目前不支持 opencode 的 Basic 用户名/密码之外的自定义认证；需要 Token 或普通密码，不要假设有 OAuth。

### 3.6 固定 opencode 镜像版本（仅使用自带实例时）

默认镜像为 `opencode/opencode:latest`。只有使用 Compose 自带的 `opencode-1/2` 时才需要关注：

```bash
OPENCODE_IMAGE=your-registry/opencode:<fixed-tag> docker compose --profile opencode up -d --build
```

如果需要长期固定，可写入宿主机 `.env` 或 Compose override，不要修改已提交文件中的默认值除非用户明确要求。使用外部 opencode 时不需要设置该镜像。

### 3.7 启动

先做静态校验：

```bash
docker compose config -q
```

再构建并启动：

默认只启动 X：

```bash
docker compose up -d --build
```

如果确认使用 Compose 自带的 opencode 演示实例：

```bash
docker compose --profile opencode up -d --build
```

查看状态：

```bash
docker compose ps
docker compose logs --tail=100 x
```

Compose 当前没有配置 healthcheck，因此不能只用 `docker compose ps` 判断就绪。必须执行 3.8 的 HTTP 验证。

### 3.8 部署后验证

设置环境变量，避免在命令行反复暴露 Token：

```bash
export X_TOKEN='<从 config/x.json 读取的 authToken>'
export X_BASE='http://127.0.0.1:8788'
export X_ADMIN_BASE='http://127.0.0.1:8789'
```

验证顺序：

```bash
# 1) 两个端口健康检查免鉴权
curl -fsS "$X_BASE/api/health"
curl -fsS "$X_ADMIN_BASE/api/health"

# 2) 未授权会话请求应为 401
curl -s -o /dev/null -w '%{http_code}\n' "$X_BASE/api/sessions"

# 3) 认证后会话列表应成功
curl -fsS -H "Authorization: Bearer $X_TOKEN" "$X_BASE/api/sessions"

# 4) 管理 API 只在 8789：Web 端口应 404
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $X_TOKEN" "$X_BASE/api/admin/peers"

# 5) 管理端 Agent 池应可读
curl -fsS -H "Authorization: Bearer $X_TOKEN" "$X_ADMIN_BASE/api/admin/agents"

# 6) 两个首页应可访问，且内容不同
curl -fsS -o /dev/null -w '%{http_code}\n' "$X_BASE/"
curl -fsS -o /dev/null -w '%{http_code}\n' "$X_ADMIN_BASE/"
```

预期：

- 两个 `/api/health` 均返回 `{"ok":true,...}`。
- 未授权 `/api/sessions` 返回 `401`。
- 认证后会话列表返回 `200`。
- Web 端口访问 `/api/admin/*` 返回 `404`。
- `/api/admin/agents` 至少包含 `oc-1` 和内置 `x-router`；`x-router` 的 `instanceId` 必须是 `x-router`，标签必须是 `internal/router`，且 Base URL 等于用户提供的 `decisionBaseUrl`。
- Web 首页 `8788` 返回聊天页面；管理端首页 `8789` 返回「X 管理端」。

再检查容器日志：

```bash
docker compose logs --tail=200 x
# 仅在启用 --profile opencode 时检查
docker compose logs --tail=50 opencode-1
```

允许出现的非阻塞信息：

- opencode 健康检查暂时失败，随后恢复。
- 配置的 Peer 不可达，X 会按退避重试，不影响启动。

需要立即处理的错误：

- `missing identity`、`missing config`：回到 3.2。
- `missing built-in decision agent base URL`：在 `config/x.json` 的 `routing.peerSelection.decisionBaseUrl` 填入用户提供的地址；不要用第一个 agent 代替。
- 端口占用、容器反复重启：检查 `docker compose ps` 与 `docker compose logs x`；确保 `8788`、`8789` 不冲突。
- `8789` 打不开、`8788` 正常：确认 Compose 映射和 `adminPort` 一致；管理端是独立端口。
- `401` 持续出现：确认请求头与 `config/x.json` 的 `authToken` 一致；管理端与 Web 端使用同一个 token。

### 3.9 验证 Agent 池动态管理

部署完成只代表 X 可用，还需确认 opencode 实例可被调度。通过 API 添加一个测试 profile：

```bash
curl -fsS -X POST "$X_ADMIN_BASE/api/admin/agents" \
  -H "Authorization: Bearer $X_TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "id": "smoke-oc",
    "instanceId": "smoke-oc",
    "baseUrl": "http://opencode-1:4097",
    "version": "auto",
    "tags": ["smoke"],
    "maxConcurrency": 1,
    "enabled": false
  }'
```

先以 `enabled:false` 验证写入，再启用并测试：

```bash
curl -fsS -X POST "$X_ADMIN_BASE/api/admin/agents/smoke-oc/toggle" \
  -H "Authorization: Bearer $X_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"enabled":true}'

curl -fsS -X POST "$X_ADMIN_BASE/api/admin/agents/smoke-oc/test" \
  -H "Authorization: Bearer $X_TOKEN"
```

验证持久化：

```bash
cat config/profiles.json
```

确认包含 `smoke-oc`，Token 字段不应在 API 响应中出现。验证完成后删除测试 profile：

```bash
curl -fsS -X DELETE "$X_ADMIN_BASE/api/admin/agents/smoke-oc" \
  -H "Authorization: Bearer $X_TOKEN"
```

如果 profile 正在执行或排队，删除会返回 `409`。不要强行改配置绕过，先停止相关会话。

如果是 opencode 2.x，添加时在请求体增加：

```json
{
  "password": "<opencode-v2-password>",
  "version": "v2"
}
```

内置 `x-router` 不要用这个接口改其他字段；只能改 `baseUrl`，且不能删除、禁用或改标签。

### 3.10 联邦接入（按需）

若用户要求接入另一个 X：

1. 从对端获取 `identity.json` 中的 `publicKey`。
2. 在管理端 `http://<host>:8789` 的「连接管理」添加，或使用 CLI：
   ```bash
   npx tsx src/main.ts peer-add \
     --id x-b \
     --url wss://x-b.example.com/peer \
     --public-key-file /path/to/x-b-identity.json \
     --direction outbound
   ```
3. 对端登记本节点公钥，方向相反。
4. 公网必须由 Nginx/Caddy 终止 TLS，并转发 `Upgrade`/`Connection` 头。
5. 验证：
   ```bash
   curl -fsS -H "Authorization: Bearer $X_TOKEN" "$X_BASE/api/peers"
   ```

`direction` 建议：

- 公网侧使用 `outbound` 或 `both`。
- 内网被叫方使用 `inbound`。
- 双方都写 `both` 时由 nodeId 字典序较小一方拨号，避免重复连接。

不要把私钥交给对端，也不要用 `keygen --force` 覆盖身份后再沿用旧 Peer 配置。

OpenCode 插件如果使用 `x_peers`，配置中需要同时提供管理端地址：

```jsonc
{
  "baseUrl": "http://127.0.0.1:8788",
  "adminBaseUrl": "http://127.0.0.1:8789",
  "token": "<X authToken>"
}
```

## 4. 升级与回滚

### 4.1 升级前备份

备份 SQLite 前先停止 X，避免复制到写入中的数据库文件：

```bash
docker compose stop x

STAMP="$(date +%Y%m%d-%H%M%S)"
mkdir -p "backup/$STAMP"
cp -a config "backup/$STAMP/config"

X_CONTAINER="$(docker compose ps -aq x)"
X_DATA_VOLUME="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{.Name}}{{end}}{{end}}' "$X_CONTAINER")"
test -n "$X_DATA_VOLUME"

docker run --rm -v "$X_DATA_VOLUME:/data:ro" -v "$PWD/backup/$STAMP":/backup alpine \
  tar czf /backup/x-data.tgz -C /data .
```

备份内容必须包含：

- `config/keys/identity.json`
- `config/x.json`
- `config/agents.json`
- `config/peers.json`
- `config/profiles.json`（可能含 opencode Token）
- `data/x.db`

注意：Docker volume 名称可能带 Compose 项目前缀，例如 `x_x-data`；上面通过容器挂载信息自动获取，不要硬编码。若 X 容器未运行，先用 `docker volume ls` 找到实际 volume 名称。

### 4.2 升级步骤

```bash
docker compose down
git pull
docker compose build
docker compose up -d
```

然后重新执行第 3.8 节验证。不要使用 `docker compose down -v`。

### 4.3 回滚

```bash
git checkout <上一个可用提交>
docker compose build
docker compose up -d
```

如果数据文件也被新版本改写，先停止 X，恢复备份的 `config` 与 `data/x.db`，再启动。恢复前必须获得用户确认。

## 5. 常见问题

| 现象 | Agent 处理 |
|---|---|
| `docker compose up` 后 X 立即退出 | 看 `docker compose logs x`；优先检查 `config/x.json`、`config/keys/identity.json` 是否存在 |
| `/api/health` 不通 | 检查 `docker compose ps`、端口映射、`ss -ltnp`；不要先改代码 |
| API 一直 401 | 核对 `authToken`、Bearer 头、是否连到了旧容器 |
| Agent 池健康检查失败 | 确认 `baseUrl` 是 `http://opencode-1:4097`，同一 Compose 网络内可解析 |
| 首页 404/空白 | 确认镜像包含 `web/`，`X_WEB_DIR=/app/web`，查看 `curl /app.js` |
| profiles 修改后不生效 | Web 管理是即时生效；手工改 `profiles.json` 后需要重启 `x` |
| 删除 profile 返回 409 | 该 profile 正在执行/排队，先停止会话，不要强制删除 |
| Peer 握手失败 | 双方公钥/Fingerprint 是否一致；对端是否 ready；反代是否支持 WebSocket |
| 磁盘增长 | 检查 `data/x.db`、Docker volume、日志；按运维文档做 SQLite/备份清理 |

## 6. Agent 交付标准

部署完成后，Agent 必须向用户报告：

1. 实际部署目录、Git 提交、使用的 `OPENCODE_IMAGE`。
2. 访问地址和端口，是否启用 TLS/反代。
3. `/api/health`、认证 API、Agent 池、首页验证结果。
4. `docker compose ps` 状态和关键日志摘要。
5. `config` 与 `data` 的备份位置。
6. 未完成项或需要用户确认的事项。

禁止在未验证的情况下声称“部署成功”；至少保留第 3.8 节的命令输出作为证据。

## 7. 当前部署限制

- 单机 Docker Compose，不是 Kubernetes/Helm。
- 没有自动发布流水线；GitHub Action 当前不负责部署。
- Compose 无 healthcheck，必须用 HTTP 接口验证。
- opencode 不由 X 托管，容器异常需单独处理。
- 联邦只支持 1 跳，Peer 需要手工登记。
- 当前没有细粒度 RBAC，使用单 `authToken` + Peer 白名单。
