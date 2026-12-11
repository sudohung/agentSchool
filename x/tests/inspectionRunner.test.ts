import { afterAll, describe, expect, it } from 'vitest';
import { startFakeOpencode } from './helpers/fakeOpencode';
import { createTestNode, waitFor, type TestNode } from './helpers/testNode';
import { InspectionRunner } from '../src/goal/inspectionRunner';
import { DEFAULT_GOAL_CONFIG } from '../src/goal/goalConfig';
import type { GoalCheckRecord, InspectorConfig, InspectionConfig } from '../src/goal/goalTypes';

const cleanups: Array<() => Promise<void> | void> = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

function member(id: string, profileId: string, order = 10): InspectorConfig {
  return {
    id,
    name: id,
    domain: '测试领域',
    description: '',
    prompt: '重点检查：目标是否达成；是否存在明显回归；建议是否可执行。',
    profileId,
    model: '',
    enabled: true,
    builtin: false,
    order,
  };
}

const FINDINGS = '{"summary":"发现 1 个问题","issues":[{"severity":"major","area":"边界","detail":"未处理空数组","suggestion":"补空值分支"}]}';
const VERDICT = '{"dimensions":{"coverage":70,"correctness":70,"completeness":70,"quality":70,"evidence":70},"verdict":"fail","summary":"需要改进","reasons":["边界未处理"],"missing":[],"nextActions":["补空值分支"]}';

function settings(overrides: Partial<InspectionConfig> = {}): InspectionConfig {
  return {
    ...DEFAULT_GOAL_CONFIG.inspection,
    lead: { profileId: 'lead', model: '', timeoutMs: 5000 },
    memberTimeoutMs: 10000,
    totalTimeoutMs: 20000,
    ...overrides,
  };
}

async function setupNode(memberUrl: string, leadUrl: string, extraProfiles: Array<{ id: string; baseUrl: string }> = []): Promise<TestNode> {
  const node = await createTestNode({
    nodeId: 'x-inspection-runner',
    authToken: 'goal-token',
    agents: [
      { id: 'member', baseUrl: memberUrl, tags: ['inspect'], maxConcurrency: 4 },
      { id: 'lead', baseUrl: leadUrl, tags: ['lead'], maxConcurrency: 1 },
      ...extraProfiles.map((item) => ({ id: item.id, baseUrl: item.baseUrl, tags: ['inspect'], maxConcurrency: 1 })),
    ],
  });
  cleanups.push(() => node.close());
  await waitFor(() => node.port > 0, 5000, 'node up');
  return node;
}

function inspectInput(members: InspectorConfig[], overrides: Partial<InspectionConfig> = {}) {
  const checks: GoalCheckRecord[] = [];
  return {
    checks,
    input: {
      goalId: 'g_test',
      round: 1,
      goal: '实现导出',
      supplement: '',
      result: '已实现导出',
      evidence: [],
      evidenceStatus: 'ok' as const,
      members,
      settings: settings(overrides),
      threshold: 80,
      onCheck: (record: GoalCheckRecord) => checks.push(record),
    },
  };
}

