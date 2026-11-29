# X 架构 v3：分层、模块边界与设计模式落地

> 定位：在 v2 可靠性设计稿基础上，给出“上层设计观 + 分层原则 + 模式组合 + 模块拆分”的可落地方案。  
> 目标：稳定可靠、异常可控、扩展成本低；保持单进程 + SQLite，不引入 Redis/MQ，不拆微服务。  
> 核心判断：问题不在模块数量，而在 SessionManager 同时承担了领域、应用、编排、传输和基础设施职责。

## 1. 总体设计观

### 1.1 三个基本判断

```text
1. Domain 不依赖基础设施
2. Command 表达意图，Event 表达事实
3. 同一 Session 只有一个写入者
```

对应三个架构选择：

```text
Ports & Adapters（六边形）
+ Session Actor（单写者）
+ Event-backed State（语义事件 + 读模型）
```

不是完整 Event Sourcing。事件只承担：

- 终态审计
- 断线恢复
- UI 重放
- 跨模块解耦

不承担：

- 全量 token 级重放
- 所有状态从零重建
- 复杂事件版本迁移

### 1.2 一个中心、两条总线、四层

```text
            ┌──────────────────────────────────────┐
            │        Interface / Transport          │
            │ Web / HTTP / Peer / Plugin / Admin   │
            └──────────────────┬───────────────────┘
                               │ Command / Query
            ┌──────────────────▼───────────────────┐
            │        Application / Orchestration    │
            │ CommandGateway / SessionActor          │
            │ TurnCoordinator / InteractionService  │
            └──────────────────┬───────────────────┘
                               │ Ports
            ┌──────────────────▼───────────────────┐
            │              Domain                   │
            │ Session / Turn / Route / Interaction  │
            │ StateMachine / Policies / Invariants  │
            └──────────────────┬───────────────────┘
                               │ Ports
            ┌──────────────────▼───────────────────┐
            │        Infrastructure / Adapters      │
            │ SQLite / OpenCode / WebSocket / Peer  │
            └──────────────────────────────────────┘
```

依赖方向永远向内：

```text
Transport -> Application -> Domain
Infrastructure -> Ports <- Application
Domain 不 import Application、Infrastructure、Node API
```

### 1.3 边界原则

- Transport 只做协议解析、鉴权、命令构造
- Application 只做用例编排、事务、权限、生命周期
- Domain 只做业务状态、规则、不变量
- Infrastructure 只做 I/O、序列化、网络、数据库
- 任何跨层调用都必须经过接口，不允许反向依赖

## 2. 限界上下文

| 上下文 | 职责 | 不负责 |
|---|---|---|
| Access | Web/HTTP/Peer 接入、Token/TOTP、连接生命周期 | 会话业务状态 |
| Session | Session 聚合、Turn 生命周期、队列、取消 | opencode 协议细节 |
| Routing | 能力快照、target 解析、路由策略 | 建立实际连接 |
| Interaction | 审批、问题、表单、回答 | 执行 Agent |
| Execution | Provider 适配、流式事件、abort | 会话状态归属 |
| Transport | Peer 连接、帧编码、ack/resume | 业务决策 |
| Persistence | 聚合、事件、outbox、投影 | 业务规则 |
| Observability | 日志、指标、trace、审计 | 状态修改 |

上下文之间只通过：

```text
Command
Domain Event
Query DTO
Port Interface
```

禁止直接互相访问内部 Map、内部类和数据库表。

## 3. 设计模式组合

