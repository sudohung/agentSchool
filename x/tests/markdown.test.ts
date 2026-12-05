import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import MarkdownIt from 'markdown-it';
import { describe, expect, it } from 'vitest';

interface MarkdownApi {
  render(raw: string): string;
}

function loadMarkdown(): MarkdownApi {
  const source = readFileSync(join(process.cwd(), 'web/markdown.js'), 'utf8');
  const sandbox: Record<string, unknown> = {
    window: { markdownit: MarkdownIt },
    module: { exports: {} },
    console,
  };
  sandbox.globalThis = sandbox;
  createContext(sandbox);
  runInContext(source, sandbox);
  const api = (sandbox.window as { XMarkdown?: MarkdownApi }).XMarkdown;
  if (!api) throw new Error('XMarkdown not exposed');
  return api;
}

const markdown = loadMarkdown();
const render = (source: string) => markdown.render(source);

describe('web markdown render', () => {
  it('renders headings, emphasis, inline code and soft line breaks', () => {
    const html = render('# 标题\n\n这是 **粗体**、*斜体*、~~删除~~ 和 `code`。\n第二行');
    expect(html).toContain('<h1>标题</h1>');
    expect(html).toContain('<strong>粗体</strong>');
    expect(html).toContain('<em>斜体</em>');
    expect(html).toContain('<s>删除</s>');
    expect(html).toContain('<code>code</code>');
    expect(html).toContain('<br>');
  });

  it('renders nested ordered and unordered lists', () => {
    const html = render('- 一\n  - 嵌套\n- 二\n\n3. 三\n4. 四');
    expect(html).toContain('<ul>');
    expect(html).toContain('<li>一');
    expect(html).toContain('<ul>\n<li>嵌套</li>\n</ul>');
    expect(html).toContain('<ol start="3">');
    expect(html).toContain('<li>四</li>');
  });

  it('renders GFM tables with alignment inside a scroll container', () => {
    const html = render('| 名称 | 数量 |\n| :-- | --: |\n| A | 1 |');
    expect(html).toContain('<div class="md-table-wrap"><table class="md-table">');
    expect(html).toContain('<th style="text-align:left">名称</th>');
    expect(html).toContain('<td style="text-align:right">1</td>');
    expect(html).toContain('</table></div>');
  });

  it('keeps fenced code content intact and escaped', () => {
    const html = render('```ts\nconst x = 1 < 2 && "a";\n```');
    expect(html).toContain('<pre><code class="language-ts">');
    expect(html).toContain('1 &lt; 2 &amp;&amp; &quot;a&quot;');
    expect(html).not.toContain('<script');
  });

  it('renders an unclosed fence as code instead of throwing', () => {
    const html = render('```\nconst a = 1');
    expect(html).toContain('<pre><code>');
    expect(html).toContain('const a = 1');
  });

  it('renders multiline blockquotes', () => {
    const html = render('> 第一行\n> 第二行');
    expect(html).toContain('<blockquote>');
    expect(html).toContain('第一行');
    expect(html).toContain('第二行');
  });

  it('escapes raw HTML to prevent XSS', () => {
    const html = render('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>');
    expect(html).not.toContain('<script');
    expect(html).not.toMatch(/<img[^>]*onerror/);
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('blocks javascript links but keeps safe links and autolinks', () => {
    const html = render('[bad](javascript:alert(1))\n\n[good](https://example.com)\n\nhttps://example.org');
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('href="https://example.com" target="_blank" rel="noopener noreferrer"');
    expect(html).toContain('href="https://example.org" target="_blank" rel="noopener noreferrer"');
  });

  it('renders images with lazy loading and no referrer', () => {
    const html = render('![截图](https://example.com/a.png)');
    expect(html).toContain('<img src="https://example.com/a.png" alt="截图" loading="lazy" referrerpolicy="no-referrer">');
  });

  it('renders GFM task list items', () => {
    const html = render('- [ ] 待办\n- [x] 完成');
    expect(html).toContain('<li class="md-task"><input type="checkbox" class="md-task-check" disabled> 待办</li>');
    expect(html).toContain('<li class="md-task"><input type="checkbox" class="md-task-check" disabled checked> 完成</li>');
  });
});
