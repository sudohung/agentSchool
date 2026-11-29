# X 插件化架构与飞书机器人插件设计方案

> 状态：设计定稿（关键决策已确认，未实施）
> 范围：X 节点进程内插件宿主（Plugin Host）+ 第一个通道插件（飞书机器人）
> 目标：用户在飞书中通过机器人消息与 X 交互；X 侧可主动通过机器人发送内容，实现飞书工作处理、会话回复、机器人代发
> 已确认决策（2026-11-29）：群聊会话策略 = `chat` 共享；默认消息格式 = `card` 卡片；M3 纳入 Agent 读消息能力（`im:message` 只读 scope）

---

## 1. 背景与现状盘点

### 1.1 X 已具备的基础（可直接复用）

| 能力 | 现状 | 对插件化的意义 |
|---|---|---|
| `SessionChannel` 枚举 | `dao.ts:5` 已含 `'web' \| 'feishu' \| 'peer' \| 'api'` | **飞书通道类型已预置**，无需改枚举 |
| `ensureSession({channel, externalRef})` | `sessionManager.ts:366` 按 `(channel, externalRef)` 去重回查 | 一个飞书会话 ↔ 一个 X 会话的映射天然成立 |
| `sessions.external_ref` 字段 | sessions 表已有 `channel` + `external_ref` 列，带索引查询 `findByExternalRef` | 持久化的通道绑定，重启不丢 |
| 事件流 `sessions.subscribe()` | `server.ts:153` 已全局订阅广播 | 插件可挂接同一事件流，按 channel 过滤 |
| `subscribeSession(id, afterSeq)` | sessionManager 已有按会话订阅 | 插件可精确跟踪单个会话的产出 |
| `pending_interactions.channel` | interactions 表含 channel/externalId/source | 交互（提问/权限）回填已带通道概念 |
| `WebSessionAdapter` | 传输无关的命令翻译层（`SessionCommand` → SessionManager） | **核心复用点**：`session.send` 的 append/queue 自动切换逻辑直接复用 |
| `respondInteraction / answerQuestion / approve` | sessionManager 已有完整交互回填 API | 飞书侧文本回复映射到交互回填的落地路径 |
| 配置文件惯例 | `peers.json` / `profiles.json` 均为独立文件 + 0600 权限 + Store 封装 | 插件配置沿用同一惯例 |
| Docker 部署 | config 目录 bind mount，热加载成本为重启容器 | 插件配置文件挂载零成本 |

结论：**通道插件的侵入面可以压到 6 个纯新增点 + 3 个微小修改点**（见第 7 节）。

### 1.2 现有 plugins/ 目录的定位澄清

现有 `plugins/opencode` 是**宿主插件**（Host Plugin）：把 X 的能力以 `x_*` 工具注入宿主（opencode）内的 Agent。方向是 **X → 宿主**。

本方案新增的是**通道插件**（Channel Plugin）：把外部消息通道接入 X 的会话体系。方向是 **外部通道 → X**（以及 X → 外部通道）。

两个方向互补，不冲突：

```
宿主插件（已有）:  opencode Agent ──x_* tools──▶ X
通道插件（本方案）: 飞书用户 ──机器人消息──▶ X 会话体系 ──产出──▶ 飞书用户
```

### 1.3 飞书机器人接入要点（已核实官方文档）

| 项 | 结论 |
|---|---|
| 事件接收方式 | 两种：**长连接**（WebSocket，SDK 维护，出站连接，免公网 IP）与 **Webhook**（需 IPv4 公网地址 + 1 秒内返回 challenge） |
| 接收消息事件 | `im.message.receive_v1`（v2.0 事件，单聊 + 群 @ 均覆盖） |
| 发消息 | `POST /im/v1/messages?receive_id_type=chat_id\|open_id`，`tenant_access_token` 鉴权 |
| 回复消息 | `POST /im/v1/messages/:message_id/reply`（群聊回复 @ 消息用它） |
| 限频 | 同一用户 5 QPS、同一群 5 QPS（群内机器人共享）、全局 1000 次/分钟 |
| 幂等 | 事件可能重复推送，官方明确建议按 `message_id` 去重（不要依赖 event_id） |
| 长连接超时 | 事件回调须 **3 秒内处理完成**，否则触发超时重推 |
| 长连接集群模式 | 同一 app 多个 client 时**随机只有一个**收到事件；每 app 最多 50 连接 |
| 消息体量 | text 上限 150 KB；卡片/富文本上限 30 KB |
| 所需权限 | `im:message.p2p_msg:readonly`（单聊）、`im:message.group_at_msg:readonly`（群 @）、`im:message:send_as_bot`（发送） |
| 加密（webhook 模式） | Encrypt Key：AES-256-CBC，`sha256(key)` 为密钥；签名：`sha256(timestamp+nonce+encrypt_key+body)` 对比 `X-Lark-Signature` |
| 消息类型 | text / post（富文本，支持 md 标签）/ interactive（卡片）/ image / file 等 |

