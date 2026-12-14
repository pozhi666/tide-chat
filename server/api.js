'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('./config');
const { Router, json, readJson, readBody, parseMultipart, HttpError, serveStatic, clientIp } = require('./http');
const { all, get, run, tx, usePg } = require('./db');
const U = require('./util');
const repo = require('./repo');
const stickers = require('./stickers');
const auth = require('./auth');
const mailer = require('./mailer');
const metrics = require('./metrics');
const uploads = require('./uploads');
const filecheck = require('./filecheck');
const oauth = require('./oauth');
const archive = require('./archive');
const backup = require('./backup');
const transport = require('./rtc-transport');
const rl = require('./ratelimit');
const push = require('./push');
const totp = require('./totp');
const webauthn = require('./webauthn');
const scheduled = require('./scheduled');

const router = new Router();

/* --------------------------------- 工具 --------------------------------- */

function ctxUser(ctx) { return ctx.user; }
function needUser(ctx) { return auth.requireUser(ctx); }

function rate(rule, ctx, suffix = '') {
  const key = `${rule}:${ctx.user ? 'u' + ctx.user.id : 'ip' + ctx.ip}${suffix}`;
  const r = rl.check(rule, key);
  if (!r.ok) {
    metrics.inc('rate_limited_total', '被限流拒绝的请求数', { rule });
    auditLimited(ctx, 'rate.limited', rule, { path: ctx.url.pathname, suffix }, { category: 'security' }, 30000);
    const err = new HttpError(429, `操作太频繁，请 ${Math.ceil(r.retryAfterMs / 1000)} 秒后再试`, 'rate_limited');
    err.retryAfterMs = r.retryAfterMs;
    throw err;
  }
}

/* ------------------------------- 审计 ------------------------------- */

const auditThrottle = new Map();

/** 写一条审计，自动带上 IP、UA 与操作人；失败不打断业务 */
function auditCtx(ctx, action, target = '', meta = {}, opts = {}) {
  try {
    repo.audit(
      opts.actorId !== undefined ? opts.actorId : (ctx.user ? ctx.user.id : null),
      action, target, meta, ctx.ip,
      { category: opts.category, level: opts.level, ua: String(ctx.req.headers['user-agent'] || '') }
    );
  } catch (e) {
    console.warn('[audit] 写入失败：', e.message);
  }
}

/** 高频拒绝事件按「人/动作/对象」节流，避免把审计表刷爆 */
function auditLimited(ctx, action, target = '', meta = {}, opts = {}, windowMs = 60000) {
  const who = ctx.user ? `u${ctx.user.id}` : `ip${ctx.ip}`;
  const key = `${who}|${action}|${target}`;
  const now = Date.now();
  if ((auditThrottle.get(key) || 0) > now) return false;
  auditThrottle.set(key, now + windowMs);
  if (auditThrottle.size > 4000) {
    for (const [k, until] of auditThrottle) if (until <= now) auditThrottle.delete(k);
  }
  auditCtx(ctx, action, target, meta, opts);
  return true;
}

function needAdmin(ctx) {
  const u = needUser(ctx);
  if (u.role !== 'admin') {
    auditLimited(ctx, 'permission.denied', 'admin', { path: ctx.url.pathname }, { category: 'security', level: 'warn' });
    throw new HttpError(403, '需要管理员权限', 'forbidden');
  }
  return u;
}

function assertRoomAccess(ctx, room) {
  const user = needUser(ctx);
  if (room.is_dm && !repo.isMember(room.id, user.id)) {
    auditLimited(ctx, 'permission.denied', `dm:${room.id}`, { path: ctx.url.pathname }, { category: 'security', level: 'warn' });
    throw new HttpError(403, '没有访问该私信会话的权限', 'forbidden');
  }
  if (room.is_private && !repo.isMember(room.id, user.id) && room.owner_id !== user.id) {
    auditLimited(ctx, 'permission.denied', `room:${room.id}`, { path: ctx.url.pathname }, { category: 'security', level: 'warn' });
    throw new HttpError(403, '没有访问该房间的权限', 'forbidden');
  }
  return user;
}

function requireMember(ctx, room) {
  const user = needUser(ctx);
  if (!repo.isMember(room.id, user.id)) {
    auditLimited(ctx, 'permission.denied', `room:${room.id}`, { path: ctx.url.pathname, code: 'not_member' }, { category: 'security', level: 'warn' });
    throw new HttpError(403, '请先加入该房间', 'not_member');
  }
  return user;
}

/** 搜索筛选参数解析与校验：author / kind / from / to / mineOnly，非法 400 */
function parseSearchFilters(ctx) {
  const sp = ctx.url.searchParams;
  const kind = sp.get('kind');
  if (kind && !repo.SEARCH_KINDS.includes(kind)) throw new HttpError(400, '搜索类型无效', 'bad_search_filter');
  const author = sp.get('author');
  if (author && author.length > 40) throw new HttpError(400, '作者参数过长', 'bad_search_filter');
  const from = sp.get('from');
  const to = sp.get('to');
  if (from && !/^\d+$/.test(from)) throw new HttpError(400, '起始时间无效', 'bad_search_filter');
  if (to && !/^\d+$/.test(to)) throw new HttpError(400, '结束时间无效', 'bad_search_filter');
  const mineOnly = sp.get('mineOnly') === '1' || sp.get('mineOnly') === 'true';
  return { author, kind, from: from ? Number(from) : null, to: to ? Number(to) : null, mineOnly };
}

/** 广播辅助：由 index.js 注入 */
let hub = null;
function setHub(h) { hub = h; }
function emitRoom(roomId, type, payload, exceptUserId = null) {
  if (hub) hub.broadcastRoom(roomId, { type, ...payload }, exceptUserId);
}
function emitUser(userId, type, payload) {
  if (hub) hub.sendToUser(userId, { type, ...payload });
}

/* --------------------------------- 健康检查 --------------------------------- */

