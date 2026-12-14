'use strict';
/** 冷热分离：归档移表、只读保护、归档区搜索与翻页、反应与置顶处理、任务调度状态 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');
const { Client } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-arch-'));
const DB = path.join(TMP, 'a.db');
const PORT = Number(process.env.ARCHIVE_PORT || 3953);
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}
function waitHealth() {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const req = http.get(`${BASE}/api/health`, (res) => { res.resume(); resolve(); });
      req.on('error', () => { if (Date.now() - started > 15000) reject(new Error('启动超时')); else setTimeout(tick, 150); });
    };
    tick();
  });
}
const q = (db, sql, ...args) => db.prepare(sql).all(...args);

async function main() {
  console.log('\n\x1b[1m消息归档（冷热分离）\x1b[0m');
  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DB_PATH: DB, UPLOAD_DIR: path.join(TMP, 'up'),
      SECRET: 'archive-secret', ARCHIVE_AFTER_DAYS: '30', ARCHIVE_BATCH: '2', ARCHIVE_INTERVAL_MIN: '600',
      RATE_API_LIMIT: '100000', TEST_HOOKS: '1',
      ...(process.env.STORAGE ? { STORAGE: process.env.STORAGE } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });

  try {
    await waitHealth();
    const admin = new Client(BASE);
    await admin.login('admin', 'admin123');
    const alice = new Client(BASE);
    await alice.register('arch_alice', 'pass1234', '归档甲');

    const rooms = await alice.get('/api/rooms');
    const lobby = rooms.body.rooms.find((r) => !r.isDm);
    ok('拿得到一个普通房间', !!lobby, JSON.stringify(rooms.body.rooms.map((r) => r.name)).slice(0, 80));

    // 用一个干净的自建房间，避免系统房间里的欢迎消息和机器人干扰计数
    const created = await alice.post('/api/rooms', { name: '归档专用房间', topic: '冷热分离测试' });
    const room = created.body.room || created.body;
    ok('自建测试房间成功', !!room.id, JSON.stringify(created.body).slice(0, 80));
    const base = (await alice.get(`/api/rooms/${room.id}/messages?limit=100`)).body.messages.length;
    const sent = [];
    for (let i = 1; i <= 10; i++) {
      const res = await alice.post(`/api/rooms/${room.id}/messages`, { body: `第 ${i} 条消息 关键词${i}` });
      sent.push(res.body.message);
    }
    ok('先发 10 条消息', sent.length === 10 && sent[9].id > sent[0].id);

    // 给最早那条加个反应，验证归档后还能带过去
    await alice.post(`/api/messages/${sent[0].id}/reactions`, { emoji: '👍' });
    // 把 1~5 条改成 40 天前（走测试钩子，SQLite 与 PG 两种后端都能用）
    const old = sent.slice(0, 5).map((m) => m.id);
    const oldTs = Date.now() - 40 * 86400000;
    const back = await admin.post('/api/_test/backdate', { ids: old, atMs: oldTs });
    ok('5 条消息被改成 40 天前', back.status === 200 && back.body.updated === 5, JSON.stringify(back.body));

    const all10 = await alice.get(`/api/rooms/${room.id}/messages?limit=50`);
    ok('归档前 10 条都在主表', all10.body.messages.length === base + 10, `${all10.body.messages.length} vs ${base}+10`);

    const dry = await admin.post('/api/admin/archive/run', { beforeDays: 30, dryRun: true });
    ok('试运行只报数不搬数据', dry.body.moved === 5 && dry.body.dryRun === true, JSON.stringify(dry.body).slice(0, 100));
    ok('试运行后主表条数没变', (await alice.get(`/api/rooms/${room.id}/messages?limit=50`)).body.messages.length === base + 10);

    const real = await admin.post('/api/admin/archive/run', { beforeDays: 30 });
    ok('正式归档搬走 5 条', real.body.moved === 5, JSON.stringify(real.body).slice(0, 100));
    ok('分批搬（batch=2）跑了 3 批', real.body.batches === 3, String(real.body.batches));
    ok('返回里带最新状态', real.body.status.archive.messages === 5, JSON.stringify(real.body.status.archive));

    const status = await admin.get('/api/admin/archive/status');
    const roomStat = status.body.rooms.find((r) => r.id === room.id);
    ok('这个房间归档表里确实有 5 条', roomStat && roomStat.cold === 5, JSON.stringify(roomStat));
    ok('这个房间里主表剩基础条数 + 5', roomStat && roomStat.hot === base + 5, JSON.stringify(roomStat));
    ok('状态接口报告开关与阈值', status.body.enabled === true && status.body.afterDays === 30);
    ok('状态接口报告上次运行', status.body.lastRun.moved === 5 && status.body.lastRun.dryRun === false);
    if (!process.env.STORAGE || process.env.STORAGE === 'sqlite') {
      const dstat = new DatabaseSync(DB);
      const idx = q(dstat, "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='messages_archive'").map((r) => r.name);
      ok('归档表有只读索引', idx.includes('idx_msg_archive_room') && idx.includes('idx_msg_archive_created'), idx.join(','));
      dstat.close();
    }
    const nonAdmin = await alice.get('/api/admin/archive/status');
    ok('非管理员看不到归档状态', nonAdmin.status === 403);

    // 翻页：一直往前翻，能翻到归档区并最终翻完
    let cursor = null;
    const collected = [];
    let pages = 0;
    let hasMore = true;
    while (hasMore && pages < 12) {
      const url = `/api/rooms/${room.id}/messages?limit=3${cursor ? `&before=${cursor}` : ''}`;
      const page = await alice.get(url);
      collected.unshift(...page.body.messages.map((m) => m.id));
      hasMore = page.body.hasMore;
      cursor = page.body.messages[0]?.id || cursor;
      pages++;
    }
    ok('一直往前翻能翻到最早的归档消息', collected[0] === sent[0].id, `first=${collected[0]} sent0=${sent[0].id}`);
    ok('翻页把 10 条全部串起来了', sent.every((m) => collected.includes(m.id)), `${collected.length} 条`);
    ok('翻到最早就没有更多了', hasMore === false);
    const forward1 = (await alice.get(`/api/rooms/${room.id}/messages?after=0&limit=4`)).body;
    const forward2 = (await alice.get(`/api/rooms/${room.id}/messages?after=${forward1.messages.at(-1).id}&limit=4`)).body;
    const forward3 = (await alice.get(`/api/rooms/${room.id}/messages?after=${forward2.messages.at(-1).id}&limit=4`)).body;
    const forwardIds = [forward1, forward2, forward3].flatMap(page => page.messages.map(m => m.id));
    ok('从零游标向前取消息，归档与未归档按 id 连续且无重复',
      JSON.stringify(forwardIds) === JSON.stringify(sent.map(m => m.id).slice(0, 12)));
    ok('向前分页单独报告还有没有新消息',
      forward1.hasMoreAfter === true && forward2.hasMoreAfter === true && forward3.hasMoreAfter === false);
    ok('第二页里的确出现了归档区消息（id 小于等于第 5 条）',
      (await alice.get(`/api/rooms/${room.id}/messages?limit=6&before=${sent[5].id}`)).body.messages.some((m) => m.id <= sent[4].id));

    // 归档后反应还在
    const firstMsg = (await alice.get(`/api/rooms/${room.id}/messages?limit=20`)).body.messages.find((m) => m.id === sent[0].id);
    ok('归档消息的反应被保留', firstMsg && firstMsg.reactions.some((r) => r.emoji === '👍' && r.count === 1),
      JSON.stringify(firstMsg && firstMsg.reactions));

    // 只读保护
    const editArch = await alice.patch(`/api/messages/${sent[0].id}`, { body: '想改归档消息' });
    ok('归档消息不能编辑', editArch.status === 403 && editArch.body.error.code === 'archived_message', String(editArch.status));
    const delArch = await alice.del(`/api/messages/${sent[0].id}`);
    ok('归档消息不能删除', delArch.status === 403);
    const reactArch = await alice.post(`/api/messages/${sent[0].id}/reactions`, { emoji: '🔥' });
    ok('归档消息不能再加反应', reactArch.status === 403);

    // 搜索：归档区照样命中
    const s1 = await alice.get('/api/search?q=' + encodeURIComponent('关键词1'));
    ok('归档消息能被搜索到', s1.body.messages.some((r) => r.id === sent[0].id),
      JSON.stringify((s1.body.messages||[]).map((r) => r.body)).slice(0, 100));
    const s2 = await alice.get('/api/search?q=' + encodeURIComponent('关键词2'));
    ok('归档消息带房间名', (s2.body.messages||[])[0] && s2.body.messages[0].roomName === room.name, JSON.stringify((s2.body.messages||[])[0] || {}).slice(0, 80));
    const s3 = await alice.get('/api/search?q=' + encodeURIComponent('第 3'));
    ok('两个字的关键词也能在归档区兜底搜', s3.body.messages.some((r) => r.id === sent[2].id), String(s3.body.messages.length));
    const s4 = await alice.get('/api/search?q=' + encodeURIComponent('关键词5'));
    ok('主表消息仍然搜得到', s4.body.messages.some((r) => r.id === sent[4].id));
    const s5 = await alice.get('/api/search?q=' + encodeURIComponent('关键词7'));
    ok('热表消息不受归档影响', s5.body.messages.some((r) => r.id === sent[6].id));

    // 幂等
    const again = await admin.post('/api/admin/archive/run', { beforeDays: 30 });
    ok('再跑一次没有新数据可搬', again.body.moved === 0, String(again.body.moved));
    const again2 = await admin.post('/api/admin/archive/run', {});
    ok('用默认阈值跑也是 0（其余消息还不到 30 天）', again2.body.moved === 0);

    // 全部归档（beforeDays=0）后，主表只剩不到 10 条，置顶也被清掉
    await alice.post(`/api/rooms/${room.id}/pin`, { messageId: sent[8].id, pinned: true });
    const pinBefore = (await alice.get(`/api/rooms/${room.id}`)).body.pins || [];
    ok('置顶生效', pinBefore.some((p) => p.id === sent[8].id), JSON.stringify(pinBefore.map((p) => p.id)));
    const purge = await admin.post('/api/admin/archive/run', { beforeDays: 0, maxBatches: 200 });

    ok('全量归档调用成功', purge.status === 200, `${JSON.stringify(purge.body).slice(0, 120)}`);
    const afterStatus = await admin.get('/api/admin/archive/status');
    const afterRoom = afterStatus.body.rooms.find((r) => r.id === room.id);
    ok('全部归档后这个房间主表清空', afterRoom && afterRoom.hot === 0, JSON.stringify(afterRoom));
    ok('消息全都进了归档表', afterRoom && afterRoom.cold === base + 10, JSON.stringify(afterRoom));
    const afterAll = await alice.get(`/api/rooms/${room.id}/messages?limit=100`);
    ok('归档后历史消息仍然读得出来', afterAll.body.messages.length === base + 10, String(afterAll.body.messages.length));
    const archAll = await admin.get('/api/admin/archive/status');
    ok('归档表消息数等于总条数', archAll.body.archive.messages >= base + 10, String(archAll.body.archive.messages));
    ok('被归档消息的置顶被清掉', (await alice.get(`/api/rooms/${room.id}`)).body.pins.length === 0);
    const deep = await alice.get(`/api/search?q=` + encodeURIComponent('关键词8'));
    ok('全部归档后搜索照样命中', deep.body.messages.some((r) => r.id === sent[7].id), String(deep.body.messages.length));

  } finally {
    await new Promise((resolve) => {
      proc.once('exit', resolve);
      proc.kill('SIGTERM');
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
      setTimeout(resolve, 2500);
    });
    fs.rmSync(TMP, { recursive: true, force: true });
    if (failed) console.log(log.slice(-1500));
  }

  console.log(`\n${'─'.repeat(48)}`);
  if (failed === 0) console.log(`\x1b[32m归档测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
