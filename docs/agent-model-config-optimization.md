# 模型配置优化方案（X + agentBot）

> 背景：多次出现 `Model unavailable: <provider>/<model>`，且"页面下拉选过 / 已经改过配置"仍然报错。
> 本文给出问题归因、优化方案、实施清单与验收标准。

## 1. 现状与根因

| # | 现象 | 根因（代码位置） |
|---|---|---|
| R1 | 改了配置，老会话仍用旧模型 | opencode **v2 会话创建时固化 model**，后续 `prompt` 不再传 model；agentBot 按 `chatId` 复用会话（`agentBot/src/agent/session-manager.js` `#sessionMap`），配置只影响新建会话 |
| R2 | 下拉选过还是错 | 管理页"模型"是 `<input list=datalist>`，**只是候选提示**；保存只校验非空，不校验模型是否存在（`x/src/access/server.ts#parseProfileInput`、`agentBot/src/config/bot-config.js#saveBotConfig`） |
| R3 | provider/模型改名后旧值变废值 | `qwenplatform` → `qianwen-token-plan-personal`；fuyao 下只有 `fuyao-coding-high/-max/...`，没有 `fuyao-coding` |
| R4 | X 加载模型偶发 0 个且无提示 | `opencodeClient.getOptionalJson()` 吞掉 401/超时，只在 debug 打印（`x/src/pool/opencodeClient.ts`） |

## 2. 优化目标

1. **可校验**：保存模型配置时校验其在该 opencode 实例上真实存在，不合法直接拒绝并给出可用模型。
2. **可自愈**：配置变更后老会话自动对齐（无需用户 `/new`），修复"改过不生效"。
3. **可见**：模型拉取失败/配置里有失效模型时，界面明确提示原因，而不是静默 0 或空列表。

## 3. 方案

### 3.1 agentBot

| 编号 | 改动 | 文件 |
|---|---|---|
| A1 | 新增 `ensureSessionModel(sessionId)`：v2 下 GET 会话当前 model，与 agent 配置不一致时 `PATCH /api/session/:id` 对齐；`sendMessage()` v2 分支调用（失败降级为告警，不阻断发送） | `src/agent/opencode-agent.js` |
| A2 | 保存配置强校验：`POST /api/config` 用实时/缓存 provider 列表校验每个 preset 的 `provider/model` 与 `defaultKey`，非法返回 400 + 可用模型示例；实例不可达时只告警不阻断 | `src/admin/admin-server.js`、`src/config/bot-config.js` |
| A3 | 管理页可视化：拉取模型后自动比对表格里每一行，标红不可用项并提示"共 N 个模型不可用" | `src/admin/admin-server.js`（内嵌页面脚本） |
| A4 | 启动/重载时把失效 preset 打到日志 warn，便于排障 | `src/agent/agent-registry.js` 或 `admin-server` 校验复用 |

### 3.2 X

| 编号 | 改动 | 文件 |
|---|---|---|
| B1 | profile 保存校验 model：填了 `model` 时用该 baseUrl 的 catalog 校验，不存在返回 400 + 可用模型清单（catalog 不可用时仅告警放行） | `src/access/server.ts` |
| B2 | catalog 结果可见化：模型为空时返回 `warning` 说明（认证/超时/实例不兼容），前端状态栏展示 | `src/access/server.ts`、`web/admin.js` |

## 4. 验收标准

| 编号 | 验收方式 |
|---|---|
| A1 | 用假 v2 server 断言：会话 model 不一致时发 `PATCH /api/session/:id`（body `{model:{providerID,id}}`），一致时不发；`sendMessage` 前必定对齐 |
| A2 | `POST /api/config` 传 `qwenplatform/qwen4-max` → 400 且提示可用模型；传合法值 → 200 |
| A3 | 页面加载后失效行有 `is-invalid` 标记且状态栏显示数量（人工/脚本检查 DOM） |
| B1 | `POST /api/admin/agents` 传 `model: fuyao/fuyao-coding` → 400 并列出可用模型；传 `fuyao/fuyao-coding-high` → 201 |
| B2 | catalog 模型为空时响应包含 `warning` 字段 |
| 回归 | X：`npm run typecheck` + `npm test` 通过；agentBot：`node --check` + 自测脚本通过 |

## 6. 实施完成情况（2026-12-02）

| 编号 | 状态 | 关键改动 |
|---|---|---|
| A1 | ✅ | `agentBot/src/agent/opencode-agent.js` 新增 `ensureSessionModel()`，`sendMessage()` v2 分支发送前调用；实证：`qwenplatform/qwen4-max-preview → fuyao/fuyao-coding-high` |
| A2 | ✅ | `agentBot/src/admin/admin-server.js` 新增 `validateModelPresets()`，`POST /api/config` 强校验，非法 400 并列出该 provider 可用模型 |
| A3 | ✅ | 管理页 `markInvalidRows()`：失效行输入框标红 + 提示“有 N 个 preset 的模型不存在”；Playwright 实测边框 `rgb(217,48,37)` |
| A4 | ✅ | `GET /api/config` 返回 `modelIssues` / `modelIssuesChecked`（基于模型缓存，不阻塞） |
| B1 | ✅ | `x/src/access/server.ts` 新增 `validateProfileModel()`：非法模型 400 + 同 provider 可用示例 |
| B2 | ✅ | catalog 为空时返回 `warning`，`web/admin.js` 状态栏展示 |
| 额外 | ✅ | **根因修复**：两端模型归一化都取 `modelID`（基础名），实际应取 `id`（具体模型）。X `shared.ts`、agentBot `buildV2Catalog()` 已改为取 `id`；这是“下拉选了还是不可用”的真正原因 |

### 验证证据

- agentBot：`npm test` → 10 passed（含 `buildV2Catalog`、`validateModelPresets`、`ensureSessionModel` 与假 v2 服务交互、不可达降级）
- agentBot 真实实例：会话 `ses_dcb14d61…` `qwenplatform/qwen4-max-preview` → `fuyao/fuyao-coding-high`（`ensureSessionModel` 返回 changed:true）
- X：`tsc --noEmit` 通过；临时实例 18788/18789 E2E：非法模型 400、合法 201、catalog 58 个具体模型 id
- 线上部署后：X catalog fuyao 值为 `fuyao/fuyao-coding-high…`；非法保存 400、合法 201；agentBot `/api/models` 返回具体 id、`modelIssues: []`、非法保存 400
- 存量修复：X 两个 profile（`oc-inner-react-4104`、`oc-wsl-main-4096`）模型改为 `fuyao/fuyao-coding-high`；agentBot 5 个 preset 的 provider/模型名修正；3 个历史坏会话已对齐

## 7. 不做的事


- 不改变 opencode 本身行为、不改 provider 配置。
- 不删除历史会话；模型对齐只改会话的 model 字段。
- 不在保存路径强制依赖实例可达（不可达时降级告警，避免离线无法保存配置）。
