'use strict';
/* 话题未读与已读同步：未读计数、进入即订阅、多端已读清理、私密房间越权、
   根消息删除后不可读、退订清理。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Client } = require('./helpers');

const PORT = Number(process.env.THREAD_UNREAD_PORT || 3996);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-tu-'));
const DATA = path.join(TMP, 'data');
const DB_PATH = path.join(DATA, 't.db');
const usePg = (process.env.STORAGE || 'sqlite') === 'pg';
const SECRET = 'thread-unread-secret-0123456789';
process.env.DATA_DIR = DATA;
process.env.DB_PATH = DB_PATH;
process.env.SECRET = SECRET;
process.env.BACKUP_ENABLED = '0';

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}
const section = (t) => console.log(`\n\x1b[36m${t}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 6000, interval = 80) {
  const started = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - started > timeout) return null;
    await sleep(interval);
  }
}
function waitHealth() {
  return waitFor(async () => {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return await r.json(); } catch { /* retry */ }
    return null;
  }, 15000, 100);
}

async function sendMessage(user, roomId, body) {
  const r = await user.post(`/api/rooms/${roomId}/messages`, body);
  if (r.status !== 201) throw new Error(`发送消息失败 ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body.message;
}

let child = null;
(async () => {
  try {
    child = spawn(process.execPath, ['server/index.js'], {
      cwd: path.resolve(__dirname, '..'),
      env: {
        ...process.env,
        PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: DATA, DB_PATH, SECRET,
        LOG_FORMAT: 'pretty', LOG_REQUESTS: 'false', BACKUP_ENABLED: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.log = '';
    child.stdout.on('data', (d) => { child.log += d; });
    child.stderr.on('data', (d) => { child.log += d; });
    const health = await waitHealth();
    if (!health) throw new Error(`服务没起来：${child.log.slice(-1200)}`);

    const alice = new Client(BASE);
    const bob = new Client(BASE);
    await alice.register('tu_alice', 'test1234', 'Alice TU');
    await bob.register('tu_bob', 'test1234', 'Bob TU');
    const rooms = await alice.get('/api/rooms');
    const room = rooms.body.rooms.find((r) => !r.isDm);

    section('未读计数与订阅');
    const root = await sendMessage(alice, room.id, { body: `话题根 ${Date.now()}` });
    const firstReply = await sendMessage(bob, room.id, { body: '回复一', threadRoot: root.id, replyTo: root.id });
    ok('原消息可用时串内回复可打开话题', firstReply.threadUnavailable === false);

    let list = await alice.get(`/api/rooms/${room.id}/threads`);
    ok('未订阅时话题未读为 0', list.body.threads[0] && list.body.threads[0].unread === 0,
      JSON.stringify(list.body.threads[0]?.unread));

    const readRes = await alice.post(`/api/messages/${root.id}/thread/read`, {});
    ok('标记话题已读返回 200', readRes.status === 200, String(readRes.status));
    list = await alice.get(`/api/rooms/${room.id}/threads`);
    ok('已读后未读清零', list.body.threads[0].unread === 0, String(list.body.threads[0].unread));

    const secondReply = await sendMessage(bob, room.id, { body: '回复二', threadRoot: root.id, replyTo: root.id });
    list = await alice.get(`/api/rooms/${room.id}/threads`);
    ok('新回复产生未读 1', list.body.threads[0].unread === 1, String(list.body.threads[0].unread));

    const snapshot = `/api/rooms/${room.id}/messages?threadUnread=1`;
    const snapshotA = await alice.get(snapshot);
    const snapshotB = await bob.get(snapshot);
    const unrequested = await alice.get(`/api/rooms/${room.id}/messages`);
    ok('历史快照仅返回当前账号已订阅话题的未读', snapshotA.body.threadUnread?.[root.id] === 1 &&
      !snapshotB.body.threadUnread?.[root.id] && unrequested.body.threadUnread === undefined);

    section('实时推送与多端已读同步');
    const wsA = await alice.connectWs();
    wsA.send('subscribe', { roomId: room.id });
    const wsB = await alice.connectWs();
    wsB.send('subscribe', { roomId: room.id });
    const thirdReply = await sendMessage(bob, room.id, { body: '回复三', threadRoot: root.id, replyTo: root.id });
    const push = await wsA.waitFor('thread:unread', 4000, (m) => m.rootId === root.id);
    ok('订阅者收到 thread:unread 推送', !!push && push.unread === 2, JSON.stringify(push));
    const deleted = await bob.del(`/api/messages/${secondReply.id}`);
    const liveDelete = await wsA.waitFor('message:delete', 4000, m => m.messageId === secondReply.id);
    const nextUnread = await wsB.waitFor('thread:unread', 4000, m => m.rootId === root.id && m.unread === 1);
    const afterReplyDelete = (await alice.get(`/api/messages/${root.id}/thread`)).body;
    const listAfterReplyDelete = (await alice.get(`/api/rooms/${room.id}/threads`)).body.threads.find(t => t.root.id === root.id);
    ok('HTTP 撤回实时更新全量条数和同账号各端未读', deleted.status === 200 &&
      liveDelete.discussion.count === 2 && liveDelete.discussion.revision > thirdReply.threadRevision &&
      nextUnread.revision === liveDelete.discussion.revision);
    ok('历史与话题列表只统计可见回复', afterReplyDelete.root.threadCount === 2 &&
      afterReplyDelete.messages.length === 2 && listAfterReplyDelete.replyCount === 2 && listAfterReplyDelete.unread === 1);
    const forward = await alice.get(`/api/messages/${root.id}/thread?after=${firstReply.id}&known=${firstReply.id},${secondReply.id}&limit=1`);
    ok('重连按游标补齐回复，并明确返回已撤回的已知编号', forward.status === 200 &&
      forward.body.messages[0]?.id === thirdReply.id && forward.body.hasMore === false &&
      String(forward.body.missing) === String(secondReply.id));
    const twoWay = await alice.get(`/api/messages/${root.id}/thread?after=0&before=${firstReply.id}`);
    ok('拒绝同时指定向前与向后分页', twoWay.status === 400 && twoWay.body.error.code === 'bad_thread_cursor');
    const bobSocket = await bob.connectWs();
    bobSocket.send('delete', { messageId: thirdReply.id });
    const socketDelete = await wsA.waitFor('message:delete', 4000, m => m.messageId === thirdReply.id);
    const zeroUnread = await wsB.waitFor('thread:unread', 4000, m => m.rootId === root.id && m.unread === 0);
    ok('WebSocket 撤回同样降低条数，最后一条未读撤回推送未读 0',
      socketDelete.discussion.count === 1 && zeroUnread.revision > nextUnread.revision);
    bobSocket.close();

    // 另一端标记已读，当前连接应收到 thread:read
    await alice.post(`/api/messages/${root.id}/thread/read`, {});
    const readAck = await wsB.waitFor('thread:read', 4000, (m) => m.rootId === root.id);
    ok('多端同步：另一端收到 thread:read', !!readAck, JSON.stringify(readAck));
    wsA.close(); wsB.close();

    section('权限隔离');
    const privateRoom = await alice.post('/api/rooms', { name: `私密话题 ${Date.now()}`, isPrivate: true, password: 'x' });
    const privRoot = await sendMessage(alice, privateRoom.body.room.id, { body: `私密根 ${Date.now()}` });
    const deniedThread = await bob.get(`/api/messages/${privRoot.id}/thread`);
    ok('非成员不能读私密话题', deniedThread.status === 403, String(deniedThread.status));
    const deniedRead = await bob.post(`/api/messages/${privRoot.id}/thread/read`, {});
    ok('非成员不能标记私密话题已读', deniedRead.status === 403, String(deniedRead.status));

    section('根消息删除后不可读');
    await alice.del(`/api/messages/${root.id}`);
    const afterDel = await alice.get(`/api/messages/${root.id}/thread`);
    ok('根消息删除后话题不可读', afterDel.status === 404, String(afterDel.status));
    const orphan = await alice.get(`/api/messages/${firstReply.id}`);
    ok('原消息删除后串内回复仍可读，并标出话题不可用', orphan.status === 200 &&
      orphan.body.message.threadRoot === root.id && orphan.body.message.body === '回复一' &&
      orphan.body.message.threadUnavailable === true);
    const removedSend = await alice.post(`/api/rooms/${room.id}/messages`, {
      body: '拒绝把已删除话题的内容发回主聊天', threadRoot: root.id, replyTo: root.id, preserveDraft: true,
    });
    ok('新讨论窗口在原消息被删除时拒绝发送，不回退为主聊天', removedSend.status === 404);
    list = await alice.get(`/api/rooms/${room.id}/threads`);
    ok('话题列表不再包含已删根消息', !list.body.threads.some((t) => t.root.id === root.id),
      JSON.stringify(list.body.threads.map((t) => t.root.id)));

    section('退订清理');
    if (!usePg) {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(DB_PATH);
      const before = db.prepare('SELECT COUNT(*) AS n FROM thread_reads WHERE root_message_id = ?').get(root.id);
      db.close();
      ok('删除前 thread_reads 有记录', before.n >= 1, String(before.n));
    }
    await alice.post(`/api/rooms/${room.id}/leave`, {});
    if (!usePg) {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(DB_PATH);
      const left = db.prepare('SELECT COUNT(*) AS n FROM thread_reads').get();
      db.close();
      ok('退出房间后话题已读记录被清理', left.n === 0, String(left.n));
    } else {
      ok('PG 模式跳过直连库断言', true);
      ok('PG 模式跳过直连库断言', true);
    }

    console.log(`\n${failed ? '\x1b[31m有失败：' : '\x1b[32m'}${passed} 项${failed ? `，失败 ${failed} 项\x1b[0m` : '全过\x1b[0m'}`);
    if (failed) {
      for (const f of failures) console.log(`  - ${f.name}${f.detail ? `: ${f.detail}` : ''}`);
      process.exitCode = 1;
    }
  } catch (e) {
    console.error('\n测试异常：', e);
    if (child?.log) console.error(child.log.slice(-1500));
    process.exitCode = 1;
  } finally {
    if (child && !child.killed) child.kill('SIGTERM');
    await sleep(100);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  }
})();
