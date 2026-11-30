# X 跨网络 Agent 协作平台系统设计

> 版本：v1.0（完整设计基线）｜ 更新：2026-11-28  
> 对应实现：`agentSchool/x`，协议 v2，Node.js + TypeScript + SQLite  
> 可视化图集：https://blog.aiden-ng.top/x/system-design.html  
> 说明：本文按当前代码实现整理，包含最初的 X 设计、Peer 可靠性、SuperAgent/路由、传输优化、多实例 Agent 池、插件与部署。

## 0. 摘要

X 是一个可独立部署的 Agent 协作节点：对内管理多个 opencode profile 和一个内置决策 profile，对外提供 Web、HTTP API 和 Peer 长连接。多个 X 通过 WebSocket 组成联邦，把任务转发到其他网络的 Agent 执行；联邦当前限制为 **1 跳**。

系统的核心取舍是：不引入 Redis/MQ/注册中心，单进程 + SQLite 即可运行；X 不托管 opencode 进程；控制面（路由、能力、会话状态）与执行面（opencode 调用、流式事件）分离；会话状态唯一归属上行 X，远端只持有执行态。

关键模块：接入层、连接层、决策/路由层、SuperAgent 描述层、Agent 池层、会话编排层、持久化层、插件适配层。

## 1. 目标、边界与演进

### 1.1 目标

- 单节点：Web/API 发起任务，路由到本机 opencode，支持流式事件、取消、审批和提问。
- 多实例：一个 X 可配置多个 opencode profile + 一个内置 `x-router` 决策 profile；远端 Agent 仍可来自多个 Peer。
- 跨网络：两个 X 通过长连接交换能力与描述，将会话和任务转发到对端。
- 可恢复：断线期间的事件不丢；重连后按 seq/ack 补推；重复消息幂等。
- 可运维：配置校验、健康检查、指标、日志、Web 管理后台、Docker 部署。

### 1.2 不做

- 不拉起、重启或编排 opencode 容器；只连接已存在的 opencode server。
- 不做多跳 A→B→C、并行 fan-out/聚合、动态 peer 发现。
- 不做多租户和细粒度 RBAC；当前是单 Web Token + Peer 白名单/策略。
- 不把 Feishu 作为已实现通道；`channel` 字段预留，当前实际入口为 Web、HTTP API、Peer、OpenCode 插件。

### 1.3 演进

| 阶段 | 范围 | 结果 |
|---|---|---|
| v0.1 | 信封协议、握手、AgentPool、基础路由、Web/HTTP、单跳联邦 | 完成 Web → opencode → 流式回显与 A→B 任务透传 |
| v0.2 | Peer 可靠性、链路 epoch、outbox/ack/resume、Peer 策略、防环 | 断线重连、结果补推、会话恢复、治理字段落地 |
| v0.3 | SuperAgent `xagent.md`、`peer.describe`、Peer 智能路由、传输优化、插件、多实例 Agent 池 | 具备可描述、可选择、可批量传输、可运维的完整节点 |

## 2. 总体架构

> 图谱：总体架构 → https://blog.aiden-ng.top/x/system-design.html#arch

### 2.1 分层

| 层 | 核心组件 | 职责 |
|---|---|---|
| 接入层 | `AccessServer`、`web/` | WebSocket、HTTP API、静态页、Web 用户鉴权、管理后台 |
| 会话编排层 | `SessionManager` | 会话、turn、队列、上下文预算、审批/提问、取消、恢复 |
| 决策/路由层 | `CapabilityRegistry`、`Router`、`PeerDirectory`、`PeerDecisionModule` | 能力快照、显式/标签/语义路由、路由解释 |
| SuperAgent | `XAgentManifest` | 加载 `xagent.md`，生成节点摘要、版本和 hash |
| Agent 池层 | `AgentPool`、`OpencodeClient`、`Semaphore`、`CircuitBreaker` | profile/实例、健康、并发租约、会话粘性 |

