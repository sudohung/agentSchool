# X Web 会话运行时与并发交互优化设计

> 范围：`agentSchool/x/web` 前端会话状态与渲染层  
> 目标：消除快速切换、流式事件、异步请求之间的竞争问题，避免 A/B 会话内容串扰、思考卡片错挂、旧内容残留和请求重复。  
> 核心结论：本方案不改造 X 核心后端，不改变 SessionManager、Peer、AgentPool、存储和协议语义。

## 1. 背景

当前 Web 对话页存在以下现象：

- 会话 A 正在输出思考过程时切换到会话 B
- 来回切换后，B 有时显示 A 的思考卡片或消息内容
- 切换会话时旧 DOM 不会立即清空
- 流式 assistant 卡片偶尔丢失、重复挂载或更新到已删除节点
- WebSocket 事件、http 请求和用户切换同时发生时，状态可能错位
- 同一会话加载可能被重复发起或被错误忽略

这些问题不是服务端会话数据串了，而是前端同时存在：

```text
全局单例会话状态
+ 异步请求竞态
+ WebSocket 实时事件
+ 延迟 DOM 更新
+ 单一 assistantEl 状态
```

## 2. 当前实现分析

### 2.1 `selectSession` 设置当前会话过早

当前流程：

```text
设置 state.currentSessionId = B
清空部分全局状态
发起 B 的详情/消息/Agent 请求
等待请求返回
请求返回后才清空旧消息 DOM
```

问题：

- B 请求返回前，页面仍展示 A 的消息内容
- 请求失败或被取消时，A 内容可能持续残留
- 用户视觉上已经切到 B，但消息区仍是 A

### 2.2 旧 DOM 没有立即隔离

当前关键代码位置：

- `selectSession`：`web/app.js`
- `messagesEl.innerHTML = ''`：新数据返回后才执行

请求期间旧消息不会立即隐藏，容易造成“B 页面显示 A 内容”。

### 2.3 assistant 渲染状态是全局单例

当前只有一份：

```js
state.assistantEl
state.assistantText
state.assistantTurnId
```

问题：

- 只有当前一个流式卡片能被表达
- 切换会话时只能简单置空
- 加载期间到达的 chunk 可能先创建卡片，随后被初始消息渲染清空
- `assistantEl` 可能指向已经脱离 DOM 的节点
- `done` 时再次 append 该节点，造成卡片位置或内容异常

### 2.4 500ms 同会话加载忽略

当前有：

```js
if (state.lastSessionLoadId === sessionId && now - state.lastSessionLoadAt < 500) return;
```

问题：

- 来回快速切换 A/B 时，合法的选择可能被直接忽略
- 用户以为切到了 B，实际 `currentSessionId` 和 DOM 仍是 A
- 这是“B 展示 A 内容”的重要诱因之一

### 2.5 请求取消与事件没有统一代际

当前使用：

- `sessionLoadToken`
- `sessionAbortController`

但 WebSocket 事件没有和会话加载阶段绑定：

- 加载中的流式事件可能直接操作旧 DOM
- 初始快照应用时没有 drain 加载期间事件
- 非当前会话事件只做简单 refresh，没有进入独立运行时状态

## 3. 设计目标

### 3.1 必须解决

- 快速 A/B 切换不串会话
- 流式 assistant 卡片严格归属 `sessionId + turnId`
- 切换期间旧会话内容立即消失
- 初始消息慢返回时不覆盖加载期间的新事件
- 同一会话请求去重，但不能吞掉用户的新选择
- 删除、重命名、发送等写操作语义保持明确
- 加载历史消息不跳滚动位置

### 3.2 不做什么

- 不修改 X 后端核心执行逻辑
- 不修改 Peer 协议和握手
- 不修改 AgentPool / opencode 会话复用
- 不修改消息表结构
- 不引入大型前端框架
- 不要求后端新增接口才能完成 P0/P1

## 4. 总体架构

```text
WebSocket / HTTP
      |
      v
SessionEventDispatcher
      |
      v
SessionRuntimeStore
  ├─ sessionId -> SessionRuntime
  ├─ desiredSessionId
  ├─ displayedSessionId
  └─ request epochs
      |
      v
CurrentSessionRenderer
  ├─ message elements
  ├─ assistant runs
  ├─ interactions
  └─ scroll state
```

分层职责：

| 层 | 职责 |
|---|---|
| `SessionEventDispatcher` | 接收 WS 事件，路由到 session runtime，不直接操作 DOM |
| `SessionRuntimeStore` | 保存每个会话独立状态、缓存、assistant run、pending event |
| `SessionLoadCoordinator` | 管理会话选择、请求代际、取消、去重 |
| `CurrentSessionRenderer` | 只渲染 `displayedSessionId` |
| `AssistantRunRenderer` | 按 `sessionId + turnId` 管理流式卡片 |
| `ScrollManager` | 按 session 保存/恢复滚动位置 |

