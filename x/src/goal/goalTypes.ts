/**
 * 目标功能（Goal Loop）核心类型与常量。
 *
 * 设计要点：
 *  - 普通 Agent 执行，多轮循环；内置决策 Agent 只负责评分与给出原因。
 *  - 是否通过由服务端按「严格程度」计算，judge 输出的 verdict 仅用于审计。
 */

export type GoalStrictness = 1 | 2 | 3 | 4 | 5;

export type GoalStatus =
  | 'pending'
  | 'planning'
  | 'clarifying'
  | 'running'
  | 'waiting_input'
  | 'judging'
  | 'passed'
  | 'exhausted'
  | 'cancelled'
  | 'interrupted'
  | 'failed';

/** 仍会占用「同会话唯一活跃目标」的状态。 */
export const GOAL_ACTIVE_STATUSES: readonly GoalStatus[] = [
  'pending',
  'planning',
  'clarifying',
  'running',
  'waiting_input',
  'judging',
] as const;

export type GoalMode = 'direct' | 'subgoals';

export type SubgoalStatus =
  | 'draft'
  | 'confirmed'
  | 'running'
  | 'passed'
  | 'exhausted'
  | 'skipped'
  | 'failed';

export const SUBGOAL_RESUMABLE_STATUSES: readonly SubgoalStatus[] = [
  'draft',
  'confirmed',
  'exhausted',
] as const;

export function isTerminalGoalStatus(status: GoalStatus): boolean {
  return !GOAL_ACTIVE_STATUSES.includes(status);
}

export type GoalDimension = 'coverage' | 'correctness' | 'completeness' | 'quality' | 'evidence';

export const GOAL_DIMENSIONS: readonly GoalDimension[] = [
  'coverage',
  'correctness',
  'completeness',
  'quality',
  'evidence',
] as const;

/** 评分权重（服务端聚合，judge 不参与加权）。 */
export const GOAL_DIMENSION_WEIGHTS: Record<GoalDimension, number> = {
  coverage: 0.3,
  correctness: 0.3,
  completeness: 0.2,
  quality: 0.1,
  evidence: 0.1,
};

export interface GoalJudgeConfig {
  /** 评审使用的 agent profile（默认复用内置 x-router）。 */
  profileId: string;
  /** 覆盖 profile 的模型；空字符串表示沿用 profile/实例默认模型。 */
  model: string;
  /** 单次评审超时（含模型推理）。 */
  timeoutMs: number;
  /** 自定义评审模板；空字符串表示使用内置模板。 */
  template?: string;
}

/**
 * 本轮工具证据的采集状态，用于区分「确认没调用」和「采集不到」。
 *
 * - ok：拿到了工具调用记录（可能来自会话事件，也可能是本地库对账补全）；
 * - empty：可确认执行者本轮没有调用任何工具；
 * - unavailable：采集链路不可用（远端执行、库缺失、查询失败等），不代表执行者未调用。
 */
export type GoalEvidenceStatus = 'ok' | 'empty' | 'unavailable';

export interface GoalPlannerConfig {
  profileId: string;
  model: string;
  timeoutMs: number;
}

export interface GoalSubgoalConfig {
  enabled: boolean;
  defaultEnabled: boolean;
  planner: GoalPlannerConfig;
  maxSubgoals: number;
  questionsPerSubgoal: number;
  requireConfirm: boolean;
  allowEdit: boolean;
  allowSkip: boolean;
  maxRoundsPerSubgoal: number;
  finalOverallCheck: boolean;
  onPlannerError: 'fallback_direct' | 'fail';
  newWorkerSessionPerSubgoal: boolean;
}

/** 检查员：带领域视角的专职内 agent 配置。 */
export interface InspectorConfig {
  id: string;
  name: string;
  /** 领域标签，用于列表展示与提示词。 */
  domain: string;
  /** 一句话说明，供管理端与选择器展示。 */
  description: string;
  /** 检核要点（只描述重点，会以 {{focus}} 注入模板）。 */
  prompt: string;
  /** 该检查员自己的评审模板（空=使用内置模板）。 */
  template?: string;
  profileId: string;
  model: string;
  enabled: boolean;
  /** 内置评审员为 true，不可删除/停用。 */
  builtin: boolean;
  order: number;
}

