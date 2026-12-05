# X 上游 Endpoint 收敛与事件幂等设计

- 文档状态：已实现（单元/集成/E2E 自测通过）
- 适用范围：`x` 服务 Agent 接入层、Peer 执行链路、Turn 聚合与最终消息落库
- 关联文档：`docs/x-system-design.md`、`docs/x-architecture-v3.md`、`docs/x-opencode-protocol-design.md`、`docs/x-turn-runtime-design.md`、`docs/x-turn-output-design.md`
- 关键词：Endpoint、Profile、EventHub、SSE、幂等、Peer、opencode 实例复用

## 0. 实现状态

| 设计项 | 状态 | 实现位置 |
|---|---|---|
| SSE event id 解析 | 已完成 | `src/pool/opencodeClient.ts` |
| Endpoint 指纹与共享 | 已完成 | `src/pool/pool.ts` |
| 单实例单事件流 | 已完成 | `src/pool/pool.ts` + `src/pool/eventHub.ts` |
| 事件级幂等（L1） | 已完成 | `src/pool/eventHub.ts` |
| Turn 聚合幂等（L2） | 已完成 | `src/session/turnRuntime.ts` |
| 最终消息权威文本（L3） | 已完成 | `src/session/finalizeText.ts` + `src/session/sessionManager.ts` |
| Endpoint 级并发上限 | 已完成 | `src/pool/pool.ts` |
| Peer 能力 endpointId/nodeId | 已完成 | `src/protocol/types.ts`、`src/store/db.ts`、`src/core/node.ts` |
| 管理端 Endpoint 拓扑 | 已完成 | `src/access/server.ts` |
| Endpoint/Event 指标 | 已完成 | `src/access/server.ts` |
| 跨节点 owner 冲突拒绝 | 部分完成 | 本地同名 agentSession 并发保护由 execution 生命周期保证；跨节点无分布式锁 |

回归结果：

- `npx tsc -p tsconfig.json --noEmit` 通过
- `npm run build` 通过
- `npx vitest run`：46 files / 257 tests 全通过
- `python3 tests/web-session-runtime.e2e.py`：PASS


## 1. 背景与结论

### 1.1 问题现象

同一 OC（opencode）实例被多个 Agent Profile 引用时，助手流式消息会出现分块重复：

```text
我先实测...定位“ 我先实测...定位“ 打不开”的具体原因。 打不开”的具体原因。 ...
```

即 `A A B B C C ...`。该重复已经写入 `messages.content` 和 `turn_outputs.text`，不是前端 Markdown 渲染问题。

### 1.2 根因

当前 `instanceId` 同时承担两种语义：

| 语义 | 示例 |
|---|---|
| Agent 逻辑身份 | `oc-wsl-main-4096`、`x-router` |
| 上游连接身份 | 都指向 `http://172.22.221.176:4096` |

`AgentPool` 按 `instanceId` 建立 runtime，每个 runtime 各持有一个 `AgentClient`，启动时各自调用 `startEvents()`。当两个 Profile 指向同一个 OC 实例时：

```text
Profile x-router ─────> Runtime A ──> SSE #1 ─┐
                                              ├─> OC 广播同一事件
Profile oc-wsl-main ──> Runtime B ──> SSE #2 ─┘
                                              │
                     SessionManager.handleAgentEvent 被调用两次
                                              │
                     recordAssistantChunk 追加两次 → A A B B
```

Peer 层的 `type:session:turn:seq` 去重无法解决，因为重复文本在进入 turn 聚合前后已经被分配为不同 seq。

### 1.3 结论

仅做 `event.id` 去重属于 L0 防御层，不是最优解。

推荐目标：

> 把“Agent Profile（策略身份）”和“Upstream Endpoint（连接身份）”拆开；一个上游实例只建一条 SSE、一个 EventHub；Profile 只负责模型、Agent、workdir、并发等策略，不再各自持有事件连接。

同 peer 多会话、同 OC 多 Profile 统一按“共享传输资源 + 会话租约”处理。

## 2. 现状分析

### 2.1 当前调用链

