# X Agent TurnOutput 物化与延迟清理设计

- 文档状态：评审稿
- 适用范围：`x` 会话消息、TurnRuntime、peer 执行链路、SQLite 持久化
- 目标：解决 assistant 最终短消息覆盖全轮长文本的问题
- 方案：`turn_output_parts` 事实表 + `turn_outputs` 物化表 + 复用现有持久化 worker 延迟清理

## 1. 背景

线上出现：

- 实时流式显示完整。
- 刷新后 assistant 内容变短。

已确认根因不是消息排序，而是最终写入时：

1. assistant 在首个文本 chunk 到达时创建 draft，持续累积长文本。
2. 本轮最后一条 assistant 消息 `finish=stop`，但只包含短收尾句。
3. `TurnRuntime.result()` 优先返回最后一条 message 的文本。
4. peer 执行端把短文本通过 `done` 发回上游。
5. 上游 `finalizeAssistantMessage()` 用短文本覆盖 draft 中已累积的长文本。
6. 刷新读取数据库，只剩短文本。

本质：

> turn 的最终回答被错误地建模为“最后一条 assistant message”，而实际应该是“本轮所有 assistant 输出的聚合结果”。

## 2. 设计目标

1. turn 最终文本由全轮输出聚合，不由最后一条 message 决定。
2. 流式写入与最终物化分离。
3. 最终文本只允许单调增长，不能被短文本回退。
4. peer 传输携带聚合结果和校验信息。
5. turn_output_parts 支持延迟清理，降低存储占用。
6. 复用现有持久化 worker 单线程异步清理，不新增线程，不阻塞主请求链路。
7. 所有 turn 关闭路径统一，不能残留 `running`。

## 3. 非目标

1. 不改变 Web 会话 API 的扁平 `messages` 字段。
2. 不改变 opencode v1/v2 协议本身。
3. 不引入跨节点强一致分布式事务。
4. 不在清理阶段删除 `turn_outputs` 最终事实。
5. 不要求所有历史数据立即重建 parts。

## 4. 数据模型

### 4.1 turn_output_parts

append/upsert 的事实表，记录每个 assistant part。

```sql
CREATE TABLE IF NOT EXISTS turn_output_parts (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  part_id TEXT NOT NULL,
  kind TEXT NOT NULL,              -- text / reasoning
  ordinal INTEGER NOT NULL,
  text TEXT,
  text_hash TEXT,
  status TEXT NOT NULL DEFAULT 'streaming',
  text_cleared_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(session_id, turn_id, message_id, part_id, kind)
);

CREATE INDEX IF NOT EXISTS idx_turn_output_parts_turn
ON turn_output_parts(session_id, turn_id, ordinal);

CREATE INDEX IF NOT EXISTS idx_turn_output_parts_cleanup
ON turn_output_parts(turn_id, text_cleared_at);
```

规则：

- 同一 `(turn_id, message_id, part_id, kind)` 只允许一个 part。
- 流式更新使用 upsert，保留最新完整 part 文本。
- `ordinal` 表示 part 首次出现顺序。
- `text_cleared_at` 非空表示正文已清理，但 part 元数据保留。
- part 文本清理后不能再次用于重建，但 `turn_outputs` 已保存最终事实。

### 4.2 turn_outputs

turn 级物化结果，最终事实来源。

```sql
CREATE TABLE IF NOT EXISTS turn_outputs (
  turn_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL,             -- streaming / done / error / cancelled / interrupted
  text TEXT NOT NULL DEFAULT '',
  reasoning TEXT,
  text_hash TEXT,
  part_count INTEGER NOT NULL DEFAULT 0,
  final_message_id TEXT,
  source_message_ids TEXT,          -- JSON array
  finalized_at INTEGER,
  parts_cleared_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_turn_outputs_session
ON turn_outputs(session_id, created_at);

CREATE INDEX IF NOT EXISTS idx_turn_outputs_cleanup
ON turn_outputs(status, finalized_at);
```

规则：

