# X 目标功能：子目标拆分与逐个验收设计

> 版本：v1 设计稿（待评审）
> 代码基线：`agentSchool/x`（当前 Goal Loop 已上线：`goal_tasks` / `goal_rounds` / `GoalManager` / `GoalJudge`）
> 关联设计：`docs/x-goal-loop-design.md`

---

## 1. 需求理解

用户给一个大目标后，可选择「先拆分子目标」：

```
大目标
  → 内部决策 Agent 拆解为 N 个子目标
  → 用户逐个确认每个子目标，并回答该子目标的澄清问题
  → 全部确认后持久化
  → 按顺序执行：
       子目标 1（普通 Agent 多轮 + 决策 Agent 评审）
         → 通过 → 子目标 2
         → 未通过 → 继续当前子目标
  → 全部通过 → 结束
```

与现有 Goal Loop 的关系：

- **不改变现有直连模式**：不开启拆分时，行为和现在完全一致。
- 开启拆分后，执行层仍复用现有「普通 Agent + 内置决策 Agent + 用户补充」的循环，只是每轮 Prompt 增加「当前子目标」上下文，评审对象从「整体目标」变成「当前子目标 + 整体一致性」。

---

## 2. 核心设计原则

1. **拆分是可选增强，不是默认路径**：`mode = direct | subgoals`，老目标默认 `direct`。
2. **拆分由内部决策 Agent 完成**：复用内置决策 profile（默认 `x-router`），不占用 worker 会话，不调用工具。
3. **用户必须逐个确认**：每个子目标都要经过「确认 + 回答澄清问题」才进入执行；未确认的子目标不允许执行。
4. **串行执行**：默认按 `seq` 顺序执行，当前子目标通过评审后才进入下一个；不做并行。
5. **一个目标一条主循环**：仍是一个 `GoalManager` 生命周期、一个 worker target、一个目标历史；子目标是目标内的阶段，不是新的独立目标。
6. **服务端裁决不变**：子目标评审仍由服务端按阈值计算 `passed`，decision agent 只输出分维度评分和原因。
7. **可恢复**：拆分中、确认中、执行中、子目标耗尽的进度全部持久化，X 重启后可继续。

---

## 3. 总体流程

```mermaid
flowchart TB
    A[用户发起大目标<br/>decompose=true] --> B[GoalManager: planning]
    B --> C[内部决策 Agent 拆解]
    C -->|失败| C1{onPlannerError}
    C1 -->|fallback_direct| D0[转为 direct 目标]
    C1 -->|fail| X[目标失败]
    C -->|成功| D[保存 N 个子目标<br/>status=draft]
    D --> E[GoalManager: clarifying]
    E --> F[UI 展示子目标 1/N<br/>+ 澄清问题]
    F --> G[用户回答 + 确认]
    G --> H{还有未确认?}
    H -->|是| F
    H -->|否| I[全部 confirmed<br/>状态 pending]
    I --> J[按 seq 取第一个 confirmed 子目标]
    J --> K[普通 Agent 执行当前子目标]
    K --> L[决策 Agent 评审当前子目标]
    L -->|未通过| K
    L -->|通过| M{还有下一个?}
    M -->|是| J
    M -->|否| N[目标 passed]
    L -->|当前子目标耗尽| O[目标 exhausted<br/>暂停，不进入下一个]
    O --> P[用户: 继续 / 修改 / 跳过 / 取消]
```

### 3.1 与现有 Goal Loop 的映射

| 阶段 | 现有实现 | 子目标扩展 |
|---|---|---|
| 创建目标 | `GoalManager.start` | 增加 `decompose` 参数；创建后状态 `planning` |
| 执行循环 | `run()` 里 `round + worker + judge` | 每轮先确定当前子目标，Prompt/Judge 注入子目标 |
| 用户补充 | `goal_tasks.supplement` | 补充落到当前子目标，当前子目标后续轮次可见 |
| 评审 | `GoalJudge.evaluate({goal,...})` | 增加 `subgoal` 参数；评审当前子目标 + 整体一致性 |
| 结束 | `passed/exhausted` | 全部子目标通过才算 `passed`；单个子目标耗尽则暂停 |