---

## 2. 目标与非目标

### 目标

1. **插件化宿主**：X 核心提供一个稳定、最小侵入的插件运行时（生命周期、配置、事件、路由、存储、指标），通道类能力全部外置为插件。
2. **飞书双向闭环**：
   - 入站：飞书用户发消息（单聊或群 @）→ X 会话 → Agent/Peer 执行；
   - 出站：会话产出（done/error）与交互（question/permission）自动回推飞书；
   - 主动出站：X 侧通过 API / Agent 工具让机器人代发消息。
3. **可靠性**：幂等、限流、重试、崩溃恢复（outbox）、故障隔离（插件崩溃不拖垮节点）。
4. **扩展性**：后续钉钉/企微/Slack 等通道插件只需实现同一契约；不碰核心代码。

### 非目标（本期不做）

- 不实现用户身份授权（user_access_token / OAuth），只用应用身份（tenant_access_token）。
- 不做飞书非文本消息的完整解析（图片/文件/语音 → X 目前无文件管道，M3 再议）。
- 不做多租户/多飞书应用（一个节点一个 app；多 app 是配置多个插件实例，本期不支持）。
- 不做进程外插件（npm 动态加载、独立进程沙箱）——接口按其可演进设计，落地为进程内内置插件。

---

## 3. 总体架构

```
┌─────────────────────────────────────────────────────────────────┐
│                          X 节点进程                               │
│                                                                   │
│  ┌───────────────┐   ┌──────────────────────────────────────┐   │
│  │ AccessServer  │   │           PluginHost（新增）           │   │
│  │  /ws  /api/*  │◀──│  · 生命周期编排（init/start/stop）      │   │
│  │  /api/admin/* │   │  · 路由表挂接（/api/plugins/<id>/*）    │   │
│  └──────┬────────┘   │  · 事件分发（按 channel 过滤）          │   │
│         │            │  · plugin_kv / plugin_outbox 存储       │   │
│  ┌──────▼────────┐   │  · 指标汇聚 → /api/metrics              │   │
│  │ SessionManager│   └──────────────┬───────────────────────┘   │
│  │ (含 feishu    │                  │ XPlugin 契约              │
│  │  channel)     │   ┌──────────────▼───────────────────────┐   │
│  └──────┬────────┘   │      FeishuPlugin（第一个插件）        │   │
│         │            │  events(长连接/webhook)  api(REST)     │   │
│  ┌──────▼────────┐   │  router(入站)  renderer(出站)          │   │
│  │ AgentPool /   │   │  interaction(交互映射)  outbox(出站队列)│   │
│  │ PeerManager   │   └──────────────────────────────────────┘   │
│  └───────────────┘                                               │
└──────────────────────────────┬──────────────────────────────────┘
                               │ 出站 WSS（长连接）/ REST
                        ┌──────▼──────┐
                        │ 飞书开放平台 │
                        └─────────────┘
```

分层原则：

- **L0 核心层**（node/sessions/store/access）：不改业务语义，只开放挂载点。
- **L1 宿主层**（PluginHost）：与具体通道无关，提供契约与公共服务。
- **L2 插件层**（feishu 等）：实现 `XPlugin` 契约，互不感知。
- 核心层对插件的能力暴露通过**收窄的门面（facade）**，而不是直接交出 `SessionManager` 引用——这与 `WebSessionAdapter` 的"翻译边界"设计同构。

---

## 4. 核心抽象（插件契约）

### 4.1 接口定义（新增 `src/plugins/types.ts`）

