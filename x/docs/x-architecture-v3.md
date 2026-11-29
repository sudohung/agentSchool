# X 可靠性与扩展性架构设计 v3

> 状态：设计评审稿  
> 配套图谱：https://blog.aiden-ng.top/x/architecture-v3.html  
> 目标：在单进程、SQLite、无 Redis/MQ 的前提下，收敛 SessionManager 职责，解决 target、并发中断、断线恢复、终态一致性与扩展性问题。

## 1. 结论

X 采用模块化单体，不拆微服务。核心形态：

```text
Transport -> Application -> Domain
Infrastructure -> Ports <- Application
```

关键约束：

- 同一 Session 只有一个写者
- Domain 不依赖 SQLite、WebSocket、opencode
- 命令表达意图，事件表达事实
- 语义事件可重放，流式 chunk 只做瞬态事件
- target 绑定是服务端事实
- 终态由事务保证，只写一次
- 不引入完整 Event Sourcing、全局 Mediator、Saga 或 ORM

## 2. 分层与职责

| 层 | 组件 | 职责 | 禁止 |
|---|---|---|---|
| Transport | AccessServer、PeerGateway、Web | 协议、鉴权、命令构造 | 修改业务状态 |
| Application | CommandGateway、SessionActor、TurnRunner、InteractionService | 编排、事务、超时、取消 | 承担领域规则 |
| Domain | SessionAggregate、TurnStateMachine、RouteBinding | 状态、规则、不变量 | 依赖基础设施 |
| Ports | ProviderPort、SessionRepository、EventStore、PeerPort | 能力接口 | 包含业务决策 |
| Infrastructure | SQLite、OpenCode Adapter、PeerLink、日志/指标 | I/O、序列化、网络 | 反向依赖 Domain |

推荐模块：

```text
src/domain/session
src/domain/interaction
src/application/commands
src/application/session
src/application/queries
src/ports
src/adapters/provider
src/adapters/transport
src/adapters/persistence
src/access
src/bootstrap
```

## 3. 核心领域模型

### 3.1 SessionAggregate

```ts
interface SessionAggregate {
  id: string;
  version: number;
  state: 'active' | 'waiting' | 'closing' | 'closed' | 'frozen';
  route: RouteBinding;
  turns: Map<string, TurnState>;
  queue: TurnQueue;
  interactions: Map<string, InteractionState>;
  lastEventSeq: number;
}
```

Aggregate 只负责命令校验、状态迁移和产生领域事件。

### 3.2 RouteBinding

```ts
type RouteBinding =
  | { mode: 'auto'; lastTarget?: string; state: 'unbound' | 'bound' }
  | { mode: 'local' | 'peer'; target: string; state: 'bound' | 'unavailable'; reason?: string };
```

规则：

- `auto`：每个 turn 解析一次，成功后记录 `lastTarget`
- `local/peer`：显式绑定，只有用户主动切回 auto 才变化
- 显式 target 不可用：当前 turn 返回 `ROUTE_TARGET_UNAVAILABLE`，不切换其他 Agent
- target 恢复后不自动重试旧 turn，用户重新发送

### 3.3 TurnState

```text
created -> queued -> resolving_target -> dispatching -> running
                                                   -> waiting_input -> running
                                                   -> recovering -> finalizing
                                                   -> terminal
```

不变量：

- `terminal` 只能进入一次
- `running` 才允许 append
- `waiting_input` 必须存在 interaction 或超时
- `dispatching` 必须有 deadline
- 终态必须同时更新 session、turn、message、event

### 3.4 InteractionState

Interaction 由当前 Session 的 Actor 修改；Transport 只发送命令。

```ts
interface InteractionState {
  id: string;
  turnId?: string;
  kind: 'permission' | 'question';
  status: 'pending' | 'submitting' | 'resolved' | 'failed' | 'expired';
  externalId: string;
  payload: unknown;
}
```

## 4. 命令与事件

### 4.1 命令

```ts
type SessionCommand =
  | SubmitPromptCommand
  | AppendPromptCommand
  | AbortTurnCommand
  | CancelSessionCommand
  | AnswerInteractionCommand
  | ReplyPermissionCommand
  | PeerPromptCommand
  | PeerCancelCommand;
```

