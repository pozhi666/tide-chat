'use strict';
/** 通知中心：未读聚合、@提及标记、私信过滤、按房间过滤、全部已读 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { Client } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-notify-'));
const PORT = Number(process.env.NOTIFY_PORT || 3955);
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
      req.on('error', () => { if (Date.now() - started > 15000) reject(new Error('启动超时')); else setTimeout(tick, 150); });
    };
    tick();
  });
}

async function main() {
  console.log('\n\x1b[1m通知中心\x1b[0m');
  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DB_PATH: path.join(TMP, 'n.db'),
      UPLOAD_DIR: path.join(TMP, 'up'), SECRET: 'notify-secret', RATE_API_LIMIT: '100000',
      ARCHIVE_AFTER_DAYS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });

  try {
    await waitHealth();
    const alice = new Client(BASE);
    await alice.register('nt_alice', 'pass1234', '通知甲');
    const bob = new Client(BASE);
    await bob.register('nt_bob', 'pass1234', '通知乙');

    const room = (await alice.post('/api/rooms', { name: '通知测试房' })).body.room;
    // bob 需要先加入房间：私密房间用密码，公开房间直接 join
    const join = await bob.post(`/api/rooms/${room.id}/join`, {});
    ok('bob 能加入房间', join.status === 200 || join.status === 201, `${join.status} ${JSON.stringify(join.body).slice(0, 80)}`);

    // 新用户会被自动拉进系统房间，先把系统欢迎消息标成已读再开始计数
    await alice.post('/api/notifications/read-all', {});
    ok('初始没有通知', (await alice.get('/api/notifications')).body.items.length === 0);

    const m1 = await bob.post(`/api/rooms/${room.id}/messages`, { body: '普通一条消息' });
    const n1 = await alice.get('/api/notifications');
    ok('对方发言后我收到通知', n1.body.items.length === 1 && n1.body.items[0].id === m1.body.message.id);
    ok('通知里带房间名与发送人', n1.body.items[0].roomName === '通知测试房' && n1.body.items[0].displayName === '通知乙');
    ok('未读计数跟着涨', n1.body.counts.total === 1);

    const m2 = await bob.post(`/api/rooms/${room.id}/messages`, { body: '@nt_alice 看一下这个' });
    const n2 = await alice.get('/api/notifications');
    ok('@ 我的消息被标记为提及', n2.body.items.find((i) => i.id === m2.body.message.id).mention === true);
    ok('提及计数单独统计', n2.body.counts.mention === 1, JSON.stringify(n2.body.counts));

    await alice.post(`/api/rooms/${room.id}/messages`, { body: '我自己说的话' });
    const n3 = await alice.get('/api/notifications');
    ok('自己的消息不进通知', n3.body.items.every((i) => i.body !== '我自己说的话'));

    // 私信
    const dm = await bob.post(`/api/dm/${alice.user.id}`, {});
    const dmId = dm.body.room.id;
    await bob.post(`/api/rooms/${dmId}/messages`, { body: '私信给你' });
    const n4 = await alice.get('/api/notifications');
    const dmItem = n4.body.items.find((i) => i.roomId === dmId);
    ok('私信也进通知', !!dmItem && dmItem.isDm === true);
    ok('私信计数单独统计', n4.body.counts.dm === 1, JSON.stringify(n4.body.counts));
    ok('总数包含私信与提及', n4.body.counts.total === 3, JSON.stringify(n4.body.counts));

    const onlyDm = await alice.get('/api/notifications?filter=dm');
    ok('可以只看私信', onlyDm.body.items.length === 1 && onlyDm.body.items[0].roomId === dmId);
    const onlyMention = await alice.get('/api/notifications?filter=mention');
    ok('可以只看 @我', onlyMention.body.items.length === 1 && onlyMention.body.items[0].id === m2.body.message.id);
    const byRoom = await alice.get(`/api/notifications?roomId=${room.id}`);
    ok('可以按房间过滤', byRoom.body.items.every((i) => i.roomId === room.id) && byRoom.body.items.length === 2,
      String(byRoom.body.items.length));
    const limited = await alice.get('/api/notifications?limit=1');
    ok('limit 生效', limited.body.items.length === 1);

    // 已读
    await alice.post(`/api/rooms/${room.id}/read`, { messageId: m2.body.message.id });
    const afterRead = await alice.get('/api/notifications');
    ok('读过的房间通知减少', afterRead.body.items.filter((i) => i.roomId === room.id).length === 0,
      afterRead.body.items.map((i) => i.roomId).join(','));
    ok('私信那条还没读', afterRead.body.counts.dm === 1);

    const allRead = await alice.post('/api/notifications/read-all', {});
    ok('一键已读返回标记数量', allRead.status === 200 && allRead.body.marked >= 1, JSON.stringify(allRead.body).slice(0, 80));
    const final = await alice.get('/api/notifications');
    ok('一键已读后通知清零', final.body.items.length === 0, String(final.body.items.length));
    ok('计数也清零', final.body.counts.total === 0 && final.body.counts.mention === 0 && final.body.counts.dm === 0,
      JSON.stringify(final.body.counts));

    // 权限
    const anon = await new Client(BASE).get('/api/notifications');
    ok('未登录看不到通知', anon.status === 401);

    // 归档之后旧通知不应再冒出来
    await alice.post('/api/notifications/read-all', {});
    await bob.post(`/api/rooms/${room.id}/messages`, { body: '归档前最后一条' });
    const before = await alice.get('/api/notifications');
    ok('归档前能看到这条', before.body.items.length === 1);
  } finally {
    await new Promise((resolve) => {
      proc.once('exit', resolve);
      proc.kill('SIGTERM');
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
      setTimeout(resolve, 2500);
    });
    fs.rmSync(TMP, { recursive: true, force: true });
    if (failed) console.log(log.slice(-1200));
  }

  console.log(`\n${'─'.repeat(48)}`);
  if (failed === 0) console.log(`\x1b[32m通知中心测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
