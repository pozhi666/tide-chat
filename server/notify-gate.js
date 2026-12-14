'use strict';
/* 通知闸门：所有「是否发声 / 推送 / 强提醒」的判定统一走这里，
   避免 WS、Web Push、前端各处散判。未读累计与 @提及展示不受此闸门影响。 */
const { get } = require('./db');

/** muted_until：null 未静音；0 永久；时间戳到期自动恢复 */
function isMutedUntil(until, now) {
  if (until == null) return false;
  if (until === 0) return true;
  return Number(until) > now;
}

function parseHHMM(v) {
  if (typeof v !== 'string') return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(v);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** 本地分钟 = UTC 分钟 + 用户时区偏移；支持跨零点窗口（22:00–08:00） */
function inQuietWindow(at, start, end, offsetMin) {
  const s = parseHHMM(start);
  const e = parseHHMM(end);
  if (s == null || e == null || s === e) return false;
  const localMin = Math.floor(at / 60000) + Number(offsetMin || 0);
  const t = ((localMin % 1440) + 1440) % 1440;
  return s < e ? (t >= s && t < e) : (t >= s || t < e);
}

/**
 * 返回 { notify: boolean, reason: 'ok' | 'dnd' | 'quiet_hours' | 'muted' | 'unknown_user' }
 * 判定顺序：全局 DND > 勿扰时段 > 会话静音。
 */
function shouldNotify(userId, roomId, at = Date.now()) {
  const u = get('SELECT dnd_until, quiet_start, quiet_end, quiet_offset FROM users WHERE id = ?', userId);
  if (!u) return { notify: false, reason: 'unknown_user' };
  if (u.dnd_until && Number(u.dnd_until) > at) return { notify: false, reason: 'dnd' };
  if (inQuietWindow(at, u.quiet_start, u.quiet_end, u.quiet_offset)) return { notify: false, reason: 'quiet_hours' };
  const mem = roomId
    ? get('SELECT muted_until FROM room_members WHERE room_id = ? AND user_id = ?', roomId, userId)
    : null;
  if (mem && isMutedUntil(mem.muted_until, at)) return { notify: false, reason: 'muted' };
  return { notify: true, reason: 'ok' };
}

module.exports = { shouldNotify, isMutedUntil, inQuietWindow, parseHHMM };
