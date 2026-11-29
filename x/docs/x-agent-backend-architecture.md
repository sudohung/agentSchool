# X Agent 多客户端接入架构设计

- 文档状态：评审稿 v2
- 适用范围：`x` 服务 Agent 接入层、AgentPool、SessionManager
- 替代文档：`docs/x-opencode-protocol-design.md`
- 目标：opencode 1.x/2.x/3.x 与未来其他 Agent 客户端统一接入
- 核心原则：厂商适配、协议版本、传输方式三个维度分离

## 1. 背景

X 当前已经支持 opencode 1.x 和 2.x，但实现方式是单类内按版本分支：

- `OpencodeClient` 同时负责 HTTP/SSE、认证、路径、请求体、响应解析、snapshot、事件转换。
- v1/v2 差异分散在多个 `if (version === 'v2')` 分支中。
- `AgentProviderAdapter` 已定义但基本未接入，属于未完成抽象。
- v1 的 `message.updated.properties.info` 解析曾泄漏到 `SessionManager`，导致 v1 回复完成后 target 无法切换。
- 新增 opencode 3.x 需要修改已有版本判断和事件入口。
- 如果未来接入 Claude Code、Codex 或自定义 Agent，当前设计无法直接复用。

上一版设计只解决了“opencode 版本维度”。本版增加“厂商维度”和“传输维度”。

## 2. 设计目标

1. `SessionManager` 不感知任何 Agent 厂商和版本。
2. opencode v1/v2/v3 差异只在 opencode 内部。
3. Claude Code、Codex、自定义 Agent 只新增 Backend，不修改 opencode。
4. 新增 opencode v3 不修改 v1/v2。
5. 不同 Agent 能力不一致时，通过能力声明降级，而不是猜方法是否存在。
6. 保留现有 `AgentClient`、Pool、SessionManager 主体，不做一次性重写。
7. 用第二个 Backend 的合同测试验证抽象，而不是只停留在设计图。

## 3. 非目标

1. 不重写 SessionManager 的 turn、queue、target、消息持久化状态机。
2. 不改变 Web、Peer、Admin 的对外 API。
3. 不引入运行时动态加载协议或插件市场。
4. 不强行统一所有厂商的底层传输。
5. 不为“万能 Agent 协议”做过度抽象。
6. 不改变 opencode 的部署方式。

## 4. 三维模型

```text
Agent Provider  ×  Protocol Version  ×  Transport
```

示例：

| Provider | Version | Transport |
|---|---|---|
| opencode | v1 / v2 / v3 | HTTP + SSE |
| claude-code | native | stdio / process |
| codex | native | stdio / process |
| custom-http | v1 | HTTP + SSE |
| custom-ws | v1 | WebSocket |

三个维度必须解耦：

- Provider 决定“接哪个厂商”。
- Protocol Version 决定“同一厂商的 API 差异”。
- Transport 决定“消息怎么传”。

不能把 Claude Code 塞进 OpenCodeProtocol，也不能要求所有 Provider 共用同一种 Transport。

## 5. 总体架构

```text
SessionManager / TurnRuntime
        |
        | AgentEvent / AgentCapabilities
        v
AgentClient（统一运行时）
        |
        v
AgentBackendRegistry
        |
        +-- OpenCodeBackend
        |     +-- OpenCodeProtocolRegistry
        |     |     +-- V1Protocol
        |     |     +-- V2Protocol
        |     |     +-- V3Protocol
        |     +-- HttpSseTransport
        |
        +-- ClaudeCodeBackend
        |     +-- StdioTransport
        |
        +-- CustomHttpBackend
              +-- HttpTransport
```

## 6. 分层职责

| 层 | 只负责 | 不负责 |
|---|---|---|
| `AgentClient` | 统一会话、发送、终止、交互、快照、事件 | 厂商路径、原始字段 |
| `AgentBackend` | 厂商配置、传输选择、事件映射 | X turn、queue、target |
| `AgentProtocol` | 同一厂商的版本差异 | 跨厂商复用 |
| `Transport` | HTTP/SSE、stdio、WebSocket | 业务事件解析 |
| `AgentBackendRegistry` | Backend 注册与创建 | 业务状态 |
| `SessionManager` | turn、target、queue、消息持久化 | Agent 厂商和版本细节 |

