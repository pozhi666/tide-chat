'use strict';
/**
 * 多实例互联：进程内维护对等节点列表，把本机产生的实时事件转发给其它实例。
 * 不依赖 Redis 之类的中间件——同一个部署里几个 node 进程互相 POST 即可。
 *
 * 约定：只有「本机产生」的事件才会转发；收到的事件只在本机投递，不再二次转发，
 * 因此不会出现回环风暴。在线状态用心跳快照汇总，15 秒没心跳就认为对方挂了。
 */
const http = require('node:http');
const config = require('./config');
const U = require('./util');

const INSTANCE_ID = U.shortId(10);
const PEERS = (config.peers || [])
  .map((p) => String(p).replace(/\/+$/, ''))
  .filter((p) => /^https?:\/\//.test(p));
const ENABLED = PEERS.length > 0;
const HEARTBEAT_MS = 4000;
const EXPIRE_MS = 15000;

/** instanceId -> { ids:Set<number>, at:number } */
const remote = new Map();
let onChange = () => {};

function enabled() { return ENABLED; }

function post(peer, route, body) {
  const data = Buffer.from(JSON.stringify(body));
  return new Promise((resolve) => {
    let req;
    try {
      req = http.request(`${peer}${route}`, {
        method: 'POST',
        timeout: 2000,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': data.length,
          'X-Tide-Internal': config.internalSecret,
          'X-Tide-Instance': INSTANCE_ID,
        },
      }, (res) => { res.resume(); res.on('end', resolve); res.on('error', resolve); });
    } catch { return resolve(); }
    req.on('error', resolve);
    req.on('timeout', () => { req.destroy(); resolve(); });
    req.end(data);
  });
}

function fanout(route, body) {
  if (!ENABLED) return;
  const payload = { ...body, from: INSTANCE_ID };
  for (const peer of PEERS) post(peer, route, payload);
}

function publishRoom(roomId, payload, exceptUserId = null) { fanout('/internal/event', { roomId, payload, exceptUserId }); }
function publishUser(userId, payload) { fanout('/internal/event', { userIds: [userId], payload }); }
function publishGlobal(payload) { fanout('/internal/event', { global: true, payload }); }
function publishPresence(row) { fanout('/internal/event', { presence: row }); }
function publishKick(userId, reason) { fanout('/internal/event', { kick: { userId, reason } }); }

/** 收到对端的心跳快照 */
function acceptHeartbeat(instanceId, ids) {
  if (!instanceId || instanceId === INSTANCE_ID) return;
  remote.set(instanceId, { ids: new Set(ids.map(Number)), at: Date.now() });
  onChange();
}

/** 对端实例报告了在线状态变化（单用户） */
function acceptPresence(instanceId, userId, online) {
  if (!instanceId || instanceId === INSTANCE_ID) return;
  const cur = remote.get(instanceId) || { ids: new Set(), at: Date.now() };
  if (online) cur.ids.add(Number(userId));
  else cur.ids.delete(Number(userId));
  cur.at = Date.now();
  remote.set(instanceId, cur);
  onChange();
}

function remoteUserIds() {
  const now = Date.now();
  const out = new Set();
  for (const [id, entry] of remote) {
    if (now - entry.at > EXPIRE_MS) { remote.delete(id); continue; }
    for (const uid of entry.ids) out.add(uid);
  }
  return [...out];
}

function startHeartbeat(getLocalIds) {
  if (!ENABLED) return;
  const beat = () => fanout('/internal/heartbeat', { ids: getLocalIds() });
  beat();
  const timer = setInterval(beat, HEARTBEAT_MS);
  timer.unref?.();
}

function setChangeHandler(fn) { onChange = typeof fn === 'function' ? fn : () => {}; }

module.exports = {
  INSTANCE_ID, enabled, PEERS,
  publishRoom, publishUser, publishGlobal, publishPresence, publishKick,
  acceptHeartbeat, acceptPresence, remoteUserIds, startHeartbeat, setChangeHandler,
};
