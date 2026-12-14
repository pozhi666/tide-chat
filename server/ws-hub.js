'use strict';
const cluster = require('./cluster');
/**
 * WebSocket 实时层。
 * 职责：连接鉴权、在线状态、房间订阅与广播、正在输入、已读、
 *      表情反应、WebRTC 信令转发、心跳保活。
 * 所有业务规则复用 repo.js，避免与 HTTP 层不一致。
 */
const { WebSocketServer } = require('ws');
const config = require('./config');
const transport = require('./rtc-transport');
const { all, get, run } = require('./db');
const U = require('./util');
const repo = require('./repo');
const metrics = require('./metrics');
const auth = require('./auth');
const rl = require('./ratelimit');

const HEARTBEAT_MS = 30000;
const TYPING_TTL = 6000;
const RING_MS = 35000;
const MAX_RING_ICE = 64;

class Hub {
  constructor(server) {
    this.wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024, perMessageDeflate: false });
    /** userId -> Set<ws> */
    this.sockets = new Map();
    /** ws -> client state */
    this.clients = new Map();
    /** roomId -> Set<userId> (订阅者) */
    this.rooms = new Map();
    this.typingTimers = new Map();
    /** roomId -> { id, hostId, startedAt, participants: Map<userId, {...}> } */
    this.calls = new Map();
    this.wss.on('connection', (ws, req) => this.onConnection(ws, req));
    this.heartbeat = setInterval(() => this.tick(), HEARTBEAT_MS);
    this.heartbeat.unref?.();
  }

  /* --------------------------- 连接生命周期 --------------------------- */

  onConnection(ws, req) {
    const url = new URL(req.url, 'http://localhost');
    const token = url.searchParams.get('token');
    let user = null;
    if (token) user = auth.userFromToken(token);
    if (user && auth.isBanned(user)) {
      this.rawSend(ws, { type: 'error', code: 'banned', message: '账号已被封禁' });
      return ws.close(4003, 'banned');
    }

    metrics.inc('ws_connections_total', 'WebSocket 连接总数');
    const state = {
      id: U.shortId(8),
      ws,
      user,
      rooms: new Set(),
      alive: true,
      ip: req.socket.remoteAddress,
      sessionId: user ? user.session_id || null : null,
      authedAt: user ? Date.now() : 0,
      lastActiveAt: Date.now(),
      windowStart: Date.now(),
      windowCount: 0,
    };
    this.clients.set(ws, state);

    ws.on('pong', () => { state.alive = true; });
    ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
      this.onMessage(state, msg).catch((err) => {
        this.rawSend(ws, { type: 'error', code: err.code || 'error', message: err.message || '操作失败' });
      });
    });
    ws.on('close', () => this.onClose(state));
    ws.on('error', () => this.onClose(state));

    if (user) {
      this.register(state, user);
    } else {
      this.rawSend(ws, { type: 'hello', needAuth: true, server: config.version });
    }
  }

  register(state, user) {
    state.user = user;
    state.authedAt = Date.now();
    state.lastActiveAt = Date.now();
    if (!this.sockets.has(user.id)) this.sockets.set(user.id, new Set());
    this.sockets.get(user.id).add(state.ws);

    run('UPDATE users SET presence = ?, last_seen_at = ? WHERE id = ?', 'online', Date.now(), user.id);

    // 自动订阅已加入的房间
    for (const row of all('SELECT room_id FROM room_members WHERE user_id = ?', user.id)) {
      this.subscribe(state, row.room_id, true);
    }

    this.rawSend(state.ws, {
      type: 'ready',
      user: auth.publicUser(get('SELECT * FROM users WHERE id = ?', user.id), { self: true }),
      rooms: repo.listRooms(user.id),
      dms: repo.listDms(user.id),
      onlineUserIds: this.onlineUserIds().filter((id) => id === user.id || !this.isPresenceHidden(id)),
      serverTime: Date.now(),
    });
    this.restoreCalls(state);
    this.broadcastPresenceOf(get('SELECT * FROM users WHERE id = ?', user.id));
  }

  onClose(state) {
    if (!this.clients.has(state.ws)) return;
    metrics.gauge('ws_active_connections', '当前 WebSocket 连接数', this.clients.size - 1);
    this.clients.delete(state.ws);
    const user = state.user;
    if (!user) return;
    const set = this.sockets.get(user.id);
    if (set) {
      set.delete(state.ws);
      if (set.size === 0) {
        this.sockets.delete(user.id);
        run('UPDATE users SET presence = ?, last_seen_at = ? WHERE id = ?', 'offline', Date.now(), user.id);
        this.broadcastPresenceOf(get('SELECT * FROM users WHERE id = ?', user.id));
      }
    }
    for (const roomId of state.rooms) {
      if (this.removeRoomSubscription(state, roomId)) this.clearTyping(roomId, user.id);
    }
    // A call belongs to the tab that dialed or answered, not every tab that subscribes.
    for (const [roomId,call] of this.calls) {
      if (call.directPeer) {
        if (call.socketOwners.get(user.id) !== state.id) continue;
        this.endDirectCall(call, call.acceptedAt ? 'ended' : 'missed', user.id, 'disconnected');
        continue;
      }
      if (call.socketOwners?.get(user.id) !== state.id) continue;
      const snapshot = repo.callParticipantSnapshot(call);
      call.participants.delete(user.id);
      const room = repo.roomRow(roomId);
      if (room?.is_dm || !call.participants.size) this.finishCall(call, call.acceptedAt ? 'ended' : 'missed', snapshot);
      else this.sendCallState(call);
      this.broadcastRoom(roomId, { type:'call:left',callId:call.id,roomId,userId:user.id });
    }
  }

  /* ------------------------------ 收发 ------------------------------ */

  rawSend(ws, payload) {
    if (ws.readyState !== 1) return;
    try { ws.send(JSON.stringify(payload)); } catch { /* ignore */ }
  }

  sendToUser(userId, payload) {
    const sent = this.localSendToUser(userId, payload);
    cluster.publishUser(userId, payload);
    return sent;
  }

  localSendToUser(userId, payload) {
    const set = this.sockets.get(userId);
    if (!set) return 0;
    let n = 0;
    for (const ws of set) {
      // A newly added member must receive messages before opening the room. This
      // runs on every node that delivers the user event, not just the creator's.
      if (payload.type === 'room:joined') {
        const state = this.clients.get(ws);
        if (!state || !this.subscribe(state, payload.room?.id, true)) continue;
      }
      this.rawSend(ws, payload);
      n++;
    }
    return n;
  }

  broadcastRoom(roomId, payload, exceptUserId = null) {
    const sent = this.localBroadcastRoom(roomId, payload, exceptUserId);
    cluster.publishRoom(roomId, payload, exceptUserId);
    return sent;
  }

  sendDiscussionUnread(roomId, rootId, revision, exceptUserId = null) {
    for (const userId of repo.threadSubscribers(rootId)) {
      if (userId === exceptUserId || !repo.isMember(roomId, userId)) continue;
      this.sendToUser(userId, { type: 'thread:unread', roomId, rootId, revision,
        unread: repo.threadUnreadCount(userId, rootId) });
    }
  }

  publishMessageRemoval(type, roomId, messageId, threadRoot) {
    const discussion = threadRoot ? { rootId: threadRoot, ...repo.getThreadStats(threadRoot) } : null;
    this.broadcastRoom(roomId, { type, roomId, messageId, discussion });
    if (discussion) this.sendDiscussionUnread(roomId, threadRoot, discussion.revision);
    return discussion;
  }

  localBroadcastRoom(roomId, payload, exceptUserId = null) {
    if ((payload.type === 'member:leave' || payload.type === 'member:kick' || payload.type === 'member:ban') &&
        Number.isInteger(payload.userId)) {
      // A delayed cluster event may arrive after the member has already rejoined.
      if (repo.isMember(roomId, payload.userId)) return 0;
      this.removeMemberRoomSubscriptions(roomId, payload.userId);
    }
    const subs = this.rooms.get(roomId);
    if (!subs || !subs.size) return 0;
    const data = JSON.stringify(payload);
    let sent = 0;
    for (const userId of subs) {
      if (exceptUserId && userId === exceptUserId) continue;
      const set = this.sockets.get(userId);
      if (!set) continue;
      for (const ws of set) {
        if (ws.readyState === 1 && this.clients.get(ws)?.rooms.has(roomId)) {
          try { ws.send(data); sent++; } catch { /* ignore */ }
        }
      }
    }
    return sent;
  }

  broadcastGlobal(payload) {
    this.localBroadcastGlobal(payload);
    cluster.publishGlobal(payload);
  }

  localBroadcastGlobal(payload) {
    if (payload.type === 'room:deleted') {
      for (const userId of this.rooms.get(payload.roomId) || []) {
        this.removeMemberRoomSubscriptions(payload.roomId, userId);
      }
    }
    const data = JSON.stringify(payload);
    for (const state of this.clients.values()) {
      if (state.ws.readyState === 1) { try { state.ws.send(data); } catch { /* ignore */ } }
    }
  }

  broadcastPresenceOf(row) {
    if (!row) return;
    this.localPresence(row);
    cluster.publishPresence(row);
  }

  localPresence(row) {
    if (!row) return;
    // 隐私：nobody 对他人不暴露在线状态与最后上线时间，前端按 hidden 显示「未知」
    const hidden = row.presence_visibility === 'nobody';
    const roomsOfUser = all('SELECT room_id FROM room_members WHERE user_id = ?', row.id).map((r) => r.room_id);
    const payload = {
      type: 'presence',
      userId: row.id,
      presence: hidden ? 'offline' : row.presence,
      statusText: hidden ? '' : (row.status_text || ''),
      displayName: row.display_name,
      lastSeenAt: hidden ? 0 : (row.last_seen_at || 0),
      hidden,
    };
    const seen = new Set();
    for (const roomId of roomsOfUser) {
      const subs = this.rooms.get(roomId);
      if (!subs) continue;
      for (const uid of subs) {
        if (seen.has(uid)) continue;
        seen.add(uid);
        this.sendToUser(uid, payload);
      }
    }
  }

  onlineUserIds() {
    return [...new Set([...this.sockets.keys(), ...cluster.remoteUserIds()])];
  }

  /** 隐私：nobody 用户对他人隐藏在线状态（自己除外） */
  isPresenceHidden(userId) {
    const row = get('SELECT presence_visibility FROM users WHERE id = ?', userId);
    return !!row && row.presence_visibility === 'nobody';
  }

  localOnlineUserIds() {
    return [...this.sockets.keys()];
  }

  onlineCount() {
    return this.onlineUserIds().length;
  }

  /** 某账号当前在线连接数（多端聚合：>0 即在线） */
  connectionCount(userId) {
    return this.sockets.get(userId)?.size || 0;
  }

  /** 收到其它实例转发来的事件：只在本机投递，不再转发，避免回环 */
  callParticipants(call) {
    return [...call.participants.values()].map((p) => {
      const row = get('SELECT * FROM users WHERE id = ?', p.userId);
      return { ...p, user: row ? auth.publicUser(row) : { id: p.userId, displayName: `用户${p.userId}` } };
    });
  }

  callState(call, ended = false) {
    return {
      type: 'call:state',
      callId: call.id,
      roomId: call.roomId,
      hostId: call.hostId,
      transport: transport.current().describe(),
      participants: ended ? [] : this.callParticipants(call),
    };
  }

  sendCallState(call, ended = false) {
    this.broadcastRoom(call.roomId, this.callState(call, ended));
  }

  restoreCalls(state) {
    for (const call of this.calls.values()) {
      if (!state.rooms.has(call.roomId)) continue;
      if (!call.directPeer) {
        if (call.participants.size) this.rawSend(state.ws, this.callState(call));
        continue;
      }
      if (call.directPeer !== state.user.id || call.acceptedAt || Date.now() >= call.ringUntil ||
          !repo.isMember(call.roomId,call.initiatorId)) continue;
      // A DM rings only while the dialing socket is still alive. Never replay an
      // accepted or ended call, or fan a replay out to the recipient's other tabs.
      const from = auth.publicUser(get('SELECT * FROM users WHERE id = ?',call.initiatorId));
      const signal = {from,roomId:call.roomId,callId:call.id,media:call.media};
      this.rawSend(state.ws,{type:'call:invite',...signal});
      if (call.ringOffer) this.rawSend(state.ws,{type:'call:offer',...signal,sdp:call.ringOffer});
      for (const candidate of call.ringIce) this.rawSend(state.ws,{type:'call:ice',...signal,candidate});
    }
  }

  recordCallJoin(call, user, media) {
    if (!call.logId) {
      const log = repo.createCallLog({ roomId: call.roomId, initiatorId: user.id, kind: media, participants: [] });
      call.logId = log.id;
      call.initiatorId = user.id;
    }
    call.participants.set(user.id, {
      userId: user.id, media: media || 'audio', screen: false, joinedAt: Date.now(),
    });
    if (call.participants.size >= 2 && !call.acceptedAt) call.acceptedAt = Date.now();
    repo.updateCallLogParticipants(call.logId, repo.callParticipantSnapshot(call));
  }

  endDirectCall(call, outcome, actorId, reason, type = 'call:hangup') {
    const users = [call.initiatorId, call.directPeer];
    const payload = fromId => ({ type, roomId:call.roomId, callId:call.id, reason,
      from:auth.publicUser(get('SELECT * FROM users WHERE id = ?',fromId)) });
    this.finishCall(call,outcome);
    for (const id of users) this.sendToUser(id,payload(id === actorId ? users.find(uid=>uid!==id) : actorId));
  }

  finishCall(call, reason, snapshot) {
    if (!call || this.calls.get(call.roomId) !== call) return;
    clearTimeout(call.ringTimer);
    const participants = snapshot || repo.callParticipantSnapshot(call);
    const log = repo.endCallLog(call.logId, reason, participants);
    const text = this.callSystemText(reason, log && log.duration);
    const row = repo.addSystemMessage(call.roomId, text, {
      callId: call.id, endReason: reason, duration: log ? log.duration : 0,
    });
    const hydrated = repo.hydrateMessages([row], call.initiatorId)[0];
    this.broadcastRoom(call.roomId, { type: 'message:new', message: hydrated, roomId: call.roomId });
    this.calls.delete(call.roomId);
    if (!call.directPeer) this.sendCallState(call,true);
  }

  callSystemText(reason, duration) {
    const mm = Math.floor((duration || 0) / 60);
    const ss = String((duration || 0) % 60).padStart(2, '0');
    switch (reason) {
      case 'rejected': return '对方拒绝了通话';
      case 'cancelled': return '通话已取消';
      case 'missed': return '未接来电';
      case 'ended': return `通话已结束 · ${mm}:${ss}`;
      default: return '通话已结束';
    }
  }

  handleClusterEvent(body) {
    if (!body) return;
    const { presence, kick, roomId, userIds, global, payload, exceptUserId } = body;
    if (presence) { this.localPresence(presence); return; }
    if (kick) { this.disconnectUser(kick.userId, kick.reason || '该账号在其它设备退出', true); return; }
    if (global && payload) this.localBroadcastGlobal(payload);
    if (roomId != null && payload) this.localBroadcastRoom(roomId, payload, exceptUserId);
    if (Array.isArray(userIds) && payload) {
      for (const id of userIds) this.localSendToUser(Number(id), payload);
    }
  }

  disconnectSession(sessionId, reason = '该设备已被远程登出') {
    for (const ws of [...this.clients.keys()]) {
      const state = this.clients.get(ws);
      if (state && state.sessionId === sessionId) {
        this.rawSend(ws, { type: 'error', code: 'session_revoked', message: reason });
        try { ws.close(4001, 'session revoked'); } catch { /* ignore */ }
      }
    }
  }

  disconnectUser(userId, reason = '连接已断开', fromRemote = false) {
    const set = this.sockets.get(userId);
    if (!fromRemote) cluster.publishKick(userId, reason);
    if (!set) return;
    for (const ws of set) {
      this.rawSend(ws, { type: 'error', code: 'kicked', message: reason });
      try { ws.close(4001, 'kicked'); } catch { /* ignore */ }
    }
  }

  subscribe(state, roomId, silent = false) {
    const id = Number(roomId);
    if (!Number.isInteger(id) || id <= 0) return false;
    if (!state.user) return false;
    if (!repo.isMember(id, state.user.id)) return false;
    state.rooms.add(id);
    if (!this.rooms.has(id)) this.rooms.set(id, new Set());
    this.rooms.get(id).add(state.user.id);
    if (!silent) this.rawSend(state.ws, { type: 'subscribed', roomId: id });
    return true;
  }

  /** Returns true only when this account has lost its final subscription to the room on this instance. */
  removeRoomSubscription(state, roomId) {
    if (!state.rooms.delete(roomId) || !state.user) return false;
    const userId = state.user.id;
    for (const ws of this.sockets.get(userId) || []) {
      if (this.clients.get(ws)?.rooms.has(roomId)) return false;
    }
    const subs = this.rooms.get(roomId);
    subs?.delete(userId);
    if (!subs?.size) this.rooms.delete(roomId);
    return true;
  }

  removeMemberRoomSubscriptions(roomId, userId) {
    for (const ws of this.sockets.get(userId) || []) {
      const state = this.clients.get(ws);
      if (state) this.removeRoomSubscription(state, roomId);
    }
    this.clearTyping(roomId, userId);
  }

  unsubscribe(state, roomId) {
    const id = Number(roomId);
    if (this.removeRoomSubscription(state, id)) this.clearTyping(id, state.user.id);
    this.rawSend(state.ws, { type: 'unsubscribed', roomId: id });
  }

  /* ------------------------------ 限流 ------------------------------ */

  checkRate(state, rule = 'message') {
    const now = Date.now();
    if (now - state.windowStart > 10000) {
      state.windowStart = now;
      state.windowCount = 0;
    }
    state.windowCount++;
    if (state.windowCount > 40) {
      throw Object.assign(new Error('发送太快，慢一点'), { code: 'rate_limited' });
    }
    if (state.user) {
      const r = rl.check(rule, 'ws:' + state.user.id);
      if (!r.ok) throw Object.assign(new Error('发送太频繁，请稍后再试'), { code: 'rate_limited' });
    }
  }

  /* ---------------------------- 消息处理 ---------------------------- */

  async onMessage(state, msg) {
    if (!state.user) {
      if (msg.type === 'auth') {
        const user = auth.userFromToken(msg.token);
        if (!user) { this.rawSend(state.ws, { type: 'error', code: 'unauthorized', message: '登录状态失效' }); return; }
        if (auth.isBanned(user)) {
          this.rawSend(state.ws, { type: 'error', code: 'banned', message: '账号已被封禁' });
          return state.ws.close(4003, 'banned');
        }
        this.register(state, user);
        return;
      }
      if (msg.type === 'ping') { this.rawSend(state.ws, { type: 'pong', t: Date.now() }); return; }
      this.rawSend(state.ws, { type: 'error', code: 'unauthorized', message: '请先登录' });
      return;
    }

    const user = state.user;

    switch (msg.type) {
      case 'ping':
        state.lastActiveAt = Date.now();
        this.rawSend(state.ws, { type: 'pong', t: Date.now(), serverTime: Date.now() });
        run('UPDATE users SET last_seen_at = ? WHERE id = ?', Date.now(), user.id);
        return;

      case 'subscribe': {
        if (!this.subscribe(state, msg.roomId)) {
          this.rawSend(state.ws, { type: 'error', code: 'not_member', message: '请先加入该房间' });
        }
        return;
      }

      case 'unsubscribe':
        this.unsubscribe(state, msg.roomId);
        return;

      case 'message': {
        this.checkRate(state);
        state.lastActiveAt = Date.now();
        const room = repo.requireRoom(msg.roomId);
        if (!repo.isMember(room.id, user.id)) throw Object.assign(new Error('请先加入该房间'), { code: 'not_member' });
        const targetId = msg.dmTo ? Number(msg.dmTo) : null;
        let roomId = room.id;
        if (targetId && room.is_dm) {
          // DM：确保是这两个人的会话
          const peer = repo.dmPeer(room.id, user.id);
          if (peer !== targetId) throw Object.assign(new Error('私信对象不匹配'), { code: 'bad_peer' });
        }
        if (typeof msg.body === 'string' && msg.body.startsWith('/') && repo.tryCommand) {
          const cmd = repo.tryCommand(room, user, msg.body);
          if (cmd) {
            this.broadcastRoom(roomId, { type: 'message:new', message: cmd.message, roomId });
            if (cmd.roomUpdated) {
              this.broadcastRoom(roomId, { type: 'room:update', room: repo.roomPublic(repo.roomRow(roomId), user.id) });
            }
            return;
          }
        }
        const row = repo.createMessage({
          roomId,
          userId: user.id,
          body: msg.body,
          kind: ['text', 'file'].includes(msg.kind) ? msg.kind : 'text',
          replyTo: msg.replyTo ? Number(msg.replyTo) : null,
          threadRoot: msg.threadRoot ? Number(msg.threadRoot) : null,
          attachmentId: msg.attachmentId ? String(msg.attachmentId) : null,
          attachmentIds: Array.isArray(msg.attachmentIds) ? msg.attachmentIds : [],
          meta: msg.meta && typeof msg.meta === 'object' ? msg.meta : {},
        });
        repo.clearDraft(user.id, roomId);
        const hydrated = repo.hydrateMessages([row], user.id)[0];
        this.subscribe(state, roomId, true);
        run('UPDATE room_members SET last_read_id = MAX(last_read_id, ?) WHERE room_id = ? AND user_id = ?', row.id, roomId, user.id);
        this.broadcastRoom(roomId, { type: 'message:new', message: hydrated, roomId });
        if (row.thread_root) {
          this.broadcastRoom(roomId, { type: 'thread:new', roomId, rootId: row.thread_root, message: hydrated });
          this.sendDiscussionUnread(roomId, row.thread_root, hydrated.threadRevision, user.id);
        }
        // 通知未订阅但属于该房间的成员（用于侧栏未读数）
        for (const m of all('SELECT user_id FROM room_members WHERE room_id = ? AND user_id != ?', roomId, user.id)) {
          if (!this.rooms.get(roomId)?.has(m.user_id)) {
            this.sendToUser(m.user_id, { type: 'room:activity', roomId, message: { id: row.id, body: row.body.slice(0, 80), kind: row.kind, createdAt: row.created_at } });
          }
        }
        return;
      }

      case 'edit': {
        const row = repo.messageRow(Number(msg.messageId));
        if (!row) throw Object.assign(new Error('消息不存在'), { code: 'not_found' });
        repo.editMessage(row, user, msg.body);
        const hydrated = repo.hydrateMessages([repo.messageRow(row.id)], user.id)[0];
        this.broadcastRoom(row.room_id, { type: 'message:update', message: hydrated });
        return;
      }

      case 'delete': {
        const row = repo.messageRow(Number(msg.messageId));
        if (!row) throw Object.assign(new Error('消息不存在'), { code: 'not_found' });
        const room = repo.roomRow(row.room_id);
        repo.deleteMessage(row, user, room);
        this.publishMessageRemoval('message:delete', row.room_id, row.id, row.thread_root);
        return;
      }

      case 'react': {
        const row = repo.messageRow(Number(msg.messageId));
        if (!row || row.deleted_at) throw Object.assign(new Error('消息不存在'), { code: 'not_found' });
        if (!repo.isMember(row.room_id, user.id)) throw Object.assign(new Error('请先加入房间'), { code: 'not_member' });
        const reactions = repo.toggleReaction(row.id, user.id, msg.emoji);
        this.broadcastRoom(row.room_id, { type: 'message:reaction', messageId: row.id, roomId: row.room_id, reactions });
        return;
      }

      case 'typing': {
        const roomId = Number(msg.roomId);
        if (!state.rooms.has(roomId)) return;
        if (!this.rooms.has(roomId)) return;
        const selfRow = get('SELECT share_typing FROM users WHERE id = ?', user.id);
        if (selfRow && !selfRow.share_typing) return; // 隐私：关闭后不上报正在输入
        this.broadcastRoom(roomId, {
          type: 'typing',
          roomId,
          userId: user.id,
          displayName: user.display_name,
          typing: !!msg.typing,
        }, user.id);
        this.scheduleTypingClear(roomId, user.id);
        return;
      }

      case 'read': {
        const roomId = Number(msg.roomId);
        if (!repo.isMember(roomId, user.id)) return;
        const r = repo.markRead(roomId, user.id, msg.messageId);
        this.sendToUser(user.id, { type: 'read:ack', roomId, lastReadId: r ? r.last_read_id : 0 });
        this.broadcastRoom(roomId, {
          type: 'read',
          roomId,
          userId: user.id,
          lastReadId: r ? r.last_read_id : 0,
        }, user.id);
        return;
      }

      case 'presence': {
        const status = ['online', 'away', 'busy', 'offline'].includes(msg.presence) ? msg.presence : 'online';
        run('UPDATE users SET presence = ? WHERE id = ?', status, user.id);
        state.user = get('SELECT * FROM users WHERE id = ?', user.id);
        this.broadcastPresenceOf(state.user);
        return;
      }

      case 'status': {
        const text = U.cleanText(msg.statusText, 80).trim();
        run('UPDATE users SET status_text = ? WHERE id = ?', text, user.id);
        this.broadcastPresenceOf(get('SELECT * FROM users WHERE id = ?', user.id));
        return;
      }

      /* ------------------------- WebRTC 信令 ------------------------- */
      case 'call:join': {
        const roomId = Number(msg.roomId);
        if (!roomId) return;
        const room = repo.roomRow(roomId);
        if (!room) return this.rawSend(state.ws, { type: 'error', code: 'not_found', message: '房间不存在' });
        if (room.kind === 'channel') {
          return this.rawSend(state.ws, { type: 'error', code: 'channel_no_call', message: '频道不支持通话' });
        }
        if (!repo.isMember(roomId, user.id)) {
          return this.rawSend(state.ws, { type: 'error', code: 'not_member', message: '请先加入房间再发起通话' });
        }
        let impl;
        try {
          impl = transport.current();
        } catch (e) {
          return this.rawSend(state.ws, { type: 'error', code: 'rtc_misconfigured', message: e.message });
        }
        let call = this.calls.get(roomId);
        if (!call) {
          call = {
            id: U.shortId(10), roomId, hostId: user.id, startedAt: Date.now(),
            participants: new Map(), acceptedAt: null, logId: null, initiatorId: user.id,
          };
          this.calls.set(roomId, call);
        }
        if (!call.participants.has(user.id) && call.participants.size >= impl.maxParticipants()) {
          return this.rawSend(state.ws, { type: 'error', code: 'call_full', message: `这通通话最多 ${impl.maxParticipants()} 人` });
        }
        call.socketOwners ||= new Map();
        call.socketOwners.set(user.id,state.id);
        this.recordCallJoin(call, user, msg.media === 'video' ? 'video' : 'audio');
        this.sendCallState(call);
        let joinInfo = null;
        if (impl.serverMedia && impl.joinInfo) {
          try {
            joinInfo = await impl.joinInfo({ roomId, user });
          } catch (e) {
            call.participants.delete(user.id);
            this.sendCallState(call);
            return this.rawSend(state.ws, {
              type: 'error',
              code: e.code || 'sfu_error',
              message: e.message || '媒体服务器不可用',
            });
          }
        }
        this.rawSend(state.ws, {
          type: 'call:joined',
          callId: call.id,
          roomId,
          self: user.id,
          transport: transport.current().describe(),
          ...(joinInfo ? { sfu: joinInfo } : {}),
          participants: this.callParticipants(call),
        });
        return;
      }

      case 'call:leave': {
        const roomId = Number(msg.roomId);
        const call = this.calls.get(roomId);
        if (!call) return;
        const snapshot = repo.callParticipantSnapshot(call);
        call.participants.delete(user.id);
        const room = repo.roomRow(roomId);
        if (room?.is_dm || !call.participants.size) this.finishCall(call, call.acceptedAt ? 'ended' : 'cancelled', snapshot);
        else this.sendCallState(call);
        this.broadcastRoom(roomId, { type: 'call:left', callId: call.id, roomId, userId: user.id });
        return;
      }

      case 'call:screen': {
        const roomId = Number(msg.roomId);
        const call = this.calls.get(roomId);
        const p = call && call.participants.get(user.id);
        if (!p) return;
        p.screen = !!msg.on;
        this.sendCallState(call);
        return;
      }

      case 'call:invite': {
        const roomId = msg.roomId ? Number(msg.roomId) : null;
        const targetId = Number(msg.to);
        if (!roomId || !Number.isSafeInteger(targetId) || targetId === user.id) return;
        const room = repo.roomRow(roomId);
        if (!room?.is_dm || !repo.isMember(roomId,user.id) || !repo.isMember(roomId,targetId)) {
          return this.rawSend(state.ws,{type:'call:reject',roomId,callId:msg.callId || null,reason:'unavailable'});
        }
        const requestedId = typeof msg.callId === 'string' && /^[a-zA-Z0-9_-]{8,64}$/.test(msg.callId) ? msg.callId : null;
        if (this.calls.has(roomId)) {
          return this.rawSend(state.ws,{type:'call:reject',roomId,callId:requestedId,reason:'busy'});
        }
        const media = msg.media === 'video' ? 'video' : 'audio';
        const call = {
          media, ringUntil:Date.now()+RING_MS, ringOffer:null, ringIce:[],
          id:requestedId || U.shortId(10), roomId, hostId:user.id, startedAt:Date.now(), participants:new Map(),
          acceptedAt:null, logId:null, initiatorId:user.id, directPeer:targetId, socketOwners:new Map([[user.id,state.id]]),
        };
        this.calls.set(roomId,call);
        this.recordCallJoin(call,user,media);
        call.ringTimer = setTimeout(()=>{
          if (this.calls.get(roomId) === call && !call.acceptedAt) this.endDirectCall(call,'missed',user.id,'no_answer');
        },RING_MS);
        call.ringTimer.unref?.();
        const from = auth.publicUser(get('SELECT * FROM users WHERE id = ?',user.id));
        this.sendToUser(targetId,{ type:'call:invite',from,roomId,media,callId:call.id });
        return;
      }

      case 'call:offer':
      case 'call:ice':
      case 'call:answer': {
        const roomId = msg.roomId ? Number(msg.roomId) : null;
        const call = roomId ? this.calls.get(roomId) : null;
        const targetId = Number(msg.to);
        if (!call?.directPeer && roomId && repo.roomRow(roomId)?.is_dm) return;
        if (call?.directPeer) {
          const expectedPeer = user.id === call.initiatorId ? call.directPeer : user.id === call.directPeer ? call.initiatorId : null;
          if (targetId !== expectedPeer || (msg.callId && msg.callId !== call.id)) return;
          const owner = call.socketOwners.get(user.id);
          if (owner && owner !== state.id) return;
          if (!call.acceptedAt) {
            if (Date.now() >= call.ringUntil) {
              this.endDirectCall(call,'missed',call.initiatorId,'no_answer');
              return;
            }
            if (user.id === call.initiatorId) {
              // Retain only this ringing call's bounded offer and ICE candidates in RAM.
              // ICE may arrive before its offer during local description setup.
              if (msg.type === 'call:offer' && msg.sdp?.type === 'offer' && typeof msg.sdp.sdp === 'string' &&
                  msg.sdp.sdp.length <= 65536) call.ringOffer = {type:'offer',sdp:msg.sdp.sdp};
              if (msg.type === 'call:ice' && typeof msg.candidate?.candidate === 'string' &&
                  JSON.stringify(msg.candidate).length <= 4096 && call.ringIce.length < MAX_RING_ICE)
                call.ringIce.push(msg.candidate);
            }
          }
          if (msg.type === 'call:answer') {
            call.socketOwners.set(user.id,state.id);
            this.recordCallJoin(call,user,msg.media || 'audio');
            clearTimeout(call.ringTimer);
            call.ringOffer = null;
            call.ringIce = [];
            // Other ringing tabs for the recipient must not remain actionable.
            for (const ws of this.sockets.get(user.id) || []) if (ws !== state.ws) {
              this.rawSend(ws,{type:'call:hangup',roomId,callId:call.id,reason:'answered_elsewhere',
                from:auth.publicUser(get('SELECT * FROM users WHERE id = ?',targetId))});
            }
          }
        } else if (call && msg.type === 'call:answer') {
          this.recordCallJoin(call,user,msg.media || 'audio');
        }
        if (!targetId) return;
        const from = auth.publicUser(get('SELECT * FROM users WHERE id = ?', user.id));
        this.sendToUser(targetId, {
          type: msg.type, from, roomId, sdp: msg.sdp || null, candidate: msg.candidate || null,
          media: msg.media || 'audio', reason: msg.reason || null, callId: call?.directPeer ? call.id : msg.callId || null,
        });
        return;
      }

      case 'call:hangup': {
        const roomId = msg.roomId ? Number(msg.roomId) : null;
        const call = roomId ? this.calls.get(roomId) : null;
        if (call?.directPeer) {
          if (call.socketOwners.get(user.id) !== state.id || (msg.callId && msg.callId !== call.id)) return;
          this.endDirectCall(call,call.acceptedAt ? 'ended' : 'cancelled',user.id,'hangup');
          return;
        }
        if (call) {
          const snapshot = repo.callParticipantSnapshot(call);
          call.participants.delete(user.id);
          const room = repo.roomRow(roomId);
          if (room?.is_dm || !call.participants.size) this.finishCall(call, call.acceptedAt ? 'ended' : 'cancelled', snapshot);
          else this.sendCallState(call);
        }
        const targetId = Number(msg.to);
        if (!targetId) return;
        const from = auth.publicUser(get('SELECT * FROM users WHERE id = ?', user.id));
        this.sendToUser(targetId, {
          type: msg.type, from, roomId, sdp: msg.sdp || null, candidate: msg.candidate || null,
          media: msg.media || 'audio', reason: msg.reason || null, callId: msg.callId || null,
        });
        return;
      }

      case 'call:reject': {
        const roomId = msg.roomId ? Number(msg.roomId) : null;
        const call = roomId ? this.calls.get(roomId) : null;
        if (call?.directPeer) {
          if (user.id !== call.directPeer || call.acceptedAt || (msg.callId && msg.callId !== call.id)) return;
          this.endDirectCall(call,'rejected',user.id,msg.reason || 'declined','call:reject');
          return;
        }
        if (call) this.finishCall(call, 'rejected');
        const targetId = Number(msg.to);
        if (!targetId) return;
        const from = auth.publicUser(get('SELECT * FROM users WHERE id = ?', user.id));
        this.sendToUser(targetId, {
          type: msg.type, from, roomId, sdp: msg.sdp || null, candidate: msg.candidate || null,
          media: msg.media || 'audio', reason: msg.reason || null, callId: msg.callId || null,
        });
        return;
      }

      case 'profile:update': {
        const updated = get('SELECT * FROM users WHERE id = ?', user.id);
        state.user = updated;
        this.broadcastPresenceOf(updated);
        return;
      }

      default:
        this.rawSend(state.ws, { type: 'error', code: 'unknown_type', message: `未知消息类型：${msg.type}` });
    }
  }

  scheduleTypingClear(roomId, userId) {
    const key = `${roomId}:${userId}`;
    const prev = this.typingTimers.get(key);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.typingTimers.delete(key);
      this.broadcastRoom(roomId, { type: 'typing', roomId, userId, typing: false });
    }, TYPING_TTL);
    timer.unref?.();
    this.typingTimers.set(key, timer);
  }

  clearTyping(roomId, userId) {
    const key = `${roomId}:${userId}`;
    const t = this.typingTimers.get(key);
    if (t) { clearTimeout(t); this.typingTimers.delete(key); }
  }

  tick() {
    for (const [ws, state] of this.clients) {
      if (!state.alive) {
        try { ws.terminate(); } catch { /* ignore */ }
        this.onClose(state);
        continue;
      }
      state.alive = false;
      try { ws.ping(); } catch { /* ignore */ }
    }
    // 清理长时间无响应的游客
    const cutoff = Date.now() - 12 * 3600 * 1000;
    for (const state of this.clients.values()) {
      if (state.user && state.user.is_guest && state.authedAt < cutoff) {
        try { state.ws.close(4008, 'idle'); } catch { /* ignore */ }
      }
    }
  }

  close() {
    clearInterval(this.heartbeat);
    for (const ws of this.clients.keys()) {
      try { ws.close(1001, 'server shutdown'); } catch { /* ignore */ }
    }
    this.wss.close();
  }
}

module.exports = { Hub };
