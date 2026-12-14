'use strict';
/** 多人通话信令测试：不涉及真实 WebRTC，只验证服务端把 join/offer/answer/state/screen/leave 转对。 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { Client } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-signal-'));
const PORT = Number(process.env.SIGNAL_PORT || 3943);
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
      req.on('error', () => { if (Date.now() - started > 15000) reject(new Error('超时')); else setTimeout(tick, 150); });
    };
    tick();
  });
}

async function main() {
  console.log('\n\x1b[1m多人通话信令\x1b[0m');
  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
      DB_PATH: path.join(TMP, 's.db'), UPLOAD_DIR: path.join(TMP, 'up'), SECRET: 'signal-secret',
      RATE_API_LIMIT: '100000', RATE_MESSAGE_LIMIT: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  try {
    await waitHealth();
    const alice = new Client(BASE);
    await alice.register('sig_alice', 'test1234', '信令A');
    const bob = new Client(BASE);
    await bob.register('sig_bob', 'test1234', '信令B');
    await bob.post('/api/rooms/1/join', {});

    const wsA = await alice.connectWs();
    const wsB = await bob.connectWs();
    await wsA.waitFor('ready', 4000);
    await wsB.waitFor('ready', 4000);

    wsA.send('call:join', { roomId: 1, media: 'audio' });
    const joinedA = await wsA.waitFor('call:joined', 4000);
    ok('A 加入通话成功', !!joinedA.callId && joinedA.participants.length === 1);
    const callId = joinedA.callId;

    wsB.send('call:join', { roomId: 1, media: 'video' });
    const joinedB = await wsB.waitFor('call:joined', 4000);
    ok('B 拿到已有参与者列表', joinedB.participants.length === 2);
    ok('B 的媒体类型被记录', joinedB.participants.some((p) => p.user.id === bob.user.id && p.media === 'video'));
    const stateA = await wsA.waitFor('call:state', 4000, (m) => m.participants.length === 2);
    ok('A 收到房间通话状态更新', !!stateA && stateA.callId === callId);

    wsB.send('call:offer', { to: alice.user.id, sdp: { type: 'offer', sdp: 'v=0 fake' }, roomId: 1, callId });
    const offer = await wsA.waitFor('call:offer', 4000);
    ok('offer 转发给目标用户', offer.from.id === bob.user.id && offer.callId === callId);
    ok('offer 携带 SDP', offer.sdp && offer.sdp.type === 'offer');

    wsA.send('call:answer', { to: bob.user.id, sdp: { type: 'answer', sdp: 'v=0 fake' }, roomId: 1, callId });
    const answer = await wsB.waitFor('call:answer', 4000);
    ok('answer 回流给发起方', answer.from.id === alice.user.id);

    wsB.send('call:ice', { to: alice.user.id, candidate: { candidate: 'candidate:1 1 UDP 1 1.1.1.1 1 typ host' }, roomId: 1, callId });
    const ice = await wsA.waitFor('call:ice', 4000);
    ok('ICE 候选被转发', !!ice.candidate && ice.candidate.candidate.includes('typ host'));

    wsA.send('call:screen', { roomId: 1, on: true });
    const screenState = await wsB.waitFor('call:state', 4000, (m) => m.participants.some((p) => p.screen));
    ok('屏幕共享状态广播给其他人', !!screenState);

    wsB.send('call:leave', { roomId: 1 });
    const left = await wsA.waitFor('call:left', 4000);
    ok('离开通话会通知其他人', left.userId === bob.user.id);
    const stateAfter = await wsA.waitFor('call:state', 4000, (m) => m.participants.length === 1);
    ok('离开后参与者列表更新', !!stateAfter);

    // 非成员不能加入通话（注册会自动加入系统房间，所以另建一个房间来测）
    const privateRoom = await bob.post('/api/rooms', { name: '信令私有房', isPrivate: true, password: 'pw123456' });
    const outsider = new Client(BASE);
    await outsider.register('sig_out', 'test1234', '旁观者');
    const wsO = await outsider.connectWs();
    await wsO.waitFor('ready', 4000);
    wsO.send('call:join', { roomId: privateRoom.body.room.id, media: 'audio' });
    const err = await wsO.waitFor('error', 4000);
    ok('非成员不能加入房间通话', err.code === 'not_member');

    wsA.close(); wsB.close(); wsO.close();
  } finally {
    await new Promise((resolve) => {
      proc.once('exit', resolve);
      proc.kill('SIGTERM');
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
      setTimeout(resolve, 2500);
    });
    fs.rmSync(TMP, { recursive: true, force: true });
    if (failed) console.log(log.slice(-800));
  }

  console.log(`\n${'─'.repeat(48)}`);
  if (failed === 0) console.log(`\x1b[32m信令测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
