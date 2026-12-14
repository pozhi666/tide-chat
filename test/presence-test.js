'use strict';
/* 1.20.0 在线状态与正在输入：多端聚合、下线广播、typing 过期、隐私三档、
   越权不推送、私信隔离。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Client } = require('./helpers');

const PORT = Number(process.env.PRESENCE_PORT || 3996);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-presence-'));
const DATA = path.join(TMP, 'data');
const DB_PATH = path.join(DATA, 'p.db');
const SECRET = 'presence-secret-0123456789';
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
    const carol = new Client(BASE);
    await alice.register('pr_alice', 'test1234', 'Alice PR');
    await bob.register('pr_bob', 'test1234', 'Bob PR');
    await carol.register('pr_carol', 'test1234', 'Carol PR');

    const room = (await alice.post('/api/rooms', { name: '在线测试房', isPrivate: false })).body.room;
    await bob.post(`/api/rooms/${room.id}/join`, {});
    // carol 不是成员，用于越权隔离断言

    const aliceWs = await alice.connectWs();
    const aliceWs2 = await alice.connectWs(); // 第二端：多端聚合
    const bobWs = await bob.connectWs();
    const carolWs = await carol.connectWs();
    await aliceWs.waitFor('ready');
    await aliceWs2.waitFor('ready');
    await bobWs.waitFor('ready');
    await carolWs.waitFor('ready');
    // 后接入的成员需要触发一次上线刷新才能收到存量成员的在线状态
    aliceWs.send('presence', { presence: 'online' });

    section('上线广播与多端聚合');
    const onlineEvt = await bobWs.waitFor('presence', 3000, (m) => m.userId === alice.user.id && m.presence === 'online');
    ok('成员收到 alice 上线广播', !!onlineEvt, JSON.stringify(onlineEvt && onlineEvt.presence));
    ok('上线事件带最后上线时间', !!onlineEvt && onlineEvt.lastSeenAt > 0, String(onlineEvt && onlineEvt.lastSeenAt));

    section('隐私：没有人可见');
    await alice.patch('/api/me', { presenceVisibility: 'nobody' });
    const hiddenEvt = await bobWs.waitFor('presence', 3000, (m) => m.userId === alice.user.id);
    ok('nobody 下对成员显示隐藏', !!hiddenEvt && hiddenEvt.hidden === true, JSON.stringify(hiddenEvt && hiddenEvt.hidden));
    ok('nobody 下不暴露在线状态', !!hiddenEvt && hiddenEvt.presence === 'offline', JSON.stringify(hiddenEvt && hiddenEvt.presence));
    ok('nobody 下不暴露最后上线时间', !!hiddenEvt && hiddenEvt.lastSeenAt === 0, String(hiddenEvt && hiddenEvt.lastSeenAt));

    section('隐私：所有人可见');
    await alice.patch('/api/me', { presenceVisibility: 'everyone' });
    const everyoneEvt = await bobWs.waitFor('presence', 3000, (m) => m.userId === alice.user.id && m.presence === 'online');
    ok('everyone 下成员看到在线', !!everyoneEvt, '');
    ok('everyone 下带最后上线时间', !!everyoneEvt && everyoneEvt.lastSeenAt > 0, '');

    section('隐私：仅同房间成员');
    await alice.patch('/api/me', { presenceVisibility: 'members' });
    const memberEvt = await bobWs.waitFor('presence', 3000, (m) => m.userId === alice.user.id);
    ok('members 下同房间成员看到状态', !!memberEvt && memberEvt.presence === 'online', JSON.stringify(memberEvt && memberEvt.presence));
    ok('members 下不打隐藏标记', !!memberEvt && memberEvt.hidden === false, JSON.stringify(memberEvt && memberEvt.hidden));

    section('非法隐私取值 400');
    const badVis = await alice.patch('/api/me', { presenceVisibility: 'strangers' });
    ok('非法可见范围返回 400', badVis.status === 400, String(badVis.status));

    section('正在输入：开关与过期');
    // 先关闭上报
    await alice.patch('/api/me', { shareTyping: false });
    bobWs.queue.length = 0;
    aliceWs.send('typing', { roomId: room.id, typing: true });
    await sleep(500);
    const typingOff = bobWs.queue.some((m) => m.type === 'typing' && m.userId === alice.user.id);
    ok('关闭后不上报正在输入', !typingOff, '');

    // 打开上报
    await alice.patch('/api/me', { shareTyping: true });
    aliceWs.send('typing', { roomId: room.id, typing: true });
    const typingOn = await bobWs.waitFor('typing', 3000, (m) => m.userId === alice.user.id && m.typing === true);
    ok('开启后成员收到正在输入', !!typingOn, '');
    const nonMemberTyping = carolWs.queue.some((m) => m.type === 'typing' && m.userId === alice.user.id);
    ok('正在输入不推给非成员', !nonMemberTyping, '');

    // 服务端 6s 自动过期
    const typingOffEvt = await waitFor(async () => {
      const m = bobWs.queue.find((x) => x.type === 'typing' && x.userId === alice.user.id && x.typing === false);
      return m || null;
    }, 8000, 200);
    ok('正在输入到期后自动清除', !!typingOffEvt, '');

    section('私信隔离与下线');
    await alice.post(`/api/dm/${carol.user.id}`);
    await carol.post(`/api/dm/${alice.user.id}`);
    const dmPresence = await carolWs.waitFor('presence', 3000, (m) => m.userId === alice.user.id);
    ok('私信对端能收到在线状态', !!dmPresence && dmPresence.presence === 'online', JSON.stringify(dmPresence && dmPresence.presence));

    // 关掉 alice 两端 → 下线广播
    aliceWs.close(); aliceWs2.close();
    await sleep(400);
    const offlineEvt = await bobWs.waitFor('presence', 3000, (m) => m.userId === alice.user.id && m.presence === 'offline');
    ok('最后一端断开后广播离线', !!offlineEvt, '');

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