| 支撑层 | 核心组件 | 职责 |
|---|---|---|
| 连接层 | `PeerManager`、`PeerLink`、`Handshake`、`NonceStore` | 握手、链路状态、心跳、重连、去重、epoch |
| 协议/编码 | `protocol/*`、`frames.ts` | 信封、消息类型、JSON/MessagePack/compact 帧 |
| 持久化 | `Store`、`WorkerPersistence` | SQLite WAL、outbox/inbox、会话、消息、配置 |
| 外部适配 | OpenCode Plugin | 把 X 注册为 OpenCode 原生工具 |

### 2.2 运行时数据流

1. 浏览器或 OpenCode 插件调用 X 的 WebSocket/HTTP API。
2. `SessionManager` 写入消息和 turn，调用 `Router`。
3. `Router` 在本地/远端能力快照中选出 agent 或 peer。
4. 本地：`AgentPool.acquire()` 获取租约，调用 `OpencodeClient`；事件经 sink 推送。
5. 远端：`PeerLink.send()` 发送 `session.open/prompt`，远端执行后回传 `chunk/tool/question/done`。
6. 结果写入 SQLite，Web 客户端通过 session 订阅收到同序号事件。

## 3. 部署与运行形态

> 图谱：部署拓扑 → https://blog.aiden-ng.top/x/system-design.html#deploy

### 3.1 单节点

- 一个 X 进程，`config/x.json`、`config/agents.json`、`config/profiles.json`、`config/peers.json`。
- `data/x.db` 保存会话、消息、能力、Peer 描述、outbox/inbox、交互。
- `config/keys/identity.json` 保存 RSA 身份；Web Token 用于用户/API 鉴权，Peer 不复用该 Token。

### 3.2 Docker Compose

```text
browser/plugin ──HTTP/WS──▶ x:8788（Web 接入）
管理端 ──HTTP──▶ x:8789（Peer / Agent 池 / 指标）
x:8788/8789 ──HTTP──▶ opencode-1:4097
                                  └────────▶ opencode-2:4097
```

- `x` 构建自多阶段 `Dockerfile`，暴露 `8788`（Web 接入）与 `8789`（管理端）两个端口；管理 API 不在 Web 端口暴露。
- `opencode-1/2` 仅在 Compose 内网可达，各自挂载独立 workspace。
- `./config` bind mount；`x-data` volume 保存 SQLite；`restart: unless-stopped`。
- 公网由 Nginx/Caddy 终止 TLS，Peer 使用 `wss://.../peer`。

### 3.3 联邦

- 每个网络部署一个 X；通过 CLI `peer-add` 或管理后台登记对端公钥、URL、方向。
- 方向：`outbound`、`inbound`、`both`；`both` 时由 nodeId 字典序较小一方拨号。
- 只有 X 暴露公网；opencode 不暴露公网。

## 4. 协议与连接层

> 图谱：协议对象与帧 → https://blog.aiden-ng.top/x/system-design.html#protocol

### 4.1 信封

```json
{
  "v": 2,
  "id": "uuid",
  "type": "prompt",
  "ts": 1730000000000,
  "from": "x-a",
  "to": "x-b",
  "traceId": "t-...",
  "corrId": "session-...",
  "epoch": "link-epoch",
  "origin": "x-a",
  "depth": 0,
  "payload": {}
}
```

- `PROTOCOL_VERSION=2`，兼容协商版本 1/2；信封上限 1MB。
- `id` 用于去重；`traceId` 贯穿跨节点日志；`corrId` 关联会话/turn。
- `epoch` 标识本次链路；旧 epoch 的消息直接丢弃。
- `origin/depth` 用于防环；`to` 必须是本节点，非本节点地址按 1 跳限制拒绝。
- 消息类型覆盖握手、能力、描述、会话、prompt、流式、工具、审批、取消、ack、resume、drain/bye。

### 4.2 握手与链路

> 图谱：握手时序 → https://blog.aiden-ng.top/x/system-design.html#handshake

流程：`hello → challenge → auth → auth_ok → ACTIVE`。