```ts
export interface PluginDescriptor {
  id: string;                    // 'feishu'，同时是路由与存储的命名空间
  name: string;
  version: string;
  kind: 'channel' | 'integration' | 'tool-provider';
  channels?: SessionChannel[];   // channel 插件声明其接管的会话通道
  configSchema?: z.ZodTypeAny;   // 插件配置 schema（zod，与项目风格一致）
}

export interface PluginContext {
  descriptor: PluginDescriptor;
  pluginConfig: Record<string, unknown>;      // 已通过 configSchema 校验
  logger: Logger;                             // child({ component: 'plugin:feishu' })
  node: { nodeId: string; fingerprint: string };
  sessions: SessionCommandPort;               // 收窄的会话门面（见 4.2）
  events: SessionEventTap;                    // channel 过滤后的事件订阅
  http: PluginRouteRegistrar;                 // /api/plugins/feishu/* 路由注册
  kv: PluginKv;                               // plugin_kv 命名空间化 KV
  outbox: PluginOutbox;                       // 出站队列（宿主统一驱动）
  metrics: PluginMetrics;                     // 计数器/仪表 → /api/metrics
}

export interface XPlugin {
  descriptor: PluginDescriptor;
  init(ctx: PluginContext): Promise<void>;    // 校验配置、装配内部模块
  start(): Promise<void>;                     // 建立外部连接、启动 worker
  stop(): Promise<void>;                      // 断连、排空队列（尽力而为）
  health(): PluginHealth;                     // ok / degraded / error + 详情
}
```

### 4.2 SessionCommandPort（会话门面）

插件能看到的会话操作被刻意收窄为"通道运行所需的最小集"：

```ts
export interface SessionCommandPort {
  ensureSession(input: { channel: SessionChannel; externalRef: string;
    title?: string; tags?: string[]; profileId?: string }): SessionRecord;
  send(input: { sessionId: string; text: string; target?: string;
    tags?: string[]; mode?: 'queue' | 'append' }): Promise<RouteDecision>;
  reply(sessionId: string, text: string): Promise<{ replyId: string }>;
  cancel(sessionId: string): Promise<void>;
  abort(sessionId: string): Promise<void>;
  // 交互回填
  respondInteraction(sessionId: string, interactionId: string, input: ...): Promise<InteractionView>;
  answerQuestion(sessionId: string, questionId: string, text: string, answers?: ...): Promise<void>;
  approve(sessionId: string, permissionId: string, response: 'once'|'always'|'reject'): Promise<void>;
  // 只读
  getSession(sessionId: string): SessionRecord | undefined;
  listSessions(channel: SessionChannel, limit?: number): SessionRecord[];
  getPendingInteractions(sessionId?: string): InteractionView[];
  subscribeSession(sessionId: string, listener: (e: SessionEvent) => void, afterSeq?: number): () => void;
}
```

要点：

- **不含** `deleteSession` / `createSession`（裸建）/ 管理类操作——通道插件没有销毁用户会话的正当理由。
- `send` 内部复用 `WebSessionAdapter` 的语义（running 中自动 append、否则 queue），实现方式见 7.3。
- 门面由 PluginHost 构造并注入，后续可加审计/限流而不改插件代码。

### 4.3 生命周期与故障隔离

```
main.cmdServe
  ├─ loadConfig / openDatabase / createXNode        （现状不变）
  ├─ PluginConfigStore.load()                       （新增：config/plugins.json）
  ├─ new PluginHost({ plugins: BUILTINS, ... })     （新增）
  │    └─ host.init(): 逐个 init（失败 → 跳过并 warn，不阻断节点启动）
  ├─ new AccessServer({ ..., plugins: host })       （签名扩展）
  ├─ node.start(); access.start()
  ├─ host.start()                                   （在端口监听之后；路由已注册）
  └─ shutdown: host.stop() → access.stop() → node.stop()
```

隔离规则：

1. 插件 `init`/`start` 抛错 → 该插件标记 `error` 状态，节点与其它插件照常运行，日志 `plugin failed to start`。
2. 插件事件回调抛错 → host 捕获、计数、打日志（`errorFields` 惯例），连续失败超过阈值 → 插件降级为 `degraded`，可在管理端重试。
3. 插件内**严禁** `process.exit`；host 不信任插件回调返回的 Promise（全部 `void promise.catch(...)` 包裹，与 AccessServer 的 `messageChain` 模式一致）。
4. 插件永远不直接 `require` 核心内部模块，只通过 `ctx`。

