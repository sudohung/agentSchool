# X 可靠性与可扩展架构设计 v2

> 状态：架构设计稿  
> 目标：在保持单进程、SQLite、无 Redis/MQ 的前提下，解决 target 绑定、并发中断、断线恢复、事件重放、配置双轨和 SessionManager 过重问题。  
> 结论：推荐“模块化单体 + 单会话 Actor + 持久化命令/事件 + Provider Adapter”，不推荐当前阶段拆微服务。

## 1. 设计结论

X 当前并不是“功能不足”，而是核心状态边界不清：

```text
SessionManager = 会话 + turn + 队列 + 本地执行 + 远端执行 + inbound + interaction + outbox + 恢复 + 事件分发
```

推荐目标形态：

```text
Web / Peer / HTTP / Plugin
        │
        ▼
Command Gateway
        │  SessionCommand(commandId, sessionId, expectedVersion)
        ▼
SessionActorRegistry
        │  每个 session 一个串行 Actor
        ▼
SessionAggregate
  ├─ RouteBinding      目标绑定与目标可用性
  ├─ TurnState         单 turn 状态机
  ├─ QueueState        会话内排队
  └─ InteractionState  审批/提问
        │
        ├──────────────► LocalTurnRunner ──► ProviderAdapter ──► opencode
        ├──────────────► RemoteTurnRunner ─► PeerSessionClient ─► 对端 X
        └──────────────► SessionEventStore ─► read models / Web resume
```

核心约束：

```text
同一 session 的所有业务命令串行执行
所有状态变更先写 SQLite，再对外发事件
target 绑定是服务端事实，不是前端提示
显式 target 不可用时失败，不静默换目标
终止状态只允许写一次
断线恢复以事件 cursor 为准，不以“重新拉一次页面”为准
```

## 2. 现状问题与设计目标

### 2.1 现状问题

| 问题 | 当前表现 | 架构根因 |
|---|---|---|
| SessionManager 过重 | 约 3500 行，几十个 Map | 没有会话聚合和 Actor 边界 |
| target 不稳定 | 刷新丢失、Peer 下线后行为不确定 | target 只在客户端和单次 QueueItem 中 |
| abort/send 竞态 | 中断后新消息偶发被取消 | Web/Peer 入站没有统一命令序列 |
| 断线恢复不完整 | Web 重连靠重新拉详情 | 没有持久化 session event/cursor |
| 消息与 turn 状态漂移 | session done 但 turn 未更新 | 多表写缺少事务边界 |
| 配置双轨 | agents.json 与 profiles.json 互相覆盖 | 没有单一配置事实源 |
| Provider 细节外泄 | SessionManager 理解 opencode payload | ProviderAdapter 未成为主链路 |
| 观测不完整 | 有日志，缺少连接/turn 指标 | 日志与指标没有统一 trace/command 关联 |

### 2.2 设计目标

- 一个会话内命令严格有序
- 中断、取消、追加、回答、重连不互相踩状态
- target 选择可持久化、可验证、失败可解释
- Web 断线后按 cursor 恢复事件和消息
- turn 终态与消息、session 状态原子提交
- 本地执行和远端执行共用同一 Turn 生命周期
- Provider 只暴露统一接口
- 保持单进程和 SQLite，允许未来替换存储

## 3. 分层与模块边界

### 3.1 目标模块

```text
src/access
  commandGateway.ts        Web / HTTP / Plugin 命令归一化
  peerGateway.ts           Peer 消息归一化
  wsResume.ts              WebSocket cursor/resume

src/session
  sessionActor.ts          单会话串行执行器
  sessionAggregate.ts      会话领域状态
  sessionCommands.ts       命令定义与校验
  sessionEvents.ts         事件定义
  turnMachine.ts           turn 状态机
  routeBinding.ts          target 选择与可用性
  localTurnRunner.ts       本地 opencode 执行
  remoteTurnRunner.ts      远端 X 执行
  inboundTurnRunner.ts     本节点作为对端的执行
  interactionService.ts    审批、问题、表单
  recoveryService.ts       启动恢复与对账

src/pool
  providerAdapter.ts       Provider 统一接口
  opencodeV1Adapter.ts
  opencodeV2Adapter.ts

src/store
  sessionRepository.ts
  eventRepository.ts
  outboxRepository.ts
  projectionRepository.ts

src/observability
  metrics.ts
  turnTrace.ts
```