| 问题 | 模式 | 落点 | 说明 |
|---|---|---|---|
| Session 并发 | Actor / Serialized Command Bus | `SessionActorRegistry` | 同 session 单写者 |
| 命令入口 | Command + Handler | `SubmitPromptCommand` | 意图明确、可幂等 |
| 状态迁移 | State Machine | `TurnStateMachine` | 非法状态不可表达 |
| 目标选择 | Strategy | `ExplicitTargetPolicy`、`TagRoutePolicy`、`SemanticRoutePolicy` | 避免 router 巨石 |
| Provider 适配 | Ports & Adapters | `ProviderPort` + `OpenCodeV1/V2Adapter` | 隔离 opencode |
| 传输适配 | Adapter | `WebTransport`、`PeerTransport` | 隔离协议 |
| 持久化 | Repository + Unit of Work | `SessionRepository`、`UnitOfWork` | 事务边界 |
| 可靠投递 | Outbox | `PeerOutbox` | 已存在，保留 |
| 事件解耦 | Observer / Domain Event | `SessionEventBus` | 只做投影和 sink |
| 外部错误隔离 | Circuit Breaker + Retry + Timeout | 现有 Pool/Peer 保留 | 不扩散到 Domain |
| 观测 | Decorator | `TracedProvider`、`MetricsRepository` | 不侵入业务 |
| 兼容迁移 | Anti-Corruption Layer | `PeerEnvelopeMapper`、`ProviderEventMapper` | 协议变化不外溢 |

### 3.1 不建议过度使用的模式

```text
不引入完整 CQRS 框架
不引入 MediatR 式全局 Mediator
不引入 Saga 编排器
不引入通用事件总线插件系统
不引入 ORM
```

原因：当前是单进程、单主 opencode、SQLite，上述会显著增加抽象和调试成本。

## 4. 模块拆分

### 4.1 推荐目录

```text
src/
  domain/
    session/
      SessionAggregate.ts
      TurnStateMachine.ts
      RouteBinding.ts
      SessionEvents.ts
      SessionErrors.ts
    interaction/
      Interaction.ts
      InteractionPolicy.ts
  application/
    commands/
      SessionCommands.ts
      CommandHandlers.ts
    session/
      SessionActor.ts
      SessionActorRegistry.ts
      TurnCoordinator.ts
      LocalTurnRunner.ts
      RemoteTurnRunner.ts
      InboundTurnRunner.ts
    queries/
      SessionQueryService.ts
  ports/
    ProviderPort.ts
    SessionRepository.ts
    EventStorePort.ts
    PeerPort.ts
    ClockPort.ts
    IdPort.ts
    MetricsPort.ts
  adapters/
    provider/
      OpencodeV1Adapter.ts
      OpencodeV2Adapter.ts
    transport/
      WebTransport.ts
      PeerTransport.ts
    persistence/
      SqliteSessionRepository.ts
      SqliteEventStore.ts
      OutboxRepository.ts
    observability/
      LoggerDecorator.ts
      MetricsDecorator.ts
  access/
    AccessServer.ts
    CommandGateway.ts
    QueryGateway.ts
  bootstrap/
    createXApp.ts
```

### 4.2 关键依赖图

```text
AccessServer
  -> CommandGateway
  -> QueryGateway

CommandGateway
  -> SessionActorRegistry
  -> CommandValidator

SessionActor
  -> SessionAggregate
  -> TurnCoordinator
  -> SessionRepository
  -> EventStore
  -> UnitOfWork

TurnCoordinator
  -> ProviderPort
  -> PeerPort
  -> TurnStateMachine
  -> SessionEventSink

Infrastructure:
  OpencodeV2Adapter -> ProviderPort
  PeerTransport     -> PeerPort
  SqliteRepository  -> Repository Ports
```

## 5. 核心领域设计

### 5.1 SessionAggregate

```ts
class SessionAggregate {
  private constructor(
    private state: SessionState,
    private turns: Map<string, TurnState>,
    private route: RouteBinding,
    private queue: TurnQueue,
    private interactions: Map<string, InteractionState>,
  ) {}

  submit(command: SubmitPromptCommand): DomainEvent[] {
    this.assertActive();
    this.assertCommandIdUnused(command.commandId);
    const turn = this.turns.create(command, this.route);
    this.queue.enqueue(turn);
    return [SessionEvents.turnQueued(turn)];
  }

  completeTurn(command: TurnCompletedCommand): DomainEvent[] {
    const turn = this.turns.require(command.turnId);
    turn.assertNotTerminal();
    turn.transition('terminal');
    this.queue.remove(turn.turnId);
    return [
      SessionEvents.turnCompleted(turn),
      SessionEvents.messageFinal(command.message),
    ];
  }
}
```

