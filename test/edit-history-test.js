'use strict';
/* 编辑历史：版本记录、顺序、截断、权限、删除后隐藏与元信息。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Client } = require('./helpers');

const PORT = Number(process.env.EDIT_HISTORY_PORT || 4001);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-edits-'));
const DATA = path.join(TMP, 'data');
const DB_PATH = path.join(DATA, 'e.db');
const SECRET = 'edit-history-secret-0123456789';
process.env.DATA_DIR = DATA;
process.env.DB_PATH = DB_PATH;
process.env.SECRET = SECRET;
process.env.BACKUP_ENABLED = '0';
process.env.EDIT_HISTORY_MAX = '2';
process.env.RATE_SEARCH_LIMIT = '1000';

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
async function sendMessage(user, roomId, body) {
  const r = await user.post(`/api/rooms/${roomId}/messages`, { body });
  if (r.status !== 201) throw new Error(`发送消息失败 ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body.message || r.body;
}
async function edit(user, id, body) {
  return user.patch(`/api/messages/${id}`, { body });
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
        LOG_FORMAT: 'pretty',
        LOG_REQUESTS: 'false',
        BACKUP_ENABLED: '0',
        EDIT_HISTORY_MAX: '2',
        RATE_SEARCH_LIMIT: '1000',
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
    const bob = new Client(BASE);
    await alice.register('edit_alice', 'test1234', 'Alice Edit');
    await bob.register('edit_bob', 'test1234', 'Bob Edit');
    const rooms = await alice.get('/api/rooms');
    const room = rooms.body.rooms.find((r) => !r.isDm);
    ok('注册后能拿到房间', !!room);

    section('版本记录');
    const original = `原始内容 ${Date.now()}`;
    const msg = await sendMessage(alice, room.id, original);
    const firstEdit = await edit(alice, msg.id, '第一次修改');
    ok('第一次编辑成功', firstEdit.status === 200 && firstEdit.body.message.body === '第一次修改' && !!firstEdit.body.message.editedAt, `${firstEdit.status}/${JSON.stringify(firstEdit.body)}`);
    const history1 = await alice.get(`/api/messages/${msg.id}/edits`);
    ok('编辑历史返回当前版本和旧版本', history1.status === 200
      && history1.body.current.body === '第一次修改'
      && history1.body.history.length === 1
      && history1.body.history[0].body === original, JSON.stringify(history1.body));
    ok('旧版本记录编辑者', history1.body.history[0].editor && history1.body.history[0].editor.id === alice.user.id, JSON.stringify(history1.body.history[0].editor));

    const secondEdit = await edit(alice, msg.id, '第二次修改');
    ok('第二次编辑成功', secondEdit.status === 200 && secondEdit.body.message.body === '第二次修改');
    const history2 = await alice.get(`/api/messages/${msg.id}/edits`);
    ok('历史按新到旧排列', history2.body.history.length === 2
      && history2.body.history[0].body === '第一次修改'
      && history2.body.history[1].body === original, JSON.stringify(history2.body.history));

    section('截断与空值');
    const thirdEdit = await edit(alice, msg.id, '第三次修改');
    ok('第三次编辑成功', thirdEdit.status === 200);
    const history3 = await alice.get(`/api/messages/${msg.id}/edits`);
    ok('超过 EDIT_HISTORY_MAX 只保留最新旧版本', history3.body.history.length === 2
      && history3.body.history[0].body === '第二次修改'
      && history3.body.history[1].body === '第一次修改', JSON.stringify(history3.body.history));
    const empty = await edit(alice, msg.id, '   ');
    ok('空内容不能写成版本', empty.status === 400 && empty.body.error.code === 'empty_message', `${empty.status}/${empty.body.error?.code}`);
    const same = await edit(alice, msg.id, '第三次修改');
    ok('内容没变不产生重复版本', same.status === 200 && (await alice.get(`/api/messages/${msg.id}/edits`)).body.history.length === 2);

    section('权限与删除');
    const forbidden = await edit(bob, msg.id, '不是我的消息');
    ok('不能编辑别人的消息', forbidden.status === 403, `${forbidden.status}/${forbidden.body.error?.code}`);
    const publicHistory = await bob.get(`/api/messages/${msg.id}/edits`);
    ok('公开房间成员能看编辑历史', publicHistory.status === 200 && publicHistory.body.history.length === 2, `${publicHistory.status}/${JSON.stringify(publicHistory.body)}`);
    const privateRoom = await alice.post('/api/rooms', { name: `历史私密 ${Date.now()}`, isPrivate: true, password: 'x' });
    const privateMsg = await sendMessage(alice, privateRoom.body.room.id, '私密原始');
    await edit(alice, privateMsg.id, '私密修改');
    const privateHistory = await bob.get(`/api/messages/${privateMsg.id}/edits`);
    ok('非成员不能看私密房间编辑历史', privateHistory.status === 404, `${privateHistory.status}/${privateHistory.body.error?.code}`);
    const deleted = await alice.del(`/api/messages/${msg.id}`);
    ok('可以删除消息', deleted.status === 200, `${deleted.status}/${deleted.body.error?.code}`);
    const deletedHistory = await alice.get(`/api/messages/${msg.id}/edits`);
    ok('删除后不返回编辑历史', deletedHistory.status === 410 && deletedHistory.body.error.code === 'deleted', `${deletedHistory.status}/${deletedHistory.body.error?.code}`);

    section('元信息');
    const meta = await anon.get('/api/meta');
    ok('meta 标出编辑历史和上限', meta.body.features.editHistory === true && meta.body.features.editHistoryMax === 2, JSON.stringify(meta.body.features));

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