describe('inspection runner', () => {
  it('并行检核 + 负责人汇总，产出 verdict 并记录每人结果', async () => {
    const memberFake = await startFakeOpencode({ chunks: [FINDINGS], delayMs: 120 });
    const leadFake = await startFakeOpencode({ chunks: [VERDICT], delayMs: 10 });
    cleanups.push(() => memberFake.close(), () => leadFake.close());
    const node = await setupNode(memberFake.url, leadFake.url);
    const runner = new InspectionRunner({ pool: node.pool });

    const { input, checks } = inspectInput([member('a', 'member', 0), member('b', 'member', 1), member('c', 'member', 2)], { maxParallel: 3 });
    const result = await runner.inspect(input);

    expect(result.verdict?.score).toBe(70);
    expect(result.degraded).toBe(false);
    expect(result.checks.filter((check) => check.role === 'member')).toHaveLength(3);
    expect(result.checks.filter((check) => check.role === 'lead')).toHaveLength(1);
    expect(checks).toHaveLength(4);
    // 3 个检查员确实并发（fake opencode 记录到的最大并发 > 1）
    expect(memberFake.maxActivePrompts()).toBeGreaterThan(1);
    const leadCheck = result.checks.find((check) => check.role === 'lead');
    expect(leadCheck?.score).toBe(70);
    expect(leadCheck?.dimensions?.coverage).toBe(70);
  });

  it('检查员自定义模板会进入实际提示词（含 focus 替换）', async () => {
    const memberFake = await startFakeOpencode({ chunks: [FINDINGS] });
    const leadFake = await startFakeOpencode({ chunks: [VERDICT] });
    cleanups.push(() => memberFake.close(), () => leadFake.close());
    const node = await setupNode(memberFake.url, leadFake.url);
    const runner = new InspectionRunner({ pool: node.pool });

    const custom: InspectorConfig = {
      ...member('a', 'member'),
      template: [
        '[自定义模板标记]',
        '你是「{{name}}」，领域：{{domain}}，只做检核，不修改任何文件，也不调用任何工具。',
        '关注点：{{focus}}',
        '',
        '[目标]',
        '{{goal}}',
        '',
        '[产物]',
        '{{result}}',
        '',
        '[输出]',
        '{{outputFormat}}',
      ].join('\n'),
    };
    const { input } = inspectInput([custom]);
    const result = await runner.inspect(input);

    expect(result.verdict).toBeTruthy();
    const prompt = memberFake.prompts[0].text;
    expect(prompt).toContain('[自定义模板标记]');
    expect(prompt).toContain('关注点：重点检查：目标是否达成');
    expect(prompt).not.toContain('{{focus}}');
    expect(prompt).toContain('"issues"');
  });

  it('全部检查员失败时返回 degraded，交由上层回退单评审', async () => {
    const node = await setupNode('http://127.0.0.1:1', 'http://127.0.0.1:1');
    const runner = new InspectionRunner({ pool: node.pool });
    const { input } = inspectInput([member('a', 'member')]);
    const result = await runner.inspect(input);
    expect(result.verdict).toBeNull();
    expect(result.degraded).toBe(true);
    expect(result.error).toBe('INSPECTION_ALL_FAILED');
    expect(result.checks[0].status).toBe('error');
  });

  it('onMemberError=fail 时任一成员失败即判失败', async () => {
    const memberFake = await startFakeOpencode({ chunks: [FINDINGS], delayMs: 5 });
    const leadFake = await startFakeOpencode({ chunks: [VERDICT], delayMs: 5 });
    cleanups.push(() => memberFake.close(), () => leadFake.close());
    const node = await setupNode(memberFake.url, leadFake.url, [{ id: 'broken', baseUrl: 'http://127.0.0.1:1' }]);
    const runner = new InspectionRunner({ pool: node.pool });

    const { input } = inspectInput([member('a', 'member'), member('b', 'broken')], { onMemberError: 'fail' });
    const result = await runner.inspect(input);
    expect(result.verdict).toBeNull();
    expect(result.degraded).toBe(false);
    expect(result.error).toBe('INSPECTION_MEMBER_FAILED');
  });

  it('负责人输出非法 JSON 且修复失败时降级', async () => {
    const memberFake = await startFakeOpencode({ chunks: [FINDINGS], delayMs: 5 });
    const leadFake = await startFakeOpencode({ chunks: ['不是 JSON，只是解释了评审过程'], delayMs: 5 });
    cleanups.push(() => memberFake.close(), () => leadFake.close());
    const node = await setupNode(memberFake.url, leadFake.url);
    const runner = new InspectionRunner({ pool: node.pool });

    const { input } = inspectInput([member('a', 'member')]);
    const result = await runner.inspect(input);
    // 修复重试仍然拿不到合法 JSON → 降级
    expect(result.verdict).toBeNull();
    expect(result.degraded).toBe(true);
    expect(leadFake.prompts.length).toBeGreaterThanOrEqual(2);
  });
});
