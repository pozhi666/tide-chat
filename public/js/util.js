/* 通用小工具：DOM 构造、时间格式化、提示条、头像 */
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const pad = (n) => String(n).padStart(2, '0');

export function timeOf(ts) {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yest = new Date();
  yest.setDate(today.getDate() - 1);
  if (dayKey(ts) === dayKey(today.getTime())) return '今天';
  if (dayKey(ts) === dayKey(yest.getTime())) return '昨天';
  const sameYear = d.getFullYear() === today.getFullYear();
  return sameYear
    ? `${d.getMonth() + 1} 月 ${d.getDate()} 日`
    : `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

export function fullTime(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function relativeTime(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  if (diff < 7 * 86400_000) return `${Math.floor(diff / 86400_000)} 天前`;
  return fullTime(ts).slice(0, 10);
}

export function bytes(n) {
  if (!Number.isFinite(n)) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export function initials(name) {
  const s = String(name || '?').trim();
  if (!s) return '?';
  if (/[\u4e00-\u9fa5]/.test(s)) return s.slice(-1);
  const parts = s.split(/[\s_-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return s.slice(0, 2).toUpperCase();
}

// 低饱和头像色板：6 个色相，饱和度压到 16%，避免高饱和多彩底抢视线
const MUTED_HUES = [214, 152, 32, 262, 18, 348];
function hueFor(seed) {
  let h = 0;
  const s = String(seed || '');
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return MUTED_HUES[h % MUTED_HUES.length];
}

export function avatarEl(user, size = '', opts = {}) {
  const shape = opts.shape || 'dm';
  const mod = shape === 'dm' ? '' : ` avatar--${shape}`;
  if (!user) return el('span', { class: `avatar ${size}${mod}`.trim(), text: '?' });
  const node = el('span', { class: `avatar ${size}${mod}`.trim() });
  node.style.setProperty('--av-hue', hueFor(user.id ?? user.username ?? user.displayName));
  if (user.avatarUrl) {
    const img = el('img', { src: user.avatarUrl, alt: user.displayName || '' });
    img.addEventListener('error', () => { img.remove(); node.textContent = initials(user.displayName || user.username); });
    node.append(img);
  } else {
    node.textContent = initials(user.displayName || user.username);
  }
  if (shape === 'channel') {
    node.append(el('span', { class: 'avatar-badge' }, [
      el('svg', { viewBox: '0 0 24 24' }, [el('path', { d: 'M11 5 6 9H3v6h3l5 4z' })]),
    ]));
  }
  return node;
}

export function debounce(fn, ms = 250) {
  let t;
  const wrapped = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
  wrapped.cancel = () => clearTimeout(t);
  return wrapped;
}

export function throttle(fn, ms = 200) {
  let last = 0;
  let timer = null;
  return (...args) => {
    const now = Date.now();
    if (now - last >= ms) {
      last = now;
      fn(...args);
    } else if (!timer) {
      timer = setTimeout(() => { timer = null; last = Date.now(); fn(...args); }, ms - (now - last));
    }
  };
}

export function toast(message, kind = '') {
  const root = $('#toast-root');
  if (!root) return;
  const node = el('div', { class: `toast ${kind}`.trim(), text: message });
  root.append(node);
  setTimeout(() => {
    node.style.transition = 'opacity .3s, transform .3s';
    node.style.opacity = '0';
    node.style.transform = 'translateY(6px)';
    setTimeout(() => node.remove(), 320);
  }, 2600);
}

export function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const ta = el('textarea', { style: { position: 'fixed', opacity: '0' } });
  ta.value = text;
  document.body.append(ta);
  ta.select();
  try { document.execCommand('copy'); } finally { ta.remove(); }
  return Promise.resolve();
}

export function autoGrow(textarea, max = 200) {
  const oldHeight = textarea.style.height;
  const oldScroll = textarea.scrollTop;
  textarea.style.height = 'auto';
  const natural = textarea.scrollHeight;
  if (!natural) return false; // Hidden composers are remeasured when their room opens.
  textarea.style.height = Math.min(max, natural) + 'px';
  textarea.style.overflowY = natural > max ? 'auto' : 'hidden';
  textarea.scrollTop = oldScroll;
  return oldHeight !== textarea.style.height;
}

export const EMOJI_SET = [
  '😀','😄','😁','😆','😅','😂','🙂','😉','😊','😍','😘','😜','🤪','🤨','🧐','🤓','😎','🥳','😏','😒',
  '😞','😔','😟','😕','🙁','😣','😖','😫','😩','🥺','😢','😭','😤','😠','😡','🤯','😳','🥵','🥶','😱',
  '👍','👎','👌','✌️','🤞','🤝','👏','🙌','🙏','💪','👀','🧠','💡','🔥','✨','⭐','🎉','🎊','❤️','🧡',
  '💛','💚','💙','💜','🖤','💔','💯','✅','❌','⚠️','🚀','🐛','☕','🍜','🍺','🌊','🌙','☀️','📌','🎯',
];

export function playBeep(kind = 'message') {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = playBeep.ctx || (playBeep.ctx = new Ctx());
    if (ctx.state === 'suspended') ctx.resume();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.type = 'sine';
    const freq = kind === 'mention' ? 880 : 620;
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.06, ctx.currentTime + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.18);
    osc.start();
    osc.stop(ctx.currentTime + 0.2);
  } catch { /* 静默失败 */ }
}
