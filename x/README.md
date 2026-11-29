# X — 跨网络 Agent 协作平台：部署与使用

X 是一个可部署的 Agent 协作节点：对内驱动多个 opencode 实例（另有一个内置路由决策实例），对外以 Web 和「另一个 X」为接入端。多个 X 通过 WebSocket 长连接组成联邦，把任务与会话转发到其他网络的 Agent 上执行。

- **Agent 部署入口（必读）**：[面向 Agent 的 Docker 部署操作手册](docs/agent-docker-deployment.md)
- 设计文档：[docs/design.md](docs/design.md)
- 完整系统设计：[docs/x-system-design.md](docs/x-system-design.md)
- 目标与验收：[GOAL.md](GOAL.md)
- 任务清单：[TODO.md](TODO.md)

---

## 1. 部署前准备

| 项 | 要求 |
|---|---|
| Node.js | ≥ 24（使用内置 `node:sqlite`） |
| 操作系统 | Linux / macOS（Docker 部署任意支持 Docker 的系统） |
| 网络 | 每个 X 一个可达地址；只有 X 需要暴露端口，opencode 保持内网 |
| opencode | 至少一个运行中的 `opencode serve`（默认 4097），X 只连接不托管 |
| 密钥 | 每个 X 一份 RSA 身份密钥（`config/keys/identity.json`） |

节点角色示意：

```
浏览器 ──HTTPS/WSS──▶ X-A ──WSS /peer──▶ X-B
                        │                 │
                        ▼                 ▼
                  opencode-1         opencode-N
                  （仅内网，单实例）  （仅内网，单实例）
```

> 协议强制 **1 跳**：A 可以调用 B，但 B 不会再把任务转给 C。

---

## 2. 单节点部署（npm）

### 2.1 安装与初始化

```bash
cd agentSchool/x
npm install

# npm 11 若拦截 esbuild 安装脚本：
# npm install-scripts approve esbuild

# 生成配置与身份密钥（默认目录 ./config）
# 省略 --node-id 会自动生成随机 nodeId，推荐每个实例独立生成，不要复制
# 加 --admin-totp 会生成管理端 2FA 密钥，并打印 otpauth URI
npm run init -- --port 8788 --admin-port 8789 \
  --admin-totp --decision-base-url http://127.0.0.1:4097
# 如需固定节点名，可显式传 --node-id x-a
```

`init` 会创建：

```
config/
├── x.json                 # 节点主配置（已生成 authToken=change-me，请修改）
├── agents.json            # 本机 opencode 实例清单
├── peers.json             # 对端 X 清单（初始为空）
└── keys/identity.json     # 本节点 RSA 密钥对 + 公钥指纹（权限 0600）
```

查看本节点公钥（用于配置到对端）：

```bash
npx tsx src/main.ts identity
# 含私钥，谨慎使用：
npx tsx src/main.ts identity --private
```

### 2.2 配置 opencode 实例

编辑 `config/agents.json`：

```json
{
  "instances": [
    {
      "id": "oc-1",
      "baseUrl": "http://127.0.0.1:4097",
      "token": "opencode-token-if-any",
      "workdir": "/srv/workspace/demo",
      "tags": ["java", "backend"],
      "model": "default",
      "maxConcurrency": 2,
      "enabled": true
    }
  ]
}
```

字段说明：

| 字段 | 说明 |
|---|---|
| `id` | 实例唯一 ID，也是路由 target 使用的名字（`local:oc-1`） |
| `baseUrl` | opencode server 地址；Docker 部署时用 `http://opencode-1:4097` |
| `token` | v1 Bearer 认证；与 password 同时配置时优先使用 password |
| `password` | v1/v2 Basic Auth 密码（用户名固定 `opencode`）；v1 配置 password 时使用 Basic |
| `version` | 可选：`auto`（默认探测 `/api/info`）、`v1`、`v2` |
| `workdir` | 主 Agent 工作目录；写入 profile 后作为创建 opencode 会话的 directory |
| `tags` | 能力标签，路由按精确匹配使用 |
| `maxConcurrency` | 单实例并发上限 |
| `enabled` | 是否纳入池 |

### 2.3 修改主配置

`config/x.json` 关键项：