```text
Access / Peer / Admin
        |
        v
 SessionManager
   |            |
   |            +-- handleAgentEvent(event)
   |            +-- recordAssistantChunk / finalizeAssistantMessage
   |
   v
 AgentPool
   |-- runtimes: Map<instanceId, InstanceRuntime>
   |       |-- client: AgentClient
   |       |-- breaker / health / streamHealthy
   |       `-- startEvents()
   |
   `-- profiles: Map<profileId, ProfileEntry>
           |-- runtime
           `-- semaphore(maxConcurrency)

 OpencodeClient
   |-- HTTP 调用（session/prompt/permission/form）
   `-- eventLoop() → SSE → decodeEvent() → emitter.emit('event')
```

### 2.2 关键代码位置

| 位置 | 现状职责 |
|---|---|
| `src/config/config.ts` | `profiles.json` 加载、内置 `x-router` 决策 Profile 构造 |
| `src/pool/pool.ts` | `runtimes`、`profiles`、`ensureEntry()`、`start()`、`onEvent()` |
| `src/pool/opencodeClient.ts` | HTTP 请求、SSE 连接、事件解码、重连 |
| `src/pool/chunkBatcher.ts` | Peer chunk 批量发送 |
| `src/session/sessionManager.ts` | `handleAgentEvent()`、`recordAssistantChunk()`、`finalizeAssistantMessage()`、`onRemoteBatch()`、`onRemoteDone()` |
| `src/session/turnRuntime.ts` | `observePart()`、`applySnapshot()`、`aggregatedText()` |
| `src/store/turnOutputStore.ts` | `turn_output_parts` / `turn_outputs` 持久化与清理 |
| `src/connection/peerManager.ts` / `peerLink.ts` | Peer WebSocket 建连、握手、帧收发、去重 |

### 2.3 现状问题清单

| 问题 | 影响 |
|---|---|
| 同一 OC 实例被多个 Profile 引用时建立多条 SSE | 事件重复消费、消息重复 |
| `instanceId` 混淆逻辑身份与连接身份 | 配置层无法表达“共享同一连接” |
| 同一 OC 实例健康状态分散在多个 runtime | 健康检查重复、状态不一致 |
| Peer capability 可能重复暴露同一实例 | 路由重复计数、拓扑不直观 |
| `finalizeAssistantMessage` 在本地 draft 更长时优先保留 draft | 一旦流式已重复，最终消息继续保留重复文本 |
| `observePart` 同时兼容 delta / snapshot | 事件顺序异常时可能把快照当增量追加 |
| 缺少 Endpoint 级指标 | 无法快速发现“同实例多流” |

### 2.4 当前已有防御

已落地的 L0 防御：

- 解析 SSE 的 `id:` 行，挂到 `AgentEvent.id`。
- `AgentPool.onEvent()` 按 `baseUrl + event.id` 在有限窗口内去重。
- 保留多条订阅，兼顾重连冗余。

该防御可以止血，但仍存在多条 SSE、重复健康检查、Peer 能力重复、最终消息仍可能被本地 draft 覆盖等问题，因此需要本设计中的 Endpoint 收敛方案。

## 3. 目标与非目标

### 3.1 目标

1. 同一节点、同一上游实例只有一条事件流。
2. Profile 数量不影响事件消费次数。
3. 同 Peer 的多个 binding/session 共享一条 Peer link，不重复订阅。
4. 保留多 Profile 的模型、Agent、workdir、并发隔离能力。
5. 事件消费具备幂等性：断线重放、双流、快照/增量混发都不重复。
6. 管理端能看清 `Endpoint → Profile → Session` 的关系。
7. 兼容现有 `profiles.json`、`peers.json` 与 Peer 协议。

### 3.2 非目标

- 不修复历史已写入 DB 的重复消息。
- 不追求跨节点分布式 exactly-once。
- 不改变现有 Peer 协议帧格式；只允许增量扩展字段。
- 不重写 `SessionManager` 的队列、取消、目标、交互等业务逻辑。

## 4. 方案对比

| 方案 | 做法 | 优点 | 缺点 | 结论 |
|---|---|---|---|---|
| A. 配置禁止重复 baseUrl | 启动校验，同 baseUrl 只允许一个 Profile | 改动最小 | 无法支持同实例多模型/多 Agent；不适合内置 `x-router` | 不采用 |
| B. 事件 ID 去重（L0） | SSE 解析 `id`，Pool 去重 | 低风险、立即止血 | 仍是多条 SSE；健康/能力/拓扑仍重复 | 保留为兜底 |
| C. Endpoint 注册表 + EventHub 单流 | 连接身份独立，Profile 复用 Endpoint | 根因修复、可观测、易扩展 | 需要中等规模重构 | **推荐** |
| D. 独立事件代理 sidecar | OC 事件统一进代理，再分发给 X | 彻底解耦、可多节点共享 | 部署复杂、运维成本高 | 暂不采用 |

