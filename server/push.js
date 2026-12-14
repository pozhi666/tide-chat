'use strict';
/* Web Push（RFC 8030 / 8291 / 8292）
   服务端自己实现，不引第三方库：
   - VAPID：ES256 签 JWT，密钥首次启动生成并持久化到 data/push-vapid.json
   - 载荷加密：P-256 ECDH + HKDF-SHA256 + AES-128-GCM（aes128gcm 记录格式）
   - 订阅落库；推送失败按 404/410 立即清理，其它错误累计 5 次后停用
   推送只能证明「请求发出去了」，用户是否看到由系统通知中心决定，这里不假装送达。 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const config = require('./config');
const { all, get, run } = require('./db');
const metrics = require('./metrics');
const { shouldNotify } = require('./notify-gate');

const MAX_FAILS = 5;
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (str) => Buffer.from(String(str || ''), 'base64url');

/* ------------------------------- VAPID ------------------------------- */

function loadVapid() {
  const { publicKey, privateKey } = config.push;
  if (publicKey && privateKey) {
    try {
      return normalizeVapid(publicKey, privateKey);
    } catch (e) {
      console.warn('[push] PUSH_VAPID_* 配置无效，回退到本地密钥：', e.message);
    }
  }
  const file = path.join(config.dataDir, 'push-vapid.json');
  try {
    if (fs.existsSync(file)) {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved.publicKey && saved.privateKey) return normalizeVapid(saved.publicKey, saved.privateKey);
    }
  } catch { /* 损坏就重新生成 */ }
  const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = pair.privateKey.export({ format: 'jwk' });
  const pub = Buffer.concat([Buffer.from([4]), fromB64u(jwk.x), fromB64u(jwk.y)]);
  const data = { publicKey: b64u(pub), privateKey: jwk.d, createdAt: Date.now() };
  try { fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 }); } catch { /* ignore */ }
  return normalizeVapid(data.publicKey, data.privateKey);
}

function normalizeVapid(publicKey, privateKey) {
  const pub = fromB64u(publicKey);
  const priv = fromB64u(privateKey);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('公钥必须是 65 字节的未压缩 P-256 点');
  if (priv.length !== 32) throw new Error('私钥必须是 32 字节');
  const key = crypto.createPrivateKey({
    key: {
      kty: 'EC', crv: 'P-256',
      x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)),
      d: b64u(priv),
    },
    format: 'jwk',
  });
  return { publicKey: b64u(pub), privateKey: b64u(priv), key };
}

let vapidCache = null;
function vapid() {
  if (!vapidCache) vapidCache = loadVapid();
  return vapidCache;
}

function publicKey() { return vapid().publicKey; }

/** 签 VAPID JWT：aud 是推送服务的 origin，exp 最多 24 小时后 */
function signVapid(endpoint, ttlSec = 12 * 3600) {
  const url = new URL(endpoint);
  const header = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = b64u(JSON.stringify({
    aud: url.origin,
    exp: Math.floor(Date.now() / 1000) + ttlSec,
    sub: config.push.subject || 'mailto:admin@tide.local',
  }));
  const input = `${header}.${payload}`;
  // JOSE 要求 r||s 的裸签名，Node 默认是 DER
  const sig = crypto.sign('sha256', Buffer.from(input), { key: vapid().key, dsaEncoding: 'ieee-p1363' });
  return `${input}.${b64u(sig)}`;
}

/* ------------------------------ 载荷加密 ------------------------------ */

function hkdf(ikm, salt, info, len) {
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));
}

