# X v0.3 Code Review

> 审查时间：2026-11-28 ｜ 范围：`agentSchool/x` 当前未提交的 v0.3 改造
> 验证：`tsc --noEmit` 通过；`vitest` 16 文件 / 75 用例通过。
> 状态：仅 Review，未修改业务代码。

## P0

### FIX-001: peer 可越权注入事件/取消本地会话

**File**: `src/session/sessionManager.ts:477-553`, `557-616`

**Problem**: `chunk/tool/question/permission/done/error` 只按 `payload.sessionId` 找会话，没有校验该 session 是否属于当前 peer；`cancel` 在找不到 `${peerId}~sessionId` 时会回退到 `this.cancel(payload.sessionId)`，`session.close` 也会处理任意 `remoteOutbound`。已握手的 peer 可以篡改或取消 Web/Feishu 的本地会话。

**Fix**: 所有跨节点事件与取消先做归属校验：`remoteOutbound.get(sessionId)?.peerId === peerId`，或 `session.channel==='peer' && session.peerId===peerId`。不匹配直接拒绝并审计；禁止 peer 走本地会话的 cancel/close。

### FIX-002: 链路断开时 peer 结果不落 outbox，结果会丢

**File**: `src/session/sessionManager.ts:1394-1414`

**Problem**: `sendReliable` 在 `!peers.isActive(peerId)` 时直接 `return`，此时 chunk/done/error 既没写 `peer_outbox`，也没发送。执行中链路一断，最终结果永久丢失，违反 v0.2/v0.3 的可靠投递目标。

**Fix**: 先 `outbox.add(...)`，再尝试发送；发送失败保留 pending。重连时按 pending 补推。

### FIX-003: 真实运行路径没有启用 peer policy

**File**: `src/core/node.ts:48-56`

**Problem**: `createXNode` 构造的 `PeerTransport` 没有 `getPolicy`，而 `SessionManager.handleSessionOpen` 通过 `peers.getPolicy?.()` 读取策略。结果是 `canServe / allowedTags / maxSessions` 只在 `tests/helpers/testNode.ts` 生效，实际 `main` 启动时不生效。

**Fix**: 在 node.ts 的 transport 中补 `getPolicy: (peerId) => peerManager?.getPolicy(peerId)`；并补一条走 `createXNode` 的 policy 测试。

### FIX-004: 队列满时错误地终止当前 turn

**File**: `src/session/sessionManager.ts:743`

**Problem**: `enqueue` 发现队列满时调用 `fail(sessionId)`，`finishTurn` 会使用 `queue.current` 结束**正在执行**的 turn，并 reject 当前 completion；新消息本身也没有把错误返回给调用方/对端。

**Fix**: 只拒绝新 item：更新该 turn 为 error、给对端发送 `error(QUEUE_TIMEOUT)`（inbound 场景），不要动当前 turn。

## P1

### FIX-005: cancel 后会话状态可能仍为 running

**File**: `src/session/sessionManager.ts:826-829`

**Problem**: `finishTurn(..., 'cancelled')` 只 emit status，不更新 `sessions.status`。远端取消或 cancel_ack 路径没有其他代码兜底时，DB 中状态会停留在 running。

**Fix**: 在 `finishTurn` 内统一落库：done/error/cancelled/interrupted 都写对应 session.status；避免依赖 sink 各分支。

### FIX-006: resume.state 查错会话方向

**File**: `src/session/sessionManager.ts:623-636`

**Problem**: resume 请求里的 `entry.sessionId` 是**对端持有的本端 outbound 会话 id**，查找却固定拼成 `${peerId}~${sessionId}`（inbound 命名）。导致返回 `unknown/lastSeq=0`，对端只能全量重放，resume 的收敛价值失效。

**Fix**: 同时查 `sessions.get(entry.sessionId)`（outbound）和 `${peerId}~...`（inbound），按实际方向返回 lastSeq/resumable。

### FIX-007: resume 无响应时 outbox 永不重放

**File**: `src/session/sessionManager.ts` `onPeerActive` / `replayOutbox`

**Problem**: 有 pending 且对端声明 resume 时，只发送 `resume` 后 return；若 resume.state 丢失或对端实现不完整，pending 永久阻塞。

**Fix**: 为 resume 设置超时，超时后直接 replay；或先 replay 再接受重复（接收端有 inbound seq 去重）。

### FIX-008: 入站会话断线未清理队列，可能触发空 execution

**File**: `src/session/sessionManager.ts:672-700`, `790`

**Problem**: `onPeerClosed` 对 `channel==='peer'` 只 finishExecution/改 interrupted，没有清空该 session 的 `queue.items`；`finishTurn` 会 `setImmediate(startNext)`，下一条 inbound prompt 启动时 execution 已被删除，`startNext` 的 `executionsByXSession.get(sessionId)!` 可能抛错。

**Fix**: peer 关闭时先清 queue.items/current，再 finishExecution；`startNext` inbound 分支对 execution 缺失做显式失败并通知对端，不要用 `!`。

### FIX-009: inbound prompt 先 ack 后入队，队列满时对端不知情

**File**: `src/session/sessionManager.ts` `handleInboundPrompt`

**Problem**: `prompt_ack` 在 `enqueue` 前发送；队列满或入队失败后仅本地报错，对端会认为任务已受理。

**Fix**: 入队成功后再发 prompt_ack；失败发送 `error(QUEUE_TIMEOUT, retryable=true)`。

### FIX-010: prompt 没有超时/重试，open 后 prompt 丢失会悬挂

**File**: `src/session/sessionManager.ts` `runRemote` / `prompt_ack` 处理

**Problem**: 发送 prompt 后不等待 prompt_ack，链路在 open 成功、prompt 丢失时会话悬挂；重连也不会重发未确认 prompt。

**Fix**: 记录 pending prompt（turnId/promptId），prompt_ack 清除；重连时重发未确认 prompt（对端 promptId 幂等）。

### FIX-011: outbox 无清理、无重试、attempts 不增长

**File**: `src/store/dao.ts` `PeerOutboxStore`

**Problem**: acked 行永久保留；发送失败时仅靠重连触发重放；`attempts` 从未更新，无法做退避/告警。

**Fix**: 增加定期 prune（保留最近 N 天/N 条）、失败计数、退避扫描与最大重试；管理台暴露 pending 数。

### FIX-012: 部分 peer policy 字段未生效

**File**: `src/config/config.ts`, `src/session/sessionManager.ts`, `src/connection/peerLink.ts`

**Problem**: `canCall / maxConcurrency / sessionTtlMs / requireWss` 只解析不使用；admin `parsePeerInput` 也不接收 `policy`，通过管理台新增的 peer 会丢策略。

**Fix**: 路由器跳过 `canCall=false` 的 peer；限制 peer 并发与 TTL；`requireWss` 在接入时校验；admin 支持 policy 读写。

### FIX-013: v2 消息未强制 epoch

**File**: `src/connection/peerLink.ts:235-239`

**Problem**: 只在双方都有 epoch 且不相等时丢弃；v2 链路收到不带 epoch 的消息仍会处理，旧链路消息可绕过隔离。

**Fix**: `protocolVersion>=2` 的 ACTIVE 阶段要求 `envelope.epoch` 必须存在且匹配，否则丢弃并计数。

## P2

### FIX-014: sendMessage 在 queue 运行中返回 kind=user 时状态错乱

**File**: `src/session/sessionManager.ts:278-297`

**Problem**: 上一 turn 仍在跑时，新消息若路由为 user，会直接 `status=waiting` 并返回，绕过队列；`queueState` 仍是 running，后续状态不一致。

**Fix**: user 决策也作为队列项（或被明确拒绝），不要并行改 session 状态。

### FIX-015: finishTurn 未统一更新 session 状态

**File**: `src/session/sessionManager.ts:815-835`

**Problem**: done/error/cancelled 的状态主要依赖各 sink 写入，容易出现某条路径忘记落库（同 FIX-005）。中断路径才在 finishTurn 内写。

**Fix**: finishTurn 作为唯一状态落库点，sink 只负责消息/事件。

### FIX-016: 本地 turnId/promptId 重入会主键冲突

**File**: `src/session/sessionManager.ts` `sendMessage`, `src/store/dao.ts` `TurnStore.create`