router.get('/api/health/deep', (ctx) => {
  const checks = {};
  let okAll = true;
  try {
    get('SELECT 1 AS x');
    checks.db = 'ok';
  } catch (e) { checks.db = 'fail: ' + e.message; okAll = false; }
  try {
    const probe = path.join(config.uploadDir, `.probe-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    checks.uploads = 'ok';
  } catch (e) { checks.uploads = 'fail: ' + e.message; okAll = false; }
  try {
    const st = fs.statfsSync(config.dataDir || '.');
    checks.diskFreeMb = Math.round((st.bavail * st.bsize) / 1048576);
    checks.diskOk = checks.diskFreeMb > 50;
    if (!checks.diskOk) okAll = false;
  } catch { checks.diskFreeMb = null; }
  const mem = process.memoryUsage();
  checks.memoryMb = Math.round(mem.rss / 1048576);
  checks.uptimeSec = Math.round(process.uptime());
  checks.node = process.version;
  json(ctx.res, okAll ? 200 : 503, { ok: okAll, checks, version: config.version, time: Date.now() });
});

router.get('/api/health', (ctx) => {
  json(ctx.res, 200, {
    ok: true,
    version: config.version,
    uptime: Math.floor(process.uptime()),
    time: Date.now(),
    node: process.version,
    online: hub ? hub.onlineCount() : 0,
    db: (() => { try { get('SELECT 1 AS x'); return 'ok'; } catch { return 'error'; } })(),
  });
});

router.get('/api/rtc-config', (ctx) => {
  const user = ctx.user;
  const iceServers = [];
  if (config.rtc.stun.length) iceServers.push({ urls: config.rtc.stun });

  if (config.rtc.turnUrl) {
    if (config.rtc.turnSecret && user) {
      // coturn 的 REST 认证：用户名带过期时间，密码是 HMAC-SHA1，TURN 服务端不用存静态账号
      const ttl = config.rtc.turnTtl;
      const username = `${Math.floor(Date.now() / 1000) + ttl}:${user.id}`;
      const credential = crypto.createHmac('sha1', config.rtc.turnSecret).update(username).digest('base64');
      iceServers.push({ urls: config.rtc.turnUrl, username, credential });
    } else if (config.rtc.turnUser) {
      iceServers.push({ urls: config.rtc.turnUrl, username: config.rtc.turnUser, credential: config.rtc.turnPass });
    } else {
      iceServers.push({ urls: config.rtc.turnUrl });
    }
  }

  json(ctx.res, 200, {
    iceServers,
    turn: !!config.rtc.turnUrl,
    maxParticipants: transport.current().maxParticipants(),
    transport: transport.current().describe(),
    transports: transport.list(),
    screenShare: true,
  });
});

/* ---------------------------- 多设备会话 ---------------------------- */

router.get('/api/me/sessions', (ctx) => {
  const user = needUser(ctx);
  json(ctx.res, 200, { sessions: auth.listSessions(user.id, ctx.sessionId || user.session_id) });
});

router.delete('/api/me/sessions/:id', (ctx) => {
  const user = needUser(ctx);
  const id = Number(ctx.params.id);
  const ok = auth.revokeSession(user.id, id);
  if (!ok) throw new HttpError(404, '会话不存在', 'not_found');
  if (hub) hub.disconnectSession(id);
  repo.audit(user.id, 'session.revoke', String(id), {}, ctx.ip);
  json(ctx.res, 200, { ok: true });
});

router.post('/api/me/sessions/revoke-others', (ctx) => {
  const user = needUser(ctx);
  const current = ctx.sessionId || user.session_id;
  const rows = auth.listSessions(user.id, current).filter((x) => !x.current && !x.revoked);
  const count = auth.revokeOtherSessions(user.id, current);
  if (hub) for (const r of rows) hub.disconnectSession(r.id);
  repo.audit(user.id, 'session.revoke_others', String(count), {}, ctx.ip);
  json(ctx.res, 200, { revoked: count });
});

/* ---------------------------- 邮箱与找回密码 ---------------------------- */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

router.post('/api/me/email', async (ctx) => {
  const user = needUser(ctx);
  const body = await readJson(ctx.req);
  const email = String(body.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw new HttpError(400, '邮箱格式不正确', 'invalid_email');
  const taken = get('SELECT id FROM users WHERE lower(email) = ? AND id != ?', email, user.id);
  if (taken) throw new HttpError(409, '这个邮箱已经被使用', 'email_taken');
  const token = U.randomToken(24);
  run('UPDATE users SET email = ?, email_verified_at = NULL, email_token_hash = ?, email_token_exp = ? WHERE id = ?',
    email, U.sha256(token), Date.now() + 24 * 3600 * 1000, user.id);
  const link = `${config.publicUrl}/#verify-email?token=${token}`;
  const sent = await mailer.sendMail(email, '验证你的 Tide 邮箱', `点开这个链接完成验证：\n${link}\n\n链接 24 小时内有效。`);
  json(ctx.res, 200, { ok: true, delivered: sent.delivered, email });
});

router.post('/api/auth/verify-email', async (ctx) => {
  const body = await readJson(ctx.req);
  const token = String(body.token || '');
  if (token.length < 20) throw new HttpError(400, '验证链接无效', 'invalid_token');
  const row = get('SELECT * FROM users WHERE email_token_hash = ?', U.sha256(token));
  if (!row || (row.email_token_exp || 0) < Date.now()) {
    throw new HttpError(400, '验证链接已失效，请重新发送', 'token_expired');
  }
  run('UPDATE users SET email_verified_at = ?, email_token_hash = NULL, email_token_exp = NULL WHERE id = ?', Date.now(), row.id);
  json(ctx.res, 200, { ok: true, email: row.email });
});

router.post('/api/auth/forgot', async (ctx) => {
  rate('login', ctx);
  const body = await readJson(ctx.req);
  const account = String(body.account || '').trim();
  // 无论账号是否存在都返回成功，避免暴露注册情况
  const row = account
    ? get('SELECT * FROM users WHERE username = ? OR lower(email) = ?', account, account.toLowerCase())
    : null;
  let delivered = 'none';
  if (row && row.email) {
    const token = U.randomToken(24);
    run('UPDATE users SET reset_token_hash = ?, reset_token_exp = ? WHERE id = ?',
      U.sha256(token), Date.now() + 30 * 60 * 1000, row.id);
    const link = `${config.publicUrl}/#reset-password?token=${token}`;
    const sent = await mailer.sendMail(row.email, '重置 Tide 密码', `点开这个链接重置密码：\n${link}\n\n链接 30 分钟内有效。不是你本人操作就忽略这封邮件。`);
    delivered = sent.delivered;
  }
  json(ctx.res, 200, { ok: true, delivered });
});

router.post('/api/auth/reset', async (ctx) => {
  rate('login', ctx);
  const body = await readJson(ctx.req);
  const token = String(body.token || '');
  const password = String(body.password || '');
  if (password.length < 6) throw new HttpError(400, '密码至少 6 位', 'weak_password');
  const row = token.length >= 20 ? get('SELECT * FROM users WHERE reset_token_hash = ?', U.sha256(token)) : null;
  if (!row || (row.reset_token_exp || 0) < Date.now()) {
    throw new HttpError(400, '重置链接已失效，请重新申请', 'token_expired');
  }
  run('UPDATE users SET password_hash = ?, reset_token_hash = NULL, reset_token_exp = NULL WHERE id = ?',
    U.hashPassword(password), row.id);
  run('DELETE FROM login_challenges WHERE user_id = ?', row.id);
  const sessions = all('SELECT id FROM sessions WHERE user_id = ? AND revoked_at IS NULL', row.id);
  run('UPDATE sessions SET revoked_at = ? WHERE user_id = ?', Date.now(), row.id);
  if (hub) for (const s of sessions) hub.disconnectSession(s.id);
  repo.audit(row.id, 'password.reset', String(row.id), {}, ctx.ip);
  json(ctx.res, 200, { ok: true, username: row.username });
});

// 默认管理员口令是否还没改过：只在登录页决定要不要显示首次运行提示。
// /api/meta 是免鉴权接口，scrypt 很贵，所以结果缓存 60s，避免被当成算力放大入口。
let firstRunCache = { at: 0, value: false };
function isFirstRun() {
  const now = Date.now();
  if (now - firstRunCache.at < 60000) return firstRunCache.value;
  let value = false;
  try {
    const admin = get("SELECT password_hash FROM users WHERE username = 'admin'");
    value = !!(admin && U.verifyPassword('admin123', admin.password_hash));
  } catch { value = false; }
  firstRunCache = { at: now, value };
  return value;
}

router.get('/api/meta', (ctx) => {
  json(ctx.res, 200, {
    version: config.version,
    firstRun: isFirstRun(),
    allowGuest: config.allowGuest,
    allowRegister: config.allowRegister,
    maxUpload: config.maxUpload,
    albumMaxImages: config.albumMaxImages,
    maxMessageLength: config.maxMessageLength,
    historyPageSize: config.historyPageSize,
    editWindowMs: config.editWindowMs,
    retractWindowMs: config.retractWindowMs,
    voiceMaxMs: config.voiceMaxMs,
    features: {
      reliableTextSend: true,
      dm: true, reactions: true, polls: true, threads: true, calls: true,
      forward: true, voice: true, stickers: true, messageFilters: true,
      uploads: true, markdown: true, search: true, presence: true, typing: true,
      readReceipts: true, pins: true, bookmarks: true, bookmarkMax: config.bookmarks.maxPerUser,
      editHistory: true, editHistoryMax: config.edits.maxVersions,
      invites: true, admin: true, push: true, audit: true,
      totp: config.totp.enabled,
      webauthn: webauthn.enabled(),
      scheduled: scheduled.enabled(),
      scheduledMaxPerRoom: config.scheduled.maxPerRoom,
      scheduledMinDelayMs: config.scheduled.minDelayMs,
      scheduledMaxDelayMs: config.scheduled.maxDelayMs,
    },
  });
});

/* --------------------------------- 认证 --------------------------------- */

router.post('/api/auth/register', async (ctx) => {
  rate('register', ctx);
  if (!config.allowRegister) {
    auditLimited(ctx, 'register.denied', '', {}, { category: 'auth', level: 'warn' });
    throw new HttpError(403, '当前已关闭注册', 'register_closed');
  }
  const body = await readJson(ctx.req);
  const errU = U.validateUsername(body.username);
  if (errU) throw new HttpError(400, errU, 'bad_username');
  const errP = U.validatePassword(body.password);
  if (errP) throw new HttpError(400, errP, 'bad_password');
  if (auth.findUserByUsername(body.username)) throw new HttpError(409, '用户名已被占用', 'username_taken');

  const display = U.cleanText(body.displayName || body.username, 40).trim() || body.username;
  const user = auth.createUser({ username: String(body.username).trim(), displayName: display, password: body.password });
  // 新用户默认加入公共系统房间
  for (const room of all('SELECT * FROM rooms WHERE is_system = 1 AND is_private = 0')) {
    repo.addMember(room.id, user.id);
  }
  const token = auth.createSession(user.id, ctx.req);
  repo.audit(user.id, 'register', String(user.id), {}, ctx.ip);
  json(ctx.res, 201, { token, user: auth.publicUser(user, { self: true }) });
});

router.post('/api/auth/login', async (ctx) => {
  rate('login', ctx);
  const body = await readJson(ctx.req);
  const row = auth.findUserByUsername(body.username);
  const generic = (reason) => {
    metrics.inc('login_failed_total', '登录失败次数');
    // 审计里记原因，但响应始终是同一句话，避免枚举账号
    auditCtx(ctx, 'login.fail', String(body.username || '').slice(0, 60), { reason },
      { level: 'warn', category: 'auth', actorId: row ? row.id : null });
    return new HttpError(401, '用户名或密码错误', 'bad_credentials');
  };
  if (!row) throw generic('no_user');
  if (!row.password_hash) throw generic('no_password');
  if (!U.verifyPassword(String(body.password || ''), row.password_hash)) throw generic('bad_password');
  if (row.deleted_at) throw generic('deleted');
  if (auth.isBanned(row)) {
    auditCtx(ctx, 'login.blocked', String(row.id), { reason: row.ban_reason || '' },
      { level: 'alert', category: 'auth', actorId: row.id });
    throw new HttpError(403, `账号已被封禁：${row.ban_reason || '违反社区规范'}`, 'banned');
  }
  // 开启两步验证的账号：密码正确只发一张 5 分钟的一次性挑战，不直接发会话
  if (totp.isEnabled(row.id)) {
    const challenge = totp.issueChallenge(row.id, ctx.req);
    repo.audit(row.id, 'login.totp_challenge', String(row.id), {}, ctx.ip, { category: 'auth' });
    json(ctx.res, 200, { twoFactorRequired: true, ...challenge });
    return;
  }
  const token = auth.createSession(row.id, ctx.req);
  run('UPDATE users SET last_seen_at = ? WHERE id = ?', Date.now(), row.id);
  repo.audit(row.id, 'login', String(row.id), {}, ctx.ip);
  json(ctx.res, 200, { token, user: auth.publicUser(row, { self: true }) });
});

router.post('/api/auth/login/totp', async (ctx) => {
  rate('totp', ctx);
  const body = await readJson(ctx.req);
  const challenge = totp.getChallenge(body.challenge);
  if (!challenge) throw new HttpError(401, '验证已过期，请重新输入密码登录', 'totp_expired');
  const row = get('SELECT * FROM users WHERE id = ?', challenge.user_id);
  const reject = (reason) => {
    const attempts = totp.failChallenge(challenge);
    auditCtx(ctx, 'totp.fail', String(challenge.user_id), { reason, attempts },
      { level: 'warn', category: 'auth', actorId: challenge.user_id });
    return new HttpError(401, body.recovery ? '恢复码无效' : '验证码不正确', 'bad_totp');
  };
  if (!row || row.deleted_at) throw reject('no_user');
  if (auth.isBanned(row)) {
    totp.consumeChallenge(challenge);
    auditCtx(ctx, 'login.blocked', String(row.id), { reason: row.ban_reason || '', phase: 'totp' },
      { level: 'alert', category: 'auth', actorId: row.id });
    throw new HttpError(403, `账号已被封禁：${row.ban_reason || '违反社区规范'}`, 'banned');
  }
  const recovery = !!body.recovery;
  const ok = recovery
    ? totp.useRecoveryCode(row.id, body.code)
    : !!totp.verifyLogin(row.id, body.code);
  if (!ok) throw reject(recovery ? 'bad_recovery' : 'bad_code');
  if (!totp.consumeChallenge(challenge)) {
    throw new HttpError(409, '这次验证已被使用，请重新输入密码登录', 'totp_used');
  }
  const token = auth.createSession(row.id, ctx.req);
  run('UPDATE users SET last_seen_at = ? WHERE id = ?', Date.now(), row.id);
  repo.audit(row.id, 'login', String(row.id), { totp: true, recovery }, ctx.ip);
  if (recovery) {
    repo.audit(row.id, 'totp.recovery_used', String(row.id),
      { remaining: totp.status(row.id).recoveryRemaining }, ctx.ip, { category: 'auth', level: 'warn' });
  }
  json(ctx.res, 200, { token, user: auth.publicUser(row, { self: true }) });
});

router.post('/api/auth/guest', async (ctx) => {
  if (!config.allowGuest) throw new HttpError(403, '当前已关闭游客登录', 'guest_closed');
  rate('login', ctx);
  const body = await readJson(ctx.req).catch(() => ({}));
  const base = U.cleanText(body.displayName || '', 20).trim() || '访客';
  const username = `guest_${U.shortId(6)}`;
  const user = auth.createUser({
    username,
    displayName: `${base}${U.shortId(3)}`,
    isGuest: true,
  });
  for (const room of all('SELECT * FROM rooms WHERE is_system = 1 AND is_private = 0')) {
    repo.addMember(room.id, user.id);
  }
  const token = auth.createSession(user.id, ctx.req);
  json(ctx.res, 201, { token, user: auth.publicUser(user, { self: true }) });
});

router.get('/api/auth/providers', (ctx) => {
  json(ctx.res, 200, { providers: oauth.providers() });
});

router.get('/api/auth/oauth/:id/start', async (ctx) => {
  rate('login', ctx);
  const redirect = typeof ctx.url.searchParams.get('redirect') === 'string' ? ctx.url.searchParams.get('redirect').slice(0, 200) : '/';
  let target;
  try {
    target = await oauth.buildAuthorizeUrl(ctx.params.id, { redirect });
  } catch (e) {
    throw new HttpError(400, e.message, 'oauth_disabled');
  }
  ctx.res.writeHead(302, { Location: target, 'Cache-Control': 'no-store' });
  ctx.res.end();
});

router.get('/api/auth/oauth/:id/callback', async (ctx) => {
  const code = ctx.url.searchParams.get('code');
  const state = ctx.url.searchParams.get('state');
  const err = ctx.url.searchParams.get('error');
  const fail = (msg) => {
    ctx.res.writeHead(302, { Location: `/#oauth-error=${encodeURIComponent(msg)}`, 'Cache-Control': 'no-store' });
    ctx.res.end();
  };
  if (err) return fail(`第三方登录被拒绝：${err}`);
  if (!code || !state) return fail('第三方登录回调缺少参数');
  try {
    const result = await oauth.handleCallback(ctx.params.id, { code, state });
    // 第三方登录也要过两步验证：否则绕过密码登录等于绕过 TOTP
    if (totp.isEnabled(result.user.id)) {
      const challenge = totp.issueChallenge(result.user.id, ctx.req);
      repo.audit(result.user.id, 'login.totp_challenge', ctx.params.id, { via: 'oauth' }, ctx.ip, { category: 'auth' });
      ctx.res.writeHead(302, {
        Location: `/#oauth-2fa=${encodeURIComponent(challenge.challenge)}`,
        'Cache-Control': 'no-store',
      });
      ctx.res.end();
      return;
    }
    const token = auth.createSession(result.user.id, ctx.req);
    run('UPDATE users SET last_seen_at = ?, presence = ? WHERE id = ?', Date.now(), 'online', result.user.id);
    repo.audit(result.user.id, 'login.oauth', ctx.params.id, { created: result.created, merged: !!result.merged }, ctx.ip);
    ctx.res.writeHead(302, { Location: `/#oauth-token=${encodeURIComponent(token)}`, 'Cache-Control': 'no-store' });
    ctx.res.end();
  } catch (e) {
    auditCtx(ctx, 'login.oauth_fail', ctx.params.id, { error: String(e.message || '').slice(0, 160) },
      { level: 'warn', category: 'auth' });
    return fail(e.message || '第三方登录失败');
  }
});

router.post('/api/auth/logout', async (ctx) => {
  const token = auth.bearerToken(ctx.req);
  if (token) run('DELETE FROM sessions WHERE token_hash = ?', U.sha256(token));
  json(ctx.res, 200, { ok: true });
});

router.get('/api/me', (ctx) => {
  const user = needUser(ctx);
  json(ctx.res, 200, {
    user: auth.publicUser(user, { self: true }),
    rooms: repo.listRooms(user.id),
    dms: repo.listDms(user.id),
  });
});

router.patch('/api/me', async (ctx) => {
  const user = needUser(ctx);
  const body = await readJson(ctx.req);
  const fields = [];
  const values = [];
  if (body.displayName !== undefined) {
    const v = U.cleanText(body.displayName, 40).trim();
    if (!v) throw new HttpError(400, '昵称不能为空', 'bad_name');
    fields.push('display_name = ?'); values.push(v);
  }
  if (body.bio !== undefined) { fields.push('bio = ?'); values.push(U.cleanText(body.bio, 300).trim()); }
  if (body.statusText !== undefined) { fields.push('status_text = ?'); values.push(U.cleanText(body.statusText, 80).trim()); }
  if (body.avatarColor !== undefined) {
    const c = String(body.avatarColor);
    if (!/^#[0-9a-fA-F]{6}$/.test(c)) throw new HttpError(400, '颜色格式无效', 'bad_color');
    fields.push('avatar_color = ?'); values.push(c);
  }
  if (body.theme !== undefined) {
    const t = String(body.theme);
    if (!['dark', 'light', 'auto'].includes(t)) throw new HttpError(400, '主题无效', 'bad_theme');
    fields.push('theme = ?'); values.push(t);
  }
  if (body.presenceVisibility !== undefined) {
    const v = String(body.presenceVisibility);
    if (!['everyone', 'members', 'nobody'].includes(v)) throw new HttpError(400, '在线可见范围无效', 'bad_presence_visibility');
    fields.push('presence_visibility = ?'); values.push(v);
  }
  if (body.shareTyping !== undefined) {
    fields.push('share_typing = ?'); values.push(body.shareTyping ? 1 : 0);
  }
  if (body.dndUntil !== undefined) {
    const until = body.dndUntil == null ? null : Number(body.dndUntil);
    if (until != null && (!Number.isFinite(until) || until <= Date.now())) throw new HttpError(400, 'DND 到期时间无效', 'bad_dnd_until');
    fields.push('dnd_until = ?'); values.push(until);
  }
  if (body.quietHours !== undefined) {
    const qh = body.quietHours && typeof body.quietHours === 'object' ? body.quietHours : {};
    const start = qh.start || null;
    const end = qh.end || null;
    const offset = Number(qh.offset || 0);
    const parse = require('./notify-gate').parseHHMM;
    if ((start == null) !== (end == null)) throw new HttpError(400, '勿扰时段起止需同时设置', 'bad_quiet_hours');
    if (start != null && (parse(start) == null || parse(end) == null)) throw new HttpError(400, '勿扰时段格式应为 HH:MM', 'bad_quiet_hours');
    if (!Number.isFinite(offset) || Math.abs(offset) > 840) throw new HttpError(400, '时区偏移无效', 'bad_quiet_offset');
    fields.push('quiet_start = ?, quiet_end = ?, quiet_offset = ?'); values.push(start, end, offset);
  }
  if (body.settings !== undefined && typeof body.settings === 'object') {
    fields.push('settings = ?'); values.push(JSON.stringify(body.settings).slice(0, 4000));
  }
  if (fields.length) {
    values.push(user.id);
    run(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`, ...values);
  }
  const updated = get('SELECT * FROM users WHERE id = ?', user.id);
  if (hub) {
    hub.broadcastPresenceOf(updated);
    hub.sendToUser(user.id, {
      type: 'dnd:update',
      dndUntil: updated.dnd_until || null,
      quietHours: { start: updated.quiet_start || null, end: updated.quiet_end || null, offset: Number(updated.quiet_offset || 0) },
    });
  }
  json(ctx.res, 200, { user: auth.publicUser(updated, { self: true }) });
});

router.post('/api/me/pubkey', async (ctx) => {
  const user = needUser(ctx);
  const body = await readJson(ctx.req);
  const pubKey = String(body.pubKey || '').trim();
  if (pubKey.length < 40 || pubKey.length > 4000) throw new HttpError(400, '公钥格式不正确', 'invalid_pubkey');
  try { JSON.parse(pubKey); } catch { throw new HttpError(400, '公钥必须是 JSON（JWK）', 'invalid_pubkey'); }
  const nextVer = (user.key_ver || 0) + 1;
  run('UPDATE users SET pub_key = ?, key_ver = ? WHERE id = ?', pubKey, nextVer, user.id);
  json(ctx.res, 200, { keyVer: nextVer });
});

router.post('/api/me/password', async (ctx) => {
  const user = needUser(ctx);
  const body = await readJson(ctx.req);
  if (!user.password_hash) throw new HttpError(400, '游客账号没有密码', 'no_password');
  if (!U.verifyPassword(String(body.oldPassword || ''), user.password_hash)) {
    throw new HttpError(403, '原密码错误', 'bad_password');
  }
  const err = U.validatePassword(body.newPassword);
  if (err) throw new HttpError(400, err, 'bad_password');
  run('UPDATE users SET password_hash = ? WHERE id = ?', U.hashPassword(body.newPassword), user.id);
  run('DELETE FROM login_challenges WHERE user_id = ?', user.id);
  run('DELETE FROM sessions WHERE user_id = ?', user.id);
  const token = auth.createSession(user.id, ctx.req);
  json(ctx.res, 200, { ok: true, token });
});

/* ------------------------------ 两步验证 ------------------------------ */

router.get('/api/me/totp', (ctx) => {
  const user = needUser(ctx);
  json(ctx.res, 200, { ...totp.status(user.id), issuer: config.totp.issuer, enabledFeature: config.totp.enabled });
});

router.post('/api/me/totp/setup', async (ctx) => {
  const user = needUser(ctx);
  rate('totp', ctx);
  if (user.is_guest) throw new HttpError(403, '游客账号不支持两步验证', 'guest_not_allowed');
  const body = await readJson(ctx.req);
  try {
    const r = totp.setup(user.id, body.password, user.username);
    repo.audit(user.id, 'totp.setup', String(user.id), {}, ctx.ip, { category: 'auth' });
    json(ctx.res, 200, r);
  } catch (e) {
    if (e instanceof HttpError) {
      auditCtx(ctx, 'totp.setup_fail', String(user.id), { reason: e.code },
        { level: 'warn', category: 'auth', actorId: user.id });
    }
    throw e;
  }
});

router.post('/api/me/totp/enable', async (ctx) => {
  const user = needUser(ctx);
  rate('totp', ctx);
  const body = await readJson(ctx.req);
  const r = totp.enable(user.id, body.code);
  if (!r) {
    auditCtx(ctx, 'totp.fail', String(user.id), { reason: 'enable_bad_code' },
      { level: 'warn', category: 'auth', actorId: user.id });
    throw new HttpError(400, '验证码不正确，请确认手机时间准确后重试', 'bad_totp');
  }
  repo.audit(user.id, 'totp.enabled', String(user.id), {}, ctx.ip, { category: 'auth' });
  json(ctx.res, 200, { ok: true, recoveryCodes: r.recoveryCodes });
});

router.post('/api/me/totp/disable', async (ctx) => {
  const user = needUser(ctx);
  rate('totp', ctx);
  const body = await readJson(ctx.req);
  const ok = totp.disable(user.id, {
    password: body.password, code: body.code, recovery: !!body.recovery,
  });
  if (!ok) {
    auditCtx(ctx, 'totp.fail', String(user.id), { reason: 'disable_bad_code' },
      { level: 'warn', category: 'auth', actorId: user.id });
    throw new HttpError(401, '验证码或恢复码不正确', 'bad_totp');
  }
  repo.audit(user.id, 'totp.disabled', String(user.id), {}, ctx.ip, { category: 'auth', level: 'warn' });
  json(ctx.res, 200, { ok: true });
});

router.post('/api/me/totp/recovery', async (ctx) => {
  const user = needUser(ctx);
  rate('totp', ctx);
  const body = await readJson(ctx.req);
  const r = totp.regenerateRecovery(user.id, {
    password: body.password, code: body.code, recovery: !!body.recovery,
  });
  if (!r) {
    auditCtx(ctx, 'totp.fail', String(user.id), { reason: 'recovery_bad_code' },
      { level: 'warn', category: 'auth', actorId: user.id });
    throw new HttpError(401, '验证码或恢复码不正确', 'bad_totp');
  }
  repo.audit(user.id, 'totp.recovery_regenerated', String(user.id), {}, ctx.ip,
    { category: 'auth', level: 'warn' });
  json(ctx.res, 200, { ok: true, recoveryCodes: r.recoveryCodes });
});

/* ---------------------------- 通行密钥 ---------------------------- */

router.get('/api/me/webauthn', (ctx) => {
  const user = needUser(ctx);
  json(ctx.res, 200, {
    enabledFeature: webauthn.enabled(),
    credentials: (webauthn.enabled() && !user.is_guest) ? webauthn.listCredentials(user.id) : [],
  });
});

router.post('/api/me/webauthn/options', (ctx) => {
  const user = needUser(ctx);
  webauthn.requireEnabled();
  if (user.is_guest) throw new HttpError(403, '游客账号不支持通行密钥', 'guest_not_allowed');
  rate('webauthn', ctx);
  json(ctx.res, 200, webauthn.registrationOptions(user, ctx.req));
});

router.post('/api/me/webauthn/register', async (ctx) => {
  const user = needUser(ctx);
  webauthn.requireEnabled();
  if (user.is_guest) throw new HttpError(403, '游客账号不支持通行密钥', 'guest_not_allowed');
  rate('webauthn', ctx);
  const body = await readJson(ctx.req);
  if (!user.password_hash) throw new HttpError(400, '请先设置密码，再添加通行密钥', 'password_required');
  if (!U.verifyPassword(String(body.password || ''), user.password_hash)) {
    throw new HttpError(403, '密码不正确', 'bad_password');
  }
  try {
    const r = webauthn.register(user, {
      ...body,
      userAgent: String(ctx.req.headers['user-agent'] || ''),
    });
    repo.audit(user.id, 'webauthn.registered', String(r.credential.id), { name: r.credential.name },
      ctx.ip, { category: 'auth' });
    json(ctx.res, 200, r);
  } catch (e) {
    if (e instanceof HttpError) {
      auditCtx(ctx, 'webauthn.register_fail', String(user.id), { reason: e.code },
        { level: 'warn', category: 'auth', actorId: user.id });
    }
    throw e;
  }
});

router.post('/api/me/webauthn/:id/remove', async (ctx) => {
  const user = needUser(ctx);
  webauthn.requireEnabled();
  rate('webauthn', ctx);
  const body = await readJson(ctx.req);
  if (!user.password_hash) throw new HttpError(400, '请先设置密码再管理通行密钥', 'password_required');
  if (!U.verifyPassword(String(body.password || ''), user.password_hash)) {
    throw new HttpError(403, '密码不正确', 'bad_password');
  }
  const id = String(ctx.params.id || '');
  if (!webauthn.removeCredential(user.id, id)) {
    throw new HttpError(404, '通行密钥不存在', 'webauthn_credential_not_found');
  }
  repo.audit(user.id, 'webauthn.removed', id, {}, ctx.ip, { category: 'auth', level: 'warn' });
  json(ctx.res, 200, { ok: true });
});

router.post('/api/auth/webauthn/options', async (ctx) => {
  webauthn.requireEnabled();
  rate('webauthn', ctx);
  const body = await readJson(ctx.req);
  json(ctx.res, 200, webauthn.authenticationOptions(body.username));
});

router.post('/api/auth/webauthn/verify', async (ctx) => {
  webauthn.requireEnabled();
  rate('webauthn', ctx);
  const body = await readJson(ctx.req);
  try {
    const r = webauthn.verifyLogin(body);
    const token = auth.createSession(r.user.id, ctx.req);
    run('UPDATE users SET last_seen_at = ? WHERE id = ?', Date.now(), r.user.id);
    repo.audit(r.user.id, 'login', String(r.user.id), { webauthn: true, credentialId: r.credential.id },
      ctx.ip, { category: 'auth' });
    json(ctx.res, 200, { token, user: auth.publicUser(r.user, { self: true }) });
  } catch (e) {
    if (e instanceof HttpError) {
      if (e.code === 'banned' && e.user) {
        auditCtx(ctx, 'login.blocked', String(e.user.id), { reason: e.user.ban_reason || '', phase: 'webauthn' },
          { level: 'alert', category: 'auth', actorId: e.user.id });
      } else {
        auditCtx(ctx, 'webauthn.fail', '', { reason: e.code },
          { level: 'warn', category: 'auth' });
      }
    }
    throw e;
  }
});

/* --------------------------------- 房间 --------------------------------- */

// Private inbox presentation is separate from room metadata and read receipts.
function inboxState(roomId, userId) {
  const row = get('SELECT inbox_pin, inbox_hidden, inbox_flag FROM room_members WHERE room_id=? AND user_id=?',roomId,userId);
  return { roomId, pinnedAt: row.inbox_pin || 0, archived: !!row.inbox_hidden, flagged: !!row.inbox_flag };
}
router.get('/api/inbox', ctx => {
  const user = needUser(ctx);
  const entries = all(`SELECT room_id,inbox_pin,inbox_hidden,inbox_flag FROM room_members
    WHERE user_id=? AND (inbox_pin>0 OR inbox_hidden=1 OR inbox_flag=1)`,user.id);
  json(ctx.res,200,{ entries:entries.map(row=>({
    roomId:row.room_id,pinnedAt:row.inbox_pin,archived:!!row.inbox_hidden,flagged:!!row.inbox_flag,
  })) });
});
router.patch('/api/inbox/:id', async ctx => {
  const body = await readJson(ctx.req);
  const room = repo.requireRoom(ctx.params.id);
  const user = requireMember(ctx,room);
  const fields = [], values = [];
  for (const [key,col] of [['pinned','inbox_pin'],['archived','inbox_hidden'],['flagged','inbox_flag']]) {
    if (body?.[key] === undefined) continue;
    if (typeof body[key] !== 'boolean') throw new HttpError(400,'会话设置无效','bad_inbox_state');
    fields.push(col+'=?'); values.push(body[key] ? (key==='pinned'?Date.now():1) : 0);
  }
  if (!fields.length) throw new HttpError(400,'缺少会话设置','bad_inbox_state');
  run('UPDATE room_members SET '+fields.join(',')+' WHERE room_id=? AND user_id=?',...values,room.id,user.id);
  const entry = inboxState(room.id,user.id);
  emitUser(user.id,'inbox:update',{entry});
  json(ctx.res,200,{entry});
});

router.get('/api/rooms', (ctx) => {
  const user = ctx.user;
  json(ctx.res, 200, { rooms: repo.listRooms(user ? user.id : null) });
});

router.post('/api/rooms', async (ctx) => {
  const user = needUser(ctx);
  rate('roomCreate', ctx);
  const body = await readJson(ctx.req);
  const owned = get('SELECT COUNT(*) AS c FROM rooms WHERE owner_id = ? AND is_dm = 0', user.id).c;
  if (owned >= config.maxRoomsPerUser) throw new HttpError(429, '创建的房间太多了', 'too_many_rooms');
  const kind = body.kind || 'room';
  if (!['room', 'channel'].includes(kind)) throw new HttpError(400, '房间类型无效', 'bad_kind');
  const room = repo.createRoom({
    ownerId: user.id,
    name: body.name,
    topic: body.topic,
    description: body.description,
    isPrivate: !!body.isPrivate,
    password: body.password ? String(body.password) : '',
    category: body.category || 'general',
    kind,
  });
  repo.audit(user.id, 'room.create', String(room.id), { name: room.name }, ctx.ip);
  emitUser(user.id, 'room:joined', { room: repo.roomPublic(room, user.id) });
  json(ctx.res, 201, { room: repo.roomPublic(room, user.id) });
});

router.get('/api/rooms/:id', (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = assertRoomAccess(ctx, room);
  json(ctx.res, 200, {
    room: repo.roomPublic(room, user.id),
    members: repo.roomMembers(room.id),
    pins: repo.listPins(room.id, user.id),
  });
});

function isPrivateGroup(room) {
  return room.is_private && !room.is_dm && room.kind !== 'channel' && room.category === 'friend-group';
}

router.post('/api/groups/:id/transfer', async (ctx) => {
  const { userId } = await readJson(ctx.req);
  const user = needUser(ctx);
  const room = tx(() => {
    const group = repo.requireRoom(ctx.params.id);
    if (!isPrivateGroup(group) || group.owner_id !== user.id) {
      throw new HttpError(403, '只有群主可以转让群聊', 'forbidden');
    }
    if (!Number.isSafeInteger(userId) || userId === user.id || !repo.isMember(group.id, userId) || !friendPeer(userId)) {
      throw new HttpError(400, '请选择其他在群的成员', 'bad_member');
    }
    const owned = get('SELECT COUNT(*) AS c FROM rooms WHERE owner_id = ? AND is_dm = 0', userId).c;
    if (owned >= config.maxRoomsPerUser) throw new HttpError(409, '对方管理的房间已达上限', 'too_many_rooms');
    run('UPDATE rooms SET owner_id = ?, updated_at = ? WHERE id = ?', userId, Date.now(), group.id);
    repo.setMemberRole(group.id, user.id, 'member');
    repo.setMemberRole(group.id, userId, 'owner');
    repo.audit(user.id, 'group.transfer', String(group.id), { userId }, ctx.ip);
    return repo.requireRoom(group.id);
  });
  emitRoom(room.id, 'group:owner', { roomId:room.id, previousId:user.id, ownerId:userId });
  json(ctx.res, 200, { room:repo.roomPublic(room, user.id) });
});

router.patch('/api/rooms/:id', async (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = needUser(ctx);
  if (!repo.canModerate(room, user)) throw new HttpError(403, '只有房主或管理员可以修改房间', 'forbidden');
  const body = await readJson(ctx.req);
  if (isPrivateGroup(room)) {
    if (body.name !== undefined && !U.cleanText(body.name, 60).trim()) throw new HttpError(400, '请填写群名称', 'bad_name');
    delete body.category;
    delete body.isPrivate;
  }
  const updated = repo.updateRoom(room, body);
  const payload = { room: repo.roomPublic(updated, user.id) };
  emitRoom(room.id, 'room:update', payload);
  json(ctx.res, 200, payload);
});

router.patch('/api/rooms/:id/retention', async (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = needUser(ctx);
  if (!repo.canModerate(room, user)) throw new HttpError(403, '只有房主或管理员可以设置保留期', 'forbidden');
  const body = await readJson(ctx.req);
  const raw = body.days;
  let days = null;
  if (raw !== null && raw !== undefined && raw !== '') {
    days = Number(raw);
    if (!Number.isInteger(days) || days < 0 || days > 3650) {
      throw new HttpError(400, '保留天数需在 0~3650 之间（0 表示这个房间不自动归档）', 'bad_retention');
    }
  }
  run('UPDATE rooms SET retention_days = ? WHERE id = ?', days, room.id);
  repo.audit(user.id, 'room.retention', `room:${room.id}`, { days }, ctx.ip);
  const updated = repo.requireRoom(room.id);
  const payload = { room: repo.roomPublic(updated, user.id) };
  emitRoom(room.id, 'room:update', payload);
  json(ctx.res, 200, payload);
});

router.delete('/api/rooms/:id', (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = needUser(ctx);
  if (room.owner_id !== user.id && user.role !== 'admin') throw new HttpError(403, '无权删除房间', 'forbidden');
  if (room.is_system) throw new HttpError(403, '系统房间不可删除', 'forbidden');
  run('DELETE FROM rooms WHERE id = ?', room.id);
  repo.audit(user.id, 'room.delete', String(room.id), { name: room.name }, ctx.ip);
  if (hub) hub.broadcastGlobal({ type: 'room:deleted', roomId: room.id });
  json(ctx.res, 200, { ok: true });
});

router.post('/api/rooms/:id/join', async (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = needUser(ctx);
  const body = await readJson(ctx.req).catch(() => ({}));
  const result = repo.joinRoom(room, user, body.password);
  const full = repo.roomRow(room.id);
  if (!result.already) {
    emitRoom(room.id, 'member:join', {
      roomId: room.id,
      user: auth.publicUser(user),
      members: repo.roomMembers(room.id).length,
    });
    repo.audit(user.id, 'room.join', String(room.id), {}, ctx.ip);
    emitUser(user.id, 'room:joined', { room: repo.roomPublic(full, user.id) });
  }
  json(ctx.res, 200, { room: repo.roomPublic(full, user.id), already: !!result.already });
});

router.post('/api/rooms/:id/leave', (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = needUser(ctx);
  if (room.is_dm) throw new HttpError(400, '私信不能退出，只能删除会话', 'is_dm');
  if (isPrivateGroup(room) && room.owner_id === user.id) {
    throw new HttpError(409, '群主退出前请先转让群主，或解散群聊', 'transfer_required');
  }
  const r = repo.leaveRoom(room, user);
  if (r.changed) {
    if (isPrivateGroup(room) || room.kind === 'channel') emitUser(user.id, 'room:kicked', { roomId:room.id });
    emitRoom(room.id, 'member:leave', { roomId: room.id, userId: user.id, displayName: user.display_name });
  }
  json(ctx.res, 200, { ok: true });
});

router.get('/api/rooms/:id/mute', (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = needUser(ctx);
  if (!repo.isMember(room.id, user.id)) throw new HttpError(403, '请先加入房间', 'not_member');
  json(ctx.res, 200, repo.muteState(room.id, user.id));
});

router.put('/api/rooms/:id/mute', async (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = requireMember(ctx, room);
  const body = await readJson(ctx.req).catch(() => ({}));
  const mode = String(body.mode || 'off');
  const until = repo.setRoomMute(room.id, user.id, mode);
  const state = repo.muteState(room.id, user.id);
  if (hub) hub.sendToUser(user.id, { type: 'mute:update', roomId: room.id, mutedUntil: until, muted: state.muted });
  json(ctx.res, 200, { mutedUntil: until, muted: state.muted });
});

// 兼容旧客户端：POST { muted, hours }
router.post('/api/rooms/:id/mute', async (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = requireMember(ctx, room);
  const body = await readJson(ctx.req).catch(() => ({}));
  const mode = body.muted === false ? 'off' : '8h';
  const until = repo.setRoomMute(room.id, user.id, mode);
  json(ctx.res, 200, { mutedUntil: until, muted: repo.muteState(room.id, user.id).muted });
});

/** 导出房间聊天记录：JSON 或 Markdown */
router.get('/api/rooms/:id/export', (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = requireMember(ctx, room);
  if (room.secret_chat) throw new HttpError(403, '秘密会话不支持导出记录', 'secret_export_disallowed');
  const format = (ctx.url.searchParams.get('format') || 'md').toLowerCase();
  const rows = all(
    'SELECT * FROM messages WHERE room_id = ? AND deleted_at IS NULL ORDER BY id ASC LIMIT 20000',
    room.id
  );
  const items = repo.hydrateMessages(rows, user.id);
  const safeName = room.name.replace(/[\\/:*?"<>|]/g, '_');
  const stamp = new Date().toISOString().slice(0, 10);
  if (format === 'json') {
    const payload = JSON.stringify({
      room: repo.roomPublic(room, user.id),
      exportedAt: new Date().toISOString(),
      messageCount: items.length,
      messages: items.map((m) => ({
        id: m.id, user: m.user ? m.user.username : null, displayName: m.user ? m.user.displayName : null,
        body: m.body, kind: m.kind, createdAt: m.createdAt, editedAt: m.editedAt, attachments: m.attachment || null,
      })),
    }, null, 2);
    ctx.res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${safeName}-${stamp}.json`)}`,
    });
    return ctx.res.end(payload);
  }
  const lines = [
    `# ${room.name}`,
    '',
    room.topic ? `> ${room.topic}` : '',
    '',
    `导出时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} · 共 ${items.length} 条消息`,
    '',
    '---',
    '',
  ];
  let lastDay = '';
  for (const m of items) {
    const day = new Date(m.createdAt).toLocaleDateString('zh-CN');
    if (day !== lastDay) { lines.push('', `## ${day}`, ''); lastDay = day; }
    const who = m.user ? m.user.displayName : '系统';
    const time = new Date(m.createdAt).toLocaleTimeString('zh-CN', { hour12: false });
    lines.push(`**${who}** (${time}): ${m.body.replace(/\n/g, '\n> ')}`);
    if (m.attachment) lines.push(`  [附件] ${m.attachment.filename} (${m.attachment.url})`);
    lines.push('');
  }
  const text = lines.join('\n');
  ctx.res.writeHead(200, {
    'Content-Type': 'text/markdown; charset=utf-8',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${safeName}-${stamp}.md`)}`,
  });
  ctx.res.end(text);
});

router.get('/api/rooms/:id/calls', (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = requireMember(ctx, room);
  if (room.kind === 'channel') throw new HttpError(400, '频道不支持通话记录', 'channel_no_call');
  json(ctx.res, 200, { calls: repo.listCallLogs(room.id) });
});

router.get('/api/rooms/:id/members', (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  assertRoomAccess(ctx, room);
  json(ctx.res, 200, { members: repo.roomMembers(room.id) });
});

router.post('/api/rooms/:id/members/:userId/kick', (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = needUser(ctx);
  if (!repo.canModerate(room, user)) throw new HttpError(403, '无权操作', 'forbidden');
  const targetId = Number(ctx.params.userId);
  if (targetId === room.owner_id) throw new HttpError(403, '不能踢出房主', 'forbidden');
  repo.leaveRoom(room, { id: targetId });
  emitRoom(room.id, 'member:kick', { roomId: room.id, userId: targetId });
  if (hub) hub.sendToUser(targetId, { type: 'room:kicked', roomId: room.id });
  repo.audit(user.id, 'room.kick', `${room.id}:${targetId}`, {}, ctx.ip);
  json(ctx.res, 200, { ok: true });
});

router.post('/api/rooms/:id/members/:userId/role', async (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = needUser(ctx);
  if (room.owner_id !== user.id && user.role !== 'admin') throw new HttpError(403, '仅房主可调整管理员', 'forbidden');
  const targetId = Number(ctx.params.userId);
  if (!targetId || targetId === room.owner_id) throw new HttpError(403, '不能调整房主', 'forbidden');
  if (!repo.isMember(room.id, targetId)) throw new HttpError(404, '成员不存在', 'not_found');
  const body = await readJson(ctx.req).catch(() => ({}));
  const role = body.role;
  if (!['moderator', 'member'].includes(role)) throw new HttpError(400, '角色无效', 'bad_role');
  repo.setMemberRole(room.id, targetId, role);
  const roleEvent = { roomId: room.id, userId: targetId, role };
  // Deliver the recipient's permission change to each device even if a sibling tab just left the room.
  emitRoom(room.id, 'member:role', roleEvent, targetId);
  if (hub) hub.sendToUser(targetId, { type: 'member:role', ...roleEvent });
  repo.audit(user.id, 'room.role', `${room.id}:${targetId}`, { role }, ctx.ip);
  json(ctx.res, 200, { ok: true, role });
});

router.post('/api/rooms/:id/members/:userId/ban', async (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = needUser(ctx);
  if (!repo.canModerate(room, user)) throw new HttpError(403, '无权操作', 'forbidden');
  const body = await readJson(ctx.req).catch(() => ({}));
  const targetId = Number(ctx.params.userId);
  if (targetId === room.owner_id) throw new HttpError(403, '不能封禁房主', 'forbidden');
  const hours = U.clampInt(body.hours, 0, 24 * 365, 24);
  run(
    `INSERT INTO room_bans (room_id, user_id, banned_by, reason, until, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(room_id, user_id) DO UPDATE SET until = excluded.until, reason = excluded.reason`,
    room.id, targetId, user.id, U.cleanText(body.reason, 200), hours ? Date.now() + hours * 3600000 : null, Date.now()
  );
  repo.leaveRoom(room, { id: targetId });
  emitRoom(room.id, 'member:ban', { roomId: room.id, userId: targetId });
  repo.audit(user.id, 'room.ban', `${room.id}:${targetId}`, { hours }, ctx.ip);
  json(ctx.res, 200, { ok: true });
});

router.get('/api/rooms/:id/history', ctx => {
  const room = repo.requireRoom(ctx.params.id);
  const user = requireMember(ctx, room);
  if (room.secret_chat) throw new HttpError(403, '秘密会话不支持集中浏览记录', 'secret_history');
  const q = ctx.url.searchParams;
  const number = key => {
    if (!q.has(key)) return null;
    const n = Number(q.get(key));
    if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400,'无效的查询参数','bad_history_query');
    return n;
  };
  const kind = q.get('kind') || 'all';
  const from = number('from'), to = number('to'), sender = number('sender'), before = number('before');
  if (!['all','image','file','link','voice'].includes(kind) || (from && to && from > to)) {
    throw new HttpError(400,'请检查分类与日期范围','bad_history_query');
  }
  const limit = Math.min(number('limit') || 30, 50);
  const terms = ["m.deleted_at IS NULL", "m.body NOT LIKE 'e2e:v1:%'",
    'NOT EXISTS (SELECT 1 FROM message_ttl t WHERE t.message_id=m.id AND t.expire_at <= ?)'];
  const args = [room.id,room.id,Date.now()];
  const where = (sql, ...values) => { terms.push(sql); args.push(...values); };
  if (before) where('m.id < ?',before);
  if (from) where('m.created_at >= ?',from);
  if (to) where('m.created_at <= ?',to);
  if (sender) where('m.user_id = ?',sender);
  if (q.get('saved') === '1') where('EXISTS (SELECT 1 FROM message_bookmarks b WHERE b.message_id=m.id AND b.user_id=?)',user.id);
  const att = '(a.message_id=m.id OR (a.message_id IS NULL AND a.id=m.attachment_id))';
  if (kind === 'image' || kind === 'file') {
    const image = "(a.mime LIKE 'image/%' AND a.mime <> 'image/svg+xml')";
    where(`m.kind='file' AND EXISTS (SELECT 1 FROM attachments a WHERE ${att} AND ${kind==='image'?'':'NOT '}${image})`);
  }
  if (kind === 'link') where("(LOWER(m.body) LIKE '%http://%' OR LOWER(m.body) LIKE '%https://%')");
  if (kind === 'voice') where("m.kind='voice'");
  const query = (q.get('q') || '').trim().slice(0,100);
  if (query) {
    const like = '%' + query.toLowerCase().replace(/[!%_]/g,'!$&') + '%';
    where(`(LOWER(m.body) LIKE ? ESCAPE '!' OR EXISTS
      (SELECT 1 FROM attachments a WHERE ${att} AND LOWER(a.filename) LIKE ? ESCAPE '!'))`,like,like);
  }
  // Explicit projection keeps live/archived records aligned even on upgraded databases.
  const fields = 'id,room_id,user_id,kind,body,created_at,deleted_at,edited_at,attachment_id,meta,thread_root';
  const rows = all(`SELECT * FROM (SELECT ${fields} FROM messages WHERE room_id=?
    UNION ALL SELECT ${fields} FROM messages_archive WHERE room_id=?) m
    WHERE ${terms.join(' AND ')} ORDER BY m.id DESC LIMIT ?`,...args,limit+1);
  const hasMore = rows.length > limit;
  const messages = repo.hydrateMessages(rows.slice(0,limit),user.id).map(m => ({
    id:m.id, userId:m.userId, user:m.user, body:m.body, kind:m.kind, createdAt:m.createdAt,
    bookmarked:m.bookmarked, expireAt:m.expireAt,
    attachments:m.attachments.length ? m.attachments : m.attachment ? [m.attachment] : [],
  }));
  json(ctx.res,200,{messages, next:hasMore ? messages.at(-1).id : null});
});

router.get('/api/rooms/:id/messages', (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  assertRoomAccess(ctx, room);
  if (room.is_private && ctx.user && !repo.isMember(room.id, ctx.user.id)) {
    throw new HttpError(403, '请先加入房间', 'not_member');
  }
  if (room.is_dm && (!ctx.user || !repo.isMember(room.id, ctx.user.id))) {
    throw new HttpError(403, '没有访问该私信会话的权限', 'forbidden');
  }
  if (room.is_private && (!ctx.user || (!repo.isMember(room.id, ctx.user.id) && room.owner_id !== ctx.user.id))) {
    throw new HttpError(403, '请先加入该房间', 'not_member');
  }
  const q = ctx.url.searchParams;
  if (q.has('filter') || q.has('senderId') || q.has('from') || q.has('to')) {
    const result = repo.getFilteredMessages(room.id, ctx.user ? ctx.user.id : null, {
      filter: q.get('filter'),
      senderId: q.get('senderId') ? Number(q.get('senderId')) : null,
      from: q.get('from') ? Number(q.get('from')) : null,
      to: q.get('to') ? Number(q.get('to')) : null,
      before: q.get('before') ? Number(q.get('before')) : null,
      limit: q.get('limit') || undefined,
    });
    return json(ctx.res, 200, { ...result, filter: q.get('filter') });
  }
  const resumeMode = q.get('resumeUnread');
  let firstUnreadId, resumeFromUnread = false;
  const viewer = resumeMode === '1' ? requireMember(ctx, room) : resumeMode === 'overflow' && ctx.user &&
    !room.secret_chat && repo.isMember(room.id, ctx.user.id) ? ctx.user : null;
  if (viewer) {
    // This view uses the account's read position, never a cursor supplied by another user.
    const mark = get('SELECT last_read_id FROM room_members WHERE room_id = ? AND user_id = ?', room.id, viewer.id);
    const since = Number(mark?.last_read_id || 0);
    const one = table => get(
      `SELECT id FROM ${table} WHERE room_id = ? AND id > ? AND user_id <> ? AND deleted_at IS NULL ORDER BY id ASC LIMIT 1`,
      room.id, since, viewer.id);
    const first = Math.min(Number(one('messages')?.id ?? Infinity), Number(one('messages_archive')?.id ?? Infinity));
    firstUnreadId = Number.isFinite(first) ? first : null;
  }
  const limit = q.get('limit') || undefined;
  const viewerId = ctx.user ? ctx.user.id : null;
  let result;
  if (firstUnreadId && resumeMode === '1') {
    result = repo.getMessages(room.id, viewerId, { after:firstUnreadId - 1, limit });
    resumeFromUnread = true;
  } else {
    result = repo.getMessages(room.id, viewerId, {
      before: q.get('before') ? Number(q.get('before')) : null,
      after: q.get('after') ? Number(q.get('after')) : null,
      around: q.get('around') ? Number(q.get('around')) : null,
      limit,
    });
    if (firstUnreadId && resumeMode === 'overflow' && !result.messages.some(message => message.id === firstUnreadId)) {
      result = repo.getMessages(room.id, viewerId, { after:firstUnreadId - 1, limit });
      resumeFromUnread = true;
    }
  }
  const threadUnread = q.get('threadUnread') === '1' && ctx.user
    ? Object.fromEntries(repo.roomThreadUnread(ctx.user.id, room.id)) : undefined;
  json(ctx.res, 200, { ...result, roomId: room.id, threadUnread, firstUnreadId,
    ...(resumeFromUnread ? { resumeFromUnread:true } : {}) });
});

router.get('/api/messages/:id', (ctx) => {
  const found = repo.getMessageById(ctx.params.id, ctx.user ? ctx.user.id : null);
  if (!found) {
    // 私有房间 / 私信存在但没有权限时统一按 404 处理，避免探测消息是否存在
    const rawId = Number(ctx.params.id);
    const any = Number.isInteger(rawId) && rawId > 0 ? repo.messageRow(rawId) : null;
    if (any) throw new HttpError(403, '没有访问这条消息的权限', 'forbidden');
    throw new HttpError(404, '消息不存在', 'not_found');
  }
  json(ctx.res, 200, { message: found, archived: found.archived, roomId: found.roomId });
});

router.get('/api/bookmarks', (ctx) => {
  const user = needUser(ctx);
  rate('search', ctx);
  const q = (ctx.url.searchParams.get('q') || '').slice(0, 100);
  const roomId = ctx.url.searchParams.get('roomId');
  json(ctx.res, 200, {
    bookmarks: repo.listBookmarks(user.id, {
      q,
      roomId: roomId ? Number(roomId) : null,
      limit: ctx.url.searchParams.get('limit'),
    }),
  });
});

router.get('/api/messages/:id/edits', (ctx) => {
  const user = needUser(ctx);
  rate('search', ctx);
  const messageId = Number(ctx.params.id);
  if (!Number.isInteger(messageId) || messageId <= 0) throw new HttpError(404, '消息不存在', 'not_found');
  const history = repo.listMessageEdits(messageId, user.id);
  if (!history) throw new HttpError(404, '消息不存在或无权访问', 'not_found');
  json(ctx.res, 200, { messageId, ...history });
});

router.post('/api/messages/:id/bookmark', (ctx) => {
  const user = needUser(ctx);
  rate('search', ctx);
  const rawId = Number(ctx.params.id);
  const found = Number.isInteger(rawId) && rawId > 0 ? repo.getMessageById(rawId, user.id) : null;
  if (!found) {
    const any = Number.isInteger(rawId) && rawId > 0 ? repo.messageRow(rawId) : null;
    if (any) throw new HttpError(403, '没有访问这条消息的权限', 'forbidden');
    throw new HttpError(404, '消息不存在', 'not_found');
  }
  if (found.deletedAt) throw new HttpError(410, '消息已删除', 'deleted');
  repo.addBookmark(user.id, found.id, found.roomId);
  auditCtx(ctx, 'message.bookmark', `${found.roomId}:${found.id}`, { roomId: found.roomId }, { category: 'content' });
  emitUser(user.id, 'bookmark:update', { messageId: found.id, roomId: found.roomId, bookmarked: true });
  const message = repo.hydrateMessages([repo.messageRow(found.id)], user.id)[0];
  json(ctx.res, 200, { bookmarked: true, message });
});

router.delete('/api/messages/:id/bookmark', (ctx) => {
  const user = needUser(ctx);
  rate('search', ctx);
  const messageId = Number(ctx.params.id);
  const removed = Number.isInteger(messageId) && messageId > 0 ? repo.removeBookmark(user.id, messageId) : false;
  if (removed) {
    auditCtx(ctx, 'message.unbookmark', String(messageId), {}, { category: 'content' });
    emitUser(user.id, 'bookmark:update', { messageId, bookmarked: false });
  }
  json(ctx.res, 200, { bookmarked: false });
});

/* ------------------------------ 聊天文件夹（1.19.0） ------------------------------ */

function visibleChats(userId) {
  return [...repo.listRooms(userId), ...repo.listDms(userId)];
}

const FOLDER_RULE_KEYS = ['includeTypes', 'includeIds', 'excludeMuted', 'excludeRead'];
const FOLDER_IDS_LIMIT = 100;

function validateFolderRules(rules) {
  if (rules == null || typeof rules !== 'object' || Array.isArray(rules)) {
    throw new HttpError(400, '文件夹规则必须是对象', 'bad_folder_rules');
  }
  for (const key of Object.keys(rules)) {
    if (!FOLDER_RULE_KEYS.includes(key)) throw new HttpError(400, `非法规则字段：${key}`, 'bad_folder_rules');
  }
  const out = {};
  if (rules.includeTypes != null) {
    if (!Array.isArray(rules.includeTypes)) throw new HttpError(400, 'includeTypes 必须是数组', 'bad_folder_rules');
    for (const t of rules.includeTypes) {
      if (!repo.FOLDER_TYPES.includes(t)) throw new HttpError(400, `非法规则类型：${t}`, 'bad_folder_rules');
    }
    out.includeTypes = [...new Set(rules.includeTypes)];
  }
  if (rules.includeIds != null) {
    if (!Array.isArray(rules.includeIds)) throw new HttpError(400, 'includeIds 必须是数组', 'bad_folder_rules');
    if (rules.includeIds.length > FOLDER_IDS_LIMIT) throw new HttpError(400, `白名单最多 ${FOLDER_IDS_LIMIT} 个会话`, 'bad_folder_rules');
    out.includeIds = [...new Set(rules.includeIds.map((n) => {
      if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'includeIds 必须是正整数', 'bad_folder_rules');
      return n;
    }))];
  }
  if (rules.excludeMuted != null) out.excludeMuted = !!rules.excludeMuted;
  if (rules.excludeRead != null) out.excludeRead = !!rules.excludeRead;
  return out;
}