/** 检查组策略（全局配置，成员选择随目标快照固化）。 */
export interface InspectionConfig {
  enabled: boolean;
  defaultMemberIds: string[];
  maxMembers: number;
  maxParallel: number;
  memberTimeoutMs: number;
  totalTimeoutMs: number;
  onMemberError: 'skip' | 'fail';
  includeEvidence: boolean;
  /** 目标启动时固化的实际成员；仅存在于 configSnapshot。 */
  memberIds?: string[];
  lead: {
    profileId: string;
    model: string;
    timeoutMs: number;
  };
}

export type CheckSeverity = 'blocker' | 'major' | 'minor';

export interface CheckIssue {
  severity: CheckSeverity;
  area: string;
  detail: string;
  suggestion: string;
}

export interface CheckFindings {
  summary: string;
  issues: CheckIssue[];
  positives?: string[];
}

export type CheckRole = 'member' | 'lead';
export type CheckStatus = 'ok' | 'error' | 'skipped';

export interface GoalCheckRecord {
  id: string;
  goalId: string;
  round: number;
  subgoalId?: string;
  subgoalSeq?: number;
  inspectorId: string;
  role: CheckRole;
  status: CheckStatus;
  summary?: string;
  findings?: CheckFindings;
  score?: number;
  dimensions?: Record<GoalDimension, number>;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
}

export interface GoalConfig {
  enabled: boolean;
  judge: GoalJudgeConfig;
  subgoals: GoalSubgoalConfig;
  inspection: InspectionConfig;
  strictness: GoalStrictness;
  /** 自定义通过线；null 表示按 strictness 映射。 */
  passScore: number | null;
  maxRounds: number;
  roundTimeoutMs: number;
  maxDurationMs: number;
  /** 连续多少轮评分提升不足 minScoreDelta 时提前停止。 */
  noProgressRounds: number;
  minScoreDelta: number;
  onExhausted: 'deliver_best' | 'fail';
  onJudgeError: 'retry_then_deliver_best' | 'fail';
  /** 第一轮路由后固定 worker target，避免后续轮换执行者。 */
  pinWorker: boolean;
  maxConcurrentGoals: number;
}

export interface GoalToolEvidence {
  toolId?: string;
  name: string;
  state: 'running' | 'done' | 'error';
  input?: unknown;
  output?: unknown;
}

export interface GoalVerdict {
  /** 服务端聚合后的 0-100 总分。 */
  score: number;
  /** 服务端按阈值裁决的结果。 */
  passed: boolean;
  dimensions: Record<GoalDimension, number>;
  /** judge 自己给出的结论，仅用于审计。 */
  verdict?: 'pass' | 'fail';
  summary: string;
  reasons: string[];
  missing: string[];
  nextActions: string[];
  evidenceCheck?: Array<{ claim: string; verified: boolean }>;
  /** 评审异常（解析失败/模型失败）时置 true。 */
  judgeError?: boolean;
}

export interface GoalRecord {
  id: string;
  sessionId: string;
  goal: string;
  supplement: string;
  mode: GoalMode;
  status: GoalStatus;
  round: number;
  maxRounds: number;
  strictness: GoalStrictness;
  threshold: number;
  workerTarget?: string;
  bestScore: number;
  bestRound: number;
  bestText?: string;
  lastVerdict?: GoalVerdict;
  configSnapshot: GoalConfig;
  currentSubgoalId?: string;
  currentSubgoalSeq: number;
  planMeta?: string;
  consecutiveErrors: number;
  error?: string;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
}