Aggregate 不关心：

- HTTP
- WebSocket
- opencode payload
- SQLite
- 日志格式

### 5.2 TurnStateMachine

```ts
type TurnPhase =
  | 'created'
  | 'queued'
  | 'resolving_target'
  | 'dispatching'
  | 'running'
  | 'waiting_input'
  | 'recovering'
  | 'finalizing'
  | 'terminal';

const TRANSITIONS: Record<TurnPhase, TurnPhase[]> = {
  created: ['queued', 'terminal'],
  queued: ['resolving_target', 'terminal'],
  resolving_target: ['dispatching', 'terminal'],
  dispatching: ['running', 'terminal'],
  running: ['waiting_input', 'recovering', 'finalizing', 'terminal'],
  waiting_input: ['running', 'finalizing', 'terminal'],
  recovering: ['running', 'finalizing', 'terminal'],
  finalizing: ['terminal'],
  terminal: [],
};
```

规则：

```text
terminal 不可再次进入
waiting_input 必须存在 interaction 或超时
dispatching 必须有 timeout
running 才允许 append
```

### 5.3 RouteBinding

```ts
type RouteBinding =
  | { mode: 'auto'; lastTarget?: TargetKey; state: 'unbound' | 'bound' }
  | { mode: 'local'; target: TargetKey; state: 'bound' | 'unavailable'; reason?: string }
  | { mode: 'peer'; target: TargetKey; state: 'bound' | 'unavailable'; reason?: string };
```

规则：

```text
显式 target 不可用 -> 当前 turn 失败
不自动换 target
用户显式切换 mode 才能改变绑定
auto 成功解析后记录 lastTarget，后续优先复用
```

### 5.4 InteractionState

```ts
interface InteractionState {
  id: string;
  sessionId: string;
  turnId?: string;
  kind: 'permission' | 'question';
  status: 'pending' | 'submitting' | 'resolved' | 'expired' | 'failed';
  externalId: string;
  payload: unknown;
}
```

transition 由 InteractionPolicy 控制，不能由 Transport 直接修改。

## 6. 命令与事件

### 6.1 命令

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

命令必须包含：

```text
commandId
sessionId
traceId
origin
receivedAt
expectedVersion?
```

### 6.2 命令优先级

```text
control:
  abort / cancel / close / timeout / peer.cancel

normal:
  prompt / append / answer / permission / peer.prompt
```

Actor 的规则：

- control 可插队
- normal FIFO
- TurnRunner 持有 AbortSignal
- Actor 不等待 provider/peer 的长 I/O

### 6.3 语义事件

```ts
type SessionEvent =
  | TurnQueued
  | TurnStarted
  | RouteBound
  | TurnWaiting
  | InteractionCreated
  | InteractionResolved
  | MessageFinal
  | TurnCompleted
  | TurnFailed
  | TurnCancelled;
```

`session_events` 只写语义事件；流式 chunk 不进入事件表。

## 7. SessionActor 设计

### 7.1 Actor 生命周期

```ts
class SessionActorRegistry {
  private actors = new Map<string, SessionActor>();

  get(sessionId: string): SessionActor {
    let actor = this.actors.get(sessionId);
    if (!actor) {
      actor = new SessionActor(sessionId, this.deps);
      this.actors.set(sessionId, actor);
    }
    return actor;
  }

  async reapIdle(): Promise<void> {
    for (const [id, actor] of this.actors) {
      if (actor.canReap()) this.actors.delete(id);
    }
  }
}
```

回收规则：

```text
running / waiting / recovering 不回收
idle 10 分钟可回收
terminal 上下文保留 10 分钟
被 Web 订阅的 session 不回收
```

### 7.2 Actor 执行流程

```text
enqueue(command)
  -> commandId 去重
  -> control priority
  -> aggregate.handle(command)
  -> unitOfWork.commit(aggregate, events)
  -> eventBus.publish(events)
  -> resolve command
```

原则：

- Actor 负责顺序，不负责网络
- TurnRunner 负责执行，不修改 aggregate
- 完成通过 `TurnCompletedCommand` 回投 Actor

### 7.3 为什么路由不能在 Actor 内

