'use strict';
/**
 * TOTP 两步验证（RFC 6238 / RFC 4226）与恢复码。
 *
 * 不引第三方库：Base32、HMAC-SHA1、otpauth URI 都自己实现。
 * 密钥落库前用 AES-256-GCM 加密（密钥由 config.secret 派生），数据库泄露也拿不到明文。
 * 登录挑战单独落表，5 分钟过期、只能消费一次，多实例下回调/校验不依赖内存。
 */
const crypto = require('node:crypto');
const config = require('./config');
const { get, run, tx } = require('./db');
const U = require('./util');
const { HttpError } = require('./http');

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉 0/O/1/I
const CHALLENGE_TOKEN_RE = /^[A-Za-z0-9_-]{20,200}$/;

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(input) {
  const text = String(input || '').toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
  if (!text) throw new Error('empty_base32');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of text) {
    const idx = B32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error('bad_base32');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateSecret(bytes = 20) {
  return base32Encode(crypto.randomBytes(bytes));
}

function hotp(secret, counter, digits = 6) {
  const key = Buffer.isBuffer(secret) ? secret : base32Decode(secret);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  return String(binary % (10 ** digits)).padStart(digits, '0');
}

/** 第 step 个 30 秒窗口的验证码（step 从 0 开始） */
function codeAtStep(secret, step, digits = 6) {
  return hotp(secret, Math.max(0, Math.floor(step)), digits);
}

/** 指定时间戳的验证码；不传时间就是当前时间 */
function codeAt(secret, timeMs = Date.now(), digits = 6) {
  return codeAtStep(secret, Math.floor(Number(timeMs) / 1000 / 30), digits);
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/**
 * 校验验证码，允许前后各一个 30 秒窗口（时钟漂移）。
 * 返回命中的 step，失败返回 null。
 */
function verify(secret, code, opts = {}) {
  const digits = opts.digits || 6;
  const window = Math.max(0, Math.floor(Number.isFinite(opts.window) ? opts.window : config.totp.window));
  const cleaned = String(code == null ? '' : code).replace(/\s+/g, '');
  if (!new RegExp(`^\\d{${digits}}$`).test(cleaned)) return null;
  const nowStep = Math.floor((opts.now == null ? Date.now() : Number(opts.now)) / 1000 / 30);
  for (let offset = -window; offset <= window; offset += 1) {
    const step = nowStep + offset;
    if (step < 0) continue;
    if (safeEqual(codeAtStep(secret, step, digits), cleaned)) return { step };
  }
  return null;
}

function otpauthUri(secret, account, issuer = config.totp.issuer) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: '30',
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

function generateRecoveryCodes(count = 8) {
  const codes = [];
  for (let i = 0; i < count; i += 1) {
    let raw = '';
    for (let j = 0; j < 10; j += 1) raw += RECOVERY_ALPHABET[crypto.randomInt(0, RECOVERY_ALPHABET.length)];
    codes.push(`${raw.slice(0, 5)}-${raw.slice(5)}`);
  }
  return codes;
}

function normalizeRecovery(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z2-9]/g, '');
}

function recoveryHash(code) {
  return U.sha256(normalizeRecovery(code));
}

/* --------------------------- 密钥加密 --------------------------- */

function encryptionKey() {
  return crypto.createHash('sha256').update(`${config.secret}:totp:v1`).digest();
}