传输层原则：

- `HttpSseTransport` 可被 opencode 和 custom-http 复用。
- `StdioTransport` 服务 Claude Code、Codex 等本地进程客户端。
- 不做“万能 Transport”，避免被最低能力拖累。

## 7. 统一运行时契约

保留 `AgentClient` 名称，减少业务层改动，但类型全部厂商中立。

```ts
export type AgentSessionId = string;

export interface AgentClient {
  readonly provider: string;
  readonly capabilities: AgentCapabilities;

  health(): Promise<boolean>;

  createSession(input?: CreateAgentSessionInput): Promise<{ id: AgentSessionId }>;

  prompt(
    sessionId: AgentSessionId,
    text: string,
    input?: AgentPromptInput,
  ): Promise<PromptReceipt>;

  abort(sessionId: AgentSessionId): Promise<void>;

  respondInteraction?(
    sessionId: AgentSessionId,
    interactionId: string,
    input: AgentInteractionResponse,
  ): Promise<void>;

  snapshot?(
    sessionId: AgentSessionId,
    input: AgentSnapshotInput,
  ): Promise<AgentSnapshot>;

  catalog?(): Promise<AgentCatalog>;

  onEvent(listener: (event: AgentEvent) => void): () => void;
  startEvents(): void;
  stopEvents(): void;
}
```

`AgentClient` 中不允许出现：

- `OpencodeEvent`
- `OpencodeSnapshotAnchor`
- `ocSessionId`
- `version: 'v1' | 'v2'`
- `properties.info`
- `data.sessionID`

## 8. 能力声明

不同客户端能力差异必须显式声明。

```ts
export interface AgentCapabilities {
  streaming: boolean;
  sessions: boolean;
  sessionReuse: boolean;
  snapshot: boolean;
  abort: boolean;
  permission: boolean;
  question: boolean;
  modelSelection: boolean;
  agentSelection: boolean;
  workdirSelection: boolean;
  catalog: boolean;
  reconnectRecovery: 'snapshot' | 'replay' | 'none';
}
```

使用方式：

- `snapshot=false`：不调用 snapshot，依赖 idle / watchdog。
- `sessionReuse=false`：每轮创建新会话，历史由 X 注入。
- `permission=false`：不会产生权限事件。
- `question=false`：不会产生交互事件。
- `modelSelection=false`：Admin 隐藏模型选择。
- `reconnectRecovery='none'`：断线后等待新事件或超时。

SessionManager 只根据 capability 降级，不根据 provider 名称写分支。

## 9. 统一事件模型

```ts
export type AgentEvent =
  | {
      type: 'message.part.updated';
      sessionId: AgentSessionId;
      messageId: string;
      partId: string;
      part: AgentPart;
    }
  | {
      type: 'message.updated';
      sessionId: AgentSessionId;
      messageId: string;
      finish?: string;
      error?: string;
    }
  | {
      type: 'session.idle';
      sessionId: AgentSessionId;
      messageId?: string;
    }
  | {
      type: 'session.error';
      sessionId: AgentSessionId;
      message: string;
    }
  | {
      type: 'session.interrupted';
      sessionId: AgentSessionId;
    }
  | {
      type: 'interaction.requested';
      sessionId: AgentSessionId;
      interaction: AgentInteraction;
    };
```

事件合同要求：

1. 每个 prompt 最终必须产生一次 `session.idle` 或 `session.error/session.interrupted`。
2. 如果客户端没有 idle 事件，由 Backend 在 prompt 完成或进程退出时合成。
3. 没有流式能力的客户端，可以一次性产生完整文本 part，再产生 idle。
4. SessionManager 不解析任何 Provider 原始字段。

## 10. 事件映射