```text
router.route 可能调用 LLM
openRemoteSession 最长 20 秒
这两者放 Actor 内会阻塞 abort/cancel
```

正确做法：

```text
Actor:
  校验 target 存在/peer ready
  写 turn=dispatching
  启动 TurnRunner

TurnRunner:
  LLM 决策
  open peer
  prompt
  timeout / abort
  投递 TurnCompletedCommand
```

## 8. 路由设计

### 8.1 Strategy 组合

```ts
interface RouteStrategy {
  resolve(input: RouteInput): Promise<RouteDecision>;
}

class ExplicitTargetStrategy implements RouteStrategy {}
class LocalTagStrategy implements RouteStrategy {}
class RemoteTagStrategy implements RouteStrategy {}
class SemanticPeerStrategy implements RouteStrategy {}
class LocalFallbackStrategy implements RouteStrategy {}
```

组合顺序：

```text
Explicit
  -> LocalTag
  -> RemoteTag
  -> SemanticPeer
  -> LocalFallback
```

显式 target 失败：

```text
直接返回 ROUTE_TARGET_UNAVAILABLE
不进入后续策略
```

### 8.2 target 持久化

```sql
ALTER TABLE sessions ADD COLUMN route_mode TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE sessions ADD COLUMN target_key TEXT;
ALTER TABLE sessions ADD COLUMN target_state TEXT NOT NULL DEFAULT 'unbound';
ALTER TABLE sessions ADD COLUMN target_reason TEXT;
```

## 9. Provider Port

```ts
interface ProviderPort {
  open(input: OpenProviderInput): Promise<ProviderSession>;
  prompt(session: ProviderSession, input: PromptInput): Promise<PromptReceipt>;
  abort(session: ProviderSession): Promise<void>;
  snapshot(session: ProviderSession, anchor: TurnAnchor): Promise<ProviderSnapshot>;
  replyPermission(...): Promise<void>;
  answerForm(...): Promise<void>;
  events(): AsyncIterable<ProviderEvent>;
}
```

实现：

```text
OpencodeV1Adapter -> ProviderPort
OpencodeV2Adapter -> ProviderPort
```

`Lease` 最终暴露 `ProviderPort`，而不是 `OpencodeClient`。这样未来接其他 Agent 不需要改 SessionActor。

## 10. Peer 设计

### 10.1 入站命令归一化

```text
PeerLink -> PeerInboundGateway
  -> commandId/promptId 去重
  -> 校验 peer/session 归属
  -> 投递 InboundCommand 到本地 SessionActor
```

Inbound 侧只做协议归一化，不创建第二套 session 状态。

### 10.2 远端 turn

```text
RemoteTurnRunner
  -> PeerPort.openSession
  -> PeerPort.prompt
  -> 等待 chunk/done/error
  -> TurnRunner 超时/abort
  -> Actor 写终态
```

## 11. 持久化事务

### 11.1 UnitOfWork

```ts
interface UnitOfWork {
  commit(input: {
    aggregate: SessionAggregate;
    events: SessionEvent[];
    messages?: StoredMessage[];
    interaction?: InteractionState;
  }): Promise<void>;
}
```

事务内至少包含：

```text
session version
turn terminal
assistant final message
interaction final
session_event seq
```

### 11.2 事件 seq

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

分配规则：

```text
commit 时 lock session
last_event_seq + 1
写入 event
更新 session.last_event_seq
同一事务
```

流式 chunk：

```text
不写 session_events
只更新 message draft checkpoint
```

### 11.3 幂等与去重

分层：

```text
peer_inbox             帧级去重
session_commands       命令级去重
peer_outbox            投递级重试
session_events         事实级重放
```

## 12. Web 恢复

```text
WS /ws?token=&sessionId=&afterSeq=123
```

连接流程：

```text
1. 建立实时订阅并缓冲
2. 读取 snapshot（带 seq=S）
3. 回放 (S, 订阅起点] 缓冲事件
4. 按 seq 去重
5. 释放缓冲
6. afterSeq 超出保留窗口 -> snapshotOnly
```

前端不再自己推状态，只消费事件：

