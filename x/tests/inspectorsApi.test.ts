import { afterAll, describe, expect, it } from 'vitest';
import { startFakeOpencode } from './helpers/fakeOpencode';
import { createTestNode, waitFor, type TestNode } from './helpers/testNode';

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
});

const HEADERS = { 'content-type': 'application/json', authorization: 'Bearer goal-token' };

function adminBase(node: TestNode): string {
  return `http://127.0.0.1:${node.adminPort}`;
}

function webBase(node: TestNode): string {
  return `http://127.0.0.1:${node.port}`;
}

async function setup(): Promise<TestNode> {
  const worker = await startFakeOpencode({ chunks: ['导出已实现'] });
  const judge = await startFakeOpencode({
    chunks: ['{"dimensions":{"coverage":95,"correctness":95,"completeness":95,"quality":95,"evidence":95},"verdict":"pass","summary":"通过","reasons":[],"missing":[],"nextActions":[]}'],
  });
  cleanups.push(() => worker.close(), () => judge.close());
  const node = await createTestNode({
    nodeId: 'x-inspectors-api',
    authToken: 'goal-token',
    agents: [
      { id: 'worker', baseUrl: worker.url, tags: ['work'], maxConcurrency: 2 },
      { id: 'judge', baseUrl: judge.url, tags: ['judge'], maxConcurrency: 2 },
    ],
  });
  cleanups.push(() => node.close());
  await waitFor(() => worker.eventClientCount() > 0 && judge.eventClientCount() > 0, 5000, 'event streams');
  return node;
}

const custom = {
  id: 'ins_security',
  name: '安全审查员',
  domain: '安全与权限',
  description: '关注密钥与越权',
  prompt: '重点检查：是否硬编码密钥；鉴权与越权路径；敏感信息是否落日志。',
  profileId: 'judge',
  model: '',
  enabled: true,
  order: 10,
};

describe('inspectors HTTP API', () => {
  it('默认包含内置评审员，支持增删改查且内置项不可删', async () => {
    const node = await setup();

    const initial = await (await fetch(`${adminBase(node)}/api/admin/inspectors`, { headers: HEADERS })).json() as {
      items: Array<{ id: string; builtin: boolean }>;
      builtinId: string;
    };
    expect(initial.builtinId).toBe('builtin-reviewer');
    expect(initial.items.some((item) => item.id === 'builtin-reviewer' && item.builtin)).toBe(true);

    const created = await fetch(`${adminBase(node)}/api/admin/inspectors`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ mode: 'create', inspector: custom }),
    });
    expect(created.status).toBe(200);
    expect(((await created.json()) as { items: Array<{ id: string }> }).items.some((item) => item.id === 'ins_security')).toBe(true);

    const updated = await fetch(`${adminBase(node)}/api/admin/inspectors`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ mode: 'update', inspector: { ...custom, name: '安全审查（改）' } }),
    });
    expect(updated.status).toBe(200);
    const updatedItems = ((await updated.json()) as { items: Array<{ id: string; name: string }> }).items;
    expect(updatedItems.find((item) => item.id === 'ins_security')?.name).toBe('安全审查（改）');

    const bad = await fetch(`${adminBase(node)}/api/admin/inspectors`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ mode: 'create', inspector: { ...custom, id: 'BadId' } }),
    });
    expect(bad.status).toBe(400);

    const deleteBuiltin = await fetch(`${adminBase(node)}/api/admin/inspectors/builtin-reviewer`, {
      method: 'DELETE',
      headers: HEADERS,
    });
    expect(deleteBuiltin.status).toBe(400);

    const removed = await fetch(`${adminBase(node)}/api/admin/inspectors/ins_security`, {
      method: 'DELETE',
      headers: HEADERS,
    });
    expect(removed.status).toBe(200);
    expect(((await removed.json()) as { items: Array<{ id: string }> }).items.some((item) => item.id === 'ins_security')).toBe(false);
  });

  it('web 端可拉取启用的检查员，并随目标固化成员', async () => {
    const node = await setup();
    await fetch(`${adminBase(node)}/api/admin/inspectors`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ mode: 'create', inspector: custom }),
    });

    const list = await (await fetch(`${webBase(node)}/api/inspectors`, { headers: HEADERS })).json() as {
      items: Array<{ id: string; name: string; domain: string; description: string }>;
    };
    expect(list.items.some((item) => item.id === 'ins_security')).toBe(true);
    expect(Object.keys(list.items[0]).sort()).toEqual(['description', 'domain', 'id', 'name']);

    const configSaved = await fetch(`${adminBase(node)}/api/admin/goal/config`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({
        config: {
          judge: { profileId: 'judge', model: '', timeoutMs: 5000 },
          inspection: { lead: { profileId: 'judge', model: '', timeoutMs: 5000 } },
        },
      }),
    });
    expect(configSaved.status).toBe(200);

    const session = await fetch(`${webBase(node)}/api/sessions`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ title: 'inspection goal' }),
    });
    const sessionBody = await session.json() as { session: { id: string } };

    const started = await fetch(`${webBase(node)}/api/goals`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({
        sessionId: sessionBody.session.id,
        goal: '实现订单导出',
        memberIds: ['builtin-reviewer', 'ins_security'],
      }),
    });
    expect(started.status).toBe(202);
    const startedBody = await started.json() as { goal: { id: string; inspectionMemberCount?: number } };
    expect(startedBody.goal.inspectionMemberCount).toBe(2);

    let status = '';
    for (let i = 0; i < 300; i += 1) {
      const response = await fetch(`${webBase(node)}/api/goals/${startedBody.goal.id}`, { headers: HEADERS });
      const body = await response.json() as { goal: { status: string } };
      status = body.goal.status;
      if (['passed', 'failed', 'exhausted', 'cancelled'].includes(status)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(status).toBe('passed');

    const detail = await (await fetch(`${webBase(node)}/api/goals/${startedBody.goal.id}`, { headers: HEADERS })).json() as {
      goal: { checks: Array<{ role: string; status: string; inspectorId: string }> };
    };
    // 内置检查员使用 judge 实例（返回的不是 findings JSON）→ 记录失败；随后回退单评审仍能通过
    expect(detail.goal.checks.length).toBeGreaterThanOrEqual(1);
    expect(detail.goal.checks.some((item) => item.role === 'member')).toBe(true);
  });
});
