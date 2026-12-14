'use strict';
/*
 * 定时消息：用户先落一条待发送记录，服务端到点再以本人身份投递。
 *
 * 多实例下靠「先把 pending 原子改成 sending」来抢占，只有一个实例会真正发消息；
 * 进程崩溃留下的 sending 超过 staleMs 会回到 pending，等待下一轮重试。
 * 只支持文本：附件/语音需要上传临时文件，生命周期比文本复杂，暂不混进来。
 */
const config = require('./config');
const { all, get, run } = require('./db');
const { HttpError } = require('./http');
const U = require('./util');
const repo = require('./repo');

function enabled() {
  return !!config.scheduled.enabled;
}

function requireEnabled() {
  if (!enabled()) throw new HttpError(404, '当前实例没有开启定时消息', 'scheduled_disabled');
}

function publicScheduled(row) {
  if (!row) return null;
  return {
    id: row.id,
    roomId: row.room_id,
    body: row.body,
    replyTo: row.reply_to || null,
    sendAt: row.send_at,
    status: row.status,
    messageId: row.message_id || null,
    error: row.error || '',
    createdAt: row.created_at,
  };
}

function parseSendAt(value, now = Date.now()) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new HttpError(400, '请选择发送时间', 'scheduled_bad_time');
  }
  const sendAt = Math.round(n);
  if (sendAt < now + config.scheduled.minDelayMs) {
    throw new HttpError(400, `至少提前 ${Math.ceil(config.scheduled.minDelayMs / 1000)} 秒`, 'scheduled_too_soon');
  }
  if (sendAt > now + config.scheduled.maxDelayMs) {
    throw new HttpError(400, `最多只能安排 ${Math.round(config.scheduled.maxDelayMs / 86400000)} 天内`, 'scheduled_too_far');
  }
  return sendAt;
}

function cleanBody(value) {
  const text = U.cleanText(String(value || ''), config.maxMessageLength).trim();
  if (!text) throw new HttpError(400, '定时消息不能为空', 'scheduled_empty');
  if (text.length >= config.maxMessageLength) {
    throw new HttpError(400, `消息长度超过 ${config.maxMessageLength} 字`, 'message_too_long');
  }
  if (text.startsWith('/')) {
    throw new HttpError(400, '定时消息不支持斜杠命令，请直接发送', 'scheduled_command');
  }
  return text;
}

