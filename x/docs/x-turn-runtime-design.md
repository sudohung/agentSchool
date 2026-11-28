# X 会话 Turn 运行时与多问题表单设计

> 状态：已实施（P0/P1）与 P2 基础能力  
> 背景：远端会话复盘出现两类问题  
> 1. opencode 一次返回多个问题，X 只展示并提交第一个  
> 2. opencode 最终回复很长，X 因跨轮 idle 误判只保存了前一段文本

## 1. 问题总结

当前实现的核心假设是：

```text
一条 assistant 消息 = 一轮回复
一个时间窗口 = 一轮 turn
一个 form = 一个问题
execution 删除后 = 这轮结束
```

但 opencode 的实际行为是：

```text
一轮 turn = 多条 assistant message / 多个 part / 多个 tool step
一条 form = N 个 field
idle 可能延迟到达，且没有显式 turnId
相邻两轮可能在同一秒内发生
```

因此继续使用 `fields[0]`、`startedAt - 2000`、全量文本 join 这类补丁方式，边界会持续出问题。

## 2. 设计目标

### 2.1 必须解决

- 多个 form field 全部展示
- 多个 form field 一次性提交
- 跨轮 idle 不污染当前 turn
- 最终文本只取当前 turn，且优先取最终 `finish=stop` 的消息
- execution 删除后，迟到终态仍有机会补发
- 刷新页面时可以恢复已生成的 assistant 内容

### 2.2 可扩展性目标

- 支持 opencode v1/v2 以及其他 Agent Provider
- 支持不同消息 part 类型：text、reasoning、tool
- 支持多字段、动态字段、必填校验、多选
- 支持 Web 和 Peer 共用同一 Turn 模型
- 不把 Provider 细节泄漏到 SessionManager

### 2.3 非目标

- 不在此阶段实现多跳 Peer
- 不实现完整的分布式事件溯源
- 不改变 opencode 本身的 turn 语义

## 3. 总体架构

```mermaid
flowchart TB
    WEB["Web / WebSessionAdapter"]
    PEER["Peer / PeerManager"]
    SM["SessionManager"]
    TR["TurnRuntime"]
    IA["InteractionManager / FormSchema"]
    PA["AgentProviderAdapter<br/>opencode v1/v2"]
    ST[("Store<br/>turn/message/interaction/event")]
    SINK["SessionEvent Sink<br/>Web / PeerSink"]

    WEB --> SM
    PEER --> SM
    SM --> TR
    SM --> IA
    TR --> PA
    TR --> SINK
    TR --> ST
    IA --> ST
    PA -->|"SSE / snapshot"| TR
```

核心原则：

```text
ProviderAdapter = 只观察
TurnRuntime = 只仲裁
InteractionManager = 只管理交互
SessionManager = 只编排
Sink = 只发送
Store = 只持久化
```

## 4. 领域模型

### 4.1 TurnAnchor

TurnAnchor 是一轮 turn 的身份边界，不使用时间窗口猜轮次。

```ts
interface TurnAnchor {
  turnId: string;
  promptId: string;
  sessionId: string;
  startedAt: number;
  baselineMessageIds: string[];
  userMessageId?: string;
  userMessageOrder?: number;
  providerTurnId?: string;
}
```

规则：

- prompt 发送前记录 baseline message ids
- prompt 响应或 SSE 中出现当前 user message id 后写入 anchor
- 后续 assistant / idle / error 必须能追溯到 anchor
- 无法建立 anchor 时，不通过 snapshot 推断终态

### 4.2 TurnEvent

ProviderAdapter 将原始事件统一为：

```ts
type TurnEvent =
  | { type: 'part'; turnId; messageId; partId; kind: 'text'|'reasoning'|'tool'; payload }
  | { type: 'permission'; turnId; permissionId; title; kind? }
  | { type: 'question'; turnId; formId; fields: FormField[] }
  | { type: 'idle'; turnId; messageId? }
  | { type: 'error'; turnId; error; code? }
  | { type: 'interrupted'; turnId; reason };
```

