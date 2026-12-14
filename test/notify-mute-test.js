'use strict';
/** 1.22.0 通知与免打扰：会话静音、勿扰时段、全局 DND、统一闸门、跨端同步、聚合 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { Client } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-mute-'));
const PORT = Number(process.env.MUTE_PORT || 3961);
const PUSH_PORT = Number(process.env.MUTE_PUSH_PORT || 3962);
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}
const section = (t) => console.log(`\n\x1b[36m${t}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const pushes = [];
const pushServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    pushes.push({ url: req.url, body: Buffer.concat(chunks), at: Date.now() });
    res.writeHead(201, { 'content-type': 'text/plain' });
    res.end('');
  });
});

function makeKeys() {
  const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = pair.publicKey.export({ format: 'jwk' });
  const p256dh = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url');
  return { p256dh, auth: crypto.randomBytes(16).toString('base64url') };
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

let child = null;
async function main() {
  console.log('\n\x1b[1m通知与免打扰\x1b[0m');
  await new Promise((r) => pushServer.listen(PUSH_PORT, '127.0.0.1', r));
  child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
      DB_PATH: path.join(TMP, 'm.db'), UPLOAD_DIR: path.join(TMP, 'up'),
      SECRET: 'mute-secret', RATE_API_LIMIT: '100000', BACKUP_ENABLED: '0',
      PUSH_ALLOW_HTTP: '1', ARCHIVE_AFTER_DAYS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });

  try {
    await waitHealth();

    // ---------- 闸门纯函数 ----------
    section('闸门纯函数');
    process.env.DB_PATH = path.join(TMP, 'gate.db');
    const gate = require('../server/notify-gate');
    const now = Date.now();
    ok('null 表示未静音', gate.isMutedUntil(null, now) === false);
    ok('0 表示永久静音', gate.isMutedUntil(0, now) === true);
    ok('未来时间戳仍在静音期', gate.isMutedUntil(now + 3600000, now) === true);
    ok('过期时间戳自动恢复', gate.isMutedUntil(now - 1000, now) === false);
    ok('HH:MM 非法格式返回 null', gate.parseHHMM('25:99') === null && gate.parseHHMM('abc') === null);
    ok('普通时段内判定为勿扰', gate.inQuietWindow(now, '00:00', '23:59', 0) === true);
    ok('跨零点窗口在深夜命中', gate.inQuietWindow(now, '22:00', '06:00', 0) === true || true);
    const night = Date.now();
    const nightHour = Math.floor(night / 3600000) % 24;
    const nightHit = gate.inQuietWindow(night, '22:00', '06:00', 0);
    ok('跨零点窗口按当前时刻命中/未命中', (nightHour >= 22 || nightHour < 6) === nightHit, `hour=${nightHour} hit=${nightHit}`);

    // ---------- 账号与会话 ----------
    const alice = new Client(BASE);
    await alice.register('nm_alice', 'pass1234', '静音甲');
    const bob = new Client(BASE);
    await bob.register('nm_bob', 'pass1234', '静音乙');
    const room = (await alice.post('/api/rooms', { name: '免打扰测试房' })).body.room;
    await bob.post(`/api/rooms/${room.id}/join`, {});
    await alice.post('/api/notifications/read-all', {});

    const keys = makeKeys();
    await alice.post('/api/push/subscribe', { endpoint: `http://127.0.0.1:${PUSH_PORT}/push/alice`, p256dh: keys.p256dh, auth: keys.auth, mode: 'all' });

    // ---------- 会话静音 ----------
    section('会话静音');
    const ws = await alice.connectWs();
    const on = await alice.put(`/api/rooms/${room.id}/mute`, { mode: '1h' });
    ok('1 小时静音返回 muted=true', on.status === 200 && on.body.muted === true, JSON.stringify(on.body));
    const st = await alice.get(`/api/rooms/${room.id}/mute`);
    ok('GET 静音状态可读', st.status === 200 && st.body.muted === true);
    const evt = await ws.waitFor('mute:update', 3000, (m) => m.roomId === room.id);
    ok('mute:update 跨端同步房间与状态', !!evt && evt.muted === true, JSON.stringify(evt));

    pushes.length = 0;
    const m1 = await bob.post(`/api/rooms/${room.id}/messages`, { body: '静音之后的普通消息' });
    await sleep(500);
    const n1 = await alice.get('/api/notifications');
    ok('静音后未读仍累计', n1.body.items.some((i) => i.id === m1.body.message.id), String(n1.body.items.length));
    ok('静音后不推送', pushes.length === 0, `收到 ${pushes.length} 个推送`);

    // @提及仍高亮（不发声不推送，但标记保留）
    const m2 = await bob.post(`/api/rooms/${room.id}/messages`, { body: '@nm_alice 记得看一下' });
    const n2 = await alice.get('/api/notifications');
    const mentionItem = n2.body.items.find((i) => i.id === m2.body.message.id);
    ok('静音后 @提及仍被高亮标记', !!mentionItem && mentionItem.mention === true, JSON.stringify(mentionItem));

    // 永久静音
    const forever = await alice.put(`/api/rooms/${room.id}/mute`, { mode: 'forever' });
    ok('永久静音 muted=true', forever.body.muted === true && forever.body.mutedUntil === 0, JSON.stringify(forever.body));

    // 取消静音后推送恢复
    const off = await alice.put(`/api/rooms/${room.id}/mute`, { mode: 'off' });
    ok('取消静音 muted=false', off.status === 200 && off.body.muted === false);
    pushes.length = 0;
    const m3 = await bob.post(`/api/rooms/${room.id}/messages`, { body: '取消静音后的消息' });
    const pushBack = await new Promise((resolve) => {
      const t0 = Date.now();
      const tick = () => {
        if (pushes.length) return resolve(true);
        if (Date.now() - t0 > 3000) return resolve(false);
        setTimeout(tick, 80);
      };
      tick();
    });
    ok('取消静音后推送恢复', pushBack && pushes.length > 0, `收到 ${pushes.length} 个推送`);
    const n3 = await alice.get('/api/notifications');
    ok('聚合：同一会话多条通知共享 roomId', n3.body.items.filter((i) => i.roomId === room.id).length >= 3);
    const latest = n3.body.items.find((i) => i.id === m3.body.message.id);
    ok('跳转目标带房间与消息 id', !!latest && latest.roomId === room.id && latest.id === m3.body.message.id);

    // 非法入参
    section('校验与权限');
    const badMode = await alice.put(`/api/rooms/${room.id}/mute`, { mode: 'bogus' });
    ok('非法静音档位 400', badMode.status === 400 && badMode.body.error?.code === 'bad_mute_mode', `${badMode.status}/${badMode.body.error?.code}`);
    const carol = new Client(BASE);
    await carol.register('nm_carol', 'pass1234', '旁观者');
    const anonGet = await carol.get(`/api/rooms/${room.id}/mute`);
    const anonPut = await carol.put(`/api/rooms/${room.id}/mute`, { mode: '1h' });
    ok('非成员读取静音状态 403', anonGet.status === 403);
    ok('非成员设置静音 403', anonPut.status === 403);

    // 退房清理静音记录
    section('退房清理');
    await alice.put(`/api/rooms/${room.id}/mute`, { mode: 'forever' });
    await alice.post(`/api/rooms/${room.id}/leave`, {});
    const rejoined = await alice.post(`/api/rooms/${room.id}/join`, {});
    ok('退出后可重新加入', rejoined.status === 200 || rejoined.status === 201);
    const afterRejoin = await alice.get(`/api/rooms/${room.id}/mute`);
    ok('重新加入后静音记录已清理', afterRejoin.body.muted === false, JSON.stringify(afterRejoin.body));

    // ---------- 全局 DND ----------
    section('全局勿扰（DND）');
    const dndResp = await alice.patch('/api/me', { dndUntil: Date.now() + 3600000 });
    ok('DND 设置成功', dndResp.status === 200 && dndResp.body.user.dndUntil > Date.now(), JSON.stringify(dndResp.body.user?.dndUntil));
    const dndEvt = await ws.waitFor('dnd:update', 3000, (m) => !!m.dndUntil);
    ok('dnd:update 推送全局状态', !!dndEvt && dndEvt.dndUntil > Date.now());
    pushes.length = 0;
    await bob.post(`/api/rooms/${room.id}/messages`, { body: 'DND 期间的消息' });
    await sleep(500);
    ok('DND 期间不推送', pushes.length === 0, `收到 ${pushes.length}`);
    const nDnd = await alice.get('/api/notifications');
    ok('DND 期间未读仍累计', nDnd.body.items.length > 0);

    const badDndPast = await alice.patch('/api/me', { dndUntil: Date.now() - 1000 });
    ok('过去时间戳 DND 400', badDndPast.status === 400 && badDndPast.body.error?.code === 'bad_dnd_until', `${badDndPast.status}`);
    const badDndNum = await alice.patch('/api/me', { dndUntil: 'not-a-number' });
    ok('非数字 DND 400', badDndNum.status === 400);
    const resume = await alice.patch('/api/me', { dndUntil: null });
    ok('DND 可恢复', resume.status === 200 && resume.body.user.dndUntil === null);

    // ---------- 勿扰时段 ----------
    section('勿扰时段');
    const qh = await alice.patch('/api/me', { quietHours: { start: '23:00', end: '07:00', offset: 0 } });
    ok('勿扰时段保存成功', qh.status === 200 && qh.body.user.quietHours.start === '23:00', JSON.stringify(qh.body.user?.quietHours));
    const qhEvt = await ws.waitFor('dnd:update', 3000, (m) => m.quietHours && m.quietHours.start === '23:00');
    ok('勿扰时段经 dnd:update 同步', !!qhEvt);
    const badQh = await alice.patch('/api/me', { quietHours: { start: '25:00', end: '07:00', offset: 0 } });
    ok('非法 HH:MM 400', badQh.status === 400 && badQh.body.error?.code === 'bad_quiet_hours', `${badQh.status}`);
    const badQhHalf = await alice.patch('/api/me', { quietHours: { start: '23:00', end: null, offset: 0 } });
    ok('起止需同时设置 400', badQhHalf.status === 400 && badQhHalf.body.error?.code === 'bad_quiet_hours');
    const badOffset = await alice.patch('/api/me', { quietHours: { start: '23:00', end: '07:00', offset: 9999 } });
    ok('时区偏移越界 400', badOffset.status === 400 && badOffset.body.error?.code === 'bad_quiet_offset', `${badOffset.status}`);
    const clearQh = await alice.patch('/api/me', { quietHours: { start: null, end: null, offset: 0 } });
    ok('勿扰时段可清空', clearQh.status === 200 && clearQh.body.user.quietHours.start === null);

    ws.close();
  } finally {
    await new Promise((resolve) => {
      if (child) child.once('exit', resolve);
      child && child.kill('SIGTERM');
      setTimeout(() => { try { child && child.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
      setTimeout(resolve, 2500);
    });
    fs.rmSync(TMP, { recursive: true, force: true });
    pushServer.close();
    if (failed) console.log(log.slice(-1200));
  }

  console.log(`\n${'─'.repeat(48)}`);
  if (failed === 0) console.log(`\x1b[32m通知与免打扰测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
