# X Web 会话切换性能优化设计

- 文档状态：评审稿
- 适用范围：`x/web` 用户聊天页面
- 核心问题：切换长会话卡顿
- 设计目标：首屏快、切换稳、滚动顺、移动端不卡

## 1. 背景

用户反馈：

- 在多个会话之间切换时出现卡顿
- 其中一个会话消息很多
- 当前页面一次加载并渲染整个会话
- 消息中包含大量 Markdown、表格和长文本

现有页面已经做过部分优化：

- 消息使用 `DocumentFragment` 批量插入
- Markdown HTML 有内容级缓存
- 会话加载有 token，避免旧请求覆盖新会话
- 用户上滑时不做强制滚动

但长会话切换仍然有明显阻塞，需要系统化优化。

## 2. 当前性能热点

| 位置 | 问题 | 影响 |
|---|---|---|
| `selectSession()` | 一次拉取并同步渲染整个会话 | 长会话切换阻塞主线程 |
| `GET /api/sessions/:id` | 返回全部消息，最多 200 条 | 网络和 JSON 解析成本高 |
| `renderMarkdown()` | 每条 assistant 消息同步解析 | 大量长文本时 CPU 高 |
| `renderSessions()` | 每次全量重建会话列表 DOM | 列表闪烁、滚动位置丢失 |
| `renderSessionSheet()` | 面板隐藏时也重建 | 无意义 DOM 开销 |
| `refreshSessions()` | 高频全量拉取 session 列表 | 重复请求、重复渲染 |
| `.msg-in` | 历史消息也有入场动画 | 批量插入时动画成本高 |
| scroll handler | 每次 scroll 都读布局尺寸 | 滚动期间强制布局 |
| CSS blur/noise | 多层 backdrop-filter、固定噪点 | 移动端 GPU 压力 |

## 3. 设计原则

1. 会话元信息先展示，消息异步加载。
2. 首屏只渲染最近一段消息。
3. 历史消息按需向前加载。
4. 会话列表增量更新，不全量重建。
5. 隐藏面板不渲染。
6. Markdown 渲染可缓存、可分帧。
7. 快速切换时取消旧请求。
8. 用户阅读位置优先于自动滚动。
9. 视觉效果不能以牺牲滚动流畅度为代价。
10. 不改变现有消息语义和 API 兼容性。

## 4. 目标指标

```text
会话切换首屏 P95 < 100ms
200 条消息会话切换首屏 < 150ms
长任务（>50ms）数量明显下降
会话列表刷新无闪烁
横向会话条滚动位置不丢失
移动端滚动接近 60fps
内存不随会话切换持续增长
```

## 5. 总体架构

```text
点击会话
  |
  v
取消上一个会话请求
  |
  v
加载 session 元信息
  |-- 标题
  |-- 状态
  |-- target
  |-- interactions
  |
  v
加载最近 N 条消息
  |
  v
批量构建消息 DOM
  |
  v
滚动到底部
  |
  v
用户上滑
  |
  v
按需加载更早消息
```

## 6. 会话切换流程优化

### 6.1 当前流程

```text
selectSession
  -> GET /api/sessions/:id
  -> 返回 session + 全部 messages + interactions
  -> 清空 messages DOM
  -> 逐条 appendMessage
  -> 每条同步 renderMarkdown
  -> 滚动到底部
```

### 6.2 目标流程

```text
selectSession
  -> abort 上一个请求
  -> 设置当前会话元信息，立即渲染标题/状态/target
  -> 显示消息骨架
  -> 请求最近 50 条消息
  -> DocumentFragment 批量构建
  -> 一次性挂载
  -> 滚动到底部
```

### 6.3 AbortController

为每次切换创建新的 `AbortController`：

```js
let sessionRequestController = null;

async function selectSession(sessionId) {
  sessionRequestController?.abort();
  const controller = new AbortController();
  sessionRequestController = controller;
  ...
}
```

现有 loadToken 继续保留，用于防止旧响应覆盖新会话。

## 7. 消息分页设计

### 7.1 API

新增：

```text
GET /api/sessions/:id/messages?limit=50&beforeSeq=<seq>
```

