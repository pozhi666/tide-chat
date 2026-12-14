'use strict';
const config = require('./config');
const { all, get, run } = require('./db');
const U = require('./util');
const { HttpError } = require('./http');

const TOKEN_RE = /^[A-Za-z0-9_-]{20,200}$/;

function createSession(userId, req) {
  const token = U.randomToken(32);
  const tokenHash = U.sha256(token);
  const now = Date.now();
  run(
    `INSERT INTO sessions (token_hash, user_id, created_at, expires_at, user_agent, ip)
     VALUES (?, ?, ?, ?, ?, ?)`,
    tokenHash, userId, now, now + config.sessionTtlMs,
    String(req?.headers?.['user-agent'] || '').slice(0, 300),
    String(req?.socket?.remoteAddress || '').slice(0, 60)
  );
  // 顺手清理该用户的过期会话
  run('DELETE FROM sessions WHERE user_id = ? AND expires_at < ?', userId, now);
  return token;
}

function bearerToken(req) {
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (m && TOKEN_RE.test(m[1].trim())) return m[1].trim();
  return null;
}

function userFromToken(token) {
  if (!token || !TOKEN_RE.test(token)) return null;
  const hash = U.sha256(token);
  const row = get(
    `SELECT u.*, s.expires_at AS session_expires, s.id AS session_id, s.revoked_at AS session_revoked_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?`,
    hash
  );
  if (!row) return null;
  if (row.session_expires < Date.now()) {
    run('DELETE FROM sessions WHERE token_hash = ?', hash);
    return null;
  }
  if (row.session_revoked_at) return null;
  if (row.deleted_at) return null;
  // 粗略记录活跃时间，10 分钟内不重复写
  const now = Date.now();
  if (!row.session_last_seen || now - row.session_last_seen > 600000) {
    run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', now, row.session_id);
  }
  return row;
}

function sessionIdFromToken(token) {
  if (!token || !TOKEN_RE.test(token)) return null;
  const row = get('SELECT id FROM sessions WHERE token_hash = ?', U.sha256(token));
  return row ? row.id : null;
}

function deviceLabel(ua) {
  const s = String(ua || '');
  const os = /Windows/i.test(s) ? 'Windows'
    : /iPhone|iPad|iOS/i.test(s) ? 'iOS'
    : /Android/i.test(s) ? 'Android'
    : /Mac OS X|Macintosh/i.test(s) ? 'macOS'
    : /Linux/i.test(s) ? 'Linux' : '未知系统';
  const browser = /Edg\//i.test(s) ? 'Edge'
    : /Chrome\//i.test(s) ? 'Chrome'
    : /Firefox\//i.test(s) ? 'Firefox'
    : /Safari\//i.test(s) ? 'Safari'
    : /node|curl|python/i.test(s) ? '命令行' : '未知浏览器';
  return `${os} · ${browser}`;
}

function listSessions(userId, currentSessionId) {
  return all(
    `SELECT id, created_at, last_seen_at, expires_at, ip, user_agent, revoked_at
       FROM sessions WHERE user_id = ? ORDER BY created_at DESC`,
    userId
  ).map((r) => ({
    id: r.id,
    current: r.id === currentSessionId,
    device: deviceLabel(r.user_agent),
    ip: r.ip || '',
    userAgent: r.user_agent || '',
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at || r.created_at,
    expiresAt: r.expires_at,
    revoked: !!r.revoked_at,
  }));
}

function revokeSession(userId, sessionId) {
  const row = get('SELECT id FROM sessions WHERE id = ? AND user_id = ?', sessionId, userId);
  if (!row) return false;
  run('UPDATE sessions SET revoked_at = ? WHERE id = ?', Date.now(), sessionId);
  return true;
}

function revokeOtherSessions(userId, currentSessionId) {
  const rows = all('SELECT id FROM sessions WHERE user_id = ? AND id != ? AND revoked_at IS NULL', userId, currentSessionId);
  for (const r of rows) run('UPDATE sessions SET revoked_at = ? WHERE id = ?', Date.now(), r.id);
  return rows.length;
}

function authenticate(req) {
  const token = bearerToken(req);
  if (!token) return null;
  return userFromToken(token);
}

function requireUser(ctx) {
  if (!ctx.user) throw new HttpError(401, '请先登录', 'unauthorized');
  if (ctx.user.banned_until && ctx.user.banned_until > Date.now()) {
    throw new HttpError(403, '账号已被封禁', 'banned');
  }
  return ctx.user;
}

function requireAdmin(ctx) {
  const u = requireUser(ctx);
  if (u.role !== 'admin') throw new HttpError(403, '需要管理员权限', 'forbidden');
  return u;
}

function publicUser(row, opts = {}) {
  if (!row) return null;
  const out = {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    avatarColor: row.avatar_color,
    avatarUrl: row.avatar_url || null,
    bio: row.bio || '',
    statusText: row.status_text || '',
    presence: row.presence || 'offline',
    presenceVisibility: row.presence_visibility || 'everyone',
    shareTyping: !!row.share_typing,
    role: row.role,
    isBot: !!row.is_bot,
    isGuest: !!row.is_guest,
    pubKey: row.pub_key || null,
    keyVer: row.key_ver || 0,
    theme: row.theme || 'dark',
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at || null,
  };
  if (opts.self) {
    out.email = row.email || null;
    out.emailVerified = !!row.email_verified_at;
    out.settings = safeParseJson(row.settings, {});
    out.dndUntil = row.dnd_until || null;
    out.quietHours = {
      start: row.quiet_start || null,
      end: row.quiet_end || null,
      offset: Number(row.quiet_offset || 0),
    };
  }
  if (opts.admin) {
    out.bannedUntil = row.banned_until || null;
    out.banReason = row.ban_reason || null;
  }
  return out;
}

function safeParseJson(str, dflt) {
  try {
    const v = JSON.parse(str);
    return v && typeof v === 'object' ? v : dflt;
  } catch { return dflt; }
}

function isBanned(row) {
  return !!(row.banned_until && row.banned_until > Date.now());
}

/** 创建用户（含密码哈希），返回数据库行 */
function createUser({ username, displayName, password, isGuest = false, isBot = false, role = 'user' }) {
  const now = Date.now();
  const name = (displayName || username || '匿名').toString().slice(0, 40);
  const res = run(
    `INSERT INTO users (username, display_name, password_hash, is_guest, is_bot, role,
       avatar_color, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    username, name, password ? U.hashPassword(password) : null,
    isGuest ? 1 : 0, isBot ? 1 : 0, role, U.pickColor(username), now, now
  );
  return get('SELECT * FROM users WHERE id = ?', Number(res.lastInsertRowid));
}

function findUserByUsername(username) {
  return get('SELECT * FROM users WHERE username = ? COLLATE NOCASE', String(username || '').trim());
}

module.exports = {
  createSession, bearerToken, userFromToken, authenticate, requireUser, requireAdmin,
  sessionIdFromToken, listSessions, revokeSession, revokeOtherSessions, deviceLabel,
  publicUser, isBanned, createUser, findUserByUsername, safeParseJson,
};
