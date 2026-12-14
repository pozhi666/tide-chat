'use strict';
/* 1.21.0 媒体相册与灯箱：多图落一条消息、顺序保持、数量上限、越权/超限 400，
   分页 hydrate 带全部附件、归档搬迁、删除后整体不可读、单图兼容、多文件上传、私密校验。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { Client } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.ALBUM_PORT || 3977);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-album-'));
const DATA = path.join(TMP, 'data');
const DB_PATH = path.join(DATA, 'a.db');
process.env.DATA_DIR = DATA;
process.env.DB_PATH = DB_PATH;
process.env.SECRET = 'album-secret-0123456789';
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

const PNG = fs.readFileSync(path.join(ROOT, 'public/icons/icon-192.png'));

async function uploadImage(client, label, mime = 'image/png') {
  const blob = new Blob([PNG], { type: mime });
  const fd = new FormData();
  fd.append('file', blob, `${label}.png`);
  const r = await client.request('POST', '/api/upload', fd);
  return r.body;
}

async function main() {
  console.log('\n\x1b[1m媒体相册与灯箱\x1b[0m');
  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: DATA, DB_PATH,
      SECRET: process.env.SECRET, BACKUP_ENABLED: '0', LOG_REQUESTS: 'false',
      ARCHIVE_AFTER_DAYS: '30', ARCHIVE_BATCH: '20', ARCHIVE_INTERVAL_MIN: '600',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });

  try {
    await waitHealth();
    const alice = new Client(BASE);
    const bob = new Client(BASE);
    const admin = new Client(BASE);
    await alice.register('al_album', 'pass1234', '相册甲');
    await bob.register('bob_album', 'pass1234', '相册乙');
    await admin.login('admin', 'admin123');

    const roomRes = await alice.post('/api/rooms', { name: '相册专用房间', topic: '多图消息' });
    const room = roomRes.body.room || roomRes.body;
    ok('自建测试房间成功', !!room.id, JSON.stringify(roomRes.body).slice(0, 120));

    section('相册落库与顺序');
    const a1 = await uploadImage(alice, 'alpha');
    const a2 = await uploadImage(alice, 'beta');
    const a3 = await uploadImage(alice, 'gamma');
    ok('三张图各自上传成功', !!(a1.id && a2.id && a3.id), JSON.stringify([a1.id, a2.id, a3.id]).slice(0, 120));

    const draftPath = '/api/rooms/' + room.id + '/draft';
    await alice.request('PUT', draftPath, { body: '保留这条草稿' });
    const send = await alice.post(`/api/rooms/${room.id}/messages`, {
      body: '/help', kind: 'file', preserveDraft: true, attachmentIds: [a3.id, a1.id, a2.id],
    });
    ok('相册消息落库 201', send.status === 201, String(send.status));
    const msg = send.body.message;
    ok('一条消息挂 3 个附件', msg && Array.isArray(msg.attachments) && msg.attachments.length === 3,
      JSON.stringify(msg && msg.attachments).slice(0, 160));
    ok('附件顺序与提交一致', msg && msg.attachments.map((x) => x.id).join(',') === [a3.id, a1.id, a2.id].join(','));
    ok('相册消息 kind=file', msg && msg.kind === 'file');
    ok('遗留 attachment 指向首张', msg && msg.attachment && msg.attachment.id === a3.id);
    ok('附件字段完整（url/mime/size/filename）', msg && msg.attachments.every((x) =>
      typeof x.url === 'string' && x.url.startsWith('/api/files/') && x.mime && x.size > 0 && x.filename));

    section('分页 hydrate 带全部附件');
    const list = await alice.get(`/api/rooms/${room.id}/messages?limit=50`);
    const hydrated = list.body.messages.find((m) => m.id === msg.id);
    ok('历史分页能读到相册消息', !!hydrated);
    ok('hydrate 带全部 3 个附件', hydrated && hydrated.attachments.length === 3,
      JSON.stringify(hydrated && hydrated.attachments).slice(0, 160));

    ok('相册重新读取保留手动顺序', hydrated.attachments.map(a => a.id).join(',') === [a3.id, a1.id, a2.id].join(','));
    ok('斜杠说明不触发机器人', hydrated.body === '/help');
    ok('独立发送相册保留草稿', (await alice.get(draftPath)).body.draft?.body === '保留这条草稿');
    const retry = await alice.post('/api/rooms/' + room.id + '/messages', {
      body: '/help', kind: 'file', preserveDraft: true, attachmentIds: [a3.id, a1.id, a2.id],
    });
    ok('重复提交同批附件返回已有消息', retry.status === 200 && retry.body.message.id === msg.id);

    section('单图向后兼容');
    const a4 = await uploadImage(alice, 'delta');
    const single = await alice.post(`/api/rooms/${room.id}/messages`, {
      body: '', kind: 'file', attachmentId: a4.id,
    });
    const sm = single.body.message;
    ok('单图消息 201', single.status === 201, String(single.status));
    ok('单图 attachments 长度为 1', sm && sm.attachments.length === 1);
    ok('单图 attachment 指向该图', sm && sm.attachment && sm.attachment.id === a4.id);

    section('数量上限与越权校验');
    const over = await alice.post(`/api/rooms/${room.id}/messages`, {
      body: '', kind: 'file', attachmentIds: Array.from({ length: 11 }, (_, i) => `fake-${i}`),
    });
    ok('超过 10 张 400', over.status === 400 && over.body.error.code === 'album_too_many',
      `${over.status} ${over.body.error && over.body.error.code}`);

    const b1 = await uploadImage(bob, 'bob');
    const cross = await alice.post(`/api/rooms/${room.id}/messages`, {
      body: '', kind: 'file', attachmentIds: [b1.id],
    });
    ok('使用他人附件 403', cross.status === 403 && cross.body.error.code === 'attachment_not_owner',
      `${cross.status} ${cross.body.error && cross.body.error.code}`);

    const missing = await alice.post(`/api/rooms/${room.id}/messages`, {
      body: '', kind: 'file', attachmentIds: ['no-such-id'],
    });
    ok('附件不存在 400', missing.status === 400 && missing.body.error.code === 'bad_attachment',
      `${missing.status} ${missing.body.error && missing.body.error.code}`);

    const bound = await alice.post(`/api/rooms/${room.id}/messages`, {
      body: '', kind: 'file', attachmentIds: [a1.id],
    });
    ok('附件已绑定 400', bound.status === 400 && bound.body.error.code === 'attachment_bound',
      `${bound.status} ${bound.body.error && bound.body.error.code}`);

    const textBlob = new Blob([Buffer.from('hello text')], { type: 'text/plain' });
    const textFd = new FormData();
    textFd.append('file', textBlob, 'note.txt');
    const t1 = (await alice.request('POST', '/api/upload', textFd)).body;
    const nonImg = await alice.post(`/api/rooms/${room.id}/messages`, {
      body: '', kind: 'file', attachmentIds: [t1.id],
    });
    ok('非图片 400 album_bad_mime', nonImg.status === 400 && nonImg.body.error.code === 'album_bad_mime',
      `${nonImg.status} ${nonImg.body.error && nonImg.body.error.code}`);

    section('多文件上传接口');
    const multiFd = new FormData();
    multiFd.append('file', new Blob([PNG], { type: 'image/png' }), 'm1.png');
    multiFd.append('file', new Blob([PNG], { type: 'image/png' }), 'm2.png');
    const multi = await alice.request('POST', '/api/upload', multiFd);
    ok('多文件上传 201', multi.status === 201, String(multi.status));
    ok('返回附件列表与计数', multi.body.attachments && multi.body.attachments.length === 2 && multi.body.count === 2,
      JSON.stringify(multi.body.attachments && multi.body.attachments.length));

    section('归档搬迁后附件仍可读');
    const oldTs = Date.now() - 40 * 24 * 3600 * 1000;
    await admin.post('/api/_test/backdate', { ids: [msg.id, sm.id], atMs: oldTs });
    const archRun = await admin.post('/api/admin/archive/run', { beforeDays: 30 });
    ok('归档任务可运行', archRun.status === 200, String(archRun.status));
    await sleep(100);
    const afterArch = await alice.get(`/api/rooms/${room.id}/messages?limit=50`);
    const archMsg = afterArch.body.messages.find((m) => m.id === msg.id);
    ok('归档消息仍在历史流中', !!archMsg);
    ok('归档后相册附件仍完整', archMsg && archMsg.attachments.length === 3,
      JSON.stringify(archMsg && archMsg.attachments).slice(0, 160));

    const history = '/api/rooms/'+room.id+'/history';
    const album = (await alice.get(history+'?kind=image&q=BeTa')).body.messages;
    ok('按非首张文件名找回归档相册，顺序完整',album.length===1 && album[0].attachments[0].id===a3.id);
    ok('文件筛选与相册互斥',!(await alice.get(history+'?kind=file')).body.messages.some(m=>m.id===msg.id));
    ok('其他发送人不包含该相册',!(await alice.get(history+'?sender='+bob.user.id)).body.messages.some(m=>m.id===msg.id));
    const page1=(await alice.get(history+'?limit=1')).body;
    const page2=(await alice.get(history+'?limit=1&before='+page1.next)).body;
    ok('历史记录游标不重复',page2.messages[0].id<page1.messages[0].id);
    ok('非成员不能浏览', (await bob.get(history)).status===403);
    ok('日期反向被拒绝',(await alice.get(history+'?from=9&to=1')).status===400);
    const link=(await alice.post('/api/rooms/'+room.id+'/messages',{body:'文档 https://example.org/50%_a'})).body.message;
    await alice.post('/api/messages/'+link.id+'/bookmark');
    ok('链接、收藏、字面通配符组合检索',(await alice.get(history+'?kind=link&saved=1&q=50%25_')).body.messages[0]?.id===link.id);
    section('删除后整体不可读');
    const d1 = await uploadImage(alice, 'epsilon');
    const d2 = await uploadImage(alice, 'zeta');
    const delSend = await alice.post(`/api/rooms/${room.id}/messages`, {
      body: '', kind: 'file', attachmentIds: [d1.id, d2.id],
    });
    const doomed = delSend.body.message;
    const del = await alice.del(`/api/messages/${doomed.id}`);
    ok('删除消息 200', del.status === 200, String(del.status));
    ok('已撤回图片不留在图库',!(await alice.get(history+'?kind=image')).body.messages.some(m=>m.id===doomed.id));
    const afterDel = await alice.get(`/api/rooms/${room.id}/messages?limit=50`);
    const tomb = afterDel.body.messages.find((m) => m.id === doomed.id);
    ok('已删消息以墓碑形式保留', !!tomb);
    ok('已删消息相册附件整体解绑消失', tomb && (!tomb.attachments || tomb.attachments.length === 0) && !tomb.attachment,
      JSON.stringify(tomb && tomb.attachments));
    const singleAfter = await alice.get(`/api/messages/${doomed.id}`);
    ok('单条接口不可读已删消息', singleAfter.status === 404 || (singleAfter.body.message && singleAfter.body.message.deletedAt),
      String(singleAfter.status));

    section('私密房间成员校验');
    const privRes = await alice.post('/api/rooms', { name: '私密相册房', isPrivate: true, password: 'pw123456' });
    const priv = privRes.body.room || privRes.body;
    const bobRead = await bob.get(`/api/rooms/${priv.id}/messages?limit=20`);
    ok('非成员读私密房 403', bobRead.status === 403, String(bobRead.status));
    const bobSend = await bob.post(`/api/rooms/${priv.id}/messages`, { body: '闯入' });
    ok('非成员发私密房 403', bobSend.status === 403, String(bobSend.status));

  } catch (e) {
    failed++;
    failures.push({ name: '用例执行异常', detail: e.stack || String(e) });
    console.log(`  \x1b[31m✗\x1b[0m 用例执行异常: ${e.message}\n${log.slice(-1200)}`);
  } finally {
    proc.kill();
    await sleep(80);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  if (failed) process.exit(1);
}

main();
