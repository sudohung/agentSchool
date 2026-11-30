# X Agent 远端 Turn 超时反杀优化设计

- 文档状态：评审稿
- 适用范围：Web 会话转发到 peer 执行的远端轮次
- 问题场景：已完成 turn 被迟到的 `remote turn timeout` 改判为失败
- 核心方案：RemoteTurn 显式状态机 + 进度事件续期 + 终态不可逆

## 1. 背景

线上会话出现：

- 远端 x-a 已经返回完整 `done`
- messages、turn_outputs、turn_output_parts 都已落库为 done
- 但上游 Web 会话节点在约 40 分钟后把同一个 turn 改成 error
- 前端显示「执行失败」，刷新后内容看起来不完整

代表会话：

```text
87025dcb-df9a-4b11-b02f-d526302c3792
web · peer x-a/oc-1
```

代表时间线：

```text
02:38:22  远端完成并返回 done
02:48:22  远端 inbound sessionIdleTtlMs（10 分钟）到期
02:48:24  idle error 到达上游，先 touchRemote 续期 30 分钟
03:18:24  remote turn timeout 触发，已完成的 turn 被改成 error
```

## 2. 结论

数据没有丢，问题是终态被迟到事件覆盖：

```text
done 已落库
  -> remoteOutbound 没有进入 terminal
  -> 迟到 error 仍能 touchRemote()
  -> 30 分钟滑动 timer 被重新武装
  -> onRemoteTimeout 没有终态保护
  -> turn/session 被改成 error
```

核心缺陷：

1. done 后 `remoteOutbound` 仍处于可续期状态
2. `touchRemote()` 对所有带 sessionId 的信封无条件续期
3. `onRemoteTimeout()` 只校验 turnId，没有校验终态
4. 远端 idle timeout 发送 turn error，语义不正确
5. 前端 done 不总是采用服务端权威全文

## 3. 设计原则

1. 一个 turn 只能有一个终态。
2. 终态之后，任何迟到事件都不能改变状态。
3. timeout 只对 running turn 有效。
4. 只有进度事件可以续期。
5. done 后保留 remote session 复用，但必须标记 terminal。
6. idle 清理不是 turn error。
7. 前端 done 必须能纠正 WS 丢失的尾部内容。

## 4. RemoteTurn 状态机

```ts
type RemoteTurnState = 'running' | 'done' | 'error' | 'cancelled';

interface RemoteTurn {
  turnId: string;
  state: RemoteTurnState;
  startedAt: number;
  lastProgressAt: number;
  terminalAt?: number;
  timer?: NodeJS.Timeout;
}
```

`RemoteOutbound` 改为持有当前 turn：

```ts
interface RemoteOutbound {
  peerId: string;
  agentId?: string;
  remoteSessionId: string;
  turn: RemoteTurn;
}
```

状态迁移：

```text
running -> done
running -> error
running -> cancelled
done/error/cancelled 不允许再回 running
```

## 5. 终态统一收敛

### 5.1 settle

```ts
settle(state: Exclude<RemoteTurnState, 'running'>): boolean {
  if (this.state !== 'running') return false;
  this.state = state;
  this.terminalAt = Date.now();
  clearTimeout(this.timer);
  this.timer = undefined;
  return true;
}
```

返回 false 表示：

- 已 done
- 已 error
- 已 cancelled
- 重复 terminal 事件应直接忽略

### 5.2 done

```ts
const first = remote.turn.settle('done');
if (!first) {
  log.debug('late done ignored after terminal');
  return;
}
```

行为：

- 清 timer
- 标记 done
- 写入最终文本
- 保留 remoteOutbound 供下一轮复用

### 5.3 error

```ts
const first = remote.turn.settle('error');
if (!first) {
  log.warn('late error ignored after terminal');
  return;
}
```

### 5.4 timeout

```ts
const first = remote.turn.settle('error');
if (!first) return;
```

timeout 不再具备覆盖已完成 turn 的能力。

## 6. 事件分类与续期

`handlePeerEnvelope` 入口不再无条件 `touchRemote()`。

| 事件 | 是否续期 | 说明 |
|---|---|---|
| chunk | 是 | 远端仍在输出 |
| chunk.batch | 是 | 远端仍在输出 |
| tool | 是 | 工具执行中 |
| question | 是 | 等待用户回答 |
| permission | 是 | 等待权限确认 |
| done | 否 | turn 终态 |
| error | 否 | turn 终态 |
| chunk_ack / prompt_ack / cancel_ack | 否 | 控制帧 |
| ping / pong | 否 | 心跳 |
| resume / session.close | 否 | 控制帧 |

建议：

```ts
const REMOTE_PROGRESS_EVENTS = new Set([
  'chunk',
  'chunk.batch',
  'tool',
  'question',
  'permission',
]);

private touchRemoteProgress(sessionId: string, type: MessageType): void {
  if (!REMOTE_PROGRESS_EVENTS.has(type)) return;
  const remote = this.remoteOutbound.get(sessionId);
  if (!remote || remote.turn.state !== 'running') return;
  remote.turn.touch();
}
```

