import type { AgentEvent } from '../agent/types';
import type { AgentPool, Lease } from '../pool/pool';
import { errorFields, silentLogger, type Logger } from '../logger';
import { buildPlannerPrompt, buildPlannerRepairPrompt } from './goalPrompts';
import type { GoalPlannerConfig, GoalSubgoalQuestion } from './goalTypes';

export interface PlannedSubgoal {
  seq: number;
  title: string;
  description: string;
  acceptance: string[];
  questions: GoalSubgoalQuestion[];
  dependsOn: number[];
}

export interface GoalPlan {
  summary: string;
  subgoals: PlannedSubgoal[];
  risks: string[];
}

export interface PlannerInput {
  goalId: string;
  goal: string;
  supplement: string;
  maxSubgoals: number;
  questionsPerSubgoal: number;
  config: GoalPlannerConfig;
}

export interface GoalPlannerLike {
  plan(input: PlannerInput): Promise<GoalPlan>;
}

interface PlannerRaw {
  summary?: unknown;
  subgoals?: unknown;
  risks?: unknown;
}

const PLANNER_SYSTEM_HINT = '[系统] 你是目标拆解专家，只输出 JSON；不要调用工具、不要修改任何文件。';

/**
 * 子目标拆解 Agent。
 *
 * 与 GoalJudge 同模式：独立 profile、独立短会话、只读、不调用工具。
 * 只负责“拆解 + 提问”，是否开始执行由用户确认决定。
 */
export class GoalPlanner implements GoalPlannerLike {
  private readonly log: Logger;

  constructor(
    private readonly options: {
      pool: AgentPool;
      logger?: Logger;
    },
  ) {
    this.log = (options.logger ?? silentLogger).child({ component: 'goalPlanner' });
  }

  async plan(input: PlannerInput): Promise<GoalPlan> {
    const prompt = buildPlannerPrompt({
      goal: input.goal,
      supplement: input.supplement,
      maxSubgoals: input.maxSubgoals,
      questionsPerSubgoal: input.questionsPerSubgoal,
    });

    let lastRaw = '';
    let lastError: Error | undefined;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        lastRaw = await this.runPlanner(input, prompt);
        const parsed = parsePlannerOutput(lastRaw, input.maxSubgoals, input.questionsPerSubgoal);
        if (parsed) return parsed;
        const repairedRaw = await this.runPlanner(input, buildPlannerRepairPrompt(lastRaw));
        lastRaw = repairedRaw;
        const repaired = parsePlannerOutput(repairedRaw, input.maxSubgoals, input.questionsPerSubgoal);
        if (repaired) return repaired;
        lastError = new Error('PLANNER_INVALID_JSON');
      } catch (error) {
        lastError = error as Error;
        this.log.warn('planner attempt failed', {
          ...errorFields(error),
          goalId: input.goalId,
          attempt,
        });
      }
    }
    throw lastError ?? new Error('PLANNER_FAILED');
  }

  private async runPlanner(input: PlannerInput, prompt: string): Promise<string> {
    const config = input.config;
    let lease: Lease | undefined;
    let sessionId: string | undefined;
    let unsubscribe: (() => void) | undefined;
    try {
      lease = await this.options.pool.acquire({
        profileId: config.profileId,
        includeInternal: true,
        timeoutMs: Math.min(30_000, config.timeoutMs),
      });
      const created = await lease.client.createSession({
        title: `goal-planner-${input.goalId}`,
        model: config.model || lease.model,
        agent: lease.agent,
        directory: lease.workdir,
      });
      sessionId = created.id;
      let text = '';
      const texts = new Map<string, string>();
      let idle = false;
      let failure = '';
      let interactionError = '';
      let rejectAction: Promise<void> | undefined;
      const done = new Promise<void>((resolve) => {
        unsubscribe = this.options.pool.onEvent((event) => {
          if (eventSessionId(event) !== sessionId) return;
          if (event.type === 'message.part.updated') {
            const part = (event.properties?.part ?? {}) as { id?: string; type?: string; text?: string };
            if (part.type !== 'text' || typeof part.text !== 'string') return;
            const partId = part.id ?? 'default';
            const previous = texts.get(partId) ?? '';
            const delta = part.text.startsWith(previous) ? part.text.slice(previous.length) : part.text;
            texts.set(partId, part.text);
            text += delta;
          } else if (event.type === 'session.idle') {
            idle = true;
            resolve();
          } else if (event.type === 'permission.asked') {
            const properties = event.properties ?? {};
            const permissionId = String(properties.id ?? properties.permissionID ?? '');
            interactionError = 'PLANNER_PERMISSION_REQUESTED';
            if (permissionId && sessionId && lease) {
              rejectAction = lease.client.replyPermission(sessionId, permissionId, 'reject').catch((error) => {
                this.log.warn('planner permission auto-reject failed', errorFields(error));
              });
            }
            resolve();
          } else if (event.type === 'question.asked') {
            interactionError = 'PLANNER_QUESTION_ASKED';
            resolve();
          } else if (event.type === 'session.error') {
            const properties = event.properties ?? {};
            const message = typeof properties.message === 'string'
              ? properties.message
              : (properties.error as { message?: string } | undefined)?.message;
            failure = message || 'planner session error';
            resolve();
          }
        });
      });
      await lease.client.prompt(sessionId, `${PLANNER_SYSTEM_HINT}\n\n${prompt}`);
      await Promise.race([done, delay(config.timeoutMs)]);
      if (interactionError) {
        await rejectAction;
        throw new Error(`PLANNER_INTERACTION_UNEXPECTED:${interactionError}`);
      }
      if (!idle && !text && !failure) throw new Error('PLANNER_TIMEOUT');
      if (failure) throw new Error(failure);
      if (!text.trim()) throw new Error('PLANNER_EMPTY');
      return text.trim();
    } finally {
      unsubscribe?.();
      if (sessionId && lease) await lease.client.abort(sessionId).catch(() => undefined);
      lease?.release();
    }
  }
}

