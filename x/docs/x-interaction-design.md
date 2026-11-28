# X 接入端待处理交互（Permission / Question）设计优化方案

> 状态：P0 已实现，P1/P2 部分实现
> 范围：Web 接入端、SessionManager、Interaction 持久化、opencode 适配、Peer 远端交互
> 目标：解决审批/问题请求丢失、刷新不可恢复、多请求覆盖、回复失败后永久卡住、远端无确认等问题

## 1. 背景

opencode 在执行过程中可能向 X 发起两类需要人工处理的请求：

- `permission.asked`：工具或命令权限审批
- `form.created` / `question.asked`：向用户提问或要求填写表单

当前 X 的处理链路是：

```text
opencode SSE
  -> OpencodeClient 事件转换
  -> SessionManager 写入 pending_interactions 并广播
  -> AccessServer 通过 WebSocket 推给浏览器
  -> web/app.js 显示审批横幅或问题输入框
  -> 用户操作后回写 opencode 或 Peer
```

这条链路能完成基本功能，但缺少统一的 Interaction 生命周期管理。

## 2. 当前问题

### 2.1 只处理当前会话

`AccessServer.broadcast()` 会把所有会话事件广播给所有 WebSocket 客户端，由 `web/app.js` 按 `currentSessionId` 过滤。

结果是：

- 只有当前选中的会话会显示审批/问题
- 其他会话进入 `waiting` 后没有角标、Toast 或通知
- 用户不知道还有待处理请求

### 2.2 刷新后无法恢复

`GET /api/sessions/:id` 已经返回 `interactions`，但 `web/app.js` 的 `selectSession()` 没有读取和渲染它。

结果是：

- 页面刷新后审批横幅和问题输入框消失
- 虽然 SQLite 中仍有 pending 记录，但用户无法继续操作
- 只能取消会话或等待超时

### 2.3 本地先 resolve 再回写，失败会永久卡住

当前 `SessionManager.approve()` / `answerQuestion()` 的顺序是：

```ts
store.interactions.resolve(...)
await execution.client.replyPermission(...)
```

如果 opencode 回写失败：

- 本地 interaction 已经标记 resolved
- Web 端不再展示
- 会话仍是 `waiting`
- 用户无法重试

### 2.4 多个 pending 会互相覆盖

Web 端当前只有一个：

```js
state.permission
```

同一会话出现多个权限请求时，后一个会覆盖前一个；问题也只以 DOM 临时元素存在。

### 2.5 问题只支持自由文本

`QuestionPayload.options` 已经存在，但 Web 端没有渲染选项按钮；v2 的 form 只取第一个可见字段，也没有完整表单提交模型。

### 2.6 远端没有回复 ACK

A 侧把 `permission_reply` / `answer` 发给 B 后立即在本地视为完成，但并不知道 B 是否成功调用 opencode。

结果可能是：

- A 显示已处理
- B 实际调用失败
- 会话卡在 waiting
- 没有自动重试或失败回滚

### 2.7 重复事件没有唯一约束

`PendingInteractionStore.add()` 每次生成新的 UUID，opencode 重复发 `permission.asked` 时可能插入多条重复记录。

## 3. 设计目标与非目标

### 3.1 目标

1. 以服务端 Interaction 状态为唯一真相，Web 只消费。
2. 所有 pending 请求可持久化、刷新可恢复、重连可补齐。
3. 支持同会话多个 interaction 的顺序处理。
4. 回复过程有 `submitting` 状态，失败可重试，不丢状态。
5. 问题支持选项、多字段表单和文本 fallback。
6. 远端回复有 ACK、超时和幂等保障。
7. 保持对旧 Web 客户端和旧 Peer 的兼容。

### 3.2 非目标

- 不改变 opencode 的权限模型
- 不引入 Redis/MQ
- 不做多租户、细粒度 RBAC
- 不做多跳 Peer 转发
- 不自动替用户批准权限

## 4. 架构定位

### 4.1 所在层

主要改造在**会话编排层**：

```text
Web
  |
AccessServer
  |
SessionManager
  |-- InteractionManager      <-- 新增逻辑组件
  |       |
  |       +-- PendingInteractionStore / SQLite
  |
  |-- Router
  +-- AgentPool -> OpencodeClient -> opencode
```

`InteractionManager` 不新增为独立部署服务，而是 SessionManager 内部的领域组件，避免把状态散落到 AccessServer 和 Web。

### 4.2 各层职责