`OpencodeClient` 不再直接判断“整轮是否完成”。

### 4.3 TurnPart

```ts
interface TurnPart {
  messageId: string;
  partId: string;
  kind: 'text' | 'reasoning' | 'tool';
  text?: string;
  tool?: {
    name: string;
    state: 'running' | 'done' | 'error';
    input?: unknown;
    output?: unknown;
  };
}
```

最终回答不再由所有 assistant 文本拼接得到，而是按 part 类型和当前 turn 选择。

### 4.4 TurnRuntime

```ts
interface TurnRuntime {
  anchor: TurnAnchor;
  state: 'running' | 'done' | 'error' | 'interrupted' | 'cancelled';
  lastSseAt: number;
  terminalAt?: number;
  terminalSource?: 'sse' | 'snapshot' | 'user';
  seq: number;
  parts: TurnPart[];
  finalMessageId?: string;
  finalText: string;
  reasoningText: string;
  toolSummary: ToolSummary[];
}
```

职责：

- 单 turn 状态机
- 文本与 part 的归属
- 终态只写一次
- 给 PeerSink 提供稳定 turnId/seq
- execution 删除后仍保留终态上下文

### 4.5 TurnResult

```ts
interface TurnResult {
  turnId: string;
  text: string;
  reasoning?: string;
  toolSummary: ToolSummary[];
  sourceMessageId?: string;
}
```

选择规则：

1. 优先选择当前 anchor 之后、`finish === 'stop'` 的 assistant message
2. 只取该 message 的 text part 作为正文
3. reasoning 单独保存，不混入正文
4. 无 stop message 时才使用当前 turn 全部 text part
5. 绝不跨 anchor 拼接上一轮文本

### 4.6 FormSchema

```ts
interface FormField {
  key: string;
  type: 'text' | 'textarea' | 'select' | 'multiselect' | 'number' | 'boolean';
  title: string;
  description?: string;
  required?: boolean;
  options?: { label: string; value: string }[];
}

interface FormSchema {
  formId: string;
  fields: FormField[];
}
```

一个 form 对应一条 interaction，不拆成 N 条：

```ts
interface FormInteraction {
  formId: string;
  schema: FormSchema;
  answers: Record<string, unknown>;
  status: 'pending' | 'submitting' | 'answered' | 'failed';
  answeredFields?: number;
  totalFields?: number;
}
```

提交时：

```json
{
  "answer": {
    "scope": "mcp",
    "focus": "marketing",
    "delivery": "plugin",
    "credentials": "none"
  }
}
```

## 5. Turn 边界设计

### 5.1 不使用时间窗口

`startedAt - 2000` 不适合作为轮次边界，因为：

- opencode 与 X 时钟可能有偏移
- 相邻 turn 可能间隔小于 1 秒
- 上一轮 idle 可能在新 turn start 之后才到达

时间只用于超时和观测，不用于判断归属。

### 5.2 使用 message anchor

```ts
function belongsToTurn(message, anchor) {
  if (anchor.baselineMessageIds.includes(message.id)) return false;
  if (anchor.userMessageId) {
    return message.order > anchor.userMessageOrder;
  }
  return message.createdAt >= anchor.startedAt;
}
```

### 5.3 完成判定

```text
SSE idle:
  必须存在当前 anchor 之后、finish=stop 的 assistant message
  否则保持 running

SSE error/interrupted:
  必须是当前 anchor 之后的终态

Snapshot:
  仅作为 SSE 静默后的兜底
  必须带 anchor cursor / messageId 证据
  不能只返回文本和时间
```

### 5.4 最终文本

```text
选择当前 anchor 之后最后一条 finish=stop 的 assistant message
-> 取 text parts
-> 不 join 其他轮次
-> 不把 tool-step 文本当最终正文
```

