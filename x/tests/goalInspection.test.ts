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
import { DEFAULT_GOAL_CONFIG, GoalConfigStore } from '../src/goal/goalConfig';
import { GoalManager, type InspectionRunnerLike } from '../src/goal/goalManager';
import { BUILTIN_INSPECTOR_ID, InspectorConfigStore } from '../src/goal/inspectorConfig';
import type { GoalJudgeLike } from '../src/goal/goalJudge';
import type { GoalCheckRecord, GoalVerdict, InspectorConfig } from '../src/goal/goalTypes';

const cleanups: Array<() => Promise<void> | void> = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

function buildConfig(dir: string, workerUrl: string): XConfig {
  return {
    nodeId: 'x-goal-inspection',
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
    ],
    peers: [],
    identity: generateIdentity(1024),
  };
}

function setupStores(dir: string) {
  const goalConfigs = new GoalConfigStore(join(dir, 'goal.json'), silentLogger);
  goalConfigs.save({
    ...DEFAULT_GOAL_CONFIG,
    judge: { profileId: 'worker', model: '', timeoutMs: 5000 },
    inspection: {
      ...DEFAULT_GOAL_CONFIG.inspection,
      lead: { profileId: 'worker', model: '', timeoutMs: 5000 },
    },
    maxRounds: 2,
    roundTimeoutMs: 15000,
    maxDurationMs: 30000,
  });
  const inspectors = new InspectorConfigStore(join(dir, 'inspectors.json'), silentLogger);
  inspectors.ensure();
  const custom: InspectorConfig = {
    id: 'ins_security',
    name: '安全审查员',
    domain: '安全',
    description: '',
    prompt: '重点检查：鉴权与越权路径；敏感信息是否写入日志；导出参数是否校验归属。',
    profileId: 'worker',
    model: '',
    enabled: true,
    builtin: false,
    order: 10,
  };
  inspectors.upsert(custom, 'create');
  return { goalConfigs, inspectors };
}

function verdict(score: number, summary = 'review'): GoalVerdict {
  return {
    score,
    passed: score >= 80,
    dimensions: { coverage: score, correctness: score, completeness: score, quality: score, evidence: score },
    summary,
    reasons: score >= 80 ? [] : ['需要改进'],
    missing: [],
    nextActions: [],
  };
}

function check(goalId: string, round: number, inspectorId: string, role: 'member' | 'lead'): GoalCheckRecord {
  return {
    id: `${inspectorId}-${role}-${round}`,
    goalId,
    round,
    inspectorId,
    role,
    status: 'ok',
    summary: 'ok',
    findings: { summary: 'ok', issues: [] },
    finishedAt: Date.now(),
  };
}