export interface GoalSubgoalRecord {
  id: string;
  goalId: string;
  seq: number;
  title: string;
  description: string;
  acceptance: string[];
  questions: GoalSubgoalQuestion[];
  answers: Record<string, string>;
  notes: string;
  status: SubgoalStatus;
  rounds: number;
  maxRounds: number;
  bestScore: number;
  bestText?: string;
  lastVerdict?: GoalVerdict;
  startedAt?: number;
  confirmedAt?: number;
  finishedAt?: number;
}

export interface GoalSubgoalQuestion {
  id: string;
  text: string;
  options?: string[];
}

export interface GoalSubgoalView extends GoalSubgoalRecord {
  roundBudgetLeft: number;
}

export interface GoalRoundRecord {
  id: string;
  goalId: string;
  round: number;
  subgoalId?: string;
  subgoalSeq?: number;
  turnId?: string;
  prompt?: string;
  result?: string;
  evidence?: GoalToolEvidence[];
  score?: number;
  passed?: boolean;
  dimensions?: Record<GoalDimension, number>;
  verdict?: GoalVerdict;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
}

/** 对外视图：不包含大字段（bestText/lastVerdict 单独按需返回）。 */
export interface GoalView {
  id: string;
  sessionId: string;
  goal: string;
  supplement: string;
  mode: GoalMode;
  status: GoalStatus;
  round: number;
  maxRounds: number;
  strictness: GoalStrictness;
  strictnessLabel: string;
  threshold: number;
  workerTarget?: string;
  bestScore: number;
  bestRound: number;
  lastVerdict?: GoalVerdict;
  currentSubgoalId?: string;
  currentSubgoalSeq: number;
  subgoalTotal: number;
  subgoalPassed: number;
  /** 当前目标配置是否允许跳过子目标。 */
  allowSkip: boolean;
  /** 本次目标的检查组人数（0 = 走单评审）。 */
  inspectionMemberCount?: number;
  subgoals?: GoalSubgoalView[];
  error?: string;
  /** 启动时被忽略的检查员等提示。 */
  warnings?: string[];
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
}

export interface GoalDetailView extends GoalView {
  rounds: GoalRoundRecord[];
  config: GoalConfig;
  subgoals: GoalSubgoalView[];
  /** 检查记录（按轮次/成员），仅检查组模式有值。 */
  checks: GoalCheckRecord[];
}

export type GoalEventName =
  | 'started'
  | 'planning'
  | 'plan'
  | 'plan_failed'
  | 'clarify'
  | 'subgoal_confirmed'
  | 'plan_confirmed'
  | 'subgoal_started'
  | 'subgoal_verdict'
  | 'subgoal_passed'
  | 'subgoal_exhausted'
  | 'round'
  | 'waiting'
  | 'judging'
  | 'inspecting'
  | 'inspected'
  | 'verdict'
  | 'supplement'
  | 'done'
  | 'cancelled'
  | 'interrupted'
  | 'error'
  | 'message';

export interface GoalSystemMessage {
  id: string;
  role: string;
  content: string;
  turnId?: string;
  createdAt: number;
}

export interface GoalEvent {
  type: 'goal';
  event: GoalEventName;
  goalId: string;
  sessionId: string;
  at: number;
  data: {
    goal: GoalView;
    round?: number;
    verdict?: GoalVerdict;
    message?: GoalSystemMessage;
    reason?: string;
    subgoals?: GoalSubgoalView[];
  };
}

export interface GoalStartInput {
  sessionId: string;
  goal: string;
  strictness?: number;
  maxRounds?: number;
  decompose?: boolean;
  /** 本次目标选中的检查员；省略/空数组表示走单评审。 */
  memberIds?: string[];
}

export interface SubgoalConfirmInput {
  goalId: string;
  subgoalId: string;
  answers?: Record<string, string>;
  notes?: string;
  title?: string;
  description?: string;
  acceptance?: string[];
}

export interface GoalListFilter {
  sessionId?: string;
  status?: GoalStatus;
  activeOnly?: boolean;
  limit?: number;
}
