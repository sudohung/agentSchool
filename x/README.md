# X — 跨网络 Agent 协作平台

> 状态：v0.1 已实现（含单元/集成测试） ｜ Node.js 24 + TypeScript
>
> 详细设计：[docs/design.md](docs/design.md) ｜ 目标与验收：[GOAL.md](GOAL.md) ｜ 任务清单：[TODO.md](TODO.md)
> 可视化：https://blog.aiden-ng.top/x/ ｜ 飞书：https://bytedance.larkoffice.com/docx/Ex8ldNIe9op5zFxf11JcKA3Pnnc

X 是一个可部署的 Agent 协作节点：对内驱动本机多个 opencode 实例，对外以 Web 和「另一个 X」为接入端；X 之间通过 WebSocket 长连接组成联邦，实现跨网络的 Agent 协作。

## 能力

- **接入层**：Web 单页（流式消息、路由解释、审批横幅）、HTTP API、WebSocket。
- **连接层**：挑战应答握手（RSA-OAEP + AES-GCM + 公钥指纹固定）、连接状态机、心跳重连、消息去重、1 跳转发。
- **决策层**：能力注册表、显式/标签路由、LLM 兜底、上下文预算与摘要。
- **Agent 池**：多 opencode 实例、健康探测、熔断、并发租约、会话粘性、会话级多轮复用。
- **会话**：本地执行与跨 X 会话透传，流式 chunk/tool/question/permission，取消与断线补推（seq/corrId）。
- **持久化**：Node 内置 `node:sqlite`（WAL，单文件）。

## 快速开始

```bash
cd agentSchool/x
npm install

# 初始化配置（生成 x.json / agents.json / peers.json / keys/identity.json）
npm run init -- --node-id x-a --port 8788

# 生成自己的密钥（init 已自动生成，可单独执行）
npm run keygen

# 查看自己的公钥与指纹
npx tsx src/main.ts identity

# 启动（需要至少一个可达的 opencode server，见 agents.json）
npm run dev
# Web: http://localhost:8788
```

`config/x.json` 里的 `authToken` 用于 Web/HTTP；opencode 只应在内网可达。

> 需要 Node.js ≥ 24（使用内置 `node:sqlite`）。若 npm 11 拦截了 esbuild 的安装脚本，执行一次 `npm install-scripts approve esbuild` 再重试。

### 接入另一个 X

```bash
# 在 A 上把 B 加入 peers（B 的公钥从 B 的 config/keys/identity.json 取）
npx tsx src/main.ts peer-add \
  --id x-b \
  --url ws://B_HOST:8788/peer \
  --public-key-file ../x-b/config/keys/identity.json \
  --direction outbound

# 在 B 上把 A 加入 peers（direction inbound），然后双方重启
```

两端 `nodeId` 不同；`direction: both` 时由 `nodeId` 字典序较小的一方主动拨号，避免重复连接。

### Docker

```bash
# 先准备 config/（x.json、agents.json、peers.json、keys/identity.json）
docker compose up -d --build
```

`x` 暴露 8788，opencode-1/2 仅内网。`OPENCODE_IMAGE` 可按实际镜像覆盖。

## Web / API

- `WS /ws?token=...`：实时消息与事件（`hello/route/chunk/tool/question/permission/done/status`）。
- `POST /api/sessions`、`GET /api/sessions`、`GET /api/sessions/:id`
- `POST /api/sessions/:id/messages`（body: `{text, target?, tags?}`）
- `POST /api/sessions/:id/cancel|approve|answer`
- `GET /api/capabilities`、`GET /api/peers`、`GET /api/metrics`、`GET /api/health`

鉴权：`Authorization: Bearer <authToken>` 或 `x-x-token`；WebSocket 用 `?token=`。

路由目标示例：`local:oc-1`、`peer:x-b`；不传 target 时按能力标签/LLM/回问用户依次决策。

## 开发与测试

```bash
npm run typecheck   # tsc --noEmit
npm test            # vitest（11 个测试文件 / 51 个用例）
npm run build       # 编译到 dist/
npm start           # 运行编译产物
```

测试覆盖：协议信封与去重、加密与握手（重放/指纹/协议版本）、状态机、SQLite DAO、信号量与熔断、Agent 池调度、上下文预算、路由流水线、本地流式执行、多轮复用、权限审批、Web/HTTP 接入、两节点联邦会话透传与错误公钥拒绝。

## 目录

```text
x/
  src/protocol/     信封、消息类型、校验、去重
  src/connection/   加密、nonce、握手、状态机、PeerLink、PeerManager
  src/store/        SQLite 初始化与 DAO
  src/pool/         OpencodeClient、信号量、熔断、Agent 池
  src/decision/     能力注册表、路由、LLM、上下文预算
  src/session/      本地/跨节点会话编排
  src/access/       HTTP / WebSocket / peer gateway
  web/              无构建静态前端
  config/           *.example.json
  tests/            vitest 单元与集成测试
```

## 实现说明（与设计稿的差异）

| 项 | 说明 |
|---|---|
| 前端 | 设计稿为 Vite + React；实际用无构建静态页面（原生 JS），减少依赖与部署步骤，接口保持不变 |
| SQLite 驱动 | 使用 Node 24 内置 `node:sqlite`，无需原生编译 |
| 跨 X 多轮 | 远端会话在 idle 后保留（默认 TTL 10min）以支持多轮；上行按 `remoteSessionId` 复用 |
| 多跳 | 按设计仅支持 1 跳，超出直接拒绝 |
| MCP | 未实现，先提供 HTTP API（后置） |

## 关键约定

- 只有 X 暴露公网端口；opencode 一律内网。
- 不引入 Redis / MQ / 注册中心。
- X 只连接已存在的 opencode 地址，不负责拉起容器。
- 会话状态唯一归属上行 X；远端只持有执行态。
- 公钥指纹不匹配立即断开，不降级。