---

## 5. 飞书插件设计

### 5.1 接入方式选型

| 维度 | 长连接（推荐默认） | Webhook |
|---|---|---|
| 网络要求 | 出站可达公网即可（**x-a 在 NAT 后可用**） | 需 IPv4 公网地址（x-a 不满足） |
| 加密/验签 | SDK 内置，免处理 | 自实现 AES 解密 + sha256 签名校验 |
| 端口暴露 | 无 | 需把 X 端口暴露公网（攻击面 +1） |
| 延迟 | 长连接直推 | 平台 → 公网回调 |
| 依赖 | 需官方 Node SDK（事件长连接协议是 SDK 内部实现，不宜自研） | 无额外依赖 |
| 部署约束 | **同 app 只能一个节点启用**（集群模式随机投递） | 同左（一个回调地址） |

**结论：默认 `mode: "long-connection"`，保留 `mode: "webhook"` 作为公网节点/企业合规选项。**

- 事件长连接：用 `@larksuiteoapi/node-sdk` 的 `ws.Client`（按需 `require`，仅在插件启用时加载；作为可选依赖进镜像，不用它的 REST 客户端）。
- 发送消息：**自研轻量 REST 客户端**（token 缓存 + 单飞刷新 + 重试），与 `opencodeClient` 同风格，限流/幂等/退避全部自己掌控（SDK 的 builder 风格客户端与 X 代码风格冲突，且无 per-chat 限流钩子）。

### 5.2 配置（config/plugins.json，0600）

```json
{
  "plugins": {
    "feishu": {
      "enabled": true,
      "appId": "cli_xxx",
      "appSecret": "<secret>",
      "mode": "long-connection",
      "webhook": {
        "path": "/api/plugins/feishu/webhook",
        "encryptKey": "<secret>",
        "verificationToken": "<secret>"
      },
      "sessionKeyStrategy": "chat",          // 'chat' | 'chat+sender'
      "replyMode": "reply",                  // 'reply'(群内回复引用) | 'send'(直接发)
      "messageFormat": "card",               // 'card'(markdown 卡片) | 'text'
      "notifyOn": ["done", "error", "question", "permission"],
      "maxTextLength": 3000,                 // 超长自动分段
      "send": {
        "globalQps": 4,                      // < 官方 5
        "perChatQps": 4,
        "maxAttempts": 5,
        "backoffBaseMs": 1000
      },
      "dedup": { "windowMs": 7200000, "maxEntries": 20000 },
      "allowlist": { "users": [], "chats": [] },   // 空数组 = 不限
      "commandPrefix": "/",
      "commands": { "new": true, "cancel": true, "status": true }
    }
  }
}
```

约定（与项目安全惯例一致）：

- `appSecret` / `encryptKey` / `verificationToken` **永不入日志、永不回显**（管理端状态接口只显示 appId 前缀与脱敏指纹）。
- 环境变量覆盖：`FEISHU_APP_ID` / `FEISHU_APP_SECRET` 等，便于容器化注入。
- `PluginConfigStore`（新增，仿 `PeerConfigStore`）：0600 写入、zod 校验、启停时热读。

### 5.3 会话映射模型

| 飞书对象 | X 会话映射 |
|---|---|
| 单聊 chat_id | `channel='feishu'`，`externalRef = "chat:<chat_id>"` |
| 群聊 chat_id（@机器人） | 同上；`sessionKeyStrategy='chat+sender'` 时为 `"chat:<chat_id>:user:<open_id>"`（群内每人独立上下文） |
| 群内 @ 前缀 | 解析后剥离 `<at user_id="...">...</at>` 再进正文 |
| 标题 | 首条消息前 40 字符（与 `WebSessionAdapter.createTitle` 惯例一致） |
| tags | `['feishu']`（可配追加群名等，M2 再议） |

`ensureSession` 的 `(channel, externalRef)` 查重保证：同一飞书会话天然映射同一 X 会话，重启不丢（sessions 表持久化）。

**重要语义**：群聊默认 `chat` 策略 = 群内所有 @ 机器人的用户共享一个会话上下文（团队协作模式）；对隐私敏感场景切 `chat+sender`。

### 5.4 入站消息流转（飞书 → X）

