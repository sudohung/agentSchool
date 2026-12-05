/**
 * Agent 消息 Markdown 渲染。
 *
 * 基于 markdown-it（GFM 常用子集：标题、列表、表格、代码块、引用、链接、图片、
 * 删除线等）。关键安全策略：
 * - html:false  —— 原始 HTML 一律转义，不允许注入；
 * - linkify     —— 裸链接自动转成 <a>；
 * - breaks      —— 单个换行渲染为 <br>，符合聊天消息的阅读习惯。
 *
 * 本文件同时兼容浏览器（window.XMarkdown）与 Node 测试环境。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.XMarkdown = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function (root) {
  'use strict';

  const HTML_ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (char) => HTML_ESCAPE[char]);
  }

  // markdown-it 不可用时的兜底：至少保证换行和安全转义。
  function fallbackRender(raw) {
    return escapeHtml(String(raw ?? ''))
      .replace(/\r\n/g, '\n')
      .replace(/\n/g, '<br>');
  }

  let engine = null;
  let engineReady = false;

  function createEngine() {
    if (engineReady) return engine;
    engineReady = true;
    if (!root || typeof root.markdownit !== 'function') return engine;
    try {
      engine = root.markdownit({
        html: false,
        linkify: true,
        breaks: true,
        typographer: false,
      });

      // 外链新窗口打开，并阻断 window.opener。
      const defaultLinkOpen = engine.renderer.rules.link_open
        || ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));
      engine.renderer.rules.link_open = (tokens, idx, options, env, self) => {
        tokens[idx].attrSet('target', '_blank');
        tokens[idx].attrSet('rel', 'noopener noreferrer');
        return defaultLinkOpen(tokens, idx, options, env, self);
      };

      // 图片懒加载，避免把内网 referrer 带给第三方。
      const defaultImage = engine.renderer.rules.image
        || ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));
      engine.renderer.rules.image = (tokens, idx, options, env, self) => {
        tokens[idx].attrSet('loading', 'lazy');
        tokens[idx].attrSet('referrerpolicy', 'no-referrer');
        return defaultImage(tokens, idx, options, env, self);
      };
    } catch (error) {
      engine = null;
    }
    return engine;
  }

  // 表格包一层可横向滚动的容器，并复用 .md-table 样式。
  function wrapTables(html) {
    return html
      .replace(/<table>/g, '<div class="md-table-wrap"><table class="md-table">')
      .replace(/<\/table>/g, '</table></div>');
  }

  // GFM 任务列表：- [ ] / - [x] / - [X]
  function renderTaskItems(html) {
    return html
      .replace(/<li><p>\[([ xX])\]\s+/g, (match, mark) => `<li class="md-task"><p>${taskCheckbox(mark)} `)
      .replace(/<li>\[([ xX])\]\s+/g, (match, mark) => `<li class="md-task">${taskCheckbox(mark)} `);
  }

  function taskCheckbox(mark) {
    const checked = mark === 'x' || mark === 'X' ? ' checked' : '';
    return `<input type="checkbox" class="md-task-check" disabled${checked}>`;
  }

  function render(raw) {
    const text = String(raw ?? '');
    const md = createEngine();
    if (!md) return fallbackRender(text);
    try {
      return renderTaskItems(wrapTables(md.render(text)));
    } catch (error) {
      return fallbackRender(text);
    }
  }

  return { render, escapeHtml };
});