## 7. timeout 双重校验

```ts
private onRemoteTimeout(sessionId: string, turnId: string): void {
  const remote = this.remoteOutbound.get(sessionId);
  if (!remote || remote.turn.turnId !== turnId) return;
  if (remote.turn.state !== 'running') return;

  const session = this.options.store.sessions.get(sessionId);
  if (session && isTerminal(session.status)) return;

  const turn = this.options.store.turns.get(turnId);
  if (turn && isTerminalTurn(turn.status)) return;

  if (!remote.turn.settle('error')) return;
  ...
}
```

任何一层发现已经终态，都不允许 timeout 继续执行。

## 8. 新 turn 复用 remote

done 后不删除 `remoteOutbound`，只保留 terminal 状态。

下一轮开始：

```ts
remote.turn = new RemoteTurn(nextTurnId, executionTimeoutMs);
remote.turn.arm();
```

如果 peer 或 agent 变化，才删除 remoteOutbound 并重新 `session.open`。

## 9. 远端 idle TTL 语义修正

当前远端 10 分钟 idle TTL 到期会发送：

```json
{
  "type": "error",
  "turnId": "legacy",
  "message": "session idle timeout"
}
```

这不是 turn error，不能参与 turn 终态判定，也不应该续期上游 timer。

推荐方案：

### 方案 A：静默清理

inbound turn 已 done 时，idle TTL 只：

- 释放 execution
- 释放 Lease
- 不发送 turn-level error

### 方案 B：session 级控制帧

新增 session 级消息：

```text
session.idle
session.expired
```

上游只清理远端会话资源，不修改已经 done 的 turn。

## 10. 前端 final text 修正

当前逻辑：

```js
if (!state.assistantText && message.data.text) {
  state.assistantText = message.data.text;
}
```

问题：

- WS 抖动丢尾部 chunk 后，本地文本非空
- done 到达也不会用服务端完整文本纠正

建议：

```js
const serverText = message.data?.text || '';
if (serverText && serverText.length >= state.assistantText.length) {
  state.assistantText = serverText;
}
```

如果服务端有 hash，可进一步校验。

## 11. WebSocket keepalive

当前服务端没有主动 ping/pong，nginx 约 64 秒 idle 会断开连接。

建议：

- 每 25 秒 `ws.ping()`
- `ws.on('pong')` 标记 alive
- 连续 2 个周期无 pong 则 `ws.terminate()`
- `stop()` 时清理 interval

这不是根因修复，但能减少 chunk 丢失和重连抖动。

## 12. 状态一致性

最终写入顺序：

```text
1. settle remote turn
2. finalize messages
3. finalize turn_outputs
4. update turn status
5. update session status
6. emit done/error
7. ack
```

所有 terminal 路径必须幂等：

- 重复 done 只 ack
- done 后 error 忽略
- done 后 timeout 忽略
- timeout 后迟到 done 不自动复活

## 13. 测试计划

### 13.1 远端 Turn

- done 后迟到 chunk 不重新续期
- done 后迟到 error 被忽略
- done 后 timeout 不触发
- timeout 只在 running 状态触发
- 重复 done 幂等
- 新 turn 复用 remote 时重新进入 running

### 13.2 idle TTL

- done 后 idle TTL 不影响 turn
- idle TTL 不发送 turn error
- idle TTL 不会续期上游 timer

### 13.3 前端

- WS 丢尾部 chunk 时，done 使用服务端全文纠正
- 用户上滑阅读时，done 不强制滚动到底部
- 错误事件不覆盖已完成内容

### 13.4 WebSocket

- 服务端 ping/pong 保活
- 无 pong 客户端被清理
- nginx 长连接不再 64 秒空闲断开

## 14. 实施顺序

1. 新增 RemoteTurn 状态机
2. runRemote 创建/重置 RemoteTurn
3. 移除入口无条件 touchRemote
4. 仅进度事件续期
5. done/error 使用 settle
6. timeout 增加 running + 终态校验
7. idle TTL 改为静默清理或 session 控制帧
8. 前端 done 使用服务端 final text
9. 增加服务端 WS ping/pong
10. 补全测试

## 15. 验收标准

1. done 后不会再出现 remote turn timeout。
2. timeout 不会覆盖 done/error/cancelled 状态。
3. 远端 idle TTL 不影响已完成 turn。
4. 前端完成后能使用服务端完整全文。
5. WS 长连接稳定，不再因空闲频繁重连。
6. turn/message/turn_outputs 三处终态一致。

## 16. 核心结论

```text
terminal 事件不可逆
timeout 只对 running 有效
只有进度事件可以续期
idle 清理不是 turn error
done 必须能纠正前端残缺内容
```

这样可以从根本上消除“完成后被超时反杀”的异常。