- `turn_outputs.text` 是 turn 的最终回答。
- finalize 后 `text` 不再缩短。
- `text_hash` 用于清理前一致性校验。
- `parts_cleared_at` 表示该 turn 的 parts 正文已经清理。
- `messages` 表中的 assistant 行是 projection，不是最终事实。

## 5. 写入链路

### 5.1 流式阶段

每个 text/reasoning part：

```text
provider event
  -> TurnRuntime.observePart()
  -> upsert turn_output_parts
  -> 更新内存 TurnOutput
  -> 更新 turn_outputs 的 streaming 文本
  -> 更新 messages projection
```

写库原则：

- `turn_output_parts` 以 part 为粒度 upsert。
- `turn_outputs.text` 由内存聚合结果覆盖，但必须满足：
  - 空 -> 有值
  - 新值长度 >= 旧值长度
  - 或显式 finalize 且 hash 校验通过
- `messages.content` 同样不允许缩短。

### 5.2 finalize 阶段

```text
finalize(turnId, outcome, aggregatedText)
  -> 校验 turn 未终态或幂等返回
  -> 选择最终文本：
       max(snapshotText, accumulatedText, finalMessageText)
  -> 更新 turn_outputs.text / status / finalized_at / text_hash
  -> 更新 messages projection
  -> 关闭 turn
```

禁止：

```ts
content = remoteText || draft.text
```

必须：

```ts
content = chooseLonger(remoteText, draft.text)
```

短文本不覆盖长文本，并记录告警：

```text
turn_finalize_shrunk
```

## 6. TurnRuntime 聚合

### 6.1 当前问题

`finalMessageId` 只是最后一条 assistant message，不等于整轮回答。

### 6.2 新规则

```ts
interface TurnOutput {
  text: string;
  reasoning: string;
  sourceMessageIds: string[];
  finalMessageId?: string;
}
```

聚合顺序：

1. 按 `messageId` 首次出现顺序。
2. 同 message 内按 `partId` 首次出现顺序。
3. 只拼接 `kind=text` 的 part。
4. reasoning 单独聚合，不进入正文。

最终文本选择：

```text
snapshotText：如果存在且完整，优先
accumulatedText：全轮所有 text part 聚合
finalMessageText：仅用于兜底/诊断
```

建议：

```ts
const text = pickMostComplete(snapshotText, accumulatedText, finalMessageText);
```

`finalMessageId` 仅写入 `source_message_ids` 和诊断字段，不再单独决定正文。

## 7. Peer 协议

`done` payload 增加可选校验字段：

```ts
interface DonePayload {
  sessionId: string;
  turnId: string;
  seq: number;
  text: string;
  textLength?: number;
  textHash?: string;
  partCount?: number;
  sourceMessageIds?: string[];
}
```

约束：

- `text` 必须是发送端聚合后的 turn 输出，不是最后一条 message 文本。
- 接收端必须做单调保护：
  - 本地 draft 更长：保留本地 draft。
  - 远端文本更长：使用远端文本。
  - hash 不一致或长度异常：记录 `peer_done_content_mismatch`，不要静默覆盖。
- peer 执行端和上游都使用同一套 `TurnOutput` 聚合规则。

## 8. Worker 单线程异步延迟清理

### 8.1 设计原则

- 不新增专项 cleanup 线程。
- 复用现有 `WorkerPersistence` 的单一 worker 线程。
- 不在主请求链路做清理。
- 不按 turn 启动任务。
- 在持久化 worker 的 tick 中按低频周期执行清理。
- 清理幂等，可重复执行。
- 清理失败不影响主服务。

### 8.2 清理条件

一个 turn 的 parts 允许清理，必须同时满足：

1. `turn_outputs.status` 是 `done/error/cancelled/interrupted`
2. `turn_outputs.finalized_at IS NOT NULL`
3. `now - finalized_at >= cleanupDelayMs`
4. `turn_outputs.parts_cleared_at IS NULL`
5. parts 中不存在 `status='streaming'`
6. `turn_outputs.text` 非空或允许空回答
7. `text_hash` 校验通过（推荐）
8. 不在 session 删除事务中

推荐默认值：

