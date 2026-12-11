import { describe, expect, it } from 'vitest';
import {
  buildInspectorFocusGenerationPrompt,
  buildInspectorTemplateGenerationPrompt,
} from '../src/goal/inspectorTemplateAgent';
import {
  INSPECTOR_TEMPLATE_PLACEHOLDERS,
  REQUIRED_INSPECTOR_TEMPLATE_PLACEHOLDERS,
} from '../src/goal/inspectorConfig';
import { DEFAULT_INSPECTOR_TEMPLATE } from '../src/goal/inspectionPrompts';

const inspector = {
  name: '安全审查员',
  domain: '安全与权限',
  prompt: '重点检查：硬编码密钥；鉴权与越权路径；敏感信息是否落日志。',
};

describe('inspector template generation prompt', () => {
  it('包含检查员领域信息与全部可用占位符', () => {
    const text = buildInspectorTemplateGenerationPrompt({ inspector, hint: '', current: '' });
    expect(text).toContain('安全审查员');
    expect(text).toContain('安全与权限');
    expect(text).toContain('硬编码密钥');
    for (const name of INSPECTOR_TEMPLATE_PLACEHOLDERS) {
      expect(text).toContain(`{{${name}}}`);
    }
    // 未提供当前模板时以内置模板作为参考
    expect(text).toContain(DEFAULT_INSPECTOR_TEMPLATE.split('\n')[0]);
  });

  it('检核要点生成提示词包含名称/领域/描述与长度约束', () => {
    const text = buildInspectorFocusGenerationPrompt({
      inspector: { name: '性能审查员', domain: '性能与资源', description: '关注 N+1 与无界并发' },
      hint: '更强调可复现的验证',
      current: '旧的要点',
    });
    expect(text).toContain('性能审查员');
    expect(text).toContain('性能与资源');
    expect(text).toContain('关注 N+1 与无界并发');
    expect(text).toContain('更强调可复现的验证');
    expect(text).toContain('旧的要点');
    expect(text).toContain('40–300 字');
    expect(text).toContain('纯文本');
  });

  it('声明必需占位符并透传生成意图', () => {
    const text = buildInspectorTemplateGenerationPrompt({
      inspector,
      hint: '更强调可复现的验证步骤',
      current: '[检查角色]\n{{focus}}\n{{goal}}\n{{result}}\n{{outputFormat}}',
    });
    for (const name of REQUIRED_INSPECTOR_TEMPLATE_PLACEHOLDERS) {
      expect(text).toContain(`{{${name}}}`);
    }
    expect(text).toContain('更强调可复现的验证步骤');
    expect(text).toContain('[检查角色]');
  });
});