- 使用 **RSA-OAEP 包裹 AES-256-GCM 会话密钥**，不是直接用 RSA 加密业务数据。
- 配置 `peerPsk` 时，`auth/auth_ok` 在外层再使用 PSK AES-256-GCM；密钥由 `HKDF-SHA256(PSK, nonceA, role, pskId)` 派生。两端 PSK/`pskId` 不一致则在 ACTIVE 前拒绝，不降级。
- `nonceA` 一次性、30s TTL、Peer 级限频；`nonceB` 回程校验。
- 双方公钥指纹必须与配置一致；不一致立即断开。
- 握手成功后派生 `linkId = hash(nonceA, nonceB)`，作为链路 epoch。
- 双侧都验证私钥持有：A 用 B 公钥封装，B 用 A 公钥封装回程。

> 图谱：连接状态机 → https://blog.aiden-ng.top/x/system-design.html#link-state

- 状态：`CONNECTING → CHALLENGE_SENT → AUTH_PENDING → ACTIVE → DRAINING → CLOSED`。
- 取消/中断：`abort` 只中止当前 turn 并保留远端绑定；`cancel` 关闭会话、清理绑定和 outbox，后续使用新 openId 重开。
- 心跳 15s；连续 3 次无 pong 断开；重连指数退避 1s→30s（带抖动）。
- 同一 Peer 只允许一条活跃链路；重复链路被拒绝。
- 能力协商通过 `hello/challenge` 的 `features` 交集完成；核心特性：`streaming/question/permission/close/ack/resume/describe/interaction-ack/batch/compact/msgpack/deflate/secure-frame`。

### 4.3 去重与幂等

- 每个 Peer 维护 LRU + TTL 10min 的 envelope 去重表。
- 流式数据按 `sessionId + turnId + seq` 去重；`chunk.batch` 与 `chunk_ack` 使用帧级 ID。
- 非幂等控制消息（prompt/cancel）另有 inbox 记录或 ack/重试机制。

### 4.4 业务帧加密（方案 3）

握手完成后，`PeerLink` 使用独立的链路会话密钥加密业务帧：

- A 生成随机 `keyA`，B 生成随机 `keyB`，分别放入 `auth` / `auth_ok` 的内层 RSA 密封载荷。
- 双方计算：
  ```text
  txKey(A→B) = HKDF-SHA256(keyA | keyB, linkId, "a-to-b")
  txKey(B→A) = HKDF-SHA256(keyB | keyA, linkId, "b-to-a")
  ```
- 每个完整 encoded frame（JSON envelope 或 MessagePack frame）使用 AES-256-GCM 加密。
- 安全帧外层包含 `magic XE1 / version / epoch / seq / iv / ciphertext+tag`；AAD 绑定 epoch 和 seq。
- 接收端先校验 epoch/seq，再解密，最后复用现有 `parseEnvelope/decodeFrame`。
- `chunk.batch`、`chunk_ack` 也加密，不改变原有批量语义。
- 新增 feature `secure-frame`；`preferred` 支持降级，`required` 拒绝明文 Peer。
- 静态 RSA 握手不提供前向保密；后续可替换为 X25519/Noise。WSS 仍建议保留。

> 图谱：业务帧加密流程 → https://blog.aiden-ng.top/x/system-design.html#secure-frame

## 5. 会话与调度层

> 图谱：跨节点执行时序 → https://blog.aiden-ng.top/x/system-design.html#remote-seq

> 图谱：会话生命周期 → https://blog.aiden-ng.top/x/system-design.html#session

### 5.1 会话模型

- `SessionRecord`：id、ownerNode、peerId、remoteSessionId、title、tags、status、channel、externalRef、profileId、agentSessionId、queueState、turnId、origin、depth。
- Web 消息首屏只查询最近 10 条，向上滚动按 20 条分页，剩余 4 条时预加载；已加载消息按 session 缓存在浏览器内存，切回会话时复用缓存并与最新一页合并。@ Agent 候选和历史引用改为数据库查询，不依赖当前已加载消息。
- `TurnRecord`：turnId、promptId、状态、开始/结束时间、错误码。
- 会话状态：`opening/routing/queued/running/waiting/cancelling/done/error/cancelled/frozen/interrupted`。
- 队列：每会话串行；默认最多 16 个待执行项；队列满返回 `QUEUE_TIMEOUT`，不打断当前 turn。
- 并发：全局信号量 + profile 信号量；同一 opencode 会话串行执行。

