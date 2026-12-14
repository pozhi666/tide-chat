'use strict';
/* 消息收藏：单条收藏/取消、幂等、列表筛选、房间权限、数量上限、归档后仍可查、审计。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { Client } = require('./helpers');

const PORT = Number(process.env.BOOKMARK_PORT || 3999);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-bookmark-'));
const DATA = path.join(TMP, 'data');
const DB_PATH = path.join(DATA, 'b.db');
const usePg = (process.env.STORAGE || 'sqlite') === 'pg';
const SECRET = 'bookmark-test-secret-0123456789';
process.env.DATA_DIR = DATA;
process.env.DB_PATH = DB_PATH;
process.env.SECRET = SECRET;
process.env.BACKUP_ENABLED = '0';
process.env.BOOKMARK_MAX_PER_USER = '4';
process.env.RATE_SEARCH_LIMIT = '1000';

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
  const r = await user.post(`/api/rooms/${roomId}/messages`, { body });
  if (r.status !== 201) throw new Error(`发送消息失败 ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body.message || r.body;
}

let child = null;
(async () => {
  try {
    child = spawn(process.execPath, ['server/index.js'], {
      cwd: path.resolve(__dirname, '..'),
      env: {
        ...process.env,
        PORT: String(PORT),
        HOST: '127.0.0.1',
        DATA_DIR: DATA,
        DB_PATH,
        SECRET,
        LOG_FORMAT: 'pretty',
        LOG_REQUESTS: 'false',
        BACKUP_ENABLED: '0',
        BOOKMARK_MAX_PER_USER: '4',
        RATE_SEARCH_LIMIT: '1000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.log = '';
    child.stdout.on('data', (d) => { child.log += d; });
    child.stderr.on('data', (d) => { child.log += d; });
    const health = await waitHealth();
    if (!health) throw new Error(`服务没起来：${child.log.slice(-1200)}`);
    ok('健康检查报告当前版本', health.version === require('../package.json').version, health.version);

    const anon = new Client(BASE);
    const alice = new Client(BASE);
    const bob = new Client(BASE);
    await alice.register('bm_alice', 'test1234', 'Alice Bookmark');
    await bob.register('bm_bob', 'test1234', 'Bob Bookmark');
    const rooms = await alice.get('/api/rooms');
    const room = rooms.body.rooms.find((r) => !r.isDm);
    ok('注册后能拿到房间', !!room);

    section('收藏与幂等');
    const body1 = `收藏目标 ${Date.now()}`;
    const msg1 = await sendMessage(alice, room.id, body1);
    const before = await alice.get(`/api/messages/${msg1.id}`);
    ok('消息初始未收藏', before.status === 200 && before.body.message.bookmarked === false, JSON.stringify(before.body.message?.bookmarked));
    const added = await alice.post(`/api/messages/${msg1.id}/bookmark`);
    ok('收藏消息成功', added.status === 200 && added.body.bookmarked === true && added.body.message.bookmarked === true, `${added.status}/${JSON.stringify(added.body)}`);
    const again = await alice.post(`/api/messages/${msg1.id}/bookmark`);
    ok('重复收藏幂等', again.status === 200 && again.body.bookmarked === true, `${again.status}/${JSON.stringify(again.body)}`);
    const list = await alice.get('/api/bookmarks');
    ok('收藏列表返回一条', list.status === 200 && list.body.bookmarks.length === 1, `${list.status}/${JSON.stringify(list.body)}`);
    const item = list.body.bookmarks[0];
    ok('收藏列表带房间、作者和收藏时间', item.id === msg1.id && item.roomName === room.name
      && item.user.id === alice.user.id && typeof item.bookmarkedAt === 'number' && item.bookmarked === true,
    JSON.stringify(item).slice(0, 500));
    const search = await alice.get(`/api/bookmarks?q=${encodeURIComponent(body1)}`);
    ok('收藏内可按关键词搜索', search.body.bookmarks.length === 1 && search.body.bookmarks[0].id === msg1.id);
    const noHit = await alice.get('/api/bookmarks?q=绝对不存在的收藏词');
    ok('收藏内搜索不命中为空', noHit.body.bookmarks.length === 0);
    const wrongRoom = await alice.get(`/api/bookmarks?roomId=${room.id + 999999}`);
    ok('按房间筛选不命中为空', wrongRoom.body.bookmarks.length === 0);
    const inRoom = await alice.get(`/api/rooms/${room.id}/messages?limit=20`);
    ok('消息流也标出收藏状态', inRoom.body.messages.find((m) => m.id === msg1.id)?.bookmarked === true);

    section('实时同步与权限');
    const ws = await alice.connectWs();
    ws.send('subscribe', { roomId: room.id });
    const body2 = `第二条收藏 ${Date.now()}`;
    const msg2 = await sendMessage(alice, room.id, body2);
    await alice.post(`/api/messages/${msg2.id}/bookmark`);
    const event = await ws.waitFor('bookmark:update', 4000, (m) => m.messageId === msg2.id && m.bookmarked === true);
    ok('收藏后向自己的连接推送 bookmark:update', !!event, JSON.stringify(event));
    const bobAdded = await bob.post(`/api/messages/${msg1.id}/bookmark`);
    ok('公开房间的其他成员也能收藏', bobAdded.status === 200 && bobAdded.body.bookmarked === true, `${bobAdded.status}/${bobAdded.body.error?.code}`);
    const bobList = await bob.get('/api/bookmarks');
    ok('每个人的收藏列表互相独立', bobList.body.bookmarks.length === 1 && bobList.body.bookmarks[0].id === msg1.id);

    section('数量上限');
    const msg3 = await sendMessage(alice, room.id, `第三条 ${Date.now()}`);
    const msg4 = await sendMessage(alice, room.id, `第四条 ${Date.now()}`);
    const msg5 = await sendMessage(alice, room.id, `第五条 ${Date.now()}`);
    ok('收藏第三条成功', (await alice.post(`/api/messages/${msg3.id}/bookmark`)).status === 200);
    ok('收藏第四条成功', (await alice.post(`/api/messages/${msg4.id}/bookmark`)).status === 200);
    const capped = await alice.post(`/api/messages/${msg5.id}/bookmark`);
    ok('超过账号收藏上限被拒', capped.status === 409 && capped.body.error.code === 'bookmark_limit', `${capped.status}/${capped.body.error?.code}`);
    const repeatAtCap = await alice.post(`/api/messages/${msg3.id}/bookmark`);
    ok('满额时重复收藏已收藏消息仍然幂等', repeatAtCap.status === 200 && repeatAtCap.body.bookmarked === true, `${repeatAtCap.status}/${repeatAtCap.body.error?.code}`);
    const remove = await alice.del(`/api/messages/${msg4.id}/bookmark`);
    ok('取消收藏成功', remove.status === 200 && remove.body.bookmarked === false);
    ok('取消后可以再收藏', (await alice.post(`/api/messages/${msg5.id}/bookmark`)).status === 200);

    section('归档与删除');
    const archiveBody = `归档收藏 ${Date.now()}`;
    const archiveMsg = await sendMessage(alice, room.id, archiveBody);
    // 先把第五条移出收藏，给归档消息腾一个名额
    await alice.del(`/api/messages/${msg5.id}/bookmark`);
    const archiveBookmark = await alice.post(`/api/messages/${archiveMsg.id}/bookmark`);
    ok('归档前可以收藏', archiveBookmark.status === 200, `${archiveBookmark.status}/${archiveBookmark.body.error?.code}`);
    if (!usePg) {
      const db = new DatabaseSync(DB_PATH);
      db.exec(`INSERT INTO messages_archive (id, room_id, user_id, body, kind, reply_to, attachment_id, meta, created_at, edited_at, deleted_at)
               SELECT id, room_id, user_id, body, kind, reply_to, attachment_id, meta, created_at, edited_at, deleted_at
               FROM messages WHERE id = ${Number(archiveMsg.id)}`);
      db.exec(`DELETE FROM messages WHERE id = ${Number(archiveMsg.id)}`);
      db.close();
      const archivedList = await alice.get(`/api/bookmarks?q=${encodeURIComponent(archiveBody)}`);
      ok('消息归档后收藏仍可查到', archivedList.body.bookmarks.length === 1 && archivedList.body.bookmarks[0].id === archiveMsg.id, JSON.stringify(archivedList.body));
      const archivedGet = await alice.get(`/api/messages/${archiveMsg.id}`);
      ok('归档消息仍可按权限读取', archivedGet.status === 200 && archivedGet.body.archived === true, `${archivedGet.status}/${JSON.stringify(archivedGet.body)}`);
    } else {
      ok('PG 模式跳过直接搬归档表', true);
      ok('PG 模式跳过归档消息读取', true);
    }

    const deleted = await alice.del(`/api/messages/${msg5.id}`);
    ok('可以撤回自己的消息', deleted.status === 200, `${deleted.status}/${deleted.body.error?.code}`);
    const afterDelete = await alice.get('/api/bookmarks');
    ok('删除的消息不再出现在收藏列表', !afterDelete.body.bookmarks.some((m) => m.id === msg5.id));
    const bookmarkDeleted = await alice.post(`/api/messages/${msg5.id}/bookmark`);
    ok('已删除消息不能重新收藏', bookmarkDeleted.status === 410, `${bookmarkDeleted.status}/${bookmarkDeleted.body.error?.code}`);

    section('私密房间权限');
    const privateRoom = await alice.post('/api/rooms', { name: `收藏私密 ${Date.now()}`, isPrivate: true, password: 'x' });
    const privateMsg = await sendMessage(alice, privateRoom.body.room.id, `私密收藏 ${Date.now()}`);
    const forbidden = await bob.post(`/api/messages/${privateMsg.id}/bookmark`);
    ok('非成员不能收藏私密房间消息', forbidden.status === 403 && forbidden.body.error.code === 'forbidden', `${forbidden.status}/${forbidden.body.error?.code}`);

    section('元信息与审计');
    const meta = await anon.get('/api/meta');
    ok('meta 标出收藏能力和上限', meta.body.features.bookmarks === true && meta.body.features.bookmarkMax === 4, JSON.stringify(meta.body.features));
    const admin = new Client(BASE);
    await admin.login('admin', 'admin123');
    const auditAdd = await admin.get(`/api/admin/audit?action=message.bookmark&actor=${alice.user.id}&limit=50`);
    ok('收藏写内容审计', auditAdd.status === 200 && auditAdd.body.entries.length >= 1
      && auditAdd.body.entries.every((e) => e.category === 'content'), `${auditAdd.status}/${auditAdd.body.entries?.length}`);
    const auditRemove = await admin.get(`/api/admin/audit?action=message.unbookmark&actor=${alice.user.id}&limit=50`);
    ok('取消收藏写审计', auditRemove.body.entries.length >= 1, String(auditRemove.body.entries?.length));

    ws.close();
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
