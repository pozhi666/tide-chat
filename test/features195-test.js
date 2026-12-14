'use strict';
/* 1.9.5：多选合并转发 / 组合筛选与视图 / 自定义贴纸（权限与校验） */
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

const PORT = 3988;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-feat195-'));
let child = null;

async function waitHealth() {
  for (let i = 0; i < 120; i += 1) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return await r.json(); } catch { /* retry */ }
    await sleep(100);
  }
  throw new Error('health 超时');
}

const PNG_1PX = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000000020001' +
  'e221bc330000000049454e44ae426082', 'hex');

async function uploadSticker(client, buf, name, filename = 'sticker.png', mime = 'image/png') {
  const fd = new FormData();
  fd.append('name', name);
  fd.append('file', new Blob([buf], { type: mime }), filename);
  return client.request('POST', '/api/stickers', fd);
}

(async () => {
  try {
    child = spawn(process.execPath, ['server/index.js'], {
      cwd: path.resolve(__dirname, '..'),
      env: {
        ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
        DATA_DIR: path.join(TMP, 'data'), DB_PATH: path.join(TMP, 'data', 't.db'),
        SECRET: 'features-195-secret-0123456789',
        LOG_FORMAT: 'pretty', LOG_REQUESTS: 'false',
        BACKUP_ENABLED: '0', TEST_HOOKS: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.log = '';
    child.stdout.on('data', (d) => { child.log += d; });
    child.stderr.on('data', (d) => { child.log += d; });
    const health = await waitHealth();
    ok('服务启动', health.ok === true && health.version === require('../package.json').version, health.version);

    const admin = new Client(BASE);
    await admin.login('admin', 'admin123');
    const bob = new Client(BASE);
    await bob.register('bob195', 'test1234', '小博195');

    section('多选合并转发');
    const ids = [];
    for (const text of ['合并一', '合并二', '合并三']) {
      const r = await admin.post('/api/rooms/1/messages', { body: text });
      ids.push(r.body.message.id);
    }
    const merged = await admin.post('/api/messages/forward', { messageIds: ids, roomId: 2 });
    ok('合并转发成功', merged.status === 201 && merged.body.message.kind === 'forward', `${merged.status}/${merged.body.message?.kind}`);
    ok('条数正确', merged.body.message.meta?.merged?.count === 3, String(merged.body.message.meta?.merged?.count));
    ok('条目顺序与原文一致', JSON.stringify(merged.body.message.meta.merged.items.map((i) => i.messageId)) === JSON.stringify(ids));
    ok('每条带来源房间与作者', merged.body.message.meta.merged.items.every((i) => i.roomId === 1 && i.roomName && i.author === admin.user.displayName), JSON.stringify(merged.body.message.meta.merged.items[0]));
    ok('正文是「合并转发的 3 条消息」', merged.body.message.body === '合并转发的 3 条消息', merged.body.message.body);
    const targetHistory = await admin.get('/api/rooms/2/messages?limit=5');
    ok('目标房间能看到合并转发', targetHistory.body.messages.some((m) => m.id === merged.body.message.id));
    const dedupe = await admin.post('/api/messages/forward', { messageIds: [ids[0], ids[0]], roomId: 2 });
    ok('重复 id 会去重', dedupe.status === 201 && dedupe.body.message.meta.merged.count === 1, String(dedupe.body.message.meta?.merged?.count));
    const empty = await admin.post('/api/messages/forward', { messageIds: [], roomId: 2 });
    ok('空选择报 400', empty.status === 400 && empty.body.error?.code === 'bad_target', `${empty.status}/${empty.body.error?.code}`);
    const tooMany = await admin.post('/api/messages/forward', { messageIds: Array.from({ length: 51 }, (_, i) => i + 1), roomId: 2 });
    ok('超过 50 条报 400', tooMany.status === 400 && tooMany.body.error?.code === 'too_many_messages', `${tooMany.status}/${tooMany.body.error?.code}`);
    const ghost = await admin.post('/api/messages/forward', { messageIds: [999999], roomId: 2 });
    ok('源消息不存在报 404', ghost.status === 404, String(ghost.status));
    const toUser = await admin.post('/api/messages/forward', { messageIds: ids, userId: bob.user.id });
    ok('合并转发给成员会开私信', toUser.status === 201 && typeof toUser.body.roomId === 'number', String(toUser.status));

    section('组合筛选：发送人与时间范围');
    const stickerMsg = await admin.post('/api/rooms/1/messages', { kind: 'sticker', body: 'tide-ok' });
    ok('造一条贴纸', stickerMsg.status === 201);
    const bobText = await bob.post('/api/rooms/1/messages', { body: '鲍勃说的话' });
    ok('鲍勃发一条', bobText.status === 201);
    const bySender = await admin.get(`/api/rooms/1/messages?filter=&senderId=${bob.user.id}&limit=10`);
    ok('senderId 只回该发送人', bySender.body.messages.length >= 1 && bySender.body.messages.every((m) => m.userId === bob.user.id), String(bySender.body.messages.length));
    const now = Date.now();
    const inRange = await admin.get(`/api/rooms/1/messages?from=${now - 3600_000}&to=${now + 60_000}&limit=10`);
    ok('时间范围命中最近消息', inRange.body.messages.length >= 1, String(inRange.body.messages.length));
    const future = await admin.get(`/api/rooms/1/messages?from=${now + 3600_000}&limit=10`);
    ok('范围外的消息被排除', future.body.messages.length === 0, String(future.body.messages.length));
    const combo = await admin.get(`/api/rooms/1/messages?filter=sticker&senderId=${admin.user.id}&from=${now - 3600_000}&limit=10`);
    ok('类型 + 发送人 + 时间能叠加', combo.body.messages.length >= 1 && combo.body.messages.every((m) => m.kind === 'sticker' && m.userId === admin.user.id), String(combo.body.messages.length));
    const badFilter = await admin.get('/api/rooms/1/messages?filter=nope&limit=5');
    ok('未知类型报 400', badFilter.status === 400 && badFilter.body.error?.code === 'bad_filter', `${badFilter.status}`);

    section('筛选视图');
    const view = await admin.post('/api/filter-views', { name: '我的贴纸', roomId: 1, filter: 'sticker', senderId: admin.user.id });
    ok('保存视图 201', view.status === 201 && view.body.view.name === '我的贴纸', String(view.status));
    const views = await admin.get('/api/filter-views?roomId=1');
    ok('列表里能查到', views.body.views.some((v) => v.id === view.body.view.id));
    const bobViews = await bob.get('/api/filter-views?roomId=1');
    ok('别人的视图看不到', !bobViews.body.views.some((v) => v.id === view.body.view.id), String(bobViews.body.views.length));
    const badRange = await admin.post('/api/filter-views', { name: '坏范围', from: now, to: now - 1000 });
    ok('开始晚于结束报 400', badRange.status === 400 && badRange.body.error?.code === 'bad_range', `${badRange.status}/${badRange.body.error?.code}`);
    const badName = await admin.post('/api/filter-views', { name: '' });
    ok('空名字报 400', badName.status === 400 && badName.body.error?.code === 'view_bad_name', `${badName.status}`);
    const delView = await admin.del(`/api/filter-views/${view.body.view.id}`);
    ok('删除视图 200', delView.status === 200 && delView.body.ok === true, String(delView.status));
    const views2 = await admin.get('/api/filter-views?roomId=1');
    ok('删除后列表为空', views2.body.views.length === 0, String(views2.body.views.length));

    section('自定义贴纸：权限');
    const forbidden = await uploadSticker(bob, PNG_1PX, '普通成员贴纸');
    ok('普通成员不能添加贴纸', forbidden.status === 403 && forbidden.body.error?.code === 'sticker_forbidden', `${forbidden.status}/${forbidden.body.error?.code}`);
    const catalogBob = await bob.get('/api/stickers');
    ok('普通成员目录里 canManage=false', catalogBob.body.canManage === false, String(catalogBob.body.canManage));

    section('自定义贴纸：上传与使用');
    const created = await uploadSticker(admin, PNG_1PX, '自拍');
    ok('管理员上传 201', created.status === 201 && /^c-/.test(created.body.sticker.id), `${created.status}`);
    ok('贴纸有图片地址', /^\/api\/files\//.test(created.body.sticker.url), created.body.sticker.url);
    const catalog = await admin.get('/api/stickers');
    const customPack = catalog.body.packs.find((p) => p.id === 'custom');
    ok('目录里出现自定义包', !!customPack && customPack.stickers.some((s) => s.id === created.body.sticker.id));
    ok('管理员 canManage=true', catalog.body.canManage === true, String(catalog.body.canManage));
    const sent = await admin.post('/api/rooms/1/messages', { kind: 'sticker', body: created.body.sticker.id });
    ok('自定义贴纸能发出去', sent.status === 201 && sent.body.message.meta?.sticker?.url === created.body.sticker.url, `${sent.status}/${sent.body.message?.meta?.sticker?.url}`);
    const badType = await uploadSticker(admin, Buffer.from('not an image'), '坏图', 'bad.txt', 'text/plain');
    ok('非图片类型被拒', badType.status === 400 && badType.body.error?.code === 'sticker_bad_type', `${badType.status}/${badType.body.error?.code}`);
    const huge = await uploadSticker(admin, Buffer.alloc(600 * 1024, 1), '大图');
    ok('超过 512KB 被拒', huge.status === 413 && huge.body.error?.code === 'sticker_too_large', `${huge.status}/${huge.body.error?.code}`);
    const noName = await uploadSticker(admin, PNG_1PX, '');
    ok('没名字被拒', noName.status === 400 && noName.body.error?.code === 'sticker_bad_name', `${noName.status}/${noName.body.error?.code}`);

    section('自定义贴纸：删除');
    const bobDel = await bob.del(`/api/stickers/${created.body.sticker.id}`);
    ok('普通成员不能删除贴纸', bobDel.status === 403 && bobDel.body.error?.code === 'sticker_forbidden', `${bobDel.status}`);
    const adminDel = await admin.del(`/api/stickers/${created.body.sticker.id}`);
    ok('管理员删除 200', adminDel.status === 200 && adminDel.body.ok === true, String(adminDel.status));
    const afterDel = await admin.post('/api/rooms/1/messages', { kind: 'sticker', body: created.body.sticker.id });
    ok('删除后不能再用', afterDel.status === 400 && afterDel.body.error?.code === 'unknown_sticker', `${afterDel.status}/${afterDel.body.error?.code}`);
    const catalog2 = await admin.get('/api/stickers');
    ok('目录里不再有它', !catalog2.body.packs.some((p) => p.id === 'custom' && p.stickers.some((s) => s.id === created.body.sticker.id)));

    section('其它');
    ok('服务端没有异常日志', !/Unhandled|ERROR/.test(child.log), child.log.split('\n').filter((l) => /ERROR/.test(l)).slice(0, 2).join(' / '));
  } catch (e) {
    failed += 1;
    failures.push({ name: '测试异常', detail: e.stack });
    console.log(`\x1b[31m测试异常：\x1b[0m ${e.stack}`);
  } finally {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    await sleep(500);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
    console.log(`\n${failed ? '\x1b[31m有失败：' : '\x1b[32m全部通过：'}${passed} 项\x1b[0m`);
    if (failures.length) { for (const f of failures) console.log(`  - ${f.name} ${f.detail || ''}`); process.exit(1); }
  }
})();