### 3.2 不做什么

- 不引入 Redis/MQ
- 不拆成多个服务
- 不做多跳联邦
- 不重写 Peer 协议
- 不把流式 token 全部持久化到事件表

## 4. 领域模型

### 4.1 SessionAggregate

```ts
interface SessionAggregate {
  id: string;
  version: number;

  state: 'active' | 'waiting' | 'closing' | 'closed' | 'frozen';
  channel: 'web' | 'feishu' | 'peer' | 'api';
  route: RouteBinding;

  currentTurnId?: string;
  turns: Map<string, TurnState>;
  queue: QueueState;
  interactions: Map<string, InteractionState>;

  lastEventSeq: number;
  createdAt: number;
  updatedAt: number;
}
```

SessionAggregate 只负责：

- 接受命令
- 校验命令
- 改变领域状态
- 产生待持久化事件
- 不直接发送网络包
- 不直接调用 opencode

### 4.2 RouteBinding

```ts
type RouteMode = 'auto' | 'local' | 'peer';

interface RouteBinding {
  mode: RouteMode;
  targetKey?: string;       // local:oc-1 / peer:x-b
  targetState: 'unbound' | 'binding' | 'bound' | 'unavailable';
  bindingVersion: number;
  lastResolvedAt?: number;
  lastUnavailableReason?: string;
}
```

规则：

```text
mode=local/peer：用户显式绑定，只有用户主动改回 auto 才能变更
mode=auto：每个 turn 解析一次，成功后写入 lastResolvedTarget，后续优先复用
target 不可用：当前 turn 失败 ROUTE_TARGET_UNAVAILABLE，不自动换目标
target 恢复：不自动重试旧 turn；用户可以重新发送
```

RouteBinding 存在 `sessions` 表中，刷新、重连、重启都保留。

### 4.3 TurnState

```ts
type TurnPhase =
  | 'created'
  | 'queued'
  | 'resolving_target'
  | 'dispatching'
  | 'running'
  | 'waiting_input'
  | 'finalizing'
  | 'terminal';

type TurnState = {
  turnId: string;
  sessionId: string;
  promptId: string;
  commandId: string;
  phase: TurnPhase;
  targetKey?: string;
  anchor?: TurnAnchor;
  startedAt?: number;
  firstChunkAt?: number;
  finishedAt?: number;
  errorCode?: string;
  terminalSource?: 'sse' | 'snapshot' | 'user' | 'timeout';
};
```

状态机：

```text
created -> queued -> resolving_target -> dispatching -> running
                                                    ├─> waiting_input -> running
                                                    └─> finalizing -> terminal

queued -> cancelled
resolving_target/dispatching -> error(ROUTE_TARGET_UNAVAILABLE / DISPATCH_FAILED)
running -> cancelled/interrupted/error
waiting_input -> cancelled/interrupted
```

不变量：

- terminal 只能写一次
- `running` 才允许 append
- `waiting_input` 不允许 append
- turn 终态必须同时更新 session 和 turn
- append 不创建新 turn
- cancel 清空该 session 队列

### 4.4 InteractionState

```ts
interface InteractionState {
  interactionId: string;
  sessionId: string;
  turnId?: string;
  kind: 'question' | 'permission';
  externalId: string;
  payload: unknown;
  status: 'pending' | 'submitting' | 'resolved' | 'failed' | 'expired';
  expiresAt?: number;
}
```

规则：

- interaction 只能由当前 session 的 Actor 修改
- answer/permission 作为普通命令进入队列
- turn 进入终态时统一处理未完成 interaction
- 不允许多个请求并发修改同一 interaction

## 5. 命令模型

### 5.1 命令定义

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

```ts
interface CommandBase {
  commandId: string;       // 幂等键
  sessionId: string;
  traceId: string;
  origin: 'web' | 'http' | 'plugin' | 'peer';
  expectedVersion?: number;
  receivedAt: number;
}
```

### 5.2 命令优先级

