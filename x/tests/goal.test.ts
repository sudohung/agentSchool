import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startFakeOpencode } from './helpers/fakeOpencode';
import { waitFor } from './helpers/testNode';
import { generateIdentity } from '../src/connection/crypto';
import { createXNode } from '../src/core/node';
import { openDatabase, closeDatabase } from '../src/store/db';
import { Store } from '../src/store/dao';
import { silentLogger } from '../src/logger';
import type { XConfig } from '../src/config/config';
import { DEFAULT_GOAL_CONFIG, GoalConfigStore, normalizeStrictness, parseGoalConfig, resolveThreshold } from '../src/goal/goalConfig';
import { GoalManager } from '../src/goal/goalManager';
import type { GoalJudgeLike } from '../src/goal/goalJudge';
import { parsePlannerOutput, type GoalPlannerLike } from '../src/goal/goalPlanner';
import { aggregateScore, parseJudgeOutput, toVerdict } from '../src/goal/goalJudge';
import type { GoalVerdict } from '../src/goal/goalTypes';

const cleanups: (() => Promise<void> | void)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

function buildConfig(dir: string, workerUrl: string, judgeUrl: string): XConfig {
  return {
    nodeId: 'x-goal-test',
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    dataDir: dir,
    configDir: dir,
    maxGlobalConcurrency: 4,
    contextBudgetTokens: 32000,
    heartbeatMs: 15000,
    handshakeNonceTtlMs: 30000,
    maxHop: 1,
    maxDepth: 3,
    agents: [],
    profiles: [
      {
        id: 'worker', instanceId: 'worker', baseUrl: workerUrl, tags: ['work'],
        maxConcurrency: 2, enabled: true, internal: false, readOnly: false,
      },
      {
        id: 'judge', instanceId: 'judge', baseUrl: judgeUrl, tags: ['judge'],
        maxConcurrency: 1, enabled: true, internal: true, readOnly: true,
      },
    ],
    peers: [],
    identity: generateIdentity(1024),
  };
}

function setupGoalStore(dir: string, overrides: Partial<typeof DEFAULT_GOAL_CONFIG> = {}): GoalConfigStore {
  const store = new GoalConfigStore(join(dir, 'goal.json'), silentLogger);
  store.save({
    ...DEFAULT_GOAL_CONFIG,
    judge: { profileId: 'judge', model: '', timeoutMs: 5000 },
    subgoals: {
      ...DEFAULT_GOAL_CONFIG.subgoals,
      planner: { profileId: 'judge', model: '', timeoutMs: 5000 },
    },
    maxRounds: 2,
    roundTimeoutMs: 5000,
    maxDurationMs: 15000,
    ...overrides,
  });
  return store;
}

describe('goal config and judge parsing', () => {
  it('maps strictness to the server-side threshold', () => {
    expect(resolveThreshold({ strictness: 1, passScore: null })).toBe(60);
    expect(resolveThreshold({ strictness: 5, passScore: null })).toBe(95);
    expect(resolveThreshold({ strictness: 5, passScore: 88 })).toBe(88);
    expect(normalizeStrictness(99)).toBe(5);
    expect(normalizeStrictness('x')).toBe(3);
    expect(DEFAULT_GOAL_CONFIG.subgoals.planner.timeoutMs).toBe(3600000);
  });

  it('rejects invalid duration combinations', () => {
    expect(() => parseGoalConfig({ roundTimeoutMs: 10000, maxDurationMs: 1000 })).toThrow();
  });

  it('caps maxRounds at 1000', () => {
    expect(parseGoalConfig({ maxRounds: 1000 }).maxRounds).toBe(1000);
    expect(() => parseGoalConfig({ maxRounds: 1001 })).toThrow();
    expect(() => parseGoalConfig({ maxRounds: 0 })).toThrow();
  });

  it('caps subgoal rounds at 200', () => {
    const config = parseGoalConfig({ subgoals: { maxRoundsPerSubgoal: 200 } });
    expect(config.subgoals.maxRoundsPerSubgoal).toBe(200);
    expect(() => parseGoalConfig({ subgoals: { maxRoundsPerSubgoal: 201 } })).toThrow();
  });

  it('parses fenced judge JSON and aggregates dimensions', () => {
    const raw = '```json\n{"dimensions":{"coverage":90,"correctness":80,"completeness":70,"quality":60,"evidence":50},"summary":"ok"}\n```';
    const parsed = parseJudgeOutput(raw);
    expect(parsed).not.toBeNull();
    const dimensions = { coverage: 90, correctness: 80, completeness: 70, quality: 60, evidence: 50 };
    // 90*.3 + 80*.3 + 70*.2 + 60*.1 + 50*.1 = 76
    expect(aggregateScore(dimensions)).toBe(76);
    const verdict = toVerdict(parsed!, 76);
    expect(verdict.score).toBe(76);
    expect(verdict.passed).toBe(true);
  });

  it('treats malformed judge output as invalid', () => {
    expect(parseJudgeOutput('not json')).toBeNull();
    expect(parseJudgeOutput('{"summary":"missing dimensions"}')).toBeNull();
  });
});