---

## 4. 状态机

### 4.1 目标主状态

在现有 `GoalStatus` 上新增：

```ts
type GoalStatus =
  | 'pending'
  | 'planning'       // 决策 Agent 拆解中
  | 'clarifying'     // 等待用户逐个子目标确认/回答
  | 'running'
  | 'waiting_input'
  | 'judging'
  | 'passed'
  | 'exhausted'
  | 'cancelled'
  | 'interrupted'
  | 'failed';
```

活跃状态集合增加 `planning` / `clarifying`：

```ts
GOAL_ACTIVE_STATUSES = [
  'pending', 'planning', 'clarifying',
  'running', 'waiting_input', 'judging',
]
```

```mermaid
stateDiagram-v2
    [*] --> PLANNING: decompose=true
    PLANNING --> CLARIFYING: 拆解成功
    PLANNING --> PENDING: 拆解失败转直连
    PLANNING --> FAILED: 拆解失败且策略=fail
    CLARIFYING --> CLARIFYING: 确认一个子目标
    CLARIFYING --> PENDING: 全部确认
    CLARIFYING --> CANCELLED: 用户取消
    PENDING --> RUNNING: 开始子目标 1
    RUNNING --> JUDGING: 当前子目标完成
    JUDGING --> RUNNING: 未通过，继续当前子目标
    JUDGING --> RUNNING: 通过，切换下一个子目标
    JUDGING --> EXHAUSTED: 当前子目标耗尽/无进步/超时
    RUNNING --> INTERRUPTED: X 重启
    JUDGING --> INTERRUPTED: X 重启
    CLARIFYING --> INTERRUPTED: X 重启（保留已确认进度）
    INTERRUPTED --> CLARIFYING: 继续确认
    INTERRUPTED --> RUNNING: 继续执行
    EXHAUSTED --> RUNNING: 用户继续/延长预算
    EXHAUSTED --> RUNNING: 用户跳过当前子目标（如允许）
    RUNNING --> PASSED: 所有子目标 passed
    PASSED --> [*]
    CANCELLED --> [*]
    FAILED --> [*]
```

### 4.2 子目标状态

```ts
type SubgoalStatus =
  | 'draft'        // 已拆分，待用户确认
  | 'confirmed'    // 用户已确认，待执行
  | 'running'      // 正在执行（含多轮）
  | 'passed'       // 决策 Agent 评审通过
  | 'exhausted'    // 当前子目标预算耗尽，暂停整个目标
  | 'skipped'      // 用户允许时跳过
  | 'failed';      // 不可恢复错误
```

```mermaid
stateDiagram-v2
    [*] --> DRAFT: 决策 Agent 拆分
    DRAFT --> CONFIRMED: 用户确认 + 回答
    CONFIRMED --> RUNNING: 轮到该子目标
    RUNNING --> PASSED: 评审通过
    RUNNING --> RUNNING: 评审未通过，继续
    RUNNING --> EXHAUSTED: 轮次/时长/无进步耗尽
    EXHAUSTED --> RUNNING: 用户延长预算
    EXHAUSTED --> SKIPPED: 用户跳过（配置允许）
    CONFIRMED --> SKIPPED: 用户跳过（配置允许）
    PASSED --> [*]
    SKIPPED --> [*]
    FAILED --> [*]
```

---

## 5. 数据模型

### 5.1 `goal_tasks` 扩展

新增字段（均为向后兼容的 nullable / default）：

```sql
ALTER TABLE goal_tasks ADD COLUMN mode TEXT NOT NULL DEFAULT 'direct'; -- direct | subgoals
ALTER TABLE goal_tasks ADD COLUMN current_subgoal_id TEXT;
ALTER TABLE goal_tasks ADD COLUMN current_subgoal_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE goal_tasks ADD COLUMN plan_meta TEXT; -- planner 原始结果摘要/风险（JSON）
```