## 6. Snapshot 设计

ProviderAdapter 返回：

```ts
interface TurnSnapshot {
  state: 'running' | 'idle' | 'error' | 'missing' | 'unknown';
  anchor?: {
    userMessageId?: string;
    messageIds: string[];
  };
  finalMessageId?: string;
  text?: string;
  error?: string;
  reason:
    | 'idle-stop'
    | 'current-turn-error'
    | 'historical-error'
    | 'tool-step'
    | 'missing-anchor'
    | 'unknown';
}
```

`SessionManager` 决策：

```text
SSE 正常到达:
  snapshot 只更新观测，不写终态

SSE 静默超过 grace:
  snapshot 可以作为兜底
  但必须有当前 anchor 的明确终态证据

已有 terminal:
  snapshot 不允许覆盖
```

## 7. SSE / Snapshot 仲裁

```text
SSE = 主事实源
Snapshot = 辅助恢复源
TurnRuntime = 唯一终态仲裁者
```

状态字段：

```ts
lastSseAt
terminalAt
terminalSource
```

规则：

- SSE 活跃时，Snapshot 不得写终态
- Snapshot 只在 SSE 静默超时后参与
- 终态只允许写一次
- 迟到事件只记录，不重复发送
- execution 不存在时仍保留 TurnRuntime 直到终态 ack/保留期结束

## 8. 持久化设计

### 8.1 messages

建议扩展：

```sql
turn_id TEXT
status TEXT NOT NULL DEFAULT 'done'
source_message_id TEXT
updated_at INTEGER
```

流式 assistant 草稿：

- 首个 text chunk 创建 streaming 草稿
- 每 300~500ms 或 1~2KB 更新一次
- done/error/cancelled 时收尾
- 刷新后可直接恢复部分内容

### 8.2 turn 表

增加：

```sql
anchor_message_id TEXT
started_at
finished_at
status
error_code
```

保证 inbound turn 也真实落库，不再出现 `turns.update` no-op。

### 8.3 form interaction

- `external_id = formId`
- `payload` 包含完整 `FormSchema`
- `answers` 支持部分填写
- `status` 区分 pending/submitting/answered/failed

## 9. Peer 协议扩展

### 9.1 question

```json
{
  "sessionId": "...",
  "turnId": "...",
  "questionId": "frm_...",
  "text": "请补充信息",
  "fields": [
    { "key": "scope", "type": "select", "title": "范围", "required": true, "options": [] },
    { "key": "focus", "type": "multiselect", "title": "关注面", "required": true, "options": [] }
  ]
}
```

### 9.2 answer

```json
{
  "sessionId": "...",
  "questionId": "frm_...",
  "answers": {
    "scope": "mcp",
    "focus": ["marketing"],
    "delivery": "plugin"
  },
  "interactionId": "..."
}
```

旧 Peer 没有 `fields/answers` 时，继续走单文本 fallback。

### 9.3 append

append 已有实现继续保留：

- `mode=append` 复用当前 execution / opencode session
- 不创建新 turn
- 不创建新 execution
- 不重新 session.open

## 10. Web 设计

### 10.1 多字段表单

- 按 `fields` 顺序渲染
- 支持 text/textarea/select/multiselect/number/boolean
- 显示必填标记
- 提交完整 `answers`
- 后端做 required 校验

### 10.2 刷新恢复

- `GET /api/sessions/:id` 返回 streaming 消息
- 页面恢复当前 turn 的 assistant 草稿
- WebSocket 重连后重新拉取当前会话
- 新 chunk 继续追加到同一 assistant 元素

### 10.3 轮次文本

- 只显示当前 turn 的消息
- reasoning 和正文分离
- tool 过程继续折叠显示

## 11. ProviderAdapter