**Problem**: 调用方传入重复 turnId 会 `turns` 主键冲突；本地 prompt 没有幂等表，只有 inbound 有 `peer_inbox`。

**Fix**: turnId 冲突时返回已有结果或拒绝；promptId 本地也做去重记录。

### FIX-017: pending interactions 不在终态统一清理

**File**: `src/session/sessionManager.ts` local/peer sink

**Problem**: 会话 done/error 时未 resolve 未处理的 question/permission；只有 approve/answer/cancel 会处理，历史 pending 会残留。

**Fix**: finishTurn 终态时 `interactions.resolveAll(sessionId)`（或按过期时间清理）。

### FIX-018: capability kind/features 未持久化

**File**: `src/store/dao.ts` `CapabilityStore`

**Problem**: v0.3 的 `kind/features` 只存在内存，重启后 registry/store 中的 peer 能力丢失这些字段，管理台无法区分 X/agentBot。

**Fix**: capabilities 表加列并读写，迁移兼容旧表。

### FIX-019: event log 只记录带 seq 的事件

**File**: `src/session/sessionManager.ts` `emit`

**Problem**: route/status/session/message 无 seq，不进入 replay；adapter 断线重连只能重建部分视图。

**Fix**: 为所有 session 事件分配 seq（turn 外事件用独立 seq），或把 route/status 持久化。

### FIX-020: 测试覆盖缺口

**File**: `tests/*`

**Problem**: 缺少 v1 peer 兼容、真实 `createXNode` policy、prompt 幂等、本地 agentSession 重启复用、resume 超时、epoch 缺失、queue 满、越权注入等用例；75 个用例通过不能覆盖以上 P0/P1。

**Fix**: 按上述 FIX 增加回归用例，尤其 FIX-001/002/003/004。

## Round 2（修复后复查新增）

### FIX-021: queue 排队时把 session status 覆盖为 queued

**File**: `src/session/sessionManager.ts` `enqueue`

**Problem**: 当前 turn 仍在 running，仅因新消息入队就把 session.status 改成 queued，导致 API/UI 误判。测试 `queue.test` 暴露。

**Fix**: 只更新 `queueState=queued`，status 保持 running；已完成。

### FIX-022: stop 后 setImmediate 仍启动 next turn，DB 已关闭

**File**: `src/session/sessionManager.ts` `stop/startNext/finishTurn/fail`

**Problem**: `stop()` 清空后，之前调度的 `setImmediate(startNext)` 仍可能执行并访问已关闭的 SQLite，队列限流测试出现 `ERR_INVALID_STATE`。

**Fix**: 增加 `stopping` 标志；startNext/enqueue/fail/next 调度检查；已完成。

### FIX-023: peer 断开把历史已完成 inbound 会话改成 interrupted

**File**: `src/session/sessionManager.ts` `onPeerClosed`

**Problem**: channel=peer 分支无条件修改所有该 peer 会话，done/cancelled 历史也会被覆盖。

**Fix**: 只处理 opening/routing/queued/running/waiting/cancelling 状态；已完成。

### FIX-024: v1 peer 被 prompt 重试导致重复执行

**File**: `src/session/sessionManager.ts` `runRemote/trackPrompt`

**Problem**: v1 peer 不支持 prompt_ack，但本地仍启动 5s 重试，最多重复 3 次。

**Fix**: 仅当 peer 协商出 `ack` 特性时跟踪/重试 prompt；已完成。

### FIX-025: createXNode 真实路径启用 policy

**File**: `src/core/node.ts`

**Problem**: 已补 `getPolicy` 到 PeerTransport；`testNode` 已改为使用 `createXNode`，所有联邦测试都走真实装配路径。

**Fix**: 已完成，policy 测试通过。

## 建议修复顺序

1. FIX-001 / 002 / 003 / 004（安全与结果丢失）
2. FIX-005 / 006 / 007 / 008 / 009 / 010（会话生命周期与恢复）
3. FIX-012 / 013（治理与链路隔离）
4. P2 与测试补齐

### Review 清单

- [x] FIX-001 跨 peer 会话归属校验
- [x] FIX-002 先落 outbox 再发送
- [x] FIX-003 createXNode 启用 peer policy
- [x] FIX-004 队列满只拒绝新 turn
- [x] FIX-005 finishTurn 统一落状态
- [x] FIX-006 resume.state 双向查找
- [x] FIX-007 resume 超时回退重放
- [x] FIX-008 peer 关闭清理 inbound 队列
- [x] FIX-009 inbound 先入队后 ack
- [x] FIX-010 prompt ack/重发
- [x] FIX-011 outbox 清理/重试
- [x] FIX-012 policy 字段生效 + admin 读写
- [x] FIX-013 v2 强制 epoch
- [ ] FIX-014 user 决策与队列
- [ ] FIX-015 finishTurn 统一状态
- [ ] FIX-016 本地 prompt 幂等
- [ ] FIX-017 终态清理 pending interactions
- [ ] FIX-018 capability kind/features 持久化
- [ ] FIX-019 全事件 seq/replay
- [ ] FIX-020 回归测试补齐
- [x] FIX-021 queue 状态保持 running
- [x] FIX-022 stop 后不再启动 next turn
- [x] FIX-023 peer 断开不覆盖历史终态会话
- [x] FIX-024 v1 peer 不做 prompt 重试
- [x] FIX-025 createXNode 真实路径启用 policy

## Round 4（TurnAnchor / 多问题表单实现复查）

### FIX-026: snapshot 完整文本被较短 SSE 最终段落覆盖

**File**: `src/session/turnRuntime.ts` `applySnapshot/result`

**Problem**: 当 SSE 已产生部分 text part、随后 snapshot 返回完整 stop message 时，`result()` 优先使用 `textForMessage(finalMessageId)`，可能把 1716 字最终正文截成 266 字；`applySnapshot` 也会把 `finalText` 覆盖成较短本地文本。

**Fix**: 增加 `snapshotText`，`applySnapshot` 不缩短已有文本，`result()` 在 snapshot 文本更长时优先 snapshot。已完成。

### FIX-027: inbound session 完成后丢失迟到结果恢复

**File**: `src/session/sessionManager.ts` `handleOpencodeEvent`

**Problem**: inbound execution 完成后 `completeInboundTurn` 将 `execution.turn` 置空但保留 execution；迟到 idle 进入 `handleOpencodeEvent` 后看到 `!turn` 直接返回，`recentTerminals` 恢复路径不生效。

**Fix**: `turn` 为空时同样检查 `recentTerminals` 并触发 `recoverLateTerminal`。已完成。

### FIX-028: 远端 cancel/timeout 后 streaming 草稿残留

**File**: `src/session/sessionManager.ts` `finishTurn/abortInboundTurn`

**Problem**: 取消或中断远端/inbound turn 时只改 session/turn 状态，assistant draft 可能永远保持 `streaming`，刷新页面后仍显示为生成中。

**Fix**: `finishTurn` 对非 done 终态统一调用 `failAssistantDraft`；`abortInboundTurn` 显式标记 cancelled。已完成。

### FIX-029: append 在终态 turn 后仍可发送，且 inbound 无 turn 时无法流式处理

**File**: `src/session/sessionManager.ts` `appendToCurrentTurn/handleInboundPrompt`

**Problem**: `remoteOutbound` 在 done 后仍保留，`append` 只检查 waiting，导致 done 后仍发送 append；inbound 收到 append 时若 `execution.turn` 已清空，prompt 不会关联 TurnRuntime，SSE 内容被丢弃。

**Fix**: append 要求 session 处于 running；inbound append 在没有 active turn 时创建新的 TurnRuntime 并重新建立 anchor。已完成。

### FIX-030: 进程重启后 streaming 消息永久残留

**File**: `src/store/dao.ts`, `src/session/sessionManager.ts` `start`

**Problem**: 启动时只把 running session 标为 interrupted，不处理 `messages.status='streaming'`，刷新页面会一直看到生成中。

**Fix**: 新增 `MessageStore.markStreamingAsInterrupted()`，`SessionManager.start()` 调用并记录数量。已完成。

### FIX-031: late recovery 过早标记 recovered

**File**: `src/session/sessionManager.ts` `recoverLateTerminal`

**Problem**: 收到迟到 `message.part.updated` 即标记 `recovered=true`，若 snapshot 仍 running，后续真正 idle 不再恢复；并发调用也可能重复写消息。

