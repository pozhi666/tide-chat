'use strict';
/** 房间级保留期 + 深链跨冷热表定位 + 归档状态里按房间的明细 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { Client } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-ret-'));
const PORT = Number(process.env.RETENTION_PORT || 3956);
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
      req.on('error', () => { if (Date.now() - started > 20000) reject(new Error('启动超时')); else setTimeout(tick, 150); });
    };
    tick();
  });
}
const DAY = 86400000;

async function main() {
  console.log('\n\x1b[1m房间级保留期与深链定位\x1b[0m');
  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DB_PATH: path.join(TMP, 'r.db'),
      UPLOAD_DIR: path.join(TMP, 'up'), SECRET: 'ret-secret', ARCHIVE_AFTER_DAYS: '30',
      ARCHIVE_INTERVAL_MIN: '600', RATE_API_LIMIT: '100000', TEST_HOOKS: '1',
      ...(process.env.STORAGE ? { STORAGE: process.env.STORAGE } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });

  try {
    await waitHealth();
    const alice = new Client(BASE);
    await alice.register('ret_alice', 'pass1234', '保留期甲');
    const bob = new Client(BASE);
    await bob.register('ret_bob', 'pass1234', '保留期乙');
    const admin = new Client(BASE);
    await admin.login('admin', 'admin123');

    const roomA = (await alice.post('/api/rooms', { name: '短保留房间' })).body.room;
    const roomB = (await alice.post('/api/rooms', { name: '默认保留房间' })).body.room;
    ok('新房间默认没设保留期', roomA.retentionDays === null, JSON.stringify(roomA.retentionDays));

    const setA = await alice.patch(`/api/rooms/${roomA.id}/retention`, { days: 1 });
    ok('房主能设保留期', setA.status === 200 && setA.body.room.retentionDays === 1, JSON.stringify(setA.body).slice(0, 120));
    const bad = await alice.patch(`/api/rooms/${roomA.id}/retention`, { days: 99999 });
    ok('超出范围的保留期被拒绝', bad.status === 400 && bad.body.error.code === 'bad_retention');
    const notOwner = await bob.patch(`/api/rooms/${roomA.id}/retention`, { days: 5 });
    ok('非房主不能设保留期', notOwner.status === 403, String(notOwner.status));
    const adminSet = await admin.patch(`/api/rooms/${roomB.id}/retention`, { days: 0 });
    ok('管理员能把房间设成不归档', adminSet.status === 200 && adminSet.body.room.retentionDays === 0);

    const msgsA = [];
    const msgsB = [];
    for (let i = 1; i <= 3; i++) {
      msgsA.push((await alice.post(`/api/rooms/${roomA.id}/messages`, { body: `短保留消息 ${i}` })).body.message);
      msgsB.push((await alice.post(`/api/rooms/${roomB.id}/messages`, { body: `默认保留消息 ${i}` })).body.message);
    }
    ok('两个房间各有 3 条消息', msgsA.length === 3 && msgsB.length === 3);

    const fiveDaysAgo = Date.now() - 5 * DAY;
    const hook = await admin.post('/api/_test/backdate', { ids: [...msgsA, ...msgsB].map((m) => m.id), atMs: fiveDaysAgo });
    ok('测试钩子把消息时间改到 5 天前', hook.status === 200 && hook.body.updated === 6, JSON.stringify(hook.body));

    const status0 = await admin.get('/api/admin/archive/status');
    const roomAStatus = status0.body.rooms.find((r) => r.id === roomA.id);
    ok('状态里带每个房间的有效保留天数', roomAStatus && roomAStatus.effectiveDays === 1, JSON.stringify(roomAStatus));
    const roomBStatus = status0.body.rooms.find((r) => r.id === roomB.id);
    ok('设成 0 的房间有效保留期也是 0', roomBStatus && roomBStatus.effectiveDays === 0, JSON.stringify(roomBStatus));

    const dry = await admin.post('/api/admin/archive/run', { dryRun: true });
    ok('试运行只报短保留房间的 3 条', dry.body.moved === 3, JSON.stringify(dry.body).slice(0, 120));

    const run = await admin.post('/api/admin/archive/run', {});
    ok('正式归档只搬短保留房间的消息', run.body.moved === 3, JSON.stringify(run.body).slice(0, 120));
    ok('归档扫描了所有设了保留期的房间', run.body.rooms >= 2, String(run.body.rooms));

    const aNow = await alice.get(`/api/rooms/${roomA.id}/messages?limit=50`);
    ok('短保留房间主表已空但历史仍可读', aNow.body.messages.length === 3, String(aNow.body.messages.length));
    const bNow = await alice.get(`/api/rooms/${roomB.id}/messages?limit=50`);
    ok('不归档的房间消息原地不动', bNow.body.messages.length === 3);

    const after = await admin.get('/api/admin/archive/status');
    const aAfter = after.body.rooms.find((r) => r.id === roomA.id);
    ok('状态里短保留房间冷表 3 条', aAfter && aAfter.cold === 3 && aAfter.hot === 0, JSON.stringify(aAfter));

    // 深链：直接定位到已归档的那条消息
    const target = msgsA[1];
    const around = await alice.get(`/api/rooms/${roomA.id}/messages?around=${target.id}&limit=10`);
    ok('深链能定位到已归档的消息', around.body.messages.some((m) => m.id === target.id),
      JSON.stringify(around.body.messages.map((m) => m.id)));
    const idxTarget = around.body.messages.findIndex((m) => m.id === target.id);
    const idxNeighbor = around.body.messages.findIndex((m) => m.id === msgsA[2].id);
    ok('定位窗口里前后消息顺序正确', idxTarget >= 0 && idxNeighbor > idxTarget, `${idxTarget}/${idxNeighbor}`);

    const search = await alice.get('/api/search?q=' + encodeURIComponent('短保留消息'));
    ok('归档后的消息仍可搜索', search.body.messages.some((m) => m.id === target.id), String(search.body.messages.length));

    // 改回跟随全局后，全局阈值重新生效
    await alice.patch(`/api/rooms/${roomA.id}/retention`, { days: null });
    const reset = await admin.get('/api/admin/archive/status');
    const aReset = reset.body.rooms.find((r) => r.id === roomA.id);
    ok('清空房间保留期后跟随全局', aReset && aReset.retentionDays === null && aReset.effectiveDays === 30, JSON.stringify(aReset));

    const audit = await admin.get('/api/admin/audit?limit=20');
    const rows = audit.body.entries || audit.body.logs || audit.body.items || [];
    ok('改保留期写进了审计日志', rows.some((r) => (r.action || '') === 'room.retention'), JSON.stringify(rows.slice(0, 2)));
  } finally {
    await new Promise((resolve) => {
      proc.once('exit', resolve);
      proc.kill('SIGTERM');
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
      setTimeout(resolve, 2500);
    });
    fs.rmSync(TMP, { recursive: true, force: true });
    if (failed) console.log(log.slice(-1500));
  }

  console.log(`\n${'─'.repeat(48)}`);
  if (failed === 0) console.log(`\x1b[32m保留期测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