```text
cleanupIntervalMs = 60_000
cleanupDelayMs = 24h
cleanupBatchSize = 200
hardDeleteAfterMs = 7d
```

### 8.3 清理动作

不要直接删除 part 行，优先清空正文：

```sql
UPDATE turn_output_parts
SET text = NULL,
    text_cleared_at = ?
WHERE turn_id = ?
  AND text_cleared_at IS NULL;
```

然后：

```sql
UPDATE turn_outputs
SET parts_cleared_at = ?,
    updated_at = ?
WHERE turn_id = ?;
```

保留：

- `message_id`
- `part_id`
- `kind`
- `ordinal`
- `text_hash`
- `created_at/updated_at`
- `text_cleared_at`

这样仍可审计 part 结构和最终 hash。

### 8.4 延迟目的

延迟不是为了省一次查询，而是为了覆盖：

- 迟到 chunk
- 迟到 done
- peer 重连补发
- 刷新/重试
- 线上问题取证
- 内容 hash 复核

24h 是建议值，可配置。高风险环境可延长到 7d。

### 8.5 彻底删除

超过 `hardDeleteAfterMs` 且满足：

- `parts_cleared_at` 已设置
- `turn_outputs.text_hash` 存在
- session 未删除
- 无 pending replay

可物理删除 `turn_output_parts` 行。

如果保留审计要求，则只清正文，不物理删除。

### 8.6 Worker 实现

不新增 worker 文件。扩展现有：

```text
src/persistence/worker.ts
src/persistence/workerSource.ts
```

实现方式：

- `WorkerPersistence` 在 workerData 中增加 turn output cleanup 配置。
- worker 内使用现有 SQLite 连接执行清理。
- 每 `cleanupEveryTicks` 个 tick 执行一次清理，避免每 500ms 扫描。
- 使用 `cleaning` 标记保证单线程串行。
- 每批清理独立事务，提交后继续下一批。
- 错误通过现有 `parentPort` error 消息上报。

推荐 tick 换算：

```text
workerTickMs = 500
cleanupEveryTicks = 120
=> 每 60s 执行一次清理扫描
```

worker 主循环：

```text
every tick:
  if tick % cleanupEveryTicks === 0:
    if cleaning: skip
    cleaning = true
    select eligible turns limit batch
    for each turn:
      verify final status / finalized_at / hash
      update parts text = NULL
      update turn_outputs.parts_cleared_at
    commit
    cleaning = false
```

当 `transport.persistence.enabled=false`：

- 不启动 `WorkerPersistence`，因此不执行自动清理。
- `turn_output_parts` 保留，不影响正确性。
- 文档和配置需要明确这一取舍。

### 8.7 启动与关闭

- 复用 `WorkerPersistence` 启动时机，不额外增加启动线程。
- 服务停止时：
  - 现有 shutdown 流程先完成当前 flush/cleanup
  - 等待当前 batch 完成或超时退出
  - 不强制回滚已提交 batch
- worker 崩溃不影响主服务，下次启动继续扫描。

## 9. Turn 关闭统一入口

建议统一：

```ts
closeTurn(turnId, {
  outcome: 'done' | 'error' | 'cancelled' | 'interrupted',
  text?: string,
  error?: string,
})
```

覆盖路径：

- 正常完成
- execution timeout
- abort
- inbound cancel
- remote timeout
- session close
- peer close

职责：

- 更新 `turns.status/finished_at`
- 更新 `turn_outputs`
- 更新 `messages` projection
- 更新 session 状态
- 解锁 queue
- 幂等保护

这样 `cancelInbound` 不会只 `finishExecution(..., false)` 而留下 running turn。

## 10. 读取链路

`GET /api/sessions/:id` 继续返回 `messages`：

1. 优先使用 `messages` projection。
2. 如果 assistant projection 缺失，回退 `turn_outputs`。
3. `turn_outputs` 不直接暴露给现有 Web 客户端。
4. 刷新顺序继续使用 turn + role + seq 展示排序。

## 11. 迁移

### 11.1 新表