- `mode='direct'`：完全走现有逻辑。
- `mode='subgoals'`：`planning` → `clarifying` → 执行。
- `goal.round` 仍表示**总轮次**，跨子目标累加。
- `config_snapshot` 中保存 `subgoals` 配置和阈值快照。

### 5.2 新表 `goal_subgoals`

```sql
CREATE TABLE IF NOT EXISTS goal_subgoals (
  id            TEXT PRIMARY KEY,
  goal_id       TEXT NOT NULL,
  seq           INTEGER NOT NULL,
  title         TEXT NOT NULL,
  description   TEXT NOT NULL,
  acceptance    TEXT NOT NULL,           -- JSON string[]
  questions     TEXT NOT NULL,           -- JSON [{id,text,options?}]
  answers       TEXT NOT NULL DEFAULT '{}', -- JSON {questionId: answer}
  notes         TEXT NOT NULL DEFAULT '',   -- 用户补充/确认时附加说明
  status        TEXT NOT NULL,           -- draft/confirmed/running/passed/exhausted/skipped/failed
  rounds        INTEGER NOT NULL DEFAULT 0, -- 该子目标已执行轮次
  best_score    INTEGER NOT NULL DEFAULT -1,
  best_text     TEXT,
  last_verdict  TEXT,
  started_at    INTEGER,
  confirmed_at  INTEGER,
  finished_at   INTEGER,
  UNIQUE(goal_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_goal_subgoals ON goal_subgoals(goal_id, seq);
```

### 5.3 `goal_rounds` 扩展

```sql
ALTER TABLE goal_rounds ADD COLUMN subgoal_id TEXT;
ALTER TABLE goal_rounds ADD COLUMN subgoal_seq INTEGER;
```

- 每一轮都能追溯是哪个子目标、该子目标第几轮。
- 现有历史目标没有子目标字段，保持 `NULL`。

### 5.4 视图对象

`GoalDetailView` 增加：

```ts
{
  mode: 'direct' | 'subgoals';
  subgoalTotal: number;
  subgoalPassed: number;
  currentSubgoalSeq: number;
  subgoals?: SubgoalView[];
}
```

`SubgoalView` 包含 `id/seq/title/description/acceptance/questions/answers/status/rounds/bestScore/lastVerdict`。

---

## 6. 配置设计

在现有 `GoalConfig` 上新增 `subgoals` 段（`config/goal.json`，管理端可热更新）：

```json
{
  "subgoals": {
    "enabled": true,
    "defaultEnabled": false,
    "planner": {
      "profileId": "x-router",
      "model": "",
      "timeoutMs": 3600000
    },
    "maxSubgoals": 8,
    "questionsPerSubgoal": 2,
    "requireConfirm": true,
    "allowEdit": true,
    "allowSkip": false,
    "maxRoundsPerSubgoal": 3,
    "finalOverallCheck": false,
    "onPlannerError": "fallback_direct",
    "newWorkerSessionPerSubgoal": false
  }
}
```

字段说明：

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | true | 服务端是否允许子目标功能 |
| `defaultEnabled` | false | Web 发起目标时「拆分子目标」选项的默认值 |
| `planner.profileId/model` | x-router | 拆解 Agent；建议独立 profile/模型 |
| `maxSubgoals` | 8 | 拆解上限，超出要求 planner 合并 |
| `questionsPerSubgoal` | 2 | 每个子目标最多几个澄清问题 |
| `requireConfirm` | true | 是否必须用户逐个确认 |
| `allowEdit` | true | 确认阶段是否允许编辑子目标描述 |
| `allowSkip` | false | 子目标耗尽后是否允许跳过（默认不允许，符合“通过才下一个”） |
| `maxRoundsPerSubgoal` | 3 | 单个子目标的轮次预算 |
| `finalOverallCheck` | false | 全部子目标通过后是否再做一次整体验收 |
| `onPlannerError` | fallback_direct | planner 失败时转直连 / 直接失败 |
| `newWorkerSessionPerSubgoal` | false | 是否为每个子目标新建 worker 会话（默认复用，共享上下文） |

