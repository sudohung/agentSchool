import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { silentLogger, type Logger } from '../logger';
import type { GoalConfig, GoalStrictness } from './goalTypes';

/** 严格程度等级：阈值是服务端唯一裁决线，rubric 只用于给 judge 描述口径。 */
export const STRICTNESS_LEVELS: ReadonlyArray<{
  value: GoalStrictness;
  label: string;
  threshold: number;
  rubric: string;
}> = [
  {
    value: 1,
    label: '宽松',
    threshold: 60,
    rubric: '主体目标达成即可，允许明显瑕疵或未覆盖的次要项。',
  },
  {
    value: 2,
    label: '较宽松',
    threshold: 70,
    rubric: '核心目标达成，次要项可以缺失，但主要流程必须可用。',
  },
  {
    value: 3,
    label: '标准',
    threshold: 80,
    rubric: '目标全覆盖，重要边界与异常路径正确，能说明如何验证。',
  },
  {
    value: 4,
    label: '严格',
    threshold: 90,
    rubric: '覆盖目标与边界，结果可运行，且提供可执行的验证证据。',
  },
  {
    value: 5,
    label: '极严',
    threshold: 95,
    rubric: '生产级交付：异常/边界/回归验证齐全，文档与可维护性达标。',
  },
];

export const DEFAULT_GOAL_CONFIG: GoalConfig = {
  enabled: true,
  judge: {
    profileId: 'x-router',
    model: '',
    timeoutMs: 120000,
    template: '',
  },
  subgoals: {
    enabled: true,
    defaultEnabled: false,
    planner: {
      profileId: 'x-router',
      model: '',
      timeoutMs: 3600000,
    },
    maxSubgoals: 8,
    questionsPerSubgoal: 2,
    requireConfirm: true,
    allowEdit: true,
    allowSkip: false,
    maxRoundsPerSubgoal: 3,
    finalOverallCheck: false,
    onPlannerError: 'fallback_direct',
    newWorkerSessionPerSubgoal: false,
  },
  inspection: {
    enabled: true,
    defaultMemberIds: ['builtin-reviewer'],
    maxMembers: 5,
    maxParallel: 3,
    memberTimeoutMs: 90000,
    totalTimeoutMs: 180000,
    onMemberError: 'skip',
    includeEvidence: true,
    lead: {
      profileId: '',
      model: '',
      timeoutMs: 120000,
    },
  },
  strictness: 3,
  passScore: null,
  maxRounds: 5,
  roundTimeoutMs: 30 * 60 * 1000,
  maxDurationMs: 2 * 60 * 60 * 1000,
  noProgressRounds: 2,
  minScoreDelta: 2,
  onExhausted: 'deliver_best',
  onJudgeError: 'retry_then_deliver_best',
  pinWorker: true,
  maxConcurrentGoals: 2,
};

const judgeSchema = z
  .object({
    profileId: z.string().min(1).default('x-router'),
    model: z.string().default(''),
    timeoutMs: z.number().int().positive().default(120000),
    template: z.string().max(20000).default(''),
  })
  .default({});

const plannerSchema = z
  .object({
    profileId: z.string().min(1).default('x-router'),
    model: z.string().default(''),
    timeoutMs: z.number().int().positive().default(3600000),
  })
  .default({});

const subgoalsSchema = z
  .object({
    enabled: z.boolean().default(true),
    defaultEnabled: z.boolean().default(false),
    planner: plannerSchema,
    maxSubgoals: z.number().int().min(1).max(20).default(8),
    questionsPerSubgoal: z.number().int().min(0).max(10).default(2),
    requireConfirm: z.boolean().default(true),
    allowEdit: z.boolean().default(true),
    allowSkip: z.boolean().default(false),
    maxRoundsPerSubgoal: z.number().int().min(1).max(200).default(3),
    finalOverallCheck: z.boolean().default(false),
    onPlannerError: z.enum(['fallback_direct', 'fail']).default('fallback_direct'),
    newWorkerSessionPerSubgoal: z.boolean().default(false),
  })
  .default({});

const inspectionLeadSchema = z
  .object({
    // 空字符串表示「沿用评审 profile」，避免历史配置缺省时指向不存在的 Agent。
    profileId: z.string().default(''),
    model: z.string().default(''),
    timeoutMs: z.number().int().positive().default(120000),
  })
  .default({});

const inspectionSchema = z
  .object({
    enabled: z.boolean().default(true),
    defaultMemberIds: z.array(z.string().min(1)).max(10).default(['builtin-reviewer']),
    maxMembers: z.number().int().min(1).max(10).default(5),
    maxParallel: z.number().int().min(1).max(8).default(3),
    memberTimeoutMs: z.number().int().positive().default(90000),
    totalTimeoutMs: z.number().int().positive().default(180000),
    onMemberError: z.enum(['skip', 'fail']).default('skip'),
    includeEvidence: z.boolean().default(true),
    lead: inspectionLeadSchema,
  })
  .default({});

