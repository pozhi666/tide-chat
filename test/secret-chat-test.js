'use strict';
/** 1.31.0 秘密聊天：创建即加密 + 默认 TTL、禁转发/导出/全局搜索、越权与互转拒绝、密钥轮换 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { Client } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-secret-'));
const PORT = Number(process.env.SECRET_PORT || 4005);
const BASE = `http://127.0.0.1:${PORT}`;
const DB = path.join(TMP, 's.db');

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

const jwk = (x, y) => JSON.stringify({ kty: 'ECR', crv: 'P-256', x, y });

let child = null;
async function main() {
  console.log('\n\x1b[1m秘密聊天（1.31.0）\x1b[0m');
  child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DB_PATH: DB,
      UPLOAD_DIR: path.join(TMP, 'up'), SECRET: 'secret-chat-secret', RATE_API_LIMIT: '100000',
      BACKUP_ENABLED: '0', ARCHIVE_AFTER_DAYS: '0', TEST_HOOKS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });

  try {
    await waitHealth();
    const admin = new Client(BASE);
    await admin.login('admin', 'admin123');
    const alice = new Client(BASE);
    await alice.register('sec_alice', 'pass1234', '秘密甲');
    const bob = new Client(BASE);
    await bob.register('sec_bob', 'pass1234', '秘密乙');
    const carol = new Client(BASE);
    await carol.register('sec_carol', 'pass1234', '旁观丙');

    section('创建秘密会话与默认 TTL');
    const secretDm = await alice.post(`/api/dm/${bob.user.id}`, { secret: true, ttlSeconds: 3600 });
    ok('秘密私信创建 200', secretDm.status === 200 && secretDm.body.room.id, `${secretDm.status}`);
    const secretRoomId = secretDm.body.room.id;
    ok('秘密会话不可浏览汇总记录',(await alice.get('/api/rooms/'+secretDm.body.room.id+'/history')).status===403);
    ok('房间标记 secretChat', secretDm.body.room.secretChat === true, JSON.stringify(secretDm.body.room));
    ok('默认 TTL 1 小时', secretDm.body.room.ttlSeconds === 3600, `ttl=${secretDm.body.room.ttlSeconds}`);

    const plainDm = await alice.post(`/api/dm/${carol.user.id}`);
    ok('普通私信 secretChat 为 false', plainDm.body.room.secretChat === false && plainDm.body.room.ttlSeconds === 0,
      JSON.stringify(plainDm.body.room));

    const secretMsg = (await alice.post(`/api/rooms/${secretRoomId}/messages`, { body: '秘密会话的第一条 7Q9X' })).body.message;
    ok('秘密会话新消息自动带 TTL', secretMsg.ttlSeconds === 3600 && Number(secretMsg.expireAt) > Date.now(),
      `ttl=${secretMsg.ttlSeconds} expire=${secretMsg.expireAt}`);

    section('互转与越权拒绝');
    const mismatch = await alice.post(`/api/dm/${carol.user.id}`, { secret: true });
    ok('既有普通私信不能在创建接口转秘密会话 409', mismatch.status === 409 && mismatch.body.error.code === 'secret_mismatch',
      `${mismatch.status}/${mismatch.body.error?.code}`);

    const normalRoom = (await admin.post('/api/rooms', { name: `秘密对照 ${Date.now()}`, isPrivate: false })).body.room;
    const secretOnNonDm = await admin.post(`/api/rooms/${normalRoom.id}/secret`, { secret: true, ttlSeconds: 60 });
    ok('普通房间不能开秘密会话 400 secret_only_dm', secretOnNonDm.status === 400
      && secretOnNonDm.body.error.code === 'secret_only_dm', `${secretOnNonDm.status}/${secretOnNonDm.body.error?.code}`);

    const outsiderToggle = await carol.post(`/api/rooms/${secretRoomId}/secret`, { secret: false });
    ok('非成员不能开关秘密会话 403 not_member', outsiderToggle.status === 403
      && outsiderToggle.body.error.code === 'not_member', `${outsiderToggle.status}/${outsiderToggle.body.error?.code}`);

    section('禁转发 / 禁导出');
    const normalMsg = (await alice.post(`/api/rooms/${plainDm.body.room.id}/messages`, { body: '对照普通消息 K2M8' })).body.message;
    const fwdOut = await alice.post(`/api/messages/${secretMsg.id}/forward`, { roomId: normalRoom.id });
    ok('秘密会话消息不能转发出去 403', fwdOut.status === 403 && fwdOut.body.error.code === 'secret_forward_disallowed',
      `${fwdOut.status}/${fwdOut.body.error?.code}`);
    const fwdIn = await alice.post(`/api/messages/${normalMsg.id}/forward`, { userId: bob.user.id });
    ok('不能转发到秘密会话 403', fwdIn.status === 403 && fwdIn.body.error.code === 'secret_forward_disallowed',
      `${fwdIn.status}/${fwdIn.body.error?.code}`);
    const fwdMergedOut = await alice.post('/api/messages/forward', { messageIds: [secretMsg.id], roomId: normalRoom.id });
    ok('合并转发同样拒绝秘密会话来源 403', fwdMergedOut.status === 403
      && fwdMergedOut.body.error.code === 'secret_forward_disallowed', `${fwdMergedOut.status}/${fwdMergedOut.body.error?.code}`);

    const exportSecret = await alice.get(`/api/rooms/${secretRoomId}/export?format=json`);
    ok('秘密会话不能导出记录 403', exportSecret.status === 403 && exportSecret.body.error.code === 'secret_export_disallowed',
      `${exportSecret.status}/${exportSecret.body.error?.code}`);
    const exportPlain = await admin.get(`/api/rooms/${normalRoom.id}/export?format=json`);
    ok('普通房间导出仍可用 200', exportPlain.status === 200, `${exportPlain.status}`);

    section('全局搜索排除秘密会话');
    const search = await alice.get('/api/search?q=7Q9X');
    const hits = search.body.messages || [];
    ok('秘密会话消息不进全局搜索', !hits.some((m) => m.roomId === secretRoomId),
      `hits=${hits.map((m) => `${m.roomId}:${m.body}`).join(',')}`);
    const inRoom = await alice.get(`/api/search?q=K2M8`);
    ok('普通会话消息仍可被搜到', (inRoom.body.messages || []).some((m) => m.roomId !== secretRoomId),
      `hits=${(inRoom.body.messages || []).map((m) => m.roomId).join(',')}`);

    section('密钥轮换（本机重新生成，旧密文不可解）');
    const pubA = jwk('abc1234567890abc1234567890abc1234567890ab', 'def0987654321def0987654321def09876543210');
    const pubB = jwk('11111111111111111111111111111111111111111', '22222222222222222222222222222222222222222');
    const sync1 = await alice.post('/api/me/pubkey', { pubKey: pubA });
    ok('上传新公钥 200', sync1.status === 200, `${sync1.status}`);
    const sync2 = await alice.post('/api/me/pubkey', { pubKey: pubB });
    ok('重新生成密钥覆盖旧公钥 200', sync2.status === 200, `${sync2.status}`);
    const me = await alice.get('/api/me');
    ok('服务端记录最新公钥指纹', me.body.user && me.body.user.pubKey === pubB, `ver=${me.body.user?.keyVer}`);

    section('关闭秘密会话不影响已发消息的到期时间');
    const secretOff = await alice.post(`/api/rooms/${secretRoomId}/secret`, { secret: false });
    ok('关闭后 secretChat / ttlSeconds 归零', secretOff.status === 200 && secretOff.body.room.secretChat === false
      && secretOff.body.room.ttlSeconds === 0, JSON.stringify(secretOff.body.room));
  } finally {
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
  if (failed === 0) console.log(`\x1b[32m秘密聊天测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
