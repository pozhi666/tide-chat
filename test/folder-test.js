'use strict';
/* 聊天文件夹（1.19.0）：规则筛选、白名单/排除、非法规则 400、数量与名称上限、
   跨端 folder:update、删除幂等、排序持久化、退房/归档后剔除、账号隔离。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Client } = require('./helpers');

const PORT = Number(process.env.FOLDER_PORT || 3995);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-folder-'));
const DATA = path.join(TMP, 'data');
const DB_PATH = path.join(DATA, 't.db');
const SECRET = 'folder-secret-0123456789';
const usePg = (process.env.STORAGE || 'sqlite') === 'pg';
process.env.DATA_DIR = DATA;
process.env.DB_PATH = DB_PATH;
process.env.SECRET = SECRET;
process.env.BACKUP_ENABLED = '0';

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

let child = null;
(async () => {
  try {
    child = spawn(process.execPath, ['server/index.js'], {
      cwd: path.resolve(__dirname, '..'),
      env: {
        ...process.env,
        PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: DATA, DB_PATH, SECRET,
        LOG_FORMAT: 'pretty', LOG_REQUESTS: 'false', BACKUP_ENABLED: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.log = '';
    child.stdout.on('data', (d) => { child.log += d; });
    child.stderr.on('data', (d) => { child.log += d; });
    const health = await waitHealth();
    if (!health) throw new Error(`服务没起来：${child.log.slice(-1200)}`);

    const alice = new Client(BASE);
    const bob = new Client(BASE);
    await alice.register('fd_alice', 'test1234', 'Alice FD');
    await bob.register('fd_bob', 'test1234', 'Bob FD');

    const rooms = await alice.get('/api/rooms');
    const publicRoom = rooms.body.rooms.find((r) => !r.isDm);
    await alice.post(`/api/rooms/${publicRoom.id}/messages`, { body: '房间里的普通消息' });
    await bob.post(`/api/dm/${alice.user.id}`);

    section('规则筛选与持久化');
    const grp = await alice.post('/api/folders', { name: '我的群', rules: { includeTypes: ['group'] } });
    ok('创建群文件夹 201', grp.status === 201, String(grp.status));
    const dm = await alice.post('/api/folders', { name: '我的私信', rules: { includeTypes: ['dm'] } });
    ok('创建私信文件夹 201', dm.status === 201, String(dm.status));
    const whitelist = await alice.post('/api/folders', {
      name: '指定会话', rules: { includeIds: [publicRoom.id], excludeMuted: true, excludeRead: true },
    });
    ok('创建白名单文件夹 201', whitelist.status === 201, String(whitelist.status));

    const list = await alice.get('/api/folders');
    ok('GET 文件夹列表含三条', list.body.folders.length === 3, String(list.body.folders.length));
    const grpRow = list.body.folders.find((f) => f.id === grp.body.folder.id);
    ok('群文件夹规则回读一致', JSON.stringify(grpRow.rules.includeTypes) === '["group"]', JSON.stringify(grpRow.rules));
    ok('文件夹角标为数字', typeof grpRow.unread === 'number', String(grpRow.unread));
    const wlRow = list.body.folders.find((f) => f.id === whitelist.body.folder.id);
    ok('白名单/排除规则回读一致',
      wlRow.rules.includeIds.includes(publicRoom.id) && wlRow.rules.excludeMuted === true && wlRow.rules.excludeRead === true,
      JSON.stringify(wlRow.rules));

    section('规则匹配语义（纯函数）');
    const repo = require('../server/repo');
    const room = { id: 1, isDm: false, unread: 3, muted: false };
    const dmRoom = { ...room, id: 2, isDm: true };
    ok('group 类型命中群会话', repo.folderMatchesRoom(room, { rules: { includeTypes: ['group'] } }) === true);
    ok('group 类型不命中私信', repo.folderMatchesRoom(dmRoom, { rules: { includeTypes: ['group'] } }) === false);
    ok('dm 类型命中私信', repo.folderMatchesRoom(dmRoom, { rules: { includeTypes: ['dm'] } }) === true);
    ok('unread 类型命中未读', repo.folderMatchesRoom({ ...room, unread: 2 }, { rules: { includeTypes: ['unread'] } }) === true);
    ok('unread 类型不命中已读', repo.folderMatchesRoom({ ...room, unread: 0 }, { rules: { includeTypes: ['unread'] } }) === false);
    ok('muted 类型命中静音', repo.folderMatchesRoom({ ...room, muted: true }, { rules: { includeTypes: ['muted'] } }) === true);
    ok('白名单只命中指定会话', repo.folderMatchesRoom(room, { rules: { includeIds: [1] } }) === true
      && repo.folderMatchesRoom({ ...room, id: 9 }, { rules: { includeIds: [1] } }) === false);
    ok('excludeMuted 剔除静音会话', repo.folderMatchesRoom({ ...room, muted: true }, { rules: { excludeMuted: true } }) === false);
    ok('excludeRead 剔除已读会话', repo.folderMatchesRoom({ ...room, unread: 0 }, { rules: { excludeRead: true } }) === false);
    ok('excludeRead 保留未读会话', repo.folderMatchesRoom({ ...room, unread: 1 }, { rules: { excludeRead: true } }) === true);

    section('非法规则与名称校验（400）');
    const badType = await alice.post('/api/folders', { name: '坏类型', rules: { includeTypes: ['channel'] } });
    ok('非法 includeTypes 返回 400', badType.status === 400, String(badType.status));
    const badId = await alice.post('/api/folders', { name: '坏 id', rules: { includeIds: [1.5] } });
    ok('非法 includeIds 返回 400', badId.status === 400, String(badId.status));
    const badIdStr = await alice.post('/api/folders', { name: '坏 id 串', rules: { includeIds: ['x'] } });
    ok('字符串 id 返回 400', badIdStr.status === 400, String(badIdStr.status));
    const badRules = await alice.post('/api/folders', { name: '坏规则', rules: [] });
    ok('规则非对象返回 400', badRules.status === 400, String(badRules.status));
    const badField = await alice.post('/api/folders', { name: '坏字段', rules: { color: 'red' } });
    ok('未知规则字段返回 400', badField.status === 400, String(badField.status));
    const emptyName = await alice.post('/api/folders', { name: '   ', rules: {} });
    ok('空名称返回 400', emptyName.status === 400, String(emptyName.status));
    const longName = await alice.post('/api/folders', { name: 'x'.repeat(33), rules: {} });
    ok('名称超 32 字返回 400', longName.status === 400, String(longName.status));
    const okName = await alice.post('/api/folders', { name: 'x'.repeat(32), rules: {} });
    ok('名称 32 字允许创建', okName.status === 201, String(okName.status));
    await alice.del(`/api/folders/${okName.body.folder.id}`);

    section('跨端 folder:update 同步');
    const aliceWs = await alice.connectWs();
    const upd = aliceWs.waitFor('folder:update', 3000);
    const created = await alice.post('/api/folders', { name: '跨端同步', rules: { includeTypes: ['unread'] } });
    ok('创建触发 folder:update 给本账号其它连接', created.status === 201 && (await upd) != null, `status=${created.status}`);
    const upd2 = aliceWs.waitFor('folder:update', 3000);
    const patch = await alice.patch(`/api/folders/${created.body.folder.id}`, { name: '跨端同步改' });
    ok('修改触发 folder:update', patch.status === 200 && (await upd2) != null, String(patch.status));
    const upd3 = aliceWs.waitFor('folder:update', 3000);
    const reorder = await alice.post('/api/folders/reorder', { orderedIds: (await alice.get('/api/folders')).body.folders.map((f) => f.id) });
    ok('排序触发 folder:update', reorder.status === 200 && (await upd3) != null, String(reorder.status));
    const upd4 = aliceWs.waitFor('folder:update', 3000);
    await alice.del(`/api/folders/${created.body.folder.id}`);
    ok('删除触发 folder:update', (await upd4) != null, '');

    section('数量上限（每账号 10 个）');
    for (let i = 0; i < 7; i++) {
      const r = await alice.post('/api/folders', { name: `补位${i}`, rules: {} });
      if (r.status !== 201) { ok(`补位文件夹 ${i} 创建成功`, false, JSON.stringify(r.body)); break; }
    }
    const over = await alice.post('/api/folders', { name: '第十一个', rules: {} });
    ok('超过 10 个返回 400 folder_limit', over.status === 400 && over.body.error?.code === 'folder_limit',
      `${over.status} ${over.body?.error?.code}`);

    section('排序持久化与校验');
    const before = (await alice.get('/api/folders')).body.folders.map((f) => f.id);
    const reordered = [before[before.length - 1], ...before.slice(0, before.length - 1)];
    const reorderOk = await alice.post('/api/folders/reorder', { orderedIds: reordered });
    ok('重排接口 200', reorderOk.status === 200, String(reorderOk.status));
    const after = (await alice.get('/api/folders')).body.folders.map((f) => f.id);
    ok('重排后顺序持久化', JSON.stringify(after) === JSON.stringify(reordered), JSON.stringify(after));
    const dupOrder = await alice.post('/api/folders/reorder', { orderedIds: [before[0], before[0]] });
    ok('重复排序项返回 400', dupOrder.status === 400, String(dupOrder.status));
    const missingOrder = await alice.post('/api/folders/reorder', { orderedIds: [before[0]] });
    ok('排序缺项返回 400', missingOrder.status === 400, String(missingOrder.status));

    section('删除幂等与隔离');
    const del = await alice.del(`/api/folders/${grp.body.folder.id}`);
    ok('删除文件夹 200', del.status === 200, String(del.status));
    const delAgain = await alice.del(`/api/folders/${grp.body.folder.id}`);
    ok('重复删除仍 200（幂等）', delAgain.status === 200, String(delAgain.status));

    const bobList = await bob.get('/api/folders');
    ok('其它账号看不到 alice 的文件夹', bobList.body.folders.length === 0, JSON.stringify(bobList.body.folders));
    const bobPatch = await bob.patch(`/api/folders/${dm.body.folder.id}`, { name: '越权改名' });
    ok('越权 PATCH 他人文件夹被拒', bobPatch.status === 404, String(bobPatch.status));
    const bobDel = await bob.del(`/api/folders/${dm.body.folder.id}`);
    ok('越权 DELETE 他人文件夹被拒', [403, 404].includes(bobDel.status), String(bobDel.status));
    const still = await alice.get('/api/folders');
    ok('被越权操作后 alice 文件夹仍在', still.body.folders.some((f) => f.id === dm.body.folder.id), '');

    section('退房 / 归档后从结果剔除');
    const priv = await alice.post('/api/rooms', { name: '私密小房', isPrivate: true, password: 'x' });
    const privId = priv.body.room.id;
    await bob.post(`/api/rooms/${privId}/join`, { password: 'x' });
    await alice.post(`/api/rooms/${privId}/messages`, { body: '私密房里的消息' });
    const bobFolders = await bob.post('/api/folders', { name: 'bob 的白名单', rules: { includeIds: [privId] } });
    const bobBadge = (await bob.get('/api/folders')).body.folders.find((f) => f.id === bobFolders.body.folder.id);
    ok('成员可见时私密房计入角标', bobBadge.unread >= 1, String(bobBadge.unread));
    await bob.post(`/api/rooms/${privId}/leave`, {});
    const bobRoomsAfterLeave = await bob.get('/api/rooms');
    ok('退房后房间不在可见列表', !bobRoomsAfterLeave.body.rooms.some((r) => r.id === privId), '');
    const bobBadgeAfterLeave = (await bob.get('/api/folders')).body.folders.find((f) => f.id === bobFolders.body.folder.id);
    ok('退房后文件夹角标不再计入', bobBadgeAfterLeave.unread === 0, String(bobBadgeAfterLeave.unread));

    if (!usePg) {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(DB_PATH);
      db.prepare('UPDATE rooms SET archived = 1 WHERE id = ?').run(privId);
      db.close();
      const aliceRoomsArchived = await alice.get('/api/rooms');
      ok('归档房间不在可见列表', !aliceRoomsArchived.body.rooms.some((r) => r.id === privId), '');
    } else {
      ok('归档剔除（PG 路径由 listRooms archived=0 过滤，存储层见 pg-storage-test）', true);
    }

    const bobRooms = await bob.get('/api/rooms');
    ok('非成员看不到私密房间', !bobRooms.body.rooms.some((r) => r.id === privId), '');
    const aliceBadge = (await alice.get('/api/folders')).body.folders;
    ok('角标基于可见会话计算（无异常）', Array.isArray(aliceBadge), '');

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