/** aes128gcm：salt(16) | rs(4) | idlen(1) | keyid(65) | ciphertext+tag */
function encryptPayload(subscription, plaintext) {
  const uaPublic = fromB64u(subscription.p256dh);
  const authSecret = fromB64u(subscription.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('订阅公钥无效');
  if (authSecret.length < 16) throw new Error('订阅 auth 密钥无效');

  const eph = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = eph.publicKey.export({ format: 'jwk' });
  const asPublic = Buffer.concat([Buffer.from([4]), fromB64u(jwk.x), fromB64u(jwk.y)]);
  const uaKey = crypto.createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: b64u(uaPublic.subarray(1, 33)), y: b64u(uaPublic.subarray(33, 65)) },
    format: 'jwk',
  });
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: uaKey });

  const prk = hkdf(shared, authSecret, Buffer.concat([Buffer.from('WebPush: info\x00'), uaPublic, asPublic]), 32);
  const salt = crypto.randomBytes(16);
  const cek = hkdf(prk, salt, Buffer.from('Content-Encoding: aes128gcm\x00'), 16);
  const nonce = hkdf(prk, salt, Buffer.from('Content-Encoding: nonce\x00'), 12);

  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  // 0x02 是最后一条记录的 padding 分隔符
  const ciphertext = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);

  // 记录头：salt(16) + rs(4) + idlen(1) + keyid(65)
  const head = Buffer.alloc(21 + asPublic.length);
  salt.copy(head, 0);
  head.writeUInt32BE(4096, 16);
  head.writeUInt8(asPublic.length, 20);
  asPublic.copy(head, 21);
  return Buffer.concat([head, ciphertext]);
}

/* ------------------------------ 订阅存储 ------------------------------ */

function isPrivateHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (!net.isIP(h)) return false;
  if (h === '::1' || h === '::') return true;
  if (h.startsWith('127.') || h.startsWith('10.') || h.startsWith('192.168.') || h.startsWith('169.254.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(h) || h.startsWith('fe80:')) return true;
  return false;
}

function normalizeEndpoint(input) {
  let url;
  try { url = new URL(String(input || '')); } catch { throw Object.assign(new Error('推送地址无效'), { code: 'bad_endpoint' }); }
  if (url.username || url.password) throw Object.assign(new Error('推送地址不能带账号密码'), { code: 'bad_endpoint' });
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === '::1';
  // 公网推送服务一律 HTTPS；HTTP 只给本机开发用（PUSH_ALLOW_HTTP=1）
  if (url.protocol === 'http:' && !(config.push.allowHttp && local)) {
    throw Object.assign(new Error('推送地址必须是 HTTPS'), { code: 'bad_endpoint' });
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw Object.assign(new Error('推送地址必须是 HTTPS'), { code: 'bad_endpoint' });
  }
  // 防止把推送接口当 SSRF 跳板：内网地址 / IP 字面量默认不收
  if (isPrivateHost(url.hostname) && !(config.push.allowHttp && local)) {
    throw Object.assign(new Error('推送地址不能指向内网'), { code: 'bad_endpoint' });
  }
  if (url.href.length > 2048) throw Object.assign(new Error('推送地址太长'), { code: 'bad_endpoint' });
  return url.href;
}

function validateKeys({ p256dh, auth }) {
  const pub = fromB64u(p256dh);
  const sec = fromB64u(auth);
  if (pub.length !== 65 || pub[0] !== 4) throw Object.assign(new Error('p256dh 必须是 65 字节的 P-256 公钥'), { code: 'bad_keys' });
  if (sec.length < 16 || sec.length > 64) throw Object.assign(new Error('auth 密钥长度不对'), { code: 'bad_keys' });
}

function countSubs(userId) {
  return get('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?', userId).n;
}

function subscribe(userId, { endpoint, p256dh, auth, mode = 'mentions', ua = '' }) {
  const url = normalizeEndpoint(endpoint);
  validateKeys({ p256dh, auth });
  const cleanMode = mode === 'all' ? 'all' : 'mentions';
  const now = Date.now();
  const existing = get('SELECT id, user_id FROM push_subscriptions WHERE endpoint = ?', url);
  if (existing && existing.user_id !== userId) {
    // 同一个浏览器换了账号：直接改归属，避免旧账号继续收推送
    run('UPDATE push_subscriptions SET user_id = ?, p256dh = ?, auth = ?, mode = ?, ua = ?, enabled = 1, fail_count = 0, updated_at = ? WHERE id = ?',
      userId, String(p256dh), String(auth), cleanMode, String(ua).slice(0, 200), now, existing.id);
    return { id: existing.id, mode: cleanMode, updated: true };
  }
  if (!existing && countSubs(userId) >= config.push.maxSubsPerUser) {
    throw Object.assign(new Error(`每台账号最多绑定 ${config.push.maxSubsPerUser} 个推送设备`), { code: 'too_many_subscriptions' });
  }
  if (existing) {
    run('UPDATE push_subscriptions SET p256dh = ?, auth = ?, mode = ?, ua = ?, enabled = 1, fail_count = 0, updated_at = ? WHERE id = ?',
      String(p256dh), String(auth), cleanMode, String(ua).slice(0, 200), now, existing.id);
    return { id: existing.id, mode: cleanMode, updated: true };
  }
  const res = run(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, mode, ua, enabled, fail_count, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`,
    userId, url, String(p256dh), String(auth), cleanMode, String(ua).slice(0, 200), now, now
  );
  return { id: Number(res.lastInsertRowid), mode: cleanMode, created: true };
}

function unsubscribe(userId, endpoint) {
  let url;
  try { url = normalizeEndpoint(endpoint); } catch { url = String(endpoint || ''); }
  const res = run('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?', userId, url);
  return res.changes > 0;
}

function unsubscribeById(userId, id) {
  const res = run('DELETE FROM push_subscriptions WHERE user_id = ? AND id = ?', userId, Number(id));
  return res.changes > 0;
}

function listForUser(userId) {
  return all('SELECT id, endpoint, mode, ua, enabled, fail_count, created_at, updated_at, last_ok_at FROM push_subscriptions WHERE user_id = ? ORDER BY id', userId)
    .map((s) => ({
      id: s.id,
      endpoint: maskEndpoint(s.endpoint),
      mode: s.mode,
      ua: s.ua,
      enabled: !!s.enabled,
      failCount: s.fail_count,
      createdAt: s.created_at,
      updatedAt: s.updated_at,
      lastOkAt: s.last_ok_at,
    }));
}

function maskEndpoint(endpoint) {
  try {
    const u = new URL(endpoint);
    const tail = u.pathname.split('/').filter(Boolean).pop() || '';
    return `${u.origin}/…/${tail.slice(-6)}`;
  } catch { return 'invalid'; }
}

function recordResult(id, { ok, gone = false, error = '' }) {
  if (ok) {
    run('UPDATE push_subscriptions SET fail_count = 0, last_ok_at = ?, last_error = \'\', updated_at = ? WHERE id = ?', Date.now(), Date.now(), id);
    return;
  }
  if (gone) {
    run('DELETE FROM push_subscriptions WHERE id = ?', id);
    return;
  }
  const row = get('SELECT fail_count FROM push_subscriptions WHERE id = ?', id);
  if (!row) return;
  const fails = Number(row.fail_count) + 1;
  run('UPDATE push_subscriptions SET fail_count = ?, last_error = ?, enabled = ?, updated_at = ? WHERE id = ?',
    fails, String(error).slice(0, 300), fails >= MAX_FAILS ? 0 : 1, Date.now(), id);
}

/* ------------------------------- 发送 ------------------------------- */

async function sendOne(subscription, payload, { ttl, urgency = 'normal', topic } = {}) {
  const body = encryptPayload(subscription, Buffer.from(JSON.stringify(payload)));
  const headers = {
    TTL: String(ttl ?? config.push.ttl),
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    Urgency: urgency,
    Authorization: `vapid t=${signVapid(subscription.endpoint)}, k=${publicKey()}`,
  };
  if (topic) headers.Topic = String(topic).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
  let res;
  try {
    res = await fetch(subscription.endpoint, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual', // 不跟随重定向，避免公网 endpoint 302 到内网造成 SSRF
      signal: AbortSignal.timeout(config.push.timeoutMs),
    });
  } catch (e) {
    const timeout = e.name === 'TimeoutError' || e.name === 'AbortError';
    return { ok: false, error: timeout ? 'push_timeout' : `push_unreachable: ${e.message}` };
  }
  // 推送服务成功一般是 201；200/202 也当成功
  if (res.status >= 200 && res.status < 300) {
    await res.arrayBuffer().catch(() => {});
    return { ok: true, status: res.status };
  }
  await res.arrayBuffer().catch(() => {});
  if (res.status === 404 || res.status === 410) return { ok: false, gone: true, status: res.status, error: 'subscription_gone' };
  return { ok: false, status: res.status, error: `push_http_${res.status}` };
}

/** 单条推送（测试接口/运维手动触发） */
async function sendToSubscription(subscription, payload, opts) {
  const result = await sendOne(subscription, payload, opts);
  recordResult(subscription.id, result);
  metrics.inc(result.ok ? 'push_sent_total' : 'push_failed_total', result.ok ? 'Web Push 发送成功' : 'Web Push 发送失败');
  return result;
}

/* ---------------------------- 消息触发推送 ---------------------------- */

function previewOf(message) {
  const room = get('SELECT * FROM rooms WHERE id = ?', message.room_id) || {};
  const kind = message.kind || 'text';
  if (kind === 'sticker') return '[贴纸]';
  if (kind === 'voice') {
    const meta = safeJson(message.meta);
    const sec = Math.max(1, Math.round(Number(meta.durationMs || 0) / 1000));
    return `[语音] ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  }
  if (kind === 'file') {
    const att = message.attachment_id ? get('SELECT name, mime FROM attachments WHERE id = ?', message.attachment_id) : null;
    return att ? `[文件] ${att.name}` : '[文件]';
  }
  if (message.deleted_at) return '[消息已撤回]';
  return String(message.body || '').replace(/\s+/g, ' ').slice(0, 120);
}

function safeJson(text) {
  try { return JSON.parse(text || '{}'); } catch { return {}; }
}

function mentioned(body, user) {
  const text = String(body || '').toLowerCase();
  const names = [user.username, user.display_name].filter(Boolean).map((n) => String(n).toLowerCase());
  return names.some((n) => text.includes(`@${n}`));
}

/** 收集应该收到这条消息推送的订阅（不含发送者本人） */
function recipientsFor(message) {
  const room = get('SELECT * FROM rooms WHERE id = ?', message.room_id);
  if (!room) return { room, subscriptions: [] };
  const sender = get('SELECT id, username, display_name FROM users WHERE id = ?', message.user_id) || {};
  const rows = all(
    `SELECT ps.*, u.username, u.display_name, mem.user_id AS member_id
       FROM push_subscriptions ps
       JOIN users u ON u.id = ps.user_id
       JOIN room_members mem ON mem.user_id = ps.user_id AND mem.room_id = ?
      WHERE ps.enabled = 1 AND ps.user_id != ?`,
    room.id, message.user_id
  );
  const subscriptions = rows
    .filter((s) => {
      if (room.is_dm) return true;
      if (s.mode === 'all') return true;
      return mentioned(message.body, s);
    })
    .filter((s) => shouldNotify(s.member_id, room.id).notify)
    .map((s) => ({ ...s, roomName: room.name, senderName: sender.display_name || sender.username || '某人', isDm: !!room.is_dm }));
  return { room, sender, subscriptions };
}

/** 由 repo.createMessage 调用，异步发送不阻塞消息落库 */
function notifyMessage(message, { force = false } = {}) {
  if (!config.push.enabled) return { skipped: 'disabled', sent: 0 };
  const { room, sender, subscriptions } = recipientsFor(message);
  if (!room || !subscriptions.length) return { skipped: 'no_subscribers', sent: 0 };
  const preview = previewOf(message);
  const payloadBase = {
    title: room.is_dm ? (sender.display_name || sender.username || '私信') : room.name,
    body: room.is_dm ? preview : `${sender.display_name || sender.username || '某人'}：${preview}`,
    roomId: room.id,
    messageId: message.id,
    url: `/?room=${room.id}&message=${message.id}`,
    tag: `tide-room-${room.id}`,
    kind: message.kind || 'text',
    at: Date.now(),
  };
  let sent = 0;
  for (const sub of subscriptions) {
    if (sub.mode === 'mentions' && !room.is_dm && !mentioned(message.body, sub) && !force) continue;
    sent += 1;
    // 每台设备单独异步，失败不影响别人
    setImmediate(() => {
      sendToSubscription(sub, payloadBase).catch((e) => console.warn('[push] 发送异常：', e.message));
    });
  }
  return { sent, candidates: subscriptions.length };
}

module.exports = {
  publicKey,
  signVapid,
  encryptPayload,
  subscribe,
  unsubscribe,
  unsubscribeById,
  listForUser,
  sendToSubscription,
  sendOne,
  notifyMessage,
  recipientsFor,
  previewOf,
  maskEndpoint,
  _resetVapidCache: () => { vapidCache = null; },
};