| 层 | 职责 |
|---|---|
| `OpencodeClient` | 只做 opencode v1/v2 协议适配，把 permission/form 转成统一事件 |
| `SessionManager` | 会话/turn 编排，决定 interaction 属于本地还是远端 |
| `InteractionManager` | interaction 状态机、幂等、队列、超时、失败回滚 |
| `PendingInteractionStore` | 持久化、按会话查询、唯一约束、状态更新 |
| `AccessServer` | 提供统一 API、WebSocket 快照和事件，不保存业务状态 |
| `web/app.js` | 维护 per-session interaction map，渲染、提交、重试 |
| `PeerManager` | 可靠传输 interaction 回复和 ACK，不理解业务状态 |

### 4.3 在现有架构图中的位置

对应 `x-system-design.html`：

- `#arch` 图 1：在 `SessionManager` 和 `Store` 之间增加 `InteractionManager`
- `#session` 图 6：`waiting` 补充“由 InteractionManager 管理多个 pending”
- `#local-seq` 图 7：在 opencode 事件与 Web 事件之间加入 interaction 持久化和响应步骤
- `#remote-seq` 图 8：A/B 两侧都增加 InteractionManager，并补 reply ACK
- `#persistence` / `#data-model`：扩展 `pending_interactions`

## 5. 领域模型与状态机

### 5.1 Interaction

```ts
type InteractionKind = 'permission' | 'question';
type InteractionStatus = 'pending' | 'submitting' | 'resolved' | 'failed' | 'expired';
type InteractionSource = 'local' | 'peer';

interface Interaction {
  id: string;
  sessionId: string;
  peerId?: string;
  turnId?: string;
  kind: InteractionKind;
  externalId: string;
  source: InteractionSource;
  status: InteractionStatus;
  payload: unknown;
  attempts: number;
  lastError?: string;
  createdAt: number;
  expiresAt?: number;
  resolvedAt?: number;
}
```

### 5.2 状态机

```text
pending
  -> submitting
  -> resolved
  -> failed -> pending（允许重试）
  -> expired

submitting
  -> resolved
  -> failed
  -> pending（超时回滚）
```

约束：

- `resolved` 为终态
- `submitting` 不允许再次提交
- `failed` 可重试，重试时先清空 `lastError`
- `expired` 不自动批准，是否自动拒绝由配置决定
- 同一会话多个 interaction 按 `createdAt ASC` 排序

### 5.3 与 Session 状态的关系

Session 的 `waiting` 是聚合状态：

- pending 数量 > 0：`waiting`
- 最后一个 interaction resolved 且 turn 仍在执行：回到 `running`
- turn 完成：`done`
- 用户取消：取消并 resolve 所有 interaction

不要为每个 interaction 建独立 Session 状态机，避免状态爆炸。

## 6. 持久化设计

建议扩展现有 `pending_interactions` 表，而不是新建独立系统：

```sql
id              TEXT PRIMARY KEY
session_id      TEXT NOT NULL
peer_id         TEXT
turn_id         TEXT
kind            TEXT NOT NULL
external_id     TEXT NOT NULL
source          TEXT NOT NULL
payload         TEXT NOT NULL
status          TEXT NOT NULL
attempts        INTEGER NOT NULL DEFAULT 0
last_error      TEXT
created_at      INTEGER NOT NULL
expires_at      INTEGER
resolved_at     INTEGER
```

增加约束和索引：

```sql
UNIQUE(session_id, kind, external_id)
INDEX(session_id, status, created_at)
INDEX(status, created_at)
```

迁移要求：

1. 先清理历史重复记录，再建立唯一索引
2. 旧记录默认 `source='local'`、`status='pending'`
3. 旧 `payload` 仍是 JSON 字符串，读取时解析并容错
4. 不删除已 resolved 历史，便于排障

## 7. API 设计

### 7.1 查询待处理交互

```http
GET /api/interactions?status=pending
```

返回跨会话 pending 列表，供侧边栏角标和全局收件箱使用。

```json
{
  "interactions": [
    {
      "id": "int-1",
      "sessionId": "s-1",
      "kind": "permission",
      "status": "pending",
      "payload": { "permissionId": "p-1", "title": "执行 shell 命令" },
      "createdAt": 1760000000000
    }
  ]
}
```

### 7.2 会话详情

保留：

```http
GET /api/sessions/:id
```

响应中的 `interactions` 由服务端解析为对象，不再返回原始 JSON 字符串。

### 7.3 统一回复接口

```http
POST /api/sessions/:sessionId/interactions/:interactionId/respond
```

权限：

```json
{
  "kind": "permission",
  "response": "once"
}
```

问题：