```
im.message.receive_v1 事件（长连接/webhook）
  │
  ▼ PluginHost 不感知，直接进 FeishuPlugin
  ┌─ router.onEvent（快路径，确保 3 秒内 ACK）────────────────────┐
  │ 1. schema 校验（zod，畸形事件丢弃 + warn）                      │
  │ 2. message_id 去重：kv LRU（windowMs/2h）命中 → 直接 ACK       │
  │ 3. 提取 chat_id / open_id / message_id / msg_type / text      │
  │ 4. 落 kv 入站队列（status=pending）→ 返回，飞书 ACK            │
  └────────────────────────────────────────────────────────────────┘
  │（异步 worker，单飞 promise 链防并发错序）
  ▼
  5. allowlist 校验（用户/群白名单，未过 → 静默丢弃 + 计数）
  6. sender_type !== 'user' → 忽略（防机器人自触发）
  7. msg_type !== 'text' → 回复"暂仅支持文本消息"
  8. 命令前缀（/new /cancel /status）→ 命令分支（见 5.6）
  9. ensureSession(channel:'feishu', externalRef)
 10. session.status === 'waiting'？
       ├─ 是 → 交互映射（见 5.5）
       └─ 否 → sessions.send({sessionId, text})
              └─ 门面内部：running → append / 否则 queue（复用 Web 语义）
 11. RouteDecision → 本地 Agent 或 Peer 执行
```

**快路径与慢路径分离**是本设计的可靠性基石：3 秒约束只覆盖"校验 + 去重 + 落盘"，真实处理在异步 worker。崩溃恢复时 worker 从 kv 队列重放 pending 入站记录（配合 message_id 去重保证不重复执行）。

### 5.5 交互桥接（X 的提问/权限 → 飞书 → 回填）

X 会话 `waiting`（有 pending question/permission）时，用户在飞书里继续发文本的处理：

```
getPendingInteractions(sessionId)
  ├─ question（选项型）  → 文本 "1"/"2"/"3" 映射 options[i]
  ├─ question（文本型）  → 整条文本作为 answerQuestion(text)
  ├─ question（表单型）  → M2 用卡片表单；M1 回复"请到 Web 端填写多字段表单"
  ├─ permission          → "允许/拒绝"（或 approve/reject/once/always）
  └─ 多个 pending        → 回复编号列表，让用户先选序号
```

出站渲染（renderer）：

| SessionEvent | 飞书呈现 |
|---|---|
| `question` | 文本卡片：问题 + 编号选项（M1）/ 按钮卡片（M2） |
| `permission` | 权限标题 + "回复 允许 / 拒绝"（M1）/ 按钮（M2） |
| `done` | 正文（卡片 markdown / 纯文本），超长分段 |
| `error` | `⚠ 执行失败：<message>`（截断到 500 字符） |
| `route` | 默认静默（避免噪音），`notifyOn` 可开启 |
| `chunk`/`tool` | M1 不推（见 5.7 流式节流） |

交互事件通过 `interaction.created`（带 channel='feishu'）从事件流到达 renderer，与 done/error 同一出口（outbox），**单一出站通道**是限流与幂等能做对的前提。

### 5.6 命令集（M1）

| 命令 | 行为 |
|---|---|
| `/new` | 结束当前映射（closeSession）并 ensureSession 重建 externalRef 绑定 |
| `/cancel` | `sessions.cancel(sessionId)` → 回复"已取消" |
| `/status` | 会话状态 / 当前 turn / pending 交互 / 路由目标摘要 |

命令在 router 内拦截，不进 Agent（避免把控制语义喂给模型）。

### 5.7 出站可靠性设计（X → 飞书）

#### 幂等

- 每条出站消息生成**确定性 uuid**：`sha1(pluginId:sessionId:turnId:seq:kind)` 截断 50 字符内 → 飞书 1 小时同 uuid 至多发一条。
- 重试（outbox 重投）复用同一 uuid → 网络层重试天然幂等，实现"逻辑上恰好一次"投递。

#### 限流（出站 worker）

```
全局令牌桶（默认 4 QPS，< 官方 5）
  └─ per receive_id 令牌桶（默认 4 QPS）
       └─ 发送失败 429 / 9499 → 读 Retry-After（无则指数退避 1s/2s/4s/8s/16s）
            attempts >= maxAttempts(5) → status=failed + 告警日志（不无限重试）
```

