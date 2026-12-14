'use strict';
/** 1.24.0 广播频道：仅房主 / 管理员可发言，订阅者只读、可静音、有未读 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { Client } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-channel-'));
const PORT = Number(process.env.CHANNEL_PORT || 3981);
const BASE = `http://127.0.0.1:${PORT}`;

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
  console.log('\n\x1b[1m广播频道\x1b[0m');
  child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DB_PATH: path.join(TMP, 'c.db'),
      UPLOAD_DIR: path.join(TMP, 'up'), SECRET: 'channel-secret', RATE_API_LIMIT: '100000',
      BACKUP_ENABLED: '0', ARCHIVE_AFTER_DAYS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });

  try {
    await waitHealth();
    const alice = new Client(BASE);
    await alice.register('ch_alice', 'pass1234', '频道主');
    const bob = new Client(BASE);
    await bob.register('ch_bob', 'pass1234', '订阅者甲');
    const carol = new Client(BASE);
    await carol.register('ch_carol', 'pass1234', '订阅者乙');
    const dave = new Client(BASE);
    await dave.register('ch_dave', 'pass1234', '普通成员');

    section('创建与类型');
    const normal = (await alice.post('/api/rooms', { name: '普通房间' })).body.room;
    ok('普通房间 kind 默认 room', normal.kind === 'room', `kind=${normal.kind}`);

    const channel = (await alice.post('/api/rooms', { name: '官方公告', kind: 'channel' })).body.room;
    ok('频道 kind=channel', channel.kind === 'channel', `kind=${channel.kind}`);

    const badKind = await alice.post('/api/rooms', { name: '非法类型', kind: 'secret' });
    ok('非法 kind 返回 400 bad_kind', badKind.status === 400 && badKind.body.error.code === 'bad_kind',
      `${badKind.status} ${badKind.body.error?.code}`);

    section('发言权限闸门');
    const ownerMsg = await alice.post(`/api/rooms/${channel.id}/messages`, { body: '欢迎订阅官方公告' });
    ok('房主在频道可发言', ownerMsg.status === 201, `status=${ownerMsg.status}`);

    await bob.post(`/api/rooms/${channel.id}/join`, {});
    const bobMsg = await bob.post(`/api/rooms/${channel.id}/messages`, { body: '订阅者尝试发言' });
    ok('订阅者发言 403 channel_readonly', bobMsg.status === 403 && bobMsg.body.error.code === 'channel_readonly',
      `${bobMsg.status} ${bobMsg.body.error?.code}`);

    const announcementId = ownerMsg.body.message.id;
    const threadReply = await alice.post(`/api/rooms/${channel.id}/messages`, {
      body: '公告讨论', threadRoot: announcementId, replyTo: announcementId,
    });
    const subscriberThread = await bob.get(`/api/messages/${announcementId}/thread`);
    const ownerThread = await alice.get(`/api/messages/${announcementId}/thread`);
    ok('订阅者可读取讨论，但返回不可发言；房主可发言', threadReply.status === 201 &&
      subscriberThread.body.canPost === false && subscriberThread.body.messages.length === 1 &&
      ownerThread.body.canPost === true);
    const deniedReply = await bob.post(`/api/rooms/${channel.id}/messages`, {
      body: '只读订阅者尝试发到讨论', threadRoot: announcementId, replyTo: announcementId,
    });
    ok('服务器仍拒绝订阅者直发讨论', deniedReply.status === 403 && deniedReply.body.error?.code === 'channel_readonly');

    await dave.post(`/api/rooms/${normal.id}/join`, {});
    const normalMsg = await dave.post(`/api/rooms/${normal.id}/messages`, { body: '普通房间普通成员发言' });
    ok('普通房间成员不受闸门限制', normalMsg.status === 201, `status=${normalMsg.status}`);

    section('订阅 / 退订');
    const detailBob = await bob.get(`/api/rooms/${channel.id}`);
    ok('订阅后成员列表包含订阅者', detailBob.status === 200
      && detailBob.body.members.some((m) => m.userId === bob.user.id || m.id === bob.user.id),
      `members=${detailBob.body.members.length}`);

    const leaveRes = await bob.post(`/api/rooms/${channel.id}/leave`, {});
    const afterLeave = await alice.get(`/api/rooms/${channel.id}`);
    ok('退订后成员列表移除', leaveRes.status === 200
      && !afterLeave.body.members.some((m) => m.userId === bob.user.id || m.id === bob.user.id),
      `members=${afterLeave.body.members.length}`);
    await bob.post(`/api/rooms/${channel.id}/join`, {});

    section('管理员增删');
    const rolePromote = await alice.post(`/api/rooms/${channel.id}/members/${bob.user.id}/role`, { role: 'moderator' });
    ok('房主任命管理员 200', rolePromote.status === 200 && rolePromote.body.role === 'moderator',
      `${rolePromote.status} ${rolePromote.body.role}`);

    const modThread = await bob.get(`/api/messages/${announcementId}/thread`);
    ok('成为频道管理员后讨论权限更新', modThread.body.canPost === true);
    const detailMod = await alice.get(`/api/rooms/${channel.id}`);
    const modMember = detailMod.body.members.find((m) => m.userId === bob.user.id || m.id === bob.user.id);
    ok('管理员角色落库为 moderator', modMember && (modMember.roomRole === 'moderator' || modMember.role === 'moderator'),
      JSON.stringify(modMember && modMember.roomRole));

    const modMsg = await bob.post(`/api/rooms/${channel.id}/messages`, { body: '管理员发布公告' });
    ok('管理员可在频道发言', modMsg.status === 201, `status=${modMsg.status}`);

    await carol.post(`/api/rooms/${channel.id}/join`, {});
    const carolPromote = await carol.post(`/api/rooms/${channel.id}/members/${dave.user.id}/role`, { role: 'moderator' });
    ok('非房主调整管理员 403', carolPromote.status === 403 && carolPromote.body.error.code === 'forbidden',
      `${carolPromote.status} ${carolPromote.body.error?.code}`);

    const badRole = await alice.post(`/api/rooms/${channel.id}/members/${bob.user.id}/role`, { role: 'admin' });
    ok('非法角色 400 bad_role', badRole.status === 400 && badRole.body.error.code === 'bad_role',
      `${badRole.status} ${badRole.body.error?.code}`);

    const kickRes = await bob.post(`/api/rooms/${channel.id}/members/${carol.user.id}/kick`, {});
    const afterKick = await alice.get(`/api/rooms/${channel.id}`);
    ok('管理员移除订阅者 kick 200', kickRes.status === 200
      && !afterKick.body.members.some((m) => m.userId === carol.user.id || m.id === carol.user.id),
      `kick=${kickRes.status} members=${afterKick.body.members.length}`);
    await carol.post(`/api/rooms/${channel.id}/join`, {});

    const roleRevoke = await alice.post(`/api/rooms/${channel.id}/members/${bob.user.id}/role`, { role: 'member' });
    const detailRevoked = await alice.get(`/api/rooms/${channel.id}`);
    const revoked = detailRevoked.body.members.find((m) => m.userId === bob.user.id || m.id === bob.user.id);
    ok('房主撤销管理员回落到 member', roleRevoke.status === 200 && revoked
      && (revoked.roomRole === 'member' || revoked.role === 'member'),
      `${roleRevoke.status} ${JSON.stringify(revoked && revoked.roomRole)}`);

    section('旁路发言路径闸门');
    const pollForbidden = await carol.post(`/api/rooms/${channel.id}/polls`, { question: '投票', options: ['A', 'B'] });
    ok('订阅者创建投票 403', pollForbidden.status === 403 && pollForbidden.body.error.code === 'channel_readonly',
      `${pollForbidden.status} ${pollForbidden.body.error?.code}`);

    const source = (await alice.post(`/api/rooms/${channel.id}/messages`, { body: '待转发原文' })).body.message;
    const forwardForbidden = await carol.post(`/api/messages/${source.id}/forward`, { roomId: channel.id });
    ok('订阅者转发到频道 403', forwardForbidden.status === 403 && forwardForbidden.body.error.code === 'channel_readonly',
      `${forwardForbidden.status} ${forwardForbidden.body.error?.code}`);

    const forwardOk = await alice.post(`/api/messages/${source.id}/forward`, { roomId: channel.id });
    ok('管理员可转发到频道', forwardOk.status === 201, `status=${forwardOk.status}`);

    section('发现列表与未读');
    const publicChannel = (await alice.post('/api/rooms', { name: '公开频道', kind: 'channel' })).body.room;
    const browse = (await dave.get('/api/rooms')).body.rooms;
    ok('公开频道出现在浏览列表', browse.some((r) => r.id === publicChannel.id && r.kind === 'channel'),
      `rooms=${browse.length}`);

    const privateChannel = (await alice.post('/api/rooms', { name: '私密频道', kind: 'channel', isPrivate: true })).body.room;
    const browsePrivate = (await dave.get('/api/rooms')).body.rooms;
    const privAccess = await dave.get(`/api/rooms/${privateChannel.id}`);
    ok('私密频道未订阅不可见 / 403', !browsePrivate.some((r) => r.id === privateChannel.id)
      && privAccess.status === 403, `browse=${browsePrivate.length} access=${privAccess.status}`);

    const beforeUnread = (await carol.get(`/api/rooms/${channel.id}`)).body.room.unread;
    await alice.post(`/api/rooms/${channel.id}/messages`, { body: '新公告一条' });
    const afterUnread = (await carol.get(`/api/rooms/${channel.id}`)).body.room.unread;
    ok('频道消息计入订阅者未读', Number(afterUnread) >= Number(beforeUnread) + 1,
      `unread ${beforeUnread} → ${afterUnread}`);

    section('WS 事件');
    const ws = await alice.connectWs();
    ws.send('subscribe', { roomId: channel.id });
    await alice.post(`/api/rooms/${channel.id}/members/${carol.user.id}/role`, { role: 'moderator' });
    const roleEvt = await ws.waitFor('member:role', 3000, (m) => m.userId === carol.user.id);
    ok('member:role 事件送达房间', !!roleEvt && roleEvt.role === 'moderator', JSON.stringify(roleEvt && roleEvt.role));
    ws.close();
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
  if (failed === 0) console.log(`\x1b[32m广播频道测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