| Provider | 原始事件 | 统一事件 |
|---|---|---|
| opencode v1 | `message.part.updated` | `message.part.updated` |
| opencode v1 | `message.updated.properties.info` | `message.updated` |
| opencode v1 | `session.status.idle` | `session.idle` |
| opencode v2 | `session.text.delta` | `message.part.updated` |
| opencode v2 | `session.execution.succeeded` | `session.idle` |
| opencode v2 | `session.execution.failed` | `session.error` |
| claude-code | stdout JSON line | 按同一合同映射 |
| custom-http | SSE / JSON | 按同一合同映射 |

映射必须发生在 Backend 或 Protocol 内部，不能进入 SessionManager。

## 11. Backend 接口

```ts
export interface AgentBackend {
  readonly provider: string;
  readonly transport: 'http-sse' | 'stdio' | 'websocket' | 'custom';

  validate(profile: AgentProfileConfig): void;
  create(profile: AgentProfileConfig, logger: Logger): AgentClient;
}
```

```ts
export class AgentBackendRegistry {
  register(backend: AgentBackend): void;
  create(profile: AgentProfileConfig): AgentClient;
  list(): AgentBackendDescriptor[];
}
```

Pool 改造：

- 不再直接 `new OpencodeClient()`。
- 改为 `backendRegistry.create(profile)`。
- Pool 只保留 profile、provider、能力、健康状态。
- opencode 的 `baseUrl/token/password/version` 由 OpenCodeBackend 解析。

## 12. OpenCodeBackend 设计

```text
OpenCodeBackend
  +-- OpenCodeProtocolRegistry
  |     +-- V1Protocol
  |     +-- V2Protocol
  |     +-- V3Protocol
  +-- HttpSseTransport
  +-- OpenCodeConfig
```

OpenCodeBackend 创建流程：

1. 校验 opencode 配置。
2. 根据显式配置或 `/api/info` 探测协议版本。
3. 创建对应 Protocol。
4. 创建 HttpSseTransport。
5. 返回实现 AgentClient 的 OpenCodeClient 门面。

职责隔离：

- 修改 `opencode/v1` 不影响 `v2`。
- 修改 `opencode/v2` 不影响 `v1`。
- 新增 `opencode/v3` 只新增目录和注册项。
- 其他 Backend 不需要知道 OpenCodeProtocol 的存在。

## 13. 配置模型

迁移期保持向后兼容：

```ts
export interface AgentProfileConfig {
  id: string;
  provider?: string;          // 默认 opencode
  instanceId: string;
  tags: string[];
  maxConcurrency: number;
  enabled: boolean;

  // opencode 兼容字段
  baseUrl?: string;
  token?: string;
  password?: string;
  version?: OpencodeVersion;
  model?: string;
  agent?: string;
  workdir?: string;

  // 新 Provider 扩展
  providerOptions?: Record<string, unknown>;
}
```

最终推荐判别联合：

```ts
type AgentProfileConfig =
  | OpenCodeProfileConfig
  | ClaudeCodeProfileConfig
  | CustomHttpProfileConfig;
```

规则：

- 没有 `provider` 时默认 `opencode`。
- 原 `baseUrl/token/password/version` 继续可用。
- 新 Provider 使用自己的 zod schema 校验。
- Pool 只保存 provider 和配置指纹，不持有厂商字段。
- 密钥只进入 Backend，不进入日志和前端。

## 14. SessionManager 改造

| 当前 | 目标 |
|---|---|
| `ocSessionId` | `agentSessionId` |
| `OpencodeEvent` | `AgentEvent` |
| `OpencodeSnapshotAnchor` | `AgentSnapshotAnchor` |
| `getSessionSnapshot` 存在性判断 | `capabilities.snapshot` |
| `localSessions` | `agentSessions`，key 为 X session + profile |
| v1/v2 原始字段解析 | 移入 Backend/Protocol |
| `replyPermission/answerQuestion` | 统一 interaction 或保留兼容方法 |

SessionManager 保留：

- turn 状态机；
- queue；
- target 锁定；
- 消息持久化；
- 历史补发；
- 超时与迟到结果恢复。

SessionManager 删除：