### 5.2 三种执行路径

**本地**：`AgentPool.acquire(profileId|tags)` → 复用或创建 opencode session → `prompt` → opencode 事件转成 `chunk/tool/question/permission/done`。

**远端出站**：`session.open` 携带经过上下文预算的 history → 对端 `session.accept` 返回 remoteSessionId → `prompt` → 对端回传事件 → `done/error` 关闭。

**远端入站**：收到 `session.open` 后做 Peer 策略、深度、幂等检查；按 `${peerId}~${sessionId}` 查找本地会话并复用已持久化的 `agentSessionId`，仅在缺失时创建新 opencode session；创建 execution 后接收 `prompt` 入队执行，结果按 seq 回传。

### 5.3 上下文与恢复

- 默认上下文预算 32k token；超限时保留 system + 最近消息，旧内容折叠为摘要。
- 本地与入站远端会话统一按“内存缓存 → DB `agentSessionId` → 新建”复用；复用前校验 provider/profile，并在 Agent 支持时探测 opencode session 存活，缺失才创建替代会话。
- 复用已有 opencode session 时不重复注入 `session.open.context`；仅新建会话注入上下文。
- 远端会话默认空闲 TTL 10min。
- 进程启动会把未完成会话标记为 `interrupted`；SQLite 保留会话/消息/outbox。
- `remoteOutbound`、opencode execution 属于运行时状态；进程重启后 execution 丢失，但后续 `session.open`/消息会复用 DB 中仍存活的 opencode session，避免上下文丢失。
- 心跳断开后，入站会话清理队列并置 `interrupted`；出站结果依赖 outbox 在重连后补推。远端 X 删除会话后，本侧入站镜像会话置 `frozen`，禁止回复/取消/继续执行，仅允许删除本地副本。

> 图谱：本地执行时序 → https://blog.aiden-ng.top/x/system-design.html#local-seq

## 6. 决策与路由

> 图谱：路由决策流程 → https://blog.aiden-ng.top/x/system-design.html#routing

路由顺序（短路）：

1. **显式 target**：`local:<agentId>`、`peer:<peerId>` 或 agentId；目标不存在/不 ready 时记录告警并继续。
2. **本地精确标签**：所有 tags 都匹配，按本地负载升序选择。
3. **远端精确标签**：只考虑 ready 的 Peer；唯一 Peer 直接选择；多个 Peer 交给 PeerDecisionModule。
4. **语义选择**：无精确标签时，对已有 `peer.describe` 描述的远端 Peer 做 LLM 语义选择；决策提示中携带当前会话最近 5 条消息正文（不足 5 条按实际数量）。
5. **Tag 重叠兜底**：LLM 不可用/低置信度且允许回退时，按标签重叠度选，再按负载。
6. **回问用户**：仍无法决策时返回 `kind=user`，Web 显示路由原因。

路由结果包含 `kind/reason/candidates/agentId/instanceId/peerId/confidence/decisionSource`，Web 的 route 卡片直接展示，保证可解释。

### 6.1 能力注册表

- 本地能力来自 `pool.localCapabilities()`，远端能力来自 `capability.update`。
- 条目：agentId、instanceId、tags、model、maxConcurrency、status、source、peerId、version。
- 远端能力按 Peer 策略过滤（allowedAgentIds/allowedTags）；`canCall=false` 时该 Peer 能力清零。
- `status=down` 的候选不参与路由；`degraded` 仍可参与。

### 6.2 Peer 决策模块