function create(user, room, input = {}) {
  requireEnabled();
  if (!repo.isMember(room.id, user.id)) {
    throw new HttpError(403, '请先加入该房间', 'not_member');
  }
  if (repo.isBannedFromRoom(room.id, user.id)) {
    throw new HttpError(403, '你在这个房间被禁言了', 'room_banned');
  }
  if (typeof input.body !== 'string') {
    throw new HttpError(400, '定时消息内容必须是文本', 'scheduled_empty');
  }
  const body = cleanBody(input.body);
  const sendAt = parseSendAt(input.sendAt);
  let replyTo = null;
  if (input.replyTo) {
    const parent = repo.messageRow(Number(input.replyTo));
    if (!parent || parent.room_id !== room.id || parent.deleted_at) {
      throw new HttpError(400, '回复的消息不存在或已撤回', 'scheduled_bad_reply');
    }
    replyTo = parent.id;
  }
  const count = get(
    "SELECT COUNT(*) AS n FROM scheduled_messages WHERE user_id = ? AND room_id = ? AND status = 'pending'",
    user.id, room.id
  ).n;
  if (Number(count) >= config.scheduled.maxPerRoom) {
    throw new HttpError(409, `这个房间最多同时安排 ${config.scheduled.maxPerRoom} 条`, 'scheduled_too_many');
  }
  const total = get(
    "SELECT COUNT(*) AS n FROM scheduled_messages WHERE user_id = ? AND status = 'pending'",
    user.id
  ).n;
  if (Number(total) >= config.scheduled.maxPerUser) {
    throw new HttpError(409, `账号最多同时安排 ${config.scheduled.maxPerUser} 条，请先取消一些`, 'scheduled_too_many_total');
  }
  const now = Date.now();
  const res = run(
    `INSERT INTO scheduled_messages (room_id, user_id, body, reply_to, send_at, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
    room.id, user.id, body, replyTo, sendAt, now, now
  );
  return publicScheduled(get('SELECT * FROM scheduled_messages WHERE id = ?', Number(res.lastInsertRowid)));
}

function list(userId, roomId) {
  requireEnabled();
  return all(
    "SELECT * FROM scheduled_messages WHERE user_id = ? AND room_id = ? AND status = 'pending' ORDER BY send_at ASC, id ASC",
    userId, roomId
  ).map(publicScheduled);
}

function cancel(userId, id) {
  requireEnabled();
  const row = get('SELECT * FROM scheduled_messages WHERE id = ?', Number(id));
  if (!row || row.user_id !== userId) throw new HttpError(404, '定时消息不存在', 'scheduled_not_found');
  if (row.status !== 'pending') throw new HttpError(409, '这条定时消息已经处理过了', 'scheduled_not_pending');
  const changed = run(
    "UPDATE scheduled_messages SET status = 'canceled', updated_at = ? WHERE id = ? AND status = 'pending'",
    Date.now(), row.id
  );
  if (changed.changes !== 1) throw new HttpError(409, '这条定时消息已经处理过了', 'scheduled_not_pending');
  return publicScheduled(get('SELECT * FROM scheduled_messages WHERE id = ?', row.id));
}

function markFailed(row, error) {
  const now = Date.now();
  run(
    "UPDATE scheduled_messages SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status = 'sending'",
    String(error || 'unknown').slice(0, 120), now, row.id
  );
  try {
    repo.audit(row.user_id, 'message.schedule_fail', `${row.room_id}:${row.id}`, { error: String(error || '') }, '', { level: 'warn' });
  } catch { /* 审计失败不影响投递结果 */ }
}

function deliverOne(row) {
  const user = get('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', row.user_id);
  if (!user) { markFailed(row, 'user_missing'); return { status: 'failed', error: 'user_missing' }; }
  const room = get('SELECT * FROM rooms WHERE id = ?', row.room_id);
  if (!room || room.archived) { markFailed(row, 'room_missing'); return { status: 'failed', error: 'room_missing' }; }
  if (user.banned_until && user.banned_until > Date.now()) { markFailed(row, 'banned'); return { status: 'failed', error: 'banned' }; }
  if (!repo.isMember(room.id, user.id)) { markFailed(row, 'not_member'); return { status: 'failed', error: 'not_member' }; }
  if (repo.isBannedFromRoom(room.id, user.id)) { markFailed(row, 'room_banned'); return { status: 'failed', error: 'room_banned' }; }
  try {
    const msg = repo.createMessage({
      roomId: room.id,
      userId: user.id,
      body: row.body,
      kind: 'text',
      replyTo: row.reply_to || null,
      meta: { scheduled: true, scheduledId: row.id },
    });
    run(
      "UPDATE scheduled_messages SET status = 'sent', message_id = ?, error = '', updated_at = ? WHERE id = ? AND status = 'sending'",
      msg.id, Date.now(), row.id
    );
    try {
      repo.audit(row.user_id, 'message.schedule_send', `${row.room_id}:${row.id}`, { messageId: msg.id }, '');
    } catch { /* ignore */ }
    return { status: 'sent', message: msg };
  } catch (e) {
    markFailed(row, e.code || e.message || 'send_failed');
    return { status: 'failed', error: e.code || e.message || 'send_failed' };
  }
}

/** 到点的 pending 先抢占，抢到才发送；返回本轮处理结果 */
function runDue({ now = Date.now(), limit = 50, onSent = null, onFailed = null } = {}) {
  requireEnabled();
  // 上一次进程崩溃/被杀时留下的 sending 不能永远卡住
  run(
    "UPDATE scheduled_messages SET status = 'pending', updated_at = ? WHERE status = 'sending' AND updated_at < ?",
    now, now - config.scheduled.staleMs
  );
  const rows = all(
    "SELECT * FROM scheduled_messages WHERE status = 'pending' AND send_at <= ? ORDER BY send_at ASC, id ASC LIMIT ?",
    now, Math.max(1, Math.min(500, Number(limit) || 50))
  );
  let sent = 0;
  let failed = 0;
  for (const row of rows) {
    const claimed = run(
      "UPDATE scheduled_messages SET status = 'sending', updated_at = ? WHERE id = ? AND status = 'pending'",
      now, row.id
    );
    if (claimed.changes !== 1) continue;
    let result;
    try { result = deliverOne(row); }
    catch (e) {
      markFailed(row, e.code || e.message || 'send_failed');
      result = { status: 'failed', error: e.code || e.message || 'send_failed' };
    }
    if (result.status === 'sent') {
      sent += 1;
      if (onSent) {
        try { onSent(row, result.message); } catch { /* 广播失败不回滚消息 */ }
      }
    } else {
      failed += 1;
      if (onFailed) {
        try { onFailed(row, result.error); } catch { /* ignore */ }
      }
    }
  }
  return { checked: rows.length, sent, failed };
}

function cleanup(now = Date.now()) {
  const cutoff = now - config.scheduled.retentionMs;
  return run(
    "DELETE FROM scheduled_messages WHERE status != 'pending' AND updated_at < ?",
    cutoff
  ).changes || 0;
}

let timer = null;
function startScheduler(opts = {}) {
  if (!enabled() || timer) return timer;
  const tick = () => {
    try {
      const result = runDue({ onSent: opts.onSent, onFailed: opts.onFailed });
      if (result.sent || result.failed) {
        console.log(`[scheduled] 投递完成：成功 ${result.sent}，失败 ${result.failed}`);
      }
    } catch (e) {
      console.warn('[scheduled] 投递失败：', e.message);
    }
  };
  timer = setInterval(tick, config.scheduled.tickMs);
  timer.unref();
  setTimeout(tick, 1000).unref();
  return timer;
}

function stopScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = {
  enabled, requireEnabled, create, list, cancel, runDue, cleanup,
  startScheduler, stopScheduler, parseSendAt, publicScheduled,
};