function encryptSecret(secret, userId) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(Buffer.from(`user:${userId}`));
  const body = Buffer.concat([cipher.update(String(secret), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

function decryptSecret(blob, userId) {
  const raw = Buffer.from(String(blob || ''), 'base64url');
  if (raw.length < 29) throw new Error('bad_secret_blob');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const body = raw.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), iv);
  decipher.setAAD(Buffer.from(`user:${userId}`));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}

/* --------------------------- 状态与密钥 --------------------------- */

function rowOf(userId) {
  return get('SELECT * FROM user_totp WHERE user_id = ?', userId);
}

function isEnabled(userId) {
  const row = rowOf(userId);
  return !!(row && row.enabled_at);
}

function recoveryCount(userId) {
  const row = get('SELECT COUNT(*) AS n FROM user_totp_recovery WHERE user_id = ?', userId);
  return Number(row && row.n) || 0;
}

function status(userId) {
  const row = rowOf(userId);
  if (!row) return { enabled: false, pending: false, recoveryRemaining: 0, enabledAt: null };
  return {
    enabled: !!row.enabled_at,
    pending: !row.enabled_at,
    recoveryRemaining: row.enabled_at ? recoveryCount(userId) : 0,
    enabledAt: row.enabled_at || null,
  };
}

function passwordHashOf(userId) {
  return get('SELECT password_hash FROM users WHERE id = ?', userId);
}

function checkPassword(userId, password) {
  const row = passwordHashOf(userId);
  if (!row) throw new HttpError(404, '用户不存在', 'no_user');
  if (!row.password_hash) throw new HttpError(400, '请先设置密码，再开启两步验证', 'password_required');
  if (!U.verifyPassword(String(password || ''), row.password_hash)) {
    throw new HttpError(403, '密码不正确', 'bad_password');
  }
}

/* --------------------------- 恢复码 --------------------------- */

function replaceRecoveryCodes(userId) {
  const codes = generateRecoveryCodes();
  tx(() => {
    run('DELETE FROM user_totp_recovery WHERE user_id = ?', userId);
    for (const code of codes) {
      run('INSERT INTO user_totp_recovery (user_id, code_hash, created_at) VALUES (?, ?, ?)',
        userId, recoveryHash(code), Date.now());
    }
  });
  return codes;
}

function useRecoveryCode(userId, code) {
  const normalized = normalizeRecovery(code);
  if (normalized.length !== 10) return false;
  const res = run('DELETE FROM user_totp_recovery WHERE user_id = ? AND code_hash = ?',
    userId, recoveryHash(code));
  return (res.changes || 0) > 0;
}

/* --------------------------- 开启 / 关闭 --------------------------- */

function setup(userId, password, username) {
  if (!config.totp.enabled) throw new HttpError(403, '当前实例未开放两步验证', 'totp_disabled');
  if (isEnabled(userId)) throw new HttpError(409, '两步验证已经开启', 'totp_already_enabled');
  checkPassword(userId, password);
  const secret = generateSecret();
  const encrypted = encryptSecret(secret, userId);
  const now = Date.now();
  run(
    `INSERT INTO user_totp (user_id, secret_enc, enabled_at, created_at)
     VALUES (?, ?, NULL, ?)
     ON CONFLICT(user_id) DO UPDATE SET secret_enc = excluded.secret_enc,
       enabled_at = NULL, created_at = excluded.created_at`,
    userId, encrypted, now
  );
  run('DELETE FROM user_totp_recovery WHERE user_id = ?', userId);
  return { secret, uri: otpauthUri(secret, username), issuer: config.totp.issuer };
}

function enable(userId, code) {
  if (!config.totp.enabled) throw new HttpError(403, '当前实例未开放两步验证', 'totp_disabled');
  const row = rowOf(userId);
  if (!row) throw new HttpError(400, '请先开始设置两步验证', 'totp_setup_required');
  if (row.enabled_at) throw new HttpError(409, '两步验证已经开启', 'totp_already_enabled');
  const secret = safeSecret(userId, row);
  const hit = secret ? verify(secret, code, { window: 1 }) : null;
  if (!hit) return null;
  run('UPDATE user_totp SET enabled_at = ? WHERE user_id = ? AND enabled_at IS NULL', Date.now(), userId);
  return { recoveryCodes: replaceRecoveryCodes(userId) };
}

function disable(userId, { password, code, recovery = false } = {}) {
  checkPassword(userId, password);
  if (!isEnabled(userId)) throw new HttpError(409, '两步验证尚未开启', 'totp_not_enabled');
  const secret = safeSecret(userId, rowOf(userId));
  const ok = recovery ? useRecoveryCode(userId, code) : !!(secret && verify(secret, code, { window: 1 }));
  if (!ok) return false;
  tx(() => {
    run('DELETE FROM user_totp WHERE user_id = ?', userId);
    run('DELETE FROM user_totp_recovery WHERE user_id = ?', userId);
  });
  return true;
}

function regenerateRecovery(userId, { password, code, recovery = false } = {}) {
  checkPassword(userId, password);
  if (!isEnabled(userId)) throw new HttpError(409, '两步验证尚未开启', 'totp_not_enabled');
  const secret = safeSecret(userId, rowOf(userId));
  const ok = recovery ? useRecoveryCode(userId, code) : !!(secret && verify(secret, code, { window: 1 }));
  if (!ok) return null;
  return { recoveryCodes: replaceRecoveryCodes(userId) };
}

function safeSecret(userId, row) {
  try { return decryptSecret(row.secret_enc, userId); } catch { return null; }
}

function verifyLogin(userId, code) {
  const row = rowOf(userId);
  if (!row || !row.enabled_at) return null;
  const secret = safeSecret(userId, row);
  if (!secret) return null;
  return verify(secret, code, { window: 1 });
}

/** 管理员兜底：用户丢了设备与恢复码时重置，强制其用密码重新登录 */
function adminReset(userId) {
  const row = rowOf(userId);
  if (!row) return false;
  tx(() => {
    run('DELETE FROM user_totp WHERE user_id = ?', userId);
    run('DELETE FROM user_totp_recovery WHERE user_id = ?', userId);
  });
  run('DELETE FROM login_challenges WHERE user_id = ?', userId);
  return true;
}

/* --------------------------- 登录挑战 --------------------------- */

function issueChallenge(userId, req) {
  const token = U.randomToken(32);
  const id = U.sha256(token);
  const now = Date.now();
  const ttl = config.totp.challengeTtlMs;
  run('DELETE FROM login_challenges WHERE expires_at < ?', now);
  run(
    `INSERT INTO login_challenges (id, user_id, created_at, expires_at, attempts, ua, ip)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
    id, userId, now, now + ttl,
    String(req?.headers?.['user-agent'] || '').slice(0, 300),
    String(req?.socket?.remoteAddress || '').slice(0, 60)
  );
  return { challenge: token, expiresIn: Math.floor(ttl / 1000) };
}

function getChallenge(token) {
  if (!token || !CHALLENGE_TOKEN_RE.test(String(token))) return null;
  const row = get('SELECT * FROM login_challenges WHERE id = ?', U.sha256(String(token)));
  if (!row) return null;
  if (row.expires_at < Date.now()) {
    run('DELETE FROM login_challenges WHERE id = ?', row.id);
    return null;
  }
  return row;
}

function failChallenge(row) {
  const attempts = Number(row.attempts || 0) + 1;
  if (attempts >= config.totp.maxAttempts) {
    run('DELETE FROM login_challenges WHERE id = ?', row.id);
  } else {
    run('UPDATE login_challenges SET attempts = ? WHERE id = ?', attempts, row.id);
  }
  return attempts;
}

function consumeChallenge(row) {
  const res = run('DELETE FROM login_challenges WHERE id = ?', row.id);
  return (res.changes || 0) > 0;
}

function cleanupExpired() {
  return run('DELETE FROM login_challenges WHERE expires_at < ?', Date.now()).changes || 0;
}

module.exports = {
  base32Encode, base32Decode, generateSecret, hotp, codeAtStep, codeAt,
  verify, otpauthUri, generateRecoveryCodes, normalizeRecovery, recoveryHash,
  encryptSecret, decryptSecret,
  isEnabled, status,
  setup, enable, disable, regenerateRecovery, verifyLogin, adminReset, useRecoveryCode,
  issueChallenge, getChallenge, failChallenge, consumeChallenge, cleanupExpired,
};