#### 崩溃恢复（plugin_outbox 表）

```
plugin_outbox(
  id TEXT PK,            -- 确定性 uuid
  plugin_id TEXT NOT NULL,
  kind TEXT NOT NULL,    -- 'session' | 'direct' | 'interaction'
  payload_json TEXT NOT NULL,   -- receiveId/receiveIdType/msgType/content/replyMessageId...
  created_at INTEGER, attempts INTEGER DEFAULT 0,
  next_attempt_at INTEGER, status TEXT DEFAULT 'pending',  -- pending|sent|failed
  last_error TEXT, updated_at INTEGER
)
```

- 入队即持久化（与入站快路径同事务风格）；worker 每 500ms 轮询 `status='pending' AND next_attempt_at<=now`。
- 节点重启 → worker 自动续跑 pending 队列（done 回推最多延迟一个重启周期，不丢失）。
- 已投递确认（飞书返回 message_id）→ `status='sent'`，定期清理 24h 前的 sent 记录。

#### token 管理（自研 REST client）

- `tenant_access_token` 缓存至到期前 5 分钟；**单飞刷新**（并发请求合并为一次刷新）。
- 收到 `99991663/99991661`（token 失效）→ 强制刷新后重试一次。
- 刷新失败 → 出站队列暂停（status 保持 pending，next_attempt_at 退避），health=degraded。

### 5.8 飞书侧并发与集群约束（必须写进运维手册）

- **同一 app_id 只允许一个 X 节点启用本插件**（长连接集群模式随机投递；webhook 单回调地址同理）。建议：x-a 启用，x-b `enabled:false`。
- SDK 长连接要求控制台"事件订阅方式 = 使用长连接接收事件"，且**保存配置时有在线连接**（先起插件再保存）。
- 事件回调 3 秒超时由快路径保障；超时重推由 message_id 去重吸收。

---

## 6. X → 飞书：主动发送（机器人代发）

### 6.1 管理 API（M1）

| 接口 | 说明 |
|---|---|
| `POST /api/plugins/feishu/send` | `{receiveIdType:'chat_id'\|'open_id', receiveId, msgType:'text'\|'interactive', content}` → 入 outbox（kind=direct），返回队列 id。管理端鉴权（admin token） |
| `POST /api/plugins/feishu/bind-session` | `{sessionId, chatId}` 把任意 X 会话（如 web 发起的）绑定到飞书会话 → 其 done/error 也推送到该飞书会话（M2） |
| `GET /api/plugins/feishu/status` | 连接状态 / token 状态 / 队列深度 / 最近事件 / 最近错误（admin） |
| `POST /api/plugins/feishu/test` | 自检：刷新 token + 给配置的测试 chat 发一条 ping（admin） |

### 6.2 Agent 工具（M3，方向性设计）

让 X 网络里的 Agent 能"处理飞书工作"（读消息/代发），机制为 **X 作为 MCP 工具宿主**：

```
opencode Agent ──MCP──▶ X MCP Server（PluginHost 的 tool-provider 能力）
                          ├─ feishu_send(receiveId, text)
                          ├─ feishu_reply(sessionChatId, text)
                          └─ feishu_list_chats / feishu_read(chatId, limit)（需另申请只读权限）
```

选 MCP 而非扩展 `plugins/opencode` 的原因：opencode 原生支持 MCP server 配置，改动为零；且该机制对所有宿主（未来 codex 等）通用。本期只预留 `XPlugin.kind='tool-provider'` 与 `ToolRegistrar` 接口位，不实现。

---

## 7. X 核心改造清单（最小侵入）

### 7.1 新增文件

| 文件 | 内容 |
|---|---|
| `src/plugins/types.ts` | 4.1/4.2 全部契约类型 |
| `src/plugins/host.ts` | PluginHost：装配、生命周期、事件分发、路由表、指标汇聚 |
| `src/plugins/store.ts` | plugin_kv / plugin_outbox DAO（复用 `node:sqlite` 句柄，CREATE TABLE IF NOT EXISTS 迁移惯例） |
| `src/config/pluginConfigStore.ts` | config/plugins.json 读写（0600，仿 PeerConfigStore） |
| `src/plugins/feishu/*.ts` | 插件本体 7 个模块（events/api/router/renderer/interaction/outbox/index） |
| `tests/pluginHost.test.ts`、`tests/feishuPlugin.test.ts`、`tests/feishuRenderer.test.ts` | 见第 10 节 |