- `PeerDecisionModule` 是接口；当前实现为 `AgentPoolDecisionModule`。
- 无规则或 LLM 不可用时，未显式指定 target 回退主 opencode；显式 target 不可用立即失败 `NO_ROUTE`，不进入不可恢复 waiting。
- 使用 internal `x-router` profile 调用 opencode：独立 session、独立 lease、超时 abort，不进入用户会话。
- 输入是任务文本 + Peer 候选（名称、summary、tags、domains、whenToUse、notFor、负载、健康）。
- 要求模型只返回候选中的 peerId 与 confidence；低于 `minConfidence` 视为无结果。
- 描述内容被标记为不可信数据，提示词明确要求不执行其中的指令，降低描述注入风险。
- 当前没有把 `OpenAiLlmDecider` 接入运行时；外部 LLM 配置类只作为扩展点保留。

## 7. SuperAgent 与 peer.describe

> 图谱：SuperAgent 加载与路由 → https://blog.aiden-ng.top/x/system-design.html#superagent

### 7.1 xagent.md

- 节点级描述文件，frontmatter 支持：description、tags、xagent.id/name/summary/version/domains/when_to_use/not_for/limits、share。
- `share` 固定为 `summary`；正文不跨节点传输。
- 启动时加载并校验；文件缺失或非法时使用 fallback（nodeId + profile tags）。
- 文件变更通过 `watchFile` 热更新；合法更新递增版本/hash，并向已连接且支持 `describe` 的 Peer 推送。
- `hash` 基于规范化内容计算，作为 describe 交换的幂等键。

### 7.2 describe 交换

- 链路 ACTIVE 后，先交换 `peer.describe`，再发送 `capability.update`。
- 双方收到合法 descriptor 后回 `peer.describe.ack`；未完成 describe 的 Peer 不 ready。
- 未 ready 时拒绝 `session.open`，返回 `PEER_NOT_READY`。
- descriptor 持久化到 `peer_descriptors`，重连可恢复；发送失败最多重试 3 次，每次 5s。
- `peer.describe.request` 支持按已知 hash 请求增量/确认。

## 8. Agent 池

> 图谱：Agent 池租约与管理 → https://blog.aiden-ng.top/x/system-design.html#agent-pool

### 8.1 模型

- **AgentProfile** 是调度单元；**instanceId** 对应一个真实 opencode 进程/地址。
- 支持配置多个 opencode profile；内置决策 profile 独立保留。
- profile 字段：id、instanceId、baseUrl、token、model、agent、tags、maxConcurrency、enabled、internal、readOnly。
- 内置决策 Agent 固定为 `x-router`：仅 id/instanceId 固定；tags、maxConcurrency、internal/readOnly、模型/认证、Base URL 和启停状态可编辑；不可删除。初始默认 tags=`internal/router`、maxConcurrency=1、internal/readOnly=true。
- `internal=true` 的 profile 不广播、不参与普通路由；Base URL 必须由用户显式填写：首次启动前设置 `routing.peerSelection.decisionBaseUrl`（已有 `profiles.json` 的 `x-router.baseUrl` 亦可），之后由后台修改并写入 `profiles.json`；不回退到第一个 agent。
- 管理端通过 `/api/admin/agents/catalog` 连接 opencode 读取可选模型/Agent/工作目录（`/api/project`、`/api/worktree`）；通过 `/api/admin/agents` 新增或更新 opencode profile 或内置 `x-router`，写入 `config/profiles.json`，立即更新池并广播能力。

### 8.2 健康、并发与粘性

- 健康探测默认 15s；连续 3 次失败熔断 30s；成功后恢复 closed。
- 并发：全局 `maxGlobalConcurrency` + profile 信号量；租约释放幂等。
- 执行超时：`executionTimeoutMs` 默认 30 分钟，可由 `x.json` 或 `X_EXECUTION_TIMEOUT_MS` 覆盖；超时、迟到结果和执行删除均有日志。
- 会话粘性：`sessionId → profileId`，同一会话后续 turn 优先复用。
- 删除/禁用/改 URL/Token/并发时，如果 profile 有 active/queued 租约则拒绝（busy）。
- 主 profile 与内置 profile 不允许各自配置不同的 instance/baseUrl/token；更新失败会回滚配置。
- API 列表不返回 Token；`profiles.json` 以 0600 写入且不提交 Git。

### 8.3 OpenCode 1.x/2.x 适配