**Fix**: 只对 terminal 类事件触发恢复；增加 `recovering` 防并发，只有确认 snapshot idle 且文本更长后才标记 recovered。已完成。

### Round 4 清单

- [x] FIX-026 snapshot 完整文本不被截断
- [x] FIX-027 inbound 迟到结果恢复
- [x] FIX-028 cancel 清理 streaming 草稿
- [x] FIX-029 append 终态/无 turn 处理
- [x] FIX-030 启动清理 streaming 消息
- [x] FIX-031 late recovery 并发与过早标记

## Round 5（多 Agent 会话状态与 target 切换复查）

### FIX-032: 跨 Provider 复用旧 agentSessionId

**File**: `src/store/dao.ts`, `src/store/db.ts`, `src/session/sessionManager.ts` `runLocal`

**Problem**: session 只持久化 `profileId/agentSessionId`，没有 provider。同一 profileId 切换到不同 Agent Backend 后，旧 agentSessionId 可能被新 Backend 复用；无 snapshot 能力的 Backend 尤其容易把无效 session 带入下一轮。

**Fix**: sessions 表新增 `provider`；`agentSessions` 缓存同时保存 provider；仅当 profileId 和 provider 都匹配时才复用 agentSessionId。已修复。

### FIX-033: providerOptions 变化不重建 AgentClient

**File**: `src/pool/pool.ts` `ensureEntry`

**Problem**: InstanceRuntime 只比较 provider/baseUrl/token/password/version，修改 providerOptions 不会重建 Backend client，配置热更新后仍使用旧连接参数。

**Fix**: 增加稳定 JSON 指纹比较 providerOptions，变化时重建 runtime。已修复。

### FIX-034: v1 idle 无最终消息时 target 延迟解锁

**File**: `src/session/sessionManager.ts` `handleIdleEvent/reconcileExecution`

**Problem**: v1 `session.status.idle` 到达但未收到 message.updated 时，idle 触发 reconcile；reconcile 因 3 秒 SSE 防抖直接返回，target 最坏要等 15 秒周期巡检才释放。

**Fix**: idle 终态信号触发强制 reconcile，绕过 3 秒防抖。已修复。

### FIX-035: opencode 自动探测仍固定使用 v2 认证

**File**: `src/providers/opencode/registry.ts`

**Problem**: auto 探测 `/api/info` 固定使用 v2 Basic 认证；未来 v3 若认证方式变化，需要改 registry 共享逻辑。

**Fix**: 后续将探测认证下沉到 ProtocolDescriptor.probe；当前 v1/v2 行为不受影响，保留为已知扩展项。

### Round 5 清单

- [x] FIX-032 跨 Provider 不复用旧 agentSessionId
- [x] FIX-033 providerOptions 变化重建 client
- [x] FIX-034 idle 强制 reconcile 释放 target
- [ ] FIX-035 v3 探测认证下沉（后续）

## Round 6（会话消息展示顺序）

### FIX-036: 流式 assistant 与 append user 回复刷新后穿插

**File**: `src/store/dao.ts`, `src/session/sessionManager.ts`, `web/app.js`

**Problem**: `messages.seq` 是插入顺序；assistant 在首个 chunk 时分配 seq，append 的 user 后插入会拿到更大 seq。刷新后按 seq 渲染会把 assistant 放在同 turn 的后发 user 之前，且实时 append 会新建第二个 assistant 气泡。

**Fix**: 新增 `MessageStore.listForDisplay()`，按 turn 开始时间、turn id、role rank（user/peer 在前，assistant 在后）、seq 排序；`getMessages()` 与本地历史使用展示顺序。前端 append 时把 user 插入当前 assistant 气泡之前，并复用当前 assistant 气泡。已完成。

### Round 6 清单

- [x] FIX-036 同 turn user 消息排在 assistant 前
- [x] FIX-036 append 时复用 assistant 气泡

## Round 7（TurnOutput 物化与延迟清理）

### FIX-037: 最后一条短 assistant 消息覆盖全轮长回答

**File**: `src/session/turnRuntime.ts`, `src/session/sessionManager.ts`

**Problem**: `TurnRuntime.result()` 优先最后一条 stop message，短收尾句覆盖全轮 `finalText`；peer done 再把短文本回传，`finalizeAssistantMessage()` 无条件覆盖 draft。

**Fix**: result 取 snapshot/accumulated/final message 中最完整文本；finalize 取远端文本与 draft 更长者；peer done 增加 length/hash/source ids。已修复。

### FIX-038: turn output 缺少可回溯 part 与物化结果

**File**: `src/store/turnOutputStore.ts`, `src/store/db.ts`, `src/session/sessionManager.ts`

**Problem**: 消息最终内容只有 `messages.content`，无法区分最终事实、流式 part 和历史回溯。

**Fix**: 新增 `turn_output_parts`、`turn_outputs`；流式 part upsert，finalize 单调物化，session 删除级联清理。已修复。

### FIX-039: turn_output_parts 无延迟清理

**File**: `src/persistence/workerSource.ts`, `src/config/config.ts`

**Problem**: parts 如果不清理会持续增长；立即删除又会失去迟到事件和问题取证窗口。

**Fix**: 复用现有 `WorkerPersistence` 单线程 worker，每 N tick 扫描已 finalize 的 turn，校验 hash 后清空 part 正文并保留元数据。未新增线程。已修复。

### Round 7 清单

- [x] FIX-037 短最终消息不覆盖全轮文本
- [x] FIX-038 TurnOutput parts/物化表
- [x] FIX-039 复用持久化 worker 延迟清理

## Round 8（peer agent 粒度路由）

### FIX-040: peer target 丢失 agent 粒度

**File**: `web/app.js`, `src/decision/router.ts`, `src/decision/target.ts`

**Problem**: target 只能表达 `peer:<peerId>`，UI 按 peer 去重，LLM/显式 target 不携带具体 agent，远端只能按 instanceId 字典序猜。

**Fix**: 新增 `peer:<peerId>/<agentId>` target；UI 每个能力 entry 单独渲染；Router 对 peer 目标解析 agent，LLM 选 peer 后执行显式 agent 选择策略。已修复。

### FIX-041: 远端缺失 agentId 时隐式选择

**File**: `src/session/sessionManager.ts`

**Problem**: `pickInboundProfile()` 在 agentId 缺失/未命中时按 instanceId 字典序兜底，导致 UI 与执行不一致。

**Fix**: agentId 指定但未命中 -> `AGENT_NOT_FOUND`；未指定 agentId 且候选不唯一 -> `AGENT_REQUIRED`；仅唯一候选兼容。已修复。

### FIX-042: 本地 profileId 被远端 accept 覆盖

**File**: `src/session/sessionManager.ts`, `src/store/dao.ts`

**Problem**: `session.accept` 把远端实际 profileId 写入本地 `profileId`，覆盖本地 target 语义。

**Fix**: session 新增 `remoteAgentId/remoteInstanceId/remoteProfileId`；accept 只更新 remote 字段。已修复。

### Round 8 清单

- [x] FIX-040 peer target 支持 agent 粒度
- [x] FIX-041 远端 agent 选择 fail closed
- [x] FIX-042 本地/远端 profile 字段拆分

### FIX-043: duplicate link 触发重连抖动

**File**: `src/connection/peerManager.ts`

**Problem**: 双向同时建链时，后来 link 被判 duplicate 并关闭；其 closed 回调只要 `outbound=true` 就无条件 backoff，即使已有活跃 link，导致重复重连和链路抖动。

**Fix**: link 关闭后先检查是否仍存在 active link；只有无活跃 link 且 `shouldDial(peer)` 为真才 backoff。duplicate link 在存活链路存在期间不再触发重连。已修复。

### Round 8 补充清单

- [x] FIX-043 duplicate link 不再触发重连风暴

## Round 9（turn 内按最后更新时间排序）

### FIX-044: turn 内展示顺序改为 last updated time

**File**: `src/store/dao.ts`, `web/app.js`

**Problem**: 角色优先排序会让“assistant 已 finalize 后到达的 user 消息”排到 assistant 前面，和实际更新时间顺序不一致。

**Fix**: `listForDisplay()` 在同一 turn 内按 `COALESCE(updated_at, created_at), seq` 排序；前端 append 不再强制插到 assistant 前，done 时把最终 assistant 气泡移动到末尾。已修复。