| 字段 | 默认 | 说明 |
|---|---|---|
| `nodeId` | - | 节点唯一 ID，联邦内不能重复；`init` 省略时自动生成随机值 |
| `host` / `port` | `0.0.0.0` / `8788` | Web 接入监听地址与端口 |
| `adminPort` | `8789` | 管理端监听端口（Peer/Agent/指标） |
| `authToken` | `change-me` | Web/HTTP 访问 Token，**必须修改** |
| `adminTotpSecret` | 无 | 可选；管理端与 Web 端 TOTP 基密钥；启用后两端都必须用 authToken + 6 位验证码换取会话 Token；也可在管理端「安全设置」中生成 |
| `peerPsk` | 无 | 可选；X-X 握手 PSK。两端必须配置相同值；配置任一端后双方都必须配置 |
| `peerPskId` | `default` | 可选；PSK 版本/标识，双方必须一致，便于轮换 |
| `peerFrameEncryption` | `preferred` | 业务帧加密模式：`off` / `preferred` / `required` |
| `dataDir` | `data` | SQLite 与运行数据目录 |
| `maxGlobalConcurrency` | `4` | 全局并发上限 |
| `contextBudgetTokens` | `32000` | 跨 X 会话上下文预算 |
| `executionTimeoutMs` | `1800000` | 本地/远端 turn 执行超时，默认 30 分钟 |
| `heartbeatMs` | `15000` | 心跳间隔（3 次无响应判定断线） |
| `handshakeNonceTtlMs` | `30000` | 握手 nonce 有效期 |
| `maxHop` | `1` | 最大转发跳数 |
| `llm` | 无 | 可选：路由 LLM 兜底（OpenAI 兼容接口） |

环境变量可覆盖：`X_CONFIG_DIR`、`X_NODE_ID`、`X_HOST`、`X_PORT`、`X_ADMIN_PORT`、`X_AUTH_TOKEN`、`X_ADMIN_TOTP_SECRET`、`X_PEER_PSK`、`X_PEER_PSK_ID`、`X_PEER_FRAME_ENCRYPTION`、`X_EXECUTION_TIMEOUT_MS`、`X_WEB_DIR`、`X_LOG_DIR`、`X_LOG_LEVEL`、`X_LOG_PRETTY=1`。

### SuperAgent 自描述与远端路由

`config/xagent.md` 是节点级自描述文件（默认只共享 summary，正文不外发）：

```md
---
description: Java 后端与日志排查节点
tags: [java, logs]
xagent:
  id: x-a
  name: 华东研发节点
  summary: 专注 Java 后端与日志排查
  version: 1
  domains:
    - id: observability
      description: 日志、指标、链路定位
  when_to_use: ["Java 服务报错"]
  not_for: ["前端视觉设计"]
share: summary
---
```

- 握手后先交换 `peer.describe`，未 ready 的 peer 不接受 session。
- 远端精确 tag 唯一命中直接路由；多命中时由 `x-router` 决策 profile 选择，并携带当前会话最近 5 条正文作为上下文；失败再最小负载。
- 无规则/LLM 失败时：未显式指定 target 自动回退主 opencode；显式 target 不可用返回 `NO_ROUTE`，不会把 turn 卡在 waiting。
- 内置决策 Agent 固定为 `x-router`：只固定 Profile ID 和实例 ID；Base URL、模型/Agent、标签、并发、Token/密码/版本、internal/readOnly、启用状态都可在管理端编辑。
- Base URL 必须显式填写：首次启动前在 `x.json` 设置 `routing.peerSelection.decisionBaseUrl`，或在已有的 `profiles.json` 中保留 `x-router.baseUrl`；不再回退到第一个 agent。之后可在「Agent 池」修改并写入 `profiles.json`。
- 内置决策 Agent 不可删除，但可禁用；默认标签为 `internal/router`，创建后可按需修改。无描述文件时用 nodeId + profiles tags 生成降级摘要。

### 传输性能配置

v0.3 默认启用传输优化，可按部署调整：

```json
"transport": {
  "chunkBatch": { "enabled": true, "flushIntervalMs": 100, "maxBytes": 65536 },
  "persistence": {
    "enabled": true, "workerTickMs": 500, "flushEveryTicks": 1,
    "criticalFlush": true, "synchronous": "NORMAL",
    "ackedCleanupEveryTicks": 30, "ackedRetentionMs": 0,
    "cleanupLimit": 5000, "walCheckpointEveryTicks": 60
  },
  "compression": { "perMessageDeflate": true, "threshold": 1024, "level": 6 },
  "msgpack": { "enabled": true },
  "compact": { "enabled": true }
}
```