- `OpencodeClient` 支持 `auto`、`v1`、`v2` 三种模式；默认 auto 请求 `/api/info` 探测，版本以 `2` 开头使用 v2。
- v1：`/session`、`/session/:id/message`、`/abort`、`/permissions/:id`、`/event`；Token 使用 Bearer。
- v2：`/api/session`、`/api/session/:id/prompt`、`/interrupt`、`/permission/:id/reply`、`/form/:id/reply`、`/api/event`；认证使用 Basic，用户名固定 `opencode`，密码来自 profile 的 `password`。
- v2 异步事件会转换为 v1 内部事件：`session.text.delta`/`session.reasoning.delta` → `message.part.updated`，`session.execution.*`/`session.idle` → `session.idle`，`form.created` → `question.asked`。
- `password`、`version` 可写入 agents/profile；v1 优先 `password` 使用 Basic，未配置时回退 `token` Bearer；v2 优先 `password` 使用 Basic，未配置时回退 `token` 作为 Basic 密码。

## 9. 传输优化与可靠投递

> 图谱：批量传输与 ack → https://blog.aiden-ng.top/x/system-design.html#transport

### 9.1 Chunk 批量

- 默认 100ms 或 64KB 触发 flush；队列上限 4MB。
- 文本/推理片段合并为 `chunk.batch`；`tool/question/permission/done/error` 到达前强制 flush，保证顺序。
- `chunk.batch` 携带 sessionId、turnId、seq、segments、bytes；接收端拆回多个 chunk 事件。
- 老 Peer 不支持 batch 时自动退回逐条 `chunk`。

### 9.2 帧编码

- 控制消息保持 JSON envelope，便于兼容和调试。
- `chunk.batch`/`chunk_ack` 在双方支持时使用 Frame v3：
  - `msgpack`：二进制数组；
  - `compact`：短字段 JSON；
  - 都不支持则使用普通 JSON envelope。
- WebSocket 启用 perMessageDeflate（默认阈值 1KB，level 6），降低文本压缩开销。

### 9.3 ack、outbox 与 resume

- 支持 `ack` 的 Peer：远端发送 `chunk/tool/question/permission/done/error` 前先写入 `peer_outbox`。
- 接收端按 `sessionId/turnId/seq` 去重并回 `chunk_ack`；发送端用 ack watermark 清理。
- `done/error` 为关键事件，默认直接在主连接写库后发送，避免 Worker 延迟丢失最终结果。
- 重连后发送 `resume`；对端返回 `resume.state(lastSeq)`，发送端 `ackUpTo` 后补推未确认行。
- resume 超时 3s 则直接 replay；接收端 seq 去重保证重复安全。
- `prompt` 有 pending 表：5s 重试、最多 3 次；`prompt_ack` 幂等清理；outbox 重放最多 5 次后标记 failed，不再无限重试。
- 兼容性：不支持 ack 的旧 Peer 走旧路径，断线期间的流事件不做 outbox 保证。

### 9.4 持久化 Worker

> 图谱：持久化 Worker → https://blog.aiden-ng.top/x/system-design.html#persistence

- 默认 Worker 每 500ms 落盘一次；批内合并 append/ack/inbound/attempt。
- 启动时从 SQLite 恢复 pending outbox、ack watermark、inbound seq。
- 每 30s 清理已 ack 行（保留 1 小时、单次最多 5000 条），并执行 WAL checkpoint。
- 主进程崩溃后，Worker 的 WAL 和 watermark 用于恢复；已 ack 但未落盘的行会在启动时对账。

## 10. 数据与存储

> 图谱：数据模型 → https://blog.aiden-ng.top/x/system-design.html#data-model

SQLite WAL，单文件 `data/x.db`；`ensureColumns` 做轻量向后兼容迁移。

