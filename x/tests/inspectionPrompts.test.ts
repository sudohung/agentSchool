import { describe, expect, it } from 'vitest';
import type { InspectorConfig } from '../src/goal/goalTypes';
import {
  buildInspectorPrompt,
  buildLeadPrompt,
  parseInspectorOutput,
  summarizeChecks,
  type LeadMemberResult,
} from '../src/goal/inspectionPrompts';

const inspector: InspectorConfig = {
  id: 'ins_security',
  name: '安全审查员',
  domain: '安全与权限',
  description: '',
  prompt: '重点检查：硬编码密钥；鉴权与越权路径；敏感信息落日志。',
  profileId: 'worker',
  model: '',
  enabled: true,
  builtin: false,
  order: 10,
};

describe('inspection prompts', () => {
  it('检查员提示词包含领域与检核要点，且无残留占位符', () => {
    const text = buildInspectorPrompt({
      inspector,
      goal: '实现订单导出',
      supplement: '别动历史数据',
      result: '已实现导出',
      evidence: [{ toolId: 'p1', name: 'bash', state: 'done', input: { command: 'ls' } }],
      evidenceStatus: 'ok',
      includeEvidence: true,
    });
    expect(text).toContain('安全审查员');
    expect(text).toContain('安全与权限');
    expect(text).toContain('硬编码密钥');
    expect(text).toContain('实现订单导出');
    expect(text).toContain('bash');
    expect(text).toContain('"issues"');
    expect(text).not.toMatch(/\{\{[a-zA-Z]+\}\}/);
    // 段落之间保留空行，避免所有小节紧贴在一起
    expect(text).toContain('<<<END_USER_CONTENT>>>\n\n[用户补充/验收约束]');
  });

  it('关闭证据时不含工具证据段', () => {
    const text = buildInspectorPrompt({
      inspector,
      goal: 'g',
      supplement: '',
      result: 'r',
      evidence: [{ toolId: 'p1', name: 'bash', state: 'done' }],
      evidenceStatus: 'ok',
      includeEvidence: false,
    });
    expect(text).not.toContain('## 本轮工具证据');
  });

  it('采集不可用时明确提示不要判定虚报', () => {
    const text = buildInspectorPrompt({
      inspector,
      goal: 'g',
      supplement: '',
      result: 'r',
      evidence: [],
      evidenceStatus: 'unavailable',
      includeEvidence: true,
    });
    expect(text).toContain('不代表执行者没有调用工具');
  });

  it('解析检查员输出：兼容代码块、过滤非法项、归一化严重度', () => {
    const raw = '```json\n' + JSON.stringify({
      summary: '基本可用',
      issues: [
        { severity: 'blocker', area: '鉴权', detail: '未校验门店归属', suggestion: '加 ownerId 过滤' },
        { severity: 'weird', area: '日志', detail: '参数落日志', suggestion: '脱敏' },
        { severity: 'major', detail: '' },
      ],
      positives: ['结构清晰', 123],
    }) + '\n```';
    const findings = parseInspectorOutput(raw);
    expect(findings?.summary).toBe('基本可用');
    expect(findings?.issues).toHaveLength(2);
    expect(findings?.issues[1].severity).toBe('minor');
    expect(findings?.positives).toEqual(['结构清晰']);
  });

  it('非法输出返回 null', () => {
    expect(parseInspectorOutput('not json')).toBeNull();
    expect(parseInspectorOutput('')).toBeNull();
    // 数组包裹时仍能提取内部对象（容错优先）
    expect(parseInspectorOutput('[{"summary":"x"}]')?.summary).toBe('x');
  });

  it('负责人提示词汇总各成员结论', () => {
    const members: LeadMemberResult[] = [
      {
        inspector,
        status: 'ok',
        findings: {
          summary: '发现 2 个问题',
          issues: [{ severity: 'blocker', area: '鉴权', detail: '未校验归属', suggestion: '加过滤' }],
        },
      },
      { inspector: { ...inspector, id: 'ins_perf', name: '性能审查员' }, status: 'error', findings: { summary: '', issues: [] }, error: 'TIMEOUT' },
    ];
    const text = buildLeadPrompt({ goal: 'g', supplement: '', result: 'r', members });
    expect(text).toContain('安全审查员');
    expect(text).toContain('性能审查员');
    expect(text).toContain('检核失败：TIMEOUT');
    expect(text).toContain('"dimensions"');
    expect(text).toContain('成员检核结果');
  });

  it('摘要文案包含人数与问题统计', () => {
    const text = summarizeChecks({ total: 3, ok: 2, failed: 1, blockers: 1, majors: 2, minors: 0, degraded: false });
    expect(text).toContain('3 人');
    expect(text).toContain('1 人失败');
    expect(text).toContain('阻塞 1');
    expect(text).toContain('重要 2');
  });
});
