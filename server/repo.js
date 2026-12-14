'use strict';
/**
 * 领域层：房间、消息、成员、反应、投票等所有业务规则集中在这里，
 * HTTP API 与 WebSocket 层都只调用本模块，避免两套逻辑分叉。
 */
const config = require('./config');
const stickers = require('./stickers');
const { all, get, run, tx, usePg } = require('./db');
const metrics = require('./metrics');
const U = require('./util');
const { HttpError } = require('./http');
const { publicUser, safeParseJson } = require('./auth');
const { isMutedUntil } = require('./notify-gate');

/* ------------------------------- 房间 ------------------------------- */

function roomRow(idOrSlug) {
  if (idOrSlug === undefined || idOrSlug === null || idOrSlug === '') return null;
  const asNum = Number(idOrSlug);
  if (Number.isInteger(asNum) && asNum > 0) {
    return get('SELECT * FROM rooms WHERE id = ?', asNum);
  }
  return get('SELECT * FROM rooms WHERE slug = ?', String(idOrSlug));
}

function requireRoom(idOrSlug) {
  const room = roomRow(idOrSlug);
  if (!room) throw new HttpError(404, '房间不存在', 'room_not_found');
  if (room.archived) throw new HttpError(410, '房间已归档', 'room_archived');
  return room;
}

function isMember(roomId, userId) {
  return !!get('SELECT 1 AS x FROM room_members WHERE room_id = ? AND user_id = ?', roomId, userId);
}

function memberRole(roomId, userId) {
  const row = get('SELECT role FROM room_members WHERE room_id = ? AND user_id = ?', roomId, userId);
  return row ? row.role : null;
}

function canModerate(room, user) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (room.owner_id === user.id) return true;
  const role = memberRole(room.id, user.id);
  return role === 'owner' || role === 'moderator';
}

/** 频道只有房主 / 管理员可发言；普通房间成员都可发言 */
function canPost(room, user) {
  if (!user) return false;
  if (room.kind === 'channel') return canModerate(room, user);
  return true;
}

function isBannedFromRoom(roomId, userId) {
  const ban = get('SELECT * FROM room_bans WHERE room_id = ? AND user_id = ?', roomId, userId);
  if (!ban) return false;
  if (ban.until && ban.until < Date.now()) {
    run('DELETE FROM room_bans WHERE room_id = ? AND user_id = ?', roomId, userId);
    return false;
  }
  return true;
}

function dmPeer(roomId, userId) {
  const row = get(
    'SELECT user_id FROM room_members WHERE room_id = ? AND user_id != ? LIMIT 1',
    roomId, userId
  );
  return row ? row.user_id : null;
}

function roomPublic(room, viewerId = null) {
  const members = get('SELECT COUNT(*) AS c FROM room_members WHERE room_id = ?', room.id).c;
  const last = get(
    `SELECT id, body, kind, user_id, created_at FROM messages
       WHERE room_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`,
    room.id
  );
  let unread = 0;
  let joined = false;
  let myRole = null;
  let lastReadId = 0;
  let muted = false;
  if (viewerId) {
    const mem = get('SELECT * FROM room_members WHERE room_id = ? AND user_id = ?', room.id, viewerId);
    if (mem) {
      joined = true;
      myRole = mem.role;
      lastReadId = mem.last_read_id;
      muted = isMutedUntil(mem.muted_until, Date.now());
      unread = get(
        'SELECT COUNT(*) AS c FROM messages WHERE room_id = ? AND id > ? AND deleted_at IS NULL AND user_id != ?',
        room.id, mem.last_read_id, viewerId
      ).c;
    }
  }
  const base = {
    id: room.id,
    slug: room.slug,
    name: room.name,
    kind: room.kind || (room.is_dm ? 'dm' : 'room'),
    topic: room.topic,
    description: room.description,
    category: room.category,
    isPrivate: !!room.is_private,
    hasPassword: !!room.password_hash,
    isDm: !!room.is_dm,
    isSystem: !!room.is_system,
    ownerId: room.owner_id,
    memberCount: members,
    createdAt: room.created_at,
    updatedAt: room.updated_at,
    lastMessage: last ? { id: last.id, body: last.body.slice(0, 120), kind: last.kind, userId: last.user_id, createdAt: last.created_at } : null,
    joined,
    myRole,
    lastReadId,
    muted,
    unread,
    retentionDays: room.retention_days == null ? null : Number(room.retention_days),
    secretChat: !!room.secret_chat,
    ttlSeconds: room.ttl_seconds == null ? 0 : Number(room.ttl_seconds),
  };
  if (room.is_dm && viewerId) {
    const peerId = dmPeer(room.id, viewerId);
    const peerRow = peerId ? get('SELECT * FROM users WHERE id = ?', peerId) : null;
    base.peer = peerRow ? publicUser(peerRow) : null;
  }
  return base;
}

function listRooms(viewerId, opts = {}) {
  const rows = all(
    `SELECT * FROM rooms WHERE is_dm = 0 AND archived = 0
      ORDER BY is_system DESC, id ASC`
  );
  const visible = rows.filter((r) => {
    if (!r.is_private) return true;
    if (!viewerId) return false;
    return isMember(r.id, viewerId) || r.owner_id === viewerId;
  });
  return visible
    .map((r) => roomPublic(r, viewerId))
    .sort((a, b) => {
      if (a.isSystem !== b.isSystem) return a.isSystem ? -1 : 1;
      const at = a.lastMessage ? a.lastMessage.createdAt : a.createdAt;
      const bt = b.lastMessage ? b.lastMessage.createdAt : b.createdAt;
      return bt - at;
    });
}

