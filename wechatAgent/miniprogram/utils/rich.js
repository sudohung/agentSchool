/**
 * 富文本（图文）解析：把回答拆成 文本/图片 片段供 WXML 渲染
 *
 * 支持：
 *  - Markdown 图片 ![说明](url)
 *  - 裸图片链接（http(s) 或后端 /files/xxx.png）
 * 文本片段顺手去掉 Markdown 强调标记，避免小程序里出现一堆 ** 和反引号。
 */

/** 图片片段匹配：Markdown 图片 或 裸图片 URL */
const IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)\)|((?:https?:\/\/|\/files\/)[^\s)"']+\.(?:png|jpe?g|gif|webp)(?:\?[^\s)"']*)?)/gi;

/**
 * 补全相对地址
 * @param {string} src
 * @param {string} base 后端基址
 */
function resolveSrc(src, base) {
    if (/^(https?|data|blob|wxfile):/i.test(src)) return src;
    if (src.startsWith('/')) return `${base || ''}${src}`;
    return `${base || ''}/${src}`;
}

/**
 * 去掉 Markdown 强调/行内代码/标题标记，保留换行
 * @param {string} text
 */
function plainText(text) {
    return String(text || '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/^#{1,6}\s+/gm, '');
}

/**
 * 拆片段
 * @param {string} content
 * @param {string} [base] 后端基址（用于 /files/ 相对地址）
 * @returns {Array<{type:'text',text:string}|{type:'image',src:string,alt:string}>}
 */
function parseRich(content, base) {
    const text = String(content || '');
    if (!text) return [];
    const segments = [];
    let last = 0;
    IMAGE_RE.lastIndex = 0;
    let match;
    while ((match = IMAGE_RE.exec(text)) !== null) {
        const before = text.slice(last, match.index);
        if (before.trim()) segments.push({ type: 'text', text: plainText(before) });
        const src = match[2] || match[3];
        segments.push({ type: 'image', src: resolveSrc(src, base), alt: match[1] || '' });
        last = match.index + match[0].length;
    }
    const tail = text.slice(last);
    if (tail.trim()) segments.push({ type: 'text', text: plainText(tail) });
    return segments;
}

module.exports = { parseRich, plainText, resolveSrc };
