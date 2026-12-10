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
import { GoalManager } from '../src/goal/goalManager';
import type { GoalJudgeLike } from '../src/goal/goalJudge';
import type { GoalPlannerLike } from '../src/goal/goalPlanner';

const cleanups: (() => Promise<void> | void)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

function buildConfig(dir: string, workerUrl: string, judgeUrl: string): XConfig {
  return {
    nodeId: 'x-goal-skip',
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

function setupGoalStore(dir: string): GoalConfigStore {
  const store = new GoalConfigStore(join(dir, 'goal.json'), silentLogger);
  store.save({
    ...DEFAULT_GOAL_CONFIG,
    judge: { profileId: 'judge', model: '', timeoutMs: 5000 },
    subgoals: {
      ...DEFAULT_GOAL_CONFIG.subgoals,
      planner: { profileId: 'judge', model: '', timeoutMs: 5000 },
    },
    maxRounds: 3,
    roundTimeoutMs: 3000,
    maxDurationMs: 20000,
  });
  return store;
}

describe('goal skip', () => {
  it('跳过执行中的目标：收尾为 exhausted、保留系统消息、会话可立刻接下一个目标', async () => {
    const worker = await startFakeOpencode({ chunks: ['执行中，请稍候'], delayMs: 400 });
    const judge = await startFakeOpencode({ chunks: ['{"dimensions":{}}'] });
    cleanups.push(() => worker.close());
    cleanups.push(() => judge.close());

    const dir = mkdtempSync(join(tmpdir(), 'x-goal-skip-'));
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
    await waitFor(() => worker.eventClientCount() > 0, 5000, 'worker stream');

    const session = node.sessions.createSession({ title: 'skip', channel: 'web', tags: ['work'] });
    const first = await node.goals.start({ sessionId: session.id, goal: '实现订单导出' });
    await waitFor(() => node.goals.get(first.id)?.status === 'running', 8000, 'goal running');

    const skipped = await node.goals.skip(first.id);
    expect(skipped.status).toBe('exhausted');
    expect(node.goals.get(first.id)?.status).toBe('exhausted');

    const messages = node.sessions.getMessages(session.id);
    expect(messages.some((message) => message.role === 'system' && message.content.includes('已跳过当前目标'))).toBe(true);

    // 跳过之后同一会话可以立即开始下一个目标（不再被 GOAL_ACTIVE 挡住）
    const next = await node.goals.start({ sessionId: session.id, goal: '实现退货导出' });
    expect(next.id).not.toBe(first.id);
    expect(node.goals.get(next.id)).toBeTruthy();
    await node.goals.skip(next.id);
  });

  it('跳过子目标模式的目标：未完成的子目标统一标记 skipped', async () => {
    const worker = await startFakeOpencode({ chunks: ['模块已完成'], delayMs: 10 });
    cleanups.push(() => worker.close());

    const dir = mkdtempSync(join(tmpdir(), 'x-goal-skip-sub-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openDatabase(':memory:');
    cleanups.push(() => closeDatabase(db));
    const store = new Store(db);
    const goalConfigs = setupGoalStore(dir);
    const node = createXNode(buildConfig(dir, worker.url, worker.url), { store, logger: silentLogger, goalConfigStore: goalConfigs });
    cleanups.push(() => node.stop());

    const planner: GoalPlannerLike = {
      async plan() {
        return {
          summary: '拆成两个子目标',
          subgoals: [
            {
              seq: 1, title: '子目标一', description: '实现模块 A', acceptance: ['A 可运行'],
              questions: [], dependsOn: [],
            },
            {
              seq: 2, title: '子目标二', description: '实现模块 B', acceptance: ['B 可运行'],
              questions: [], dependsOn: [1],
            },
          ],
          risks: [],
        };
      },
    };
    const judge: GoalJudgeLike = {
      async evaluate() {
        return {
          verdict: {
            score: 90,
            passed: true,
            dimensions: { coverage: 90, correctness: 90, completeness: 90, quality: 90, evidence: 90 },
            summary: '通过',
            reasons: [],
            missing: [],
            nextActions: [],
          },
          raw: '',
          attempts: 1,
        };
      },
    };
    const manager = new GoalManager({
      nodeId: 'x-goal-skip-sub',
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

    const session = node.sessions.createSession({ title: 'skip subgoals', channel: 'web', tags: ['work'] });
    const view = await manager.start({ sessionId: session.id, goal: '实现 A 和 B', decompose: true });
    await waitFor(() => manager.get(view.id)?.status === 'clarifying', 5000, 'clarifying');

    const drafted = manager.getDetail(view.id)!;
    await manager.confirmSubgoal({ goalId: view.id, subgoalId: drafted.subgoals[0].id });

    const skipped = await manager.skip(view.id);
    expect(skipped.status).toBe('exhausted');
    const detail = manager.getDetail(view.id)!;
    expect(detail.subgoals.map((item) => item.status)).toEqual(['skipped', 'skipped']);

    // 继续目标不能把「全部跳过」误判为达成
    await manager.resume(view.id);
    await waitFor(() => manager.get(view.id)?.status === 'exhausted', 5000, 'resume keeps exhausted');
    expect(manager.get(view.id)?.status).toBe('exhausted');
  });
});