function createRoom({ ownerId, name, topic = '', description = '', isPrivate = false, password = '', category = 'general', isSystem = false, isDm = false, kind = null }) {
  const roomKind = kind === 'channel' ? 'channel' : (isDm ? 'dm' : 'room');
  const cleanName = U.cleanText(name, 60).trim();
  if (cleanName.length < 1) throw new HttpError(400, '房间名不能为空', 'bad_name');
  let slug = cleanName
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  if (!slug) slug = U.shortId(8);
  // slug 唯一化
  let base = slug;
  let i = 1;
  while (get('SELECT 1 AS x FROM rooms WHERE slug = ?', slug)) {
    slug = `${base}-${i++}`;
  }
  const now = Date.now();
  const res = run(
    `INSERT INTO rooms (slug, name, topic, description, category, is_private, password_hash,
        owner_id, is_dm, is_system, kind, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    slug, cleanName, U.cleanText(topic, 200).trim(), U.cleanText(description, 1000).trim(),
    U.cleanText(category, 30) || 'general',
    isPrivate ? 1 : 0, password ? U.hashPassword(password) : null,
    ownerId || null, isDm ? 1 : 0, isSystem ? 1 : 0, roomKind, now, now
  );
  const roomId = Number(res.lastInsertRowid);
  if (ownerId) addMember(roomId, ownerId, 'owner');
  return get('SELECT * FROM rooms WHERE id = ?', roomId);
}

function addMember(roomId, userId, role = 'member') {
  const exists = get('SELECT * FROM room_members WHERE room_id = ? AND user_id = ?', roomId, userId);
  if (exists) {
    if (role !== 'member' && exists.role !== role) {
      run('UPDATE room_members SET role = ? WHERE room_id = ? AND user_id = ?', role, roomId, userId);
    }
    return false;
  }
  const maxRead = get('SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE room_id = ?', roomId).m;
  run(
    'INSERT INTO room_members (room_id, user_id, role, joined_at, last_read_id) VALUES (?, ?, ?, ?, ?)',
    roomId, userId, role, Date.now(), maxRead
  );
  const room = get('SELECT * FROM rooms WHERE id = ?', roomId);
  if (room) run('UPDATE rooms SET updated_at = ? WHERE id = ?', Date.now(), roomId);
  return true;
}

function joinRoom(room, user, password = '') {
  if (isBannedFromRoom(room.id, user.id)) throw new HttpError(403, '你已被禁止加入该房间', 'room_banned');
  if (isMember(room.id, user.id)) return { already: true, room };
  if (room.is_private && room.password_hash && !U.verifyPassword(String(password || ''), room.password_hash)) {
    throw new HttpError(403, '房间密码错误', 'bad_password');
  }
  if (room.is_private && !room.password_hash && room.owner_id !== user.id) {
    // 无密码私密房间需要邀请，这里简化为仅成员可拉人
    throw new HttpError(403, '该房间需要邀请才能加入', 'invite_only');
  }
  const count = get('SELECT COUNT(*) AS c FROM room_members WHERE room_id = ?', room.id).c;
  if (count >= room.max_members) throw new HttpError(403, '房间人数已满', 'room_full');
  addMember(room.id, user.id, room.owner_id === user.id ? 'owner' : 'member');
  return { already: false, room };
}

function leaveRoom(room, user) {
  if (!isMember(room.id, user.id)) return { changed: false };
  run('DELETE FROM room_members WHERE room_id = ? AND user_id = ?', room.id, user.id);
  // 退出房间同时清掉本人在该房间话题的订阅与已读记录（不影响其他成员）
  run('DELETE FROM thread_reads WHERE user_id = ? AND root_message_id IN (SELECT id FROM messages WHERE room_id = ?)', user.id, room.id);
  return { changed: true, wasOwner: room.owner_id === user.id };
}

/** 调整成员角色：owner / moderator / member；返回更新后的成员行，非成员返回 null */
function setMemberRole(roomId, userId, role) {
  if (!['owner', 'moderator', 'member'].includes(role)) return null;
  run('UPDATE room_members SET role = ? WHERE room_id = ? AND user_id = ?', role, roomId, userId);
  return get('SELECT * FROM room_members WHERE room_id = ? AND user_id = ?', roomId, userId);
}

const MUTE_MODES = { off: null, '1h': 3600000, '8h': 8 * 3600000, '24h': 86400000, forever: 0 };

/** 设置房间静音：off / 1h / 8h / 24h / forever（永久，0 表示不过期） */
function setRoomMute(roomId, userId, mode) {
  if (!(mode in MUTE_MODES)) throw new HttpError(400, '静音时长无效', 'bad_mute_mode');
  const v = MUTE_MODES[mode];
  const until = v === null ? null : v === 0 ? 0 : Date.now() + v;
  run('UPDATE room_members SET muted_until = ? WHERE room_id = ? AND user_id = ?', until, roomId, userId);
  const row = get('SELECT muted_until FROM room_members WHERE room_id = ? AND user_id = ?', roomId, userId);
  return row ? row.muted_until : null;
}

function muteState(roomId, userId) {
  const mem = get('SELECT muted_until FROM room_members WHERE room_id = ? AND user_id = ?', roomId, userId);
  const until = mem ? mem.muted_until : null;
  return { mutedUntil: until, muted: isMutedUntil(until, Date.now()) };
}

/** 全局 DND：until 为时间戳或 null（关闭） */
function setDnd(userId, until) {
  run('UPDATE users SET dnd_until = ? WHERE id = ?', until, userId);
  const row = get('SELECT dnd_until FROM users WHERE id = ?', userId);
  return row ? row.dnd_until : null;
}

/** 勿扰时段：start/end 为 HH:MM（本地时区），offset 为 UTC 偏移分钟 */
function setQuietHours(userId, { start, end, offset }) {
  run('UPDATE users SET quiet_start = ?, quiet_end = ?, quiet_offset = ? WHERE id = ?',
    start, end, Number(offset || 0), userId);
}

function roomMembers(roomId) {
  const rows = all(
    `SELECT u.*, m.role AS room_role, m.joined_at, m.last_read_id, m.muted_until
       FROM room_members m JOIN users u ON u.id = m.user_id
      WHERE m.room_id = ?
      ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'moderator' THEN 1 ELSE 2 END, u.display_name`,
    roomId
  );
  return rows.map((r) => ({
    ...publicUser(r),
    roomRole: r.room_role,
    joinedAt: r.joined_at,
    lastReadId: r.last_read_id,
    mutedUntil: r.muted_until,
  }));
}

function updateRoom(room, patch) {
  const fields = [];
  const values = [];
  const map = {
    name: ['name', (v) => U.cleanText(v, 60).trim()],
    topic: ['topic', (v) => U.cleanText(v, 200).trim()],
    description: ['description', (v) => U.cleanText(v, 1000).trim()],
    category: ['category', (v) => U.cleanText(v, 30)],
    isPrivate: ['is_private', (v) => (v ? 1 : 0)],
    archived: ['archived', (v) => (v ? 1 : 0)],
    maxMembers: ['max_members', (v) => U.clampInt(v, 2, 5000, 500)],
  };
  for (const [key, [col, cast]] of Object.entries(map)) {
    if (patch[key] !== undefined) {
      fields.push(`${col} = ?`);
      values.push(cast(patch[key]));
    }
  }
  if (patch.password !== undefined) {
    fields.push('password_hash = ?');
    values.push(patch.password ? U.hashPassword(String(patch.password)) : null);
  }
  if (!fields.length) return room;
  fields.push('updated_at = ?');
  values.push(Date.now(), room.id);
  run(`UPDATE rooms SET ${fields.join(', ')} WHERE id = ?`, ...values);
  return get('SELECT * FROM rooms WHERE id = ?', room.id);
}

/* ------------------------------- 消息 ------------------------------- */

function messageIds(roomId, limit) {
  return all('SELECT id FROM messages WHERE room_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT ?', roomId, limit)
    .map((r) => r.id)
    .reverse();
}

function hydrateMessages(rows, viewerId) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const placeholders = ids.map(() => '?').join(',');
  const reactions = all(
    `SELECT message_id, emoji, COUNT(*) AS count, MAX(user_id = ?) AS mine
       FROM reactions WHERE message_id IN (${placeholders})
      GROUP BY message_id, emoji ORDER BY MIN(created_at)`,
    viewerId || 0, ...ids
  );
  // 归档消息的反应存在另一张表，一起读出来
  let archivedReactions = [];
  try {
    archivedReactions = all(
      `SELECT message_id, emoji, COUNT(*) AS count, MAX(user_id = ?) AS mine
         FROM reactions_archive WHERE message_id IN (${placeholders})
        GROUP BY message_id, emoji ORDER BY MIN(created_at)`,
      viewerId || 0, ...ids
    );
  } catch { /* 老库没这张表就跳过 */ }
  const reactionMap = new Map();
  for (const r of [...reactions, ...archivedReactions]) {
    if (!reactionMap.has(r.message_id)) reactionMap.set(r.message_id, []);
    reactionMap.get(r.message_id).push({ emoji: r.emoji, count: r.count, mine: !!r.mine });
  }

  const replyIds = [...new Set(rows.map((r) => r.reply_to).filter(Boolean))];
  const replyMap = new Map();
  if (replyIds.length) {
    const ph = replyIds.map(() => '?').join(',');
    const replies = all(
      `SELECT m.id, m.body, m.kind, m.user_id, u.display_name, u.username
         FROM (SELECT * FROM messages UNION ALL SELECT * FROM messages_archive) m
         LEFT JOIN users u ON u.id = m.user_id WHERE m.id IN (${ph})`,
      ...replyIds
    );
    for (const r of replies) replyMap.set(r.id, r);
  }

  const pollRows = all(`SELECT * FROM polls WHERE message_id IN (${placeholders})`, ...ids);
  const pollMap = new Map(pollRows.map((p) => [p.message_id, p]));
  const votes = pollRows.length
    ? all(
        `SELECT message_id, option_idx, COUNT(*) AS count, MAX(user_id = ?) AS mine
           FROM poll_votes WHERE message_id IN (${placeholders}) GROUP BY message_id, option_idx`,
        viewerId || 0, ...ids
      )
    : [];
  const voteMap = new Map();
  for (const v of votes) {
    if (!voteMap.has(v.message_id)) voteMap.set(v.message_id, []);
    voteMap.get(v.message_id).push(v);
  }

  const legacyAttIds = rows.map((r) => r.attachment_id).filter(Boolean);
  const messageIds = rows.map((r) => r.id);
  const attByMsg = new Map();
  const attLegacy = new Map();
  {
    const conditions = [];
    const params = [];
    if (messageIds.length) { conditions.push(`message_id IN (${messageIds.map(() => '?').join(',')})`); params.push(...messageIds); }
    if (legacyAttIds.length) { conditions.push(`id IN (${legacyAttIds.map(() => '?').join(',')})`); params.push(...legacyAttIds); }
    if (conditions.length) {
      for (const a of all(`SELECT * FROM attachments WHERE ${conditions.join(' OR ')}`, ...params)) {
        if (a.message_id) {
          if (!attByMsg.has(a.message_id)) attByMsg.set(a.message_id, []);
          attByMsg.get(a.message_id).push(a);
        } else {
          attLegacy.set(a.id, a);
        }
      }
    }
  }
  const publicAtt = (a) => ({ id: a.id, filename: a.filename, mime: a.mime, size: a.size, url: `/api/files/${a.id}`, thumbUrl: a.thumb_name ? `/api/files/${a.id}/thumb` : null });

  const pins = new Set(
    all(`SELECT message_id FROM pins WHERE message_id IN (${placeholders})`, ...ids).map((p) => p.message_id)
  );

  const ttlRows = all(`SELECT message_id, expire_at FROM message_ttl WHERE message_id IN (${placeholders})`, ...ids);
  const ttlMap = new Map(ttlRows.map((t) => [t.message_id, t.expire_at]));

  let bookmarked = new Set();
  if (viewerId) {
    bookmarked = new Set(
      all(`SELECT message_id FROM message_bookmarks WHERE user_id = ? AND message_id IN (${placeholders})`,
        viewerId, ...ids).map((b) => b.message_id)
    );
  }

  const userIds = [...new Set(rows.map((r) => r.user_id).filter(Boolean))];
  const userMap = new Map();
  if (userIds.length) {
    const ph = userIds.map(() => '?').join(',');
    for (const u of all(`SELECT * FROM users WHERE id IN (${ph})`, ...userIds)) userMap.set(u.id, publicUser(u));
  }

  // 串内消息仍留在时间线上；根消息被移除后不再给它们提供失效的讨论入口。
  const parentIds = [...new Set(rows.map(r => r.thread_root).filter(Boolean))];
  const openThreadRoots = new Set();
  if (parentIds.length) {
    const ph = parentIds.map(() => '?').join(',');
    for (const row of all(
      `SELECT id FROM messages WHERE id IN (${ph}) AND deleted_at IS NULL
       UNION ALL SELECT id FROM messages_archive WHERE id IN (${ph}) AND deleted_at IS NULL`,
      ...parentIds, ...parentIds
    )) openThreadRoots.add(row.id);
  }

  const threadStats = getThreadReplyStats([...new Set(rows.map(r => r.thread_root || r.id))]);

  return rows.map((m) => {
    const meta = safeParseJson(m.meta, {});
    // SQL 的返回顺序不保证与用户排列相同，旧相册沿用原顺序。
    if (Array.isArray(meta.albumOrder)) {
      const order = new Map(meta.albumOrder.map((id, index) => [id, index]));
      attByMsg.get(m.id)?.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity));
      delete meta.albumOrder;
    }
    const poll = pollMap.get(m.id);
    let pollOut = null;
    if (poll) {
      const opts = safeParseJson(poll.options, []);
      const vs = voteMap.get(m.id) || [];
      const total = vs.reduce((s, v) => s + v.count, 0);
      pollOut = {
        question: poll.question,
        multiple: !!poll.multiple,
        closed: !!poll.closed,
        totalVotes: total,
        options: opts.map((label, idx) => {
          const hit = vs.find((v) => v.option_idx === idx);
          return { label, count: hit ? hit.count : 0, mine: hit ? !!hit.mine : false };
        }),
        myVotes: vs.filter((v) => v.mine).map((v) => v.option_idx),
      };
    }
    const reply = m.reply_to ? replyMap.get(m.reply_to) : null;
    return {
      id: m.id,
      roomId: m.room_id,
      userId: m.user_id,
      user: m.user_id ? (userMap.get(m.user_id) || null) : null,
      body: m.body,
      kind: m.kind,
      meta,
      replyTo: reply ? {
        id: reply.id,
        body: reply.body.slice(0, 160),
        kind: reply.kind,
        displayName: reply.display_name,
        username: reply.username,
      } : null,
      reactions: reactionMap.get(m.id) || [],
      poll: pollOut,
      pinned: pins.has(m.id),
      bookmarked: bookmarked.has(m.id),
      threadRoot: m.thread_root || null,
      threadUnavailable: !!m.thread_root && !openThreadRoots.has(m.thread_root),
      threadCount: threadStats.get(m.thread_root || m.id)?.count || 0,
      threadRevision: threadStats.get(m.thread_root || m.id)?.revision || 0,
      attachments: (attByMsg.get(m.id) || []).map(publicAtt),
      attachment: (() => {
        const list = attByMsg.get(m.id) || [];
        if (list.length) return publicAtt(list[0]);
        const legacy = m.attachment_id ? attLegacy.get(m.attachment_id) : null;
        return legacy ? publicAtt(legacy) : null;
      })(),
      editedAt: m.edited_at,
      deletedAt: m.deleted_at,
      ttlSeconds: meta.ttlSeconds || null,
      expireAt: ttlMap.get(m.id) || null,
      burned: !!meta.burned && !!m.deleted_at,
      createdAt: m.created_at,
    };
  });
}

function getMessages(roomId, viewerId, { before = null, after = null, limit = config.historyPageSize, around = null } = {}) {
  const lim = U.clampInt(limit, 1, 100, config.historyPageSize);
  let rows;
  if (around) {
    const id = U.clampInt(around, 1, Number.MAX_SAFE_INTEGER, 1);
    const half = Math.floor(lim / 2);
    // 深链定位要能落在归档区，所以这里在主表 + 归档表的并集上取窗口
    const older = all(
      `SELECT * FROM (SELECT * FROM messages WHERE room_id = ? UNION ALL
                      SELECT * FROM messages_archive WHERE room_id = ?) m
        WHERE id <= ? ORDER BY id DESC LIMIT ?`,
      roomId, roomId, id, half + 1
    ).reverse();
    const newer = all(
      `SELECT * FROM (SELECT * FROM messages WHERE room_id = ? UNION ALL
                      SELECT * FROM messages_archive WHERE room_id = ?) m
        WHERE id > ? ORDER BY id ASC LIMIT ?`,
      roomId, roomId, id, half
    );
    rows = [...older, ...newer].slice(-lim);
  } else if (after !== null) {
    const cursor = U.clampInt(after, 0, Number.MAX_SAFE_INTEGER, 0);
    rows = all(
      `SELECT * FROM (SELECT * FROM messages WHERE room_id = ? AND id > ?
        UNION ALL SELECT * FROM messages_archive WHERE room_id = ? AND id > ?) m
        ORDER BY id ASC LIMIT ?`,
      roomId, cursor, roomId, cursor, lim + 1
    );
    const items = rows.slice(0, lim);
    const first = items[0]?.id;
    const hasMore = first !== undefined && !!(get('SELECT 1 AS x FROM messages WHERE room_id = ? AND id < ? LIMIT 1', roomId, first)
      || get('SELECT 1 AS x FROM messages_archive WHERE room_id = ? AND id < ? LIMIT 1', roomId, first));
    return { messages: hydrateMessages(items, viewerId), hasMore, hasMoreAfter: rows.length > lim };
  } else if (before) {
    rows = all(
      'SELECT * FROM messages WHERE room_id = ? AND id < ? ORDER BY id DESC LIMIT ?',
      roomId, U.clampInt(before, 1, Number.MAX_SAFE_INTEGER, 1), lim
    ).reverse();
  } else {
    rows = all('SELECT * FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT ?', roomId, lim).reverse();
  }
  // 主表这一页不够，就继续往归档表里捞（归档只是搬家，不是删除）
  if (!around && rows.length < lim) {
    const bound = rows.length
      ? rows[0].id
      : (before ? U.clampInt(before, 1, Number.MAX_SAFE_INTEGER, 1) : Number.MAX_SAFE_INTEGER);
    const extra = all(
      'SELECT * FROM messages_archive WHERE room_id = ? AND id < ? ORDER BY id DESC LIMIT ?',
      roomId, bound, lim - rows.length
    ).reverse();
    rows = extra.concat(rows);
  }
  const items = hydrateMessages(rows, viewerId);
  const oldest = rows.length ? rows[0].id : null;
  const hasMore = oldest ? !!(get('SELECT 1 AS x FROM messages WHERE room_id = ? AND id < ? LIMIT 1', roomId, oldest)
    || get('SELECT 1 AS x FROM messages_archive WHERE room_id = ? AND id < ? LIMIT 1', roomId, oldest)) : false;
  return { messages: items, hasMore };
}

const CUSTOM_PACK = { id: 'custom', name: '自定义贴纸' };

/** 内置贴纸 → 自定义贴纸（DB）*/
function resolveSticker(id) {
  const builtin = stickers.getSticker(id);
  if (builtin) return builtin;
  const row = get('SELECT * FROM stickers WHERE id = ? AND deleted_at IS NULL', id);
  if (!row) return null;
  return { id: row.id, name: row.name, packId: row.pack_id, packName: CUSTOM_PACK.name, url: row.url };
}

function listStickerPacks() {
  const packs = stickers.listPacks();
  const custom = all('SELECT * FROM stickers WHERE deleted_at IS NULL ORDER BY created_at ASC');
  if (custom.length) {
    packs.push({
      id: CUSTOM_PACK.id,
      name: CUSTOM_PACK.name,
      stickers: custom.map((r) => ({ id: r.id, name: r.name, packId: CUSTOM_PACK.id, packName: CUSTOM_PACK.name, url: r.url })),
    });
  }
  return packs;
}

function createSticker({ name, packId, url, attachmentId, userId }) {
  const id = `c-${U.shortId(10)}`;
  run(
    'INSERT INTO stickers (id, pack_id, name, url, attachment_id, uploader_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    id, packId, name, url, attachmentId, userId, Date.now()
  );
  return { id, name, packId, packName: CUSTOM_PACK.name, url };
}

function deleteSticker(id, userId, isAdmin) {
  const row = get('SELECT * FROM stickers WHERE id = ? AND deleted_at IS NULL', id);
  if (!row) throw new HttpError(404, '贴纸不存在', 'not_found');
  if (!isAdmin && row.uploader_id !== userId) throw new HttpError(403, '只有管理员能删除贴纸', 'sticker_forbidden');
  run('UPDATE stickers SET deleted_at = ? WHERE id = ?', Date.now(), id);
  audit(userId, 'sticker.delete', id, { name: row.name });
  return { ok: true, id };
}

const FILTER_FIELDS = ['filter', 'senderId', 'from', 'to'];

function listFilterViews(userId, roomId = null) {
  const rows = all(
    'SELECT * FROM filter_views WHERE user_id = ? AND (room_id IS NULL OR room_id = ?) ORDER BY created_at DESC',
    userId, roomId
  );
  return rows.map((r) => ({
    id: r.id, name: r.name, roomId: r.room_id, filter: r.filter,
    senderId: r.sender_id, from: r.from_ts, to: r.to_ts, createdAt: r.created_at,
  }));
}

function createFilterView(userId, { name, roomId = null, filter = null, senderId = null, from = null, to = null }) {
  const id = U.shortId(12);
  run(
    'INSERT INTO filter_views (id, user_id, room_id, name, filter, sender_id, from_ts, to_ts, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id, userId, roomId, name, filter, senderId, from, to, Date.now()
  );
  return { id, name, roomId, filter, senderId, from, to, createdAt: Date.now() };
}

function deleteFilterView(userId, id) {
  const row = get('SELECT * FROM filter_views WHERE id = ? AND user_id = ?', id, userId);
  if (!row) throw new HttpError(404, '视图不存在', 'not_found');
  run('DELETE FROM filter_views WHERE id = ?', id);
  return { ok: true, id };
}

/* ------------------------------ 聊天文件夹（1.19.0） ------------------------------ */

const FOLDER_MAX_PER_USER = 10;
const FOLDER_TYPES = ['dm', 'group', 'unread', 'muted'];

function folderRow(row) {
  let rules = {};
  try { rules = JSON.parse(row.rules) || {}; } catch { rules = {}; }
  return {
    id: row.id, name: row.name, rules,
    position: Number(row.position),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function listFolders(userId) {
  return all('SELECT * FROM chat_folders WHERE user_id = ? ORDER BY position ASC, created_at ASC', userId).map(folderRow);
}

function getFolder(userId, id) {
  const row = get('SELECT * FROM chat_folders WHERE id = ? AND user_id = ?', id, userId);
  return row ? folderRow(row) : null;
}

function createFolder(userId, { name, rules }) {
  const now = Date.now();
  const pos = Number(get('SELECT COALESCE(MAX(position), -1) AS m FROM chat_folders WHERE user_id = ?', userId).m) + 1;
  const id = U.shortId(10);
  run(
    'INSERT INTO chat_folders (id, user_id, name, rules, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    id, userId, name, JSON.stringify(rules), pos, now, now
  );
  return getFolder(userId, id);
}

function updateFolder(userId, id, { name, rules }) {
  const existing = getFolder(userId, id);
  if (!existing) throw new HttpError(404, '文件夹不存在', 'not_found');
  const nextName = name != null ? name : existing.name;
  const nextRules = rules != null ? rules : existing.rules;
  run('UPDATE chat_folders SET name = ?, rules = ?, updated_at = ? WHERE id = ? AND user_id = ?',
    nextName, JSON.stringify(nextRules), Date.now(), id, userId);
  return getFolder(userId, id);
}

function folderExistsAny(id) {
  return !!get('SELECT 1 AS x FROM chat_folders WHERE id = ?', id);
}

function deleteFolder(userId, id) {
  const existing = getFolder(userId, id);
  if (!existing) throw new HttpError(404, '文件夹不存在', 'not_found');
  run('DELETE FROM chat_folders WHERE id = ? AND user_id = ?', id, userId);
  return { ok: true, id };
}

function reorderFolders(userId, orderedIds) {
  const owned = new Set(listFolders(userId).map((f) => f.id));
  for (const id of orderedIds) {
    if (!owned.has(id)) throw new HttpError(400, '包含不属于当前账号的文件夹', 'bad_folder_order');
  }
  orderedIds.forEach((id, idx) => {
    run('UPDATE chat_folders SET position = ?, updated_at = ? WHERE id = ? AND user_id = ?', idx, Date.now(), id, userId);
  });
  return listFolders(userId);
}

/** 纯规则匹配：判断单个会话是否落入文件夹；供后端角标计数与前端同语义复用 */
function folderMatchesRoom(room, folder) {
  const rules = (folder && folder.rules) || {};
  const includes = Array.isArray(rules.includeTypes) ? rules.includeTypes : [];
  if (includes.length) {
    let hit = false;
    if (includes.includes('dm') && room.isDm) hit = true;
    if (includes.includes('group') && !room.isDm) hit = true;
    if (includes.includes('unread') && (room.unread || 0) > 0) hit = true;
    if (includes.includes('muted') && room.muted) hit = true;
    if (!hit) return false;
  }
  if (Array.isArray(rules.includeIds) && rules.includeIds.length && !rules.includeIds.includes(room.id)) return false;
  if (rules.excludeMuted && room.muted) return false;
  if (rules.excludeRead && !(room.unread > 0)) return false;
  return true;
}

function folderUnreadBadge(rooms, folder) {
  return rooms.reduce((sum, room) => folderMatchesRoom(room, folder) ? sum + (room.unread || 0) : sum, 0);
}

const MESSAGE_KINDS = ['text', 'file', 'voice', 'sticker', 'poll', 'forward'];

/** 按类型筛选房间消息：只在主表 + 归档表并集上查，返回升序列表 */
function getFilteredMessages(roomId, viewerId, { filter, senderId = null, from = null, to = null, before = null, limit = config.historyPageSize } = {}) {
  const lim = U.clampInt(limit, 1, 100, config.historyPageSize);
  const bound = before ? U.clampInt(before, 1, Number.MAX_SAFE_INTEGER, null) : null;
  let where = '';
  const params = [roomId, roomId];
  if (filter === 'image') {
    where = "AND kind = 'file' AND EXISTS (SELECT 1 FROM attachments a WHERE a.id = m.attachment_id AND a.mime LIKE 'image/%')";
  } else if (filter === 'file') {
    where = "AND kind = 'file' AND EXISTS (SELECT 1 FROM attachments a WHERE a.id = m.attachment_id AND a.mime NOT LIKE 'image/%')";
  } else if (filter === 'voice') {
    where = "AND kind = 'voice'";
  } else if (filter === 'sticker') {
    where = "AND kind = 'sticker'";
  } else if (filter === 'mention') {
    const viewer = viewerId ? get('SELECT username, display_name FROM users WHERE id = ?', viewerId) : null;
    if (!viewer) return { messages: [], hasMore: false };
    where = 'AND (m.body LIKE ? OR m.body LIKE ?)';
    params.push(`%@${viewer.username}%`, `%@${viewer.display_name}%`);
  } else if (filter) {
    throw new HttpError(400, '未知的筛选类型', 'bad_filter');
  }
  if (senderId) {
    where += ' AND m.user_id = ?';
    params.push(senderId);
  }
  if (from) { where += ' AND m.created_at >= ?'; params.push(from); }
  if (to) { where += ' AND m.created_at <= ?'; params.push(to); }
  if (bound) {
    where += ' AND m.id < ?';
    params.push(bound);
  }
  const rows = all(
    `SELECT * FROM (SELECT * FROM messages WHERE room_id = ? UNION ALL
                    SELECT * FROM messages_archive WHERE room_id = ?) m
      WHERE m.deleted_at IS NULL ${where} ORDER BY m.id DESC LIMIT ?`,
    ...params, lim
  ).reverse();
  const items = hydrateMessages(rows, viewerId);
  const oldest = rows.length ? rows[0].id : null;
  const hasMore = oldest ? !!get(
    `SELECT 1 AS x FROM (SELECT * FROM messages WHERE room_id = ? UNION ALL
                         SELECT * FROM messages_archive WHERE room_id = ?) m
      WHERE m.id < ? ${where.replace(/^AND /, 'AND ')} LIMIT 1`,
    roomId, roomId, oldest, ...params.slice(2)
  ) : false;
  return { messages: items, hasMore };
}

/** 波形归一化：重采样到 48 个整数点（0–100），不落原始 PCM */
function normalizePeaks(input) {
  const N = 48;
  const src = Array.isArray(input) ? input.map((v) => Number(v)).filter(Number.isFinite) : [];
  if (!src.length) return Array.from({ length: N }, () => 12);
  const out = [];
  for (let i = 0; i < N; i += 1) {
    const start = Math.floor((i * src.length) / N);
    const end = Math.max(start + 1, Math.floor(((i + 1) * src.length) / N));
    let sum = 0;
    let cnt = 0;
    for (let j = start; j < end; j += 1) { sum += Math.max(0, Math.min(1, src[j])); cnt += 1; }
    out.push(Math.round((cnt ? sum / cnt : 0) * 100));
  }
  return out;
}

function createMessage({ roomId, userId, body = '', kind = 'text', replyTo = null, threadRoot = null, meta = {}, attachmentId = null, attachmentIds = [], notify = true }) {
  metrics.inc('messages_total', '创建的消息总数');
  if (!MESSAGE_KINDS.includes(kind)) throw new HttpError(400, '不支持的消息类型', 'bad_kind');

  // 相册：同一消息挂多条图片附件，校验归属、类型与数量上限
  const albumIds = [...new Set((Array.isArray(attachmentIds) ? attachmentIds : []).map(String).filter(Boolean))];
  const albumAtts = [];
  if (albumIds.length) {
    if (albumIds.length > config.albumMaxImages) throw new HttpError(400, `相册最多 ${config.albumMaxImages} 张图片`, 'album_too_many');
    for (const aid of albumIds) {
      const att = get('SELECT * FROM attachments WHERE id = ?', aid);
      if (!att) throw new HttpError(400, '附件不存在', 'bad_attachment');
      if (att.user_id !== userId) throw new HttpError(403, '不能使用他人附件', 'attachment_not_owner');
      if (att.message_id) throw new HttpError(400, '附件已归属其它消息', 'attachment_bound');
      if (!/^image\//.test(String(att.mime || '')) || att.mime === 'image/svg+xml') throw new HttpError(400, '相册只接受图片文件', 'album_bad_mime');
      if (Number(att.size || 0) > config.maxUpload) throw new HttpError(400, '图片文件太大', 'attachment_too_large');
      albumAtts.push(att);
    }
    if (kind === 'text') kind = 'file';
  }
  const primaryAtt = attachmentId || (albumAtts[0] && albumAtts[0].id) || null;
  let payload = meta && typeof meta === 'object' ? { ...meta } : {};
  if (albumIds.length) payload.albumOrder = albumIds;
  else delete payload.albumOrder;
  if (kind === 'voice') {
    const att = attachmentId ? get('SELECT * FROM attachments WHERE id = ?', attachmentId) : null;
    if (!att) throw new HttpError(400, '语音消息缺少附件', 'voice_need_attachment');
    if (att.user_id !== userId) throw new HttpError(403, '不能使用他人附件', 'attachment_not_owner');
    if (att.message_id) throw new HttpError(400, '附件已归属其它消息', 'attachment_bound');
    if (!/^audio\//.test(String(att.mime || '')) && att.mime !== 'video/webm') throw new HttpError(400, '语音消息只接受音频文件', 'voice_bad_mime');
    const duration = Math.round(Number(payload.durationMs || 0));
    if (!Number.isFinite(duration) || duration < 300) throw new HttpError(400, '语音太短了', 'voice_too_short');
    if (duration > config.voiceMaxMs) {
      throw new HttpError(400, `语音上限 ${Math.round(config.voiceMaxMs / 1000)} 秒`, 'voice_too_long');
    }
    if (Number(att.size || 0) > config.maxUpload) throw new HttpError(400, '语音文件太大', 'voice_too_large');
    payload = { durationMs: duration, peaks: normalizePeaks(payload.peaks) };
  }
  if (kind === 'sticker') {
    const st = resolveSticker(String(body || ''));
    if (!st) throw new HttpError(400, '没有这个贴纸', 'unknown_sticker');
    body = st.id;
    attachmentId = null;
    payload = { sticker: { id: st.id, name: st.name, packId: st.packId, packName: st.packName, url: st.url } };
  }
  const clean = U.cleanText(body, config.maxMessageLength);
  if (kind === 'text' && !clean.trim()) throw new HttpError(400, '消息不能为空', 'empty_message');
  if (kind === 'text' && clean.length >= config.maxMessageLength) {
    throw new HttpError(400, `消息长度超过 ${config.maxMessageLength} 字`, 'message_too_long');
  }
  if (replyTo) {
    const parent = get('SELECT id, room_id FROM messages WHERE id = ? AND deleted_at IS NULL', replyTo);
    if (!parent || parent.room_id !== roomId) replyTo = null;
  }
  if (threadRoot) {
    const root = get('SELECT id, room_id, thread_root FROM messages WHERE id = ? AND deleted_at IS NULL', threadRoot);
    if (!root || root.room_id !== roomId) threadRoot = null;
    else threadRoot = root.thread_root || root.id;
  }
  const now = Date.now();
  // 秘密会话：新消息默认带 TTL，到期由服务端软删并广播 message:burned
  const secretRoom = roomRow(roomId);
  const ttlSec = secretRoom && secretRoom.secret_chat ? Number(secretRoom.ttl_seconds) || 0 : 0;
  if (ttlSec > 0) payload.ttlSeconds = ttlSec;
  const res = run(
    `INSERT INTO messages (room_id, user_id, body, kind, reply_to, thread_root, attachment_id, meta, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    roomId, userId, clean, kind, replyTo, threadRoot, primaryAtt, JSON.stringify(payload), now
  );
  const id = Number(res.lastInsertRowid);
  run('UPDATE rooms SET updated_at = ? WHERE id = ?', now, roomId);
  if (primaryAtt) run('UPDATE attachments SET message_id = ? WHERE id = ?', id, primaryAtt);
  for (const att of albumAtts) {
    if (att.id !== primaryAtt) run('UPDATE attachments SET message_id = ? WHERE id = ?', id, att.id);
  }
  if (ttlSec > 0) {
    run('INSERT INTO message_ttl (message_id, expire_at, created_at) VALUES (?, ?, ?)', id, now + ttlSec * 1000, now);
  }
  const created = get('SELECT * FROM messages WHERE id = ?', id);
  // Web Push：异步发送，失败不影响消息落库；没有订阅时是一次空查询
  if (notify) notifyNewMessage(created);
  return created;
}

function notifyNewMessage(message) {
  try { require('./push').notifyMessage(message); } catch (e) { console.warn('[push] 通知准备失败：', e.message); }
}

function createTextOnce({ roomId, userId, body, replyTo, requestId, preserveDraft }) {
  const hash = U.hmac(JSON.stringify([body, replyTo]), config.secret);
  const result = tx(() => {
    const claim = get(
      `INSERT INTO message_send_receipts (room_id, user_id, request_id, request_hash)
       VALUES (?, ?, ?, ?) ON CONFLICT (room_id, user_id, request_id) DO NOTHING RETURNING request_id`,
      roomId, userId, requestId, hash
    );
    if (!claim) {
      const prior = get('SELECT request_hash, message_id FROM message_send_receipts WHERE room_id = ? AND user_id = ? AND request_id = ?', roomId, userId, requestId);
      if (prior?.request_hash !== hash) throw new HttpError(409, '此次发送标识已用于另一条消息', 'send_id_conflict');
      const message = messageRow(prior.message_id);
      if (!message || message.deleted_at) throw new HttpError(410, '这条消息已发送过，现已删除或过期', 'send_already_removed');
      return { message, repeated: true };
    }
    const message = createMessage({ roomId, userId, body, replyTo, notify: false });
    run('UPDATE message_send_receipts SET message_id = ? WHERE room_id = ? AND user_id = ? AND request_id = ?', message.id, roomId, userId, requestId);
    if (!preserveDraft) clearDraft(userId, roomId);
    return { message, repeated: false };
  });
  if (!result.repeated) notifyNewMessage(result.message);
  return result;
}

function messageRow(id) {
  return get('SELECT * FROM messages WHERE id = ?', id)
    || get('SELECT * FROM messages_archive WHERE id = ?', id);
}

/** 按 id 取单条消息：主表查不到就去归档表，返回是否已归档（回捞/深链共用） */
function getMessageById(id, viewerId = null) {
  const msgId = U.clampInt(id, 1, Number.MAX_SAFE_INTEGER, 0);
  if (!msgId) return null;
  let row = get('SELECT * FROM messages WHERE id = ?', msgId);
  const archived = !row;
  if (!row) row = get('SELECT * FROM messages_archive WHERE id = ?', msgId);
  if (!row) return null;
  const room = get('SELECT * FROM rooms WHERE id = ?', row.room_id);
  if (!room || room.archived) return null;
  if (room.is_dm || room.is_private) {
    if (!viewerId || !isMember(room.id, viewerId)) return null;
  }
  const [message] = hydrateMessages([row], viewerId);
  return { ...message, roomId: room.id, archived, room: { id: room.id, name: room.name, slug: room.slug } };
}

/* ------------------------------ 话题串 ------------------------------ */

/** 解析一条消息所属话题的根消息（消息自身，或其 thread_root 指向的根） */
function threadRootOf(messageId) {
  const row = messageRow(messageId);
  if (!row) return null;
  return row.thread_root ? messageRow(row.thread_root) : row;
}

/** 话题串：根消息 + 串内回复（升序）；读取权限与单条消息一致 */
function getThread(rootId, viewerId, { before = null, after = null, limit = config.historyPageSize } = {}) {
  const root = messageRow(rootId);
  if (!root || root.deleted_at) return null;
  const room = get('SELECT * FROM rooms WHERE id = ?', root.room_id);
  if (!room || room.archived) return null;
  if ((room.is_dm || room.is_private) && !isMember(room.id, viewerId)) return null;
  const lim = U.clampInt(limit, 1, 100, config.historyPageSize);
  const bound = before ? U.clampInt(before, 1, Number.MAX_SAFE_INTEGER, null) : null;
  const forward = after !== null;
  const filter = forward ? 'WHERE m.id > ?' : bound === null ? '' : 'WHERE m.id < ?';
  const cursor = forward ? after : bound;
  const rows = all(
    `SELECT * FROM (SELECT * FROM messages WHERE thread_root = ? AND deleted_at IS NULL UNION ALL
                    SELECT * FROM messages_archive WHERE thread_root = ? AND deleted_at IS NULL) m
       ${filter} ORDER BY m.id ${forward ? 'ASC' : 'DESC'} LIMIT ?`,
    rootId, rootId, ...(cursor === null ? [] : [cursor]), lim + 1);
  const page = rows.slice(0, lim);
  if (!forward) page.reverse();
  return {
    root: hydrateMessages([root], viewerId)[0],
    messages: hydrateMessages(page, viewerId),
    hasMore: rows.length > lim,
  };
}

/** Reconcile only IDs provided by the client and scoped to the authorized discussion. */
function missingThreadReplies(rootId, ids) {
  if (!ids.length) return [];
  const ph = ids.map(() => '?').join(',');
  const rows = all(
    `SELECT id FROM messages WHERE thread_root = ? AND deleted_at IS NULL AND id IN (${ph})
     UNION ALL SELECT id FROM messages_archive WHERE thread_root = ? AND deleted_at IS NULL AND id IN (${ph})`,
    rootId, ...ids, rootId, ...ids);
  const live = new Set(rows.map(row => Number(row.id)));
  return ids.filter(id => !live.has(id));
}

/** 房间内有回复的话题列表：按最近一条回复倒序，供话题入口展示 */
function listRoomThreads(roomId, viewerId, { limit = 20 } = {}) {
  const lim = U.clampInt(limit, 1, 50, 20);
  const rows = all(
    `SELECT thread_root AS root_id, COUNT(*) AS cnt, MAX(id) AS last_id
       FROM (SELECT * FROM messages WHERE room_id = ? UNION ALL
             SELECT * FROM messages_archive WHERE room_id = ?) m
      WHERE thread_root IS NOT NULL AND m.deleted_at IS NULL
      GROUP BY thread_root ORDER BY last_id DESC LIMIT ?`, roomId, roomId, lim);
  const unreadMap = viewerId ? roomThreadUnread(viewerId, roomId) : new Map();
  const out = [];
  for (const r of rows) {
    const root = messageRow(r.root_id);
    if (!root || root.deleted_at) continue;
    const last = messageRow(r.last_id);
    out.push({
      root: hydrateMessages([root], viewerId)[0],
      replyCount: Number(r.cnt),
      unread: unreadMap.get(r.root_id) || 0,
      lastReply: last ? {
        id: last.id, body: (last.body || '').slice(0, 120),
        createdAt: last.created_at, userId: last.user_id,
      } : null,
    });
  }
  return out;
}

// 主表和归档表共同决定可见条数。版本号每新增或软删一条回复递增一次，
// 用来抵抗跨实例广播乱序，不把已经撤回的回复重新算回来。
function getThreadReplyStats(rootIds) {
  if (!rootIds.length) return new Map();
  const ph = rootIds.map(() => '?').join(',');
  const rows = all(
    `SELECT thread_root AS rid, COUNT(CASE WHEN deleted_at IS NULL THEN 1 END) AS live,
            COUNT(*) AS total FROM (
       SELECT thread_root, deleted_at FROM messages WHERE thread_root IN (${ph})
       UNION ALL
       SELECT thread_root, deleted_at FROM messages_archive WHERE thread_root IN (${ph})
     ) t GROUP BY thread_root`, ...rootIds, ...rootIds);
  return new Map(rows.map(({ rid, live, total }) => [Number(rid), {
    count: Number(live), revision: 2 * Number(total) - Number(live),
  }]));
}

function getThreadStats(rootId) {
  return getThreadReplyStats([rootId]).get(Number(rootId)) || { count: 0, revision: 0 };
}

/** 话题当前回复数（落库前判断是否首条回复用） */
function countThreadReplies(rootId) {
  return Number(get('SELECT COUNT(*) AS n FROM messages WHERE thread_root = ?', rootId).n);
}

/* --------------------------- 话题订阅与未读 --------------------------- */

/** 标记话题已读：进入话题即订阅，记录当前最新回复 id */
function markThreadRead(userId, rootId) {
  const last = get('SELECT MAX(id) AS id FROM messages WHERE thread_root = ?', rootId);
  const lastId = last && last.id ? last.id : 0;
  const now = Date.now();
  run(
    `INSERT INTO thread_reads (user_id, root_message_id, last_read_reply_id, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, root_message_id)
     DO UPDATE SET last_read_reply_id = excluded.last_read_reply_id, updated_at = excluded.updated_at`,
    userId, rootId, lastId, now
  );
  return { rootId, lastReadReplyId: lastId };
}

/** 话题未读数：已读位置之后、非自己、未删除的串内回复；未订阅（无已读记录）不计未读 */
function threadUnreadCount(userId, rootId) {
  const row = get(
    `SELECT COUNT(*) AS n FROM messages
      WHERE thread_root = ? AND deleted_at IS NULL AND user_id != ?
        AND id > COALESCE((SELECT last_read_reply_id FROM thread_reads
                            WHERE user_id = ? AND root_message_id = ?), 0)
        AND EXISTS (SELECT 1 FROM thread_reads WHERE user_id = ? AND root_message_id = ?)`,
    rootId, userId, userId, rootId, userId, rootId
  );
  return Number(row.n);
}

/** 房间内各话题未读数（viewer 视角），返回 Map rootId -> n */
function roomThreadUnread(userId, roomId) {
  const rows = all(
    `SELECT m.thread_root AS rid, COUNT(*) AS n FROM messages m
      WHERE m.room_id = ? AND m.thread_root IS NOT NULL AND m.deleted_at IS NULL AND m.user_id != ?
        AND m.id > COALESCE((SELECT last_read_reply_id FROM thread_reads tr
                              WHERE tr.user_id = ? AND tr.root_message_id = m.thread_root), 0)
        AND EXISTS (SELECT 1 FROM thread_reads tr2 WHERE tr2.user_id = ? AND tr2.root_message_id = m.thread_root)
      GROUP BY m.thread_root`,
    roomId, userId, userId, userId
  );
  const map = new Map();
  for (const r of rows) map.set(r.rid, Number(r.n));
  return map;
}

/** 全部话题未读总数（通知角标用） */
function threadUnreadTotal(userId) {
  const row = get(
    `SELECT COUNT(*) AS n FROM messages m
      WHERE m.thread_root IS NOT NULL AND m.deleted_at IS NULL AND m.user_id != ?
        AND m.id > COALESCE((SELECT last_read_reply_id FROM thread_reads tr
                              WHERE tr.user_id = ? AND tr.root_message_id = m.thread_root), 0)
        AND EXISTS (SELECT 1 FROM thread_reads tr2 WHERE tr2.user_id = ? AND tr2.root_message_id = m.thread_root)`,
    userId, userId, userId
  );
  return Number(row.n);
}

/** 话题订阅者（有 thread_reads 记录的用户）id 列表 */
function threadSubscribers(rootId) {
  return all('SELECT user_id FROM thread_reads WHERE root_message_id = ?', rootId).map((r) => r.user_id);
}

function editMessage(message, user, newBody) {
  if (!get('SELECT 1 AS x FROM messages WHERE id = ?', message.id)) {
    throw new HttpError(403, '已归档的消息是只读的，不能编辑', 'archived_message');
  }
  if (message.user_id !== user.id) {
    throw new HttpError(403, '只能编辑自己的消息', 'forbidden');
  }
  if (message.deleted_at) throw new HttpError(410, '消息已删除', 'deleted');
  if (!canEditWithinWindow(message, user)) {
    throw new HttpError(403, `超过 ${Math.round(config.editWindowMs / 60000)} 分钟的消息不能再改`, 'edit_window_expired');
  }
  const clean = U.cleanText(newBody, config.maxMessageLength).trim();
  if (!clean) throw new HttpError(400, '消息不能为空', 'empty_message');
  if (clean !== message.body) {
    const now = Date.now();
    run(
      `INSERT INTO message_edits (message_id, room_id, editor_id, body, edited_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      message.id, message.room_id, user.id, message.body,
      message.edited_at || message.created_at, now
    );
    const max = Math.max(1, Number(config.edits.maxVersions) || 20);
    run(
      `DELETE FROM message_edits WHERE message_id = ? AND id NOT IN (
         SELECT id FROM message_edits WHERE message_id = ? ORDER BY id DESC LIMIT ?
       )`,
      message.id, message.id, max
    );
  }
  run('UPDATE messages SET body = ?, edited_at = ? WHERE id = ?', clean, Date.now(), message.id);
  return messageRow(message.id);
}

/** 编辑历史：当前版本 + 被替换掉的旧版本（新到旧），权限与读取消息一致 */
function listMessageEdits(messageId, viewerId) {
  const row = messageRow(messageId);
  if (!row) return null;
  const room = get('SELECT * FROM rooms WHERE id = ?', row.room_id);
  if (!room || room.archived) return null;
  if ((room.is_dm || room.is_private) && !isMember(room.id, viewerId)) return null;
  if (row.deleted_at) throw new HttpError(410, '消息已删除', 'deleted');
  const rows = all(
    `SELECT e.*, u.id AS user_id, u.username, u.display_name, u.avatar_color, u.role, u.is_guest
       FROM message_edits e LEFT JOIN users u ON u.id = e.editor_id
      WHERE e.message_id = ? ORDER BY e.id DESC`, row.id
  );
  const current = hydrateMessages([row], viewerId)[0];
  return {
    current: {
      body: current.body,
      editedAt: current.editedAt,
      createdAt: current.createdAt,
      user: current.user,
    },
    history: rows.map((e) => ({
      body: e.body,
      editedAt: e.edited_at,
      editor: e.user_id ? publicUser({
        id: e.user_id,
        username: e.username,
        display_name: e.display_name,
        avatar_color: e.avatar_color,
        role: e.role,
        is_guest: e.is_guest,
      }) : null,
    })),
  };
}

/** 时间窗：本人只能在窗口内编辑/撤回，管理员与版主管理房间内容时不受限 */
function canEditWithinWindow(message, user) {
  if (user && user.role === 'admin') return true;
  const limit = Number(config.editWindowMs) || 0;
  if (limit <= 0) return true;
  return Date.now() - Number(message.created_at) <= limit;
}

function canRetractWithinWindow(message, user, room) {
  if (user && user.role === 'admin') return true;
  if (room && canModerate(room, user) && message.user_id !== user.id) return true;
  const limit = Number(config.retractWindowMs) || 0;
  if (limit <= 0) return true;
  return Date.now() - Number(message.created_at) <= limit;
}

function deleteMessage(message, user, room) {
  if (!get('SELECT 1 AS x FROM messages WHERE id = ?', message.id)) {
    throw new HttpError(403, '已归档的消息是只读的，不能删除', 'archived_message');
  }
  const canMod = room && canModerate(room, user);
  if (message.user_id !== user.id && !canMod && user.role !== 'admin') {
    throw new HttpError(403, '无权删除该消息', 'forbidden');
  }
  if (!canRetractWithinWindow(message, user, room)) {
    throw new HttpError(403, `超过 ${Math.round(config.retractWindowMs / 60000)} 分钟的消息不能再撤回`, 'retract_window_expired');
  }
  run('UPDATE messages SET deleted_at = ?, body = ?, attachment_id = NULL WHERE id = ?', Date.now(), '', message.id);
  // 相册附件一并解绑，避免已删消息仍带出图片
  run('UPDATE attachments SET message_id = NULL WHERE message_id = ?', message.id);
  // 消息已撤回就一并清掉旧版本，不留不可见的正文副本
  run('DELETE FROM message_edits WHERE message_id = ?', message.id);
  return messageRow(message.id);
}

/* --------------------------- 定时消失（阅后即焚） --------------------------- */

const TTL_SECONDS = new Set([60, 3600, 86400, 604800]);

function isValidTtlSeconds(value) {
  const n = Number(value);
  return Number.isInteger(n) && TTL_SECONDS.has(n);
}

function setMessageTtl(message, user, ttlSeconds) {
  if (!message || message.deleted_at) throw new HttpError(404, '消息不存在', 'not_found');
  if (!isValidTtlSeconds(ttlSeconds)) throw new HttpError(400, '不支持的消失时长（1 分钟 / 1 小时 / 1 天 / 7 天）', 'bad_ttl');
  const room = roomRow(message.room_id);
  if (!room || !isMember(room.id, user.id)) throw new HttpError(403, '请先加入该房间', 'not_member');
  if (message.user_id !== user.id && !canModerate(room, user) && user.role !== 'admin') {
    throw new HttpError(403, '无权为他人消息设置定时消失', 'forbidden');
  }
  const sec = Number(ttlSeconds);
  const now = Date.now();
  run(
    `INSERT INTO message_ttl (message_id, expire_at, created_at) VALUES (?, ?, ?)
     ON CONFLICT(message_id) DO UPDATE SET expire_at = excluded.expire_at`,
    message.id, now + sec * 1000, now
  );
  const meta = safeParseJson(message.meta, {});
  meta.ttlSeconds = sec;
  meta.burned = false;
  run('UPDATE messages SET meta = ? WHERE id = ?', JSON.stringify(meta), message.id);
  return messageRow(message.id);
}

function cancelMessageTtl(messageId) {
  run('DELETE FROM message_ttl WHERE message_id = ?', messageId);
}

/** 烧掉一条到期消息：先原子认领 TTL 行，再软删主表 / 归档表并解绑附件 */
function burnMessage(messageId, now = Date.now()) {
  const claim = run('DELETE FROM message_ttl WHERE message_id = ? AND expire_at <= ?', messageId, now);
  if (claim.changes !== 1) return null;
  const main = get('SELECT * FROM messages WHERE id = ?', messageId);
  const archive = get('SELECT * FROM messages_archive WHERE id = ?', messageId);
  const row = main || archive;
  if (!row) return null;
  const meta = safeParseJson(row.meta, {});
  meta.burned = true;
  const metaJson = JSON.stringify(meta);
  if (main) {
    run('UPDATE messages SET deleted_at = ?, body = ?, attachment_id = NULL, meta = ? WHERE id = ?',
      now, '', metaJson, messageId);
  }
  if (archive) {
    run('UPDATE messages_archive SET deleted_at = ?, body = ?, attachment_id = NULL, meta = ? WHERE id = ?',
      now, '', metaJson, messageId);
  }
  run('UPDATE attachments SET message_id = NULL WHERE message_id = ?', messageId);
  run('DELETE FROM message_edits WHERE message_id = ?', messageId);
  return { messageId, roomId: row.room_id, threadRoot: row.thread_root || null };
}

/** 启动补扫 + 周期清扫：返回本轮烧掉的消息（多实例下认领失败的会自动跳过） */
function sweepBurns(now = Date.now()) {
  const due = all('SELECT message_id FROM message_ttl WHERE expire_at <= ? ORDER BY expire_at ASC LIMIT 200', now);
  const burned = [];
  for (const d of due) {
    const r = burnMessage(d.message_id, now);
    if (r) burned.push(r);
  }
  return burned;
}

function setRoomSecret(roomId, secret, ttlSeconds) {
  const sec = secret ? Number(ttlSeconds) || 0 : 0;
  if (secret && !isValidTtlSeconds(sec)) throw new HttpError(400, '不支持的消失时长', 'bad_ttl');
  const now = Date.now();
  run('UPDATE rooms SET secret_chat = ?, ttl_seconds = ?, updated_at = ? WHERE id = ?',
    secret ? 1 : 0, sec, now, roomId);
  // 会话开关只影响之后发送的消息；已经承诺的逐条到期时间不变。
  return roomRow(roomId);
}

/* ------------------------------- 通话记录 ------------------------------- */

function callParticipantSnapshot(call) {
  return [...call.participants.values()].map((p) => ({
    userId: p.userId,
    media: p.media || 'audio',
    screen: !!p.screen,
    joinedAt: p.joinedAt,
  }));
}

function createCallLog({ roomId, initiatorId, kind, participants = [] }) {
  const res = run(
    `INSERT INTO call_logs (room_id, initiator_id, kind, started_at, end_reason, participants)
     VALUES (?, ?, ?, ?, 'active', ?)`,
    roomId, initiatorId, kind || 'audio', Date.now(), JSON.stringify(participants)
  );
  return get('SELECT * FROM call_logs WHERE id = ?', Number(res.lastInsertRowid));
}

function endCallLog(logId, reason, participants) {
  const row = get('SELECT * FROM call_logs WHERE id = ?', logId);
  if (!row) return null;
  const endedAt = Date.now();
  const duration = Math.max(0, Math.round((endedAt - row.started_at) / 1000));
  run(
    `UPDATE call_logs SET ended_at = ?, duration = ?, end_reason = ?, participants = ? WHERE id = ?`,
    endedAt, duration, reason, JSON.stringify(participants || []), logId
  );
  return get('SELECT * FROM call_logs WHERE id = ?', logId);
}

function updateCallLogParticipants(logId, participants) {
  run('UPDATE call_logs SET participants = ? WHERE id = ?', JSON.stringify(participants || []), logId);
}

function hydrateCallLog(row) {
  let participants = [];
  try { participants = JSON.parse(row.participants || '[]'); } catch { participants = []; }
  const enriched = participants.map((p) => {
    const u = p.userId ? get('SELECT * FROM users WHERE id = ?', p.userId) : null;
    return { ...p, user: u ? publicUser(u) : null };
  });
  return {
    id: row.id, roomId: row.room_id, initiatorId: row.initiator_id, kind: row.kind,
    startedAt: row.started_at, endedAt: row.ended_at, duration: row.duration,
    endReason: row.end_reason, participants: enriched,
  };
}

function listCallLogs(roomId) {
  const rows = all('SELECT * FROM call_logs WHERE room_id = ? ORDER BY started_at DESC LIMIT 50', roomId);
  return rows.map(hydrateCallLog);
}

function addSystemMessage(roomId, body, meta = {}) {
  const res = run(
    `INSERT INTO messages (room_id, user_id, body, kind, meta, created_at) VALUES (?, ?, ?, 'system', ?, ?)`,
    roomId, null, body, JSON.stringify(meta), Date.now()
  );
  return get('SELECT * FROM messages WHERE id = ?', Number(res.lastInsertRowid));
}

function toggleReaction(messageId, userId, emoji) {
  if (!get('SELECT 1 AS x FROM messages WHERE id = ?', messageId)) {
    throw new HttpError(403, '已归档的消息是只读的，不能追加反应', 'archived_message');
  }
  const clean = String(emoji || '').slice(0, 16);
  if (!clean) throw new HttpError(400, '缺少 emoji', 'bad_emoji');
  const existing = get('SELECT 1 AS x FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?', messageId, userId, clean);
  if (existing) {
    run('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?', messageId, userId, clean);
  } else {
    run('INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)', messageId, userId, clean, Date.now());
  }
  return hydrateMessages([messageRow(messageId)], userId)[0].reactions;
}

function markRead(roomId, userId, messageId) {
  const id = U.clampInt(messageId, 0, Number.MAX_SAFE_INTEGER, 0);
  run(
    `UPDATE room_members SET last_read_id = MAX(last_read_id, ?) WHERE room_id = ? AND user_id = ?`,
    id, roomId, userId
  );
  if (id > 0) {
    run(
      'INSERT OR IGNORE INTO read_receipts (message_id, user_id, read_at) VALUES (?, ?, ?)',
      id, userId, Date.now()
    );
  }
  return get('SELECT last_read_id FROM room_members WHERE room_id = ? AND user_id = ?', roomId, userId);
}

function readersOf(messageId) {
  return all(
    `SELECT u.id, u.display_name, u.username, r.read_at FROM read_receipts r
       JOIN users u ON u.id = r.user_id WHERE r.message_id = ? ORDER BY r.read_at`,
    messageId
  );
}

const SEARCH_KINDS = ['text', 'image', 'album', 'file', 'link'];

function matchesSearchFilters(item, viewerId, f) {
  if (f.mineOnly && item.userId !== viewerId) return false;
  if (f.author) {
    const a = String(f.author).toLowerCase();
    const u = item.user || {};
    const byName = (u.username || '').toLowerCase() === a || String(u.id) === a;
    const byDisplay = (u.displayName || '').toLowerCase().includes(a);
    if (!byName && !byDisplay) return false;
  }
  if (f.kind) {
    const atts = item.attachments || [];
    const img = atts.some((x) => String(x.mime || '').startsWith('image/'));
    const ok = f.kind === 'text' ? item.kind === 'text'
      : f.kind === 'image' ? item.kind === 'file' && img
      : f.kind === 'album' ? atts.length >= 2
      : f.kind === 'file' ? item.kind === 'file' && !img
      : f.kind === 'link' ? /https?:\/\//i.test(item.body || '')
      : true;
    if (!ok) return false;
  }
  if (f.from != null && Number(item.createdAt) < Number(f.from)) return false;
  if (f.to != null && Number(item.createdAt) > Number(f.to)) return false;
  return true;
}

function searchMessages(query, viewerId, { roomId = null, limit = 30, author = null, kind = null, from = null, to = null, mineOnly = false } = {}) {
  const raw = String(query || '').trim();
  if (!raw) return [];
  const lim = U.clampInt(limit, 1, 100, 30);
  // trigram 分词最少 3 个字符才走索引，1~2 个字符的查询退回 LIKE（数据量大时影响可接受）
  // PostgreSQL 没有 FTS5，统一走 ILIKE（有 pg_trgm 的 GIN 索引兜着）
  const useFts = raw.length >= 3 && !usePg;
  const like = `%${raw.replace(/[%_\\]/g, (c) => '\\' + c)}%`;
  const ftsQuery = `"${raw.replace(/"/g, '""')}"`;

  let rows;
  if (roomId) {
    rows = useFts
      ? all(
          `SELECT m.* FROM messages_fts f JOIN messages m ON m.id = f.rowid
            WHERE messages_fts MATCH ? AND m.room_id = ? AND m.deleted_at IS NULL AND m.body NOT LIKE 'e2e:%'
            ORDER BY m.id DESC LIMIT ?`, ftsQuery, roomId, lim
        )
      : all(
          `SELECT m.* FROM messages m WHERE m.room_id = ? AND m.deleted_at IS NULL AND m.body LIKE ? ESCAPE '\\' AND m.body NOT LIKE 'e2e:%'
            ORDER BY m.id DESC LIMIT ?`, roomId, like, lim
        );
  } else {
    rows = useFts
      ? all(
          `SELECT m.* FROM messages_fts f
             JOIN messages m ON m.id = f.rowid
             JOIN rooms r ON r.id = m.room_id
            WHERE messages_fts MATCH ? AND m.deleted_at IS NULL AND m.body NOT LIKE 'e2e:%' AND r.secret_chat = 0
              AND (r.is_dm = 0 OR EXISTS (SELECT 1 FROM room_members rm WHERE rm.room_id = r.id AND rm.user_id = ?))
            ORDER BY m.id DESC LIMIT ?`, ftsQuery, viewerId || 0, lim
        )
      : all(
          `SELECT m.* FROM messages m
             JOIN rooms r ON r.id = m.room_id
            WHERE m.deleted_at IS NULL AND m.body LIKE ? ESCAPE '\\' AND m.body NOT LIKE 'e2e:%'
              AND (r.is_dm = 0 OR EXISTS (SELECT 1 FROM room_members rm WHERE rm.room_id = r.id AND rm.user_id = ?))
            ORDER BY m.id DESC LIMIT ?`, like, viewerId || 0, lim
        );
  }
  // 归档表也要查，否则「归档 = 搜不到」就不算冷热分离
  const archiveRows = searchArchive(raw, viewerId, { roomId, limit: lim });
  const seen = new Set(rows.map((m) => m.id));
  for (const m of archiveRows) if (!seen.has(m.id)) { rows.push(m); seen.add(m.id); }
  rows.sort((a, b) => b.id - a.id);
  rows = rows.slice(0, lim);

  const items = hydrateMessages(rows, viewerId).map((m) => ({ ...m, roomName: null }));
  for (const m of items) {
    const r = get('SELECT name, slug FROM rooms WHERE id = ?', m.roomId);
    m.roomName = r ? r.name : '';
    m.roomSlug = r ? r.slug : '';
  }
  return items.filter((m) => matchesSearchFilters(m, viewerId, { author, kind, from, to, mineOnly }));
}

/** 归档区搜索：与主表同款规则（>=3 字符走 FTS，否则 LIKE；端到端加密的正文不参与） */
function searchArchive(raw, viewerId, { roomId = null, limit = 30 } = {}) {
  const useFts = raw.length >= 3 && !usePg;
  const like = `%${raw.replace(/[%_\\]/g, (c) => '\\' + c)}%`;
  const ftsQuery = `"${raw.replace(/"/g, '""')}"`;
  if (roomId) {
    return useFts
      ? all(`SELECT m.* FROM messages_archive_fts f JOIN messages_archive m ON m.id = f.rowid
              WHERE messages_archive_fts MATCH ? AND m.room_id = ? AND m.deleted_at IS NULL AND m.body NOT LIKE 'e2e:%'
              ORDER BY m.id DESC LIMIT ?`, ftsQuery, roomId, limit)
      : all(`SELECT m.* FROM messages_archive m WHERE m.room_id = ? AND m.deleted_at IS NULL
              AND m.body LIKE ? ESCAPE '\\' AND m.body NOT LIKE 'e2e:%'
              ORDER BY m.id DESC LIMIT ?`, roomId, like, limit);
  }
  return useFts
    ? all(`SELECT m.* FROM messages_archive_fts f
             JOIN messages_archive m ON m.id = f.rowid
             JOIN rooms r ON r.id = m.room_id
            WHERE messages_archive_fts MATCH ? AND m.deleted_at IS NULL AND m.body NOT LIKE 'e2e:%' AND r.secret_chat = 0
              AND (r.is_dm = 0 OR EXISTS (SELECT 1 FROM room_members rm WHERE rm.room_id = r.id AND rm.user_id = ?))
            ORDER BY m.id DESC LIMIT ?`, ftsQuery, viewerId || 0, limit)
    : all(`SELECT m.* FROM messages_archive m
             JOIN rooms r ON r.id = m.room_id
            WHERE m.deleted_at IS NULL AND m.body LIKE ? ESCAPE '\\' AND m.body NOT LIKE 'e2e:%' AND r.secret_chat = 0
              AND (r.is_dm = 0 OR EXISTS (SELECT 1 FROM room_members rm WHERE rm.room_id = r.id AND rm.user_id = ?))
            ORDER BY m.id DESC LIMIT ?`, like, viewerId || 0, limit);
}

/* ------------------------------ 消息收藏 ------------------------------ */

function addBookmark(userId, messageId, roomId) {
  if (get('SELECT 1 AS x FROM message_bookmarks WHERE user_id = ? AND message_id = ?', userId, messageId)) return true;
  const count = Number(get('SELECT COUNT(*) AS n FROM message_bookmarks WHERE user_id = ?', userId).n);
  if (count >= config.bookmarks.maxPerUser) {
    throw new HttpError(409, `最多收藏 ${config.bookmarks.maxPerUser} 条消息`, 'bookmark_limit');
  }
  run(
    'INSERT OR IGNORE INTO message_bookmarks (user_id, message_id, room_id, created_at) VALUES (?, ?, ?, ?)',
    userId, messageId, roomId, Date.now()
  );
  return true;
}

function removeBookmark(userId, messageId) {
  if (!get('SELECT 1 AS x FROM message_bookmarks WHERE user_id = ? AND message_id = ?', userId, messageId)) return false;
  run('DELETE FROM message_bookmarks WHERE user_id = ? AND message_id = ?', userId, messageId);
  return true;
}

function listBookmarks(userId, { q = '', roomId = null, limit = 50 } = {}) {
  const raw = String(q || '').trim();
  const lim = U.clampInt(limit, 1, 200, 50);
  const params = [userId];
  let where = ` WHERE b.user_id = ? AND r.archived = 0 AND m.deleted_at IS NULL
    AND ((r.is_dm = 0 AND r.is_private = 0) OR EXISTS (
      SELECT 1 FROM room_members rm WHERE rm.room_id = r.id AND rm.user_id = b.user_id
    ))`;
  if (roomId) { where += ' AND b.room_id = ?'; params.push(Number(roomId)); }
  if (raw) {
    const like = `%${raw.replace(/[%_\\]/g, (c) => '\\' + c)}%`;
    where += " AND m.body LIKE ? ESCAPE '\\' AND m.body NOT LIKE 'e2e:%'";
    params.push(like);
  }
  const rows = all(
    `SELECT b.created_at AS bookmarked_at, m.*, r.name AS room_name, r.slug AS room_slug
       FROM message_bookmarks b
       JOIN (SELECT * FROM messages UNION ALL SELECT * FROM messages_archive) m ON m.id = b.message_id
       JOIN rooms r ON r.id = m.room_id
       ${where}
      ORDER BY b.created_at DESC, b.message_id DESC LIMIT ?`,
    ...params, lim
  );
  if (!rows.length) return [];
  const hydrated = hydrateMessages(rows, userId);
  return hydrated.map((m, i) => ({
    ...m,
    bookmarked: true,
    bookmarkedAt: rows[i].bookmarked_at,
    roomName: rows[i].room_name,
    roomSlug: rows[i].room_slug,
  }));
}

/* ------------------------------ 跨端草稿 ------------------------------ */

function getDraft(userId, roomId) {
  const row = get('SELECT * FROM drafts WHERE user_id = ? AND room_id = ?', userId, roomId);
  return row ? { body: row.body, updatedAt: row.updated_at } : null;
}

function saveDraft(userId, roomId, body) {
  const raw = String(body == null ? '' : body);
  if (raw.length > config.draftMaxLength) {
    throw new HttpError(400, `草稿长度超过 ${config.draftMaxLength} 字`, 'draft_too_long');
  }
  const text = U.cleanText(raw, config.draftMaxLength).trim();
  if (!text) {
    run('DELETE FROM drafts WHERE user_id = ? AND room_id = ?', userId, roomId);
    return null;
  }
  const now = Date.now();
  run(
    `INSERT INTO drafts (user_id, room_id, body, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, room_id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
    userId, roomId, text, now
  );
  return getDraft(userId, roomId);
}

function clearDraft(userId, roomId) {
  run('DELETE FROM drafts WHERE user_id = ? AND room_id = ?', userId, roomId);
}

/* ------------------------------ 通知中心 ------------------------------ */

const LASTREAD_CTE = `
  WITH lastread AS (
    SELECT m2.room_id AS room_id, MAX(rr.message_id) AS last_id
      FROM read_receipts rr JOIN messages m2 ON m2.id = rr.message_id
     WHERE rr.user_id = ?
     GROUP BY m2.room_id
  )`;

function notifications(userId, { filter = 'unread', roomId = null, limit = 30 } = {}) {
  const lim = U.clampInt(limit, 1, 100, 30);
  const me = get('SELECT username, display_name FROM users WHERE id = ?', userId);
  const params = [userId]; // CTE 里的 lastread 先占一个占位符
  let where = ' WHERE mem.user_id = ? AND m.id > COALESCE(lr.last_id, 0) AND m.deleted_at IS NULL AND m.user_id != ?';
  params.push(userId, userId);
  if (roomId) { where += ' AND m.room_id = ?'; params.push(Number(roomId)); }
  if (filter === 'dm') where += ' AND r.is_dm = 1';
  if (filter === 'mention') {
    where += ' AND (m.body LIKE ? ESCAPE \'\\\' OR m.body LIKE ? ESCAPE \'\\\')';
    params.push(`%@${(me.username || '').replace(/[%_\\]/g, (c) => '\\' + c)}%`, `%@${(me.display_name || '').replace(/[%_\\]/g, (c) => '\\' + c)}%`);
  }

  const rows = all(
    `${LASTREAD_CTE}
     SELECT m.*, r.name AS room_name, r.slug AS room_slug, r.is_dm AS is_dm, r.is_private AS is_private
       FROM messages m
       JOIN rooms r ON r.id = m.room_id
       JOIN room_members mem ON mem.room_id = m.room_id
       LEFT JOIN lastread lr ON lr.room_id = m.room_id
     ${where}
     ORDER BY m.id DESC LIMIT ?`,
    ...params, lim
  );

  const items = rows.map((m) => ({
    id: m.id,
    roomId: m.room_id,
    roomName: m.room_name,
    roomSlug: m.room_slug,
    isDm: !!m.is_dm,
    userId: m.user_id,
    displayName: (get('SELECT display_name FROM users WHERE id = ?', m.user_id) || {}).display_name || '某人',
    body: m.body.slice(0, 200),
    kind: m.kind,
    createdAt: m.created_at,
    mention: !!(me && (m.body.includes(`@${me.username}`) || m.body.includes(`@${me.display_name}`))),
  }));

  return { items, counts: notificationCounts(userId, me) };
}

function notificationCounts(userId, me = null) {
  const who = me || get('SELECT username, display_name FROM users WHERE id = ?', userId);
  const unread = get(
    `${LASTREAD_CTE}
     SELECT COUNT(*) AS n FROM messages m
       JOIN rooms r ON r.id = m.room_id
       JOIN room_members mem ON mem.room_id = m.room_id
       LEFT JOIN lastread lr ON lr.room_id = m.room_id
     WHERE mem.user_id = ? AND m.id > COALESCE(lr.last_id, 0) AND m.deleted_at IS NULL AND m.user_id != ?`,
    userId, userId, userId
  ).n;
  const mentions = get(
    `${LASTREAD_CTE}
     SELECT COUNT(*) AS n FROM messages m
       JOIN room_members mem ON mem.room_id = m.room_id
       LEFT JOIN lastread lr ON lr.room_id = m.room_id
     WHERE mem.user_id = ? AND m.id > COALESCE(lr.last_id, 0) AND m.deleted_at IS NULL AND m.user_id != ?
       AND (m.body LIKE ? ESCAPE '\\' OR m.body LIKE ? ESCAPE '\\')`,
    userId, userId, userId,
    `%@${(who.username || '').replace(/[%_\\]/g, (c) => '\\' + c)}%`,
    `%@${(who.display_name || '').replace(/[%_\\]/g, (c) => '\\' + c)}%`
  ).n;
  const dms = get(
    `${LASTREAD_CTE}
     SELECT COUNT(*) AS n FROM messages m
       JOIN rooms r ON r.id = m.room_id
       JOIN room_members mem ON mem.room_id = m.room_id
       LEFT JOIN lastread lr ON lr.room_id = m.room_id
     WHERE mem.user_id = ? AND m.id > COALESCE(lr.last_id, 0) AND m.deleted_at IS NULL AND m.user_id != ? AND r.is_dm = 1`,
    userId, userId, userId
  ).n;
  return { total: unread, mention: mentions, dm: dms };
}

function markAllNotificationsRead(userId) {
  const now = Date.now();
  const rooms = all('SELECT room_id FROM room_members WHERE user_id = ?', userId);
  let marked = 0;
  for (const { room_id: rid } of rooms) {
    const last = get('SELECT MAX(id) AS id FROM messages WHERE room_id = ?', rid);
    if (!last || !last.id) continue;
    const res = run('INSERT OR IGNORE INTO read_receipts (message_id, user_id, read_at) VALUES (?, ?, ?)', last.id, userId, now);
    marked += res.changes || 0;
  }
  return { marked, counts: notificationCounts(userId) };
}

/* ------------------------------- 私信 ------------------------------- */

function findDm(userId, peerId) {
  return get(
    `SELECT r.* FROM rooms r
       JOIN room_members a ON a.room_id = r.id AND a.user_id = ?
       JOIN room_members b ON b.room_id = r.id AND b.user_id = ?
      WHERE r.is_dm = 1 LIMIT 1`,
    userId, peerId
  ) || null;
}

function openDm(userId, peerId, opts = {}) {
  if (userId === peerId) throw new HttpError(400, '不能和自己私信', 'bad_peer');
  const peer = get('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', peerId);
  if (!peer) throw new HttpError(404, '用户不存在', 'user_not_found');
  const existing = get(
    `SELECT r.* FROM rooms r
       JOIN room_members a ON a.room_id = r.id AND a.user_id = ?
       JOIN room_members b ON b.room_id = r.id AND b.user_id = ?
      WHERE r.is_dm = 1 LIMIT 1`,
    userId, peerId
  );
  if (existing) return existing;
  const wantSecret = !!opts.secret;
  const ttlSec = wantSecret ? (Number(opts.ttlSeconds) || 3600) : 0;
  if (wantSecret && !isValidTtlSeconds(ttlSec)) throw new HttpError(400, '不支持的消失时长', 'bad_ttl');
  const now = Date.now();
  const roomId = tx(() => {
    const res = run(
      `INSERT INTO rooms (slug, name, topic, category, is_dm, secret_chat, ttl_seconds, created_at, updated_at)
       VALUES (?, ?, '', 'dm', 1, ?, ?, ?, ?)`,
      `dm-${U.shortId(10)}`, `DM:${userId}:${peerId}`, wantSecret ? 1 : 0, ttlSec, now, now
    );
    const id = Number(res.lastInsertRowid);
    addMember(id, userId, 'member');
    addMember(id, peerId, 'member');
    return id;
  });
  return get('SELECT * FROM rooms WHERE id = ?', roomId);
}

function listDms(userId) {
  const rows = all(
    `SELECT r.* FROM rooms r JOIN room_members m ON m.room_id = r.id
      WHERE m.user_id = ? AND r.is_dm = 1 AND r.archived = 0
      ORDER BY r.updated_at DESC`,
    userId
  );
  return rows.map((room) => {
    const peerId = dmPeer(room.id, userId);
    const peer = peerId ? get('SELECT * FROM users WHERE id = ?', peerId) : null;
    const base = roomPublic(room, userId);
    return { ...base, peer: peer ? publicUser(peer) : null };
  });
}

/* ------------------------------- 投票 / 置顶 ------------------------------- */

function createPoll({ roomId, userId, question, options, multiple = false }) {
  const q = U.cleanText(question, 200).trim();
  const opts = (Array.isArray(options) ? options : [])
    .map((o) => U.cleanText(String(o), 80).trim())
    .filter(Boolean)
    .slice(0, 10);
  if (!q) throw new HttpError(400, '投票问题不能为空', 'bad_poll');
  if (opts.length < 2) throw new HttpError(400, '投票至少需要两个选项', 'bad_poll');
  return tx(() => {
    const msg = createMessage({
      roomId, userId, kind: 'poll', body: q,
      meta: { poll: true },
    });
    run(
      'INSERT INTO polls (message_id, question, options, multiple, closed) VALUES (?, ?, ?, ?, 0)',
      msg.id, q, JSON.stringify(opts), multiple ? 1 : 0
    );
    return msg;
  });
}

function votePoll(messageId, userId, optionIdx) {
  const poll = get('SELECT * FROM polls WHERE message_id = ?', messageId);
  if (!poll) throw new HttpError(404, '投票不存在', 'no_poll');
  if (poll.closed) throw new HttpError(400, '投票已结束', 'poll_closed');
  const opts = safeParseJson(poll.options, []);
  const idx = Number(optionIdx);
  if (!Number.isInteger(idx) || idx < 0 || idx >= opts.length) {
    throw new HttpError(400, '选项无效', 'bad_option');
  }
  const already = get('SELECT 1 AS x FROM poll_votes WHERE message_id = ? AND user_id = ? AND option_idx = ?', messageId, userId, idx);
  if (already) {
    run('DELETE FROM poll_votes WHERE message_id = ? AND user_id = ? AND option_idx = ?', messageId, userId, idx);
  } else {
    if (!poll.multiple) {
      run('DELETE FROM poll_votes WHERE message_id = ? AND user_id = ?', messageId, userId);
    }
    run('INSERT INTO poll_votes (message_id, user_id, option_idx, created_at) VALUES (?, ?, ?, ?)', messageId, userId, idx, Date.now());
  }
  return messageRow(messageId);
}

function setPinned(roomId, messageId, pinned, userId) {
  if (pinned) {
    run('INSERT OR IGNORE INTO pins (room_id, message_id, pinned_by, created_at) VALUES (?, ?, ?, ?)',
      roomId, messageId, userId, Date.now());
  } else {
    run('DELETE FROM pins WHERE room_id = ? AND message_id = ?', roomId, messageId);
  }
  return messageRow(messageId);
}

function listPins(roomId, viewerId) {
  const rows = all(
    `SELECT m.* FROM pins p JOIN messages m ON m.id = p.message_id
      WHERE p.room_id = ? AND m.deleted_at IS NULL ORDER BY p.created_at DESC LIMIT 50`,
    roomId
  );
  return hydrateMessages(rows, viewerId);
}

/* ------------------------------- 管理 ------------------------------- */

function stats() {
  const c = (sql, ...p) => get(sql, ...p).c;
  return {
    users: c('SELECT COUNT(*) AS c FROM users WHERE deleted_at IS NULL'),
    online: c("SELECT COUNT(*) AS c FROM users WHERE presence != 'offline'"),
    rooms: c('SELECT COUNT(*) AS c FROM rooms WHERE is_dm = 0'),
    dms: c('SELECT COUNT(*) AS c FROM rooms WHERE is_dm = 1'),
    messages: c('SELECT COUNT(*) AS c FROM messages WHERE deleted_at IS NULL'),
    messagesToday: c('SELECT COUNT(*) AS c FROM messages WHERE created_at > ?', Date.now() - 86400000),
    uploads: c('SELECT COUNT(*) AS c FROM attachments'),
    banned: c('SELECT COUNT(*) AS c FROM users WHERE banned_until > ?', Date.now()),
    uptimeSec: Math.floor(process.uptime()),
    dbSize: (() => { try { return require('node:fs').statSync(config.dbPath).size; } catch { return 0; } })(),
  };
}

function auditCategory(action) {
  const a = String(action || '');
  if (/^(login|logout|register|password|session|oauth|totp|webauthn)/.test(a)) return 'auth';
  if (/^(room|message|sticker|poll|invite|filter)/.test(a)) return 'content';
  if (/^(admin|broadcast)/.test(a)) return 'admin';
  if (/^(archive|backup|restore)/.test(a)) return 'data';
  if (/^(upload|security|permission|rate|auth)/.test(a)) return 'security';
  return 'general';
}

function auditLevel(action, explicit) {
  if (explicit) return explicit;
  const a = String(action || '');
  if (/\.alert$|\.blocked$/.test(a)) return 'alert';
  if (/\.(fail|failed|deny|denied|reject|rejected|expired|limited)$/.test(a)) return 'warn';
  return 'info';
}

function audit(actorId, action, target = '', meta = {}, ip = '', opts = {}) {
  const category = opts.category || auditCategory(action);
  const level = auditLevel(action, opts.level);
  run('INSERT INTO audit_log (actor_id, action, target, meta, ip, category, level, ua, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    actorId || null, String(action).slice(0, 80), String(target).slice(0, 120), JSON.stringify(meta || {}),
    String(ip).slice(0, 60), category, level, String(opts.ua || '').slice(0, 200), Date.now());
}

/** 清理超过保留期的审计记录；返回删除条数 */
function purgeAudit(beforeMs) {
  const res = run('DELETE FROM audit_log WHERE created_at < ?', Number(beforeMs) || 0);
  return res.changes || 0;
}

module.exports = {
  roomRow, requireRoom, isMember, memberRole, canModerate, canPost, isBannedFromRoom, dmPeer,
  roomPublic, listRooms, createRoom, addMember, joinRoom, leaveRoom, setMemberRole, roomMembers, updateRoom,
  setRoomMute, muteState, setDnd, setQuietHours,
  getMessages, createMessage, createTextOnce, messageRow, getMessageById, hydrateMessages, editMessage, deleteMessage,
  setMessageTtl, cancelMessageTtl, burnMessage, sweepBurns, setRoomSecret, isValidTtlSeconds, TTL_SECONDS,
  toggleReaction, markRead, readersOf, searchMessages, addBookmark, removeBookmark, listBookmarks,
  listMessageEdits,
  openDm, findDm, listDms, getFilteredMessages, MESSAGE_KINDS, SEARCH_KINDS,
  createCallLog, endCallLog, updateCallLogParticipants, listCallLogs, addSystemMessage, callParticipantSnapshot,
  resolveSticker, listStickerPacks, createSticker, deleteSticker,
  listFilterViews, createFilterView, deleteFilterView,
  createPoll, votePoll, setPinned, listPins, stats, audit, purgeAudit, auditCategory, messageIds,
  canEditWithinWindow, canRetractWithinWindow,
  notifications, notificationCounts, markAllNotificationsRead,
  threadRootOf, getThread, missingThreadReplies, listRoomThreads, countThreadReplies, getThreadStats,
  markThreadRead, threadUnreadCount, roomThreadUnread, threadUnreadTotal, threadSubscribers,
  listFolders, getFolder, createFolder, updateFolder, deleteFolder, reorderFolders,
  folderMatchesRoom, folderUnreadBadge, FOLDER_MAX_PER_USER, FOLDER_TYPES, folderExistsAny,
  getDraft, saveDraft, clearDraft,
};