export const goalConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    judge: judgeSchema,
    subgoals: subgoalsSchema,
    inspection: inspectionSchema,
    strictness: z.number().int().min(1).max(5).default(3),
    passScore: z.number().min(0).max(100).nullable().default(null),
    maxRounds: z.number().int().min(1).max(1000).default(5),
    roundTimeoutMs: z.number().int().positive().default(30 * 60 * 1000),
    maxDurationMs: z.number().int().positive().default(2 * 60 * 60 * 1000),
    noProgressRounds: z.number().int().min(1).max(10).default(2),
    minScoreDelta: z.number().min(0).max(100).default(2),
    onExhausted: z.enum(['deliver_best', 'fail']).default('deliver_best'),
    onJudgeError: z.enum(['retry_then_deliver_best', 'fail']).default('retry_then_deliver_best'),
    pinWorker: z.boolean().default(true),
    maxConcurrentGoals: z.number().int().min(1).max(8).default(2),
  })
  .superRefine((value, ctx) => {
    if (value.maxDurationMs < value.roundTimeoutMs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['maxDurationMs'],
        message: '总时长不能小于单轮超时',
      });
    }
  });

/** 将任意输入规范化为完整 GoalConfig（越界/缺失字段回退默认值）。 */
export function parseGoalConfig(input: unknown): GoalConfig {
  const parsed = goalConfigSchema.parse(input ?? {});
  return {
    ...parsed,
    strictness: parsed.strictness as GoalStrictness,
  };
}

/** 容错解析：失败时回退默认配置，避免配置文件损坏拖垮节点。 */
export function parseGoalConfigSafe(input: unknown, logger: Logger = silentLogger): GoalConfig {
  try {
    return parseGoalConfig(input);
  } catch (error) {
    logger.warn('goal config invalid, falling back to defaults', { error: (error as Error).message });
    return { ...DEFAULT_GOAL_CONFIG, judge: { ...DEFAULT_GOAL_CONFIG.judge } };
  }
}

export function normalizeStrictness(value: unknown, fallback: GoalStrictness = 3): GoalStrictness {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(5, Math.max(1, Math.round(numeric))) as GoalStrictness;
}

export function strictnessLabel(value: GoalStrictness): string {
  return STRICTNESS_LEVELS.find((level) => level.value === value)?.label ?? '标准';
}

export function strictnessRubric(value: GoalStrictness): string {
  return STRICTNESS_LEVELS.find((level) => level.value === value)?.rubric ?? STRICTNESS_LEVELS[2].rubric;
}

/** 服务端唯一裁决线：自定义通过线优先，否则按严格程度映射。 */
export function resolveThreshold(config: Pick<GoalConfig, 'strictness' | 'passScore'>): number {
  if (typeof config.passScore === 'number' && Number.isFinite(config.passScore)) {
    return Math.min(100, Math.max(0, Math.round(config.passScore)));
  }
  return STRICTNESS_LEVELS.find((level) => level.value === normalizeStrictness(config.strictness))?.threshold
    ?? STRICTNESS_LEVELS[2].threshold;
}

/** config/goal.json 持久化（与 profiles.json 同级，支持热更新）。 */
export class GoalConfigStore {
  private readonly log: Logger;

  constructor(
    private readonly filePath: string,
    logger: Logger = silentLogger,
  ) {
    this.log = logger.child({ component: 'goalConfig' });
  }

  load(): GoalConfig {
    if (!existsSync(this.filePath)) {
      return { ...DEFAULT_GOAL_CONFIG, judge: { ...DEFAULT_GOAL_CONFIG.judge } };
    }
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8'));
      return parseGoalConfigSafe(raw, this.log);
    } catch (error) {
      this.log.warn('goal config read failed, using defaults', { error: (error as Error).message });
      return { ...DEFAULT_GOAL_CONFIG, judge: { ...DEFAULT_GOAL_CONFIG.judge } };
    }
  }

  /** 严格校验后原子写入；校验失败抛错，调用方返回 400。 */
  save(input: unknown): GoalConfig {
    const config = parseGoalConfig(input);
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.filePath);
    this.log.info('goal config saved', { path: this.filePath });
    return config;
  }

  /** 首次启动时生成默认配置，便于后台直接编辑。 */
  ensure(): void {
    if (existsSync(this.filePath)) return;
    try {
      this.save(DEFAULT_GOAL_CONFIG);
    } catch (error) {
      this.log.warn('goal config ensure failed', { error: (error as Error).message });
    }
  }
}