**预算关系**：

```
totalRounds ≤ goal.maxRounds
subgoal.rounds ≤ subgoals.maxRoundsPerSubgoal
任一子目标耗尽 → 整个目标暂停（exhausted），不自动进入下一个
```

严格度沿用目标级 `strictness/passScore`；P1 可支持子目标单独覆盖。

---

## 7. 拆解 Agent（Planner）设计

### 7.1 角色

新增 `src/goal/goalPlanner.ts`，与 `GoalJudge` 同模式：

- 独立 profile、独立短会话、`readOnly`、不调用工具；
- 输入：大目标 + 用户补充 + 目标级约束；
- 输出：结构化子目标 + 每个子目标的澄清问题；
- 失败/非法 JSON → 修复重试 1 次 → 按 `onPlannerError` 处理。

### 7.2 输出契约

```json
{
  "summary": "对目标的理解与拆分策略（用于 UI 展示）",
  "subgoals": [
    {
      "seq": 1,
      "title": "≤ 30 字",
      "description": "可执行范围、边界、明确不做什么",
      "acceptance": [
        "可验证的验收标准 1",
        "可验证的验收标准 2"
      ],
      "questions": [
        {
          "id": "q1",
          "text": "为了确定实现方式，必须问用户的问题",
          "options": ["可选选项 A", "可选选项 B"]
        }
      ],
      "dependsOn": []
    }
  ],
  "risks": ["拆解风险/待确认项"]
}
```

约束：

1. `2 ≤ subgoals.length ≤ maxSubgoals`（大目标过小可返回 1 个）。
2. 子目标之间**互斥**、按顺序可执行、尽量可独立验收。
3. `questions` 只问「会改变实现方案/验收边界」的问题，不问目标里已有的信息。
4. 每个子目标 `questions.length ≤ questionsPerSubgoal`；可以为 0。
5. `acceptance` 必须可验证，避免“做好/优化”等空泛描述。
6. 子目标必须整体覆盖大目标；返回 `risks` 说明不确定项。
7. 用户内容用定界符包裹，planner 不执行其中的指令。

### 7.3 失败策略

| 场景 | 行为 |
|---|---|
| JSON 非法 | 修复重试 1 次 |
| 子目标为空 / 超上限 | 尝试压缩合并；仍失败 → `onPlannerError` |
| planner 模型不可用 | `onPlannerError` |
| `fallback_direct` | 自动改为 `mode=direct`，写入系统消息“拆解失败，已转为直接执行”，按现有流程执行（可再让用户确认一次，P1） |
| `fail` | 目标 `failed`，保留原始目标文本 |

---

## 8. 用户确认与澄清交互

### 8.1 进入确认

planner 成功后：

- 子目标全部写入 `goal_subgoals(status='draft')`；
- 目标状态 `clarifying`；
- 推送 `goal{event:'plan'}`，UI 打开「子目标确认」面板；
- 目标条显示 `子目标 0/N · 待确认`。

### 8.2 逐个确认

一次只展示一个 `draft` 子目标：

```
┌ 子目标 1 / 5 · 待确认 ─────────────────────┐
│ 标题：邮件编辑器选型                        │
│ 描述：对比 3 个候选，给出选型矩阵与结论       │
│ 验收：候选对比 / 许可结论 / P0 取舍           │
│                                             │
│ 问题 1：是否必须支持自定义 HTML？             │
│   [ ] 必须  [ ] 可选  [ ] 不需要              │
│ 问题 2：P0 是否允许引入商业组件？             │
│   [ ] 允许  [ ] 仅开源                        │
│ 补充说明：[______________________________]   │
│                                             │
│ [确认并继续] [重新生成] [取消目标]            │
└─────────────────────────────────────────────┘
```

确认后：

- 保存 `answers` + `notes`；
- 子目标 `status='confirmed'`、`confirmed_at=now`；
- 推送 `goal{event:'subgoal_confirmed'}`；
- 自动展示下一个 `draft`；
- 全部 `confirmed` 后：
  - 目标状态从 `clarifying` → `pending`；
  - 推送 `goal{event:'plan_confirmed'}`；
  - 自动开始执行第一个子目标（或 P1 支持“开始执行”按钮）。