```ts
interface AgentProviderAdapter {
  startTurn(input: {
    sessionId: string;
    prompt: string;
    model?: string;
    agent?: string;
  }): Promise<PromptReceipt>;

  normalizeEvent(raw: unknown): TurnEvent | undefined;
  snapshot(anchor: TurnAnchor): Promise<TurnSnapshot>;
  replyPermission(sessionId, permissionId, response): Promise<void>;
  answerForm(sessionId, formId, answers): Promise<void>;
}
```

ProviderAdapter 负责：

- v1/v2 API 差异
- form schema 解析
- snapshot 原始结构
- reasoning/tool part 归一化

SessionManager 不直接知道 opencode API 细节。

## 12. 兼容与迁移

- 旧 messages 没有 `turn_id/status` 时按 `done` 兼容
- 旧 question 没有 `fields` 时走单文本 fallback
- 旧 Peer 没有 `answers` 时走 `text` fallback
- 旧 turn 没有 anchor 时只使用 SSE/timeout，不用 snapshot 猜终态
- 新增 feature 建议：
  - `turn-anchor`
  - `form-schema`
  - `turn-events`

## 13. 实施优先级

### P0

1. `TurnAnchor`：baseline message ids + user message id
2. Snapshot 增加 messageId/order 证据
3. idle 只接受当前 anchor 之后且存在 stop message
4. form 全字段解析与一次性提交
5. execution 删除后保留 terminal context

### P1

6. `TurnRuntime` 独立状态机
7. streaming assistant 草稿持久化
8. SSE/Snapshot 仲裁
9. 最终文本按 stop message 提取
10. Web 刷新恢复 streaming 内容

### P2

11. ProviderAdapter 化
12. 表单进度、字段级错误
13. reasoning 保留
14. turn event 指标和审计

## 14. 测试计划

- form.created 多字段全部透传
- 多字段 answer 一次性提交全部 key
- required 字段缺失拒绝提交
- 上一轮 idle 晚于本轮 user message：不能提前 done
- tool step completed 但无 stop：不能 done
- 当前 turn error：正确报错
- 最终文本只取 stop assistant
- reasoning 不混入正文
- execution 删除后迟到 idle：补发或记录 late result
- 刷新页面恢复 streaming assistant
- 远端 form answers 端到端透传

## 15. 验收标准

```text
opencode 返回 4 个问题
-> X 展示 4 个字段
-> 用户填写 4 个答案
-> opencode 收到 4 个 answer

opencode 产出 1716 字最终回答
-> X 最终落库 1716 字
-> 不包含上一轮文本
-> 不包含中途 tool-step 文本

刷新页面
-> 已生成的 assistant 内容仍可见
-> 会话状态与实际执行状态一致
```

## 16. 实施状态

当前实现已覆盖：

- `TurnAnchor`、`TurnPart`、`TurnResult`、`TurnSnapshotAnchor`
- message id / baseline 边界与 `finish=stop` 最终消息选择
- SSE / Snapshot 仲裁、terminal source 标记
- streaming assistant 草稿持久化与刷新恢复
- execution 删除后的最近 terminal 与迟到结果补发
- 多字段 form schema、全字段 answers、必填校验
- Web 多字段表单、必填标记、数字/布尔/多选与填写进度
- ProviderAdapter 抽象
- turn event 审计表与 `/api/sessions/:id/events` 查询接口
- 兼容旧 messages/turns/interactions 的迁移

## 17. 结论

推荐的最终模型是：

```text
TurnAnchor 定义轮次
TurnEvent 描述过程
TurnRuntime 判断终态
TurnResult 提取最终正文
FormSchema 描述多字段
ProviderAdapter 隔离 v1/v2
```

不再依赖：

```text
fields[0]
startedAt - 2000
全量 assistant 文本 join
execution 删除即结束
```

这样多问题、文本截断、跨轮 idle、迟到结果和刷新恢复可以在同一套模型中解决，也便于后续接入新的 Agent Provider。