router.get('/api/folders', (ctx) => {
  const user = needUser(ctx);
  const chats = visibleChats(user.id);
  const folders = repo.listFolders(user.id).map((f) => ({ ...f, unread: repo.folderUnreadBadge(chats, f) }));
  json(ctx.res, 200, { folders });
});

router.post('/api/folders', async (ctx) => {
  const user = needUser(ctx);
  const body = await readJson(ctx.req);
  const name = String(body.name || '').trim();
  if (!name || name.length > 32) throw new HttpError(400, '名称长度需在 1–32 字', 'bad_folder_name');
  const rules = validateFolderRules(body.rules || {});
  if (repo.listFolders(user.id).length >= repo.FOLDER_MAX_PER_USER) {
    throw new HttpError(400, '文件夹数量已达上限', 'folder_limit');
  }
  const folder = repo.createFolder(user.id, { name, rules });
  emitUser(user.id, 'folder:update', { action: 'create', folder });
  json(ctx.res, 201, { folder });
});

router.patch('/api/folders/:id', async (ctx) => {
  const user = needUser(ctx);
  const body = await readJson(ctx.req);
  const updates = {};
  if (body.name !== undefined) {
    const name = String(body.name || '').trim();
    if (!name || name.length > 32) throw new HttpError(400, '名称长度需在 1–32 字', 'bad_folder_name');
    updates.name = name;
  }
  if (body.rules !== undefined) updates.rules = validateFolderRules(body.rules);
  const folder = repo.updateFolder(user.id, ctx.params.id, updates);
  emitUser(user.id, 'folder:update', { action: 'update', folder });
  json(ctx.res, 200, { folder });
});