- `chunkBatch`：100ms 或 64KB 聚合；控制事件前强制 flush。
- `persistence`：单 Worker 周期落盘；`done/error/closed` 立即持久化；acked 每 60 tick（30s）清理。
- `msgpack`：数据帧使用 binary MessagePack；控制消息仍 JSON，peer 不支持时自动降级。
- `compression`：permessage-deflate；对端不支持或小于 threshold 时不压缩。

### 2.4 启动

开发/调试：

```bash
npm run dev          # tsx 直跑
```

生产：

```bash
npm run build
npm start
```

启动后：

- Web 接入：`http://<host>:8788`
- Web 接入：`http://<host>:8788`；管理端：`http://<host>:8789`。启用 2FA 后，Web 与管理端都需要输入 `authToken` + 6 位验证码。
- 健康检查：`GET /api/health`（无需 Token）
- 日志：JSON 结构；默认写入 `data/logs/log-<timestamp>-<seq>.log`，单文件 1MB 硬限制滚动，失败自动退避重试，保留 24h；`X_LOG_DIR` 可覆盖目录，`X_LOG_PRETTY=1` 输出易读格式

### 2.5 systemd 示例

```ini
# /etc/systemd/system/x-node.service
[Unit]
Description=X agent node
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/x
Environment=X_CONFIG_DIR=/opt/x/config
Environment=X_ADMIN_PORT=8789
Environment=X_AUTH_TOKEN=replace-with-strong-token
ExecStart=/usr/bin/node dist/src/main.js serve
Restart=always
RestartSec=3
User=x
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now x-node
sudo journalctl -u x-node -f
```

---

## 3. Docker 部署

> 由自动化 Agent 执行部署时，优先按 [面向 Agent 的 Docker 部署操作手册](docs/agent-docker-deployment.md) 执行，其中包含前置检查、验证证据、备份与回滚约束。

### 3.1 准备配置

```bash
cd agentSchool/x
npm install
npm run init -- --node-id x-a --port 8788 --admin-port 8789 \
  --decision-base-url http://opencode-1:4097
# 编辑 config/x.json 的 authToken
# 使用外部 opencode 时，把 decisionBaseUrl 和 agents.json 的 baseUrl 改为外部地址
# 使用自带 opencode 时，baseUrl 保持 http://opencode-1:4097
```

### 3.2 启动

只启动 X：

```bash
docker compose up -d --build
docker compose logs -f x
```

如果要用 Compose 自带的 opencode 演示实例：

```bash
docker compose --profile opencode up -d --build
docker compose logs -f x opencode-1
```

- `x` 暴露 `8788`（Web 接入）与 `8789`（管理端）；`opencode-1/2` 是**可选部署项**，仅用于本地演示/自带执行环境，且只在 compose 内网可达。
- X 也可以连接外部已有的 opencode：此时不启动 opencode 服务，把 `agents.json` / Agent 池的 `baseUrl` 和内置 `x-router` 的 `decisionBaseUrl` 指向外部地址。
- `OPENCODE_IMAGE` 可覆盖默认镜像：
  ```bash
  OPENCODE_IMAGE=your-registry/opencode:tag docker compose --profile opencode up -d
  ```
- 数据卷：`x-data`（SQLite）、`oc1-workspace`、`oc2-workspace`（仅使用内置 opencode 时相关）。
- `./config` 直接挂载进容器，宿主机改配置后重启 `x` 即可。

### 3.3 生成/交换密钥（容器内）

```bash
docker compose exec x node dist/src/main.js identity
docker compose exec x node dist/src/main.js keygen --force
```

---

## 4. 两节点联邦部署

以 A（公网）与 B（另一网络）为例。

### 4.1 各自初始化

```bash
# 机器 A
npm run init -- --node-id x-a --port 8788 --decision-base-url http://127.0.0.1:4097
# 机器 B
npm run init -- --node-id x-b --port 8788 --decision-base-url http://127.0.0.1:4097
```

分别修改 `config/x.json`（`authToken`、`host`）与 `config/agents.json`（opencode 地址与 `tags`）。

建议给 B 的 Agent 打上便于识别的标签，例如：

```json
{ "id": "oc-b", "baseUrl": "http://127.0.0.1:4097", "tags": ["remote-only", "gpu"], "maxConcurrency": 2 }
```

### 4.2 交换公钥并登记 peer

在 A 上登记 B：