统一字段：

```text
commandId / sessionId / traceId / origin / receivedAt / expectedVersion?
```

### 4.2 命令顺序

```text
control: abort / cancel / close / timeout / peer.cancel
normal:  prompt / append / answer / permission / peer.prompt
```

同一 Session：

- control 命令优先
- normal 命令 FIFO
- TurnRunner 持有 AbortSignal
- Actor 不等待 LLM、open session、prompt 等长 I/O

### 4.3 事件分层

| 类型 | 存储 | 用途 |
|---|---|---|
| 语义事件 | `session_events` | turn/route/message.final/interaction，可重放 |
| 明细事件 | `turn_events` | 审计和排障 |
| 流式事件 | 内存 + message draft | UI 实时展示，不占 session seq |
| Peer 投递序号 | `peer_outbox` | 仅传输层可靠投递 |

`session_events.seq` 由事务内统一分配，所有语义事件共享同一 per-session 单调序列。

### 4.4 幂等

```text
peer_inbox       帧级去重
session_commands 命令级幂等
peer_outbox      投递重试
session_events   事实重放
```

不把所有命令都持久化成完整 command journal；只持久化有副作用和需要跨请求幂等的命令。

## 5. SessionActor 与 TurnRunner

### 5.1 Actor 边界

```text
Actor:
  快速校验、写状态、入队、启动 Runner
  不执行路由、LLM、open session、provider prompt

TurnRunner:
  路由、LLM 决策、open peer、prompt、超时、取消
  结束时投递 TurnCompletedCommand
```

### 5.2 处理流程

```text
enqueue(command)
  -> commandId 去重
  -> control 优先
  -> aggregate.handle(command)
  -> UnitOfWork.commit(aggregate, events)
  -> EventBus.publish
  -> CommandResult
```

### 5.3 生命周期

- `running/waiting/recovering` 不回收
- 空闲 10 分钟可回收
- terminal 上下文保留 10 分钟
- 被 Web 订阅的 Session 不回收

## 6. 路由与 Target

### 6.1 策略顺序

```text
ExplicitTarget
  -> LocalTag
  -> RemoteTag
  -> SemanticPeer
  -> LocalFallback
```

- 显式 target 失败：立即结束，不继续后续策略
- auto：决策失败、低置信度、Provider 429 时可回退本地主 profile
- 决策和建链在 TurnRunner 内执行，可被 control 命令取消

### 6.2 Target 持久化

```sql
ALTER TABLE sessions ADD COLUMN route_mode TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE sessions ADD COLUMN target_key TEXT;
ALTER TABLE sessions ADD COLUMN target_state TEXT NOT NULL DEFAULT 'unbound';
ALTER TABLE sessions ADD COLUMN target_reason TEXT;
```

前端 localStorage 只做回显，服务端字段为事实。

## 7. 本地与远端执行

### 7.1 本地

```text
AgentPool.acquire(profile)
  -> Lease 暴露 ProviderAdapter
  -> open / prompt
  -> SSE 与 snapshot 对账
  -> TurnCompletedCommand
```

ProviderAdapter 必须透传 profile 的 `model` 和 `agent`。

### 7.2 远端

```text
A: session.open -> prompt -> chunk/done
B: InboundGateway -> SessionActor -> InboundTurnRunner -> opencode
```

规则：

- 入站 Peer 只做协议归一化，不成为第二套 Session 状态所有者
- cancel 与 prompt 不并发修改同一 execution
- append 只允许当前 turn running 且同 target
- target 断线返回 `ROUTE_TARGET_UNAVAILABLE` 或 `REMOTE_TARGET_UNAVAILABLE`

## 8. 持久化与恢复

### 8.1 事务边界

以下写入同一事务：

```text
turn terminal
+ assistant final message
+ session version/status
+ session_events seq
+ last_event_seq
```

禁止：

```text
session done 但 turn running
message 已写但 turn 无终态
event 已发但 DB 未提交
```

### 8.2 session_events