router.delete('/api/folders/:id', (ctx) => {
  const user = needUser(ctx);
  const existing = repo.getFolder(user.id, ctx.params.id);
  if (!existing) {
    // 自己重复删除：幂等返回 200；记录属于他人则拒绝
    if (repo.folderExistsAny(ctx.params.id)) throw new HttpError(403, '没有权限删除该文件夹', 'forbidden');
    return json(ctx.res, 200, { ok: true });
  }
  repo.deleteFolder(user.id, ctx.params.id);
  emitUser(user.id, 'folder:update', { action: 'delete', id: ctx.params.id });
  json(ctx.res, 200, { ok: true });
});

router.post('/api/folders/reorder', async (ctx) => {
  const user = needUser(ctx);
  const body = await readJson(ctx.req);
  if (!Array.isArray(body.orderedIds)) throw new HttpError(400, '排序参数必须是数组', 'bad_folder_order');
  if (new Set(body.orderedIds).size !== body.orderedIds.length) throw new HttpError(400, '排序参数含重复项', 'bad_folder_order');
  const owned = repo.listFolders(user.id).map((f) => f.id);
  if (body.orderedIds.length !== owned.length || !owned.every((id) => body.orderedIds.includes(id))) {
    throw new HttpError(400, '排序参数必须覆盖当前账号全部文件夹', 'bad_folder_order');
  }
  const folders = repo.reorderFolders(user.id, body.orderedIds);
  emitUser(user.id, 'folder:update', { action: 'reorder', folders });
  json(ctx.res, 200, { folders });
});

router.get('/api/rooms/:id/search', (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = assertRoomAccess(ctx, room);
  rate('search', ctx);
  const q = (ctx.url.searchParams.get('q') || '').slice(0, 100);
  json(ctx.res, 200, { messages: repo.searchMessages(q, user.id, { ...parseSearchFilters(ctx), roomId: room.id, limit: ctx.url.searchParams.get('limit') }) });
});

router.post('/api/rooms/:id/read', async (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = requireMember(ctx, room);
  const body = await readJson(ctx.req).catch(() => ({}));
  const r = repo.markRead(room.id, user.id, body.messageId);
  if (hub) hub.sendToUser(user.id, { type: 'read:ack', roomId: room.id, lastReadId: r ? r.last_read_id : 0 });
  json(ctx.res, 200, { lastReadId: r ? r.last_read_id : 0 });
});

router.get('/api/rooms/:id/pins', (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = assertRoomAccess(ctx, room);
  json(ctx.res, 200, { pins: repo.listPins(room.id, user.id) });
});

router.post('/api/rooms/:id/pin', async (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = needUser(ctx);
  if (!repo.canModerate(room, user)) throw new HttpError(403, '无权置顶', 'forbidden');
  const body = await readJson(ctx.req);
  const msg = repo.messageRow(body.messageId);
  if (!msg || msg.room_id !== room.id) throw new HttpError(404, '消息不存在', 'not_found');
  repo.setPinned(room.id, msg.id, !!body.pinned, user.id);
  const hydrated = repo.hydrateMessages([repo.messageRow(msg.id)], user.id)[0];
  emitRoom(room.id, 'message:update', { message: hydrated });
  json(ctx.res, 200, { message: hydrated });
});