```bash
# 把 B 的 config/keys/identity.json 拷到 A（例如 /tmp/x-b-identity.json）
npx tsx src/main.ts peer-add \
  --id x-b \
  --url ws://B_HOST:8788/peer \
  --public-key-file /tmp/x-b-identity.json \
  --direction outbound
```

在 B 上登记 A：

```bash
npx tsx src/main.ts peer-add \
  --id x-a \
  --url ws://A_HOST:8788/peer \
  --public-key-file /tmp/x-a-identity.json \
  --direction inbound
```

`direction` 说明：

| 值 | 行为 |
|---|---|
| `outbound` | 本节点主动拨号 |
| `inbound` | 只接受对方拨号 |
| `both`（默认） | `nodeId` 字典序较小的一方主动拨号，避免重复连接 |

### 4.3 通过管理后台添加连接（可选）

除 CLI 外，也可以在管理端 `http://<host>:8789` 的「连接管理」中操作：

1. 「本机身份」区域复制本节点公钥，交给对端。
2. 在「添加 / 更新连接」填写：节点 ID、`ws://`/`wss://` URL、方向、对方公钥（对端 `config/keys/identity.json` 的 `publicKey`）。
3. 点击「保存并连接」：立即写入 `config/peers.json` 并主动拨号。
4. 列表里可以查看状态与尝试次数，并进行「连接 / 断开 / 删除」。

管理后台的操作与直接编辑 `peers.json` 等价，重启后依然生效。

### 4.4 通过管理后台管理 Agent 池（可选）

Agent 池支持：

```text
任意数量本机 opencode profile + 1 个内置 x-router 决策 profile
```

管理端 `http://<host>:8789` 的「Agent 池」可以：

1. 添加多个 opencode profile，分别配置 Profile ID、实例 ID、Base URL、Token/密码、版本、模型、Agent、工作目录、标签、最大并发。
2. 连接成功后点击「加载模型/Agent」从 opencode 读取：
   - 模型
   - Agent
   - 项目/worktree 工作目录
3. 保存后立即写入 `config/profiles.json`，更新调度池，并向已连接 Peer 广播能力变化。
4. 列表支持测试健康、编辑、启用/禁用、删除；内置 `x-router` 标记 `built-in`，不可删除。
5. 正在执行或排队中的 profile 不允许删除/禁用，需先停止相关会话。

> `profiles.json` 可能包含 opencode Token，文件以 `0600` 权限写入，且已加入 `.gitignore`。

### 4.5 重启并确认

```bash
npm run build && npm start    # 两端都重启
```

在 A 上：

```bash
curl -H "Authorization: Bearer <A_TOKEN>" http://127.0.0.1:8788/api/peers
```

应看到 `active: ["x-b"]`，且 `capabilities` 中出现 B 的 Agent 标签。

### 4.6 发一条跨节点任务

```bash
# 1) 建立带标签的会话（让路由能找到远端 Agent）
curl -s -H "Authorization: Bearer <A_TOKEN>" -H 'content-type: application/json' \
  -d '{"title":"remote task","tags":["remote-only"]}' \
  http://127.0.0.1:8788/api/sessions

# 2) 发送消息（可用 tags，也可显式 target: peer:x-b）
curl -s -H "Authorization: Bearer <A_TOKEN>" -H 'content-type: application/json' \
  -d '{"text":"在 B 上执行这个任务","tags":["remote-only"]}' \
  http://127.0.0.1:8788/api/sessions/<SESSION_ID>/messages
```

返回中的 `decision` 会给出路由结果与原因（`kind=peer`、`peerId`、`reason`）。结果通过 WebSocket 流式回传，最终写入 `/api/sessions/:id`。

### 4.7 peers.json 格式与启动行为

连接配置位于 `config/peers.json`（权限 0600）：

```json
{
  "peers": [
    {
      "id": "x-b",
      "url": "wss://x-b.example.com/peer",
      "publicKey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----",
      "direction": "outbound",
      "enabled": true
    }
  ]
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 对端节点 ID，必须与对端 `x.json` 的随机 `nodeId` 一致，且不能等于本机 `nodeId` |
| `url` | 是 | 对端 `/peer` 地址，`ws://` 或 `wss://` |
| `publicKey` | 是 | 对端 RSA 公钥 PEM，用于握手校验与指纹固定 |
| `direction` | 否 | `outbound` / `inbound` / `both`（默认 `both`） |
| `enabled` | 否 | 默认 `true` |

