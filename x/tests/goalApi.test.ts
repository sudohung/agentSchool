import { afterAll, describe, expect, it } from 'vitest';
import { startFakeOpencode } from './helpers/fakeOpencode';
import { createTestNode, sleep, waitFor, type TestNode } from './helpers/testNode';

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
});

function webBase(node: TestNode): string {
  return `http://127.0.0.1:${node.port}`;
}

function adminBase(node: TestNode): string {
  return `http://127.0.0.1:${node.adminPort}`;
}

const WEB_HEADERS = { 'content-type': 'application/json', authorization: 'Bearer goal-token' };
const ADMIN_HEADERS = { 'content-type': 'application/json', authorization: 'Bearer goal-token' };

describe('goal HTTP API', () => {
  it('saves strictness config and runs a goal through the web endpoints', async () => {
    const worker = await startFakeOpencode({ chunks: ['导出功能已实现'] });
    const judge = await startFakeOpencode({
      chunks: ['{"dimensions":{"coverage":95,"correctness":95,"completeness":95,"quality":95,"evidence":95},"summary":"通过"}'],
    });
    cleanups.push(() => worker.close(), () => judge.close());

    const node = await createTestNode({
      nodeId: 'x-goal-api',
      authToken: 'goal-token',
      agents: [
        { id: 'worker', baseUrl: worker.url, tags: ['work'], maxConcurrency: 1 },
        { id: 'judge', baseUrl: judge.url, tags: ['judge'], maxConcurrency: 1 },
      ],
    });
    cleanups.push(() => node.close());
    await waitFor(() => worker.eventClientCount() > 0 && judge.eventClientCount() > 0, 5000, 'event streams');

    const configResponse = await fetch(`${adminBase(node)}/api/admin/goal/config`, {
      method: 'POST',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({
        config: {
          enabled: true,
          judge: { profileId: 'judge', model: '', timeoutMs: 5000 },
          strictness: 4,
          passScore: null,
          maxRounds: 2,
          roundTimeoutMs: 5000,
          maxDurationMs: 15000,
          noProgressRounds: 2,
          minScoreDelta: 2,
          onExhausted: 'deliver_best',
          onJudgeError: 'retry_then_deliver_best',
          pinWorker: true,
          maxConcurrentGoals: 2,
        },
      }),
    });
    expect(configResponse.status).toBe(200);
    const configBody = (await configResponse.json()) as { effectiveThreshold: number };
    expect(configBody.effectiveThreshold).toBe(90);

    const created = await fetch(`${webBase(node)}/api/sessions`, {
      method: 'POST',
      headers: WEB_HEADERS,
      body: JSON.stringify({ title: 'api goal' }),
    });
    expect(created.status).toBe(201);
    const session = (await created.json()) as { session: { id: string } };

    const started = await fetch(`${webBase(node)}/api/goals`, {
      method: 'POST',
      headers: WEB_HEADERS,
      body: JSON.stringify({ sessionId: session.session.id, goal: '实现订单导出' }),
    });
    expect(started.status).toBe(202);
    const startedBody = (await started.json()) as { goal: { id: string; threshold: number; strictness: number } };
    expect(startedBody.goal.threshold).toBe(90);
    expect(startedBody.goal.strictness).toBe(4);

    const empty = await fetch(`${webBase(node)}/api/goals`, {
      method: 'POST',
      headers: WEB_HEADERS,
      body: JSON.stringify({ sessionId: session.session.id, goal: '  ' }),
    });
    expect(empty.status).toBe(400);

    const deadline = Date.now() + 15000;
    let goalStatus = '';
    while (Date.now() < deadline) {
      const response = await fetch(`${webBase(node)}/api/goals/${startedBody.goal.id}`, { headers: WEB_HEADERS });
      const body = (await response.json()) as { goal?: { status: string } };
      goalStatus = body.goal?.status || '';
      if (goalStatus === 'passed') break;
      await sleep(50);
    }
    expect(goalStatus).toBe('passed');

    const detailResponse = await fetch(`${webBase(node)}/api/goals/${startedBody.goal.id}`, { headers: WEB_HEADERS });
    const detail = (await detailResponse.json()) as { goal: { status: string; rounds: unknown[]; bestScore: number } };
    expect(detail.goal.status).toBe('passed');
    expect(detail.goal.bestScore).toBe(95);
    expect(detail.goal.rounds).toHaveLength(1);

    const listResponse = await fetch(`${adminBase(node)}/api/admin/goals?limit=10`, { headers: ADMIN_HEADERS });
    const list = (await listResponse.json()) as { goals: Array<{ id: string; status: string }> };
    expect(list.goals.some((goal) => goal.id === startedBody.goal.id && goal.status === 'passed')).toBe(true);

    const sessionDetail = await fetch(`${webBase(node)}/api/sessions/${session.session.id}?messages=0`, { headers: WEB_HEADERS });
    const sessionBody = (await sessionDetail.json()) as { goal: { id: string; status: string } | null };
    expect(sessionBody.goal).toMatchObject({ id: startedBody.goal.id, status: 'passed' });
  }, 30000);

  it('rejects goal creation while another goal is active in the same session', async () => {
    const worker = await startFakeOpencode({ chunks: ['slow'], delayMs: 150 });
    cleanups.push(() => worker.close());
    const node = await createTestNode({
      nodeId: 'x-goal-conflict',
      authToken: 'goal-token',
      agents: [{ id: 'worker', baseUrl: worker.url, tags: ['work'], maxConcurrency: 2 }],
    });
    cleanups.push(() => node.close());
    await waitFor(() => worker.eventClientCount() > 0, 5000, 'worker stream');

    const configResponse = await fetch(`${adminBase(node)}/api/admin/goal/config`, {
      method: 'POST',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({
        config: {
          judge: { profileId: 'worker', model: '', timeoutMs: 5000 },
          maxRounds: 3,
          roundTimeoutMs: 5000,
          maxDurationMs: 15000,
        },
      }),
    });
    expect(configResponse.status).toBe(200);

    const created = await fetch(`${webBase(node)}/api/sessions`, {
      method: 'POST',
      headers: WEB_HEADERS,
      body: JSON.stringify({ title: 'conflict' }),
    });
    const session = (await created.json()) as { session: { id: string } };

    const first = await fetch(`${webBase(node)}/api/goals`, {
      method: 'POST',
      headers: WEB_HEADERS,
      body: JSON.stringify({ sessionId: session.session.id, goal: '第一个目标' }),
    });
    expect(first.status).toBe(202);

    const second = await fetch(`${webBase(node)}/api/goals`, {
      method: 'POST',
      headers: WEB_HEADERS,
      body: JSON.stringify({ sessionId: session.session.id, goal: '第二个目标' }),
    });
    expect(second.status).toBe(409);
  }, 30000);
});