```text
control: abort / cancel / close / timeout / peer.cancel
normal:  prompt / append / answer / permission / peer.prompt
```

控制命令可以打断普通命令，但所有状态修改仍由同一个 Actor 完成。

### 5.3 幂等

`commandId` 写入：

```text
session_commands(
  command_id PRIMARY KEY,
  session_id,
  status,
  result,
  created_at
)
```

重复命令直接返回缓存结果，不再触发 provider/peer。

## 6. SessionActor 执行模型

### 6.1 Actor 注册表

```ts
class SessionActorRegistry {
  get(sessionId): SessionActor;
  stop(sessionId): Promise<void>;
}
```

Actor 从 Repository 加载 Aggregate；如果最近没有命令，可以回收，但 terminal 上下文保留到 TTL。

### 6.2 单 Actor 命令处理

```ts
class SessionActor {
  private inbox: SessionCommand[] = [];
  private processing = false;

  enqueue(command: SessionCommand): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      this.inbox.push({ command, resolve, reject });
      this.drain();
    });
  }

  private async drain() {
    if (this.processing) return;
    this.processing = true;
    while (this.inbox.length) {
      const item = takeNext(this.inbox); // control priority
      try {
        const events = this.aggregate.handle(item.command);
        await this.repository.commit(this.aggregate, events);
        await this.sink.publish(events);
        item.resolve(result);
      } catch (error) {
        item.reject(normalizeError(error));
      }
    }
    this.processing = false;
  }
}
```

关键点：

- Provider/Peer 调用不能在 Actor 内部无限阻塞
- `dispatching` 之后把长任务交给 TurnRunner，Actor 立即返回
- TurnRunner 的完成通过内部 `TurnCompleted` 命令回到 Actor
- Actor 是唯一修改 SessionAggregate 的地方

### 6.3 TurnRunner 与 Actor 的边界

```text
Actor:
  校验 target、写 turn=dispatching、写 session busy
  -> 启动 TurnRunner

TurnRunner:
  调用 provider/peer
  发流式 transient event
  结束时投递 TurnCompletedCommand

Actor:
  校验 commandId/turnId
  写 messages/turn/session 终态
  发最终事件
```

这样 provider 网络阻塞不会阻塞 abort/cancel 命令。

## 7. Target 解析与路由

### 7.1 解析流程

```text
SubmitPrompt
  -> 读取 RouteBinding
  -> 显式 target:
       检查 target 是否在 capabilities
       检查 peer ready / local healthy
       不可用 -> turn error ROUTE_TARGET_UNAVAILABLE
  -> auto:
       Router 解析
       成功 -> 绑定 lastResolvedTarget
       无可用 -> turn error NO_ROUTE
```

### 7.2 显式 target 规则

```text
target=local:oc-1
  profile 存在且 healthy -> 绑定
  profile 不存在/禁用 -> ROUTE_TARGET_UNAVAILABLE

target=peer:x-b
  peer 配置存在、active、ready -> 绑定
  peer 断线/未 ready -> ROUTE_TARGET_UNAVAILABLE

显式 target 不允许 fallback 到其他 Agent
```

### 7.3 auto 规则

- 有本地主 profile 时，本地优先（单主架构）
- 远端 tag 精确匹配优先
- 多 Peer 由决策模块选择
- 决策失败/低置信度回退本地主 profile
- 不产生 `waiting` 悬挂状态
- 解析结果写入 `lastResolvedTarget`，下一轮优先复用

### 7.4 前端 target

前端只做三件事：

1. 显示服务端返回的 RouteBinding
2. 提交 `target` 命令
3. 显示 target 不可用原因

不允许前端自己删除、回退或重写 target。

## 8. 本地 Provider Adapter

```ts
interface ProviderAdapter {
  open(input: OpenSessionInput): Promise<ProviderSession>;
  prompt(session: ProviderSession, turn: ProviderTurnInput): Promise<PromptReceipt>;
  abort(session: ProviderSession): Promise<void>;
  replyPermission(session: ProviderSession, permissionId: string, reply: PermissionReply): Promise<void>;
  answerForm(session: ProviderSession, formId: string, answers: Record<string, unknown>): Promise<void>;
  snapshot(session: ProviderSession, anchor: TurnAnchor): Promise<ProviderSnapshot>;
  onEvent(handler: (event: ProviderEvent) => void): () => void;
}
```