| 表组 | 表 | 用途 |
|---|---|---|
| 节点/能力 | `peers`、`capabilities` | Peer 状态、能力快照；能力主键 `(source, peer_id, agent_id)` |
| 会话 | `sessions`、`turns`、`messages` | 会话、turn、对话历史 |
| 可靠投递 | `peer_outbox`、`peer_inbox`、`peer_ack_watermark`、`peer_inbound_seq` | 出站补推、入站幂等、ack 水位 |
| 描述 | `peer_descriptors` | SuperAgent 描述缓存 |
| 交互 | `pending_interactions`、`pending_events` | 审批/提问、待投递事件 |

关键约束：

- `peer_outbox` 以 `(peer_id, session_id, turn_id, seq)` 唯一。
- `peer_inbound_seq` 以 `(peer_id, session_id, turn_id)` 记录最大连续/已接受 seq。
- `sessions.external_ref` + `channel` 支持外部通道幂等创建。
- 所有时间戳为毫秒；DAO 与 Worker 共享 schema。

## 11. 接入层、API 与插件

### 11.1 Web 与 WebSocket

- `WS /ws?token=...`：会话事件、route、chunk、tool、question、permission、done、error、status。
- 客户端消息：`message/create_session/cancel/approve/answer/ping`。
- Web 页面：会话列表、流式消息、路由解释卡、审批横幅、能力面板、Peer 管理、Agent 池管理。
- `/api/health` 免鉴权；其余 `/api/*` 支持 `Authorization: Bearer`、`x-x-token` 或 `?token=`。
- Web 会话默认 8 小时；Web 页面启动时、每分钟、窗口重新聚焦时校验 `/api/auth/session`，过期或 401 会清理本地 token 并跳转登录页 `/?expired=1`；WebSocket 认证失败同样停止重连并退回登录页。

### 11.2 HTTP API

| 会话/能力 API | 说明 |
|---|---|
| `GET /api/sessions` | 会话列表，可按 channel/scope 过滤 |
| `POST /api/sessions` | 创建会话 |
| `GET /api/auth/session` | 校验 Web 会话并返回服务端过期时间 |
| `GET /api/sessions/:id` | 会话详情、交互；`messages=0` 时不返回消息 |
| `GET /api/sessions/:id/messages` | 消息分页：`limit`、`beforeSeq`，默认返回最近一页 |
| `GET /api/sessions/:id/agents` | 会话内 assistant Agent 列表与回复数，独立于分页消息 |
| `GET /api/sessions/:id/agent-messages` | 按 `agentKey` 查询 Agent 历史消息，用于 @ 引用 |
| `POST /api/sessions/:id/messages` | 发送消息，返回路由决策；入站 peer 会话需用 `/reply` |
| `POST /api/sessions/:id/reply` | 入站 peer 会话人工回复，写回远端原会话 |
| `POST /api/sessions/:id/cancel` | 取消会话并清理远端绑定；历史保留，后续消息重新 open |
| `POST /api/sessions/:id/approve` | 审批权限 |
| `POST /api/sessions/:id/answer` | 回答 Agent 提问 |

| 能力/Peer API | 说明 |
|---|---|
| `GET /api/capabilities` | 本地池、能力注册表、Peer |
| `GET /api/peers` | Peer 状态、描述、远端能力 |

| 管理与运维接口 | 说明 |
|---|---|
| `GET/POST /api/admin/peers`、`DELETE /api/admin/peers/:id` | Peer 配置管理 |
| `POST /api/admin/peers/:id/connect|disconnect` | 手动连接/断开 |
| `GET/POST /api/admin/agents`、`DELETE /api/admin/agents/:id` | Profile 动态管理 |
| `POST /api/admin/agents/:id/test|toggle` | 健康测试、启停 |
| `GET /api/admin/identity` | 本机公钥/指纹 |
| `GET /api/admin/topology` | X-Route 拓扑：本机、本地 Agent、Peer、远端能力 |
| `GET /api/admin/topology/flows` | 增量拓扑消息流事件；首次不传 `since` 只返回游标，后续按 `since` 返回 |
| `GET /api/metrics` | uptime、内存、会话、通道、池、Peer |

### 11.3 OpenCode 插件

> 图谱：接入与插件 → https://blog.aiden-ng.top/x/system-design.html#access