推荐路线：

> **C 为主方案，B 作为 L1 兜底，A 仅作为配置告警。**

## 5. 目标模型

```text
AgentEndpoint（连接/事件身份）
  endpointId = hash(provider, baseUrl, credentialRef, version, providerOptions)
  ├── client（HTTP 调用）
  ├── sse（唯一事件流）
  ├── health / breaker
  └── refCount

AgentProfile（策略身份）
  id, model, agent, workdir, tags,
  maxConcurrency, internal, endpointId

Lease = Profile 策略 + Endpoint client
Execution = sessionId + Lease + turn
```

关系：

```text
Profile A ─┐
Profile B ─┼──> Endpoint E ──> 1 条 SSE ──> EventHub ──> 订阅者
Profile C ─┘
```

`x-router` 与 `oc-wsl-main-4096` 这种同 `baseUrl` 的 Profile，应自动落到同一个 Endpoint；它们的差异只体现在 `model`、`agent`、`workdir`、`maxConcurrency`、`tags` 等策略字段。

## 6. 核心设计

### 6.1 EndpointRegistry

#### 6.1.1 Endpoint 指纹

```ts
interface EndpointFingerprint {
  provider: string;
  baseUrl: string;       // 规范化后的 origin + basePath
  credentialRef: string; // 凭据摘要，不存明文
  version: 'auto' | 'v1' | 'v2';
  providerOptions: string; // stable JSON
}

endpointId = 'ep_' + sha256(stableJson(fingerprint)).slice(0, 16);
```

`credentialRef` 计算：

```text
sha256(`${provider}|${baseUrl}|${token ? 'token' : ''}|${password ? 'password' : ''}|${token ?? ''}|${password ?? ''}`)
```

注意：

- 明文 token/password 不进入 endpointId、日志、管理端展示。
- 凭据变更视为不同 Endpoint；若有活跃 Lease，拒绝热更新，要求先排空。
- `baseUrl` 规范化：小写 host、去默认端口、去尾部 `/`、保留 base path。
- `providerOptions` 必须 stable stringify，避免 key 顺序导致重复 Endpoint。

#### 6.1.2 生命周期

| 操作 | 行为 |
|---|---|
| `ensureEndpoint(profile)` | fingerprint 命中则 `refCount++` 复用；否则创建 client、SSE、breaker |
| Profile 更新 | 仅策略字段变化：更新 ProfileEntry；连接字段变化：有活跃 Lease 则拒绝 |
| Profile 删除 | `refCount--`；归零后进入 grace period，再停止 SSE |
| 进程启动 | 按 Profile 分组，同指纹只 `startEvents()` 一次 |
| 进程停止 | 停止所有 Endpoint 流，等待在途请求 |

建议 grace period：30s，避免管理端短时间改配置导致流频繁抖动。

#### 6.1.3 健康与熔断

- `health`、`streamHealthy`、`breaker` 从 runtime 移到 Endpoint。
- Profile 状态 = Endpoint 状态 + 策略可用性（模型/Agent 是否存在）。
- 健康检查按 Endpoint 去重，避免同一实例被多个 Profile 重复探测。
- 流异常按 Endpoint 计数；重连成功后统一触发一次恢复回调。

### 6.2 EventHub

#### 6.2.1 数据模型

```ts
interface UpstreamEvent {
  endpointId: string;
  eventId?: string;
  type: string;
  sessionId?: string;
  receivedAt: number;
  event: AgentEvent;
}
```

#### 6.2.2 单流与分发

```text
Endpoint SSE
   → OpencodeClient.decodeEvent()
   → EventHub.ingest()
        ├── L1 去重：(endpointId, eventId)
        ├── 会话归属过滤：只分发本节点有 execution 的 agentSessionId
        └── fanout
              ├── SessionManager
              ├── GoalPlanner / GoalJudge
              └── PeerDecision
```

