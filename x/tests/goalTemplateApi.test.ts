import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_JUDGE_TEMPLATE } from '../src/goal/judgeTemplate';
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

async function createNode(
  agents: Array<{ id: string; baseUrl: string; tags: string[]; maxConcurrency: number }> = [],
): Promise<TestNode> {
  const node = await createTestNode({ nodeId: 'x-goal-template', authToken: 'goal-token', agents });
  cleanups.push(() => node.close());
  await waitFor(() => node.port > 0 && node.adminPort > 0, 5000, 'node ports');
  return node;
}

describe('judge template HTTP API', () => {
  it('默认返回内置模板与占位符清单', async () => {
    const node = await createNode();
    const response = await fetch(`${adminBase(node)}/api/admin/goal/judge-template`, { headers: ADMIN_HEADERS });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      template: string;
      custom: boolean;
      defaultTemplate: string;
      placeholders: string[];
      requiredPlaceholders: string[];
    };
    expect(body.custom).toBe(false);
    expect(body.template).toBe('');
    expect(body.defaultTemplate).toContain('{{outputFormat}}');
    expect(body.placeholders).toContain('evidenceBlock');
    expect(body.requiredPlaceholders).toContain('rules');
  });

  it('拒绝缺少必需占位符的模板', async () => {
    const node = await createNode();
    const response = await fetch(`${adminBase(node)}/api/admin/goal/judge-template`, {
      method: 'POST',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({ template: '太短的模板' }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('模板过短');
  });

  it('保存合法模板后可回读，并能恢复内置模板', async () => {
    const judge = await startFakeOpencode({ chunks: ['ok'] });
    cleanups.push(() => judge.close());
    const node = await createNode([
      { id: 'judge', baseUrl: judge.url, tags: ['judge'], maxConcurrency: 1 },
    ]);
    const defaults = (await (
      await fetch(`${adminBase(node)}/api/admin/goal/judge-template`, { headers: ADMIN_HEADERS })
    ).json()) as { defaultTemplate: string };
    const custom = defaults.defaultTemplate.replace('[验收角色]', '[自定义验收角色]');

    const saved = await fetch(`${adminBase(node)}/api/admin/goal/judge-template`, {
      method: 'POST',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({ template: custom }),
    });
    expect(saved.status).toBe(200);

    const after = (await (
      await fetch(`${adminBase(node)}/api/admin/goal/judge-template`, { headers: ADMIN_HEADERS })
    ).json()) as { template: string; custom: boolean };
    expect(after.custom).toBe(true);
    expect(after.template).toContain('[自定义验收角色]');

    // 其它配置保存不应覆盖模板
    const configResponse = await fetch(`${adminBase(node)}/api/admin/goal/config`, {
      method: 'POST',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({
        config: { maxRounds: 3, judge: { profileId: 'judge', model: '', timeoutMs: 5000 } },
      }),
    });
    expect(configResponse.status).toBe(200);
    const config = (await (
      await fetch(`${adminBase(node)}/api/admin/goal/config`, { headers: ADMIN_HEADERS })
    ).json()) as { config: { judge: { template?: string } } };
    expect(config.config.judge.template).toContain('[自定义验收角色]');

    const reset = await fetch(`${adminBase(node)}/api/admin/goal/judge-template`, {
      method: 'POST',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({ template: '' }),
    });
    expect(reset.status).toBe(200);
    const empty = (await (
      await fetch(`${adminBase(node)}/api/admin/goal/judge-template`, { headers: ADMIN_HEADERS })
    ).json()) as { template: string; custom: boolean };
    expect(empty.custom).toBe(false);
    expect(empty.template).toBe('');
  });
  it('Agentic 生成只返回草稿，不自动保存', async () => {
    const judge = await startFakeOpencode({ chunks: [DEFAULT_JUDGE_TEMPLATE.replace('[验收角色]', '[生成草稿]')] });
    cleanups.push(() => judge.close());
    const node = await createNode([
      { id: 'judge', baseUrl: judge.url, tags: ['judge'], maxConcurrency: 1 },
    ]);
    await waitFor(() => judge.eventClientCount() > 0, 5000, 'judge event stream');
    await fetch(`${adminBase(node)}/api/admin/goal/config`, {
      method: 'POST',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({ config: { judge: { profileId: 'judge', model: '', timeoutMs: 5000 } } }),
    });

    const response = await fetch(`${adminBase(node)}/api/admin/goal/judge-template/generate`, {
      method: 'POST',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({ hint: '更严格', current: '' }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { template: string };
    expect(body.template).toContain('[生成草稿]');
    expect(body.template).toContain('{{outputFormat}}');

    // 生成动作不落盘：模板仍是内置
    const after = (await (
      await fetch(`${adminBase(node)}/api/admin/goal/judge-template`, { headers: ADMIN_HEADERS })
    ).json()) as { custom: boolean };
    expect(after.custom).toBe(false);
  });
});