// The negative expiration marker retains the fact that a link was actively revoked.
const REVOKED_INVITE = -1;
function requireInviteManager(ctx) {
  const room = repo.requireRoom(ctx.params.id);
  const user = needUser(ctx);
  if (room.is_dm || room.secret_chat || !repo.canModerate(room, user)) {
    throw new HttpError(403, '无权管理邀请链接', 'forbidden');
  }
  return { room, user };
}

function managedInvite(row) {
  return {
    code: row.code, expiresAt: Number(row.expires_at || 0),
    uses: Number(row.uses), maxUses: Number(row.max_uses || 0),
  };
}

router.get('/api/rooms/:id/invites', (ctx) => {
  const { room } = requireInviteManager(ctx);
  const offset = Number(ctx.url.searchParams.get('offset') || 0);
  if (!Number.isInteger(offset) || offset < 0 || offset > 2147483647) {
    throw new HttpError(400, '邀请列表页码无效', 'bad_page');
  }
  const rows = all(
    `SELECT code, expires_at, uses, max_uses FROM invites WHERE room_id = ?
       AND (expires_at IS NULL OR expires_at = 0 OR expires_at > ?)
       AND (max_uses IS NULL OR max_uses = 0 OR uses < max_uses)
       ORDER BY created_at DESC, code DESC LIMIT 11 OFFSET ?`,
    room.id, Date.now(), offset
  );
  json(ctx.res, 200, { invites: rows.slice(0, 10).map(managedInvite), hasMore: rows.length > 10 });
});

router.post('/api/rooms/:id/invites', (ctx) => {
  const { room, user } = requireInviteManager(ctx);
  const code = U.shortId(12), now = Date.now(), expiresAt = now + 7 * 86400000;
  run(
    'INSERT INTO invites (code, room_id, created_by, expires_at, max_uses, uses, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
    code, room.id, user.id, expiresAt, 0, now
  );
  json(ctx.res, 201, { code, url: `/join/${code}`, expiresAt });
});

router.post('/api/rooms/:id/invites/revoke', async (ctx) => {
  const body = await readJson(ctx.req, 4096);
  const { room } = requireInviteManager(ctx);
  const code = body?.code;
  if (typeof code !== 'string' || !/^[a-z0-9]{12}$/.test(code)) {
    throw new HttpError(400, '无效的邀请链接', 'bad_invite');
  }
  const result = run('UPDATE invites SET expires_at = ? WHERE room_id = ? AND code = ?', REVOKED_INVITE, room.id, code);
  if (!result.changes) throw new HttpError(404, '找不到此房间的邀请链接', 'bad_invite');
  json(ctx.res, 200, { ok: true });
});

function checkInvite(code, user, lock = false) {
  const inv = /^[a-z0-9]{12}$/.test(code) && get(
    'SELECT * FROM invites WHERE code = ?' + (lock && usePg ? ' FOR UPDATE' : ''), code);
  if (!inv) throw new HttpError(404, '邀请链接无效，请向群管理员索要新链接。', 'bad_invite');
  const room = repo.requireRoom(inv.room_id);
  if (room.is_dm || room.secret_chat) throw new HttpError(404, '这个邀请链接已失效。', 'bad_invite');
  if (Number(inv.expires_at) === REVOKED_INVITE) throw new HttpError(410, '邀请链接已停用，请向管理员索要新链接。', 'revoked');
  if (inv.expires_at && Number(inv.expires_at) <= Date.now()) throw new HttpError(410, '邀请链接已过期，请向管理员索要新链接。', 'expired');
  const joined = repo.isMember(room.id, user.id);
  if (!joined) {
    if (repo.isBannedFromRoom(room.id, user.id)) throw new HttpError(403, '你已被禁止加入该房间', 'room_banned');
    if (inv.max_uses && inv.uses >= inv.max_uses) throw new HttpError(410, '邀请链接已用尽，请向管理员索要新链接。', 'exhausted');
    if (get('SELECT COUNT(*) AS c FROM room_members WHERE room_id = ?', room.id).c >= room.max_members) {
      throw new HttpError(409, '房间人数已满', 'room_full');
    }
  }
  return { inv, room, joined };
}

router.get('/api/invites/:code', (ctx) => {
  const user = needUser(ctx);
  const { room, joined } = checkInvite(ctx.params.code, user);
  // 持有效链接的登录用户只看到名称和类型，不暴露群公告、成员或聊天记录。
  json(ctx.res, 200, { name: room.name, kind: isPrivateGroup(room) ? 'group' : room.kind || 'room', joined });
});

router.post('/api/invites/:code/join', (ctx) => {
  const user = needUser(ctx);
  const { room, added } = tx(() => {
    const { inv, room, joined } = checkInvite(ctx.params.code, user, true);
    if (joined) return { room, added: false };
    const added = repo.addMember(room.id, user.id);
    if (added) run('UPDATE invites SET uses = uses + 1 WHERE code = ?', inv.code);
    return { room, added };
  });
  if (!added) return json(ctx.res, 200, { room: repo.roomPublic(room, user.id) });
  emitRoom(room.id, 'member:join', { roomId: room.id, user: auth.publicUser(user), members: repo.roomMembers(room.id).length });
  emitUser(user.id, 'room:joined', { room: repo.roomPublic(room, user.id), passive: true });
  json(ctx.res, 200, { room: repo.roomPublic(room, user.id) });
});

/* --------------------------------- 消息 --------------------------------- */

router.post('/api/rooms/:id/messages', async (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = requireMember(ctx, room);
  if (!repo.canPost(room, user)) throw new HttpError(403, '频道仅管理员可发言', 'channel_readonly');
  rate('message', ctx);
  const body = await readJson(ctx.req, 32 * 1024);

  const hasFiles = !!body.attachmentId || (Array.isArray(body.attachmentIds) && body.attachmentIds.length > 0);
  if (body.clientRequestId !== undefined) {
    const id = body.clientRequestId;
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) || typeof body.body !== 'string' ||
        hasFiles || body.threadRoot || (body.kind && body.kind !== 'text') || body.body.startsWith('/')) {
      throw new HttpError(400, '发送标识仅支持普通文字和引用回复', 'bad_send_id');
    }
    const replyTo = body.replyTo ? Number(body.replyTo) : null;
    if (replyTo !== null && (!Number.isSafeInteger(replyTo) || replyTo <= 0)) {
      throw new HttpError(400, '引用消息无效', 'bad_reply');
    }
    const result = repo.createTextOnce({
      roomId: room.id, userId: user.id, body: body.body, replyTo,
      requestId: id, preserveDraft: body.preserveDraft === true,
    });
    const message = repo.hydrateMessages([result.message], user.id)[0];
    if (!result.repeated) emitRoom(room.id, 'message:new', { message, roomId: room.id });
    return json(ctx.res, result.repeated ? 200 : 201, { message, deduplicated: result.repeated });
  }
  // 附件说明和话题讨论里的斜杠开头文字不作为房间指令。
  if (!hasFiles && !body.threadRoot && typeof body.body === 'string' && body.body.startsWith('/') && repo.tryCommand) {
    const cmd = repo.tryCommand(room, user, body.body);
    if (cmd) {
      emitRoom(room.id, 'message:new', { message: cmd.message, roomId: room.id });
      if (cmd.roomUpdated) {
        emitRoom(room.id, 'room:update', { room: repo.roomPublic(repo.roomRow(room.id), user.id) });
      }
      return json(ctx.res, 201, { message: cmd.message });
    }
  }

  // 上传完成后即使客户端丢了发送响应，重试同一批附件也只返回已保存的消息。
  if (hasFiles && body.kind === 'file' && body.preserveDraft === true) {
    const ids = body.attachmentId ? [String(body.attachmentId)] : body.attachmentIds.map(String);
    const prior = get('SELECT message_id FROM attachments WHERE id = ? AND user_id = ?', ids[0], user.id);
    if (prior?.message_id) {
      const row = repo.messageRow(prior.message_id);
      if (row && !row.deleted_at && row.user_id === user.id && row.room_id === room.id && row.kind === 'file') {
        const message = repo.hydrateMessages([row], user.id)[0];
        if (message.attachments.length === ids.length && message.attachments.every((a, i) => a.id === ids[i])) {
          return json(ctx.res, 200, { message });
        }
      }
      throw new HttpError(409, '附件已发送，请核对聊天记录', 'attachment_bound');
    }
  }

  const threadRoot = body.threadRoot ? Number(body.threadRoot) : null;
  let isNewThread = false;
  if (threadRoot) {
    const rootRow = repo.messageRow(threadRoot);
    const rootId = rootRow ? (rootRow.thread_root || rootRow.id) : null;
    if (body.preserveDraft === true) {
      const discussion = rootRow && (rootRow.thread_root ? repo.messageRow(rootId) : rootRow);
      if (!discussion || discussion.deleted_at || discussion.room_id !== room.id) {
        throw new HttpError(404, '话题不存在或无权访问', 'not_found');
      }
    }
    if (rootId) isNewThread = repo.countThreadReplies(rootId) === 0;
  }
  const msg = repo.createMessage({
    roomId: room.id,
    userId: user.id,
    body: body.body,
    kind: ['file', 'voice', 'sticker'].includes(body.kind) ? body.kind : 'text',
    replyTo: body.replyTo ? Number(body.replyTo) : null,
    threadRoot,
    attachmentId: body.attachmentId ? String(body.attachmentId) : null,
    attachmentIds: Array.isArray(body.attachmentIds) ? body.attachmentIds : [],
    meta: body.meta && typeof body.meta === 'object' ? body.meta : {},
  });
  const hydrated = repo.hydrateMessages([msg], user.id)[0];
  if (body.preserveDraft !== true || (!hasFiles && !msg.thread_root)) repo.clearDraft(user.id, room.id);
  emitRoom(room.id, 'message:new', { message: hydrated, roomId: room.id });
  if (msg.thread_root) {
    emitRoom(room.id, 'thread:new', { roomId: room.id, rootId: msg.thread_root, message: hydrated });
    if (hub) hub.sendDiscussionUnread(room.id, msg.thread_root, hydrated.threadRevision, user.id);
    if (isNewThread) {
      auditCtx(ctx, 'message.thread_start', `${room.id}:${msg.thread_root}`, { replyId: msg.id, rootId: msg.thread_root });
    }
  }
  json(ctx.res, 201, { message: hydrated });
});

/* ------------------------------- 定时消息 ------------------------------- */

router.get('/api/rooms/:id/scheduled', (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = requireMember(ctx, room);
  json(ctx.res, 200, {
    scheduled: scheduled.list(user.id, room.id),
    max: config.scheduled.maxPerRoom,
    minDelayMs: config.scheduled.minDelayMs,
    maxDelayMs: config.scheduled.maxDelayMs,
  });
});

router.post('/api/rooms/:id/scheduled', async (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = requireMember(ctx, room);
  if (!repo.canPost(room, user)) throw new HttpError(403, '频道仅管理员可发言', 'channel_readonly');
  rate('scheduled', ctx);
  const body = await readJson(ctx.req, 32 * 1024);
  const item = scheduled.create(user, room, body);
  auditCtx(ctx, 'message.schedule', `${room.id}:${item.id}`, {
    sendAt: item.sendAt, replyTo: item.replyTo,
  });
  emitUser(user.id, 'scheduled:update', { roomId: room.id, action: 'created', scheduledId: item.id });
  json(ctx.res, 201, { scheduled: item });
});

router.delete('/api/scheduled/:id', (ctx) => {
  const user = needUser(ctx);
  const item = scheduled.cancel(user.id, ctx.params.id);
  auditCtx(ctx, 'message.schedule_cancel', `${item.roomId}:${item.id}`, { sendAt: item.sendAt });
  emitUser(user.id, 'scheduled:update', { roomId: item.roomId, action: 'canceled', scheduledId: item.id });
  json(ctx.res, 200, { scheduled: item });
});

router.patch('/api/messages/:id', async (ctx) => {
  const user = needUser(ctx);
  const msg = repo.messageRow(Number(ctx.params.id));
  if (!msg) throw new HttpError(404, '消息不存在', 'not_found');
  const room = repo.requireRoom(msg.room_id);
  if (!repo.isMember(room.id, user.id) && user.role !== 'admin') throw new HttpError(403, '无权操作', 'forbidden');
  const body = await readJson(ctx.req);
  const updated = repo.editMessage(msg, user, body.body);
  const hydrated = repo.hydrateMessages([updated], user.id)[0];
  emitRoom(room.id, 'message:update', { message: hydrated });
  json(ctx.res, 200, { message: hydrated });
});

router.delete('/api/messages/:id', (ctx) => {
  const user = needUser(ctx);
  const msg = repo.messageRow(Number(ctx.params.id));
  if (!msg) throw new HttpError(404, '消息不存在', 'not_found');
  const room = repo.roomRow(msg.room_id);
  repo.deleteMessage(msg, user, room);
  const discussion = hub?.publishMessageRemoval('message:delete', msg.room_id, msg.id, msg.thread_root);
  json(ctx.res, 200, { ok: true, discussion });
});

/* --------------------------- 定时消失（阅后即焚） --------------------------- */

router.post('/api/messages/:id/ttl', async (ctx) => {
  const user = needUser(ctx);
  const msg = repo.messageRow(Number(ctx.params.id));
  if (!msg) throw new HttpError(404, '消息不存在', 'not_found');
  const body = await readJson(ctx.req);
  const updated = repo.setMessageTtl(msg, user, body.ttlSeconds);
  const hydrated = repo.hydrateMessages([updated], user.id)[0];
  emitRoom(msg.room_id, 'message:update', { message: hydrated });
  json(ctx.res, 200, { message: hydrated });
});

router.post('/api/rooms/:id/secret', async (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = requireMember(ctx, room);
  if (!room.is_dm) throw new HttpError(400, '秘密会话仅支持私信', 'secret_only_dm');
  // 私信没有房主 / 管理员角色，双方均可开关秘密会话
  const body = await readJson(ctx.req);
  const secret = !!body.secret;
  const updated = repo.setRoomSecret(room.id, secret, body.ttlSeconds);
  const pub = repo.roomPublic(updated, user.id);
  emitRoom(room.id, 'room:update', { room: pub });
  json(ctx.res, 200, { room: pub });
});

/* ------------------------------ 跨端草稿 ------------------------------ */

router.get('/api/rooms/:id/draft', (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = requireMember(ctx, room);
  json(ctx.res, 200, { draft: repo.getDraft(user.id, room.id) });
});

router.put('/api/rooms/:id/draft', async (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = requireMember(ctx, room);
  const body = await readJson(ctx.req);
  const draft = repo.saveDraft(user.id, room.id, body.body);
  if (hub) hub.sendToUser(user.id, { type: 'draft:update', roomId: room.id, body: draft ? draft.body : '', updatedAt: draft ? draft.updatedAt : 0 });
  json(ctx.res, 200, { draft });
});


router.post('/api/messages/:id/forward', async (ctx) => {
  const user = needUser(ctx);
  const msgId = U.clampInt(ctx.params.id, 1, Number.MAX_SAFE_INTEGER, 0);
  const source = repo.getMessageById(msgId, user.id);
  if (!source) throw new HttpError(404, '消息不存在或无权访问', 'not_found');
  const body = await readJson(ctx.req);
  let target;
  if (body.roomId) {
    target = repo.requireRoom(body.roomId);
    if (target.archived) throw new HttpError(403, '目标房间已归档', 'forbidden_target');
    if (target.is_private && !repo.isMember(target.id, user.id)) throw new HttpError(403, '请先加入目标房间', 'not_member');
  } else if (body.userId) {
    const peerId = U.clampInt(body.userId, 1, Number.MAX_SAFE_INTEGER, 0);
    if (!peerId || peerId === user.id) throw new HttpError(400, '不能转发给自己', 'bad_target');
    if (!get('SELECT id FROM users WHERE id = ? AND deleted_at IS NULL', peerId)) throw new HttpError(404, '用户不存在', 'not_found');
    target = repo.openDm(user.id, peerId);
  } else {
    throw new HttpError(400, '请选择目标房间或成员', 'bad_target');
  }
  if (!repo.canPost(target, user)) throw new HttpError(403, '频道仅管理员可发言', 'channel_readonly');
  const originRoom = repo.roomRow(source.roomId) || source.room;
  if (originRoom && originRoom.secret_chat) throw new HttpError(403, '秘密会话消息不能转发', 'secret_forward_disallowed');
  if (target.secret_chat) throw new HttpError(403, '不能转发到秘密会话', 'secret_forward_disallowed');
  const author = (source.user && (source.user.displayName || source.user.username))
    || source.displayName || source.username || '某人';
  const typeLabel = { file: '文件', voice: '语音', sticker: '贴纸', poll: '投票' }[source.kind] || '';
  const previewText = (source.body || '').trim() || `[${typeLabel || '消息'}]`;
  if (!repo.canPost(target, user)) throw new HttpError(403, '频道仅管理员可发言', 'channel_readonly');
  const msg = repo.createMessage({
    roomId: target.id,
    userId: user.id,
    body: previewText.slice(0, config.maxMessageLength),
    kind: 'text',
    meta: {
      forwarded: {
        messageId: source.id,
        roomId: originRoom.id,
        roomName: originRoom.name,
        roomSlug: originRoom.slug || null,
        author,
        kind: source.kind,
        body: previewText.slice(0, 200),
        createdAt: source.createdAt || null,
      },
    },
  });
  const hydrated = repo.hydrateMessages([msg], user.id)[0];
  emitRoom(target.id, 'message:new', { message: hydrated, roomId: target.id });
  if (target.id !== source.roomId) emitRoom(source.roomId, 'message:forwarded', { messageId: source.id, roomId: target.id });
  json(ctx.res, 201, { message: hydrated, roomId: target.id });
});


