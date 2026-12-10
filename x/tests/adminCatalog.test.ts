import { afterAll, describe, expect, it } from 'vitest';
import { startFakeOpencode } from './helpers/fakeOpencode';
import { createTestNode, waitFor, type TestNode } from './helpers/testNode';

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
});

const ADMIN_HEADERS = { 'content-type': 'application/json', authorization: 'Bearer goal-token' };

function adminBase(node: TestNode): string {
  return `http://127.0.0.1:${node.adminPort}`;
}

async function createNode(): Promise<TestNode> {
  const worker = await startFakeOpencode({ chunks: ['ok'] });
  cleanups.push(() => worker.close());
  const node = await createTestNode({
    nodeId: 'x-admin-catalog',
    authToken: 'goal-token',
    agents: [{ id: 'worker', baseUrl: worker.url, tags: ['work'], maxConcurrency: 1 }],
  });
  cleanups.push(() => node.close());
  await waitFor(() => worker.eventClientCount() > 0, 5000, 'worker event stream');
  return node;
}

describe('admin agent catalog', () => {
  it('按 profileId 解析实例地址并返回可选模型（评审/拆解模型下拉数据源）', async () => {
    const node = await createNode();
    const response = await fetch(`${adminBase(node)}/api/admin/agents/catalog`, {
      method: 'POST',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({ profileId: 'worker' }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { models: Array<{ value: string }> };
    expect(body.models.length).toBeGreaterThan(0);
    expect(body.models.map((model) => model.value)).toContain('fake/model-a');
  });

  it('未知 profile 且未提供 baseUrl 时返回 400', async () => {
    const node = await createNode();
    const response = await fetch(`${adminBase(node)}/api/admin/agents/catalog`, {
      method: 'POST',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({ profileId: 'missing' }),
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toContain('baseUrl');
  });
});
