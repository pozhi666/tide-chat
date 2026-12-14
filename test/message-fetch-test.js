'use strict';
/* 单条消息回捞接口 GET /api/messages/:id：
   主表与归档表都要能取到，带权限校验，并告诉调用方这条消息是否已归档。 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Client } = require('./helpers');

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}

const PORT = 3966;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-msgfetch-'));
let serverLog = '';

function waitHealth() {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const req = http.get(`${BASE}/api/health`, (res) => { res.resume(); resolve(); });
      req.on('error', () => {
        if (Date.now() - started > 20000) reject(new Error('启动超时'));
        else setTimeout(tick, 150);
      });
    };
    tick();
  });
}

async function main() {
  const env = {
    ...process.env,
    PORT: String(PORT), HOST: '127.0.0.1',
    DB_PATH: path.join(TMP, 'db.sqlite'), UPLOAD_DIR: path.join(TMP, 'up'),
    SECRET: 'msgfetch-secret', RATE_API_LIMIT: '100000',
    ARCHIVE_AFTER_DAYS: '30', ARCHIVE_INTERVAL_MIN: '600', TEST_HOOKS: '1',
    ...(process.env.STORAGE ? { STORAGE: process.env.STORAGE } : {}),
  };
  const server = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve(__dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });

  try {
    await waitHealth();
    console.log('\n\x1b[1m单条消息回捞（主表 / 归档表）\x1b[0m');

    const owner = new Client(BASE);
    await owner.register('mf_owner', 'test1234', '房主');
    const other = new Client(BASE);
    await other.register('mf_other', 'test1234', '路人');

    const room = (await owner.post('/api/rooms', { name: '回捞房间', isPrivate: false })).body.room;
    const sent = [];
    for (const body of ['第一条', '第二条', '第三条']) {
      const res = await owner.post(`/api/rooms/${room.id}/messages`, { body });
      sent.push(res.body.message);
    }
    ok('造了 3 条消息', sent.length === 3);

    const hot = await other.get(`/api/messages/${sent[1].id}`);
    ok('主表消息能按 id 取到', hot.status === 200 && hot.body.message.body === '第二条', JSON.stringify(hot.body).slice(0, 120));
    ok('主表消息 archived 为 false', hot.body.archived === false);
    ok('回捞结果带房间 id 与房间信息', hot.body.roomId === room.id && hot.body.message.roomId === room.id);
    ok('回捞结果带发言人', hot.body.message.user && hot.body.message.user.username === 'mf_owner', JSON.stringify(hot.body.message.user || null));

    auth: {
      const admin = new Client(BASE);
      await admin.login('admin', 'admin123');
      await admin.post(`/api/rooms/${room.id}/messages`, { body: '管理员插一句' });
    }
    const toArchive = sent.map((m) => m.id);
    const back = await (async () => {
      const admin = new Client(BASE);
      await admin.login('admin', 'admin123');
      return admin.post('/api/_test/backdate', { ids: toArchive, atMs: Date.now() - 40 * 86400000 });
    })();
    ok('测试钩子把 3 条消息改到 40 天前', back.status === 200 && back.body.updated === 3, JSON.stringify(back.body));

    const admin = new Client(BASE);
    await admin.login('admin', 'admin123');
    const run = await admin.post('/api/admin/archive/run', { beforeDays: 0, batch: 50 });
    ok('归档跑完 3 条', run.status === 200 && run.body.moved >= 3, JSON.stringify(run.body));

    const cold = await other.get(`/api/messages/${sent[1].id}`);
    ok('归档后仍能按 id 取到', cold.status === 200 && cold.body.message.body === '第二条', JSON.stringify(cold.body).slice(0, 120));
    ok('归档消息 archived 为 true', cold.body.archived === true);
    ok('归档消息的发言人也带出来', cold.body.message.user && cold.body.message.user.username === 'mf_owner');

    // 反应：归档表的反应也要合并进来
    await owner.post(`/api/messages/${sent[2].id}/reaction`, { emoji: '👍' }).catch(() => {});
    const missing = await other.get('/api/messages/999999');
    ok('不存在的消息返回 404', missing.status === 404, String(missing.status));
    const bad = await other.get('/api/messages/abc');
    ok('非法 id 也是 404 而不是 500', bad.status === 404, String(bad.status));

    // 私信：非成员看不到
    const dm = await owner.post(`/api/dm/${other.user.id}`);
    const dmRoom = dm.body.room || dm.body;
    const dmMsg = await owner.post(`/api/rooms/${dmRoom.id}/messages`, { body: '私信内容' });
    const outsider = new Client(BASE);
    await outsider.register('mf_outsider', 'test1234', '局外人');
    const peek = await outsider.get(`/api/messages/${dmMsg.body.message.id}`);
    ok('非私信成员取不到（403）', peek.status === 403, String(peek.status));
    const insider = await other.get(`/api/messages/${dmMsg.body.message.id}`);
    ok('私信双方能取到', insider.status === 200 && insider.body.message.body === '私信内容', String(insider.status));

    // 私有房间：未加入不能看
    const priv = (await owner.post('/api/rooms', { name: '私有回捞', isPrivate: true })).body.room;
    const privMsg = await owner.post(`/api/rooms/${priv.id}/messages`, { body: '私有内容' });
    const anon = await fetch(`${BASE}/api/messages/${privMsg.body.message.id}`);
    ok('私有房间未加入取不到（403）', anon.status === 403, String(anon.status));

    // 被删除的消息：仍然取得到，但带 deleted 标记
    const victim = await owner.post(`/api/rooms/${room.id}/messages`, { body: '等我被删' });
    await owner.del(`/api/messages/${victim.body.message.id}`);
    const gone = await owner.get(`/api/messages/${victim.body.message.id}`);
    ok('已删除消息取出来带 deleted 标记', gone.status === 200 && !!gone.body.message.deletedAt, JSON.stringify(gone.body).slice(0, 120));

    const anonHot = await fetch(`${BASE}/api/messages/${sent[0].id}`);
    ok('公开房间匿名也能取到', anonHot.status === 200, String(anonHot.status));
  } finally {
    await new Promise((resolve) => {
      server.once('exit', resolve);
      server.kill('SIGTERM');
      setTimeout(() => { try { server.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
      setTimeout(resolve, 2500);
    });
    fs.rmSync(TMP, { recursive: true, force: true });
  }

  console.log(`\n${'─'.repeat(48)}`);
  if (failed === 0) console.log(`\x1b[32m单条消息回捞测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
    if (serverLog) console.log(serverLog.slice(-1500));
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