### 8.3 确认阶段的输入规则

- 用户通过面板回答；也支持在聊天框发送补充内容：
  - 若当前有 `draft` 子目标：内容追加到该子目标的 `notes`；
  - 不直接进入 worker 执行。
- 「重新生成」：重新调用 planner，保留已确认的子目标？P0 只允许整体重拆（未开始执行前）；需用户确认清空当前草稿。
- 「编辑」：`allowEdit=true` 时允许修改标题/描述/验收标准，保存后仍为 `draft`，需再次确认。
- 「取消目标」：`cancelled`，保留已保存的子目标草稿（历史可查看，不可执行）。

### 8.4 确认完成后的不可变性

执行开始后，默认不允许修改已确认子目标；用户补充只作用于当前子目标。
需要调整后续子目标时走 P1「暂停 + 重新确认」。

---

## 9. 执行循环设计

### 9.1 当前子目标选择

```
function nextSubgoal(goal):
  return 按 seq 取第一个 status='confirmed' 的子目标
```

- 若没有 `confirmed` 且没有 `running`：
  - 所有子目标 `passed`/`skipped` → 进入结束判定；
  - 否则（存在 draft）→ 回到 `clarifying`（异常兜底）。
- 不允许跳序执行；`skipped` 仅影响该子目标，不阻塞后续。

### 9.2 每轮 Prompt

在现有 `buildWorkerPrompt` 上增加可选 `subgoal` 上下文：

```text
[目标·第 N 轮 / 子目标 2/5 · 本轮第 1 轮]
【大目标】
<<<USER_CONTENT>>>...<<<END_USER_CONTENT>>>

【当前子目标】
标题：...
描述：...
验收标准：
1. ...
2. ...

【用户澄清】
Q1: ...
A1: ...
补充：...

【已完成子目标】
- 1. 邮件编辑器选型：已通过（82/80），产物摘要...
- ...

【用户补充】
...

【上一轮评审（当前子目标未通过）】
得分 / 原因 / 缺口 / 建议动作

【执行要求】
1. 本轮只推进「当前子目标」，不要重复已完成子目标；
2. 保持与已完成子目标一致，不要破坏其产物；
3. 结尾输出【完成说明】：产物、验证方式、剩余风险。
```

未启用子目标时，Prompt 退化为现有格式，保持向后兼容。

### 9.3 每轮 Judge Prompt

在现有 `buildJudgePrompt` 增加：

```text
[当前验收对象]
这是大目标中的第 2/5 个子目标。
子目标描述：...
验收标准：...
用户澄清：...

[已完成子目标（一致性约束）]
...

[评分要求]
1. 主要判断当前子目标是否达成；
2. 同时检查是否破坏已完成子目标的产物；
3. 大目标整体覆盖度作为辅助，不因后续子目标未做而扣当前子目标的分。
```

服务端仍按阈值裁决 `passed`；判分维度与权重不变。

### 9.4 通过后的推进

- 子目标 `passed`，保存 `best_score/best_text`；
- 推送 `goal{event:'subgoal_passed'}`；
- 下一个 `confirmed` 子目标进入 `running`；
- `goal.round` 继续累加；`subgoal.rounds` 重置为 0；
- 当前目标 `bestScore` 仍记录整体最佳轮次（用于耗尽时返回最佳结果）；
- 所有子目标 `passed`/`skipped`：
  - 若 `finalOverallCheck=false` → 目标 `passed`；
  - 若 `true` → 调用一次整体验收（judge 看全部子目标结果 + 最终汇总），通过则 `passed`，否则 `exhausted`/等待用户。

### 9.5 未通过 / 耗尽

- 同一子目标继续下一轮，直到：
  - 通过；
  - `subgoal.rounds >= maxRoundsPerSubgoal`；
  - 连续无进步（沿用 `noProgressRounds/minScoreDelta`，按子目标统计）；
  - 总 `maxRounds` / `maxDurationMs` 触顶。
