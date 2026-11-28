# X plugin for OpenCode

把 X 接入 OpenCode：OpenCode 内的 Agent 通过原生工具调用 `x_run` / `x_result` / `x_approve` 等，直接使用 X 的本地与跨节点 Agent 网络。

- 宿主兼容：**OpenCode 1.19.3 实测加载通过**；**OpenCode 2.x（`@opencode/plugin@2.4.2`）按官方插件 API 实现并通过 Host 解析/setup 集成测试**
- 插件入口：`dist/index.js`
- 双版本策略（同一入口，默认导出混合对象）：
  - 1.x 读取 `default.server`（legacy hook API）
  - 2.x 读取 `default.setup`（`Plugin.define` 兼容的 setup，多余字段由官方 Schema 忽略）
  - 1.x 的工具代码在 `server()` 内**动态导入**，2.x 加载时不会引入 1.x SDK
- 只做薄适配：所有能力走 X 的 HTTP API，不在插件内重复实现路由/会话

## 构建

```bash
cd x/plugins/opencode
npm install
npm run build        # 输出 dist/index.js
npm run typecheck    # 可选
```

> `npm install` 对 `msgpackr-extract` 的 install script 警告可忽略，插件构建不依赖它。

## 配置

### OpenCode 1.x

使用 **`plugin`**（单数），路径指向本目录（目录内有 `package.json`）：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    [
      "/workspace/agentHarness/agentSchool/x/plugins/opencode",
      {
        "baseUrl": "http://127.0.0.1:8788",
        "adminBaseUrl": "http://127.0.0.1:8789",
        "token": "change-me",
        "defaultTags": ["java"],
        "timeoutMs": 600000,
        "pollMs": 1000
      }
    ]
  ]
}
```

### OpenCode 2.x

使用 **`plugins`**（复数）与对象形式；也可以把本目录放到 `.opencode/plugins/` 下自动发现：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/workspace/agentHarness/agentSchool/x/plugins/opencode",
      "options": {
        "baseUrl": "http://127.0.0.1:8788",
        "adminBaseUrl": "http://127.0.0.1:8789",
        "token": "change-me",
        "defaultTags": ["java"]
      }
    }
  ]
}
```

- 项目级配置：`<project>/.opencode/opencode.json`
- 全局配置：`~/.config/opencode/opencode.json`
- 相对路径按声明它的配置文件解析；目录必须是包含 `package.json` 的插件目录。
- 2.x 自动发现：`.opencode/plugins/<dir>/` 或 `~/.config/opencode/plugins/<dir>/`

也可以用环境变量（不写 options 时）：

| 变量 | 说明 | 默认 |
|---|---|---|
| `X_BASE_URL` / `X_URL` | X Web 接入地址 | `http://127.0.0.1:8788` |
| `X_ADMIN_BASE_URL` / `X_ADMIN_URL` | X 管理端地址；`x_peers` 使用 | Web 端口为 8788 时自动推断 8789 |
| `X_TOKEN` / `X_AUTH_TOKEN` | 访问 Token | 无 |
| `X_TIMEOUT_MS` | `x_run` 默认等待上限 | `600000` |
| `X_POLL_MS` | 轮询间隔（最小 200） | `1000` |
| `X_DEFAULT_TAGS` | 逗号分隔的默认路由标签 | 无 |
| `X_DISABLED` | `1` 时不注册工具 | 无 |

## 工具

| 工具 | 说明 |
|---|---|
| `x_status` | 节点健康、本地 opencode 池、能力注册表、peer |
| `x_agents` | 可路由 Agent 与 `local:<id>` / `peer:<id>` 目标 |
| `x_run` | 提交任务并等待结果；`wait=false` 时立即返回 `sessionId` |
| `x_send` | 向已有会话追加消息（流式事件由 X 侧处理） |
| `x_result` | 查询状态、最新回答、最近消息 |
| `x_cancel` | 取消本地执行或通知远端 X 取消 |
| `x_approve` | 响应权限请求 `{permissionId, response: once\|always\|reject}` |
| `x_answer` | 回答 Agent 提问 `{questionId, text}` |
| `x_peers` | 查看 peer 连接（走管理端 `adminBaseUrl`，需要管理 Token） |

典型用法（Agent 视角）：

- 不确定用谁：先 `x_agents`，按标签选择。
- 单次任务：`x_run({ text, tags: ["java"] })`。
- 指定节点：`x_run({ text, target: "peer:x-b" })`。
- 长任务：`x_run({ text, wait: false })` → `x_result({ sessionId })`。
- 需要审批：`x_run` 返回 `status=waiting` → 用 `x_approve` / `x_answer` 继续。

## 验证是否加载

OpenCode 1.x：

```bash
opencode debug config | grep -A5 '"plugin"'
opencode serve --port 4199
curl "http://127.0.0.1:4199/experimental/tool/ids?directory=$PWD"
```

工具列表应包含 `x_status`、`x_agents`、`x_run`、`x_send`、`x_result`、`x_cancel`、`x_approve`、`x_answer`、`x_peers`。

OpenCode 2.x：

```bash
opencode debug config | grep -A8 '"plugins"'
```

2.x 通过包 `exports["./server"]` 解析入口，并读取默认导出的 `{ id, setup }`；工具以命名空间 `x` 注册，模型侧名称为 `x_status` 等。

也可以启动 OpenCode 并让它调用 `x_agents`，确认能连到本机 X。

## 故障排查

| 现象 | 排查 |
|---|---|
| 工具不出现 | 是否执行过 `npm run build`；配置路径是否指向包含 `package.json` 的目录；`opencode serve` 是否没有加 `--pure`（`--pure` 会禁用外部插件） |
| 所有工具返回 401 | `token` 与 X `config/x.json` 的 `authToken` 不一致 |
| `x_peers` 返回 401/403 | 该工具需要管理 Token，确认 X 侧权限 |
| `x_run` 返回 `status=waiting` | Agent 在等待权限/回答，使用 `x_approve` / `x_answer`，或 `x_result` 查看 |
| `x_run` 超时 | 改用 `wait=false` + `x_result`，或提高 `timeoutMs` |
| 连接失败 | 确认 X 已启动：`curl http://127.0.0.1:8788/api/health` |

## 说明

- 本插件是 **OpenCode → X** 方向（把 X 当工具/子 Agent 网络）。
- **X → OpenCode** 方向由 X 的 `config/agents.json` 直接连接 opencode server 实现，无需插件。
- 未实现插件侧 WSS peer 桥接（作为 X 原生 peer 暴露 OpenCode 会话）；当前用 X 的 agents 池即可。
- 2.x 运行验证：本环境无法执行 2.x 平台二进制，已使用 `@opencode/plugin@2.4.2` 的 `Host.resolve`、官方 Module Schema 与 setup/工具级集成测试验证；1.19.3 已做真实加载验证。
