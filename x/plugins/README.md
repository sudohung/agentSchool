# X Agent 插件

这里存放各类 Agent 宿主对 X 的接入插件。插件把 X 暴露为宿主原生的工具/能力，让宿主内的 Agent 能够直接发现、调度、取消 X 网络中的任务，而不是自己拼 HTTP。

## 已实现

| 插件 | 宿主 | 状态 |
|---|---|---|
| [`opencode/`](opencode/) | OpenCode 1.x / 2.x | 1.19.3 实测加载；2.x 按 2.4.2 API 实现（Host/setup 集成测试） |

## 设计约定

1. **薄适配**：插件只做「宿主工具 ↔ X HTTP API」的映射，不重复实现路由、会话、Agent 池逻辑。
2. **工具命名**：统一使用 `x_` 前缀，便于模型识别与权限控制。
3. **统一工具契约**（新插件应尽量对齐）：

| 工具 | 作用 |
|---|---|
| `x_status` | 节点健康、本地池、能力、peer 概览 |
| `x_agents` | 可路由的 Agent/peer 与标签 |
| `x_run` | 提交任务并等待结果（可 `wait=false` 异步） |
| `x_send` | 向已有会话追加消息 |
| `x_result` | 查询会话状态与最近消息 |
| `x_cancel` | 取消任务 |
| `x_approve` | 响应权限请求 |
| `x_answer` | 回答 Agent 提问 |
| `x_peers` | 查看 peer 连接（需管理 Token） |

4. **配置来源**：优先宿主插件参数；其次环境变量（`X_BASE_URL` / `X_TOKEN` / `X_AUTH_TOKEN`）；最后默认 `http://127.0.0.1:8788`。
5. **鉴权隔离**：插件使用 X 的访问 Token；`x_peers` 等管理能力需要管理权限的 Token。不要把 Token 写进代码或仓库。
6. **失败可解释**：工具错误返回结构化 JSON，包含 HTTP 状态与 X 的 `error` 文本。

## 新增插件

1. 新建 `plugins/<host>/` 目录，按宿主官方插件规范实现。
2. 复用上述工具契约与配置约定。
3. 在插件 README 中记录：兼容版本、安装步骤、配置示例、工具表、已验证的宿主版本。
4. 为插件编写单元/集成测试：建议用假 Agent 或真实本地 X 节点跑一条 `x_run` 闭环。

## 与 X 的关系

```
宿主 Agent（opencode / codex / ...）
        │  原生工具调用
        ▼
  插件（plugins/<host>）
        │  HTTP（/api/*）
        ▼
        X 节点 ──WSS /peer──▶ 其他 X ──▶ 远端 Agent
```

反向方向（X 把某个 opencode 实例当作 Agent 池成员）由 X 的 `agents.json` + opencode server HTTP 提供，不依赖本目录插件。