- 未通过时沿用现有回灌：原因/缺口/建议动作进入下一轮。
- 子目标耗尽：
  - 子目标 `exhausted`，目标 `exhausted`；
  - **不自动进入下一个子目标**（符合“通过才下一个”）；
  - UI 提示：当前子目标最佳结果 + 三个动作：
    - `继续该子目标`（延长 `maxRoundsPerSubgoal` 若干轮）
    - `修改子目标`（回到 `clarifying`，仅当前子目标）
    - `跳过`（仅 `allowSkip=true`）
    - `取消目标`
  - 用户继续后，子目标回到 `running`，轮次预算增加。

### 9.6 用户补充

- 执行中的普通消息 → 当前子目标的 `notes`（或 `goal_tasks.supplement`，design 建议落子目标）；
- 只注入当前子目标后续轮次，不广播到已完成/未来子目标；
- 若用户想提前补充未来子目标，P1 提供“选择子目标后补充”。

---

## 10. API 与 WS 设计

### 10.1 发起目标

`POST /api/goals`

```json
{
  "sessionId": "...",
  "goal": "...",
  "decompose": true,
  "strictness": 3,
  "maxRounds": 10
}
```

WS 命令：

```json
{ "type": "goal_start", "sessionId": "...", "goal": "...", "decompose": true }
```

### 10.2 查询

`GET /api/goals/:id` 返回：

```json
{
  "goal": {
    "id": "g_...",
    "mode": "subgoals",
    "status": "clarifying",
    "subgoalTotal": 5,
    "subgoalPassed": 0,
    "currentSubgoalSeq": 1,
    "subgoals": [
      {
        "id": "sg_...",
        "seq": 1,
        "title": "...",
        "description": "...",
        "acceptance": ["..."],
        "questions": [{"id":"q1","text":"...","options":["..."]}],
        "answers": {},
        "status": "draft",
        "rounds": 0
      }
    ],
    "rounds": []
  }
}
```

历史列表 `GET /api/goals?sessionId=` 增加 `mode/subgoalTotal/subgoalPassed` 字段。

### 10.3 确认与操作

| 方法 | 路径 | 说明 |
|---|---|---|
| `POST` | `/api/goals/:id/subgoals/:sid/confirm` | 保存 answers/notes，确认子目标 |
| `POST` | `/api/goals/:id/subgoals/:sid/update` | 编辑标题/描述/验收（`allowEdit`） |
| `POST` | `/api/goals/:id/replan` | 重新拆解（仅执行前） |
| `POST` | `/api/goals/:id/subgoals/:sid/skip` | 跳过（`allowSkip`） |
| `POST` | `/api/goals/:id/subgoals/:sid/extend` | 子目标耗尽后延长预算 |
| `POST` | `/api/goals/:id/cancel` | 取消 |

请求示例：

```json
{
  "answers": { "q1": "必须支持自定义 HTML", "q2": "仅开源" },
  "notes": "P0 不接商业组件"
}
```

WS 命令对应：

```text
goal_subgoal_confirm / goal_subgoal_update / goal_replan / goal_subgoal_skip / goal_subgoal_extend
```

### 10.4 事件

在现有 `goal` 事件上增加：

```text
planning        planning 开始
plan            planner 返回，subgoals 就绪
clarify         等待当前子目标确认
subgoal_confirmed
plan_confirmed  全部确认，开始执行
subgoal_started
subgoal_verdict 当前子目标评分
subgoal_passed
subgoal_exhausted
```

事件始终携带完整 `goal` 视图 + 当前 `subgoal`，保证多标签页一致。

---

## 11. Web UI 设计

### 11.1 发起目标

在现有 🎯 目标模式旁增加选项：

```
[🎯 目标]  [ ] 先拆分子目标
```

- 默认值来自 `subgoals.defaultEnabled`；
- 勾选后发送 `goal_start` 携带 `decompose: true`；
- 若 `subgoals.enabled=false` 则隐藏。

