'use strict';
const crypto = require('node:crypto');

const now = () => Date.now();

function uuid() {
  return crypto.randomUUID();
}

function shortId(len = 10) {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function sha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function hmac(input, secret) {
  return crypto.createHmac('sha256', secret).update(input).digest('base64url');
}

function timingSafeEqualStr(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/** scrypt 密码哈希，格式 scrypt$N$r$p$salt$hash */
function hashPassword(password, opts = {}) {
  const N = opts.N || 16384;
  const r = opts.r || 8;
  const p = opts.p || 1;
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, 32, { N, r, p, maxmem: 128 * N * r * 2 });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored).split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const salt = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');
    const actual = crypto.scryptSync(password, salt, expected.length, { N, r, p, maxmem: 128 * N * r * 2 });
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

const USERNAME_RE = /^[a-zA-Z0-9_\u4e00-\u9fa5-]{3,24}$/;

function validateUsername(name) {
  if (typeof name !== 'string') return '用户名必须是字符串';
  const v = name.trim();
  if (v.length < 3 || v.length > 24) return '用户名长度需在 3-24 个字符之间';
  if (!USERNAME_RE.test(v)) return '用户名只能包含中英文、数字、下划线或短横线';
  if (/^(admin|root|system|server|bot|tide)$/i.test(v)) return '该用户名已被保留';
  return null;
}

function validatePassword(pw) {
  if (typeof pw !== 'string') return '密码必须是字符串';
  if (pw.length < 6) return '密码至少 6 位';
  if (pw.length > 200) return '密码过长';
  return null;
}

function cleanText(input, maxLen) {
  if (typeof input !== 'string') return '';
  // 去掉控制字符（保留换行与制表），再截断
  const cleaned = input.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  return maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function clampInt(v, min, max, dflt) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

// 低饱和头像底色：界面只用一种强调色，头像也只做克制的身份区分
const AVATAR_COLORS = [
  '#4a6b7c', '#6b5f7a', '#8a5c55', '#7c6a4a', '#4f6f57',
  '#3f6a6f', '#6d5b6b', '#5c6470', '#736455', '#7a5f68',
];

function pickColor(seed) {
  let h = 0;
  const s = String(seed);
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

function initials(name) {
  const s = String(name || '?').trim();
  if (!s) return '?';
  // 中文取最后一个字，英文取首字母
  if (/[\u4e00-\u9fa5]/.test(s)) return s.slice(-1);
  const parts = s.split(/[\s_-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return s.slice(0, 2).toUpperCase();
}

module.exports = {
  now, uuid, shortId, randomToken, sha256, hmac, timingSafeEqualStr,
  hashPassword, verifyPassword, validateUsername, validatePassword,
  cleanText, clampInt, pickColor, initials, AVATAR_COLORS,
};
