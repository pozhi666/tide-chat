'use strict';
/** 1.27.0 设备管理与跨端草稿：设备列表聚合、下线吊销、一键全退、草稿落库/回填/清空/跨端广播/越权与长度上限 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { Client } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-dev-'));
const PORT = Number(process.env.DEV_PORT || 3998);
const BASE = `http://127.0.0.1:${PORT}`;
const DB = path.join(TMP, 'd.db');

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
  console.log('\n\x1b[1m设备管理与跨端草稿\x1b[0m');
  child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DB_PATH: DB,
      UPLOAD_DIR: path.join(TMP, 'up'), SECRET: 'dev-secret', RATE_API_LIMIT: '100000',
      BACKUP_ENABLED: '0', ARCHIVE_AFTER_DAYS: '0', TEST_HOOKS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });

  try {
    await waitHealth();
    const alice = new Client(BASE);
    await alice.register('dev_alice', 'pass1234', '设备甲');
    const alice2 = new Client(BASE);
    await alice2.login('dev_alice', 'pass1234');
    const alice3 = new Client(BASE);
    await alice3.login('dev_alice', 'pass1234');
    const carol = new Client(BASE);
    await carol.register('dev_carol', 'pass1234', '设备丙');
    const bob = new Client(BASE);
    await bob.register('dev_bob', 'pass1234', '设备乙');

    section('设备列表聚合');
    const list = await alice.get('/api/me/sessions');
    ok('当前账号聚合出多台会话', list.status === 200 && list.body.sessions.length >= 3,
      `count=${list.body.sessions.length}`);
    const current = list.body.sessions.find((s) => s.current);
    ok('当前会话被标记 current', !!current && current.device && /·/.test(current.device),
      JSON.stringify(current && { device: current.device, ip: current.ip }));
    ok('每台会话带设备名/最后活跃/IP', list.body.sessions.every((s) =>
      typeof s.device === 'string' && Number(s.lastSeenAt) > 0 && typeof s.ip === 'string'),
      'fields');

    const carolList = await carol.get('/api/me/sessions');
    const aliceIds = new Set(list.body.sessions.map((s) => s.id));
    ok('会话列表按账号隔离，不串号', carolList.body.sessions.every((s) => !aliceIds.has(s.id)),
      `carol=${carolList.body.sessions.length}`);

    section('单台下线与一键全退');
    const alice2List = await alice2.get('/api/me/sessions');
    const alice2Row = alice2List.body.sessions.find((s) => s.current);
    const revokeOne = await alice2.del(`/api/me/sessions/${alice2Row.id}`);
    ok('单台下线 200', revokeOne.status === 200 && revokeOne.body.ok === true, `${revokeOne.status}`);
    const afterOne = await alice2.get('/api/me/sessions');
    ok('被下线会话 token 立即失效 401', afterOne.status === 401, `${afterOne.status}`);

    const others = await alice.get('/api/me/sessions');
    const otherRow = others.body.sessions.find((s) => !s.current);
    const revokeAll = await alice.post('/api/me/sessions/revoke-others', {});
    ok('一键退出其它所有设备 200', revokeAll.status === 200 && revokeAll.body.revoked >= 1,
      `revoked=${revokeAll.body.revoked}`);
    const afterAll = await alice3.get('/api/me/sessions');
    ok('其它设备 token 全部失效 401', afterAll.status === 401, `${afterAll.status}`);

    const forbidden = await carol.del(`/api/me/sessions/${otherRow.id}`);
    ok('越权下线他人设备 404 not_found', forbidden.status === 404 && forbidden.body.error.code === 'not_found',
      `${forbidden.status}/${forbidden.body.error?.code}`);

    section('草稿落库与回填');
    const room = (await alice.post('/api/rooms', { name: `草稿房间 ${Date.now()}`, isPrivate: false })).body.room;
    const save = await alice.put(`/api/rooms/${room.id}/draft`, { body: '还没发出去的草稿' });
    ok('保存草稿 200', save.status === 200 && save.body.draft && save.body.draft.body === '还没发出去的草稿',
      JSON.stringify(save.body.draft));
    const back = await alice.get(`/api/rooms/${room.id}/draft`);
    ok('同端 GET 回填草稿', back.body.draft && back.body.draft.body === '还没发出去的草稿',
      JSON.stringify(back.body.draft));

    const alice3b = new Client(BASE);
    await alice3b.login('dev_alice', 'pass1234');
    const otherDevice = await alice3b.get(`/api/rooms/${room.id}/draft`);
    ok('跨端 GET 回填同一份草稿', otherDevice.body.draft && otherDevice.body.draft.body === '还没发出去的草稿',
      JSON.stringify(otherDevice.body.draft));

    const ws3 = await alice3b.connectWs();
    const save2 = await alice.put(`/api/rooms/${room.id}/draft`, { body: '跨端同步的第二稿' });
    const evt = await ws3.waitFor('draft:update', 3000, (m) => Number(m.roomId) === room.id);
    ok('跨端收到 draft:update 广播', !!evt && evt.body === '跨端同步的第二稿', JSON.stringify(evt));
    ws3.close();

    section('草稿清空与边界');
    const sent = await alice.post(`/api/rooms/${room.id}/messages`, { body: '正式发出' });
    ok('消息发送成功 201', sent.status === 201 && sent.body.message.id, `${sent.status}`);
    const afterSend = await alice.get(`/api/rooms/${room.id}/draft`);
    ok('发送成功后草稿清空', afterSend.body.draft === null, JSON.stringify(afterSend.body.draft));

    await alice.put(`/api/rooms/${room.id}/draft`, { body: '临时写一半' });
    const cleared = await alice.put(`/api/rooms/${room.id}/draft`, { body: '' });
    ok('空正文保存删除草稿行', cleared.status === 200 && cleared.body.draft === null,
      JSON.stringify(cleared.body.draft));

    const tooLong = await alice.put(`/api/rooms/${room.id}/draft`, { body: '字'.repeat(401) });
    ok('草稿超长 400 draft_too_long', tooLong.status === 400 && tooLong.body.error.code === 'draft_too_long',
      `${tooLong.status}/${tooLong.body.error?.code}`);

    // 公开房间 carol 可看；用私密房间验证越权
    const priv = (await carol.post('/api/rooms', { name: `私密草稿 ${Date.now()}`, isPrivate: true, password: 'secret123' })).body.room;
    const noMember = await alice.get(`/api/rooms/${priv.id}/draft`);
    ok('非成员访问草稿 403 not_member', noMember.status === 403 && noMember.body.error.code === 'not_member',
      `${noMember.status}/${noMember.body.error?.code}`);
    const outsiderPut = await alice.put(`/api/rooms/${priv.id}/draft`, { body: '闯入' });
    ok('非成员保存草稿 403 not_member', outsiderPut.status === 403 && outsiderPut.body.error.code === 'not_member',
      `${outsiderPut.status}/${outsiderPut.body.error?.code}`);

    section('落表校验（独立表，不进搜索/通知）');
    const db = new DatabaseSync(DB);
    const draftRows = db.prepare('SELECT user_id, room_id, body, updated_at FROM drafts').all();
    ok('drafts 表结构与内容落库', draftRows.length === 0, `rows=${draftRows.length}`);
    await alice.put(`/api/rooms/${room.id}/draft`, { body: '落表校验稿' });
    const oneRow = db.prepare('SELECT * FROM drafts WHERE user_id = ? AND room_id = ?').get(alice.user.id, room.id);
    ok('草稿按 (user_id, room_id) 唯一落行', !!oneRow && oneRow.body === '落表校验稿' && Number(oneRow.updated_at) > 0,
      JSON.stringify(oneRow));
    db.close();

    const dm = (await alice.post(`/api/dm/${bob.user.id}`)).body.room;
    const dmDraft = await alice.put(`/api/rooms/${dm.id}/draft`, { body: '私信草稿' });
    ok('私信草稿可保存', dmDraft.status === 200 && dmDraft.body.draft.body === '私信草稿',
      JSON.stringify(dmDraft.body.draft));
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
  if (failed === 0) console.log(`\x1b[32m设备与草稿测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