```json
{
  "kind": "question",
  "answers": {
    "environment": "production",
    "services": ["api", "worker"]
  }
}
```

语义：

- `202`：已进入 submitting
- `404`：interaction 不存在
- `409`：已 resolved 或正在 submitting
- 已 resolved 的重复请求返回成功，保证幂等
- 失败时 interaction 回到 pending 并返回错误

旧接口保留为兼容别名：

- `POST /api/sessions/:id/approve`
- `POST /api/sessions/:id/answer`

## 8. WebSocket 设计

新增统一事件：

```text
interaction.created
interaction.updated
interaction.resolved
interaction.expired
```

事件结构：

```json
{
  "type": "interaction.created",
  "interaction": {
    "id": "int-1",
    "sessionId": "s-1",
    "kind": "permission",
    "status": "pending",
    "payload": {}
  }
}
```

连接建立后发送快照：

```text
interaction.snapshot
```

客户端流程：

```text
WebSocket open
  -> 收到 interaction.snapshot
  -> 拉取 /api/interactions?status=pending（兜底）
  -> 按 sessionId + id 合并
  -> 当前会话渲染，其他会话显示角标
```

为兼容旧客户端，可继续发送旧 `permission` / `question` 事件；新客户端只消费 interaction 事件。

## 9. 本地 opencode 处理

### 9.1 权限

```text
opencode permission.asked
  -> InteractionManager.create()
  -> 写 pending_interactions
  -> 通知 Web

用户 approve
  -> pending -> submitting
  -> OpencodeClient.replyPermission()
  -> HTTP 2xx -> resolved
  -> 失败 -> failed / pending
```

v1/v2 差异继续封装在 `OpencodeClient`：

- v2：`POST /api/session/:sid/permission/:pid/reply`
- v1：`POST /session/:sid/permissions/:pid`

### 9.2 问题与表单

把 `QuestionPayload` 扩展为结构化模型：

```ts
interface QuestionField {
  key: string;
  type: 'text' | 'textarea' | 'select' | 'multiselect';
  title: string;
  required?: boolean;
  options?: { label: string; value: string }[];
}

interface QuestionPayload {
  questionId: string;
  text?: string;
  fields?: QuestionField[];
  options?: string[];
}
```

处理策略：

- v2 `form.created`：解析全部可见字段
- 有 form：渲染字段并通过 `/api/session/:sid/form/:id/reply` 提交
- 无 form / v1：保留文本输入，fallback 为新的用户消息
- 表单提交失败不能提前 resolve

## 10. 远端 Peer 处理

### 10.1 目标

远端 interaction 必须做到：

- A 侧可恢复
- B 侧只执行一次
- B 成功/失败可回传
- A 不会在 B 失败时错误显示成功

### 10.2 协议扩展

新增：

```text
interaction_reply
interaction_ack
```

`interaction_reply`：

```json
{
  "sessionId": "s-1",
  "interactionId": "int-1",
  "kind": "permission",
  "response": "once"
}
```

`interaction_ack`：

```json
{
  "sessionId": "s-1",
  "interactionId": "int-1",
  "ok": true
}
```

### 10.3 时序

```text
B opencode permission
  -> B InteractionManager(pending, source=local)
  -> B -> A interaction.created
  -> A InteractionManager(pending, source=peer)
  -> A Web 展示
  -> A respond
  -> A -> B interaction_reply
  -> B 校验 pending / 幂等
  -> B -> opencode reply
  -> B -> A interaction_ack(ok)
  -> A resolved
```

如果 B 回复失败：

- B 返回 `interaction_ack(ok=false, error)`
- A 进入 failed，可重试
- B 保持 pending

## 11. Web UI 设计

### 11.1 状态

```js
state.interactions = new Map(); // key: sessionId:interactionId
```

按会话派生：

```js
pendingBySession(sessionId)
```

不要再使用单个 `state.permission`。

### 11.2 渲染

- 侧边栏：每个会话显示待处理数量角标
- 页面标题：`(N) X · Agent 协作节点`
- 当前会话：按创建时间顺序展示 interaction 卡片
- 权限卡片：允许一次 / 始终允许 / 拒绝
- 问题卡片：文本、单选、多选、提交
- submitting：按钮禁用，显示提交中
- failed：显示错误和重试
- resolved：自动移除

### 11.3 刷新与重连

- `selectSession()` 读取会话详情中的 interactions
- WebSocket `interaction.snapshot` 覆盖或合并本地状态
- 同一 interactionId 以服务端状态为准
- 不重复渲染同一请求

## 12. 配置与运维

建议新增配置：

