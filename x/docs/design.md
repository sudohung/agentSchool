# X — 跨网络 Agent 协作平台设计

> 版本 v0.1 ｜ 2026-11-28 ｜ 状态：待实现
> 技术栈：Node.js + TypeScript ｜ 部署：单机 Docker Compose

## 1. 目标与边界

X 是一个可部署的 Agent 协作节点：对内驱动本机多个 opencode 实例，对外以 Web 和「另一个 X」为接入端，X 与 X 之间通过长连接组成联邦，实现跨网络的 Agent 协作。

- **做**：接入层、连接层（联邦）、决策层、Agent 池层；会话级跨节点透传。
- **不做**：不管理 opencode 进程生命周期（只连已存在地址）；不引入 Redis/MQ/注册中心；MVP 仅 1 跳联邦；MCP 对外接口后置。

## 2. 总体架构

```mermaid
flowchart TB
    subgraph 接入端
        W[Web 浏览器]
        P[对端 X]
    end
    subgraph X实例
        A[接入层<br/>Web 通道 / Peer Gateway / HTTP API]
        C[连接层<br/>PeerLink·握手鉴权·心跳重连·信封协议]
        D[决策层<br/>能力注册表·路由(规则→LLM兜底)·会话映射]
        G[Agent 池层<br/>实例注册·健康·并发租约·OpencodeClient]
    end
    subgraph 内网
        O1[opencode #1]
        O2[opencode #2]
    end
    W -->|WS| A
    P <-->|WSS 长连接| C
    A --> D --> G --> O1 & O2
    C <--> D
```

| 层 | 职责 |
|---|---|
| 接入层 | WebSocket/HTTP 入口、用户鉴权、会话列表与事件展示、审批交互 |
| 连接层 | 握手鉴权、长连接状态机、信封编解码、心跳重连、去重、1 跳转发 |
| 决策层 | 能力注册表、路由选择、上下文预算、会话映射 |
| Agent 池层 | opencode 实例配置、健康与熔断、并发租约、会话粘性 |

**四条原则**：只有 X 暴露公网端口；控制面与数据面分离；单实例可独立工作，联邦只是把远端 X 当成特殊执行者；会话状态唯一归属上行 X。

## 3. 连接层

### 3.1 信封协议

```json
{ "v": 1, "id": "uuid", "type": "prompt", "ts": 1730000000,
  "from": "x-a", "to": "x-b", "traceId": "t-...", "corrId": "session-...", "payload": {} }
```

- `id` 全局唯一，用于 at-least-once 去重（每 peer LRU + TTL 10min）。
- `traceId` 贯穿跨 X，日志、Web 调试视图共用。
- `chunk` 携带 `seq`，断线后从最后 seq 续传。

消息类型：`hello / challenge / auth / auth_ok / capability.update / session.open / session.accept / prompt / chunk / tool / question / permission / answer / done / error / cancel / ping / pong`。

### 3.2 握手（挑战应答 + 公钥固定）

```mermaid
sequenceDiagram
    participant A as 主动方 X-A
    participant B as 被连方 X-B
    A->>B: hello
    B->>A: challenge(nonceA, TTL 30s)
    Note over A: 生成 nonceB
    A->>B: auth{ RSA-OAEP(AESKey) + IV + AES-GCM(nonceB | pubKeyA | nonceA) }
    Note over B: 用私钥解出 AESKey → 解密<br/>校验 nonceA 一致<br/>校验 pubKeyA 指纹 == 配置值
    B->>A: auth_ok{ RSA-OAEP(AESKey2) + IV + AES-GCM(nonceA | nonceB) }
    Note over A: 解密并校验 nonceA+nonceB 一致
    A->>B: 进入 ACTIVE，开始通信
```

- 握手直接跑在 WS 前几帧，不额外开 HTTP 端点。
- RSA 不能直接加密变长数据，实际为 **RSA-OAEP 包 AES-GCM 会话密钥**。
- `nonceA` 一次性消费、TTL 30s、按 IP 限频；公钥必须与配置指纹一致，否则断开并告警。
- 回程用 X-A 的公钥加密，双向证明私钥持有。

### 3.3 连接状态机

```mermaid
stateDiagram-v2
    [*] --> CONNECTING
    CONNECTING --> CHALLENGE_SENT: 发出 hello
    CHALLENGE_SENT --> AUTH_PENDING: 收到 challenge
    AUTH_PENDING --> ACTIVE: 双向校验通过
    AUTH_PENDING --> CLOSED: 校验失败/超时/指纹不符
    ACTIVE --> DRAINING: 主动下线
    ACTIVE --> CONNECTING: 心跳超时(3×15s)或断线退避
    DRAINING --> CLOSED
```

### 3.4 断线与幂等

- 心跳 15s，连续 3 次无 pong 判定断线；重连指数退避 1s→30s（带抖动）。
- 远端执行不因连接断开而中断，结果落库；重连后按 `corrId + seq` 补推。
- 去重保证至少一次；会话内消息按 seq 保序。