```text
turn.started
route.bound
turn.waiting
turn.completed
```

## 13. 错误处理

### 13.1 分层错误

```text
DomainError:
  INVALID_STATE
  TURN_ALREADY_TERMINAL
  TARGET_UNAVAILABLE

ApplicationError:
  COMMAND_INBOX_FULL
  SESSION_QUEUE_FULL
  INTERACTION_BUSY

InfrastructureError:
  PROVIDER_HTTP_ERROR
  PEER_SOCKET_CLOSED
  DB_BUSY
```

### 13.2 对外错误码

```text
NO_ROUTE
ROUTE_TARGET_UNAVAILABLE
DISPATCH_FAILED
REMOTE_TARGET_UNAVAILABLE
TURN_ABORTED
SESSION_CANCELLED
COMMAND_INBOX_FULL
SESSION_QUEUE_FULL
OUTBOX_BACKPRESSURE
```

规则：

- Domain 不抛 HTTP 异常
- Adapter 抛基础设施错误
- Application 统一映射为 API/Peer 错误码
- 所有等待状态必须有超时或 interaction 出口

## 14. 可观测性

使用 Decorator 包装 Port：

```text
TracedProvider(ProviderPort)
MetricsPeerPort(PeerPort)
TimedRepository(SessionRepository)
```

统一字段：

```text
traceId
commandId
sessionId
turnId
targetKey
peerId
providerProfile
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

## 15. 扩展点

| 扩展 | 方式 | 不需要改 |
|---|---|---|
| 新 Agent Provider | 实现 ProviderPort | SessionAggregate、Turn、Web |
| 新路由策略 | 实现 RouteStrategy | SessionActor、TurnRunner |
| 新传输 | 实现 Transport/Port | Domain |
| 新存储 | 实现 Repository Ports | Domain/API |
| 新事件消费者 | 订阅 Domain Event | SessionActor |
| 新管理指标 | 实现 MetricsPort | 业务流程 |

## 16. 防错规则

### 16.1 禁止事项

```text
禁止 SessionManager 直接 new OpencodeClient
禁止 Domain import SQLite
禁止 Transport 直接改 Session 状态
禁止 Actor 内 await 路由/建链
禁止多个入口各自调用 finishTurn
禁止无 timeout 的外部调用
禁止无 interaction 的 waiting
禁止显式 target 静默 fallback
```

### 16.2 不变量

```text
一个 session 同一时刻只有一个 writer
一个 turn 只有一个 terminal
terminal 不能回退
running 才能 append
waiting 必须有 interaction 或 timeout
同一 commandId 只执行一次
session 语义事件 seq 单调递增
```

## 17. 落地顺序

### Phase 1：地基

1. 抽出 SessionActor + TurnStateMachine
2. 统一 session 语义事件 seq
3. turn 终态事务 + UnitOfWork
4. 路由/建链移到 TurnRunner

### Phase 2：target 与恢复

5. sessions route binding
6. abort/cancel 语义分开
7. Web snapshot + buffer + afterSeq
8. message draft checkpoint

### Phase 3：扩展性

9. ProviderPort 接管 Lease
10. RouteStrategy 拆分
11. MetricsPort + 管理端时间线
12. 清理 pending_events 等死代码

## 18. 验收标准

```text
中断期间 abort 不被 LLM/open session 阻塞
abort 后立即发送新消息必达指定 target
显式 target 不可用返回明确错误，不换目标
断线重连无 message/状态缺口
所有 turn 终态 session/turn/message 一致
进程重启不出现永久 waiting
新 Provider 只新增 adapter，不改 SessionActor
```

## 19. 结论

X 的目标形态不是“更多抽象”，而是：

```text
Transport 薄
Application 编排
Domain 稳定
Ports 清晰
Adapters 可替换
```

最值得先做的四件事：

```text
1. SessionActor 只做快命令
2. session 语义事件 seq 统一
3. turn 终态事务化
4. target 服务端持久化
```

这四件完成后，中断、重连、target、审批、消息状态和扩展 Provider 都会收敛到同一套模型，而不是继续在 SessionManager 里增加特判。
