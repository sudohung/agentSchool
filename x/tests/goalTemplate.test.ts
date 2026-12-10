import { describe, expect, it } from 'vitest';
import {
  DEFAULT_JUDGE_TEMPLATE,
  JUDGE_TEMPLATE_PLACEHOLDERS,
  renderJudgeTemplate,
  validateJudgeTemplate,
} from '../src/goal/judgeTemplate';
import { buildJudgePrompt } from '../src/goal/goalPrompts';

const baseInput = {
  goal: '实现订单导出',
  supplement: '',
  result: '已完成导出',
  evidence: [{ toolId: 'p1', name: 'bash', state: 'done' as const, input: { command: 'sed -n 1p a' } }],
  strictness: 3 as const,
};

describe('judge template', () => {
  it('内置模板的占位符全部合法', () => {
    const validation = validateJudgeTemplate(DEFAULT_JUDGE_TEMPLATE);
    expect(validation.ok).toBe(true);
    for (const name of JUDGE_TEMPLATE_PLACEHOLDERS) {
      expect(DEFAULT_JUDGE_TEMPLATE).toContain(`{{${name}}}`);
    }
  });

  it('渲染后不残留占位符', () => {
    const text = buildJudgePrompt(baseInput);
    expect(text).not.toMatch(/\{\{[a-zA-Z]+\}\}/);
    expect(text).toContain('实现订单导出');
    expect(text).toContain('严格程度口径');
    expect(text).toContain('"dimensions"');
  });

  it('拒绝缺少必需占位符的模板', () => {
    const validation = validateJudgeTemplate('只有一段说明文字，'.repeat(30));
    expect(validation.ok).toBe(false);
    expect(validation.missing).toContain('outputFormat');
  });

  it('拒绝未知占位符', () => {
    const template = `${DEFAULT_JUDGE_TEMPLATE}\n{{unknownThing}}`;
    const validation = validateJudgeTemplate(template);
    expect(validation.ok).toBe(false);
    expect(validation.unknown).toEqual(['unknownThing']);
  });

  it('空模板视为使用内置模板', () => {
    expect(validateJudgeTemplate('   ').ok).toBe(true);
  });

  it('未知占位符渲染时原样保留，便于排查', () => {
    expect(renderJudgeTemplate('a {{known}} b {{nope}}', { known: 'X' })).toBe('a X b {{nope}}');
  });

  it('自定义模板生效', () => {
    const template = DEFAULT_JUDGE_TEMPLATE.replace('[验收角色]', '[自定义验收角色]');
    const text = buildJudgePrompt({ ...baseInput, template });
    expect(text).toContain('[自定义验收角色]');
  });
});

describe('evidence status wording', () => {
  it('可用且有证据时不出现「未调用」或「采集不可用」', () => {
    const text = buildJudgePrompt({ ...baseInput, evidenceStatus: 'ok' });
    expect(text).toContain('bash');
    expect(text).not.toContain('未调用任何工具');
    expect(text).not.toContain('采集不可用');
  });

  it('确认未调用时给出「已确认」而不是笼统的「无工具证据」', () => {
    const text = buildJudgePrompt({ ...baseInput, evidence: [], evidenceStatus: 'empty' });
    expect(text).toContain('已确认执行者本轮未调用任何工具');
    expect(text).toContain('evidence 不得高于 60');
  });

  it('采集不可用时不因缺证据扣分', () => {
    const text = buildJudgePrompt({ ...baseInput, evidence: [], evidenceStatus: 'unavailable' });
    expect(text).toContain('采集不可用');
    expect(text).not.toContain('evidence 不得高于 60');
  });

  it('未显式传状态且无证据时按不可用处理（保守）', () => {
    const text = buildJudgePrompt({ ...baseInput, evidence: [] });
    expect(text).toContain('采集不可用');
  });
});
