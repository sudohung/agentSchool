# X 任务清单

> 已按设计完成 v0.1 实现，全部测试通过（51 cases）。未实现项明确列在末尾。

## M0 脚手架 ✅

- [x] Node + TypeScript 工程（package.json、tsconfig、vitest）
- [x] 目录骨架 `src/protocol|connection|decision|pool|access|session|store`
- [x] 配置加载与 Zod 校验（x.json、agents.json、peers.json、身份密钥）
- [x] CLI：`init`、`keygen`、`identity`、`peer-add`
- [x] SQLite 初始化与 DAO（peers/capabilities/sessions/messages/pending_events）
- [x] Dockerfile + docker-compose（x + opencode-1..N）

## M1 协议与本地链路 ✅

### 协议

- [x] 信封类型与 Zod 校验
- [x] 消息类型枚举与 payload 定义（20 类）
- [x] 编解码 + 版本 + 大小上限（1MB）
- [x] 测试：序列化/非法消息/自寻址/超大消息

### 握手与连接

- [x] `hello → challenge → auth → auth_ok → ACTIVE`
- [x] RSA-OAEP 包裹 AES-256-GCM 会话密钥
- [x] nonce 一次性 + TTL + 限频
- [x] 公钥指纹固定校验
- [x] 连接状态机
- [x] 心跳 15s / 3 次超时 / 指数退避重连
- [x] 消息去重（LRU + TTL）
- [x] 测试：握手成功、重放、指纹错误、协议/节点不匹配

### Agent 池

- [x] OpencodeClient（健康、会话、prompt、abort、权限、SSE 事件）
- [x] 健康检查与熔断
- [x] 全局/实例信号量 + 会话串行/粘性
- [x] question/permission 透传与审批
- [x] 本地多轮复用同一 opencode session

### 决策层

- [x] 能力注册表（本地 + 远端同步）
- [x] 路由流水线（显式 → 本地标签 → 远端标签 → LLM → 回问）
- [x] 路由解释候选列表
- [x] 上下文预算 + 摘要

### 接入层与前端

- [x] `WS /ws` 鉴权与事件推送
- [x] HTTP API（sessions/messages/capabilities/peers/metrics/approvals）
- [x] Web：会话列表、流式消息、路由卡片、审批、能力面板
- [x] 管理后台：连接列表、新增/连接/断开/删除连接，实时持久化 `config/peers.json`
- [x] 启动读取 peer 配置并主动连接；不可达/无配置跳过，不阻塞启动
- [x] Bearer/Cookie token 鉴权（Web 与 peer 隔离）

### 端到端

- [x] 本地：Web/HTTP → 决策 → opencode → 流式回显 → 取消/审批
- [x] 自动化集成测试（假 opencode）

## M2 联邦 ✅

- [x] PeerLink 建连/断线重连/状态持久化
- [x] 能力上报与增量替换（TTL/版本）
- [x] `session.open/accept/reject`
- [x] 会话级透传与多轮复用
- [x] `chunk/tool/question/permission/answer` 双向透传
- [x] `done/error/cancel` 与远端会话 idle TTL
- [x] 断线后按 `corrId/seq` 的补推基础（幂等去重）
- [x] 1 跳限制
- [x] 集成测试：两节点跨网任务、多轮、错误公钥拒绝

## M3 加固 ✅

- [x] 结构化日志（JSON，可带 traceId）
- [x] 指标接口 `/api/metrics`（uptime、内存、会话、池、peer）
- [x] 会话审计视图（历史消息 + 路由记录）
- [x] 配置校验与启动自检
- [x] 部署文档（README + Docker Compose）

## M4 插件化 ✅

- [x] `plugins/` 插件目录与统一工具契约
- [x] OpenCode 插件：构建/加载验证（OpenCode 1.19.3 实测）、工具注册
- [x] OpenCode 2.x 兼容：同一入口混合导出（1.x `server` / 2.x `setup`），Host.resolve 与 setup 集成测试
- [x] 插件配置：host options + 环境变量回退（`X_BASE_URL`/`X_TOKEN` 等）
- [x] 插件集成测试：状态、Agent 发现、同步/异步任务、结果与 peer
- [x] 文档：安装、配置、工具表、验证与排查

## 未实现（后置）

- [ ] 对外 MCP 接口（OpenCode 已通过插件工具接入）
- [ ] 多跳 A→B→C 与并行 fan-out/聚合
- [ ] 动态 peer 发现与协议版本协商/灰度
- [ ] 真实网络抖动下的补推回放完善（当前为去重 + seq 基础能力）
- [ ] 多租户/细粒度 RBAC