启动时 `ensureTurnOutputSchema()`：

- 创建 `turn_output_parts`
- 创建 `turn_outputs`
- 创建索引

### 11.2 历史数据

不强制重建历史 parts：

- 历史 assistant 消息继续从 `messages` 读取。
- 新 turn 开始写 `turn_output_parts`。
- 可选后台回填：
  - 为历史 turn 创建 `turn_outputs`
  - `text` 取 assistant message content
  - parts 为空，`parts_cleared_at` 标记为历史数据

### 11.3 双写期

上线初期：

- 保留现有 `messages` 写入。
- 新增 parts/turn_outputs 双写。
- finalize 仍以 `messages` 为 UI 主来源。
- 观察 hash 和长度校验日志。

稳定后：

- `turn_outputs` 成为最终事实。
- `messages` 变为 projection。

## 12. 配置

建议新增：

```ts
turnOutput: {
  enabled: true,
  materialize: true,
  cleanupEnabled: true,
  cleanupIntervalMs: 60_000,
  cleanupDelayMs: 24 * 60 * 60 * 1000,
  cleanupBatchSize: 200,
  hardDeleteAfterMs: 7 * 24 * 60 * 60 * 1000,
  verifyHashBeforeCleanup: true,
}
```

默认值：

- `enabled=true`
- `cleanupEnabled=true`
- 清理延迟 24h
- 批量 200
- 清理前校验 hash

## 13. 测试

### 13.1 TurnRuntime

- 多 assistant message + tool call，最后 stop 短文本。
- 最终结果必须是全轮聚合文本。
- snapshot 更完整时使用 snapshot。
- 空 final message 时回退聚合文本。

### 13.2 存储

- parts upsert 幂等。
- turn_outputs 不缩短。
- messages projection 不缩短。
- finalize 后 hash 稳定。

### 13.3 Peer

- peer done 携带短文本时，上游不覆盖长 draft。
- peer done 携带完整聚合文本时，正常覆盖。
- 长度/hash 不一致记录告警。

### 13.4 Worker

- running turn 不清理。
- finalize 未超过 delay 不清理。
- 超过 delay 后 parts.text 置空，元数据保留。
- hash 不一致 skip 并告警。
- 重复执行幂等。
- worker 停止不阻塞主服务。
- 复用现有单 worker，串行执行，不新增线程。

### 13.5 回归

- 刷新后内容完整。
- 实时和刷新一致。
- target 切换、peer 转发、超时、取消不受影响。

## 14. 风险与取舍

| 风险 | 对策 |
|---|---|
| parts 表增长 | 延迟清理 + 批量 |
| worker 与主进程写冲突 | WAL + busy_timeout + 现有单 worker |
| hash 校验成本 | batch + 仅清理时校验 |
| 历史数据不可回填 parts | 保留 messages 兼容读取 |
| 清理后无法重现问题 | 24h 延迟 + 元数据保留 |
| 多节点重复清理 | cleanup 条件幂等 + parts_cleared_at |
| peer 文本不一致 | 长度/hash 校验 + 告警 |

## 15. 验收标准

1. 多 assistant message 的 turn 最终文本不会只剩最后短句。
2. peer done 短文本不会覆盖上游长 draft。
3. 刷新后 assistant 内容完整。
4. finalize 后 content 不会缩短。
5. turn_output_parts 在延迟窗口内不清。
6. 超期后只清 text，保留 part 元数据。
7. 复用现有持久化 worker 单线程、异步、幂等，不新增线程。
8. turn 关闭后不残留 running。
9. 现有 target/peer/超时/取消测试无回归。

## 16. 实施顺序

1. 新增 schema 和 `TurnOutput` 聚合对象。
2. 修复 `TurnRuntime.result()` 与 `finalizeAssistantMessage()` 的短文本覆盖。
3. 双写 parts/turn_outputs。
4. 增加 peer done 校验字段。
5. 统一 `closeTurn`。
6. 扩展现有 WorkerPersistence 执行延迟清理。
7. 增加测试和 metrics。
8. 观察双写稳定性后切换读取源。