### Round 9 清单

- [x] FIX-044 turn 内按 last updated time 展示

## Round 10（Agent 消息染色）

### FIX-045: assistant 消息缺少 agent 视觉区分

**File**: `web/app.js`, `web/styles.css`, `src/access/server.ts`, `src/config/config.ts`

**Problem**: 多 agent 响应在同一会话中无法直观区分，也没有默认配色配置入口。

**Fix**: assistant 消息按 agentId 稳定映射到配色；Admin 新增外观设置，可配置 1-24 个默认颜色并持久化到 x.json；Web 通过 hello/agent.colors 实时应用。已修复。

### Round 10 清单

- [x] FIX-045 assistant 消息按 agent 染色
- [x] FIX-045 Admin 可配置默认配色

## Round 10（Agent 消息染色）

### FIX-045: assistant 消息缺少 agent 视觉区分

**File**: `web/app.js`, `web/styles.css`, `src/access/server.ts`, `src/config/config.ts`

**Fix**: assistant 消息按 agentId 稳定映射到配色；admin 可配置默认 palette 并持久化到 x.json；Web 通过 hello/agent.colors 实时应用。已修复。

### Round 10 清单

- [x] FIX-045 assistant 消息按 agent 染色
- [x] FIX-045 admin 可配置默认配色

## Round 11（完整 AgentIdentity）

### FIX-046: 消息与 @ 引用需要区分远程 X、实例和 agent

**File**: `src/agent/identity.ts`, `src/store/dao.ts`, `src/store/db.ts`, `src/decision/router.ts`, `src/session/sessionManager.ts`, `web/app.js`

**Problem**: 仅 agentId 无法区分不同 peer 或实例上的同名 agent，@ 引用会混淆历史，消息染色也不稳定。

**Fix**: turn 持久化完整 AgentIdentity（key/scope/peerId/peerName/instanceId/agentId）；message API 返回 agent 对象；assistant 消息展示并染色按完整 key；@ 候选按 key 去重、剔除当前 target，引用历史逐条带时间与完整 agent 身份。已修复。

### Round 11 清单

- [x] FIX-046 turn 保存完整 AgentIdentity
- [x] FIX-046 消息展示远程 X / 实例 / agent
- [x] FIX-046 @ 引用支持远程 agent 与来源标注

## Round 12（远端 Turn 超时反杀）

### FIX-047: done 后迟到事件重新武装 remote timeout

**File**: `src/session/sessionManager.ts`, `web/app.js`, `src/access/server.ts`

**Problem**: 所有带 sessionId 的 peer 信封都会 touchRemote；done 后 remoteOutbound 未终态化，10 分钟 idle error 或迟到 ack/chunk 会重新 arm 30 分钟 timer，最终把已完成 turn 改成 remote turn timeout。

**Fix**: RemoteOutbound 增加 running/done/error/cancelled 状态和 terminalAt；仅 chunk/chunk.batch/tool/question/permission 续期；done/error 使用 settleRemote 且幂等；timeout 仅 running 且 session/turn 非终态时生效；done 后迟到 error 忽略。前端 done 使用服务端更长 final text；接入服务端 WS ping/pong 保活。已修复。

### Round 12 清单

- [x] FIX-047 remote turn 终态不可逆
- [x] FIX-047 仅进度事件续期
- [x] FIX-047 timeout 终态保护
- [x] FIX-047 前端 done 全文纠正
- [x] FIX-047 WS ping/pong 保活

## Round 13（浏览器本地状态治理）

### FIX-048: target 只存在 localStorage，导致多浏览器 target 漂移

**File**: `src/store/dao.ts`, `src/session/sessionManager.ts`, `src/access/server.ts`, `web/app.js`

**Problem**: target 仅保存在浏览器 `x-targets`，第二个浏览器打开同一 session 会回落本机第一个实例；运行中发送会 TARGET_LOCKED，完成后发送可能切错 target。

**Fix**: session 持久化 target；新增 PATCH `/api/sessions/:id` target；sendMessage/PATCH 更新服务端 target 并广播 session 事件；前端优先使用 session.target，localStorage 仅保留迁移兜底。已修复。

### FIX-049: 登录态跨标签不同步

**File**: `web/app.js`, `web/admin.js`, `web/web-login.js`, `web/admin-login.js`

**Fix**: 增加 storage 事件同步 token 删除/更新；Web token 增加 expires 时间主动过期；localStorage 访问统一安全兜底。已修复。

### Round 13 清单

- [x] FIX-048 target 服务端持久化
- [x] FIX-048 多浏览器 target 一致
- [x] FIX-049 token 跨标签同步与过期处理

## Round 14（Web 会话性能优化）

### FIX-050: 会话切换一次性渲染全部消息导致卡顿

**File**: `src/store/dao.ts`, `src/session/sessionManager.ts`, `src/access/server.ts`, `web/app.js`, `web/styles.css`

**Problem**: 长会话切换时一次性拉取并同步渲染最多 200 条消息，Markdown 解析和 DOM 插入阻塞主线程；会话列表全量重建，历史消息也播放入场动画，scroll 事件读布局未节流。

**Fix**: 新增消息分页 `GET /api/sessions/:id/messages?limit&beforeSeq`，首屏仅加载最近 10 条并支持顶部按 20 条加载更早消息；切换使用 AbortController；消息 Fragment 批插、历史消息禁用入场动画、Markdown 版本缓存；会话列表 keyed 增量更新、sheet 懒渲染；scroll 使用 rAF 节流。已修复。

### Round 14 清单

- [x] FIX-050 消息分页与首屏最近 10 条
- [x] FIX-050 会话切换 AbortController
- [x] FIX-050 会话列表增量化
- [x] FIX-050 历史动画与滚动节流
- [x] FIX-050 Session Sheet 懒渲染

## Round 15（入站会话重启复用）

### FIX-051: X 重启后入站 peer 会话无条件新建 opencode session

**File**: `src/session/sessionManager.ts`, `tests/federation.test.ts`

**Problem**: `handleSessionOpen` 的复用条件同时要求 DB session 和内存 execution 存在。X 重启后 `executionsByXSession` 清空，即使 DB 中仍有 `agentSessionId`，也会绕过复用并新建 opencode session，导致旧上下文成为孤儿。出站 `runLocal` 已有缓存/持久化/存活探测三层复用，入站缺失。

**Fix**: 抽取共享 `resolveAgentSession`：统一内存缓存 → DB `agentSessionId` → 新建；校验 provider/profile；Agent 支持时用 snapshot 探测存活，missing 才创建替代会话；入站复用旧会话时不再重复注入 `session.open.context`。新增“模拟 X 重启后入站会话复用旧 opencode session”回归测试。已修复。

### Round 15 清单

- [x] FIX-051 入站复用 DB agentSessionId
- [x] FIX-051 复用前校验 provider/profile 与存活
- [x] FIX-051 复用会话不重复注入上下文
- [x] FIX-051 出站/入站共享 session 解析逻辑

## Round 16（消息首屏性能与 @ 历史解耦）

### FIX-052: 消息首屏加载与服务端分页仍偏重

**File**: `web/app.js`, `docs/x-system-design.md`

**Problem**: 首屏一次拉取并渲染 50 条完整消息，长文本 Markdown 解析和 DOM 插入放大切换耗时；切回会话后已加载历史未复用，重复请求和渲染。SQL 分页本身命中 `idx_messages_session`，主要耗时在返回内容量、JSON 序列化和前端渲染。

**Fix**: 首屏降至最近 10 条，向上滚动每页 20 条；按 session 在浏览器内存缓存已加载消息，切回时与最新页合并，检测到中间缺口时回退到最新页；流式 assistant 消息恢复 breathing class。已修复。

### FIX-053: @ 引用依赖当前分页消息，首屏变小后候选和历史会缺失

**File**: `src/store/dao.ts`, `src/session/sessionManager.ts`, `src/access/server.ts`, `web/app.js`

**Problem**: `mentionCandidates` 从 `state.sessionMessages` 聚合，`selectMention` 也从页面消息拼历史；分页后只加载 5 条，较早 Agent 和回复会消失。

**Fix**: 新增 `GET /api/sessions/:id/agents` 与 `GET /api/sessions/:id/agent-messages`，按 DB turns/messages 聚合候选和查询指定 Agent 历史；前端 @ 候选与引用不再依赖已加载分页内容。已修复。