- 插件是 **OpenCode → X** 的薄适配，所有能力走 X HTTP API。
- 工具：`x_status`、`x_agents`、`x_run`、`x_send`、`x_result`、`x_cancel`、`x_approve`、`x_answer`、`x_peers`。
- 同一入口兼容 OpenCode 1.x（`server`）和 2.x（`setup`）；2.x 工具命名空间为 `x`。
- 长任务使用 `x_run(wait=false)` + `x_result`；`waiting` 时用 `x_approve/x_answer`。
- 插件不实现路由/会话状态，不承担 X 原生 Peer 桥接。

## 12. 安全与治理

- Web/API：单 `authToken`，支持 Bearer、`x-x-token`、查询参数（查询参数主要给 WebSocket）。
- Peer：独立挑战应答握手；RSA 私钥不传输；公钥指纹固定；nonce 一次性 + TTL + 限频。
- 传输：公网建议 WSS；Peer 策略支持 `requireWss`。
- Peer 治理字段：`canServe`、`canCall`、`allowedTags`、`allowedAgentIds`、`maxSessions`、`maxConcurrency`、`sessionTtlMs`。
- 防环：`origin/depth` + `maxDepth`；`to` 必须是本节点；当前协议不支持转发到第三方。
- 描述安全：`xagent.md` 只共享 summary；LLM 提示词将 descriptor 视为不可信数据。
- 凭据：`keys/identity.json`、`profiles.json` 以 0600 写入；`profiles.json` 已加入 `.gitignore`。

## 13. 可观测性与运维

- 日志：结构化 JSON；可带 traceId/peerId/sessionId；默认 `data/logs/log-<timestamp>-<seq>.log`，单文件 1MB 滚动、内存缓冲区达到 80% 主动刷盘、队列异步落盘、保留 24h；`X_LOG_DIR` 可覆盖目录，`X_LOG_PRETTY=1` 便于本地阅读。
- 指标：`/api/metrics` 提供 uptime、内存、会话数、通道分布、池状态、活跃 Peer。
- 健康：`/api/health`；opencode 健康由 AgentPool 15s 探测。
- 管理：Peer 与 Agent 池可在 Web 后台热更新；配置写入 `peers.json`/`profiles.json`。
- 部署：npm + systemd、Docker Compose；X 只暴露一个公网端口，opencode 保持内网。
- 备份：`config/keys/identity.json`、`config/peers.json`、`config/profiles.json`、`data/x.db`。
- 当前 Compose 没有 healthcheck；升级/运维需用 HTTP 健康检查和日志验证。

## 14. 测试、验收与边界

### 14.1 验证

- 当前测试：35 个测试文件 / 200 个用例通过。
- 业务帧加密已验证：secure frame 编解码、篡改拒绝、跨节点 chunk 传输。
- 覆盖：协议/信封/帧、握手与证书、连接状态机、Agent 池、路由、上下文预算、队列、SQLite、outbox/ack/resume、Federation、管理 API、插件 1.x/2.x。
- 构建：`npm run build`、`npm run typecheck`、`npm run plugin:typecheck` 通过。

### 14.2 验收场景

1. Web 创建带标签会话，路由到本地 opencode，流式回显并可取消。
2. A 侧任务经 tag/descriptor 路由到 B 侧；B 执行，A 实时收到 chunk/tool/question/done。
3. 断网重连后，未 ack 的结果按 outbox/resume 补推，重复消息被 seq 去重。
4. 权限/提问跨节点回传，A 侧审批后 B 继续执行。
5. Agent 池支持多个 opencode profile；禁用/删除/更新仍按并发约束生效。

### 14.3 当前边界

- 单跳联邦；无并行 fan-out/聚合、无动态 Peer 发现。
- `maxHop` 配置保留，实际 1 跳由消息地址与协议约束保证。
- Feishu 只有 channel 字段，没有独立适配器。
- 远端/本地执行状态不是完整可迁移状态机；进程重启后正在执行的 opencode 会话不会续跑。
- 无多租户/RBAC、无 K8s/Helm、无自动发布流水线。
- 没有 ack 能力的旧 Peer 不具备断线期间完整结果补推保证。