API 草案：

```ts
interface EventHub {
  ingest(endpointId: string, event: AgentEvent): void;
  subscribeAll(listener: (event: UpstreamEvent) => void): () => void;
  subscribe(
    filter: { sessionIds?: () => ReadonlySet<string>; types?: readonly string[] },
    listener: (event: UpstreamEvent) => void,
  ): () => void;
  stats(): { endpoints: number; subscribers: number; deduped: number };
}
```

要求：

- 每个 Endpoint 只启动一个 `eventLoop()`。
- `AgentPool.onEvent()` 不再按 runtime 订阅，而是订阅 EventHub。
- Goal 与 Decision 不再各自持有 Peer/Client 事件订阅；统一通过 EventHub 过滤订阅。
- 订阅者异常隔离：单个 listener 抛错不能影响其他订阅者。

#### 6.2.3 重连与重放

| 场景 | 处理 |
|---|---|
| OC 支持 `Last-Event-ID` | 重连带最后 event id，减少重放 |
| 不支持 | 重连后依赖 eventId 去重 + snapshot reconcile |
| SSE 空闲超时 | 复用现有 watchdog，重建流 |
| 断线期间事件丢失 | 触发 `reconcileExecution()`，用 snapshot 收敛 |

EventHub 必须记录 `endpointId → lastEventId`，但 lastEventId 仅用于重连提示，不作为唯一幂等依据。

### 6.3 Profile 策略与并发

- `maxConcurrency` 继续按 Profile 限流，保证不同 Agent 的公平性。
- 新增可选 `endpointMaxConcurrency`，防止多个 Profile 同时打满同一 OC。
- `Lease` 返回 `{ profileId, endpointId, client, model, agent, workdir }`。
- `SessionManager` 的 Execution 增加 `endpointId` 字段，用于日志、指标和 owner 校验。
- `pool.bindSession()` 仍按 Profile 绑定，不受 Endpoint 共享影响。

### 6.4 Peer 集成

Peer 连接本身已经按 `peerId` 复用一条 WebSocket，不需要改传输层。需要补充：

#### 6.4.1 能力去重

`CapabilityEntry` 增量增加：

```ts
interface CapabilityEntry {
  // 现有字段...
  endpointId?: string;
  nodeId?: string;
}
```

- 同 Peer、同 Endpoint、不同 Profile 的 Agent 仍分别展示，便于按模型/标签选择。
- 路由与拓扑按 `endpointId` 聚合容量，避免同一实例被重复计数。
- `peer.describe` / `capability.update` 保持向后兼容：旧节点忽略新字段。

#### 6.4.2 会话归属

- 一个上游 `agentSessionId` 同一时刻只允许一个 Execution owner。
- 非 owner 节点收到该 session 的广播事件时直接丢弃，不进入 turn 聚合。
- 若检测到同一 `agentSessionId` 出现两个 owner，记录 `ENDPOINT_OWNER_CONFLICT`，拒绝第二个 Execution，而不是双跑。

### 6.5 跨节点同 OC 实例

如果两个 X 节点都指向同一个 OC：

- 节点内 Endpoint 共享只能解决本节点重复消费。
- 跨节点必须依赖会话归属：
  - 会话创建方为 owner；
  - 事件只由 owner 消费并通过 Peer 转发；
  - 非 owner 不订阅、不聚合该 session。
- 不做分布式锁；采用“owner 声明 + 冲突拒绝 + 告警”的 best-effort 方案。
- 能力描述中携带 `nodeId + endpointId`，管理端可识别“同一 OC 被哪些节点引用”。

## 7. 幂等分层

### 7.1 L1：EventHub 去重

- key：`endpointId|eventId`。
- 结构：LRU + TTL（建议 4096 条 / 60s，取先到者）。
- eventId 缺失时不按内容去重，避免误删合法重复文本。
- 去重命中只增加指标，不写业务日志，避免刷屏。

### 7.2 L2：Turn 聚合幂等

`TurnRuntime.observePart()` 明确区分两种模式：

| 模式 | 行为 |
|---|---|
| `delta` | 追加到当前 part 文本 |
| `snapshot` | 用快照替换当前 part 文本，不追加 |

规则：