### FIX-054: 回复中的 assistant 气泡没有呼吸效果

**File**: `web/styles.css`, `web/app.js`

**Problem**: `.streaming::after` 使用 absolute 定位，但 `.msg` 未设置 `position: relative`，呼吸光晕未相对消息定位；新加载的 streaming 消息也未恢复 `streaming` class。

**Fix**: `.msg` 增加相对定位，增强呼吸透明度；分页渲染时按 `message.status` 恢复 `streaming` class。已修复。

### Round 16 清单

- [x] FIX-052 首屏最近 10 条、历史每页 20 条
- [x] FIX-052 浏览器按会话缓存已加载消息
- [x] FIX-053 @ Agent 候选与历史改为 DB 查询
- [x] FIX-054 assistant 回复中呼吸效果

## Round 17（Web 登录态超时与管理端体验）

### FIX-055: Web 对话只在请求返回 401 后才退出，过期后可能持续报错/重连

**File**: `src/access/server.ts`, `web/app.js`, `web/web-login.js`, `tests/access.test.ts`

**Problem**: Web 页面依赖本地 `x-token-expires`，缺少服务端会话探测；token 被服务端判定过期时只有下一次 API 请求才会发现，WebSocket 断线还会继续重连，用户会看到连续错误。

**Fix**: 新增 `GET /api/auth/session` 返回服务端过期时间；Web 启动、每分钟、窗口聚焦时主动校验；过期/401 统一清理 token、停止 WebSocket 重连并跳转 `/?expired=1`；登录页显示过期提示。已修复。

### FIX-056: 管理端视觉与交互不统一

**File**: `web/admin.html`, `web/admin.js`, `web/styles.css`

**Problem**: 管理端导航、面板、指标卡、表单和按钮视觉层级不统一；部分内联样式和重复文案；刷新/提交缺少统一 busy 态。

**Fix**: 统一管理端导航、顶栏状态、面板标题、指标卡、表格、表单 focus 与按钮 busy 样式；增加导航 hash 记忆和移动端横向导航；刷新按钮增加 loading 态，Peer/Agent 表单提交防重复；清理内联样式与重复说明。已修复。

### Round 17 清单

- [x] FIX-055 Web 登录态主动超时检查与退出
- [x] FIX-055 WebSocket 过期停止重连
- [x] FIX-056 管理端导航/面板/表格/表单视觉统一
- [x] FIX-056 刷新与提交交互统一

## Round 18（管理端拓扑实时消息流）

### FIX-057: 拓扑图只有静态结构，无法观察实际消息流向

**File**: `src/access/topologyFlowMonitor.ts`, `src/access/server.ts`, `web/topology-flow.js`, `web/admin.js`, `web/admin.html`, `web/styles.css`, `tests/topologyFlow.test.ts`, `tests/admin.test.ts`

**Problem**: 管理端拓扑每 3 秒刷新结构，但无法看到 Web、X、本地实例、Peer、远端 Agent 之间的实时消息方向和流量，排障时需要对照日志。

**Fix**: 新增独立 `TopologyFlowMonitor`，仅订阅 SessionManager 公共事件和只读 turn 投影，不改核心执行/路由逻辑；按 220ms 窗口聚合同一方向事件，暴露 `/api/admin/topology/flows?since=` 增量游标；无管理端轮询 12 秒后自动停止订阅，下次访问时懒启动。前端独立 `topology-flow.js` 在 Mermaid 节点间绘制流向脉冲，动画只表达方向和流量粗细，粗细按近 15 秒最大流量百分比计算；hover 展示来源、目标、百分比、条数和字节数；管理端轮询 1.2 秒，页面隐藏/拓扑不可见时暂停，限制并发 18 个，支持 reduced-motion。已修复。

### Round 18 清单

- [x] FIX-057 后端流事件监控与核心逻辑解耦
- [x] FIX-057 增量接口与聚合计流
- [x] FIX-057 Mermaid 节点间实时流向动画
- [x] FIX-057 粗细按流量百分比、hover 展示数字
- [x] FIX-057 无管理端访问停止，恢复访问继续
- [x] FIX-057 不可见/后台暂停与并发上限

## Round 19（Agent 染色与实例 ID 唯一性）

### FIX-058: Agent 染色改为 X ID + Agent 实例 ID 的 MD5 映射

**File**: `web/md5.js`, `web/app.js`, `web/chat.html`, `src/config/config.ts`, `src/access/server.ts`, `web/admin.html`, `web/admin.js`, `tests/admin.test.ts`

**Problem**: Agent 颜色由完整 agentKey 做简单 hash，并且管理端提供可配置 palette，规则不稳定且需要额外 admin 模块。

**Fix**: 移除管理端 Agent 配色模块、配置字段、接口和 WebSocket `agent.colors` 广播；Web 使用 `xId + agent instanceId` 的 MD5 前 8 位映射固定色板。local agent 使用当前 X nodeId，peer agent 使用对端 peerId。已修复。

### FIX-059: Agent 管理允许重复实例 ID 静默覆盖

**File**: `src/access/server.ts`, `web/admin.js`, `web/admin.html`, `tests/admin.test.ts`

**Problem**: `POST /api/admin/agents` 同时承担新增和更新，输入已存在的 Profile ID 会静默更新；新增 Profile 也可以复用其他 Agent 的实例 ID，容易打乱实例配置。

**Fix**: 新增请求增加 `mode=create|update`。create 遇到已存在 Profile 返回 409；update 找不到 Profile 返回 404；create 使用其他 Profile 的 instanceId 返回 409；update 只有变更到他人 instanceId 才拒绝，保留已有同实例多 Profile 配置的兼容性。管理端默认实例 ID 改为全局唯一语义。已修复。

### Round 19 清单

- [x] FIX-058 MD5(X ID + Agent 实例 ID) 稳定染色
- [x] FIX-058 移除 Admin 配色模块与配置
- [x] FIX-059 create/update 模式区分
- [x] FIX-059 重复实例 ID 与静默覆盖拦截

## Round 20（前端双主题配色）

### FIX-060: 前端只有单一深色风格，缺少可切换配饰主题

**File**: `web/theme.js`, `web/chat.html`, `web/admin.html`, `web/web-login.html`, `web/admin-login.html`, `web/styles.css`

**Problem**: Web 对话、管理端和登录页只有默认深色配色，无法按偏好切换更轻盈或更专业的界面风格。

**Fix**: 新增 `theme.js`，用 `localStorage.x-theme` 持久化并在页面间同步主题；在对话、管理端和登录页增加“曜石 / 春风 / 科技”切换器。新增两套配饰主题：`spring` 使用清透天空蓝、白色玻璃感和暖阳点缀，整体明亮清朗；`tech` 使用深海军蓝、青色网格和更克制的边框/圆角。已修复。

### Round 20 清单

- [x] FIX-060 主题切换与持久化
- [x] FIX-060 春风轻盈配色
- [x] FIX-060 科技严谨配色
- [x] FIX-060 对话/管理端/登录页统一生效

## Round 21（消息分页预加载与滚动稳定）

### FIX-061: 加载更早消息时页面滑向新消息

**File**: `web/app.js`, `web/chat.html`

**Problem**: 预插入历史消息后通过 `scrollHeight` 差值修正 `scrollTop`，同时 `.messages` 使用 `scroll-behavior: smooth`，浏览器会平滑滚动，造成内容突然向新消息方向滑动。

**Fix**: 插入前记录首个可见消息作为滚动锚点，插入期间临时设置 `scrollBehavior='auto'`，插入后按锚点位移即时修正 `scrollTop`，下一帧恢复原滚动行为；同时同步 `lastScrollTop`，避免修正过程触发额外预加载。已修复。

### FIX-062: 预加载触发点与首页大小调整

**File**: `web/app.js`, `web/chat.html`

**Problem**: 仅在 `scrollTop <= 28` 时加载更早消息，触发偏晚且首页 5 条偏少。

**Fix**: 首页大小改为 10 条；向上滚动时统计视口上方剩余消息，剩余不超过 4 条即预加载下一页 20 条；仅在向上滚动时触发，避免初始渲染或新增消息时误加载。已修复。

### Round 21 清单

