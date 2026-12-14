'use strict';
/* 话题串（Thread）：根消息 + 串内回复、列表与最近回复预览、权限隔离、
   WebSocket 推送、无效话题回退、首条回复审计。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Client } = require('./helpers');

const PORT = Number(process.env.THREAD_PORT || 3997);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-thread-'));
const DATA = path.join(TMP, 'data');
const DB_PATH = path.join(DATA, 't.db');
const usePg = (process.env.STORAGE || 'sqlite') === 'pg';
const SECRET = 'thread-test-secret-0123456789';
process.env.DATA_DIR = DATA;
process.env.DB_PATH = DB_PATH;
process.env.SECRET = SECRET;
process.env.BACKUP_ENABLED = '0';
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
  const r = await user.post(`/api/rooms/${roomId}/messages`, body);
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

    const alice = new Client(BASE);
    const bob = new Client(BASE);
    await alice.register('th_alice', 'test1234', 'Alice Thread');
    await bob.register('th_bob', 'test1234', 'Bob Thread');
    const rooms = await alice.get('/api/rooms');
    const room = rooms.body.rooms.find((r) => !r.isDm);
    ok('注册后能拿到房间', !!room);

    section('话题串读取与计数');
    const root = await sendMessage(alice, room.id, { body: `话题根消息 ${Date.now()}` });
    const empty = await alice.get(`/api/messages/${root.id}/thread`);
    ok('空话题返回根消息、回复列表为空', empty.status === 200 && empty.body.root.id === root.id && empty.body.messages.length === 0,
      `${empty.status}/${JSON.stringify(empty.body).slice(0, 200)}`);

    const reply1 = await sendMessage(bob, room.id, { body: '第一条回复', threadRoot: root.id, replyTo: root.id });
    ok('串内回复落库带 threadRoot', reply1.threadRoot === root.id && reply1.replyTo?.id === root.id,
      JSON.stringify({ threadRoot: reply1.threadRoot, replyTo: reply1.replyTo }));
    const thread1 = await alice.get(`/api/messages/${root.id}/thread`);
    ok('话题串返回根 + 一条回复', thread1.status === 200 && thread1.body.messages.length === 1
      && thread1.body.messages[0].id === reply1.id, `${thread1.status}/${thread1.body.messages?.length}`);
    const rootAfter = await alice.get(`/api/messages/${root.id}`);
    ok('根消息带回复计数', rootAfter.body.message.threadCount === 1, String(rootAfter.body.message?.threadCount));

    const reply2 = await sendMessage(alice, room.id, { body: '第二条回复', threadRoot: root.id, replyTo: reply1.id });
    ok('回复串内另一条仍挂在同一根上', reply2.threadRoot === root.id, String(reply2.threadRoot));
    const thread2 = await bob.get(`/api/messages/${root.id}/thread`);
    ok('话题串两条回复按时间升序', thread2.body.messages.length === 2
      && thread2.body.messages[0].id === reply1.id && thread2.body.messages[1].id === reply2.id,
      JSON.stringify(thread2.body.messages.map((m) => m.id)));

    const latestPage = await bob.get(`/api/messages/${root.id}/thread?limit=1`);
    ok('小页默认从最新讨论读取', latestPage.body.messages[0]?.id === reply2.id &&
      latestPage.body.hasMore === true);
    const previousPage = await bob.get(`/api/messages/${root.id}/thread?limit=1&before=${reply2.id}`);
    ok('向前翻页不重叠，末页刚好装满也没有更多', previousPage.body.messages[0]?.id === reply1.id &&
      previousPage.body.hasMore === false);
    const exactPage = await bob.get(`/api/messages/${root.id}/thread?limit=2`);
    ok('首屏刚好装满时无需多一次空请求', exactPage.body.messages.length === 2 &&
      exactPage.body.hasMore === false);

    section('房间话题列表');
    const threads = await alice.get(`/api/rooms/${room.id}/threads`);
    ok('房间话题列表命中该话题', threads.status === 200 && threads.body.threads.length === 1,
      `${threads.status}/${threads.body.threads?.length}`);
    const t = threads.body.threads[0];
    ok('话题列表带根消息、回复数与最近回复预览', t.root.id === root.id && t.replyCount === 2
      && t.lastReply && t.lastReply.body === '第二条回复', JSON.stringify(t).slice(0, 300));

    section('实时推送');
    const ws = await bob.connectWs();
    ws.send('subscribe', { roomId: room.id });
    const reply3 = await sendMessage(alice, room.id, { body: '第三条回复', threadRoot: root.id, replyTo: root.id });
    const event = await ws.waitFor('thread:new', 4000, (m) => m.rootId === root.id && m.message.id === reply3.id);
    ok('串内回复向房间订阅者推送 thread:new', !!event, JSON.stringify(event).slice(0, 200));
    const thread3 = await bob.get(`/api/messages/${root.id}/thread`);
    ok('推送后话题串可读到第三条', thread3.body.messages.length === 3, String(thread3.body.messages.length));
    ws.close();

    section('权限隔离');
    const privateRoom = await alice.post('/api/rooms', { name: `话题私密 ${Date.now()}`, isPrivate: true, password: 'x' });
    const privRoot = await sendMessage(alice, privateRoom.body.room.id, { body: `私密话题 ${Date.now()}` });
    const denied = await bob.get(`/api/messages/${privRoot.id}/thread`);
    ok('非成员不能读私密房间话题', denied.status === 403 && denied.body.error.code === 'forbidden',
      `${denied.status}/${denied.body.error?.code}`);
    const deniedList = await bob.get(`/api/rooms/${privateRoom.body.room.id}/threads`);
    ok('非成员不能列私密房间话题', deniedList.status === 403, String(deniedList.status));

    section('无效话题回退');
    const dangling = await sendMessage(alice, room.id, { body: '悬空话题', threadRoot: 999999 });
    ok('指向不存在话题的消息降级为普通消息', dangling.threadRoot === null && dangling.threadCount === 0,
      JSON.stringify({ threadRoot: dangling.threadRoot, threadCount: dangling.threadCount }));

    section('元信息与审计');
    const meta = await alice.get('/api/meta');
    ok('meta 标出话题串能力', meta.body.features.threads === true, JSON.stringify(meta.body.features.threads));

    const admin = new Client(BASE);
    await admin.login('admin', 'admin123');
    const auditStart = await admin.get('/api/admin/audit?action=message.thread_start&limit=50');
    ok('首条回复写内容审计', auditStart.status === 200 && auditStart.body.entries.length >= 1
      && auditStart.body.entries.every((e) => e.category === 'content'),
      `${auditStart.status}/${auditStart.body.entries?.length}`);

    if (!usePg) {
      // 直连库校验：thread_root 列已落库
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(DB_PATH);
      const row = db.prepare('SELECT thread_root FROM messages WHERE id = ?').get(reply1.id);
      ok('主表落库 thread_root', row && row.thread_root === root.id, JSON.stringify(row));
      // 直接准备归档边界夹具，不依赖定时归档触发。
      const fields = db.prepare('PRAGMA table_info(messages)').all().map(c => c.name).join(',');
      db.exec('PRAGMA foreign_keys=OFF; BEGIN');
      db.prepare(`INSERT INTO messages_archive (${fields}) SELECT ${fields} FROM messages WHERE id = ?`).run(reply1.id);
      db.prepare('DELETE FROM messages WHERE id = ?').run(reply1.id);
      db.exec('COMMIT');
      db.close();
      const acrossArchive = await bob.get(`/api/messages/${root.id}/thread?limit=2&before=${reply3.id}`);
      ok('向前翻页无缝跨越主表和归档表', acrossArchive.body.messages.map(r => r.id).join(',') ===
        [reply1.id, reply2.id].join(',') && acrossArchive.body.hasMore === false);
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