- provider 名称判断；
- 版本判断；
- 原始事件字段解析。

## 15. 会话与 target 身份

每个 X session 可以绑定多个 target：

- key：`xSessionId + profileId`
- value：`provider + agentSessionId`

规则：

1. 不同 target 的 agentSessionId 不能串用。
2. 切回原 target 时可以复用该 target 自己的 agentSession。
3. Provider 变了，必须废弃旧 agentSessionId。
4. 历史补发由 X 统一生成，不依赖 Provider。
5. 无 session 能力的 Provider，由 Backend 合成稳定 ID。

数据库建议：

- `sessions.agentSessionId` 继续使用。
- 增加 `provider`、`providerVersion`。
- `profileId` 继续作为 target 标识。

## 16. 能力降级

| 能力 | 有 | 没有 |
|---|---|---|
| snapshot | 用快照恢复终态 | idle / watchdog |
| sessionReuse | 复用 Provider 会话 | 每轮新建会话 |
| abort | 调用远端终止 | 本地标记取消 |
| permission | 展示权限交互 | 不产生事件 |
| question | 展示问题交互 | 不产生事件 |
| catalog | 动态加载模型/Agent | 手填或隐藏 |
| streaming | 增量渲染 | 一次性渲染 |

降级逻辑必须由 capability 驱动，不能出现 `if (provider === 'claude-code')`。

## 17. 扩展矩阵

| 改动 | OpenCode | 其他 Backend | SessionManager |
|---|---|---|---|
| 修改 opencode v1 | 影响 | 不影响 | 不影响 |
| 修改 opencode v2 | 影响 | 不影响 | 不影响 |
| 新增 opencode v3 | 不影响 v1/v2 | 不影响 | 不影响 |
| 新增 Claude Code | 不影响 | 新增 | 不影响 |
| 新增 Custom HTTP | 不影响 | 新增 | 不影响 |
| 修改 AgentEvent | 可能 | 可能 | 可能 |
| 修改 AgentClient | 可能 | 可能 | 可能 |

公共契约变更需要全量回归，这是合理的共享边界。

## 18. 迁移计划

### Phase 1：厂商中立化

- `OpencodeEvent` 改为 `AgentEvent`。
- `OpencodeSnapshot*` 改为 `AgentSnapshot*`。
- `ocSessionId` 改为 `agentSessionId`。
- 保留类型别名，降低一次性改动风险。

### Phase 2：引入 AgentBackend

- 新增 `AgentBackendRegistry`。
- `OpenCodeBackend` 包装现有 OpencodeClient。
- Pool 改为通过 Registry 创建 client。
- 行为保持不变。

### Phase 3：opencode 版本隔离

- 实现 OpenCodeProtocol v1/v2。
- 删除 OpencodeClient 内版本分支。
- 建立 v3 扩展点。

### Phase 4：第二个 Backend 验证

先做最小 `EchoBackend` 或 `CustomHttpBackend`：

- 支持 createSession。
- 支持 prompt。
- 产出 text part 和 idle。
- 跑同一套 Backend 合同测试。

只有第二个 Backend 能无痛接入，抽象才算成立。

### Phase 5：真实厂商接入

- Claude Code、Codex、自定义 Agent。
- 只新增 Backend，不修改 opencode。
- 补充跨 Provider target 切换测试。

## 19. 测试策略

### 19.1 Backend 合同测试

同一套测试跑所有 Backend：

- health；
- createSession；
- prompt；
- idle 终态；
- error；
- abort；
- interaction；
- snapshot；
- catalog。

### 19.2 事件 golden 测试

- opencode v1 真实 SSE fixture；
- opencode v2 真实 SSE fixture；
- Claude Code stdout fixture；
- custom-http fixture；
- 断言统一转换为 AgentEvent。

### 19.3 跨 Provider 集成测试

- 同一 X session 从 opencode 切到 custom backend。
- 历史正确注入。
- 切回 opencode 时复用原 provider session。
- 不串用 agentSessionId。
- target 正常释放。

### 19.4 能力降级测试