## 5. 会话运行时模型

```ts
interface SessionRuntime {
  id: string;
  phase: 'idle' | 'loading' | 'ready' | 'error';
  epoch: number;

  detail?: SessionRecord;
  messages: StoredMessage[];
  messageIndex: Map<string, StoredMessage>;
  messageEls: Map<string, HTMLElement>;

  oldestSeq?: number;
  hasMore: boolean;
  loadingOlder: boolean;

  assistantRuns: Map<string, AssistantRun>;
  routeByTurn: Map<string, RouteDecision>;
  agentSummaries: Map<string, AgentSummary>;
  sessionAgents: Map<string, AgentIdentity>;
  interactions: Map<string, Interaction>;

  pendingEvents: SessionEvent[];
  scrollTop: number;
  stickToBottom: boolean;

  lastError?: string;
  lastUpdatedAt: number;
}
```

### 5.1 选择状态

必须区分：

```ts
desiredSessionId   // 用户最后选择
displayedSessionId // 当前真正渲染
```

任何异步完成后都要校验：

```ts
if (desiredSessionId !== requestSessionId) return;
if (epoch !== runtime.epoch) return;
```

这样即使 B 的响应晚于 C，也不会覆盖 C。

## 6. `selectSession` 新流程

```text
selectSession(B):
  1. desiredSessionId = B
  2. runtime = getOrCreateRuntime(B)
  3. runtime.epoch++
  4. displayedSessionId = null
  5. 立即清空消息 DOM，展示 B 的 loading 骨架
  6. abort 上一个会话未完成请求
  7. 并行请求 detail/messages/agents
  8. 每个 await 后校验 desiredSessionId + epoch
  9. 应用 snapshot 到 runtime
 10. 渲染 B messages
 11. drain runtime.pendingEvents
 12. 重新绑定 B 的 streaming assistant run
 13. displayedSessionId = B
```

关键约束：

- 清空 DOM 发生在请求前，而不是请求后
- 请求期间不允许旧会话内容显示
- 加载期间的 B 事件进入 `pendingEvents`
- 初始快照应用后按序 drain
- 不允许 500ms 时间窗口忽略用户选择

### 6.1 请求去重规则

允许：

```text
同一个 session 的同一个请求正在加载 -> 复用该 Promise
```

禁止：

```text
B 最近 500ms 加载过 -> 忽略新的 B 选择
```

会话选择只按最新 `desiredSessionId + epoch` 决定。

## 7. 加载期间事件缓冲

B 加载期间收到 B 的 WS 事件：

```ts
if (runtime.phase === 'loading') {
  runtime.pendingEvents.push(event);
  return;
}
```

初始消息渲染完成后：

```ts
for (const event of runtime.pendingEvents) {
  applyRuntimeEvent(runtime, event);
}
runtime.pendingEvents = [];
renderCurrentSessionDelta();
```

规则：

- 只缓冲当前目标会话的事件
- 非当前会话事件更新其 runtime 缓存，不进入当前 DOM
- pending 队列设置上限，超过后只保留最终状态类事件或触发一次全量校准

## 8. WebSocket 事件统一入口

所有事件先进入：

```ts
dispatchSessionEvent(event)
```

处理顺序：

1. 找到或创建 `SessionRuntime`
2. 如果 session 不是 `displayedSessionId`
   - 更新 runtime 状态、未读、最后活动时间
   - 不操作当前消息 DOM
3. 如果 session 是目标会话且 `phase === 'loading'`
   - 加入 `pendingEvents`
4. 如果 session 已就绪
   - 更新 runtime
   - 调度当前 DOM 增量渲染

## 9. Assistant Run 隔离

```ts
interface AssistantRun {
  sessionId: string;
  turnId: string;
  el?: HTMLElement;
  text: string;
  reasoning: string;
  tools: ToolEvent[];
  renderTimer?: number;
  streaming: boolean;
}
```

Key：

```text
`${sessionId}:${turnId}`
```

规则：

- `chunk/tool/question/permission/done/error` 只更新对应 run
- 不再使用全局 `assistantEl/assistantText/assistantTurnId`
- `done` 按 turnId 查找对应 run
- 当前 DOM 只允许挂载 `displayedSessionId` 的 run
- run 的 DOM 被移除时检查 `el.isConnected`
- 切换会话不销毁其他 session 的 runtime 文本状态，只移除 DOM 引用

### 9.1 初始加载后恢复 streaming 卡片

如果 B 初始消息里存在 `status=streaming` 的 assistant 消息：