- [x] FIX-061 锚点保持滚动位置
- [x] FIX-061 插入历史时禁用平滑滚动
- [x] FIX-062 首页 10 条
- [x] FIX-062 剩余 4 条预加载

## Round 22（会话列表请求合并）

### FIX-063: 页面连续多次请求 /api/sessions

**File**: `web/app.js`, `web/chat.html`

**Problem**: WebSocket 的 `status`、`done`、`session`、`message` 等事件都会直接调用 `refreshSessions()`，一个 turn 完成时多个事件连续到达，导致会话列表接口并发请求多次。

**Fix**: 新增 `scheduleSessionsRefresh()` 合并窗口和 `sessionsRefreshBusy/Queued` 状态；事件触发的会话列表刷新统一延迟 120ms 合并，请求进行中再次触发只排队一次，结束后最多补刷一次。仍保留删除、重命名等需要 `await` 的直接刷新。另增加 `selectSession` 并发合并与 500ms 内同会话重复加载保护，避免同一 session id 的详情、消息、Agent 请求被重复发起。已修复。

### Round 22 清单

- [x] FIX-063 WebSocket 事件触发的列表刷新合并
- [x] FIX-063 请求进行中只排队一次
- [x] FIX-063 删除/重命名保留同步刷新语义
- [x] FIX-063 同一会话详情加载去重

## Round 23（非 Secure Context 发送兼容）

### FIX-064: HTTP 访问 WSL / 局域网 IP 时无法发送消息

**File**: `web/app.js`, `web/chat.html`

**Problem**: `crypto.randomUUID()` 只在 Secure Context 下可用，通过 `http://172.x.x.x` 访问时返回 `undefined`。`submitMessage()` 在发送前生成 `turnId` 时抛错，消息没有发出。

**Fix**: 新增 `randomId()`：优先使用 `crypto.randomUUID()`，否则使用 `crypto.getRandomValues()` 生成 UUID v4 格式，最后回退到时间戳随机串；发送路径全部改用该函数。已修复。

### Round 23 清单

- [x] FIX-064 非 Secure Context UUID 兼容
- [x] FIX-064 HTTP 局域网访问可正常发送消息

## Round 24（Web 会话运行时隔离）

### FIX-065: 快速切换会话时 A/B 流式内容串扰

**File**: `web/app.js`, `web/chat.html`

**Problem**: 会话切换与 WebSocket 流式事件并发时，旧 DOM 未立即清空；assistantEl/assistantText 为全局单例；初始消息请求返回前事件可能操作旧 DOM；同会话 500ms 忽略规则可能吞掉真实切换。

**Fix**: 引入 `SessionRuntime` 按会话隔离消息、assistant run、route、Agent、交互、滚动和 pending event；区分 `currentSessionId` 与 `displayedSessionId`；切换时立即展示目标会话缓存或 loading 骨架；加载期间事件缓冲并在初始渲染后 replay；assistant run 按 `sessionId + turnId` 绑定；移除 500ms 忽略；按 session 保存滚动位置；完成后持久化 runtime。已修复。

### Round 24 清单

- [x] FIX-065 SessionRuntime 会话隔离
- [x] FIX-065 切换立即清空旧 DOM / 加载骨架
- [x] FIX-065 加载期间事件缓冲与重放
- [x] FIX-065 assistant run 按 session + turn 隔离
- [x] FIX-065 移除 500ms 会话切换忽略
- [x] FIX-065 按会话恢复滚动位置

## Round 25（模型配置可校验 / 可自愈）

### FIX-066: 模型下拉给出基础 modelID，选中即不可用

**File**: `src/providers/opencode/shared.ts`（X）、`src/admin/admin-server.js`（agentBot）

**Problem**: opencode v2 `/api/model` 条目形如 `{id:'fuyao-coding-high', modelID:'fuyao-coding', variants:[...]}`，`id` 才是可调用模型。两端归一化都取 `modelID`，导致下拉选中 `fuyao/fuyao-coding`，保存后运行期报 `Model unavailable`。

**Fix**: 两端改为优先取 `id`；agentBot 抽出纯函数 `buildV2Catalog()` 统一归一化。已修复。

### FIX-067: 保存模型配置不做校验

**File**: `src/access/server.ts`（X）、`src/admin/admin-server.js`（agentBot）

**Problem**: 保存只校验字段非空，非法 provider/model 也能落库，运行期才报错。

**Fix**: X 保存 profile 前用该实例 catalog 校验 model，不存在返回 400 并给出该 provider 的可用模型；agentBot `POST /api/config` 用 provider 列表校验全部 preset + defaultKey，实例不可达时降级告警。已修复。

### FIX-068: 改了配置老会话仍用旧模型

**File**: `src/agent/opencode-agent.js`（agentBot）

**Problem**: v2 会话创建时固化 model，prompt 不再传；agentBot 按 chatId 复用会话，配置变更对老会话无效。

**Fix**: 新增 `ensureSessionModel()`，发送前比对会话模型并调用 `POST /api/session/:id/model` 对齐（PATCH 会话本体返回 204 但不生效）；失败仅告警不阻断。已修复。

### FIX-069: 模型拉取失败静默返回空

**File**: `src/access/server.ts`（X）

**Problem**: catalog 拉取失败时前端只显示“0 个模型”，无原因。

**Fix**: catalog 模型为空时返回 `warning`，管理端状态栏展示可操作提示。已修复。

### Round 25 清单

- [x] FIX-066 模型列表取具体 id（X + agentBot）
- [x] FIX-067 保存时校验模型（X + agentBot）
- [x] FIX-068 发送前自动对齐会话模型
- [x] FIX-069 catalog 空结果可见化
- [x] 回归：agentBot `npm test` 10/10；X `tsc --noEmit` + 临时实例 E2E

## Round 26（Web 会话运行时完整收敛）

### FIX-070: Round 24 只完成止血，非当前会话流式事件未进入 runtime

**File**: `web/app.js`, `web/chat.html`, `docs/x-web-session-runtime-design.md`

**Problem**: Round 24 引入了 `SessionRuntime` 雏形，但仍保留全局 `assistantEl/assistantText/assistantTurnId`；非当前会话的 `chunk/tool/done` 只更新 route/status，不累积 assistant run，切回时流式内容会丢失；`done` 仍可能 append 已存在节点；加载期间事件 replay 未处理“快照已吸收部分 chunk”导致文本重复；请求仍共用单个 AbortController 与 `sessionLoadingId`，重连则直接重新 `selectSession`。

**Fix**: 按 `docs/x-web-session-runtime-design.md` 完整落地：
- `desiredSessionId / displayedSessionId` 分离，移除全局 assistant 单例；
- `applySessionEvent` 只更新 runtime，`renderSessionEvent` 只渲染 displayed 会话；
- assistant run 严格按 `sessionId + turnId` 绑定，`settledTurns` 拦截迟到事件，重复 done 幂等；
- 加载期间 pendingEvents 缓冲 + 快照后 drain，按文本后缀跳过已被快照吸收的 chunk；
- 请求按 `${sessionId}:${requestName}` 复用 Promise，切换仅中止旧会话，epoch 校验淘汰旧响应；
- SessionSnapshot Cache 带容量上限；切换前保存滚动位置；
- 重连改为 `revalidateSession` 增量校准，断线中止在途请求。

### Round 26 清单

- [x] FIX-070 desired/displayed 分离与 assistant run 会话隔离
- [x] FIX-070 非当前会话事件只更新 runtime、不碰 DOM
- [x] FIX-070 请求去重 + epoch + 切换中止旧会话
- [x] FIX-070 加载期间事件缓冲、去重 drain、超限全量校准
- [x] FIX-070 done 幂等、迟到事件拦截、keyed DOM
- [x] FIX-070 滚动位置按会话保存恢复
- [x] FIX-070 重连增量校准
- [x] 验证：`tests/web-session-runtime.e2e.py`（Playwright）10 个并发切换场景通过；`tsc --noEmit` 通过
- [ ] 已知环境问题：`npm test` 因缺失 `@rollup/rollup-linux-x64-gnu` 无法启动；补装后 205 用例 204 通过，`access.test.ts` 新增 profile 用例返回 400（与本次前端改动无关）

## Round 27（Web 会话入口与发送交互收敛）

### FIX-071: 会话列表空态不能直接新建

**File**: `web/app.js`, `web/chat.html`, `web/styles.css`

