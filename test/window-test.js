'use strict';
/* 1.9.2：编辑/撤回时间窗 + 未读跨设备一致 */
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
const section = (t) => console.log(`\n\x1b[36m${t}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PORT = 3983;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-window-'));
let child = null;

async function waitHealth() {
  for (let i = 0; i < 100; i += 1) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return await r.json(); } catch { /* retry */ }
    await sleep(100);
  }
  throw new Error('health 超时');
}

const expectError = async (client, type, payload, code) => {
  client.send(type, payload);
  const evt = await client.waitFor('error', 4000);
  return evt.code === code ? null : `code=${evt.code}`;
};

(async () => {
  try {
    child = spawn(process.execPath, ['server/index.js'], {
      cwd: path.resolve(__dirname, '..'),
      env: {
        ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
        DATA_DIR: path.join(TMP, 'data'), DB_PATH: path.join(TMP, 'data', 't.db'),
        SECRET: 'window-test-secret-0123456789',
        EDIT_WINDOW_MIN: '0.02', RETRACT_WINDOW_MIN: '0.02',
        LOG_FORMAT: 'pretty', LOG_REQUESTS: 'false',
        BACKUP_ENABLED: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.log = '';
    child.stdout.on('data', (d) => { child.log += d; });
    child.stderr.on('data', (d) => { child.log += d; });
    const health = await waitHealth();
    ok('服务启动', health.ok === true && !!health.version);

    section('窗口配置');
    const meta = await new Client(BASE).get('/api/meta');
    ok('/api/meta 暴露编辑窗口', meta.body.editWindowMs === 1200, String(meta.body.editWindowMs));
    ok('/api/meta 暴露撤回窗口', meta.body.retractWindowMs === 1200, String(meta.body.retractWindowMs));

    const alice = new Client(BASE); await alice.register('win_alice', 'test1234', '爱丽丝');
    const bob = new Client(BASE); await bob.register('win_bob', 'test1234', '鲍勃');
    const admin = new Client(BASE);
    const adminLogin = await admin.post('/api/auth/login', { username: 'admin', password: 'admin123' });
    admin.token = adminLogin.body.token;
    admin.user = adminLogin.body.user;
    const room = await alice.post('/api/rooms', { name: '窗口房间', topic: '编辑与撤回' });
    const roomId = room.body.room.id;
    await bob.post(`/api/rooms/${roomId}/join`, {});
    await admin.post(`/api/rooms/${roomId}/join`, {});

    const wsA = await alice.connectWs();
    const wsB = await bob.connectWs();
    const wsAdmin = await admin.connectWs();
    wsA.send('subscribe', { roomId });
    wsB.send('subscribe', { roomId });
    wsAdmin.send('subscribe', { roomId });
    await sleep(250);

    section('编辑时间窗');
    wsA.send('message', { roomId, body: '第一版内容' });
    const m1 = await wsA.waitFor('message:new', 4000);
    ok('消息发出', !!m1.message && m1.message.id > 0);
    wsA.send('edit', { messageId: m1.message.id, body: '窗口内改一次' });
    const upd = await wsA.waitFor('message:update', 4000);
    ok('窗口内可以编辑', upd.message.body === '窗口内改一次');
    ok('编辑带 editedAt', !!upd.message.editedAt, String(upd.message.editedAt));

    await sleep(1700);
    const e1 = await expectError(wsA, 'edit', { messageId: m1.message.id, body: '过期再改' }, 'edit_window_expired');
    ok('超过窗口再编辑被拒', e1 === null, e1 || '');

    wsA.send('message', { roomId, body: '别人的消息' });
    const m2 = await wsA.waitFor('message:new', 4000);
    const e2 = await expectError(wsB, 'edit', { messageId: m2.message.id, body: '我改你的' }, 'forbidden');
    ok('非本人不能编辑', e2 === null, e2 || '');
    const e3 = await expectError(wsAdmin, 'edit', { messageId: m2.message.id, body: '管理员也不改别人的话' }, 'forbidden');
    ok('管理员也不能改别人的消息', e3 === null, e3 || '');

    section('撤回时间窗');
    wsA.send('message', { roomId, body: '马上撤回' });
    const m3 = await wsA.waitFor('message:new', 4000);
    wsA.send('delete', { messageId: m3.message.id });
    const del = await wsA.waitFor('message:delete', 4000);
    ok('窗口内可以撤回', del.messageId === m3.message.id);

    wsA.send('message', { roomId, body: '过期撤回' });
    const m4 = await wsA.waitFor('message:new', 4000);
    await sleep(1700);
    const e4 = await expectError(wsA, 'delete', { messageId: m4.message.id }, 'retract_window_expired');
    ok('超过窗口不能自己撤回', e4 === null, e4 || '');

    wsAdmin.clear();
    wsAdmin.send('delete', { messageId: m4.message.id });
    let adminDel = null;
    try { adminDel = await wsAdmin.waitFor('message:delete', 6000); }
    catch (e) { console.log('[dbg] admin queue:', wsAdmin.queue.map((m) => `${m.type}:${m.code || ''}:${m.message || ''}`).join(' | ')); }
    ok('管理员仍可清理过期消息', !!adminDel && adminDel.messageId === m4.message.id);

    section('未读跨设备一致');
    const wsA2 = await alice.connectWs();
    wsA2.send('subscribe', { roomId });
    await sleep(250);
    wsA.clear(); wsA2.clear();
    wsB.send('message', { roomId, body: '给两台设备的消息' });
    const gotA = await wsA.waitFor('message:new', 4000);
    const gotA2 = await wsA2.waitFor('message:new', 4000);
    ok('两台设备都收到新消息', gotA.message.id === gotA2.message.id);

    wsA.send('read', { roomId, messageId: gotA.message.id });
    const ack1 = await wsA.waitFor('read:ack', 4000);
    const ack2 = await wsA2.waitFor('read:ack', 4000);
    ok('读回执回到发起设备', ack1.lastReadId === gotA.message.id);
    ok('同一账号的其它设备也收到读回执', ack2.lastReadId === gotA.message.id);
    const seenByB = await wsB.waitFor('read', 4000);
    ok('其他成员看到已读回执', seenByB.userId === alice.user.id && seenByB.lastReadId === gotA.message.id);
    const roomsNow = await alice.get('/api/rooms');
    const target = (roomsNow.body.rooms || []).find((r) => r.id === roomId);
    ok('该房间在服务端的未读为 0', !!target && (target.unread || 0) === 0, JSON.stringify(target && { id: target.id, unread: target.unread }));

    section('清理');
    ok('整个流程没有服务端崩溃', !/uncaught/i.test(child.log), child.log.split('\n').filter((l) => /uncaught/.test(l))[0] || '');
    wsA.close(); wsA2.close(); wsB.close(); wsAdmin.close();
  } catch (e) {
    failed += 1;
    failures.push({ name: '异常中断', detail: e.message });
    console.error('\x1b[31m测试异常：\x1b[0m', e);
  } finally {
    if (child) { try { child.kill('SIGTERM'); } catch { /* ignore */ } }
    await sleep(300);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
    console.log(`\n${failed === 0 ? '\x1b[32m时间窗与未读同步测试全部通过' : '\x1b[31m有失败'}：${passed} 项\x1b[0m`);
    if (failed) { for (const f of failures) console.log('  -', f.name, f.detail || ''); process.exitCode = 1; }
  }
})();