1. 渲染该消息卡片
2. 根据 `turnId` 创建或绑定 `AssistantRun`
3. 后续 chunk 更新该卡片，而不是新建第二个卡片
4. `done` 后将该卡片标记为完成并清理 run

## 10. DOM 增量渲染

消息元素使用稳定 key：

| 类型 | Key |
|---|---|
| 持久化消息 | `message.id` |
| 流式 assistant | `sessionId + turnId` |
| optimistic user | `turnId` |

维护：

```ts
runtime.messageEls: Map<string, HTMLElement>
```

禁止：

- 每次事件全量 `innerHTML`
- done 时 append 已存在的节点
- 更新 detached 元素

## 11. 滚动管理

每个会话保存：

```ts
scrollTop
stickToBottom
```

切换时：

- 恢复目标会话原滚动位置
- 如果原本在底部且会话有新消息，则滚到底部
- 如果原本正在看历史，则保持原位置

加载更早消息：

- 捕获首个可见消息元素作为锚点
- 插入期间设置 `scrollBehavior = 'auto'`
- 插入后按锚点位移修正 `scrollTop`
- 修正完成后同步 `lastScrollTop`
- 下一帧恢复原滚动行为

## 12. 缓存策略

将现有 `messageCache` 升级为 SessionSnapshot Cache：

```ts
interface CachedSessionSnapshot {
  detail?: SessionRecord;
  messages: StoredMessage[];
  oldestSeq?: number;
  hasMore: boolean;
  agentSummaries: AgentSummary[];
  updatedAt: number;
}
```

策略：

- 命中缓存可以先展示骨架或旧内容
- 后台重新校验
- 请求失败时保留缓存并提示刷新失败
- 缓存严格按 `sessionId` 存取
- 会话删除时删除对应缓存
- 缓存数量和总消息数设置上限

## 13. 请求管理

统一管理：

```ts
sessionDetailController
sessionMessagesController
sessionAgentsController
olderMessagesController
```

规则：

- 切换会话时 abort 旧显示会话的请求
- `AbortError` 不 toast
- 同一接口同一 session 进行中时复用
- 不同 session 允许并行
- 列表刷新继续使用 120ms 合并窗口
- 删除、重命名等写操作保持 `await` 语义

## 14. UI 状态

需要区分：

| 状态 | 行为 |
|---|---|
| `idle` | 未选择会话 |
| `loading` | 显示骨架，不展示旧会话消息 |
| `ready` | 渲染消息 |
| `error` | 错误卡片 + 重试 |
| `revalidating` | 展示缓存 + 后台刷新 |
| `reconnect` | 顶部提示，保留已加载内容 |

避免：

- 加载中误显示“空会话”
- B 加载时继续显示 A 的消息
- 流式失败后卡片状态不更新

## 15. 重连恢复

WebSocket 重连后：

1. 不盲目重新 `selectSession`
2. 先恢复 capabilities、agent summaries、interactions 快照
3. 对当前 session 做增量校准
4. 根据 turn 状态重新绑定 streaming assistant
5. 清理已结束 turn 的 run
6. 非当前会话只更新 runtime 缓存

## 16. 后端影响

### P0 / P1

```text
0 核心后端改造
0 协议改造
0 存储改造
```

全部在：

- `web/app.js`
- `web/chat.html`
- `web/styles.css`

### P2 可选增强

如果后续要求“断线期间事件严格无损补齐”，可选增加：

- `GET /api/sessions/:id/messages?afterSeq=`
- 更明确的会话事件游标

属于只读接口增强，不进入核心执行链路。

## 17. 实施阶段

### P0：止血

- 移除 500ms 忽略逻辑
- 切换时立即清空旧 DOM
- assistant 状态按 sessionId + turnId 隔离
- 初始化渲染后重置或重新绑定 assistant run
- 修复 detached element 更新问题

### P1：结构化

- 引入 SessionRuntime
- 增加 SessionLoadCoordinator
- 加载期间事件缓冲
- 按 session 保存滚动位置
- 统一 AbortController 和 epoch 校验

### P2：完善

- keyed DOM 增量更新
- SessionSnapshot Cache
- 重连恢复
- 并发场景自动化测试
- 可选 afterSeq 增量接口

## 18. 测试方案

### 18.1 手工/自动化场景

- A 流式中切 B
- A 流式中 B 也在流式
- 快速 A → B → A
- B 请求延迟，A 事件继续到达
- B 请求失败后切回 A
- B 初始消息返回前收到 B chunk
- done 到达时 DOM 已被替换
- 加载历史消息时切换会话
- WebSocket 重连时 A 正在输出
- 同一会话重复点击
- 两个会话都有未读状态
- 切换后滚动位置恢复