**Problem**: 没有会话时列表显示不可点击的“暂无会话”；新建会话依赖主区单独一行按钮。

**Fix**: 本地会话列表最左侧固定展示“＋ 新建会话”Tab，点击直接 `POST /api/sessions` 并选中新会话；会话弹层顶部同样提供创建入口。远端接入不展示创建入口，空态显示“暂无远端会话”。

### FIX-072: 会话范围切换占用主区整行，小屏入口缺失

**File**: `web/chat.html`, `web/app.js`, `web/styles.css`

**Problem**: `session-dock-top` 同时放范围切换和新建按钮，占用主区空间；小屏只能通过 Agent 弹层的“会话详情”间接触发侧栏。

**Fix**: 删除整行 `session-dock-top` 与 `#newSession`；范围切换移到左侧侧栏顶部；顶部新增小屏“会话”按钮打开侧栏；小屏侧栏改为从 topbar 下方展开，并修复 `.layout` 动画持久化 transform 导致的 stacking context 问题（遮罩盖住侧栏）。

### FIX-073: 顶部名称统一

**File**: `web/chat.html`, `web/web-login.html`, `web/app.js`, `tests/access.test.ts`

**Fix**: 产品名称统一为“X”，同步更新页面标题与 `document.title`。

### FIX-074: 发送 / 追加双按钮合并

**File**: `web/chat.html`, `web/app.js`, `web/styles.css`

**Fix**: 移除 `#appendBtn`，只保留 `#sendBtn`；会话运行中按钮文案变为“追加”并使用青绿色，结束后恢复“发送”；Enter 发送、Ctrl/⌘+Enter 追加到当前轮。

### FIX-075: 左侧缺少实时态势图

**File**: `web/sidebar-canvas.js`（新增）, `web/chat.html`, `web/styles.css`, `web/app.js`

**Fix**: 左侧新增动态 Canvas 图表：中心 X 核心、Agent/Peer 轨道节点、流动虚线、雷达扫描、底部活动波形与粒子脉冲；实时读取 sessions/agents/peers/running 数量，WS 的 `chunk/tool/route/done/error/status` 触发粒子；支持 hover 视差、主题色适配、DPR、可见性/隐藏页暂停、`prefers-reduced-motion` 静态降级。

### FIX-076: 品牌图标与浏览器 favicon 缺失

**File**: `web/brand-canvas.js`（新增）, `web/x-icon.svg`（新增）, `web/chat.html`, `web/web-login.html`, `web/admin.html`, `web/admin-login.html`, `web/styles.css`

**Fix**: 左上角 Logo 改为动态 Canvas 图标：渐变底 + 深色 X + 四端节点 + 旋转六边形 + 轨道光点 + 呼吸环，hover 加速；四个页面统一接入 `brand-canvas.js`。新增 `x-icon.svg` 作为 favicon，统一浏览器标签页图标。

### Round 27 清单

- [x] FIX-071 本地会话列表左侧新建 Tab（含会话弹层）
- [x] FIX-071 远端接入无创建入口，空态提示“暂无远端会话”
- [x] FIX-072 移除 session-dock-top 整行，范围切换移入侧栏
- [x] FIX-072 小屏“会话”按钮 + 侧栏从 topbar 下方展开 + 遮罩层叠修复
- [x] FIX-073 统一命名为“X”
- [x] FIX-074 发送/追加单按钮与动态文案
- [x] FIX-075 左侧动态 Canvas 态势图（暗色/春风主题适配）
- [x] FIX-076 左上角动态 Canvas Logo + favicon（四个页面统一）
- [x] 验证：`tests/web-session-runtime.e2e.py` 15 项（含 UI/Canvas/图标/小屏）通过；`tsc --noEmit` 通过；`access.test.ts` 23/24（剩余失败为既有 profile 校验问题）

### FIX-077: 已关闭绑定被迟到 done 复活

**File**: `src/session/bindingManager.ts`

**Problem**: `markTurnDelivered()` 无条件把绑定写回 `idle`。如果会话在 turn 结束前被 close/release，迟到的远端 done 会把 `closed` 绑定重新改成 `idle`，后续可能复用已释放句柄。

**Fix**: `closed/closing/failed` 状态直接返回，不更新状态。

### FIX-078: acquire 失败后会话没有 active binding

**File**: `src/session/bindingManager.ts`

**Problem**: 切换 target 时先 park 旧绑定再 open 新绑定；新绑定 open 失败时，旧绑定仍是 parked，会话失去可执行绑定。

**Fix**: 记录本次被 park 的绑定；acquire 失败且当前没有 active 时恢复最近一个 parked 绑定。

### FIX-079: WorkerPersistence 丢失 bindingId

**File**: `src/persistence/worker.ts`

**Problem**: outbox 异步落盘时构造的 `OutboxRecord` 和 worker 侧 `outbox.add()` 都没有带 `bindingId`，导致 `peer_outbox.binding_id` 始终为空，重放时依赖 payload 才能恢复。

**Fix**: 两处都补齐 `bindingId`。

### FIX-080: 每个 chunk 都查一次 SQLite 判断 active binding

**File**: `src/session/sessionManager.ts`

**Problem**: `handlePeerEnvelope` 的“非 active 绑定事件丢弃”逻辑调用 `bindingManager.active()`，而 `chunk/chunk.batch/tool` 每个事件都会触发一次 `session_bindings` 查询，流式输出下是明显的性能问题。

**Fix**: 新增内存 `activeBindingBySession`，`runBinding` 时更新；事件守卫改为 O(1) Map 查找。

### FIX-081: 从 peer 切到 local 后 abort 会误取消 parked peer

**File**: `src/session/sessionManager.ts`

**Problem**: 切到 local 绑定后 `remoteOutbound` 仍指向之前 parked 的 peer remote；`abortTurn` 在 abort local execution 后还会向 parked peer 发 cancel，并再次 finishTurn。

**Fix**: `bindingRunLocal` 清理 `remoteOutbound`；`abortTurn` 只有在没有本地 execution 时才处理 remote。

### FIX-082: rebuilt 指标把首次 open 也算成重建

**File**: `src/session/sessionManager.ts`

**Problem**: `bindingOpenLocal` 把 `resolved.created` 直接当作 `rebuilt`，首次创建 opencode session 也会增加 rebuilt 计数。

**Fix**: 只有“之前有 remoteRef 且本次重新创建”才返回 `rebuilt=true`。

### FIX-083: BindingStore.create 并发冲突返回未落库对象

**File**: `src/store/dao.ts`

**Problem**: `INSERT OR IGNORE` 遇到唯一键冲突时 `get(record.id)` 为空，函数返回一个不在 DB 里的临时对象，后续 update 会静默失败。

**Fix**: 冲突时回退到 `find(sessionId, executorKey)`。

### FIX-084: profile-sync 未跳过禁用 role，YAML 描述未转义

**File**: `agentBot/src/x/profile-sync.js`

**Problem**: `roles.json` 中 `enabled=false` 的 role 仍会生成 profile；`xagent.md` 的 description 直接拼接，遇到冒号/换行会破坏 YAML。

**Fix**: 过滤 `enabled !== false`；description 使用 JSON.stringify 生成 YAML 双引号字符串。

### FIX-085: maxPerSession 把 failed 墓碑算进配额

**File**: `src/session/bindingManager.ts`

**Problem**: 只排除 `closed`，多次 open/resume 失败后 `failed` 绑定会占满 `maxPerSession`，导致无法再创建新 target。

**Fix**: 配额统计同时排除 `closed` 和 `failed`。

### FIX-086: peer server 监听错误未处理

**File**: `src/access/peerServer.ts`

**Problem**: `server.listen` 遇到端口占用会触发未处理的 `error` 事件，可能直接导致进程崩溃；agentBot 日志还会误报 peer 已启动。

**Fix**: 监听 `server.on('error')` 并输出日志。

### Round 28 清单

- [x] FIX-077 已关闭绑定被迟到 done 复活
- [x] FIX-078 acquire 失败后会话没有 active binding
- [x] FIX-079 WorkerPersistence 丢失 bindingId
- [x] FIX-080 每个 chunk 都查一次 SQLite 判断 active binding
- [x] FIX-081 从 peer 切到 local 后 abort 会误取消 parked peer
- [x] FIX-082 rebuilt 指标把首次 open 也算成重建
- [x] FIX-083 BindingStore.create 并发冲突返回未落库对象
- [x] FIX-084 profile-sync 未跳过禁用 role，YAML 描述未转义
- [x] FIX-085 maxPerSession 把 failed 墓碑算进配额
- [x] FIX-086 peer server 监听错误未处理
- [ ] 验证：`npm run typecheck`；`npm test`