router.post('/api/messages/forward', async (ctx) => {
  const user = needUser(ctx);
  const body = await readJson(ctx.req);
  const ids = Array.isArray(body.messageIds) ? [...new Set(body.messageIds.map((v) => Number(v)).filter(Number.isInteger))] : [];
  if (!ids.length) throw new HttpError(400, '没有选择要转发的消息', 'bad_target');
  if (ids.length > 50) throw new HttpError(400, '一次最多合并 50 条', 'too_many_messages');
  const items = [];
  for (const id of ids) {
    const src = repo.getMessageById(id, user.id);
    if (!src) throw new HttpError(404, `消息 ${id} 不存在或无权访问`, 'not_found');
    const origin = repo.roomRow(src.roomId) || src.room || {};
    const typeLabel = { file: '文件', voice: '语音', sticker: '贴纸', poll: '投票', forward: '合并转发' }[src.kind] || '';
    items.push({
      messageId: src.id,
      roomId: origin.id,
      roomName: origin.name || '原房间',
      author: (src.user && (src.user.displayName || src.user.username)) || src.displayName || '某人',
      kind: src.kind,
      body: ((src.body || '').trim() || `[${typeLabel || '消息'}]`).slice(0, 200),
      createdAt: src.createdAt || null,
    });
  }
  let target;
  if (body.roomId) {
    target = repo.requireRoom(body.roomId);
    if ((target.is_private || target.is_dm) && !repo.isMember(target.id, user.id) && target.owner_id !== user.id) {
      throw new HttpError(403, '请先加入目标房间', 'not_member');
    }
  } else if (body.userId) {
    const peerId = U.clampInt(body.userId, 1, Number.MAX_SAFE_INTEGER, 0);
    if (!peerId || peerId === user.id) throw new HttpError(400, '不能转发给自己', 'bad_target');
    if (!get('SELECT id FROM users WHERE id = ? AND deleted_at IS NULL', peerId)) throw new HttpError(404, '用户不存在', 'not_found');
    target = repo.openDm(user.id, peerId);
  } else {
    throw new HttpError(400, '请选择目标房间或成员', 'bad_target');
  }
  if (!repo.canPost(target, user)) throw new HttpError(403, '频道仅管理员可发言', 'channel_readonly');
  if (target.secret_chat) throw new HttpError(403, '不能转发到秘密会话', 'secret_forward_disallowed');
  for (const it of items) {
    const srcRoom = repo.roomRow(it.roomId);
    if (srcRoom && srcRoom.secret_chat) throw new HttpError(403, '秘密会话消息不能转发', 'secret_forward_disallowed');
  }
  const msg = repo.createMessage({
    roomId: target.id,
    userId: user.id,
    body: `合并转发的 ${items.length} 条消息`,
    kind: 'forward',
    meta: { merged: { count: items.length, items } },
  });
  const hydrated = repo.hydrateMessages([msg], user.id)[0];
  emitRoom(target.id, 'message:new', { message: hydrated, roomId: target.id });
  json(ctx.res, 201, { message: hydrated, roomId: target.id });
});

/* ------------------------------- 话题串 ------------------------------- */

router.get('/api/messages/:id/thread', (ctx) => {
  const user = needUser(ctx);
  const root = repo.threadRootOf(Number(ctx.params.id));
  if (!root || root.deleted_at) throw new HttpError(404, '话题不存在或无权访问', 'not_found');
  const room = repo.roomRow(root.room_id);
  if (room) assertRoomAccess(ctx, room);
  const before = ctx.url.searchParams.get('before') ? Number(ctx.url.searchParams.get('before')) : null;
  const limit = ctx.url.searchParams.get('limit') ? Number(ctx.url.searchParams.get('limit')) : undefined;
  const rawAfter = ctx.url.searchParams.get('after');
  const after = rawAfter === null ? null : Number(rawAfter);
  if (after !== null && (!/^\d+$/.test(rawAfter) || !Number.isSafeInteger(after) || before !== null)) {
    throw new HttpError(400, '无效的话题消息游标', 'bad_thread_cursor');
  }
  const rawKnown = ctx.url.searchParams.get('known');
  const pieces = rawKnown ? rawKnown.split(',') : [];
  if (pieces.length > 100 || pieces.some(id => !/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)) || Number(id) <= 0)) {
    throw new HttpError(400, '无效的话题回复编号', 'bad_thread_reply_ids');
  }
  const thread = repo.getThread(root.id, user.id, { before, after, limit });
  if (!thread) throw new HttpError(404, '话题不存在或无权访问', 'not_found');
  const canPost = !!room && repo.isMember(room.id, user.id) && repo.canPost(room, user);
  const missing = rawKnown === null ? undefined : repo.missingThreadReplies(root.id, [...new Set(pieces.map(Number))]);
  json(ctx.res, 200, { ...thread, canPost, missing });
});

router.get('/api/rooms/:id/threads', (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  requireMember(ctx, room);
  const limit = ctx.url.searchParams.get('limit') ? Number(ctx.url.searchParams.get('limit')) : undefined;
  json(ctx.res, 200, { threads: repo.listRoomThreads(room.id, ctx.user.id, { limit }) });
});

router.post('/api/messages/:id/thread/read', (ctx) => {
  const user = needUser(ctx);
  const root = repo.threadRootOf(Number(ctx.params.id));
  if (!root || root.deleted_at) throw new HttpError(404, '话题不存在或无权访问', 'not_found');
  const room = repo.roomRow(root.room_id);
  if (room) assertRoomAccess(ctx, room);
  repo.markThreadRead(user.id, root.id);
  if (hub) hub.sendToUser(user.id, { type: 'thread:read', rootId: root.id, roomId: root.room_id, revision: repo.getThreadStats(root.id).revision });
  json(ctx.res, 200, { rootId: root.id });
});

router.get('/api/filter-views', (ctx) => {
  const user = needUser(ctx);
  const roomId = ctx.url.searchParams.get('roomId') ? Number(ctx.url.searchParams.get('roomId')) : null;
  json(ctx.res, 200, { views: repo.listFilterViews(user.id, roomId) });
});

router.post('/api/filter-views', async (ctx) => {
  const user = needUser(ctx);
  const body = await readJson(ctx.req);
  const name = String(body.name || '').trim();
  if (!name || name.length > 24) throw new HttpError(400, '视图名字要是 1 到 24 个字', 'view_bad_name');
  if (body.filter && !['image', 'file', 'voice', 'sticker', 'mention'].includes(body.filter)) {
    throw new HttpError(400, '未知的筛选类型', 'bad_filter');
  }
  if (body.from && body.to && Number(body.from) > Number(body.to)) {
    throw new HttpError(400, '开始时间不能晚于结束时间', 'bad_range');
  }
  const view = repo.createFilterView(user.id, {
    name,
    roomId: body.roomId ? Number(body.roomId) : null,
    filter: body.filter || null,
    senderId: body.senderId ? Number(body.senderId) : null,
    from: body.from ? Number(body.from) : null,
    to: body.to ? Number(body.to) : null,
  });
  json(ctx.res, 201, { view });
});

router.delete('/api/filter-views/:id', (ctx) => {
  const user = needUser(ctx);
  json(ctx.res, 200, repo.deleteFilterView(user.id, ctx.params.id));
});

router.get('/api/stickers', (ctx) => {
  json(ctx.res, 200, {
    packs: repo.listStickerPacks(),
    maxDurationMs: config.voiceMaxMs,
    canManage: !!ctx.user && ctx.user.role === 'admin',
  });
});

const STICKER_MAX_BYTES = 512 * 1024;
const STICKER_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

router.post('/api/stickers', async (ctx) => {
  const user = needUser(ctx);
  if (user.role !== 'admin') throw new HttpError(403, '只有管理员能添加贴纸', 'sticker_forbidden');
  const ctype = ctx.req.headers['content-type'] || '';
  if (!/^multipart\/form-data/i.test(ctype)) throw new HttpError(400, '需要 multipart/form-data', 'bad_content_type');
  const parsed = await parseMultipart(ctx.req, { maxSize: 4 * 1024 * 1024 });
  const file = parsed.files[0];
  if (!file || !file.data.length) throw new HttpError(400, '没有收到图片', 'no_file');
  if (file.data.length > STICKER_MAX_BYTES) throw new HttpError(413, '贴纸不能超过 512KB', 'sticker_too_large');
  const name = String(parsed.fields.name || '').trim();
  if (!name || name.length > 24) throw new HttpError(400, '贴纸名字要是 1 到 24 个字', 'sticker_bad_name');
  const verdict = filecheck.inspect(file.data, { filename: file.filename, declaredMime: file.mime || '' });
  const mime = verdict.detectedMime || file.mime || 'application/octet-stream';
  if (!STICKER_MIMES.has(mime)) throw new HttpError(400, '只支持 png/jpeg/gif/webp', 'sticker_bad_type');
  const id = U.shortId(20);
  const ext = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' }[mime];
  const storedName = `sticker-${id}${ext}`;
  fs.writeFileSync(path.join(config.uploadDir, storedName), file.data, { mode: 0o644 });
  run(
    'INSERT INTO attachments (id, user_id, filename, stored_name, mime, size, created_at, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    id, user.id, file.filename.slice(0, 200), storedName, mime, file.data.length, Date.now(), uploads.sha256(file.data)
  );
  const sticker = repo.createSticker({
    name, packId: 'custom', url: `/api/files/${id}`, attachmentId: id, userId: user.id,
  });
  repo.audit(user.id, 'sticker.create', sticker.id, { name, mime, bytes: file.data.length }, ctx.ip);
  json(ctx.res, 201, { sticker });
});

router.delete('/api/stickers/:id', (ctx) => {
  const user = needUser(ctx);
  if (user.role !== 'admin') throw new HttpError(403, '只有管理员能删除贴纸', 'sticker_forbidden');
  json(ctx.res, 200, repo.deleteSticker(ctx.params.id, user.id, true));
});

router.post('/api/messages/:id/reactions', async (ctx) => {
  const user = needUser(ctx);
  const msg = repo.messageRow(Number(ctx.params.id));
  if (!msg || msg.deleted_at) throw new HttpError(404, '消息不存在', 'not_found');
  const room = repo.requireRoom(msg.room_id);
  if (!repo.isMember(room.id, user.id)) throw new HttpError(403, '请先加入房间', 'not_member');
  const body = await readJson(ctx.req);
  const reactions = repo.toggleReaction(msg.id, user.id, body.emoji);
  emitRoom(room.id, 'message:reaction', { messageId: msg.id, roomId: room.id, reactions });
  json(ctx.res, 200, { reactions });
});

router.get('/api/messages/:id/readers', (ctx) => {
  const user = needUser(ctx);
  const msg = repo.messageRow(Number(ctx.params.id));
  if (!msg) throw new HttpError(404, '消息不存在', 'not_found');
  json(ctx.res, 200, { readers: repo.readersOf(msg.id) });
});

router.get('/api/notifications', (ctx) => {
  const user = needUser(ctx);
  const filter = ['unread', 'mention', 'dm'].includes(ctx.url.searchParams.get('filter'))
    ? ctx.url.searchParams.get('filter') : 'unread';
  const roomId = ctx.url.searchParams.get('roomId');
  json(ctx.res, 200, repo.notifications(user.id, { filter, roomId, limit: ctx.url.searchParams.get('limit') }));
});

router.post('/api/notifications/read-all', (ctx) => {
  const user = needUser(ctx);
  json(ctx.res, 200, repo.markAllNotificationsRead(user.id));
});

/* ------------------------------ Web Push ------------------------------ */

router.get('/api/push/config', (ctx) => {
  json(ctx.res, 200, {
    enabled: !!config.push.enabled,
    publicKey: config.push.enabled ? push.publicKey() : '',
    maxSubscriptions: config.push.maxSubsPerUser,
  });
});

router.get('/api/push/subscriptions', (ctx) => {
  const user = needUser(ctx);
  json(ctx.res, 200, { subscriptions: push.listForUser(user.id) });
});

router.post('/api/push/subscribe', async (ctx) => {
  const user = needUser(ctx);
  rate('api', ctx);
  const body = await readJson(ctx.req);
  if (!config.push.enabled) throw new HttpError(403, '本实例没有开启推送', 'push_disabled');
  try {
    const result = push.subscribe(user.id, {
      endpoint: body.endpoint,
      p256dh: body.p256dh,
      auth: body.auth,
      mode: body.mode,
      ua: String(ctx.req.headers['user-agent'] || ''),
    });
    json(ctx.res, result.created ? 201 : 200, { subscription: result });
  } catch (e) {
    if (e.code === 'too_many_subscriptions') throw new HttpError(409, e.message, e.code);
    if (e.code === 'bad_endpoint' || e.code === 'bad_keys') throw new HttpError(400, e.message, e.code);
    throw e;
  }
});

router.delete('/api/push/subscriptions', (ctx) => {
  const user = needUser(ctx);
  const endpoint = ctx.url.searchParams.get('endpoint');
  if (!endpoint) throw new HttpError(400, '缺少 endpoint', 'bad_request');
  json(ctx.res, 200, { ok: push.unsubscribe(user.id, endpoint) });
});

router.delete('/api/push/subscriptions/:id', (ctx) => {
  const user = needUser(ctx);
  const ok = push.unsubscribeById(user.id, ctx.params.id);
  if (!ok) throw new HttpError(404, '订阅不存在', 'not_found');
  json(ctx.res, 200, { ok: true });
});

router.post('/api/push/test', async (ctx) => {
  const user = needUser(ctx);
  rate('pushTest', ctx);
  const rows = all('SELECT * FROM push_subscriptions WHERE user_id = ? AND enabled = 1', user.id);
  if (!rows.length) throw new HttpError(404, '没有可用的推送设备', 'no_subscriptions');
  let sent = 0;
  let failed = 0;
  await Promise.all(rows.map(async (row) => {
    const r = await push.sendToSubscription(row, {
      title: 'Tide 测试通知',
      body: '后台推送已经打通，关掉页面也能收到消息。',
      url: '/',
      tag: 'tide-test',
      at: Date.now(),
    });
    if (r.ok) sent += 1; else failed += 1;
  }));
  json(ctx.res, 200, { sent, failed });
});

if (process.env.TEST_HOOKS === '1') {
  // 测试用：给当前登录用户写邮箱与验证状态（OAuth 合并、邮箱验证等场景）
  router.post('/api/_test/user-email', async (ctx) => {
    const user = needUser(ctx);
    const body = await readJson(ctx.req);
    const email = U.cleanText(body.email, 200).trim().toLowerCase();
    if (!email) throw new HttpError(400, '邮箱不能为空', 'bad_request');
    run('UPDATE users SET email = ?, email_verified_at = ? WHERE id = ?', email, body.verified === false ? null : Date.now(), user.id);
    json(ctx.res, 200, { ok: true, email });
  });

  // 测试用：把某条消息的 TTL 到期时间改到过去，模拟「已经到点」（不等待 60 秒）
  router.post('/api/_test/ttl-past', async (ctx) => {
    const user = needUser(ctx);
    const body = await readJson(ctx.req);
    const messageId = Number(body.messageId);
    const msg = repo.messageRow(messageId);
    if (!msg) throw new HttpError(404, '消息不存在', 'not_found');
    if (!repo.isMember(msg.room_id, user.id)) throw new HttpError(403, '无权操作', 'forbidden');
    run('UPDATE message_ttl SET expire_at = ? WHERE message_id = ?', Date.now() - 1000, messageId);
    json(ctx.res, 200, { ok: true, messageId });
  });

  // 测试用：立即跑一遍到期清扫（等价于进程启动后的补扫），并广播 message:burned
  router.post('/api/_test/burn-sweep', (ctx) => {
    needUser(ctx);
    const burned = repo.sweepBurns();
    for (const b of burned) hub?.publishMessageRemoval('message:burned', b.roomId, b.messageId, b.threadRoot);
    json(ctx.res, 200, { burned });
  });

  // 只在测试时注册：把消息的 created_at 改到过去，用来验证归档策略，生产环境不会出现
  router.post('/api/_test/backdate', async (ctx) => {
    needAdmin(ctx);
    const body = await readJson(ctx.req);
    const ids = (Array.isArray(body.ids) ? body.ids : []).map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0);
    const atMs = Number(body.atMs);
    if (!ids.length || !Number.isFinite(atMs)) throw new HttpError(400, '参数不对', 'bad_request');
    const ph = ids.map(() => '?').join(',');
    run(`UPDATE messages SET created_at = ? WHERE id IN (${ph})`, atMs, ...ids);
    const left = get(`SELECT COUNT(*) AS n FROM messages WHERE id IN (${ph})`, ...ids).n;
    json(ctx.res, 200, { updated: left, atMs });
  });
}

router.get('/api/search', (ctx) => {
  const user = needUser(ctx);
  rate('search', ctx);
  const q = (ctx.url.searchParams.get('q') || '').slice(0, 100);
  json(ctx.res, 200, { messages: repo.searchMessages(q, user.id, { ...parseSearchFilters(ctx), limit: ctx.url.searchParams.get('limit') }) });
});