### 18.2 断言

- 当前 DOM 只包含 `displayedSessionId` 的消息
- B 页面不存在 A 的 message id / turnId
- 同一 turn 只有一个 assistant 卡片
- 切换后没有 detached assistant 更新
- 请求数量符合预期
- 同一会话不会并发重复请求
- `done` 后卡片内容与最终消息一致

## 19. 验收标准

- 快速 A/B 切换 20 次，不出现内容串会话
- A 流式中切 B，B 不出现 A 的思考卡片
- B 加载完成前后流式内容连续，不丢失、不重复
- 切换会话后旧 DOM 立即消失
- 同一会话不会因 500ms 规则吞掉选择
- 同一会话并发请求去重
- 历史消息加载不跳滚动位置
- WebSocket 重连后当前会话状态正确

## 20. 风险与回退

风险：

- 引入 SessionRuntime 后状态分散，需保证单一数据源
- pendingEvents 过多可能占用内存
- 缓存过期策略不完善可能展示旧内容
- 事件增量渲染需防止 DOM 重复

回退策略：

1. 保留旧 `selectSession` 作为 feature flag 分支
2. 先上 P0，再上 P1
3. 每阶段单独可回退
4. 不改后端，因此回退只涉及静态资源版本

## 21. 结论

本方案是前端会话状态治理，不涉及 X 核心后端改造。

核心落地点是：

```text
SessionRuntime 按会话隔离
desiredSessionId / displayedSessionId 分离
请求 epoch 淘汰旧响应
加载期间事件缓冲
assistant run 按 sessionId + turnId 绑定
当前 DOM 只渲染当前显示会话
```

按 P0 → P1 → P2 分阶段实施，可以先快速消除串会话问题，再逐步完善缓存、重连和自动化测试。

## 22. 实施状态（P0 / P1 / P2 已完成）

本次已在 `web/app.js`、`web/chat.html` 落地完整方案，未修改后端与协议。

### 22.1 状态与选择

- [x] `desiredSessionId` / `displayedSessionId` 分离；`currentSessionId` 作为 desired 的兼容读取
- [x] `SessionRuntime` 按会话隔离 detail、messages、messageIndex/messageEls、assistantRuns、route、agents、pendingEvents、scroll
- [x] 移除 `assistantEl / assistantText / assistantTurnId` 全局单例
- [x] 移除 500ms 同会话忽略；只对“同会话同类请求进行中”复用 Promise
- [x] `SessionSnapshot Cache` 按 session 存取，带会话数 / 消息数上限

### 22.2 加载与事件

- [x] `selectSession` 请求前立即替换旧 DOM：命中缓存展示本会话缓存，否则展示 loading 骨架
- [x] 切换时中止旧会话在途请求；`AbortError` 不提示
- [x] 加载期间事件进入 `pendingEvents`，快照渲染后统一 drain
- [x] 快照已吸收的 chunk 通过“文本后缀命中”跳过，避免流式文本重复
- [x] 非当前会话事件只更新 runtime，不操作当前 DOM
- [x] `pendingEvents` 超限时标记全量校准，避免无界内存增长

### 22.3 Assistant / DOM / 滚动

- [x] assistant run 严格按 `sessionId + turnId` 绑定
- [x] `done` 只收尾对应 run；重复 `done` 幂等，不新增卡片
- [x] `settledTurns` 拦截 done 之后的迟到 chunk / tool / done
- [x] `messageEls` keyed 渲染；`done` 不再 append 已存在节点
- [x] 使用 `el.isConnected` 判断节点是否仍挂载
- [x] 切换前保存旧会话 `scrollTop / stickToBottom`，切回时恢复
- [x] 加载更早消息使用独立请求与锚点修正

### 22.4 重连与错误

- [x] 重连后不再盲目 `selectSession`：已就绪会话走 `revalidateSession` 增量校准
- [x] 重新绑定 streaming assistant，清理已结束 turn 的 run
- [x] 加载失败有错误卡片 + 重试；有缓存时保留缓存并允许后续事件更新
- [x] 断线中止在途请求，避免旧响应覆盖新状态

### 22.5 验证

- [x] 浏览器集成场景（`tests/web-session-runtime.e2e.py`，Playwright + mock fetch/WebSocket）：
  - 基础加载只显示当前会话
  - 切换时旧 DOM 立即消失
  - 加载期间 chunk drain 仅一次
  - A 流式中切 B，B 无 A 内容
  - 切回 A 流式文本连续
  - done 后单卡片、重复 done 幂等
  - 同会话并发选择只发一次详情请求
  - 快速 A→B→A 只保留最终会话
  - 会话删除清空 runtime 与 DOM
- [x] `tsc --noEmit` 通过