启动行为：

- 读取 `config/peers.json`，对 `outbound`（或 `both` 且本机 `nodeId` 较小时）主动连接。
- **连接失败不会阻塞启动**，按 1s → 30s 指数退避自动重连；无配置或 `enabled=false` 直接跳过。
- 指纹不匹配、对端未知或握手失败会关闭连接并记录告警，不会降级为明文信任。
- 管理后台的「断开」只是停止当前运行时连接与重连（配置保留）；「删除」才会移除配置。

---

## 5. TLS 与反向代理

X 本身提供 `ws://`。公网部署建议由 Nginx/Caddy 终止 TLS，转发 `/ws` 与 `/peer` 时必须启用 WebSocket Upgrade。

```nginx
server {
    listen 443 ssl;
    server_name x-a.example.com;

    ssl_certificate     /etc/ssl/x-a.crt;
    ssl_certificate_key /etc/ssl/x-a.key;

    location / {
        proxy_pass http://127.0.0.1:8788;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;
    }
}
```

此时对端 peer 地址使用 `wss://x-a.example.com/peer`。

---

## 6. 使用 Web

1. 打开 Web 接入端 `http://<host>:8788`，先输入 `authToken` 通过验证进入；进入后可在右上角切换 Token 并重新连接。
2. 左侧「新建会话」。
3. 在输入框发送任务。若未指定执行者，路由顺序为：显式 target → 本地标签 → 远端标签 → LLM → 回问用户。
4. 顶部 `target` 下拉框可显式指定：
   - `local:oc-1`：本机某实例
   - `peer:x-b`：指定远端节点
   - 留空：走标签/LLM 决策（会话未带标签时可能提示你补充）
5. 执行中：
   - 文本/思考过程流式展示
   - 工具调用以 chip 展示
   - 权限请求出现审批横幅（允许一次/始终/拒绝）
   - 「中断」发送 `command=abort`，只中止当前 turn；远端绑定保留，后续可继续复用
   - 「取消」会中止当前执行、清空队列并关闭远端绑定；历史保留，下一条消息会用新的 openId 重开远端会话
6. 左侧能力面板展示本机与远端 Agent 的健康状态、标签与来源。
7. 左侧「本机会话 / 远端接入」分开列表：远端接入会话只能人工回复，target 固定为来源 Peer；回复通过 `peer.manual_reply` 写回 A 原会话，不会新建 A 会话。远端 X 删除后会置为 `frozen`，本侧禁止回复/取消/继续执行，仅允许删除本地副本。
8. Web 接入页与管理端登录页统一支持 2FA：启用 `adminTotpSecret` 后，两端都必须输入 `authToken` + 认证器 6 位验证码换取会话 Token；管理端开启/关闭安全设置会同时影响 Web 端。未开启时可在管理端「安全设置」中生成二维码和密钥，手机扫码后输入验证码开启；由环境变量 `X_ADMIN_TOTP_SECRET` 管理时，管理端只读。
9. 管理端「连接管理」：
   - 查看本机 `nodeId`、公钥与指纹（可一键复制）
   - 查看所有 peer 的 URL、方向、连接状态、重试次数
   - 添加/更新 peer、连接、断开、删除
   - 所有变更实时写入 `config/peers.json`
10. 管理端「Agent 池」：
   - 支持添加多个 opencode profile 和一个内置 `x-router`
   - 编辑/测试/启用/禁用/删除 profile；内置 profile 不可删除
   - 所有变更实时写入 `config/profiles.json` 并广播能力

---

## 7. HTTP API

所有 `/api/*` 需要 Token（`Authorization: Bearer <token>` 或 `x-x-token`）。

- `8788`：Web 接入 API（sessions/capabilities/peers/ws）。
- `8789`：管理 API（`/api/admin/*`、`/api/metrics`），Web 端口访问管理 API 返回 404。

