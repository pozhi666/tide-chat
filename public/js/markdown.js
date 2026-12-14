/* 轻量 Markdown 渲染：先转义再解析，保证不会注入 HTML */
import { escapeHtml } from './util.js';

const URL_RE = /\b(https?:\/\/[^\s<>"'）】]+[^\s<>"'）】.,;:!?])/g;
const MENTION_RE = /@([a-zA-Z0-9_\u4e00-\u9fa5-]{2,24})/g;

function inline(text, ctx) {
  let out = escapeHtml(text);

  // 行内代码先占位，避免内部内容被后续规则改写
  const codes = [];
  out = out.replace(/`([^`\n]+)`/g, (_, code) => {
    codes.push(`<code class="inline">${code}</code>`);
    return `\u0000C${codes.length - 1}\u0000`;
  });

  // 链接
  out = out.replace(URL_RE, (url) => {
    const safe = url.replace(/"/g, '&quot;');
    return `<a href="${safe}" target="_blank" rel="noopener noreferrer nofollow">${url}</a>`;
  });

  // 粗体 / 斜体 / 删除线
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  out = out.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

  // @提及
  out = out.replace(MENTION_RE, (m, name) => {
    const isMe = ctx && ctx.meName && name.toLowerCase() === ctx.meName.toLowerCase();
    return `<span class="mention${isMe ? ' me' : ''}">@${name}</span>`;
  });

  out = out.replace(/\u0000C(\d+)\u0000/g, (_, i) => codes[Number(i)]);
  return out;
}

/**
 * 渲染消息正文。
 * @param {string} raw
 * @param {{meName?: string}} ctx
 */
export function renderMarkdown(raw, ctx = {}) {
  const src = String(raw ?? '');
  const parts = [];
  const fence = /```([a-zA-Z0-9+#-]*)\n?([\s\S]*?)(?:```|$)/g;
  let last = 0;
  let m;
  while ((m = fence.exec(src)) !== null) {
    if (m.index > last) parts.push({ type: 'text', value: src.slice(last, m.index) });
    parts.push({ type: 'code', lang: m[1], value: m[2].replace(/\n$/, '') });
    last = fence.lastIndex;
  }
  if (last < src.length) parts.push({ type: 'text', value: src.slice(last) });

  return parts.map((part) => {
    if (part.type === 'code') {
      const lang = part.lang ? `<span class="code-lang">${escapeHtml(part.lang)}</span>` : '';
      return `<pre tabindex="0" aria-label="代码块">${lang}<code>${escapeHtml(part.value)}</code></pre>`;
    }
    // 逐行处理引用与列表
    const lines = part.value.split('\n');
    const out = [];
    let quote = [];
    const flushQuote = () => {
      if (quote.length) {
        out.push(`<blockquote>${quote.map((l) => inline(l, ctx)).join('<br>')}</blockquote>`);
        quote = [];
      }
    };
    for (const line of lines) {
      if (/^>\s?/.test(line)) {
        quote.push(line.replace(/^>\s?/, ''));
      } else {
        flushQuote();
        out.push(inline(line, ctx));
      }
    }
    flushQuote();
    return out.join('\n');
  }).join('');
}