- snapshot 是当前文本前缀：正常替换，delta 为空。
- snapshot 不是前缀：说明发生重放/乱序，替换并记录 `PART_SNAPSHOT_DIVERGED`。
- 同一 `(messageId, partId, eventId)` 重复到达：直接忽略。
- 不允许把 snapshot 当 delta 追加，这是 `A A B B` 的另一条潜在路径。

### 7.3 L3：最终消息权威文本

`finalizeAssistantMessage()` 与 `onRemoteDone()` 统一规则：

```text
1. 若上游 done.text 存在且 textHash 校验通过：
   - 以上游 done.text 为权威内容。
   - 若本地 draft 更长，记录 LOCAL_DRAFT_DIVERGED 指标与告警。
2. 若没有 textHash：
   - 比较 draft 与 done.text，取更长者，但记录 diverged。
3. 落库后校验 turn_outputs.text_hash == sha256(text)。
```

这样可以保证：即使 L1/L2 漏掉一次重复，最终消息也不会继续保留被污染的本地 draft。

## 8. 配置、管理端与指标

### 8.1 配置兼容

`profiles.json` 增加可选字段：

```json
{
  "id": "oc-wsl-main-4096",
  "endpointId": "ep_xxx",
  "baseUrl": "http://172.22.221.176:4096",
  "model": "fuyao/fuyao-coding-high",
  "maxConcurrency": 4
}
```

规则：

- 不填 `endpointId` 时按 fingerprint 自动推导，旧配置无需修改。
- 启动时输出 `endpoint_sharing` 日志，列出同一 Endpoint 下的 Profile。
- 内置 `x-router` 不再单独建流，复用 `decisionBaseUrl` 命中的已有 Endpoint。
- 配置校验发现“同 baseUrl 但版本/凭据不同”时给出明确告警。

### 8.2 管理端

`/api/admin/topology` 增加 Endpoint 分组：

```json
{
  "endpoints": [
    {
      "endpointId": "ep_xxx",
      "baseUrl": "http://172.22.221.176:4096",
      "stream": "active",
      "profiles": ["x-router", "oc-wsl-main-4096"],
      "activeSessions": 3
    }
  ]
}
```

### 8.3 指标

| 指标 | 说明 |
|---|---|
| `x_endpoint_sse_connections` | 当前 SSE 连接数，按 endpointId |
| `x_endpoint_reconnects_total` | 重连次数 |
| `x_events_received_total` | 接收事件数 |
| `x_events_deduped_total` | 被 L1 去重数 |
| `x_events_owner_filtered_total` | 非 owner 丢弃数 |
| `x_part_snapshot_diverged_total` | 快照前缀异常数 |
| `x_local_draft_diverged_total` | 本地 draft 与上游权威文本不一致数 |
| `x_endpoint_owner_conflicts_total` | 跨节点 owner 冲突数 |

## 9. 迁移与落地步骤

| 阶段 | 内容 | 风险 | 回滚 |
|---|---|---|---|
| P0 | SSE event id + Pool 去重（已实现） | 低 | 移除去重包装 |
| P1 | EndpointRegistry + 同指纹复用 client/SSE | 中 | `endpointSharing=false` 开关回退 |
| P2 | EventHub 单流分发，Goal/Decision 改订阅 | 中 | 保留旧 `pool.onEvent` 路径 |
| P3 | L3 最终消息权威文本 | 低 | 指标旁路 |
| P4 | Peer capability `endpointId`、拓扑聚合、owner 校验 | 中 | 字段可选，旧节点忽略 |

建议 P1 先用 feature flag 灰度，选择单节点、单 Peer 环境验证，再全量。

## 10. 测试计划

### 10.1 单元测试

- 两个 Profile 同 `baseUrl` → 只建立 1 个 Endpoint、只 `startEvents()` 一次。
- 两个 Profile 同 `baseUrl` 但凭据不同 → 建立 2 个 Endpoint。
- 两个 Profile 同 `baseUrl` 但 `version` 不同 → 建立 2 个 Endpoint。
- 删除一个共享 Profile → SSE 不中断；删除全部 → grace period 后关闭。
- Endpoint 去重：同一 `eventId` 从两个 client 到达，只交付一次。
- 不同 Endpoint 出现相同 `eventId`，均交付。
- 无 `eventId` 的合法重复 delta，不被误删。
- 断线重放同一 `eventId`，turn 文本不重复。
- snapshot 非前缀时替换并告警，不追加。
- `done.text` 比本地 draft 短且 hash 正确 → 采用 `done.text`。
- `done.text` 无 hash 且比 draft 短 → 取 draft 并记录 diverged。