```json
{
  "interaction": {
    "timeoutSec": 1800,
    "autoRejectOnTimeout": false,
    "notifyOnPending": true
  }
}
```

说明：

- 超时后只标记 expired，默认不自动拒绝
- 开启 `autoRejectOnTimeout` 时才自动 reject
- 通知是 Web 侧行为，不影响服务端状态

指标与日志：

- `interaction_pending_total`
- `interaction_wait_seconds`
- `interaction_reply_failed_total`
- `interaction_remote_ack_seconds`
- 日志字段：`interactionId/sessionId/kind/status/attempts/peerId`

## 13. 兼容与迁移

- 旧 Web 客户端继续接收 `permission/question` 事件
- 旧 `/approve` `/answer` 接口保留
- 新 Web 客户端优先使用 interaction API
- 旧 Peer 没有 `interaction_ack` 时，A 可退化为乐观 resolved，但记录 `legacy` 告警
- 数据库迁移幂等，可在服务启动时自动执行
- 不建议一次性删除旧字段，先双写/双读再清理

## 14. 实施顺序

### P0：正确性与不丢状态

1. Interaction 状态机与持久化字段
2. 唯一约束与幂等
3. 修复 resolve 顺序，失败可重试
4. 刷新恢复 pending
5. Web per-session queue，支持多个请求

### P1：体验与表单

1. 选项/多字段表单渲染
2. 侧边栏角标、标题提醒
3. 提交中、失败重试
4. 全局待处理列表

### P2：远端可靠性

1. `interaction_reply` / `interaction_ack`
2. 远端超时、重试、失败回滚
3. 指标和告警

## 15. 验证方案

### 15.1 单元测试

- pending -> submitting -> resolved
- 回写失败后仍可重试
- 重复 opencode 事件只生成一条 interaction
- 超时进入 expired
- 多个 interaction 排序正确

### 15.2 API 测试

- 刷新后 `GET /api/sessions/:id` 返回 pending
- 重复 respond 幂等
- resolved 后 respond 返回 409
- 未授权请求返回 401

### 15.3 Web 端测试

- 当前会话显示审批
- 非当前会话显示角标
- 刷新后审批恢复
- 多个权限请求依次展示
- 问题选项可提交
- 提交失败显示重试

### 15.4 Peer 测试

- A 收到 B 的 permission
- A 回复，B 成功 ACK
- B 失败，A 进入 failed
- 重复 reply 不重复调用 opencode
- 断线重连后 pending 可恢复

## 16. 风险与待确认

1. opencode v1/v2 form 字段结构是否稳定
2. 超时后是否允许自动拒绝权限
3. 多个浏览器同时操作同一 interaction 的冲突策略
4. “始终允许”是否需要在 X 侧持久化策略
5. 当前单 authToken 模型下，是否需要按用户隔离 interaction

## 17. 结论

建议把改造重点放在 **SessionManager + PendingInteractionStore**，而不是继续在 Web 层叠加状态。

核心顺序：

```text
先统一 Interaction 模型和状态机
再补 API / WebSocket 快照
最后改 Web 渲染和远端 ACK
```

这样才能同时解决刷新丢失、多个请求覆盖、失败卡死和远端状态不一致问题。


## 18. 当前实现状态

### 已落地

- [x] `InteractionManager` 与 `pending/submitting/resolved/failed/expired` 状态
- [x] `pending_interactions` 扩展字段、唯一约束和迁移
- [x] `GET /api/interactions`
- [x] `POST /api/sessions/:id/interactions/:interactionId/respond`
- [x] `interaction.snapshot` 和 interaction WebSocket 事件
- [x] Web 端 per-session interaction 队列、刷新恢复、多个待处理
- [x] 先 `submitting` 后回写，失败保留 pending 并可重试
- [x] 会话 done/error/cancelled 时清理 interaction
- [x] 问题选项和基础字段渲染
- [x] 远端 `interaction_ack` 和 15s ACK 超时失败
- [x] 旧 `permission` / `question` 事件及旧 approve/answer 接口兼容

### 仍未完成

- [ ] 完整 v2 form 多字段后端提交（当前 `AnswerPayload` 仍以文本为主）
- [ ] `timeoutSec` / `autoRejectOnTimeout` 配置化
- [ ] interaction 指标：pending 数、等待时长、失败率、ACK 延迟
- [ ] 远端 ACK 自动重试（当前超时只标记 failed）
- [ ] 多管理员/多用户 interaction 隔离
- [ ] 浏览器 E2E 自动化测试（当前为后端与 API 回归）