/* --------------------------------- 投票 --------------------------------- */

router.post('/api/rooms/:id/polls', async (ctx) => {
  const room = repo.requireRoom(ctx.params.id);
  const user = requireMember(ctx, room);
  if (!repo.canPost(room, user)) throw new HttpError(403, '频道仅管理员可发言', 'channel_readonly');
  rate('message', ctx);
  const body = await readJson(ctx.req);
  const msg = repo.createPoll({
    roomId: room.id,
    userId: user.id,
    question: body.question,
    options: body.options,
    multiple: !!body.multiple,
  });
  const hydrated = repo.hydrateMessages([msg], user.id)[0];
  emitRoom(room.id, 'message:new', { message: hydrated, roomId: room.id });
  json(ctx.res, 201, { message: hydrated });
});

router.post('/api/messages/:id/vote', async (ctx) => {
  const user = needUser(ctx);
  const msg = repo.messageRow(Number(ctx.params.id));
  if (!msg) throw new HttpError(404, '消息不存在', 'not_found');
  const room = repo.requireRoom(msg.room_id);
  if (!repo.isMember(room.id, user.id)) throw new HttpError(403, '请先加入房间', 'not_member');
  const body = await readJson(ctx.req);
  repo.votePoll(msg.id, user.id, body.optionIdx);
  const hydrated = repo.hydrateMessages([repo.messageRow(msg.id)], user.id)[0];
  emitRoom(room.id, 'message:update', { message: hydrated });
  json(ctx.res, 200, { message: hydrated });
});

/* --------------------------------- 私信 --------------------------------- */

router.get('/api/dm', (ctx) => {
  const user = needUser(ctx);
  json(ctx.res, 200, { dms: repo.listDms(user.id) });
});

router.post('/api/dm/:userId', async (ctx) => {
  const user = needUser(ctx);
  const body = await readJson(ctx.req);
  const peerId = Number(ctx.params.userId);
  const wantSecret = !!body.secret;
  const existing = repo.findDm(user.id, peerId);
  // 先判定后落库：既有会话与请求类型不一致（普通↔秘密）双向拒绝，不在冲突时留下空白私信
  if (existing && !!existing.secret_chat !== wantSecret) {
    throw new HttpError(409, '会话类型不一致，需通过秘密会话开关切换', 'secret_mismatch');
  }
  const room = repo.openDm(user.id, peerId, { secret: wantSecret, ttlSeconds: body.ttlSeconds });
  json(ctx.res, 200, { room: repo.roomPublic(room, user.id) });
});

/* --------------------------------- 好友与群聊 --------------------------------- */

function friendPair(userId, peerId) {
  if (!Number.isSafeInteger(peerId) || peerId < 1 || userId === peerId) {
    throw new HttpError(400, '请选择其他用户', 'bad_peer');
  }
  return [Math.min(userId, peerId), Math.max(userId, peerId)];
}

function friendPeer(id) {
  return get('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL AND is_bot = 0', id);
}

function friendshipChanged(a, b) {
  for (const id of [a, b]) emitUser(id, 'friends:changed', {});
}

router.get('/api/friends', (ctx) => {
  const user = needUser(ctx);
  const edges = all(`SELECT f.requester_id, f.accepted_at,
    CASE WHEN f.low_id = ? THEN f.low_alias ELSE f.high_alias END AS my_alias,
    CASE WHEN f.low_id = ? THEN f.low_star ELSE f.high_star END AS my_star, u.*
    FROM friendships f JOIN users u ON u.id = CASE WHEN f.low_id = ? THEN f.high_id ELSE f.low_id END
    WHERE (f.low_id = ? OR f.high_id = ?) AND u.deleted_at IS NULL
    ORDER BY f.created_at DESC, u.id DESC`, user.id, user.id, user.id, user.id, user.id);
  json(ctx.res, 200, { contacts: edges.map(({requester_id, accepted_at, my_alias, my_star, ...peer}) => ({
    alias: my_alias, starred: Number(my_star) === 1,
    user: auth.publicUser(peer),
    status: accepted_at != null ? 'friend' : requester_id === user.id ? 'outgoing' : 'incoming',
  })) });
});

router.put('/api/friends/:userId/preferences', async ctx => {
  const user = needUser(ctx);
  const pair = friendPair(user.id, Number(ctx.params.userId));
  const body = await readJson(ctx.req);
  if (typeof body?.alias !== 'string' || body.alias.length > 32 || typeof body.starred !== 'boolean') {
    throw new HttpError(400, '备注名最多 32 个字符，请检查星标设置', 'bad_preferences');
  }
  const alias = U.cleanText(body.alias).replace(/\s+/g,' ').trim();
  const side = pair[0] === user.id ? 'low' : 'high';
  const result = run(`UPDATE friendships SET ${side}_alias = ?, ${side}_star = ?
    WHERE low_id = ? AND high_id = ? AND accepted_at IS NOT NULL`, alias, Number(body.starred), ...pair);
  if (!result.changes) throw new HttpError(409, '对方已不在好友列表', 'not_friend');
  emitUser(user.id, 'friends:changed', {});
  json(ctx.res, 200, { alias, starred:body.starred });
});

router.post('/api/friends/:userId/request', (ctx) => {
  const user = needUser(ctx), peerId = Number(ctx.params.userId), pair = friendPair(user.id, peerId);
  rate('friendRequest', ctx);
  if (!friendPeer(peerId)) throw new HttpError(404, '找不到可以添加的用户', 'not_found');
  const inserted = run(`INSERT INTO friendships (low_id, high_id, requester_id, created_at)
    VALUES (?, ?, ?, ?) ON CONFLICT (low_id, high_id) DO NOTHING`, ...pair, user.id, Date.now());
  if (inserted.changes) friendshipChanged(user.id, peerId);
  json(ctx.res, inserted.changes ? 201 : 200, { ok: true });
});

router.post('/api/friends/:userId/accept', (ctx) => {
  const user = needUser(ctx), peerId = Number(ctx.params.userId), pair = friendPair(user.id, peerId);
  if (!friendPeer(peerId)) throw new HttpError(404, '用户不存在', 'not_found');
  const updated = run(`UPDATE friendships SET accepted_at = ? WHERE low_id = ? AND high_id = ?
    AND requester_id = ? AND accepted_at IS NULL`, Date.now(), ...pair, peerId);
  if (!updated.changes) throw new HttpError(409, '这条好友申请已处理或不存在', 'no_pending_request');
  friendshipChanged(user.id, peerId);
  json(ctx.res, 200, { ok: true });
});

router.delete('/api/friends/:userId', (ctx) => {
  const user = needUser(ctx), peerId = Number(ctx.params.userId), pair = friendPair(user.id, peerId);
  const removed = run('DELETE FROM friendships WHERE low_id = ? AND high_id = ?', ...pair);
  if (removed.changes) friendshipChanged(user.id, peerId);
  json(ctx.res, 200, { ok: true });
});

function validateGroupFriends(user, memberIds, min) {
  if (!Array.isArray(memberIds) || memberIds.length < min || memberIds.length > 19 ||
      new Set(memberIds).size !== memberIds.length) {
    throw new HttpError(400, `请选择 ${min} 到 19 位不同的好友`, 'bad_members');
  }
  for (const id of memberIds) {
    const pair = friendPair(user.id, id);
    if (!friendPeer(id) || !get('SELECT 1 FROM friendships WHERE low_id = ? AND high_id = ? AND accepted_at IS NOT NULL', ...pair)) {
      throw new HttpError(409, '有成员已不在好友列表，请重新选择', 'not_friend');
    }
  }
}

router.post('/api/groups/:id/members', async (ctx) => {
  const user = needUser(ctx);
  const { memberIds } = await readJson(ctx.req);
  const { room, added } = tx(() => {
    const room = repo.requireRoom(ctx.params.id);
    requireMember(ctx, room);
    if (!isPrivateGroup(room) || !repo.canModerate(room, user)) {
      throw new HttpError(403, '仅群主和管理员可以邀请好友', 'forbidden');
    }
    validateGroupFriends(user, memberIds, 1);
    const added = memberIds.filter(id => !repo.isMember(room.id, id));
    if (added.some(id => repo.isBannedFromRoom(room.id, id))) {
      throw new HttpError(403, '所选好友中有人已被本群禁止加入', 'room_banned');
    }
    const count = get('SELECT COUNT(*) AS c FROM room_members WHERE room_id = ?', room.id).c;
    if (count + added.length > room.max_members) throw new HttpError(409, '剩余群名额不足', 'room_full');
    for (const id of added) repo.addMember(room.id, id);
    return { room: repo.requireRoom(room.id), added };
  });
  const result = repo.roomPublic(room, user.id);
  if (added.length) repo.audit(user.id, 'group.add', String(room.id), { memberIds: added }, ctx.ip);
  for (const id of added) {
    emitUser(id, 'room:joined', { room: repo.roomPublic(room, id), passive: true });
    emitRoom(room.id, 'member:join', { roomId: room.id, user: auth.publicUser(friendPeer(id)), members: result.memberCount });
  }
  json(ctx.res, 200, { room: result, added });
});

router.post('/api/groups', async (ctx) => {
  const user = needUser(ctx);
  rate('roomCreate', ctx);
  const { name, memberIds } = await readJson(ctx.req);
  const group = tx(() => {
    const owned = get('SELECT COUNT(*) AS c FROM rooms WHERE owner_id = ? AND is_dm = 0', user.id).c;
    if (owned >= config.maxRoomsPerUser) throw new HttpError(429, '创建的房间太多了', 'too_many_rooms');
    validateGroupFriends(user, memberIds, 2);
    const room = repo.createRoom({ ownerId: user.id, name, isPrivate: true, category: 'friend-group' });
    for (const id of memberIds) repo.addMember(room.id, id);
    return repo.requireRoom(room.id);
  });
  repo.audit(user.id, 'room.create', String(group.id), { name: group.name }, ctx.ip);
  for (const id of [user.id, ...memberIds]) emitUser(id, 'room:joined', { room: repo.roomPublic(group, id), passive: true });
  json(ctx.res, 201, { room: repo.roomPublic(group, user.id) });
});

/* --------------------------------- 用户 --------------------------------- */

// 只返回名片所需的字段。个人链接必须精确匹配，不能回退到同名昵称。
router.get('/api/directory', ctx => {
  needUser(ctx);
  const handle = ctx.url.searchParams.get('handle');
  const q = (handle ?? ctx.url.searchParams.get('q') ?? '').trim().replace(/^@/, '').slice(0, 64);
  if (!q) return json(ctx.res, 200, { users: [] });
  const fields = 'id, username, display_name, avatar_color, avatar_url, bio, status_text, is_bot, created_at';
  const base = 'SELECT ' + fields + ' FROM users WHERE deleted_at IS NULL AND is_guest = 0 AND ';
  const literal = q.replace(/[!%_]/g, '!$&') + '%';
  const rows = handle !== null
    ? all(base + 'lower(username) = lower(?) LIMIT 1', q)
    : all(base + `(lower(username) LIKE lower(?) ESCAPE '!' OR lower(display_name) LIKE lower(?) ESCAPE '!')
        ORDER BY CASE WHEN lower(username) = lower(?) THEN 0 WHEN lower(display_name) = lower(?) THEN 1
          WHEN lower(username) LIKE lower(?) ESCAPE '!' THEN 2 ELSE 3 END, id LIMIT 24`,
        '%' + literal, '%' + literal, q, q, literal);
  json(ctx.res, 200, { users: rows.map(r => ({
    id:r.id, username:r.username, displayName:r.display_name, avatarUrl:r.avatar_url, avatarColor:r.avatar_color,
    bio:r.bio || '', statusText:r.status_text || '', isBot:!!r.is_bot, createdAt:r.created_at,
  })) });
});

router.get('/api/users', (ctx) => {
  needUser(ctx);
  const q = (ctx.url.searchParams.get('q') || '').slice(0, 50);
  const rows = q
    ? all(
        `SELECT * FROM users WHERE deleted_at IS NULL AND (username LIKE ? OR display_name LIKE ?)
          ORDER BY last_seen_at DESC LIMIT 30`, `%${q}%`, `%${q}%`
      )
    : all('SELECT * FROM users WHERE deleted_at IS NULL ORDER BY last_seen_at DESC LIMIT 50');
  json(ctx.res, 200, { users: rows.map((r) => auth.publicUser(r)) });
});

router.get('/api/users/:id', (ctx) => {
  const user = needUser(ctx);
  const row = get('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', Number(ctx.params.id));
  if (!row) throw new HttpError(404, '用户不存在', 'not_found');
  const shared = all(
    `SELECT DISTINCT r.id FROM rooms r JOIN room_members a ON a.room_id = r.id AND a.user_id = ?
      JOIN room_members b ON b.room_id = r.id AND b.user_id = ? WHERE r.is_dm = 0`,
    user.id, row.id
  ).map((r) => r.id);
  json(ctx.res, 200, {
    user: auth.publicUser(row),
    sharedRooms: shared.map((id) => repo.roomRow(id)).filter(Boolean).map((r) => ({ id: r.id, name: r.name, slug: r.slug })),
    messageCount: get('SELECT COUNT(*) AS c FROM messages WHERE user_id = ? AND deleted_at IS NULL', row.id).c,
  });
});

/* --------------------------------- 文件 --------------------------------- */

const ALLOWED_MIME = /^(image\/(png|jpe?g|gif|webp|svg\+xml)|audio\/(mpeg|ogg|wav|webm)|video\/(mp4|webm|quicktime)|text\/plain|application\/(pdf|zip|json|javascript|x-zip-compressed)|application\/vnd\.openxmlformats-officedocument\..+)$/i;

router.post('/api/upload', async (ctx) => {
  const user = needUser(ctx);
  rate('upload', ctx);
  const ctype = ctx.req.headers['content-type'] || '';
  const reject = (message, code, meta = {}) => {
    auditLimited(ctx, 'upload.reject', code, meta, { category: 'security', level: 'warn' }, 10000);
    return new HttpError(code === 'too_large' ? 413 : 400, message, code);
  };
  if (!/^multipart\/form-data/i.test(ctype)) throw reject('需要 multipart/form-data', 'bad_content_type');
  const parsed = await parseMultipart(ctx.req, { maxSize: config.maxUpload }).catch((e) => {
    throw reject(e.message || '上传解析失败', e.code || 'bad_upload', { size: String(ctx.req.headers['content-length'] || '') });
  });
  if (!parsed.files.length) throw reject('没有收到文件', 'no_file');
  const uploaded = [];
  for (const file of parsed.files) {
    if (file.data.length === 0) throw reject('文件为空', 'empty_file', { name: file.filename });
    if (file.data.length > config.maxUpload) throw reject('文件过大', 'too_large', { bytes: file.data.length });
    const mime = file.mime || 'application/octet-stream';
    const verdict = filecheck.inspect(file.data, { filename: file.filename, declaredMime: mime });
    if (!verdict.ok) {
      const err = reject(`文件未通过安全检查：${verdict.reason}`, 'unsafe_file', {
        name: String(file.filename || '').slice(0, 80), threats: verdict.threats,
      });
      err.details = { threats: verdict.threats };
      throw err;
    }
    const safeMime = verdict.detectedMime || 'application/octet-stream';
    const id = U.shortId(20);
    const ext = path.extname(file.filename).slice(0, 12).replace(/[^.a-zA-Z0-9]/g, '');
    const storedName = `${id}${ext}`;
    metrics.inc('uploads_total', '上传文件数');
    const dest = path.join(config.uploadDir, storedName);
    fs.writeFileSync(dest, file.data, { mode: 0o644 });
    run(
      'INSERT INTO attachments (id, user_id, filename, stored_name, mime, size, created_at, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id, user.id, file.filename.slice(0, 200), storedName, safeMime, file.data.length, Date.now(), uploads.sha256(file.data)
    );
    uploaded.push({ id, filename: file.filename, mime: safeMime, size: file.data.length, url: `/api/files/${id}` });
  }
  const first = uploaded[0];
  json(ctx.res, 201, { ...first, attachments: uploaded, count: uploaded.length });
});

router.post('/api/uploads/init', async (ctx) => {
  const user = needUser(ctx);
  rate('upload', ctx);
  const body = await readJson(ctx.req);
  json(ctx.res, 200, uploads.init(user, body));
});

router.put('/api/uploads/:id/chunk', async (ctx) => {
  const user = needUser(ctx);
  rate('upload', ctx);
  const index = ctx.url.searchParams.get('index');
  const chunkHash = ctx.req.headers['x-chunk-sha256'] || '';
  const buf = await readBody(ctx.req, uploads.MAX_CHUNK + 1024);
  let result;
  try {
    result = uploads.putChunk(user, ctx.params.id, index, buf, chunkHash);
  } catch (e) {
    auditLimited(ctx, 'upload.reject', e.code || 'chunk_failed', { upload: String(ctx.params.id).slice(0, 40) },
      { category: 'security', level: 'warn' }, 10000);
    throw e;
  }
  json(ctx.res, 200, result);
});

router.get('/api/uploads/:id', (ctx) => {
  const user = needUser(ctx);
  json(ctx.res, 200, uploads.status(user, ctx.params.id));
});

router.post('/api/uploads/:id/complete', async (ctx) => {
  const user = needUser(ctx);
  const body = await readJson(ctx.req).catch(() => ({}));
  const att = uploads.complete(user, ctx.params.id, body);
  metrics.inc('uploads_total', '上传文件数');
  json(ctx.res, 201, att);
});