async function harness(options: {
  runnerVerdict?: GoalVerdict | null;
  runnerError?: string;
  judgeVerdict?: GoalVerdict;
}) {
  const worker = await startFakeOpencode({ chunks: ['导出已实现'] });
  cleanups.push(() => worker.close());
  const dir = mkdtempSync(join(tmpdir(), 'x-goal-inspection-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(':memory:');
  cleanups.push(() => closeDatabase(db));
  const store = new Store(db);
  const { goalConfigs, inspectors } = setupStores(dir);
  const node = createXNode(buildConfig(dir, worker.url), { store, logger: silentLogger, goalConfigStore: goalConfigs });
  cleanups.push(() => node.stop());

  let judgeCalls = 0;
  const judge: GoalJudgeLike = {
    async evaluate() {
      judgeCalls += 1;
      return { verdict: options.judgeVerdict ?? verdict(95, 'judge'), raw: '', attempts: 1 };
    },
  };
  const events: string[] = [];
  const observedChecks: GoalCheckRecord[] = [];
  const runner: InspectionRunnerLike = {
    async inspect(input) {
      const members = input.members;
      const checks: GoalCheckRecord[] = [];
      for (const item of members) {
        const record = check(input.goalId, input.round, item.id, 'member');
        checks.push(record);
        observedChecks.push(record);
        input.onCheck?.(record);
      }
      const lead = check(input.goalId, input.round, 'lead', 'lead');
      checks.push(lead);
      input.onCheck?.(lead);
      const resultVerdict = options.runnerVerdict === undefined ? verdict(90, 'group') : options.runnerVerdict;
      return {
        verdict: resultVerdict,
        raw: '',
        attempts: 1,
        checks,
        degraded: resultVerdict === null && options.runnerError !== 'INSPECTION_MEMBER_FAILED',
        error: resultVerdict === null ? options.runnerError : undefined,
      };
    },
  };
  const manager = new GoalManager({
    nodeId: 'x-goal-inspection',
    sessions: node.sessions,
    pool: node.pool,
    store,
    configStore: goalConfigs,
    inspectorStore: inspectors,
    inspectionRunner: runner,
    judge,
    logger: silentLogger,
  });
  manager.subscribe((event) => events.push(event.event));
  cleanups.push(() => manager.stop());
  node.start();
  await waitFor(() => worker.eventClientCount() > 0, 5000, 'worker stream');
  const session = node.sessions.createSession({ title: 'inspection', channel: 'web', tags: ['work'] });
  return { manager, session, events, observedChecks, judgeCalls: () => judgeCalls };
}

describe('goal inspection integration', () => {
  it('启用检查组时用负责人结论裁决，并把每员结果写入 goal_checks', async () => {
    const { manager, session, events, observedChecks, judgeCalls } = await harness({});
    const goal = await manager.start({
      sessionId: session.id,
      goal: '实现订单导出',
      memberIds: [BUILTIN_INSPECTOR_ID, 'ins_security'],
    });
    expect(goal.inspectionMemberCount).toBe(2);

    await waitFor(() => manager.get(goal.id)?.status === 'passed', 30000, 'goal passed');
    const detail = manager.getDetail(goal.id)!;
    expect(detail.lastVerdict?.score).toBe(90);
    expect(detail.checks.length).toBeGreaterThanOrEqual(3);
    expect(detail.checks.some((item) => item.role === 'lead')).toBe(true);
    expect(observedChecks.length).toBe(2);
    // 检查组给出结论时不应再走单评审
    expect(judgeCalls()).toBe(0);
    expect(events).toContain('inspecting');
    expect(events).toContain('inspected');
  });

  it('检查组无法给出结论时回退单评审', async () => {
    const { manager, session, judgeCalls } = await harness({ runnerVerdict: null, judgeVerdict: verdict(95, 'fallback') });
    const goal = await manager.start({
      sessionId: session.id,
      goal: '实现订单导出',
      memberIds: [BUILTIN_INSPECTOR_ID],
    });
    await waitFor(() => manager.get(goal.id)?.status === 'passed', 30000, 'goal passed');
    const detail = manager.getDetail(goal.id)!;
    expect(detail.lastVerdict?.summary).toBe('fallback');
    expect(judgeCalls()).toBe(1);
  });

  it('onMemberError=fail 时不再回退单评审，本轮按评审异常收尾', async () => {
    const { manager, session, judgeCalls } = await harness({
      runnerVerdict: null,
      runnerError: 'INSPECTION_MEMBER_FAILED',
      judgeVerdict: verdict(95, 'should-not-run'),
    });
    const goal = await manager.start({
      sessionId: session.id,
      goal: '实现订单导出',
      memberIds: [BUILTIN_INSPECTOR_ID],
    });
    await waitFor(() => manager.get(goal.id)?.status === 'exhausted', 30000, 'goal exhausted');
    expect(judgeCalls()).toBe(0);
    expect(manager.get(goal.id)?.status).not.toBe('passed');
  });

  it('未指定成员时使用默认成员（内置评审员）', async () => {
    const { manager, session } = await harness({});
    const goal = await manager.start({ sessionId: session.id, goal: '实现订单导出' });
    expect(goal.inspectionMemberCount).toBe(1);
    await waitFor(() => manager.get(goal.id)?.status === 'passed', 30000, 'goal passed');
  });
});
