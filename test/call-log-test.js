'use strict';
/** 1.32.0 通话记录：五种结束原因落库、时长计算、私信隔离、频道禁通话、系统消息、越权 403 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { Client } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-calllog-'));
const PORT = Number(process.env.CALL_LOG_PORT || 4007);
const BASE = `http://127.0.0.1:${PORT}`;
const DB = path.join(TMP, 'c.db');

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}
const section = (t) => console.log(`\n\x1b[36m${t}\x1b[0m`);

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
  console.log('\n\x1b[1m通话记录与通话面板（1.32.0）\x1b[0m');
  child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DB_PATH: DB,
      UPLOAD_DIR: path.join(TMP, 'up'), SECRET: 'call-log-secret', RATE_API_LIMIT: '100000',
      BACKUP_ENABLED: '0', ARCHIVE_AFTER_DAYS: '0', TEST_HOOKS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });

  const sockets = [];
  try {
    await waitHealth();
    const alice = new Client(BASE);
    await alice.register('cl_a', 'pass1234', '通话甲');
    const bob = new Client(BASE);
    await bob.register('cl_b', 'pass1234', '通话乙');
    const carol = new Client(BASE);
    await carol.register('cl_c', 'pass1234', '旁观丙');

    const wa = await alice.connectWs(); sockets.push(wa);
    const wb = await bob.connectWs(); sockets.push(wb);
    const wc = await carol.connectWs(); sockets.push(wc);
    await wa.waitFor('ready');
    await wb.waitFor('ready');
    await wc.waitFor('ready');

    const dm = (await alice.post(`/api/dm/${bob.user.id}`)).body.room;
    wa.send('subscribe', { roomId: dm.id });
    wb.send('subscribe', { roomId: dm.id });
    await new Promise((r) => setTimeout(r, 100));

    section('接听后结束（ended）');
    wa.send('call:invite', { to: bob.user.id, roomId: dm.id, media: 'audio' });
    await wb.waitFor('call:invite', 3000);
    wb.send('call:answer', { to: alice.user.id, roomId: dm.id, media: 'audio' });
    await wa.waitFor('call:answer', 3000);
    await new Promise((r) => setTimeout(r, 150));
    wa.send('call:hangup', { to: bob.user.id, roomId: dm.id });
    await wb.waitFor('call:hangup', 3000);
    await new Promise((r) => setTimeout(r, 150));

    let calls = (await alice.get(`/api/rooms/${dm.id}/calls`)).body.calls;
    const ended = calls.find((c) => c.endReason === 'ended');
    ok('存在 ended 记录', !!ended, JSON.stringify(calls.map((c) => c.endReason)));
    ok('时长为非负秒数', !!ended && Number.isInteger(ended.duration) && ended.duration >= 0, `dur=${ended?.duration}`);
    ok('参与者为两人', !!ended && ended.participants.length === 2, `n=${ended?.participants.length}`);
    const endedMsg = (await alice.get(`/api/rooms/${dm.id}/messages`)).body.messages.find((m) => m.kind === 'system');
    ok('结束后写入系统消息', !!endedMsg && /通话已结束/.test(endedMsg.body || ''), JSON.stringify(endedMsg && { body: endedMsg.body, kind: endedMsg.kind }));

    section('拒接（rejected）');
    wa.send('call:invite', { to: bob.user.id, roomId: dm.id, media: 'audio' });
    await wb.waitFor('call:invite', 3000);
    wb.send('call:reject', { to: alice.user.id, roomId: dm.id, reason: 'declined' });
    await wa.waitFor('call:reject', 3000);
    await new Promise((r) => setTimeout(r, 150));
    calls = (await alice.get(`/api/rooms/${dm.id}/calls`)).body.calls;
    ok('存在 rejected 记录', calls.some((c) => c.endReason === 'rejected'), JSON.stringify(calls.map((c) => c.endReason)));

    section('主叫取消（cancelled）');
    wa.send('call:invite', { to: bob.user.id, roomId: dm.id, media: 'video' });
    await wb.waitFor('call:invite', 3000);
    wa.send('call:hangup', { to: bob.user.id, roomId: dm.id });
    await wb.waitFor('call:hangup', 3000);
    await new Promise((r) => setTimeout(r, 150));
    calls = (await alice.get(`/api/rooms/${dm.id}/calls`)).body.calls;
    ok('存在 cancelled 记录', calls.some((c) => c.endReason === 'cancelled'), JSON.stringify(calls.map((c) => c.endReason)));
    ok('视频通话记录标记 kind=video', calls.some((c) => c.endReason === 'cancelled' && c.kind === 'video'), JSON.stringify(calls.map((c) => `${c.endReason}/${c.kind}`)));

    section('未接（missed）：主叫断线');
    wa.send('call:invite', { to: bob.user.id, roomId: dm.id, media: 'audio' });
    await wb.waitFor('call:invite', 3000);
    wa.close();
    await new Promise((r) => setTimeout(r, 300));
    calls = (await bob.get(`/api/rooms/${dm.id}/calls`)).body.calls;
    ok('存在 missed 记录', calls.some((c) => c.endReason === 'missed'), JSON.stringify(calls.map((c) => c.endReason)));

    section('频道禁通话');
    const channel = (await alice.post('/api/rooms', { name: `通话频道 ${Date.now()}`, kind: 'channel' })).body.room;
    const wc2 = await alice.connectWs(); sockets.push(wc2);
    await wc2.waitFor('ready');
    wc2.send('call:join', { roomId: channel.id, media: 'audio' });
    const chErr = await wc2.waitFor('error', 3000);
    ok('频道加入通话 400 channel_no_call', chErr.code === 'channel_no_call', JSON.stringify(chErr));
    const chCalls = await alice.get(`/api/rooms/${channel.id}/calls`);
    ok('频道通话记录接口 400 channel_no_call', chCalls.status === 400 && chCalls.body.error.code === 'channel_no_call',
      `${chCalls.status}/${chCalls.body.error?.code}`);

    section('私信隔离与越权');
    const outsider = await carol.get(`/api/rooms/${dm.id}/calls`);
    ok('非成员拉取通话记录 403 not_member', outsider.status === 403 && outsider.body.error.code === 'not_member',
      `${outsider.status}/${outsider.body.error?.code}`);

    section('普通房间多人通话记录');
    const room = (await bob.post('/api/rooms', { name: `通话房间 ${Date.now()}`, isPrivate: false })).body.room;
    await carol.post(`/api/rooms/${room.id}/join`, {});
    const wb2 = await bob.connectWs(); sockets.push(wb2);
    const wc3 = await carol.connectWs(); sockets.push(wc3);
    await wb2.waitFor('ready');
    await wc3.waitFor('ready');
    wb2.send('call:join', { roomId: room.id, media: 'audio' });
    await wb2.waitFor('call:joined', 3000);
    wc3.send('call:join', { roomId: room.id, media: 'audio' });
    await wc3.waitFor('call:joined', 3000);
    await new Promise((r) => setTimeout(r, 150));
    wb2.send('call:leave', { roomId: room.id });
    await wc3.waitFor('call:left', 3000);
    wc3.send('call:leave', { roomId: room.id });
    await new Promise((r) => setTimeout(r, 150));
    const roomCalls = (await bob.get(`/api/rooms/${room.id}/calls`)).body.calls;
    ok('房间通话结束落库', roomCalls.some((c) => c.endReason === 'ended'), JSON.stringify(roomCalls.map((c) => c.endReason)));

    section('DM 类型冲突：先普通后秘密 / 先秘密后普通');
    // 第一对：先建普通私信，再请求秘密私信 → 409，列表不新增空白会话
    const dave = new Client(BASE);
    await dave.register('cl_d', 'pass1234', '冲突丁');
    const erin = new Client(BASE);
    await erin.register('cl_e', 'pass1234', '冲突戊');
    const dmA = (await dave.post(`/api/dm/${erin.user.id}`, {})).body.room;
    const listBefore = (await dave.get('/api/dm')).body.dms;
    const secretA = await dave.post(`/api/dm/${erin.user.id}`, { secret: true });
    ok('普通私信转秘密私信 409 secret_mismatch', secretA.status === 409 && secretA.body.error.code === 'secret_mismatch',
      `${secretA.status}/${secretA.body.error?.code}`);
    const listAfterA = (await dave.get('/api/dm')).body.dms;
    ok('冲突后未新增空白会话', listAfterA.length === listBefore.length && listAfterA.some((r) => r.id === dmA.id),
      `before=${listBefore.length} after=${listAfterA.length}`);
    // 第二对：先建秘密私信，再请求普通私信 → 409，列表不新增空白会话
    const frank = new Client(BASE);
    await frank.register('cl_f', 'pass1234', '冲突己');
    const gina = new Client(BASE);
    await gina.register('cl_g', 'pass1234', '冲突庚');
    const dmB = (await frank.post(`/api/dm/${gina.user.id}`, { secret: true })).body.room;
    const listBeforeB = (await frank.get('/api/dm')).body.dms;
    const ordinaryB = await frank.post(`/api/dm/${gina.user.id}`, {});
    ok('秘密私信转普通私信 409 secret_mismatch', ordinaryB.status === 409 && ordinaryB.body.error.code === 'secret_mismatch',
      `${ordinaryB.status}/${ordinaryB.body.error?.code}`);
    const listAfterB = (await frank.get('/api/dm')).body.dms;
    ok('冲突后未新增空白会话', listAfterB.length === listBeforeB.length && listAfterB.some((r) => r.id === dmB.id),
      `before=${listBeforeB.length} after=${listAfterB.length}`);
  } finally {
    for (const s of sockets) { try { s.close(); } catch { /* ignore */ } }
    await new Promise((resolve) => {
      if (child) child.once('exit', resolve);
      child && child.kill('SIGTERM');
      setTimeout(() => { try { child && child.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
      setTimeout(resolve, 2500);
    });
    fs.rmSync(TMP, { recursive: true, force: true });
    if (failed) console.log(log.slice(-1200));
  }

  console.log(`\n${'─'.repeat(48)}`);
  if (failed === 0) console.log(`\x1b[32m通话记录测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
