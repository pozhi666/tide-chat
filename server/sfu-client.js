'use strict';
/* 外部 SFU 的最小客户端：把「建房间 + 签发接入凭证」抽成一个可替换的适配层。
   这里实现的是一份通用契约（见 docs/sfu.md），对接 LiveKit / mediasoup 的网关时
   只要网关按同样字段应答即可，不需要改信令层。
   注意：仓库不带媒体服务器，本模块只有在 RTC_TRANSPORT=sfu 且配了 RTC_SFU_URL 时才会被调用。 */
const config = require('./config');

class SfuError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = 'SfuError';
    this.code = code;
    this.detail = detail || null;
  }
}

const roomCache = new Set();

function baseUrl() {
  return String(config.rtc.sfuUrl || '').replace(/\/+$/, '');
}

function publicUrl() {
  return String(config.rtc.sfuPublicUrl || config.rtc.sfuUrl || '').trim();
}

async function postJson(pathname, body, { timeoutMs = Number(config.rtc.sfuTimeoutMs) || 4000 } = {}) {
  const url = `${baseUrl()}${pathname}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(config.rtc.sfuToken ? { authorization: `Bearer ${config.rtc.sfuToken}` } : {}),
      },
      body: JSON.stringify(body || {}),
      signal: ac.signal,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    return { status: res.status, data, text };
  } catch (e) {
    if (e.name === 'AbortError') throw new SfuError('sfu_timeout', `SFU 在 ${timeoutMs}ms 内没有响应`);
    throw new SfuError('sfu_unavailable', `连不上 SFU：${e.message}`);
  } finally {
    clearTimeout(timer);
  }
}

/** 房间名：同一间聊天室固定映射到一个 SFU 房间 */
function roomName(roomId) {
  return `tide-${roomId}`;
}

/** 建房间（幂等，已建过就不再请求） */
async function ensureRoom(roomId) {
  const name = roomName(roomId);
  if (roomCache.has(name)) return { name, cached: true };
  const r = await postJson('/rooms', { name });
  if (r.status >= 500) throw new SfuError('sfu_unavailable', `SFU 建房间失败（HTTP ${r.status}）`, r.text?.slice(0, 200));
  if (r.status === 401 || r.status === 403) throw new SfuError('sfu_unauthorized', 'SFU 拒绝了服务端凭证');
  if (r.status === 409 || r.status === 200 || r.status === 201) {
    roomCache.add(name);
    return { name, cached: false, created: r.status === 201 };
  }
  throw new SfuError('sfu_bad_response', `建房间失败（HTTP ${r.status}）`, r.text?.slice(0, 200));
}

/** 签发接入凭证 */
async function issueToken({ roomId, identity, name = '', ttlSeconds = 3600, canPublish = true }) {
  const body = {
    room: roomName(roomId),
    identity: String(identity),
    name: name || String(identity),
    ttl: Math.max(60, Math.min(86400, Number(ttlSeconds) || 3600)),
    canPublish: !!canPublish,
  };
  const r = await postJson('/token', body);
  if (r.status >= 500) throw new SfuError('sfu_unavailable', `SFU 内部错误（HTTP ${r.status}）`, r.text?.slice(0, 200));
  if (r.status === 401 || r.status === 403) throw new SfuError('sfu_unauthorized', 'SFU 拒绝了服务端凭证');
  if (r.status !== 200 && r.status !== 201) throw new SfuError('sfu_bad_response', `签发凭证失败（HTTP ${r.status}）`, r.text?.slice(0, 200));
  const token = r.data && (r.data.token || r.data.accessToken);
  if (typeof token !== 'string' || token.length < 8) throw new SfuError('sfu_bad_response', 'SFU 返回里没有可用的 token');
  return {
    token,
    url: r.data.url || publicUrl(),
    room: r.data.room || body.room,
    identity: body.identity,
    expiresAt: Date.now() + body.ttl * 1000,
  };
}

/** 一步到位：确保房间存在并签发凭证 */
async function joinInfo({ roomId, user, ttlSeconds }) {
  if (!baseUrl()) throw new SfuError('sfu_not_configured', 'RTC_TRANSPORT=sfu 但没配 RTC_SFU_URL');
  await ensureRoom(roomId);
  const info = await issueToken({
    roomId,
    identity: user ? `u${user.id}` : `anon${Date.now()}`,
    name: user ? user.display_name || user.username || '' : '',
    ttlSeconds,
  });
  return { mode: 'sfu', serverMedia: true, ...info };
}

function resetCache() {
  roomCache.clear();
}

module.exports = { SfuError, joinInfo, ensureRoom, issueToken, roomName, resetCache };