返回：

```ts
interface SessionMessagePage {
  sessionId: string;
  messages: StoredMessage[];
  hasMore: boolean;
  oldestSeq?: number;
  newestSeq?: number;
}
```

规则：

- `beforeSeq` 不传：返回最新 N 条
- `beforeSeq` 传入：返回该 seq 之前的 N 条
- 默认 limit 50
- 最大 limit 100

### 7.2 会话详情接口

`GET /api/sessions/:id` 建议拆成：

```text
session
interactions
messages: 最近 50 条
messagesPage: { hasMore, oldestSeq, newestSeq }
```

或前端改为：

```text
GET /api/sessions/:id
GET /api/sessions/:id/messages?limit=50
```

推荐第二种，职责更清晰。

### 7.3 加载更早消息

用户滚动到消息区顶部时：

```text
保存当前 scrollHeight 和 scrollTop
请求 beforeSeq 之前的数据
把新消息插入到顶部
恢复 scrollTop = 新 scrollHeight - 原 scrollHeight + 原 scrollTop
```

这样不会跳动。

## 8. 消息渲染优化

### 8.1 批量插入

继续使用 `DocumentFragment`：

```text
构建所有消息节点
  -> fragment
  -> messagesEl.replaceChildren(fragment)
  -> 只滚动一次
```

历史消息不再逐条触发 reflow。

### 8.2 Markdown 缓存

缓存 key 使用消息版本，而不是纯文本：

```text
messageId + updatedAt + status
```

避免：

- 相同内容重复解析
- content 字符串过长导致缓存膨胀
- 消息更新后读到旧 HTML

缓存上限建议 80-120 条，LRU 淘汰。

### 8.3 分帧渲染

首屏消息：

```text
先渲染最近 20 条
requestAnimationFrame 后继续渲染下一批
```

或：

```text
简单文本先出现
Markdown 在 requestIdleCallback 中补齐
```

不建议首屏一开始就解析所有大表格和代码块。

### 8.4 历史消息禁用入场动画

历史批量加载：

```text
msg-history
  -> 不播放 msg-in
```

实时新增消息：

```text
msg-live
  -> 播放轻量入场动画
```

## 9. 会话列表优化

### 9.1 keyed 增量更新

当前：

```js
sessionListEl.innerHTML = '';
for (const session of state.sessions) append...
```

目标：

```js
const sessionEls = new Map<sessionId, HTMLElement>();
```

只更新：

- title
- status
- unread dot
- pending badge
- active class

不重建整个列表。

### 9.2 保持横向滚动位置

更新时保存并恢复：

```text
sessionList.scrollLeft
```

避免每次 refresh 跳回最左。

### 9.3 Session Sheet 懒渲染

规则：

- sheet 关闭时只标记 dirty
- 打开时再 render
- sheet 打开时收到更新才增量更新

避免隐藏面板持续消耗 DOM。

## 10. WebSocket 增量更新

当前很多事件后调用 `refreshSessions()` 全量拉取。

建议增加轻量 patch：

```json
{
  "type": "session.patch",
  "session": {
    "id": "...",
    "title": "...",
    "status": "done",
    "updatedAt": 123,
    "remoteAgentId": "main",
    "remoteInstanceId": "inst-main",
    "peerId": "x-a"
  }
}
```

前端只更新对应列表项，不全量 GET。

保留全量 refresh 作为重连和兜底。

## 11. 滚动优化

### 11.1 rAF 节流

```js
let scrollQueued = false;

messagesEl.addEventListener('scroll', () => {
  if (scrollQueued) return;
  scrollQueued = true;
  requestAnimationFrame(() => {
    scrollQueued = false;
    updateScrollBottomButton();
  });
});
```

### 11.2 自动跟随

保留现有语义：

- 用户在底部：流式消息自动跟随
- 用户上滑：不强制滚动
- 显示「↓ 最新」按钮

### 11.3 加载历史时保持视觉锚点

顶部加载更早消息必须保持当前阅读位置，不能跳到底部。

## 12. CSS 性能优化

### 12.1 减少移动端 blur

移动端降级：