describe('goal loop', () => {
  it('runs worker -> judge and finishes when the score reaches the threshold', async () => {
    const worker = await startFakeOpencode({ chunks: ['已完成目标'] });
    const judge = await startFakeOpencode({
      chunks: ['{"dimensions":{"coverage":90,"correctness":90,"completeness":90,"quality":90,"evidence":90},"summary":"满足要求"}'],
    });
    cleanups.push(() => worker.close());
    cleanups.push(() => judge.close());

    const dir = mkdtempSync(join(tmpdir(), 'x-goal-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openDatabase(':memory:');
    cleanups.push(() => closeDatabase(db));
    const store = new Store(db);
    const goalConfigs = setupGoalStore(dir);
    const node = createXNode(buildConfig(dir, worker.url, judge.url), {
      store,
      logger: silentLogger,
      goalConfigStore: goalConfigs,
    });
    cleanups.push(() => node.stop());
    node.start();
    await waitFor(() => worker.eventClientCount() > 0 && judge.eventClientCount() > 0, 5000, 'event streams');

    const session = node.sessions.createSession({ title: 'goal session', channel: 'web', tags: ['work'] });
    const view = await node.goals.start({ sessionId: session.id, goal: '实现订单导出' });
    expect(view.threshold).toBe(80);

    await waitFor(() => node.goals.get(view.id)?.status === 'passed', 15000, 'goal passed');
    const detail = node.goals.getDetail(view.id)!;
    expect(detail.round).toBe(1);
    expect(detail.bestScore).toBe(90);
    expect(detail.rounds).toHaveLength(1);
    expect(detail.rounds[0].verdict?.summary).toBe('满足要求');
    expect(detail.workerTarget).toBe('local:worker');

    expect(worker.prompts[0].text).toContain('实现订单导出');
    expect(judge.prompts[0].text).toContain('实现订单导出');
    expect(judge.prompts[0].text).toContain('严格程度口径');

    const messages = node.sessions.getMessages(session.id);
    expect(messages.some((message) => message.role === 'system' && message.content.includes('目标已创建'))).toBe(true);
    expect(messages.some((message) => message.role === 'system' && message.content.includes('目标达成'))).toBe(true);
  }, 30000);

  it('feeds the previous verdict back to the worker and stops after passing', async () => {
    const worker = await startFakeOpencode({ chunks: ['第一版结果', '第二版结果'] });
    cleanups.push(() => worker.close());

    const dir = mkdtempSync(join(tmpdir(), 'x-goal-loop-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openDatabase(':memory:');
    cleanups.push(() => closeDatabase(db));
    const store = new Store(db);
    const goalConfigs = setupGoalStore(dir, { maxRounds: 3 });
    const node = createXNode(buildConfig(dir, worker.url, 'http://127.0.0.1:1'), {
      store,
      logger: silentLogger,
      goalConfigStore: goalConfigs,
    });
    cleanups.push(() => node.stop());

    const scores = [60, 90];
    const judge: GoalJudgeLike = {
      async evaluate() {
        const score = scores.shift() ?? 90;
        const verdict: GoalVerdict = {
          score,
          passed: score >= 80,
          dimensions: { coverage: score, correctness: score, completeness: score, quality: score, evidence: score },
          summary: score >= 80 ? '通过' : '未通过',
          reasons: score >= 80 ? [] : ['缺少边界处理'],
          missing: score >= 80 ? [] : ['边界校验'],
          nextActions: score >= 80 ? [] : ['补充边界校验'],
        };
        return { verdict, raw: '', attempts: 1 };
      },
    };
    const manager = new GoalManager({
      nodeId: 'x-goal-loop',
      sessions: node.sessions,
      pool: node.pool,
      store,
      configStore: goalConfigs,
      judge,
      logger: silentLogger,
    });
    cleanups.push(() => manager.stop());
    node.start();
    await waitFor(() => worker.eventClientCount() > 0, 5000, 'worker stream');

    const session = node.sessions.createSession({ title: 'loop', channel: 'web', tags: ['work'] });
    const view = await manager.start({ sessionId: session.id, goal: '补齐订单导出' });
    await waitFor(() => manager.get(view.id)?.status === 'passed', 15000, 'loop passed');

    const detail = manager.getDetail(view.id)!;
    expect(detail.rounds).toHaveLength(2);
    expect(detail.bestScore).toBe(90);
    expect(worker.prompts).toHaveLength(2);
    expect(worker.prompts[0].text).not.toContain('上一轮评审');
    expect(worker.prompts[1].text).toContain('上一轮评审');
    expect(worker.prompts[1].text).toContain('缺少边界处理');
    expect(worker.prompts[1].text).toContain('补齐订单导出');
  }, 30000);




  it('parses and normalizes planner subgoals', () => {
    const plan = parsePlannerOutput(`\`\`\`json
    {
      "summary": "拆分",
      "subgoals": [
        {"title":"A","description":"实现 A","acceptance":["A 可运行"],"questions":[{"text":"A 方式?","options":["x","y"]}]},
        {"title":"B","description":"实现 B","acceptance":["B 可运行"],"questions":[]}
      ],
      "risks": ["依赖 CRM"]
    }
    \`\`\``, 8, 2);
    expect(plan).not.toBeNull();
    expect(plan!.summary).toBe('拆分');
    expect(plan!.subgoals.map((item) => item.title)).toEqual(['A', 'B']);
    expect(plan!.subgoals[0].seq).toBe(1);
    expect(plan!.subgoals[0].questions[0]).toMatchObject({ id: 'q1', text: 'A 方式?', options: ['x', 'y'] });
    expect(plan!.risks).toEqual(['依赖 CRM']);
  });


  it('passes a per-turn execution timeout override to the session manager', async () => {
    const worker = await startFakeOpencode({ chunks: ['结果'] });
    cleanups.push(() => worker.close());
    const dir = mkdtempSync(join(tmpdir(), 'x-goal-turn-timeout-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openDatabase(':memory:');
    cleanups.push(() => closeDatabase(db));
    const store = new Store(db);
    const goalConfigs = setupGoalStore(dir, { maxRounds: 1, roundTimeoutMs: 5000 });
    const node = createXNode(buildConfig(dir, worker.url, 'http://127.0.0.1:1'), {
      store,
      logger: silentLogger,
      goalConfigStore: goalConfigs,
    });
    cleanups.push(() => node.stop());
    const judge: GoalJudgeLike = {
      async evaluate() {
        return {
          verdict: {
            score: 90,
            passed: true,
            dimensions: { coverage: 90, correctness: 90, completeness: 90, quality: 90, evidence: 90 },
            summary: '通过', reasons: [], missing: [], nextActions: [],
          },
          raw: '',
          attempts: 1,
        };
      },
    };
    const manager = new GoalManager({
      nodeId: 'x-goal-turn-timeout',
      sessions: node.sessions,
      pool: node.pool,
      store,
      configStore: goalConfigs,
      judge,
      logger: silentLogger,
    });
    cleanups.push(() => manager.stop());
    node.start();
    await waitFor(() => worker.eventClientCount() > 0, 5000, 'worker stream');

    let captured: { executionTimeoutMs?: number } | undefined;
    const sessions = node.sessions as unknown as { sendMessage: (...args: unknown[]) => Promise<unknown> };
    const original = sessions.sendMessage.bind(node.sessions);
    sessions.sendMessage = async (...args: unknown[]) => {
      captured = args[2] as { executionTimeoutMs?: number };
      return original(...args);
    };

    const session = node.sessions.createSession({ title: 'turn timeout', channel: 'web', tags: ['work'] });
    const view = await manager.start({ sessionId: session.id, goal: '超时覆盖' });
    await waitFor(() => manager.get(view.id)?.status === 'passed', 10000, 'goal passed');
    expect(captured?.executionTimeoutMs).toBe(65_000);
  }, 30000);


  it('auto-rejects judge permission requests and fails fast', async () => {
    const worker = await startFakeOpencode({ chunks: ['结果'] });
    const judge = await startFakeOpencode({
      chunks: ['{"dimensions":{"coverage":90,"correctness":90,"completeness":90,"quality":90,"evidence":90}}'],
      emitPermission: true,
    });
    cleanups.push(() => worker.close(), () => judge.close());
    const dir = mkdtempSync(join(tmpdir(), 'x-goal-judge-perm-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openDatabase(':memory:');
    cleanups.push(() => closeDatabase(db));
    const store = new Store(db);
    const goalConfigs = setupGoalStore(dir, { maxRounds: 1, roundTimeoutMs: 5000 });
    const node = createXNode(buildConfig(dir, worker.url, judge.url), {
      store,
      logger: silentLogger,
      goalConfigStore: goalConfigs,
    });
    cleanups.push(() => node.stop());
    node.start();
    await waitFor(() => worker.eventClientCount() > 0 && judge.eventClientCount() > 0, 5000, 'event streams');

    const session = node.sessions.createSession({ title: 'judge permission', channel: 'web', tags: ['work'] });
    const startedAt = Date.now();
    const view = await node.goals.start({ sessionId: session.id, goal: '权限测试' });
    await waitFor(() => ['exhausted', 'failed'].includes(node.goals.get(view.id)?.status || ''), 10000, 'goal failed fast');
    expect(Date.now() - startedAt).toBeLessThan(5000);
    expect(judge.permissions.some((item) => item.response === 'reject')).toBe(true);
    expect(judge.aborted.length).toBeGreaterThan(0);
  }, 30000);

  it('fails fast when the planner asks a question', async () => {
    const worker = await startFakeOpencode({ chunks: ['结果'] });
    const planner = await startFakeOpencode({ chunks: ['{}'], emitQuestion: true });
    cleanups.push(() => worker.close(), () => planner.close());
    const dir = mkdtempSync(join(tmpdir(), 'x-goal-planner-question-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openDatabase(':memory:');
    cleanups.push(() => closeDatabase(db));
    const store = new Store(db);
    const goalConfigs = setupGoalStore(dir, {
      subgoals: {
        ...DEFAULT_GOAL_CONFIG.subgoals,
        planner: { profileId: 'judge', model: '', timeoutMs: 5000 },
        onPlannerError: 'fail',
      },
    });
    const node = createXNode(buildConfig(dir, worker.url, planner.url), {
      store,
      logger: silentLogger,
      goalConfigStore: goalConfigs,
    });
    cleanups.push(() => node.stop());
    node.start();
    await waitFor(() => worker.eventClientCount() > 0 && planner.eventClientCount() > 0, 5000, 'event streams');

    const session = node.sessions.createSession({ title: 'planner question', channel: 'web', tags: ['work'] });
    const startedAt = Date.now();
    const view = await node.goals.start({ sessionId: session.id, goal: '拆解权限测试', decompose: true });
    await waitFor(() => node.goals.get(view.id)?.status === 'failed', 10000, 'planner failed fast');
    expect(Date.now() - startedAt).toBeLessThan(5000);
    expect(worker.prompts).toHaveLength(0);
    expect(planner.aborted.length).toBeGreaterThan(0);
  }, 30000);

  it('splits a goal, confirms each subgoal, and executes them sequentially', async () => {
    const worker = await startFakeOpencode({ chunks: ['结果'] });
    cleanups.push(() => worker.close());
    const dir = mkdtempSync(join(tmpdir(), 'x-goal-subgoals-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openDatabase(':memory:');
    cleanups.push(() => closeDatabase(db));
    const store = new Store(db);
    const goalConfigs = setupGoalStore(dir, { maxRounds: 10 });
    const node = createXNode(buildConfig(dir, worker.url, 'http://127.0.0.1:1'), {
      store,
      logger: silentLogger,
      goalConfigStore: goalConfigs,
    });
    cleanups.push(() => node.stop());

    const planner: GoalPlannerLike = {
      async plan() {
        return {
          summary: '拆成两个子目标',
          subgoals: [
            {
              seq: 1,
              title: '子目标一',
              description: '实现模块 A',
              acceptance: ['A 可运行'],
              questions: [{ id: 'q1', text: 'A 采用哪种方式？', options: ['x', 'y'] }],
              dependsOn: [],
            },
            {
              seq: 2,
              title: '子目标二',
              description: '实现模块 B',
              acceptance: ['B 可运行'],
              questions: [],
              dependsOn: [1],
            },
          ],
          risks: [],
        };
      },
    };
    const scores = [70, 90, 90];
    const judgeInputs: string[] = [];
    const judge: GoalJudgeLike = {
      async evaluate(input) {
        judgeInputs.push(input.subgoal?.title ?? '');
        const score = scores.shift() ?? 90;
        return {
          verdict: {
            score,
            passed: score >= 80,
            dimensions: { coverage: score, correctness: score, completeness: score, quality: score, evidence: score },
            summary: score >= 80 ? '通过' : '未通过',
            reasons: score >= 80 ? [] : ['未完成'],
            missing: [],
            nextActions: [],
          },
          raw: '',
          attempts: 1,
        };
      },
    };
    const manager = new GoalManager({
      nodeId: 'x-goal-subgoals',
      sessions: node.sessions,
      pool: node.pool,
      store,
      configStore: goalConfigs,
      judge,
      planner,
      logger: silentLogger,
    });
    cleanups.push(() => manager.stop());
    node.start();
    await waitFor(() => worker.eventClientCount() > 0, 5000, 'worker stream');

    const session = node.sessions.createSession({ title: 'subgoals', channel: 'web', tags: ['work'] });
    const view = await manager.start({ sessionId: session.id, goal: '实现 A 和 B', decompose: true });
    await waitFor(() => manager.get(view.id)?.status === 'clarifying', 5000, 'clarifying');
    const draft = manager.getDetail(view.id)!;
    expect(draft.subgoals).toHaveLength(2);
    expect(draft.subgoals.every((item) => item.status === 'draft')).toBe(true);

    await manager.confirmSubgoal({
      goalId: view.id,
      subgoalId: draft.subgoals[0].id,
      answers: { q1: 'x' },
      notes: 'A 用 x 方案',
    });
    expect(manager.get(view.id)?.status).toBe('clarifying');
    await manager.confirmSubgoal({
      goalId: view.id,
      subgoalId: draft.subgoals[1].id,
      answers: {},
    });

    await waitFor(() => manager.get(view.id)?.status === 'passed', 15000, 'subgoals passed');
    const detail = manager.getDetail(view.id)!;
    expect(detail.subgoals.map((item) => item.status)).toEqual(['passed', 'passed']);
    expect(detail.rounds).toHaveLength(3);
    expect(detail.rounds.map((round) => round.subgoalSeq)).toEqual([1, 1, 2]);
    expect(worker.prompts).toHaveLength(3);
    expect(worker.prompts[0].text).toContain('当前子目标');
    expect(worker.prompts[0].text).toContain('实现模块 A');
    expect(worker.prompts[0].text).toContain('q1: x');
    expect(worker.prompts[2].text).toContain('实现模块 B');
    expect(judgeInputs).toEqual(['子目标一', '子目标一', '子目标二']);
  }, 30000);

  it('skips an exhausted subgoal when allowSkip is enabled and continues with the next', async () => {
    const worker = await startFakeOpencode({ chunks: ['结果'] });
    cleanups.push(() => worker.close());
    const dir = mkdtempSync(join(tmpdir(), 'x-goal-skip-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openDatabase(':memory:');
    cleanups.push(() => closeDatabase(db));
    const store = new Store(db);
    const goalConfigs = setupGoalStore(dir, {
      maxRounds: 10,
      subgoals: {
        ...DEFAULT_GOAL_CONFIG.subgoals,
        planner: { profileId: 'judge', model: '', timeoutMs: 5000 },
        allowSkip: true,
        maxRoundsPerSubgoal: 1,
      },
    });
    const node = createXNode(buildConfig(dir, worker.url, 'http://127.0.0.1:1'), {
      store,
      logger: silentLogger,
      goalConfigStore: goalConfigs,
    });
    cleanups.push(() => node.stop());

    const planner: GoalPlannerLike = {
      async plan() {
        return {
          summary: '拆成两个子目标',
          subgoals: [
            { seq: 1, title: '子目标一', description: '实现 A', acceptance: ['A 可运行'], questions: [], dependsOn: [] },
            { seq: 2, title: '子目标二', description: '实现 B', acceptance: ['B 可运行'], questions: [], dependsOn: [1] },
          ],
          risks: [],
        };
      },
    };
    const scores = [60, 90];
    const judgeInputs: string[] = [];
    const judge: GoalJudgeLike = {
      async evaluate(input) {
        judgeInputs.push(input.subgoal?.title ?? '');
        const score = scores.shift() ?? 90;
        return {
          verdict: {
            score,
            passed: score >= 80,
            dimensions: { coverage: score, correctness: score, completeness: score, quality: score, evidence: score },
            summary: score >= 80 ? '通过' : '未通过',
            reasons: score >= 80 ? [] : ['未完成'],
            missing: [],
            nextActions: [],
          },
          raw: '',
          attempts: 1,
        };
      },
    };
    const manager = new GoalManager({
      nodeId: 'x-goal-skip',
      sessions: node.sessions,
      pool: node.pool,
      store,
      configStore: goalConfigs,
      judge,
      planner,
      logger: silentLogger,
    });
    cleanups.push(() => manager.stop());
    node.start();
    await waitFor(() => worker.eventClientCount() > 0, 5000, 'worker stream');

    const session = node.sessions.createSession({ title: 'skip subgoal', channel: 'web', tags: ['work'] });
    const view = await manager.start({ sessionId: session.id, goal: '实现 A 和 B', decompose: true });
    expect(manager.get(view.id)?.allowSkip).toBe(true);
    await waitFor(() => manager.get(view.id)?.status === 'clarifying', 5000, 'clarifying');
    const draft = manager.getDetail(view.id)!;
    await manager.confirmSubgoal({ goalId: view.id, subgoalId: draft.subgoals[0].id, answers: {} });
    await manager.confirmSubgoal({ goalId: view.id, subgoalId: draft.subgoals[1].id, answers: {} });

    await waitFor(() => manager.get(view.id)?.status === 'exhausted', 15000, 'first subgoal exhausted');
    const exhausted = manager.getDetail(view.id)!;
    expect(exhausted.subgoals.map((item) => item.status)).toEqual(['exhausted', 'confirmed']);

    const skipped = manager.skipSubgoal(view.id, exhausted.subgoals[0].id);
    expect(['pending', 'running']).toContain(skipped.status);
    await waitFor(() => manager.get(view.id)?.status === 'passed', 15000, 'second subgoal passed');
    const detail = manager.getDetail(view.id)!;
    expect(detail.subgoals.map((item) => item.status)).toEqual(['skipped', 'passed']);
    expect(judgeInputs).toEqual(['子目标一', '子目标二']);
  }, 30000);

  it('resumes an older exhausted goal and makes it the session latest goal', async () => {
    const worker = await startFakeOpencode({ chunks: ['结果'] });
    cleanups.push(() => worker.close());

    const dir = mkdtempSync(join(tmpdir(), 'x-goal-resume-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openDatabase(':memory:');
    cleanups.push(() => closeDatabase(db));
    const store = new Store(db);
    const goalConfigs = setupGoalStore(dir, { maxRounds: 2 });
    const node = createXNode(buildConfig(dir, worker.url, 'http://127.0.0.1:1'), {
      store,
      logger: silentLogger,
      goalConfigStore: goalConfigs,
    });
    cleanups.push(() => node.stop());

    const scores = [60, 90, 95];
    const judge: GoalJudgeLike = {
      async evaluate() {
        const score = scores.shift() ?? 95;
        const verdict: GoalVerdict = {
          score,
          passed: score >= 80,
          dimensions: { coverage: score, correctness: score, completeness: score, quality: score, evidence: score },
          summary: score >= 80 ? '通过' : '未通过',
          reasons: score >= 80 ? [] : ['未完成'],
          missing: [],
          nextActions: [],
        };
        return { verdict, raw: '', attempts: 1 };
      },
    };
    const manager = new GoalManager({
      nodeId: 'x-goal-resume',
      sessions: node.sessions,
      pool: node.pool,
      store,
      configStore: goalConfigs,
      judge,
      logger: silentLogger,
    });
    cleanups.push(() => manager.stop());
    node.start();
    await waitFor(() => worker.eventClientCount() > 0, 5000, 'worker stream');

    const session = node.sessions.createSession({ title: 'resume old goal', channel: 'web', tags: ['work'] });
    const first = await manager.start({ sessionId: session.id, goal: '旧目标', maxRounds: 1 });
    await waitFor(() => manager.get(first.id)?.status === 'exhausted', 10000, 'first goal exhausted');

    const second = await manager.start({ sessionId: session.id, goal: '新目标', maxRounds: 1 });
    await waitFor(() => manager.get(second.id)?.status === 'passed', 10000, 'second goal passed');
    expect(manager.getLatestBySession(session.id)?.id).toBe(second.id);

    const resumed = await manager.resume(first.id);
    expect(resumed.status).toBe('pending');
    await waitFor(() => manager.get(first.id)?.status === 'passed', 10000, 'old goal resumed and passed');

    const detail = manager.getDetail(first.id)!;
    expect(detail.rounds).toHaveLength(2);
    expect(detail.bestScore).toBe(95);
    expect(manager.getLatestBySession(session.id)?.id).toBe(first.id);
  }, 30000);

  it('cancels a running goal and aborts the current turn', async () => {
    const worker = await startFakeOpencode({ chunks: ['慢任务'], delayMs: 200 });
    cleanups.push(() => worker.close());

    const dir = mkdtempSync(join(tmpdir(), 'x-goal-cancel-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openDatabase(':memory:');
    cleanups.push(() => closeDatabase(db));
    const store = new Store(db);
    const goalConfigs = setupGoalStore(dir, { maxRounds: 3 });
    const node = createXNode(buildConfig(dir, worker.url, 'http://127.0.0.1:1'), {
      store,
      logger: silentLogger,
      goalConfigStore: goalConfigs,
    });
    cleanups.push(() => node.stop());
    node.start();
    await waitFor(() => worker.eventClientCount() > 0, 5000, 'worker stream');

    const session = node.sessions.createSession({ title: 'cancel', channel: 'web', tags: ['work'] });
    const view = await node.goals.start({ sessionId: session.id, goal: '取消我' });
    await waitFor(() => (node.goals.get(view.id)?.round ?? 0) >= 1, 5000, 'round started');
    await node.goals.cancel(view.id, 'user stop');
    await waitFor(() => node.goals.get(view.id)?.status === 'cancelled', 5000, 'goal cancelled');
    expect(node.goals.get(view.id)?.status).toBe('cancelled');
  }, 30000);
});