OpenCode 适配：

```text
OpencodeV2Adapter: /api/model, /api/agent, /api/session, /api/session/:id/prompt, /api/event
OpencodeV1Adapter: /session, /session/:id/message, /event
```

Adapter 不负责：

- session 状态
- 队列
- target
- outbox
- interaction 状态

## 9. 远端 Peer 执行

### 9.1 命令顺序

每个入站 session 使用独立队列：

```text
peerId + remoteSessionId -> InboundSessionActor
```

处理顺序：

```text
peer.cancel  >  peer.prompt  >  peer.answer/permission
```

同 session 的普通 prompt FIFO；cancel 可以立即打断运行中的 turn。

### 9.2 远端生命周期

```text
A                                      B
session.open  ───────────────────────►
              ◄──────────────────────  session.accept
prompt        ───────────────────────►
              ◄──────────────────────  prompt_ack
              ◄──────────────────────  chunk/tool/question/permission
              ◄──────────────────────  done/error
```

约束：

- `session.open` 幂等，openId 去重
- `prompt` 幂等，promptId 去重
- `cancel` 只取消指定 turn
- B 的 cancel、prompt 不并发修改同一 execution
- append 只允许当前 turn running 且同 target

### 9.3 target 断线

A 侧：

```text
peer not active -> 当前 turn error REMOTE_TARGET_UNAVAILABLE
不切换其他 Peer
不回退本地
```

B 侧 execution 保活由 session TTL 决定；A 重新选择 target 后重新 open 或复用 remote session。

## 10. 持久化事件与 Web 恢复

### 10.1 事件表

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

语义事件写入时机：

- turn.created
- route.resolved
- target.bound
- turn.started
- interaction.created/resolved
- turn.waiting
- turn.completed/error/cancelled
- message.final

流式 token 不逐条写事件表，使用：

```text
memory transient event + message_draft checkpoint
```

每 100~300ms 或 1~2KB 持久化一次 message draft。

### 10.2 WebSocket resume

连接参数：

```text
/ws?token=...&sessionId=...&afterSeq=123
```

服务端：

1. 先发送 `session.snapshot`
2. 再按 `session_events.seq > afterSeq` 补发
3. 再切换到实时订阅

如果 `afterSeq` 已超出保留窗口，直接返回当前 snapshot，并告知 `snapshotOnly=true`。

### 10.3 前端状态

前端不再自己推测发送状态，改为消费事件：

```text
message.accepted
route.resolved
target.bound
turn.started
turn.waiting
turn.completed
```

每条用户消息绑定 `turnId/commandId`，状态从事件更新。

## 11. 数据库设计

### 11.1 sessions 扩展

```sql
ALTER TABLE sessions ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN route_mode TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE sessions ADD COLUMN target_key TEXT;
ALTER TABLE sessions ADD COLUMN target_state TEXT NOT NULL DEFAULT 'unbound';
ALTER TABLE sessions ADD COLUMN target_reason TEXT;
ALTER TABLE sessions ADD COLUMN last_event_seq INTEGER NOT NULL DEFAULT 0;
```

### 11.2 turns 扩展

```sql
ALTER TABLE turns ADD COLUMN phase TEXT NOT NULL DEFAULT 'created';
ALTER TABLE turns ADD COLUMN command_id TEXT;
ALTER TABLE turns ADD COLUMN target_key TEXT;
ALTER TABLE turns ADD COLUMN first_chunk_at INTEGER;
ALTER TABLE turns ADD COLUMN terminal_source TEXT;
```

### 11.3 事务边界

以下写入必须同一事务：

```text
turn terminal
+ assistant message final
+ session state/version
+ last_event_seq
+ session_event(turn.completed)
```

禁止出现：

```text
session.done 但 turn.running
message 已写但 turn 没终态
event 已发但 DB 没提交
```

## 12. 启动恢复

### 12.1 启动顺序

```text
1. 打开 SQLite，执行兼容迁移
2. 加载未终态 sessions/turns
3. 恢复 peer_outbox / inbound seq
4. 构造 SessionActor
5. 对 running turn 做 Provider snapshot
6. 对 remote turn 等待 peer resume / 标记 interrupted
7. 发布 session.recovered 事件
```