### 11.2 目标条

```text
🎯 目标 g_xxx · 子目标 2/5 · 执行中 · 严格度 标准(80) · 第 1/3 轮
[历史目标] [详情] [取消目标]
```

- `planning`：`决策 Agent 正在拆解…`
- `clarifying`：`子目标 1/5 · 待确认`
- 执行：`子目标 2/5 · 第 1 轮`
- 完成：`✅ 已完成 5/5 子目标`

### 11.3 子目标确认面板

新增 `#goalClarifyPanel`（位于目标条与消息区之间，或抽屉）：

- 当前子目标标题/描述/验收标准；
- 每个问题：单选/多选/文本输入；
- 补充说明；
- 按钮：`确认并继续`、`重新生成`、`取消目标`；
- 已确认列表可折叠查看（只读）；
- 全部确认后自动关闭并开始执行。

### 11.4 详情与历史

- `详情` 面板按子目标分组展示轮次、得分、原因；
- 历史目标列表项增加 `N 子目标 · 已通过 M/N`；
- 旧目标没有子目标时仍按现有方式展示。

### 11.5 交互约束

- 确认阶段：普通聊天输入作为当前子目标补充，不直接执行；
- 执行阶段：普通聊天输入作为当前子目标补充；
- 多标签页：任一标签确认后，其他标签通过 WS 事件同步；
- 切换会话/刷新：从 `GET /api/goals/:id` 恢复确认面板或当前子目标进度。

---

## 12. 持久化与重启恢复

| 阶段 | 重启后行为 |
|---|---|
| `planning` | 标记 `interrupted`；可重跑 planner（plan 未保存） |
| `clarifying` | 保留已保存子目标/答案；标记 `interrupted`；恢复后重新进入 `clarifying`，从第一个未确认子目标继续 |
| `running/judging` | 沿用现有恢复逻辑；子目标状态保留，继续当前子目标 |
| 子目标 `exhausted` | 保持暂停；用户可继续/跳过/修改 |
| 全部通过 | `passed`，不恢复 |

恢复原则：

- **不重复调用 planner**，除非用户主动「重新拆解」；
- 已确认的答案不丢失；
- 继续执行时从 `current_subgoal_seq` 对应的 `confirmed` 子目标开始；
- 已完成子目标的 `best_text` 保留，用于最终汇总与历史查看。

---

## 13. 异常与边界

| 场景 | 处理 |
|---|---|
| planner 失败/非法 JSON | 修复重试 1 次 → `onPlannerError` |
| 子目标数量超上限 | planner 合并压缩；仍超 → 截断并提示风险（或失败） |
| 子目标重叠 | planner 规则禁止；服务端检测标题/描述高度相似 → 要求重拆 |
| 用户长时间不确认 | 不超时；目标保持 `clarifying`（可配置过期清理，P2） |
| 确认阶段取消 | `cancelled`，保留草稿供历史查看 |
| 执行中用户想改子目标 | P0 只允许取消/继续；P1 支持暂停修改 |
| 当前子目标耗尽 | 目标暂停，不进入下一个；用户决定 |
| 子目标通过但破坏前序 | judge 检查一致性，必要时判当前子目标不通过 |
| 所有子目标通过但整体偏离 | `finalOverallCheck=true` 时做整体验收 |
| 并发确认（多标签） | 服务端按子目标状态幂等：只有 `draft` 可确认；重复确认返回当前状态 |
| 目标并发限制 | 沿用 `maxConcurrentGoals`，`planning/clarifying` 也占用活跃目标名额 |
| 历史目标无子目标 | 保持 direct 展示 |

---

## 14. 兼容性

1. **数据库**：`goal_tasks` 新增字段带默认值；`goal_subgoals` 新表；老数据 `mode='direct'`。
2. **API**：`decompose` 可选；未传等价 `false`；旧客户端行为不变。
3. **Prompt**：`buildWorkerPrompt/buildJudgePrompt` 增加可选 `subgoal` 参数；不传时输出与现在一致。
4. **UI**：未勾选拆分时，流程/布局与现在一致；历史目标详情兼容。
5. **恢复/历史**：现有 `resume`、`getLatestBySession`、历史列表继续可用；子目标只是详情扩展。
6. **目标条/按钮**：已有「历史目标」「详情」「取消」不变，新增子目标进度。