## 4. 决策层

能力条目：

```json
{ "agentId": "oc-1", "instanceId": "i-1", "tags": ["code-review", "java"],
  "model": "xxx", "maxConcurrency": 2, "status": "healthy",
  "source": "local", "peerId": null, "version": 12 }
```

路由流水线（短路，每步可解释，结果写入 Web 的 route 卡片）：

```mermaid
flowchart LR
    S[消息] --> E{显式 target?}
    E -->|是| P1[直发指定 agent/peer]
    E -->|否| L{本地精确 tag?}
    L -->|是| P2[本地最小负载]
    L -->|否| R{远端精确 tag?}
    R -->|是| P3[远端 X 执行]
    R -->|否| LLM[LLM 在候选清单中选择]
    LLM --> U[仍不确定则回问用户]
```

- 不做「舍近求远」：本地有匹配就不再打到远端。
- 能力来源：静态配置 + 建连上报 + 变更增量推送，带 TTL（借鉴 Nacos 注册与健康模型）。
- **上下文预算**：默认 32k token 估算；`session.open` 时超限在上行做摘要；之后只发增量 delta，不重发全量历史；远端会话空闲 TTL 10min，由上行负责回收。

## 5. Agent 池层

```json
{ "instances": [
  { "id": "oc-1", "baseUrl": "http://opencode-1:4097", "token": "***",
    "workdir": "/workspace/a", "tags": ["java"], "model": "default", "maxConcurrency": 2 }
]}
```

- X 只连已存在实例，不拉起容器；容器编排交给 Compose。
- 健康 15s 探测，连续 3 次失败熔断 30s（借鉴 Dubbo 熔断）。
- 并发：全局信号量 + 单实例信号量 + 会话串行锁。
- 粘性：`sessionId` 哈希固定实例；实例故障时在上行重开会话并做有界上下文重放。
- `question / permission`：透传给会话所有者；所有者未响应按策略自动拒绝（默认）。

## 6. 接入层

| 接口 | 说明 |
|---|---|
| `WS /ws` | Web 实时通道：消息流、事件、审批 |
| `HTTP /api/sessions` | 会话列表与详情 |
| `HTTP /api/messages` | 发送消息 |
| `HTTP /api/capabilities` | 能力/agent/peer 状态 |
| `HTTP /api/approvals` | 审批响应 |

- Web：Vite + React 轻量单页，无重型组件库；含会话列表、流式消息、路由解释卡片、审批横幅、peer/agent 状态面板。
- 鉴权：Web 用户走统一 Bearer/Cookie Token；peer 走独立握手通道，不复用 Web Token。

## 7. 数据模型（SQLite WAL，单文件）

| 表 | 关键字段 |
|---|---|
| peers | id, base_url, public_key_fp, status, last_seen |
| capabilities | agent_id, instance_id, tags, source, peer_id, version |
| sessions | id, owner_node, peer_id, remote_session_id, context_state, ttl |
| messages | id, session_id, seq, role, content, trace_id, created_at |
| pending_events | id, session_id, seq, payload, delivered |

DAO 抽象，后续可平滑替换 Postgres。

## 8. 部署与目录

```text
x/
  src/protocol/     信封、消息类型、编解码
  src/connection/   握手、PeerLink、状态机、重连、去重
  src/decision/     能力注册表、路由、上下文预算
  src/pool/         OpencodeClient、健康、信号量、粘性
  src/access/       HTTP/WS API
  web/              轻量前端
  config/           peers.json、agents.json、keys/
  data/             x.db
```

单镜像 + Docker Compose：`x` 暴露唯一公网端口，`opencode-1..N` 仅内网且各自挂载独立 workspace 卷。`x keygen` 生成密钥对，`x peer add` 写入对端地址与公钥指纹。

## 9. 关键取舍

| 取舍 | 原因 |
|---|---|
| 进程内状态 + SQLite，不引中间件 | 单节点轻便，部署即用；模式借鉴而非依赖 Redis/Nacos |
| 静态 peer + 1 跳转发 | 避免环与风暴，MVP 够用；多跳后置 |
| 显式/标签路由优先，LLM 只兜底 | 可解释、可控制、成本低 |
| 会话状态归上行、远端只持执行态 | 收尾与续写责任唯一，避免双写冲突 |

## 10. 里程碑与验收

1. **骨架**：协议 + 握手 + 单 agent 打通（Web → 本地 opencode → 流式回显）。
2. **池与决策**：多实例、健康熔断、标签路由、审批透传。
3. **联邦**：X 间建连、能力上报、会话级透传、断线续传。
4. **加固**：指标与日志、消息重放、审计视图。

验收标准：两个 X 实例分别部署在不同网络，A 侧 Web 发一条任务，经决策选择 B 侧 agent 执行，B 侧流式回传，A 侧展示并可中途取消；断网 30s 内重连后结果不丢。