### 12.2 恢复规则

- 有 terminal：保留，不再执行
- 有 execution 但无 terminal：进入 `recovering`
- Provider snapshot 可恢复：继续等待
- Provider 不可达：标记 `interrupted`，允许用户重试
- 远端 Peer 未连接：标记 `remote_unavailable`，不自动切换 target
- 所有等待状态必须有超时出口

## 13. 背压与容量

- 每个 SessionActor inbox 限制命令数
- 每 session 队列上限保留现有配置
- 每 Peer outbox 限制 pending bytes
- 流式 chunk 使用已有 batch
- Provider 429/5xx 进入 circuit breaker
- 超限返回明确错误码，不静默丢消息

## 14. 可观测性

每个 command/turn 带：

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

管理端增加：

- Peer 最近错误时间线
- target 当前绑定和不可用原因
- turn 阶段耗时
- outbox lag
- 每 provider 429/5xx 趋势

## 15. 安全设计

- Web/Admin TOTP 会话持久化：重启后不保留旧内存 session，过期即失效
- Peer target 绑定必须校验 peer 归属
- 显式 target 不能由对端篡改
- 所有 inbound command 使用 `commandId` 去重
- 日志不记录 token/password/完整 prompt，只记录 trace/长度/错误码
- `config/x.json`、`config/agents.json`、`config/profiles.json` 强制 gitignore

## 16. API 演进

新增或调整：

```text
POST /api/sessions/:id/route
  { mode: 'auto'|'local'|'peer', targetKey?, expectedVersion? }

GET /api/sessions/:id?afterSeq=123
  { session, route, events?, messages, interactions }

WS /ws?token=&sessionId=&afterSeq=
```

兼容策略：

- 旧 `target` 字段映射为一次 `route` 命令
- 旧 `mode=append` 继续保留
- 旧消息事件继续发送，直到前端迁移完成

## 17. 迁移步骤

### Phase 1：低风险拆分

- 抽出 SessionActor / TurnMachine / SessionEventStore
- 保留现有 HTTP/WebSocket 协议
- 把现有 `SessionManager` 收敛为 Gateway/Coordinator

### Phase 2：target 绑定

- sessions 增加 route 字段
- 路由结果持久化
- 显式 target 不可用返回 `ROUTE_TARGET_UNAVAILABLE`
- 前端显示服务端 route 状态

### Phase 3：恢复与事件

- 增加 session_events 和 afterSeq
- WebSocket resume
- turn 终态事务化

### Phase 4：Provider 与观测

- OpenCode v1/v2 拆 Adapter
- 增加指标和管理端时间线
- 压测队列、断线、429、target 下线场景

## 18. 测试计划

### 单元

- TurnMachine 全状态转移
- RouteBinding 显式/auto/不可用
- target fail closed
- commandId 幂等
- event seq 单调
- 事务失败回滚

### 并发

- abort 和 send 同时到达
- cancel 和 append 同时到达
- answer 和 turn terminal 竞争
- WebSocket 重连时旧 socket 迟到 close
- Peer cancel 后立即 prompt

### 故障注入

- provider SSE 断开
- provider 429
- peer 断线/重连
- SQLite 写失败
- 进程重启时 running turn
- WebSocket 断开期间产生 1000 个事件

### 验收

```text
显式 target 不可用 -> 明确错误，不换目标
abort 后立即发送 -> 新 prompt 必达目标
断线重连 -> 消息和状态无缺口
重启恢复 -> 不出现永久 waiting
所有 turn 终态 -> session/turn/message 一致
```

## 19. 设计取舍

- 保留单进程 SQLite：部署简单，当前规模足够
- 用 Actor 而不是分布式锁：降低复杂度
- 用持久化语义事件而不是完整 token 日志：控制写放大
- 用服务端 target binding 而不是前端状态：保证一致性
- 用 ProviderAdapter 而不是重写执行层：支持未来其他 Agent

## 20. 最终目标

```text
命令有顺序
target 有归属
turn 有状态机
事件可重放
终态可恢复
Provider 可替换
故障可观测
```