router.delete('/api/uploads/:id', (ctx) => {
  const user = needUser(ctx);
  json(ctx.res, 200, uploads.abort(user, ctx.params.id));
});

/** 客户端生成好的缩略图（摄像头/画布裁剪），只接受位图，限 512KB */
router.put('/api/attachments/:id/thumb', async (ctx) => {
  const user = needUser(ctx);
  const att = get('SELECT * FROM attachments WHERE id = ?', ctx.params.id);
  if (!att) throw new HttpError(404, '附件不存在', 'not_found');
  if (att.user_id !== user.id) throw new HttpError(403, '只能给自己的附件加缩略图', 'forbidden');
  const buf = await readBody(ctx.req, 512 * 1024);
  const verdict = filecheck.inspect(buf, { filename: 'thumb.jpg', declaredMime: ctx.req.headers['content-type'] || 'image/jpeg' });
  if (!verdict.ok || !/^image\/(png|jpeg|webp)$/.test(verdict.detectedMime)) {
    throw new HttpError(400, '缩略图必须是 png/jpeg/webp 位图', 'bad_thumb');
  }
  const name = `${att.id}.thumb${verdict.detectedMime === 'image/png' ? '.png' : verdict.detectedMime === 'image/webp' ? '.webp' : '.jpg'}`;
  fs.writeFileSync(path.join(config.uploadDir, name), buf, { mode: 0o644 });
  run('UPDATE attachments SET thumb_name = ? WHERE id = ?', name, att.id);
  json(ctx.res, 200, { ok: true, thumbUrl: `/api/files/${att.id}/thumb` });
});

router.get('/api/files/:id/thumb', (ctx) => {
  const att = get('SELECT * FROM attachments WHERE id = ?', ctx.params.id);
  if (!att || !att.thumb_name) throw new HttpError(404, '缩略图不存在', 'not_found');
  const full = path.join(config.uploadDir, att.thumb_name);
  if (!fs.existsSync(full)) throw new HttpError(410, '缩略图已被删除', 'gone');
  const stat = fs.statSync(full);
  ctx.res.writeHead(200, {
    'Content-Type': att.thumb_name.endsWith('.png') ? 'image/png' : att.thumb_name.endsWith('.webp') ? 'image/webp' : 'image/jpeg',
    'Content-Length': stat.size,
    'Cache-Control': 'public, max-age=604800',
    'X-Content-Type-Options': 'nosniff',
  });
  fs.createReadStream(full).pipe(ctx.res);
});

router.get('/api/files/:id', (ctx) => {
  const att = get('SELECT * FROM attachments WHERE id = ?', ctx.params.id);
  if (!att) throw new HttpError(404, '文件不存在', 'not_found');
  const full = path.join(config.uploadDir, att.stored_name);
  if (!fs.existsSync(full)) throw new HttpError(410, '文件已被删除', 'gone');
  const stat = fs.statSync(full);
  const inline = /^(image\/|audio\/|video\/|text\/plain)/.test(att.mime);
  const isSvg = att.mime === 'image/svg+xml';
  const headers = {
    'Content-Type': att.mime,
    'Content-Length': stat.size,
    'Cache-Control': 'public, max-age=86400',
    'Content-Disposition': `${inline && !isSvg ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(att.filename)}`,
    'X-Content-Type-Options': 'nosniff',
  };
  if (isSvg) headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'";
  if (ctx.req.method === 'HEAD') { ctx.res.writeHead(200, headers); ctx.res.end(); return; }
  ctx.res.writeHead(200, headers);
  fs.createReadStream(full).pipe(ctx.res);
});

/* --------------------------------- 管理 --------------------------------- */

router.get('/api/admin/stats', (ctx) => {
  needAdmin(ctx);
  json(ctx.res, 200, repo.stats());
});

router.get('/api/admin/users', (ctx) => {
  needAdmin(ctx);
  const query = ctx.url.searchParams;
  const q = (query.get('q') || '').trim().slice(0, 50).toLowerCase();
  const type = query.get('type') || 'all';
  const before = query.has('before') ? Number(query.get('before')) : null;
  const limit = U.clampInt(query.get('limit'), 1, 100, 100);
  const conditions = ['u.deleted_at IS NULL'];
  const args = [];
  if (!['all', 'admin', 'member', 'guest', 'bot', 'banned'].includes(type) ||
      (before !== null && (!Number.isSafeInteger(before) || before <= 0))) {
    throw new HttpError(400, '筛选条件无效', 'bad_user_filter');
  }
  if (q) {
    const literal = '%' + q.replace(/[!%_]/g, c => '!' + c) + '%';
    conditions.push("(LOWER(u.username) LIKE ? ESCAPE '!' OR LOWER(u.display_name) LIKE ? ESCAPE '!')");
    args.push(literal,literal);
  }
  if (before !== null) { conditions.push('u.id < ?'); args.push(before); }
  if (type === 'admin') conditions.push("u.role = 'admin'");
  if (type === 'member') conditions.push("u.role = 'user' AND u.is_bot = 0 AND u.is_guest = 0");
  if (type === 'guest') conditions.push('u.is_guest = 1');
  if (type === 'bot') conditions.push('u.is_bot = 1');
  if (type === 'banned') { conditions.push('u.banned_until > ?'); args.push(Date.now()); }
  const found = all(
    `SELECT u.id, u.username, u.display_name, u.role, u.is_bot, u.is_guest, u.created_at, u.banned_until, u.ban_reason,
      u.avatar_color, u.avatar_url, u.bio, u.status_text, u.presence, u.presence_visibility, u.share_typing, u.pub_key, u.key_ver, u.theme, u.last_seen_at,
      EXISTS (SELECT 1 FROM user_totp t WHERE t.user_id = u.id AND t.enabled_at IS NOT NULL) AS totp_enabled
      FROM users u WHERE ${conditions.join(' AND ')} ORDER BY u.id DESC LIMIT ?`, ...args, limit + 1
  );
  const rows = found.slice(0,limit);
  json(ctx.res, 200, {
    users: rows.map(r => ({ ...auth.publicUser(r, { admin:true }), totpEnabled:!!r.totp_enabled })),
    nextBefore: found.length > limit ? rows.at(-1).id : null,
  });
});

router.post('/api/admin/users/:id/ban', async (ctx) => {
  const admin = needAdmin(ctx);
  const body = await readJson(ctx.req).catch(() => ({}));
  const targetId = Number(ctx.params.id);
  if (targetId === admin.id) throw new HttpError(400, '不能封禁自己', 'bad_target');
  const hours = U.clampInt(body.hours, 0, 24 * 365, 24);
  const until = body.permanent ? null : Date.now() + hours * 3600000;
  run('UPDATE users SET banned_until = ?, ban_reason = ? WHERE id = ?',
    body.permanent ? Number.MAX_SAFE_INTEGER : until, U.cleanText(body.reason, 200), targetId);
  run('DELETE FROM sessions WHERE user_id = ?', targetId);
  if (hub) {
    hub.disconnectUser(targetId, '你已被管理员封禁');
    hub.broadcastGlobal({ type: 'user:update', user: { id: targetId, presence: 'offline', banned: true } });
  }
  repo.audit(admin.id, 'admin.ban', String(targetId), { hours, reason: body.reason }, ctx.ip);
  json(ctx.res, 200, { ok: true });
});

router.post('/api/admin/users/:id/unban', (ctx) => {
  const admin = needAdmin(ctx);
  const targetId = Number(ctx.params.id);
  run('UPDATE users SET banned_until = NULL, ban_reason = NULL WHERE id = ?', targetId);
  repo.audit(admin.id, 'admin.unban', String(targetId), {}, ctx.ip);
  json(ctx.res, 200, { ok: true });
});

router.post('/api/admin/users/:id/role', async (ctx) => {
  const admin = needAdmin(ctx);
  const role = (await readJson(ctx.req))?.role;
  const targetId = Number(ctx.params.id);
  if (!['admin','user'].includes(role) || !Number.isSafeInteger(targetId) || targetId <= 0) {
    throw new HttpError(400, '角色或目标账号无效', 'bad_role');
  }
  if (targetId === admin.id) throw new HttpError(400, '不能修改自己的管理员角色', 'bad_target');
  const changed = tx(() => {
    const accounts = all(
      'SELECT id, role, is_bot, is_guest, banned_until FROM users WHERE id IN (?, ?) AND deleted_at IS NULL ORDER BY id' +
      (usePg ? ' FOR UPDATE' : ''), admin.id, targetId
    );
    const operator = accounts.find(r => r.id === admin.id);
    if (!operator || operator.role !== 'admin' || auth.isBanned(operator)) throw new HttpError(403, '管理员权限已变化', 'forbidden');
    const target = accounts.find(r => r.id === targetId);
    if (!target) throw new HttpError(404, '找不到该用户', 'user_not_found');
    if (role === 'admin' && (target.is_bot || target.is_guest || auth.isBanned(target))) {
      throw new HttpError(400, '机器人、游客和封禁中的用户不能成为管理员', 'bad_target');
    }
    if (target.role === role) return false;
    run('UPDATE users SET role = ? WHERE id = ?', role, targetId);
    run('DELETE FROM sessions WHERE user_id = ?', targetId);
    repo.audit(admin.id, 'admin.role', String(targetId), { role, previousRole:target.role }, ctx.ip, { level:'warn' });
    return true;
  });
  if (changed && hub) hub.disconnectUser(targetId, '账号权限已变化，请重新登录');
  json(ctx.res, 200, { ok: true, role, changed });
});

router.post('/api/admin/users/:id/totp-reset', (ctx) => {
  const admin = needAdmin(ctx);
  const targetId = Number(ctx.params.id);
  if (!totp.adminReset(targetId)) throw new HttpError(404, '该用户没有开启两步验证', 'totp_not_enabled');
  repo.audit(admin.id, 'admin.totp_reset', String(targetId), {}, ctx.ip,
    { category: 'admin', level: 'alert' });
  json(ctx.res, 200, { ok: true });
});

router.get('/api/admin/backup/status', (ctx) => {
  needAdmin(ctx);
  json(ctx.res, 200, backup.status());
});

router.post('/api/admin/backup/run', async (ctx) => {
  needAdmin(ctx);
  const body = await readJson(ctx.req).catch(() => ({}));
  const result = backup.run('manual', { publishNow: body.publish !== false });
  repo.audit(ctx.user.id, 'backup.run', 'system', {
    ok: !!result.ok, bytes: result.bytes || 0, bridge: result.publish && result.publish.bridge,
  }, ctx.ip);
  json(ctx.res, result.ok ? 200 : 500, { ...result, status: backup.status() });
});

router.get('/api/admin/archive/status', (ctx) => {
  needAdmin(ctx);
  json(ctx.res, 200, archive.status());
});

router.post('/api/admin/archive/run', async (ctx) => {
  needAdmin(ctx);
  const body = await readJson(ctx.req).catch(() => ({}));
  const beforeDays = body.beforeDays != null ? Number(body.beforeDays) : null;
  const beforeMs = beforeDays != null ? Date.now() - Math.max(0, beforeDays) * 86400000 : null;
  const result = archive.runArchive({
    beforeMs,
    batch: body.batch,
    dryRun: !!body.dryRun,
    maxBatches: Math.max(1, Math.min(200, Number(body.maxBatches) || 50)),
  });
  repo.audit(ctx.user.id, 'archive.run', 'messages', { moved: result.moved, cutoff: result.cutoff }, ctx.ip);
  json(ctx.res, 200, { ...result, status: archive.status() });
});

const AUDIT_CATEGORIES = ['auth', 'content', 'admin', 'data', 'security', 'general'];
const AUDIT_LEVELS = ['info', 'warn', 'alert'];

function auditFilters(ctx) {
  const q = ctx.url.searchParams;
  const where = [];
  const params = [];
  const clean = (v) => String(v || '').trim().slice(0, 80);
  // LIKE 里的通配符要转义，否则用户输入的 % 会把整张表扫出来
  const like = (v) => `%${String(v || '').replace(/[\\%_]/g, (c) => '\\' + c)}%`;
  const category = clean(q.get('category'));
  if (category) {
    if (!AUDIT_CATEGORIES.includes(category)) throw new HttpError(400, '未知的审计分类', 'bad_category');
    where.push('category = ?'); params.push(category);
  }
  const level = clean(q.get('level'));
  if (level) {
    if (!AUDIT_LEVELS.includes(level)) throw new HttpError(400, '未知的审计级别', 'bad_level');
    where.push('level = ?'); params.push(level);
  }
  const action = clean(q.get('action'));
  if (action) { where.push("action LIKE ? ESCAPE '\\'"); params.push(like(action)); }
  const actor = clean(q.get('actor'));
  if (actor) {
    if (/^\d+$/.test(actor)) { where.push('actor_id = ?'); params.push(Number(actor)); }
    else { where.push("actor_id IN (SELECT id FROM users WHERE username LIKE ? ESCAPE '\\')"); params.push(like(actor)); }
  }
  const text = clean(q.get('q'));
  if (text) {
    where.push("(action LIKE ? ESCAPE '\\' OR target LIKE ? ESCAPE '\\' OR meta LIKE ? ESCAPE '\\' OR ip LIKE ? ESCAPE '\\')");
    params.push(like(text), like(text), like(text), like(text));
  }
  const since = Number(q.get('since'));
  if (Number.isFinite(since) && since > 0) { where.push('created_at >= ?'); params.push(since); }
  const until = Number(q.get('until'));
  if (Number.isFinite(until) && until > 0) { where.push('created_at <= ?'); params.push(until); }
  return { where: where.length ? ` WHERE ${where.join(' AND ')}` : '', params };
}

function readAudit(ctx, { limitCap = config.audit.maxPageSize, defaultLimit = 50 } = {}) {
  const { where, params } = auditFilters(ctx);
  const limit = U.clampInt(ctx.url.searchParams.get('limit'), 1, limitCap, defaultLimit);
  const offset = U.clampInt(ctx.url.searchParams.get('offset'), 0, 1e9, 0);
  const total = get(`SELECT COUNT(*) AS n FROM audit_log${where}`, ...params).n;
  const rows = all(`SELECT * FROM audit_log${where} ORDER BY id DESC LIMIT ? OFFSET ?`, ...params, limit, offset);
  const entries = rows.map((r) => {
    let meta = {};
    try { meta = JSON.parse(r.meta || '{}'); } catch { meta = {}; }
    return { ...r, meta };
  });
  return { entries, total, limit, offset, hasMore: offset + entries.length < total };
}

router.get('/api/admin/audit', (ctx) => {
  needAdmin(ctx);
  const result = readAudit(ctx);
  json(ctx.res, 200, {
    ...result,
    categories: AUDIT_CATEGORIES,
    levels: AUDIT_LEVELS,
  });
});

router.get('/api/admin/audit.csv', (ctx) => {
  const admin = needAdmin(ctx);
  const { entries, total } = readAudit(ctx, { limitCap: 5000, defaultLimit: 5000 });
  const esc = (v) => {
    let text = String(v == null ? '' : v);
    // Excel 公式注入：用户可控的目标/元数据以 = + - @ 开头时先加单引号
    if (/^[=+\-@]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  };
  const lines = ['id,time,category,level,actor_id,action,target,ip,ua,meta'];
  for (const row of entries) {
    lines.push([
      row.id, new Date(row.created_at).toISOString(), row.category, row.level,
      row.actor_id == null ? '' : row.actor_id, row.action, row.target, row.ip, row.ua,
      JSON.stringify(row.meta || {}),
    ].map(esc).join(','));
  }
  auditCtx(ctx, 'admin.audit.export', `${entries.length}/${total}`, { filters: ctx.url.search.slice(0, 300) }, { category: 'admin' });
  const body = Buffer.concat([Buffer.from('\ufeff'), Buffer.from(lines.join('\r\n'))]);
  const name = `tide-audit-${new Date().toISOString().slice(0, 10)}.csv`;
  ctx.res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${name}"`,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  ctx.res.end(body);
});

router.post('/api/admin/audit/purge', async (ctx) => {
  const admin = needAdmin(ctx);
  const body = await readJson(ctx.req).catch(() => ({}));
  let before = Number(body.before);
  if (!Number.isFinite(before) || before <= 0) {
    const days = Number(body.beforeDays);
    if (!Number.isFinite(days) || days < 0) throw new HttpError(400, '需要 before 或 beforeDays', 'bad_request');
    before = Date.now() - days * 86400000;
  }
  const deleted = repo.purgeAudit(before);
  auditCtx(ctx, 'admin.audit.purge', String(deleted), { before }, { category: 'admin', level: 'warn', actorId: admin.id });
  json(ctx.res, 200, { ok: true, deleted, before });
});

router.post('/api/admin/broadcast', async (ctx) => {
  const admin = needAdmin(ctx);
  const body = await readJson(ctx.req);
  const text = U.cleanText(body.text, 500).trim();
  if (!text) throw new HttpError(400, '内容不能为空', 'empty');
  if (hub) hub.broadcastGlobal({ type: 'broadcast', text, from: admin.display_name, at: Date.now() });
  json(ctx.res, 200, { ok: true, recipients: hub ? hub.onlineCount() : 0 });
});

/* --------------------------------- 分发 --------------------------------- */

async function handle(ctx) {
  const match = router.match(ctx.req.method, ctx.url.pathname);
  if (!match) return false;
  if (match.methodNotAllowed) throw new HttpError(405, '方法不允许', 'method_not_allowed');
  await match.handler({ ...ctx, params: match.params });
  return true;
}

module.exports = { handle, setHub, router };