- topbar
- sidebar
- session dock
- composer
- mention panel

减少 `backdrop-filter` 层数和半径。

### 12.2 减少大面积固定噪点

`body::before` 使用 fixed + SVG noise，移动端可关闭或改为静态背景。

### 12.3 消息 containment

```css
.msg {
  contain: layout paint style;
}
```

减少单条消息对全局布局的影响。

### 12.4 content-visibility

可选：

```css
.msg {
  content-visibility: auto;
  contain-intrinsic-size: 90px;
}
```

需要测试滚动高度和跳转位置。

### 12.5 动画分层

只对实时消息做动画：

```css
.msg.live { animation: msg-in .2s ease-out; }
.msg.history { animation: none; }
```

## 13. 数据结构设计

前端会话消息状态：

```ts
interface SessionMessageState {
  messages: StoredMessage[];
  byId: Map<string, StoredMessage>;
  messageEls: Map<string, HTMLElement>;
  markdownCache: Map<string, string>;
  oldestSeq?: number;
  newestSeq?: number;
  hasMore: boolean;
}
```

切换会话时：

- 清空当前会话消息缓存
- 保留 Markdown LRU 缓存
- 释放旧 DOM 引用

## 14. 实施阶段

### Phase 1：低风险优化

1. `selectSession` 使用 AbortController
2. 会话列表 keyed 增量更新
3. session sheet 懒渲染
4. 历史消息关闭入场动画
5. scroll 事件 rAF 节流
6. 保持横向会话条滚动位置

预期收益：明显减少切换抖动和列表闪烁。

### Phase 2：消息分页

1. 新增 messages 分页 API
2. 首屏只加载最近 50 条
3. 顶部加载更早消息
4. 保持滚动锚点
5. Markdown 缓存按消息版本

预期收益：解决长会话首屏卡顿。

### Phase 3：大列表渲染

1. 分批渲染
2. 视口外延迟 Markdown
3. 可选虚拟列表
4. 动态高度测量

只在 Phase 2 仍不达标时实施。

## 15. 测试与验证

### 15.1 数据规模

- 50 条消息
- 200 条消息
- 500 条消息
- 单条 10K 字符 Markdown
- 50 个会话
- 200 个会话

### 15.2 指标采集

```js
performance.mark('session-switch-start');
performance.mark('session-switch-rendered');
performance.measure('session-switch', 'session-switch-start', 'session-switch-rendered');
```

记录：

- 切换耗时
- 首屏长任务数量
- Markdown 解析耗时
- DOM 节点数量
- 内存占用

### 15.3 回归检查

- 消息顺序不变
- Agent 染色正常
- 未读圆点正常
- 用户上滑不强制滚动
- 引用与 @ 功能正常
- target 切换正常
- 移动端会话面板正常

## 16. 风险与取舍

| 风险 | 对策 |
|---|---|
| 分页改变历史行为 | 保留全量接口，前端逐步切换 |
| 顶部加载位置跳动 | 保存 scrollHeight/scrollTop 恢复锚点 |
| 虚拟列表复杂 | 先做分页和懒渲染，最后再考虑 |
| 缓存内存增长 | LRU + 上限 |
| 历史消息不播动画 | 只对实时消息播放入场 |
| WebSocket patch 漏字段 | 保留全量 refresh 兜底 |

## 17. 推荐优先落地

```text
1. 会话列表增量更新
2. session sheet 懒渲染
3. 切换请求 AbortController
4. 历史消息关闭动画
5. 首屏最近 50 条消息
6. 顶部加载更早消息
7. Markdown 版本缓存
8. scroll rAF 节流
```

这套组合可以解决绝大部分切换卡顿，同时不引入虚拟列表的高复杂度。

## 18. 验收标准

1. 长会话切换首屏不再明显卡顿。
2. 会话列表刷新不重建全部 DOM。
3. 横向会话条滚动位置不丢失。
4. 首屏只渲染必要消息。
5. 顶部加载历史不跳到底部。
6. 实时消息仍保持流畅和自动跟随。
7. 移动端滚动无明显掉帧。
8. 现有功能无回归。
