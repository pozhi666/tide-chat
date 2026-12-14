'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-subscriptions-'));
process.env.STORAGE = 'sqlite';
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'room-subscriptions.db');
process.env.SECRET = 'local-room-subscriptions-fixture-0123456789';
const repo = require('../server/repo');
const { db } = require('../server/db');
const { Hub } = require('../server/ws-hub');

const hub = Object.assign(Object.create(Hub.prototype), {
  clients: new Map(), sockets: new Map(), rooms: new Map(), typingTimers: new Map(),
});
const original = repo.isMember;
let isMember = true;
repo.isMember = () => isMember;
const roomId = 5;
function add(userId) {
  const messages = [], ws = { readyState: 1, send: raw => messages.push(JSON.parse(raw)) };
  const state = { user: { id: userId }, ws, rooms: new Set() };
  if (!hub.sockets.has(userId)) hub.sockets.set(userId, new Set());
  hub.sockets.get(userId).add(ws);
  hub.clients.set(ws, state);
  assert.ok(hub.subscribe(state, roomId, true));
  return { messages, state };
}
try {
  const a = add(101), b = add(101), c = add(102);
  hub.handleClusterEvent({ roomId, payload: { type: 'member:leave', userId: 101 } });
  assert.ok(a.state.rooms.has(roomId) && b.state.rooms.has(roomId));
  assert.equal(c.messages.length, 0);
  console.log('✓ 忽略已重新加入成员的迟到退房事件');

  hub.handleClusterEvent({ roomId, exceptUserId: 101, payload: { type: 'member:role' } });
  assert.equal(a.messages.length + b.messages.length, 0);
  assert.equal(c.messages.length, 1);
  console.log('✓ 对等节点的订阅广播保留排除账号范围');

  hub.handleClusterEvent({ global: true, payload: { type: 'room:deleted', roomId } });
  assert.equal(hub.rooms.has(roomId), false);
  assert.ok([a, b, c].every(({ state }) => !state.rooms.has(roomId)));
  console.log('✓ 删除房间同步清除每条连接的订阅');

  const d = add(101);
  isMember = false;
  hub.handleClusterEvent({ roomId, payload: { type: 'member:leave', userId: 101 } });
  assert.equal(d.state.rooms.has(roomId), false);
  console.log('✓ 实际退房清除成员订阅');
} finally {
  repo.isMember = original;
  db.close();
  fs.rmSync(tmp, { force: true, recursive: true });
}