### 7.2 修改点（均为小改）

| 位置 | 改动 | 说明 |
|---|---|---|
| `src/access/server.ts` | `AccessServerOptions += plugins?: PluginHost`；`handleHttp` 顶部先查插件路由表 | 路由表项带 `auth: 'web'\|'admin'\|'public'`；`public`（webhook 回调）跳过 X 鉴权，由插件自验飞书签名 |
| `src/access/webSessionAdapter.ts` | `session.send` 命令的自动建会话分支接受 `channel` / `externalRef` 透传 | 当前硬编码 `createSession({title})` 落 web 通道；透传后飞书门面可复用同一 adapter（**保持 Web 行为不变**，字段可选） |
| `src/main.ts`（cmdServe） | 装配 PluginConfigStore + PluginHost，接入 start/stop 顺序 | 约 15 行 |
| `src/access/server.ts`（metrics） | /api/metrics 输出合并 `plugins.*` 指标 | 数行 |
| `package.json` | `@larksuiteoapi/node-sdk` 可选依赖 | 仅长连接模式按需 require |
| `config/plugins.example.json` | 示例配置（含脱敏说明） | 惯例对齐 |

### 7.3 门面与 WebSessionAdapter 的复用关系

```
WebSessionAdapter（更名 SessionCommandAdapter 更贴切，可保留旧名）
  · execute(SessionCommand) —— 传输无关的命令语义（append/queue 自动切换在此）
       ▲                              ▲
       │ Web /ws、HTTP /api/sessions   │ PluginHost 构造的 SessionCommandPort
       │                              │ （ensureSession/交互回填直接调 SessionManager，
       │                               │  send 走 adapter 复用语义）
```

## 8. 可观测性与安全

### 8.1 日志与指标

- 全部日志走 `logger.child({ component: 'plugin:feishu' })`，错误用 `errorFields` 展开（对齐 25c1fc5 的链路日志规范）。
- 指标（进 /api/metrics）：`feishu.events.received/deduped/dropped.type/commands`、`feishu.outbox.pending/sent/failed/retries`、`feishu.token.refreshes`、`feishu.connection.state/uptime`。
- 管理 API 状态接口暴露 health 与最近错误（脱敏）。

### 8.2 安全清单

| 风险 | 对策 |
|---|---|
| 凭证泄露 | 独立 0600 配置文件；日志/管理端全脱敏；env 覆盖支持 |
| 伪造入站（webhook） | 签名校验（sha256(timestamp+nonce+key+body)）+ Verification Token 双校验；时间戳偏差 >5min 拒绝（防重放） |
| 伪造入站（长连接） | SDK 通道自带鉴权与加密 |
| 越权用户 | allowlist（users/chats），空=全放行（文档明示生产建议配白名单） |
| 恶意长文本 | 入站截断（40KB）；出站 maxTextLength 分段 |
| 自我回环 | 过滤 `sender_type !== 'user'`；机器人自发消息不触发 receive 事件（官方语义，双保险） |
| 插件拖垮节点 | 4.3 隔离规则；事件回调全部 catch；重队列有界（pending 上限 5000，超限丢弃并告警） |
| webhook 路径无 X 鉴权 | 显式 `auth:'public'` 标记 + 插件内强校验；路由仅接受 POST + 固定 path |

## 9. 部署与运维

```
docker-compose：插件随 x 主容器运行（无新容器）
  volumes: ./config:/app/config        # plugins.json 随挂载生效
  环境变量: FEISHU_APP_ID / FEISHU_APP_SECRET 可选注入

启用步骤（运维手册摘要）：
  1. 飞书开放平台建自建应用 + 机器人能力，申请三权限，订阅 im.message.receive_v1（长连接方式）
  2. config/plugins.json 填 appId/appSecret（0600）
  3. 仅在 x-a 启用（x-b 保持 false）
  4. 重启容器 → 日志确认 "plugin feishu connected"
  5. 单聊机器人发 /status 验证闭环
```

故障排查表（节选）：

