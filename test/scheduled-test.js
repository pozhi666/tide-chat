'use strict';
/* 定时消息：时间校验、权限、列表/取消、到期投递、失败落库、实时广播与审计。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { Client } = require('./helpers');

const PORT = 3998;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-scheduled-'));
const DATA = path.join(TMP, 'data');
const DB_PATH = path.join(DATA, 's.db');
const SECRET = 'scheduled-test-secret-0123456789';
process.env.DATA_DIR = DATA;
process.env.DB_PATH = DB_PATH;
process.env.SECRET = SECRET;
process.env.BACKUP_ENABLED = '0';
process.env.SCHEDULE_ENABLED = '1';
process.env.SCHEDULE_MIN_DELAY = '1';
process.env.SCHEDULE_MAX_DAYS = '1';
process.env.SCHEDULE_MAX_PER_ROOM = '2';
process.env.SCHEDULE_TICK_MS = '100';
process.env.RATE_SCHEDULE_LIMIT = '1000';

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
function sqliteStatus(id) {
  if ((process.env.STORAGE || 'sqlite') === 'pg') return null;
  const db = new DatabaseSync(DB_PATH);
  const row = db.prepare('SELECT status, message_id, error FROM scheduled_messages WHERE id = ?').get(id);
  db.close();
  return row || null;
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
        PUBLIC_URL: BASE,
        LOG_FORMAT: 'pretty',
        LOG_REQUESTS: 'false',
        BACKUP_ENABLED: '0',
        SCHEDULE_ENABLED: '1',
        SCHEDULE_MIN_DELAY: '1',
        SCHEDULE_MAX_DAYS: '1',
        SCHEDULE_MAX_PER_ROOM: '2',
        SCHEDULE_TICK_MS: '100',
        RATE_SCHEDULE_LIMIT: '1000',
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
    await alice.register('alice-sched', 'test1234', 'Alice Schedule');
    const rooms = await alice.get('/api/rooms');
    const room = rooms.body.rooms.find((r) => !r.isDm);
    ok('注册后能拿到房间', !!room, JSON.stringify(rooms.body.rooms?.slice(0, 2)));

    section('元信息与时间校验');
    const meta = await anon.get('/api/meta');
    ok('meta 标出定时消息和限制', meta.body.features.scheduled === true
      && meta.body.features.scheduledMaxPerRoom === 2
      && meta.body.features.scheduledMinDelayMs === 1000, JSON.stringify(meta.body.features));
    const emptyList = await alice.get(`/api/rooms/${room.id}/scheduled`);
    ok('初始列表为空', emptyList.status === 200 && emptyList.body.scheduled.length === 0, `${emptyList.status}/${JSON.stringify(emptyList.body)}`);
    const now = Date.now();
    const empty = await alice.post(`/api/rooms/${room.id}/scheduled`, { body: '   ', sendAt: now + 5000 });
    ok('空内容被拒', empty.status === 400 && empty.body.error.code === 'scheduled_empty', `${empty.status}/${empty.body.error?.code}`);
    const tooSoon = await alice.post(`/api/rooms/${room.id}/scheduled`, { body: '太早', sendAt: now + 100 });
    ok('少于最小提前量被拒', tooSoon.status === 400 && tooSoon.body.error.code === 'scheduled_too_soon', `${tooSoon.status}/${tooSoon.body.error?.code}`);
    const tooFar = await alice.post(`/api/rooms/${room.id}/scheduled`, { body: '太远', sendAt: now + 3 * 86400000 });
    ok('超过最大天数被拒', tooFar.status === 400 && tooFar.body.error.code === 'scheduled_too_far', `${tooFar.status}/${tooFar.body.error?.code}`);
    const cmd = await alice.post(`/api/rooms/${room.id}/scheduled`, { body: '/help', sendAt: now + 5000 });
    ok('斜杠命令不被静默当作普通消息', cmd.status === 400 && cmd.body.error.code === 'scheduled_command', `${cmd.status}/${cmd.body.error?.code}`);
    const badReply = await alice.post(`/api/rooms/${room.id}/scheduled`, { body: '回复', sendAt: now + 5000, replyTo: 999999 });
    ok('无效回复目标被拒', badReply.status === 400 && badReply.body.error.code === 'scheduled_bad_reply', `${badReply.status}/${badReply.body.error?.code}`);

    section('创建、列表与数量上限');
    const body1 = `定时消息 A ${Date.now()}`;
    const sendAt1 = Date.now() + 1800;
    const ws = await alice.connectWs();
    ws.send('subscribe', { roomId: room.id });
    const created = await alice.post(`/api/rooms/${room.id}/scheduled`, { body: body1, sendAt: sendAt1 });
    ok('创建定时消息成功', created.status === 201 && created.body.scheduled.status === 'pending'
      && created.body.scheduled.body === body1, `${created.status}/${JSON.stringify(created.body)}`);
    const list1 = await alice.get(`/api/rooms/${room.id}/scheduled`);
    ok('列表只返回自己的待发送消息', list1.body.scheduled.length === 1 && list1.body.scheduled[0].id === created.body.scheduled.id, JSON.stringify(list1.body));
    const second = await alice.post(`/api/rooms/${room.id}/scheduled`, { body: '第二条', sendAt: Date.now() + 3600000 });
    ok('可以安排第二条', second.status === 201 && second.body.scheduled.status === 'pending', `${second.status}/${second.body.error?.code}`);
    const third = await alice.post(`/api/rooms/${room.id}/scheduled`, { body: '第三条', sendAt: Date.now() + 3600000 });
    ok('超过单房间上限被拒', third.status === 409 && third.body.error.code === 'scheduled_too_many', `${third.status}/${third.body.error?.code}`);

    section('取消');
    const canceled = await alice.del(`/api/scheduled/${second.body.scheduled.id}`);
    ok('可以取消自己的定时消息', canceled.status === 200 && canceled.body.scheduled.status === 'canceled', `${canceled.status}/${JSON.stringify(canceled.body)}`);
    const cancelAgain = await alice.del(`/api/scheduled/${second.body.scheduled.id}`);
    ok('重复取消被拒', cancelAgain.status === 409 && cancelAgain.body.error.code === 'scheduled_not_pending', `${cancelAgain.status}/${cancelAgain.body.error?.code}`);
    const listAfterCancel = await alice.get(`/api/rooms/${room.id}/scheduled`);
    ok('取消后列表只剩待发送的一条', listAfterCancel.body.scheduled.length === 1 && listAfterCancel.body.scheduled[0].id === created.body.scheduled.id, JSON.stringify(listAfterCancel.body));

    section('到期投递与实时广播');
    const event = await ws.waitFor('message:new', 5000, (m) => m.message && m.message.body === body1);
    ok('到期后通过 WebSocket 推送 message:new', !!event && event.roomId === room.id, JSON.stringify(event).slice(0, 200));
    const messages = await alice.get(`/api/rooms/${room.id}/messages?limit=40`);
    ok('消息列表里出现定时消息', messages.body.messages.some((m) => m.body === body1 && m.userId === alice.user.id), JSON.stringify(messages.body.messages?.slice(-3)));
    const sentRow = sqliteStatus(created.body.scheduled.id);
    if ((process.env.STORAGE || 'sqlite') !== 'pg') {
      ok('SQLite 里状态变成 sent 且记录 message_id', sentRow && sentRow.status === 'sent' && sentRow.message_id > 0, JSON.stringify(sentRow));
    } else {
      ok('PG 模式跳过直接读 SQLite', true);
    }
    const afterSend = await alice.get(`/api/rooms/${room.id}/scheduled`);
    ok('发送后不再出现在待发送列表', afterSend.body.scheduled.length === 0, JSON.stringify(afterSend.body));

    section('取消后不会发送');
    const bodyCancel = `取消的消息 ${Date.now()}`;
    const toCancel = await alice.post(`/api/rooms/${room.id}/scheduled`, { body: bodyCancel, sendAt: Date.now() + 1300 });
    const cancelNow = await alice.del(`/api/scheduled/${toCancel.body.scheduled.id}`);
    ok('安排后立刻取消成功', cancelNow.status === 200, `${cancelNow.status}/${cancelNow.body.error?.code}`);
    await sleep(1800);
    const messages2 = await alice.get(`/api/rooms/${room.id}/messages?limit=80`);
    ok('取消的消息没有落库', !messages2.body.messages.some((m) => m.body === bodyCancel), bodyCancel);
    const canceledRow = sqliteStatus(toCancel.body.scheduled.id);
    if ((process.env.STORAGE || 'sqlite') !== 'pg') {
      ok('取消状态已落库', canceledRow && canceledRow.status === 'canceled', JSON.stringify(canceledRow));
    } else {
      ok('PG 模式跳过取消状态直查', true);
    }

    section('权限与失败投递');
    const privateRoom = await alice.post('/api/rooms', { name: `定时私密 ${Date.now()}`, isPrivate: true, password: 'x' });
    ok('创建私密房间成功', privateRoom.status === 201, `${privateRoom.status}/${privateRoom.body.error?.code}`);
    const bob = new Client(BASE);
    await bob.register('bob-sched', 'test1234', 'Bob Schedule');
    const bobPost = await bob.post(`/api/rooms/${privateRoom.body.room.id}/scheduled`, { body: '闯入', sendAt: Date.now() + 5000 });
    ok('非成员不能安排私密房间消息', bobPost.status === 403 && bobPost.body.error.code === 'not_member', `${bobPost.status}/${bobPost.body.error?.code}`);

    const failBody = `离房后失败 ${Date.now()}`;
    const failSchedule = await alice.post(`/api/rooms/${room.id}/scheduled`, { body: failBody, sendAt: Date.now() + 1300 });
    const leave = await alice.post(`/api/rooms/${room.id}/leave`, {});
    ok('可以离开房间', leave.status === 200, `${leave.status}/${leave.body.error?.code}`);
    await sleep(1800);
    const failRow = sqliteStatus(failSchedule.body.scheduled.id);
    if ((process.env.STORAGE || 'sqlite') !== 'pg') {
      ok('成员离开后投递失败并记录原因', failRow && failRow.status === 'failed' && failRow.error === 'not_member', JSON.stringify(failRow));
    } else {
      ok('PG 模式跳过直接读 SQLite', true);
    }

    section('审计');
    const admin = new Client(BASE);
    await admin.login('admin', 'admin123');
    const scheduleAudit = await admin.get(`/api/admin/audit?action=message.schedule&actor=${alice.user.id}&limit=50`);
    ok('创建定时消息写审计且分类为内容', scheduleAudit.status === 200 && scheduleAudit.body.entries.length >= 3
      && scheduleAudit.body.entries.every((e) => e.category === 'content'), `${scheduleAudit.status}/${scheduleAudit.body.entries?.length}`);
    const sendAudit = await admin.get(`/api/admin/audit?action=message.schedule_send&actor=${alice.user.id}`);
    ok('成功投递写审计', sendAudit.body.entries.length >= 1, String(sendAudit.body.entries?.length));
    const failAudit = await admin.get(`/api/admin/audit?action=message.schedule_fail&actor=${alice.user.id}`);
    ok('失败投递写 warn 审计', failAudit.body.entries.length >= 1 && failAudit.body.entries.some((e) => e.level === 'warn'), String(failAudit.body.entries?.length));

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