- 无 snapshot 时 target 可释放。
- 无 sessionReuse 时新建会话。
- 无 abort 时本地取消。
- 无 permission 时无交互面板。

## 20. 风险与取舍

| 风险 | 对策 |
|---|---|
| 抽象过度 | 只抽象厂商、版本、传输三个稳定边界 |
| 文件增多 | 版本目录独立，公共工具保持最小 |
| 行为漂移 | Backend 合同测试 + 事件 golden |
| 配置复杂 | 迁移期兼容旧字段，新 Provider 用独立 schema |
| 第二个 Backend 迟迟不落地 | Phase 4 用最小 EchoBackend 验证 |
| 公共合同变化 | 全 Backend 回归，不追求虚假的完全隔离 |

关键取舍：

- 不采用“通用请求映射表”，因为 prompt、interaction、snapshot 语义差异太大。
- 不采用“每个厂商继承 OpencodeClient”，因为会复制传输和重连。
- 采用“Backend 厂商适配 + Protocol 版本策略 + Transport 传输”的组合。

## 21. 验收标准

1. SessionManager 中不存在 Provider 名称和版本判断。
2. SessionManager 中不存在原始事件字段解析。
3. AgentClient 中不存在 opencode 专属类型。
4. 修改 opencode v1 不修改 v2 目录。
5. 新增 opencode v3 不修改 v1/v2。
6. 新增其他 Backend 不修改 opencode。
7. 第二个 Backend 通过同一套合同测试。
8. v1 回复完成后 target 可立即切换。
9. 现有 34 文件 / 181 用例无回归。
10. 文档包含新增 Provider 和新增版本 checklist。

## 22. 新增 Provider Checklist

1. 新建 `src/providers/<provider>/backend.ts`。
2. 实现 `AgentBackend` 和 `AgentClient`。
3. 定义 `AgentCapabilities`。
4. 实现 Provider 原始事件到 `AgentEvent` 的映射。
5. 实现交互和 snapshot 能力，或声明不支持。
6. 在 `AgentBackendRegistry` 注册。
7. 在配置增加 provider 标识。
8. 跑 Backend 合同测试。
9. 跑跨 Provider target 切换测试。
10. 不修改 opencode 目录。

## 23. 新增 opencode 版本 Checklist

1. 新建 `src/providers/opencode/v3/`。
2. 实现 `V3Protocol`。
3. 实现 `v3/events.ts`、`v3/snapshot.ts`。
4. 在 OpenCodeProtocolRegistry 注册。
5. 增加 v3 SSE golden fixture。
6. 复用 OpenCodeProtocol 合同测试。
7. 增加 v3 idle/target 切换测试。
8. 不修改 v1/v2 协议实现。

## 24. 当前代码映射

| 当前实现 | 目标位置 |
|---|---|
| `OpencodeClient` 传输部分 | `HttpSseTransport` |
| `OpencodeClient` 版本分支 | `OpenCodeProtocol` 各版本 |
| `translateV2Event` | `opencode/v2/events.ts` |
| `parseV1Snapshot` | `opencode/v1/snapshot.ts` |
| `parseV2Snapshot` | `opencode/v2/snapshot.ts` |
| `SessionManager` 原始解析 | 下沉到 Protocol |
| `AgentProviderAdapter` | 删除或由 Backend 替代 |
| Pool 内 `new OpencodeClient` | `AgentBackendRegistry.create` |

## 25. 最终结论

本设计把 X 的 Agent 接入拆成三个稳定维度：

1. 厂商：OpenCode、Claude Code、Codex、Custom。
2. 版本：每个厂商自己的协议版本。
3. 传输：HTTP/SSE、stdio、WebSocket。

扩展规则：

- 新增 opencode 版本：只加 opencode 内部 protocol。
- 新增其他 Agent：只加 Backend。
- 修改某个厂商：不触碰其他厂商。
- 公共事件和能力合同变更：全量回归。

这样既能解决 opencode 1.x/2.x 现有兼容问题，也能支撑后续接入其他 Agent 客户端。