```sql
CREATE TABLE session_events (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  type TEXT NOT NULL,
  turn_id TEXT,
  command_id TEXT,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, seq)
);
```

- 事务内分配 seq
- 流式 chunk 不进入该表
- message draft 每 100~300ms 或 1~2KB checkpoint

### 8.3 Web 恢复

```text
WS /ws?sessionId=&afterSeq=123
```

顺序：

```text
1. 建立实时订阅并缓冲
2. 读取 snapshot，拿到 seq=S
3. 回放 (S, 订阅起点] 缓冲
4. 按 seq 去重
5. 释放缓冲
6. afterSeq 超出保留窗口 -> snapshotOnly
```

### 8.4 启动恢复

```text
加载未终态 session/turn
  -> provider snapshot 对账
  -> peer 未连接标记 remote_unavailable
  -> 不可恢复标记 interrupted
  -> 发布 session.recovered
```

所有等待状态必须有超时出口。

## 9. 错误、背压与安全

### 9.1 错误码

```text
NO_ROUTE
ROUTE_TARGET_UNAVAILABLE
REMOTE_TARGET_UNAVAILABLE
DISPATCH_FAILED
TURN_ABORTED
SESSION_CANCELLED
COMMAND_INBOX_FULL
SESSION_QUEUE_FULL
OUTBOX_BACKPRESSURE
```

Domain 不抛 HTTP 异常；Adapter 抛基础设施错误；Application 统一映射。

### 9.2 背压

- Actor inbox 满：拒绝并返回 `COMMAND_INBOX_FULL`
- 会话队列满：返回 `SESSION_QUEUE_FULL`
- Peer outbox 超限：暂停新远端 prompt，返回可重试错误
- 流式 chunk 继续使用 batch，不单独限流

### 9.3 安全

- Web/Admin TOTP 会话到期即失效
- Peer 命令必须校验 peer/session 归属
- 对端不能改写本地 target
- `commandId` 幂等防重放
- 日志不记录 token/password/完整 prompt

## 10. 可观测性

统一字段：

```text
traceId / commandId / sessionId / turnId / targetKey / peerId / profile
```

指标：

```text
turn_queue_ms
target_resolve_ms
target_unavailable_total
turn_first_chunk_ms
turn_total_ms
turn_error_total{code}
interaction_wait_ms
outbox_pending
peer_reconnect_total
peer_error_total{source}
provider_error_total{code}
```

日志与指标通过 Decorator 包装 Port，不侵入 Domain。

## 11. 设计模式映射

| 问题 | 模式 | 落点 |
|---|---|---|
| 会话并发 | Actor / Serialized Command Bus | SessionActorRegistry |
| 状态迁移 | State Machine | TurnStateMachine |
| 目标选择 | Strategy | Explicit / Tag / Semantic / Fallback |
| Provider 隔离 | Ports & Adapters | ProviderPort + OpenCode Adapter |
| 事务一致性 | Repository + Unit of Work | SessionRepository / EventStore |
| 可靠投递 | Outbox | peer_outbox |
| UI 恢复 | Event-backed Projection | session_events + messages |
| 日志指标 | Decorator | TracedProvider / MetricsPort |
| 协议隔离 | Anti-Corruption Layer | Peer / Provider Mapper |

## 12. 实施顺序

### Phase 1 地基

1. SessionActor
2. TurnStateMachine
3. session 语义事件 seq
4. 终态事务

### Phase 2 target

5. route binding 落库
6. abort/cancel 分离
7. 显式 target fail closed

### Phase 3 恢复

8. Web snapshot + buffer + afterSeq
9. message draft checkpoint
10. 启动恢复对账

### Phase 4 扩展

11. ProviderPort 接管 Lease
12. RouteStrategy 拆分
13. 指标、管理端时间线、死代码清理

## 13. 验收标准

```text
abort 不被 LLM/open session 阻塞
abort 后新 prompt 必达指定 target
显式 target 不可用返回明确错误，不换目标
断线重连无消息/状态缺口
重启不出现永久 waiting
所有 turn 终态 session/turn/message 一致
新增 Provider 只新增 Adapter，不改 Domain/SessionActor
```