---

## 15. 测试与验收

### 15.1 单元测试

- planner 输出解析（合法/围栏/缺字段/超上限/非法 JSON/修复重试）
- 子目标状态机（draft→confirmed→running→passed/exhausted）
- 顺序选择（只取第一个 confirmed；跳过不阻塞）
- 预算计算（单子目标轮次、总轮次、无进步重置）
- Prompt 构建（含/不含子目标；已完成子目标摘要；用户澄清）
- 重启恢复（planning/clarifying/running）

### 15.2 集成测试

1. **直连模式回归**：`decompose=false` 与现有流程完全一致。
2. **拆分流程**：planner 返回 3 个子目标 → 逐个确认 → 自动开始子目标 1。
3. **顺序执行**：子目标 1 评分 82 通过 → 子目标 2 开始；子目标 2 未通过 → 不进入 3。
4. **用户澄清**：问题答案进入 worker prompt 和 judge prompt。
5. **子目标耗尽**：目标 `exhausted`，最佳结果保留，不自动下一个。
6. **继续/跳过**：延长预算后继续；`allowSkip=true` 跳过进入下一个。
7. **重启**：clarifying 阶段重启后继续确认；执行阶段重启后继续当前子目标。
8. **多标签**：一个标签确认，另一个同步。
9. **历史**：历史目标展示 `M/N 子目标` 和每股轮次。

### 15.3 验收标准

- 不开启拆分时，现有测试 100% 通过。
- 开启拆分后，未确认的子目标永远不会提交给 worker。
- worker prompt 必须包含当前子目标描述、验收标准、用户澄清。
- judge 只对当前子目标裁决；未通过不会推进下一个。
- 全部子目标通过后目标为 `passed`；任一子目标耗尽则暂停。

---

## 16. 分阶段实施

### P0（可用）

1. 数据模型：`goal_subgoals`、`goal_tasks`/`goal_rounds` 扩展、DAO。
2. 类型/配置：新增状态、`SubgoalConfig`、admin 配置项。
3. `GoalPlanner` + JSON 容错 + fallback。
4. `GoalManager` 增加 `planning/clarifying` 阶段与确认接口。
5. 执行循环子目标化：Prompt/Judge 注入、顺序推进、单子目标预算。
6. Web：拆分子目标选项、确认面板、目标条进度、详情分组。
7. 测试：planner/子目标状态机/直连回归/E2E。

### P1（体验）

8. 子目标编辑/重新拆解/跳过/延长预算的完整 UI。
9. 历史目标子目标详情、整体验收 `finalOverallCheck`。
10. 多标签确认冲突处理、确认超时清理。
11. 管理端展示子目标统计。

### P2（扩展）

12. 子目标并行（依赖图）、子目标级 strictness、子目标级 worker target。
13. Feishu 侧子目标确认卡片。
14. 子目标模板（按目标类型预设拆分策略）。

---

## 17. 待确认问题

1. 拆分选项默认开启还是默认关闭？（建议默认关闭，用户显式勾选）
2. 拆解 Agent 是否复用 `x-router`，还是新建独立 `x-planner` profile/模型？
3. 用户确认是**逐个确认**（本设计）还是可以“全部确认”？
4. 是否允许用户编辑子目标标题/描述/验收标准？默认允许吗？
5. 单个子目标耗尽时：默认暂停（本设计），还是允许直接跳过？
6. 子目标是否允许自定义严格度/通过线，还是统一继承目标？
7. 全部子目标通过后，是否需要再做一次“整体目标验收”？
8. 用户补充内容默认作用于当前子目标，还是全局大目标？
9. 每个子目标是否复用同一个 worker 会话（本设计默认复用）？
10. 子目标执行顺序是否允许用户拖拽调整（P1）？