| 现象 | 排查 |
|---|---|
| 无任何事件到达 | 控制台订阅方式/事件/权限/版本发布；SDK 连接日志 |
| 收到但不回 | plugin status（waiting？路由失败？outbox failed？） |
| 回复偶发缺失 | outbox failed 记录 + last_error；限流计数 |
| token 报错 | status 接口 token 状态；appSecret 是否被改 |

## 10. 测试策略

| 层 | 内容 |
|---|---|
| 单元 | 去重窗口；令牌桶限流（含 429 退避）；确定性 uuid；文本分段；@ 前缀剥离；命令解析；waiting → 交互映射（选项/文本/权限/多 pending）；渲染器事件 → 消息体 |
| 集成 | 内嵌 fake feishu：注入事件 JSON（真实事件 fixture）→ 断言 ensureSession/send/interaction/outbox 全链路；崩溃恢复：杀 worker 重启重放 pending；幂等：同 message_id 重发只处理一次 |
| 契约 | webhook：challenge 应答、解密、签名校验的向量测试（官方样例密文） |
| e2e 手册 | 真实 app 三场景：单聊问答、群 @ 问答、waiting 中用文本回答问题 |

## 11. 分阶段实施

| 阶段 | 内容 | 验收 |
|---|---|---|
| **M1（试点闭环）** | PluginHost 契约 + feishu 长连接 + ensureSession 映射 + done/error 回推 + 命令 /new /cancel /status + 幂等/限流/outbox/token + 管理状态接口 | 单聊与群 @ 全闭环；kill -9 后不且回复；429 退避生效 |
| **M2（交互与运维）** | question/permission 文本映射 + 卡片渲染(markdown) + webhook 模式 + bind-session 交付绑定 + 流式节流（chunk 聚合，卡片每 2s 更新一次，PUT 消息接口） + 入站 kv 队列持久化重放 | 群内 @ → 提问 → 文本回答 → 继续执行 |
| **M3（工具与生态）** | MCP 工具宿主（feishu_send/read/reply） + 第二个通道插件（钉钉或企微）验证契约普适性 + 外部 npm 插件加载（允许清单） | opencode Agent 直接调用 feishu 工具完成代发 |

## 12. 风险与开放问题

| 风险 | 等级 | 缓解 |
|---|---|---|
| SDK 长连接协议升级破坏兼容 | 中 | 锁定 SDK 版本（package-lock）；webhook 模式作为逃生通道 |
| node:24-alpine 上 SDK 兼容性 | 低 | 纯 JS 依赖预期可用；M1 首个验证项 |
| 群共享会话的上下文污染 | 中 | sessionKeyStrategy 可切；文档明确两种模式语义 |
| 长任务 10 分钟无中间反馈 | 中 | M2 流式卡片节流；executionTimeoutMs 保持不变 |
| 多节点误启用同一 app | 中 | 启动时检测配置冲突不可行（无共享状态）→ 运维手册 + status 接口明示"单节点启用"约束 |
| 飞书云故障 | 低 | 插件降级不影响 X 本体（web/peer 通道照常） |

决策记录（2026-11-29 用户已确认）：

1. ~~群聊默认会话策略选 `chat`（共享）还是 `chat+sender`（每人独立）？~~ **已确认：`chat` 共享**——团队协作语义，群内接力追问共享上下文；隐私敏感场景仍可通过 `sessionKeyStrategy` 切换。
2. ~~`messageFormat` 默认 `card` 还是 `text`？~~ **已确认：`card` 卡片**——markdown 渲染，M2 升级按钮卡片与流式更新；`text` 保留为配置回退项。
3. ~~M3 的 Agent 读消息权限是否申请？~~ **已确认：M3 纳入**——申请 `im:message` 只读 scope，实现 `feishu_read` / `feishu_list_chats`，完成「在 x 中处理飞书工作」的完整闭环。

---

## 附：与既有文档的关系

- 会话/队列/交互语义沿用 `x-system-design.md`、`x-interaction-design.md`、`x-turn-runtime-design.md` 的既有模型，本方案不改变任何 Web/Peer 行为。
- 可靠性模式（outbox、退避重连、错峰重启抖动）借鉴 `issues-2026-11-29-*.md` 三份事故复盘的教训：**终态持久化先于 ACK、幂等键贯穿全链路、退避重连必须留观测日志**。