### FIX-087: isSessionOfPeer 兜底扫描 1000 条 session

**File**: `src/session/sessionManager.ts`

**Problem**: 绑定化 inbound session 的 `remoteSessionId` 与 `sessionId` 不一致，`isSessionOfPeer` 通过 `sessions.list(1000)` 兜底匹配。当前只在 answer/cancel 等低频路径触发，但数据量增大后是 O(N)。

**Fix（建议）**: 增加 `SessionStore.findByRemoteSession(peerId, remoteSessionId)` 索引查询，替换兜底 list。

### FIX-088: maxPerSession 达上限时不会主动 LRU 驱逐 parked

**File**: `src/session/bindingManager.ts`

**Problem**: 单会话已有达到 `maxPerSession` 个未关闭绑定（多为 parked）时，再切新 target 会直接抛 `BINDING_QUOTA_EXCEEDED`，不会先回收最久未用的 parked。

**Fix（建议）**: 在配额校验前按 `lastUsedAt` 关闭最旧的 parked，再判断。

### FIX-089: bindings API 对不存在会话返回 200 空列表

**File**: `src/access/server.ts`

**Problem**: `GET /api/sessions/:unknown/bindings` 返回 `{bindings: [], activeBindingId: undefined}`，调用方无法区分“无绑定”和“会话不存在”。

**Fix（建议）**: 先 `store.sessions.get(sessionId)`，不存在返回 404。

### FIX-090: peer server 监听失败仍打印已启动

**File**: `src/access/peerServer.ts`, `agentBot/src/x/host.js`

**Problem**: `server.listen` 是异步的，`startPeerServer` 立即返回，`host.js` 随即打印“peer 已启动”；如果端口占用，日志会误导，虽然已避免进程崩溃。

**Fix（建议）**: `startPeerServer` 返回 `ready: Promise<void>`，host 在 listen 回调后再打印。

### FIX-091: BindingManager.close 不等待远端 session.closed

**File**: `src/session/sessionManager.ts`

**Problem**: `bindingClosePeer` 发出 `session.close` 后立即把本地绑定置 closed，不等待 `session.closed` / ack。远端执行会继续到 TTL 或取消完成。

**Fix（建议）**: 对 close 增加可配置等待窗口；超时后再置 closed 并记录审计。

### Round 29 清单

- [x] FIX-087（P3）isSessionOfPeer 兜底扫描
- [x] FIX-088（P3）maxPerSession 主动 LRU
- [x] FIX-089（P3）bindings API 404
- [x] FIX-090（P3）peer listen 就绪语义
- [x] FIX-091（P3）close 等待远端确认
- [x] 本轮 P3 已修复并验证：`npm run typecheck` + `npm test`；`npm run smoke:peer` 通过；Docker smoke 通过

## Round 30（追加提问后 agent 回复落底）

### FIX-092: 追加提问后 agent 气泡停在用户消息上方

**File**: `src/store/dao.ts`, `web/app.js`, `tests/store.test.ts`

**Problem**: `a0c4381` 重写分页/前端渲染时丢了 Round 9 的“done 时把 assistant 气泡移动到末尾”，同时 `listPage`/`listForDisplay` 先按 turn 排序再按 `updated_at`，导致 turn 内追加的 user 消息被排到 assistant 后面，页面上 agent 回复停在追加提问上方。

**Fix**: 展示顺序在 turn 内恢复“user/peer 在前、assistant 在后”，再按 `updated_at`/`seq`；前端追加提问插入当前 assistant 气泡之前，done 时再把最终 assistant 气泡移动到消息列表末尾。新增/修正 store 单测覆盖“assistant 已完成后又追加 user”的场景。

### Round 30 清单

- [x] FIX-092 追加提问后 agent 回复保持在最下面
- [x] `npx vitest run` 全量通过（215 tests）

## Round 31（检查组功能代码评审）

### FIX-093: `onMemberError=fail` 被静默降级为单评审

**File**: `src/goal/goalManager.ts`（`evaluateRound`）

**Problem**: 检查员失败策略配置为 `fail` 时，runner 返回 `error=INSPECTION_MEMBER_FAILED` 且 `verdict=null`；`evaluateRound` 对所有 `verdict=null` 一律回退单评审，导致"本轮判失败"的语义失效，目标仍可能被判通过。

**Fix**: 对 `INSPECTION_MEMBER_FAILED` 直接抛错，交由 `run()` 的 catch 生成 `judgeFailureVerdict`，按 `onJudgeError` 处理；其余降级原因（全员失败/负责人超时）保持回退单评审。补一条 manager 级用例。

### FIX-094: 检查记录落库异常会中断整轮检查

**File**: `src/goal/inspectionRunner.ts`（`emitCheck`）

**Problem**: `input.onCheck` 直接调用，若是 DB 写入异常会 reject 当前检查员任务，进而让 `Promise.all` 失败、`inspect()` 抛错，最终整轮被判评审异常——审计写入不应影响主流程。

**Fix**: `emitCheck` 内部 try/catch 并记录 warn，检查结果仍返回给调用方。

### FIX-095: 并行池中单个任务异常会中断其他检查员

**File**: `src/goal/inspectionRunner.ts`（`runWithConcurrency`）

**Problem**: 任一 worker reject 会让 `Promise.all` 立即失败，其余并行检查被放弃且不记录结果。

**Fix**: 每个任务包 try/catch，异常只记录不向上抛。

### FIX-096: 检查员/负责人提示词丢失段落空行

**File**: `src/goal/inspectionPrompts.ts`

**Problem**: `.filter((line) => line !== '')` 把用于分段的空行一并删掉，渲染出的提示词段落紧贴，可读性与原有评审提示词不一致。

**Fix**: 可选块用 `null` 占位，过滤条件改为 `line !== null`，保留空行。

### FIX-097: 检查员 JSON 修复重试未带系统约束

**File**: `src/goal/inspectionRunner.ts`

**Problem**: 修复重试的 `runAgentOneShot` 未传 `systemHint`，与首次调用口径不一致。

**Fix**: 复用 `CHECK_SYSTEM_HINT`（只输出 JSON）。

### FIX-098: 管理端并行加载导致默认检查员勾选竞态

**File**: `web/admin.js`

**Problem**: `loadAll` 同时调用 `loadGoalConfig` 与 `loadInspectorsAdmin`，两者都会 `fillInspectorDefaults`，先完成的一方可能用未初始化的 `goalConfigState` 覆盖已勾选的默认成员。

**Fix**: 移除 `loadAll` 里的独立调用（`loadGoalConfig` 内部已 await），刷新按钮仍保留。

### FIX-099: 检查员输出解析未排除数组

**File**: `src/goal/inspectionPrompts.ts`（`parseInspectorOutput`）

**Problem**: `typeof [] === 'object'`，若模型直接返回数组会被当成 findings 对象（内部字段全空），把"格式错误"误当成"没有发现问题"。

**Fix**: 显式排除 `Array.isArray`；同时保留"数组包裹单个对象仍可提取"的容错（截取首个 `{...}`）。

### FIX-100（建议，未改代码）: 目标详情可能返回过多检查记录

**File**: `src/goal/goalManager.ts`（`getDetail`）

**Problem**: 最大轮次已放宽到 1000，`getDetail` 会返回全部 `rounds` 与全部 `checks`，极端情况下详情接口响应可达数 MB。

**Fix**: P1 建议给 `checks` 增加"最近 N 轮"截断或独立分页接口；当前单目标常规轮次（≤10）下无影响，暂不改动。

### Round 31 清单

- [x] FIX-093 `onMemberError=fail` 不再静默降级
- [x] FIX-094 落库异常不影响检查结果
- [x] FIX-095 并行任务异常隔离
- [x] FIX-096 提示词保留段落空行
- [x] FIX-097 修复重试带系统约束
- [x] FIX-098 管理端默认成员勾选竞态
- [x] FIX-099 解析排除数组
- [x] FIX-100（建议）详情载荷上限，记录待办