| 方法与路径 | 说明 |
|---|---|
| `GET /api/health` | 健康检查（免鉴权） |
| `GET /api/sessions?scope=local\|remote` | 本机 / 远端接入会话列表 |
| `POST /api/sessions` | 新建会话 `{title?, tags?}` |
| `GET /api/sessions/:id` | 会话详情 + 消息历史 + 待处理 interactions |
| `GET /api/sessions/:id/events?turnId=` | 查询 turn 事件审计（idle/error/question/message.updated） |
| `POST /api/sessions/:id/messages` | 发送消息 `{text, target?, tags?, mode?}`；`mode=append` 追加到当前活跃 turn；Web 在运行中普通发送会自动追加，入站 peer 会话拒绝，需用 `/reply` |
| `POST /api/sessions/:id/reply` | 入站 peer 会话人工回复，写入原远端会话 |
| `DELETE /api/sessions/:id` | 删除会话及其消息；运行中会先中止并通知远端 |
| `POST /api/sessions/:id/cancel` | 取消会话并清理远端绑定；历史保留，后续消息重新 open |
| `GET /api/interactions` | 查询待处理/失败/提交中的 interactions |
| `POST /api/sessions/:id/interactions/:interactionId/respond` | 统一回复权限或问题 `{kind, response?, text?, answers?}` |
| `POST /api/sessions/:id/approve` | 兼容旧审批接口 `{permissionId, response: once\|always\|reject}` |
| `POST /api/sessions/:id/answer` | 兼容旧回答接口 `{questionId, text}` |
| `GET /api/capabilities` | 本机池状态 + 能力注册表 |
| `GET /api/peers` | 已配置/已连接 peer + 远端能力 |
| `GET /api/metrics` | 基础运行指标（仅管理端） |
| `GET /api/admin/resources` | CPU、内存、事件循环、WS 连接明细、会话/队列/outbox/storage 资源指标 |
| `GET /api/admin/peers` | 连接列表 + 本机身份 |
| `POST /api/admin/peers` | 新增/更新连接 `{id,url,publicKey,direction?,enabled?}` |
| `DELETE /api/admin/peers/:id` | 删除连接（同时断开） |
| `POST /api/admin/peers/:id/connect` | 主动连接/重连 |
| `POST /api/admin/peers/:id/disconnect` | 断开并停止自动重连 |
| `GET /api/auth/config` | Web 登录页查询是否启用 TOTP |
| `POST /api/auth/web` | Web 端用 authToken + TOTP 换取 Web 会话 Token |
| `GET /api/admin/auth/config` | 查询是否启用管理端 TOTP，以及是否由环境变量管理 |
| `POST /api/admin/auth/totp/begin` | 管理端生成待确认 TOTP 密钥和 otpauth URI |
| `POST /api/admin/auth/totp/confirm` | `{setupId, code}` 验证并写入 `x.json`，返回新的 adminToken |
| `POST /api/admin/auth` | `{token, code}` 验证并返回短时 admin session Token |
| `GET /api/admin/identity` | 本机 nodeId、公钥、指纹 |
| `GET /api/admin/topology` | X-Route 拓扑数据：本机、Agent、Peer、远端能力 |
| `POST /api/admin/agents/catalog` | 连接 opencode 加载模型、Agent、项目/worktree 工作目录 |
| `GET /api/admin/agents` | 本机 profile 列表（Token 不返回） |
| `POST /api/admin/agents` | 新增/更新 opencode profile 或内置 `x-router` |
| `DELETE /api/admin/agents/:id` | 删除 profile（执行/排队中返回 409） |
| `POST /api/admin/agents/:id/test` | 测试 opencode 健康 |
| `POST /api/admin/agents/:id/toggle` | 启用/禁用 `{enabled}` |

WebSocket（仅 Web 接入端）：`ws://<host>:8788/ws?token=<token>`

- 服务端事件：`hello`、`interaction.snapshot`、`session_created`、`route`、`chunk`、`tool`、`question`、`permission`、`interaction.created`、`interaction.updated`、`interaction.resolved`、`interaction.expired`、`done`、`error`、`status`
- 旧 `question` / `permission` 事件保留兼容；新 Web 端优先消费 interaction 事件
- 客户端消息：`message`（支持 `mode=append`）、`create_session`、`cancel`、`command`（`abort`）、`approve`、`answer`、`ping`；新回复走 HTTP `/interactions/:id/respond`
- 会话列表支持删除；删除运行中会话会先 abort，再清理本地消息/队列，并通知远端关闭。

---

## 8. 运维

### 8.1 目录与数据

```text
config/               部署配置（含 keys/，务必妥善保管与备份）
data/x.db             SQLite（WAL），会话、消息、peer、能力、待投递事件
web/                  静态前端
```

备份：`config/keys/identity.json`、`config/peers.json`、`data/x.db`。

### 8.2 常用检查