### 10.2 集成 / E2E

- 同 Peer 多 binding → Peer link 只有 1 条，消息不重复。
- 同 Peer、同 OC、多 Profile → 助手消息只出现一次完整文本。
- 两个 Profile 指向同一 OC，运行 1000 个 delta → 文本长度与上游一致。
- 管理拓扑 → Endpoint 下聚合多个 Profile，SSE 连接数为 1。
- Peer 端到端 → 远端 UI 收到的文本无重复。
- 断网重连 → 事件重放不造成重复，snapshot 能补齐缺失内容。

### 10.3 回归

- 单 Profile 行为不变。
- v1 / v2 协议适配不变。
- GoalPlanner / GoalJudge / PeerDecision 的事件订阅行为不变。
- 权限、问答、取消、超时、binding 恢复链路不变。

## 11. 风险与取舍

| 风险 | 说明 | 缓解 |
|---|---|---|
| 共享 Client 回调语义 | `onStreamOpen/onReconnect` 当前按 profileId 注册 | 改为 Endpoint 级回调，再通知该 Endpoint 下所有 Profile |
| 凭据轮换 | 共享 Endpoint 改凭据需要重建流 | 有活跃 Lease 时拒绝；排空后重建 |
| 单流可靠性 | 一条 SSE 失败会影响所有 Profile | 保留 EventHub 重连 + snapshot 补偿；必要时再评估 standby 流 |
| Endpoint 并发 | 多 Profile 共享上游可能过载 | 增加 `endpointMaxConcurrency` |
| 配置迁移 | 旧配置无 `endpointId` | 自动推导 + 启动告警，保持兼容 |
| 跨节点同 OC | 无分布式锁 | owner 声明 + 冲突拒绝 + 指标告警 |
| `instanceId` 历史语义 | 管理端/能力描述可能依赖 | 新增 `endpointId`，不删除 `instanceId`，分阶段迁移 |

## 12. 验收标准

1. 同节点、同 OC 实例，无论多少 Profile，只存在 1 条 SSE。
2. 同 Peer、同 OC 实例，助手消息不出现 `A A B B`。
3. `turn_events` 中每个 agent 事件只出现一次。
4. 断线重放、重复流、snapshot/delta 混发均不产生重复文本。
5. 单 Profile、旧配置、旧 Peer 节点行为保持兼容。
6. 管理端可看到 Endpoint 分组、SSE 连接数、Profile 列表与活跃会话数。
7. 关键指标可观测，异常时可定位到 endpointId / profileId / sessionId / eventId。

## 13. 附：代码改造清单

| 模块 | 改造点 |
|---|---|
| `src/config/config.ts` | Profile 增加可选 `endpointId`、`endpointMaxConcurrency`；内置 `x-router` 复用已有 Endpoint |
| `src/pool/pool.ts` | 新增 EndpointRegistry；`ensureEntry` 改为 `ensureEndpoint` + `ensureProfile`；`start` 按 Endpoint 启动流；`onEvent` 订阅 EventHub |
| `src/pool/opencodeClient.ts` | 保留 SSE event id 解析；增加 Endpoint 级重连回调 |
| 新增 `src/pool/eventHub.ts` | 单流注入、L1 去重、会话归属过滤、订阅分发、指标 |
| `src/session/sessionManager.ts` | Execution 增加 `endpointId`；`handleAgentEvent` 改从 EventHub 接收；`finalizeAssistantMessage` 采用权威文本 |
| `src/session/turnRuntime.ts` | `observePart` 明确 delta/snapshot；快照前缀异常处理 |
| `src/protocol/types.ts` | `CapabilityEntry` 增加 `endpointId`、`nodeId`（可选） |
| `src/connection/peerManager.ts` | 能力聚合与拓扑展示按 Endpoint 去重 |
| `src/access/server.ts` | `/api/admin/topology` 增加 Endpoint 分组与指标 |
| `tests/` | 按第 10 节补齐单元、集成、E2E 用例 |
