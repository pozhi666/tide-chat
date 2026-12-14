'use strict';
/** 1.26.0 阅后即焚与定时删除：TTL 落库、到点软删 + 广播、重启补扫、越权与边界、归档配合 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { Client } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-burn-'));
const PORT = Number(process.env.BURN_PORT || 3996);
const BASE = `http://127.0.0.1:${PORT}`;
const DB = path.join(TMP, 'b.db');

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
  console.log('\n\x1b[1m阅后即焚与定时删除\x1b[0m');
  child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DB_PATH: DB,
      UPLOAD_DIR: path.join(TMP, 'up'), SECRET: 'burn-secret', RATE_API_LIMIT: '100000',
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
    await alice.register('burn_alice', 'pass1234', '焚毁甲');
    const bob = new Client(BASE);
    await bob.register('burn_bob', 'pass1234', '焚毁乙');
    const carol = new Client(BASE);
    await carol.register('burn_carol', 'pass1234', '焚毁丙');

    section('秘密会话开关');
    const dm = await alice.post(`/api/dm/${bob.user.id}`);
    ok('私信会话已建立', dm.status === 200 && dm.body.room.id, `${dm.status}`);
    const dmRoomId = dm.body.room.id;

    const secretOn = await alice.post(`/api/rooms/${dmRoomId}/secret`, { secret: true, ttlSeconds: 3600 });
    ok('私信可开启秘密会话 200', secretOn.status === 200 && secretOn.body.room.secretChat === true
      && secretOn.body.room.ttlSeconds === 3600, JSON.stringify(secretOn.body.room));

    const normal = await alice.post('/api/rooms', { name: `焚毁普通 ${Date.now()}`, isPrivate: false });
    const secretDmOnly = await alice.post(`/api/rooms/${normal.body.room.id}/secret`, { secret: true, ttlSeconds: 60 });
    ok('普通房间不能开秘密会话 400 secret_only_dm', secretDmOnly.status === 400
      && secretDmOnly.body.error.code === 'secret_only_dm', `${secretDmOnly.status}/${secretDmOnly.body.error?.code}`);

    section('TTL 落库与校验');
    const secretMsg = (await alice.post(`/api/rooms/${dmRoomId}/messages`, { body: '秘密会话的第一条' })).body.message;
    ok('秘密会话新消息自动带 TTL', secretMsg.ttlSeconds === 3600 && Number(secretMsg.expireAt) > Date.now(),
      `ttl=${secretMsg.ttlSeconds} expire=${secretMsg.expireAt}`);

    const plain = (await alice.post(`/api/rooms/${normal.body.room.id}/messages`, { body: '普通房间手动定时' })).body.message;
    const ttlSet = await alice.post(`/api/messages/${plain.id}/ttl`, { ttlSeconds: 86400 });
    ok('手动设置 1 天 TTL 200', ttlSet.status === 200 && ttlSet.body.message.ttlSeconds === 86400
      && Number(ttlSet.body.message.expireAt) > Date.now(), `${ttlSet.status}`);

    const badShort = await alice.post(`/api/messages/${plain.id}/ttl`, { ttlSeconds: 30 });
    const badType = await alice.post(`/api/messages/${plain.id}/ttl`, { ttlSeconds: 'abc' });
    ok('非法 TTL（30 秒 / 非数字）400 bad_ttl', badShort.status === 400 && badShort.body.error.code === 'bad_ttl'
      && badType.status === 400 && badType.body.error.code === 'bad_ttl',
      `${badShort.status}/${badShort.body.error?.code} ${badType.status}/${badType.body.error?.code}`);

    const forbidden = await bob.post(`/api/messages/${secretMsg.id}/ttl`, { ttlSeconds: 60 });
    ok('不能为他人消息设 TTL 403 forbidden', forbidden.status === 403 && forbidden.body.error.code === 'forbidden',
      `${forbidden.status}/${forbidden.body.error?.code}`);
    const outsider = await carol.post(`/api/messages/${plain.id}/ttl`, { ttlSeconds: 60 });
    ok('非成员设 TTL 403 not_member', outsider.status === 403 && outsider.body.error.code === 'not_member',
      `${outsider.status}/${outsider.body.error?.code}`);

    section('到点软删与广播');
    const bobWs = await bob.connectWs();
    const aliceWs = await alice.connectWs();
    await alice.post('/api/_test/ttl-past', { messageId: secretMsg.id });
    const sweep = await alice.post('/api/_test/burn-sweep');
    ok('清扫返回已焚毁消息', sweep.status === 200 && sweep.body.burned.some((b) => b.messageId === secretMsg.id),
      JSON.stringify(sweep.body.burned));
    const burnedEvt = await bobWs.waitFor('message:burned', 3000, (m) => m.messageId === secretMsg.id);
    ok('对端收到 message:burned 广播', !!burnedEvt, JSON.stringify(burnedEvt));

    const afterList = (await alice.get(`/api/rooms/${dmRoomId}/messages`)).body.messages;
    const afterMsg = afterList.find((m) => m.id === secretMsg.id);
    ok('焚毁后占位数据：burned / 空正文 / 无附件', !!afterMsg && afterMsg.burned === true
      && afterMsg.body === '' && (afterMsg.attachments || []).length === 0,
      JSON.stringify({ burned: afterMsg?.burned, body: afterMsg?.body, atts: afterMsg?.attachments?.length }));
    const one = (await alice.get(`/api/messages/${secretMsg.id}`)).body.message;
    ok('单条回捞标记 burned', !!one && one.burned === true, JSON.stringify(one && { burned: one.burned, body: one.body }));

    section('重启补扫（到期任务不依赖内存定时器）');
    const second = (await alice.post(`/api/rooms/${dmRoomId}/messages`, { body: '第二条秘密消息' })).body.message;
    await alice.post('/api/_test/ttl-past', { messageId: second.id });
    // 模拟进程重启：重新跑补扫，过期 TTL 行仍会被追回并烧掉
    const sweep2 = await alice.post('/api/_test/burn-sweep');
    ok('补扫追回第二条到期消息', sweep2.body.burned.some((b) => b.messageId === second.id),
      JSON.stringify(sweep2.body.burned));
    const db = new DatabaseSync(DB);
    const left = db.prepare('SELECT COUNT(*) AS n FROM message_ttl WHERE message_id = ?').get(second.id).n;
    ok('焚毁后 TTL 行已清除', left === 0, `left=${left}`);
    db.close();

    section('归档配合');
    const arch = (await alice.post(`/api/rooms/${normal.body.room.id}/messages`, { body: '待归档的消息' })).body.message;
    await alice.post(`/api/messages/${arch.id}/ttl`, { ttlSeconds: 604800 });
    const db2 = new DatabaseSync(DB);
    db2.prepare(`INSERT INTO messages_archive (id, room_id, user_id, body, kind, reply_to, thread_root, attachment_id, meta, edited_at, deleted_at, created_at)
      SELECT id, room_id, user_id, body, kind, reply_to, thread_root, attachment_id, meta, edited_at, deleted_at, created_at FROM messages WHERE id = ?`).run(arch.id);
    db2.prepare('DELETE FROM messages WHERE id = ?').run(arch.id);
    await alice.post('/api/_test/ttl-past', { messageId: arch.id });
    const sweep3 = await alice.post('/api/_test/burn-sweep');
    ok('归档消息到期同样被焚毁', sweep3.body.burned.some((b) => b.messageId === arch.id),
      JSON.stringify(sweep3.body.burned));
    const archMsg = (await bob.get(`/api/messages/${arch.id}`)).body.message;
    ok('归档回捞标记 burned', !!archMsg && archMsg.burned === true && archMsg.body === '',
      JSON.stringify(archMsg && { burned: archMsg.burned, body: archMsg.body }));
    db2.close();

    section('会话开关只影响之后发送的消息');
    const timed = (await alice.post(`/api/rooms/${dmRoomId}/messages`, { body:'保留原到期时间' })).body.message;
    const changed = await bob.post(`/api/rooms/${dmRoomId}/secret`, { secret:true, ttlSeconds:60 });
    ok('可调整未来消息的默认时长', changed.status === 200 && changed.body.room.ttlSeconds === 60);
    const secondTimed = (await alice.post(`/api/rooms/${dmRoomId}/messages`, { body:'采用新的时长' })).body.message;
    const secretOff = await bob.post(`/api/rooms/${dmRoomId}/secret`, { secret:false });
    ok('关闭后仅清除默认时长', secretOff.status === 200 && secretOff.body.room.secretChat === false
      && secretOff.body.room.ttlSeconds === 0);
    const firstAfter = (await bob.get(`/api/messages/${timed.id}`)).body.message;
    const secondAfter = (await bob.get(`/api/messages/${secondTimed.id}`)).body.message;
    ok('两条已经发送的消息各保留原到期时间', firstAfter.expireAt === timed.expireAt &&
      secondAfter.expireAt === secondTimed.expireAt && secondAfter.expireAt < firstAfter.expireAt);
    const normalAfter = (await alice.post(`/api/rooms/${dmRoomId}/messages`, {body:'关闭后发送的普通消息'})).body.message;
    ok('关闭后新普通消息没有自动到期时间', !normalAfter.expireAt);
    await alice.post('/api/_test/ttl-past',{messageId:timed.id});
    const afterOffSweep = await alice.post('/api/_test/burn-sweep');
    const burnedAfterOff = (await bob.get(`/api/messages/${timed.id}`)).body.message;
    ok('关闭模式后，原定时到期仍消失', afterOffSweep.body.burned.some(b=>b.messageId===timed.id) &&
      burnedAfterOff.burned && !burnedAfterOff.body);

    bobWs.close();
    aliceWs.close();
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
  if (failed === 0) console.log(`\x1b[32m阅后即焚测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