export function parsePlannerOutput(text: string, maxSubgoals = 8, questionsPerSubgoal = 2): GoalPlan | null {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const raw = fenced ? fenced[1] : text;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed: PlannerRaw;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1)) as PlannerRaw;
  } catch {
    return null;
  }
  if (!Array.isArray(parsed.subgoals) || parsed.subgoals.length === 0) return null;
  const risks = Array.isArray(parsed.risks)
    ? parsed.risks.filter((item): item is string => typeof item === 'string').map((item) => item.slice(0, 300))
    : [];
  const subgoals: PlannedSubgoal[] = [];
  for (const item of parsed.subgoals.slice(0, Math.max(1, maxSubgoals))) {
    if (!item || typeof item !== 'object') continue;
    const rawItem = item as Record<string, unknown>;
    const title = typeof rawItem.title === 'string' ? rawItem.title.trim().slice(0, 80) : '';
    const description = typeof rawItem.description === 'string' ? rawItem.description.trim().slice(0, 2000) : '';
    if (!title || !description) continue;
    const acceptance = Array.isArray(rawItem.acceptance)
      ? rawItem.acceptance.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
        .map((value) => value.trim().slice(0, 300)).slice(0, 8)
      : [];
    const questions: GoalSubgoalQuestion[] = [];
    if (Array.isArray(rawItem.questions)) {
      for (const question of rawItem.questions.slice(0, Math.max(0, questionsPerSubgoal))) {
        if (!question || typeof question !== 'object') continue;
        const rawQuestion = question as Record<string, unknown>;
        const textValue = typeof rawQuestion.text === 'string' ? rawQuestion.text.trim().slice(0, 500) : '';
        if (!textValue) continue;
        const options = Array.isArray(rawQuestion.options)
          ? rawQuestion.options.filter((value): value is string => typeof value === 'string').map((value) => value.slice(0, 100)).slice(0, 8)
          : undefined;
        questions.push({
          id: typeof rawQuestion.id === 'string' && rawQuestion.id ? rawQuestion.id.slice(0, 40) : `q${questions.length + 1}`,
          text: textValue,
          ...(options && options.length ? { options } : {}),
        });
      }
    }
    subgoals.push({
      seq: subgoals.length + 1,
      title,
      description,
      acceptance,
      questions,
      dependsOn: Array.isArray(rawItem.dependsOn)
        ? rawItem.dependsOn.filter((value): value is number => Number.isInteger(value)).slice(0, 8)
        : [],
    });
  }
  if (subgoals.length === 0) return null;
  if (parsed.subgoals.length > maxSubgoals) {
    risks.push(`planner 返回 ${parsed.subgoals.length} 个子目标，已截断为 ${maxSubgoals} 个`);
  }
  return {
    summary: typeof parsed.summary === 'string' ? parsed.summary.slice(0, 1000) : '',
    subgoals,
    risks,
  };
}

function eventSessionId(event: AgentEvent): string | undefined {
  const properties = event.properties ?? {};
  const direct = properties.sessionID ?? properties.sessionId;
  if (typeof direct === 'string') return direct;
  const part = properties.part as { sessionID?: string; sessionId?: string } | undefined;
  if (part && typeof part.sessionID === 'string') return part.sessionID;
  if (part && typeof part.sessionId === 'string') return part.sessionId;
  return undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