```bash
curl -s http://127.0.0.1:8788/api/health
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8789/api/metrics
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8788/api/peers
```

### 8.3 安全清单

- [ ] 修改默认 `authToken`，使用强随机值
- [ ] 只暴露 X 的 8788/8789 端口；opencode 不暴露公网
- [ ] 管理端 8789 仅对可信网络开放，或单独加代理鉴权
- [ ] 公网使用 TLS（对端用 `wss://`）
- [ ] 核对双方公钥指纹（`identity` 输出）
- [ ] `config/keys/` 权限 0600，不提交到仓库
- [ ] 按需限制 peer 白名单（`peers.json` 仅登记可信节点）
- [ ] 需要集群准入时两端配置相同的 `peerPsk` / `PskId`，并通过环境变量或 secret 管理注入
- [ ] 公网或跨不可信网络建议 `peerFrameEncryption=required`，并保留 WSS

---

## 9. 常见问题

| 现象 | 排查 |
|---|---|
| 启动报 `missing identity` | 执行 `npm run keygen` 或重新 `npm run init` |
| 启动报 `missing built-in decision agent base URL` | 在 `x.json` 设置 `routing.peerSelection.decisionBaseUrl`，或保留已有 `profiles.json` 的 `x-router.baseUrl` |
| API 返回 401 | `authToken` 不一致；Bearer 头或 `x-x-token` 是否正确 |
| 消息被回问「需要指定执行者」 | 会话未带标签且无 LLM；用 `target`（`local:oc-1` / `peer:x-b`）或给会话加 `tags` |
| `peer not connected` | 检查 URL/防火墙/反代 Upgrade；`/api/peers` 是否 active |
| 握手失败 `fingerprint mismatch` | 双方 `peers.json` 里的公钥不是对方 `identity.json` 的 `publicKey`，重新 `peer-add` |
| opencode 健康检查失败 | `agents.json.baseUrl` 是否可达；token 是否正确；容器网络是否互通 |
| 无响应/超时 | 查看 X 日志与 opencode 日志；确认 `/event` SSE 未被代理缓冲 |
| `npm install` 后 vitest/tsx 报 esbuild 错误 | `npm install-scripts approve esbuild` 后重试 |
| 多轮后远端报 `unknown session` | 远端会话默认空闲 10 分钟后回收；重新发消息会提示错误，可新建会话 |

---

## 10. 插件化接入（OpenCode）

`plugins/` 用于放置各类 Agent 宿主的 X 接入插件，当前已实现 OpenCode 插件：

- 目录：`plugins/opencode/`
- 作用：把 X 注册为 OpenCode 原生工具（`x_status / x_agents / x_run / x_send / x_result / x_cancel / x_approve / x_answer / x_peers`），OpenCode 内的 Agent 可直接调度 X 的本地与跨节点 Agent。
- 兼容：OpenCode 1.19.3 实测加载通过；OpenCode 2.x 按 `@opencode/plugin@2.4.2` 插件 API 实现（同一入口，1.x 用 `server`、2.x 用 `setup`）。

```bash
npm run plugin:install
npm run plugin:build
```

```jsonc
// OpenCode 1.x：opencode.json
"plugin": [
  ["/abs/path/to/x/plugins/opencode", { "baseUrl": "http://127.0.0.1:8788", "adminBaseUrl": "http://127.0.0.1:8789", "token": "<X authToken>" }]
]

// OpenCode 2.x：opencode.jsonc
"plugins": [
  { "package": "/abs/path/to/x/plugins/opencode",
    "options": { "baseUrl": "http://127.0.0.1:8788", "adminBaseUrl": "http://127.0.0.1:8789", "token": "<X authToken>" } }
]
```

详细说明与工具用法见 [plugins/opencode/README.md](plugins/opencode/README.md)，插件总体约定见 [plugins/README.md](plugins/README.md)。

---

## 11. 能力边界

- 联邦仅 1 跳，不支持 A→B→C。
- 不支持动态 peer 发现、并行 fan-out/聚合、协议灰度升级。
- 未提供 MCP 接口，机器客户端使用 HTTP API（OpenCode 通过 `plugins/opencode` 原生工具接入）。
- 插件侧暂未实现「把 OpenCode 会话作为 X 原生 peer」的 WSS 桥接。
- X 不负责拉起/重启 opencode 容器。
- 多租户与细粒度 RBAC 未实现，当前为单 Token + peer 白名单模型。
