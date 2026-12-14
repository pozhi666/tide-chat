'use strict';
/* 1.9.4：消息转发 / 语音消息 / 贴纸包 / 按类型筛选（服务端全程校验） */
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

const PORT = 3986;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-feat-'));
let child = null;

async function waitHealth() {
  for (let i = 0; i < 120; i += 1) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return await r.json(); } catch { /* retry */ }
    await sleep(100);
  }
  throw new Error('health 超时');
}

function wavBuffer(ms = 100) {
  const rate = 8000;
  const samples = Math.floor(rate * ms / 1000);
  const bytes = samples * 2;
  const buf = Buffer.alloc(44 + bytes);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + bytes, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(bytes, 40);
  return buf;
}

const PNG_1PX = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000000020001' +
  'e221bc330000000049454e44ae426082', 'hex');

async function upload(client, buf, filename, mime) {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: mime }), filename);
  return client.request('POST', '/api/upload', fd);
}

(async () => {
  try {
    child = spawn(process.execPath, ['server/index.js'], {
      cwd: path.resolve(__dirname, '..'),
      env: {
        ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
        DATA_DIR: path.join(TMP, 'data'), DB_PATH: path.join(TMP, 'data', 't.db'),
        SECRET: 'features-194-secret-0123456789',
        VOICE_MAX_SEC: '1',
        LOG_FORMAT: 'pretty', LOG_REQUESTS: 'false',
        BACKUP_ENABLED: '0', TEST_HOOKS: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.log = '';
    child.stdout.on('data', (d) => { child.log += d; });
    child.stderr.on('data', (d) => { child.log += d; });
    const health = await waitHealth();
    ok('服务启动', health.ok === true && health.version === require('../package.json').version, `${health.version}`);

    const anon = new Client(BASE);
    const admin = new Client(BASE);
    await admin.login('admin', 'admin123');
    const bob = new Client(BASE);
    await bob.register('bob194', 'test1234', '小博');

    section('元信息与贴纸目录');
    const meta = (await anon.get('/api/meta')).body;
    ok('/api/meta 报语音上限', meta.voiceMaxMs === 1000, String(meta.voiceMaxMs));
    ok('/api/meta 标出新功能开关', meta.features.forward && meta.features.voice && meta.features.stickers && meta.features.messageFilters);
    const cat = (await admin.get('/api/stickers')).body;
    ok('贴纸目录有三包', cat.packs.length === 3, String(cat.packs.length));
    const total = cat.packs.reduce((n, p) => n + p.stickers.length, 0);
    ok('贴纸总数 18', total === 18, String(total));
    ok('每个贴纸都带图片地址', cat.packs.every((p) => p.stickers.every((s) => /^\/stickers\/[a-z-]+\.svg$/.test(s.url))));

    section('贴纸消息');
    const sticker = await admin.post('/api/rooms/1/messages', { kind: 'sticker', body: 'tide-hi' });
    ok('合法贴纸能发出去', sticker.status === 201 && sticker.body.message.kind === 'sticker', String(sticker.status));
    ok('贴纸消息不带附件（不发下载条）', sticker.body.message.attachment === null);
    ok('贴纸消息带渲染用的 meta', sticker.body.message.meta?.sticker?.url === '/stickers/tide-hi.svg', JSON.stringify(sticker.body.message.meta?.sticker));
    const badSticker = await admin.post('/api/rooms/1/messages', { kind: 'sticker', body: 'nope-999' });
    ok('不存在的贴纸被服务端拒绝', badSticker.status === 400 && badSticker.body.error?.code === 'unknown_sticker', `${badSticker.status}/${badSticker.body.error?.code}`);

    section('语音消息');
    const wav = wavBuffer(150);
    const up = await upload(admin, wav, 'voice.wav', 'audio/wav');
    ok('音频附件能上传', up.status === 201 && /^audio\//.test(up.body.mime), `${up.status}/${up.body.mime}`);
    const voice = await admin.post('/api/rooms/1/messages', {
      kind: 'voice', body: '', attachmentId: up.body.id,
      meta: { durationMs: 800, peaks: [0.2, 2, -1, 0.5] },
    });
    ok('语音消息能发出去', voice.status === 201 && voice.body.message.kind === 'voice', `${voice.status}`);
    ok('durationMs 原样保存', voice.body.message.meta?.durationMs === 800, JSON.stringify(voice.body.message.meta));
    ok('peaks 归一化为 48 个整数点（0–100，越界被夹）', Array.isArray(voice.body.message.meta?.peaks)
      && voice.body.message.meta.peaks.length === 48
      && voice.body.message.meta.peaks.every((p) => Number.isInteger(p) && p >= 0 && p <= 100),
      JSON.stringify(voice.body.message.meta?.peaks));
    ok('语音消息保留音频附件', !!voice.body.message.attachment && /^audio\//.test(voice.body.message.attachment.mime));

    const longAtt = await upload(admin, wavBuffer(150), 'long.wav', 'audio/wav');
    const tooLong = await admin.post('/api/rooms/1/messages', {
      kind: 'voice', body: '', attachmentId: longAtt.body.id, meta: { durationMs: 5000 },
    });
    ok('超过时长上限被拒', tooLong.status === 400 && tooLong.body.error?.code === 'voice_too_long', `${tooLong.status}/${tooLong.body.error?.code}`);
    const shortAtt = await upload(admin, wavBuffer(150), 'short.wav', 'audio/wav');
    const tooShort = await admin.post('/api/rooms/1/messages', {
      kind: 'voice', body: '', attachmentId: shortAtt.body.id, meta: { durationMs: 100 },
    });
    ok('过短的语音被拒', tooShort.status === 400 && tooShort.body.error?.code === 'voice_too_short', `${tooShort.status}/${tooShort.body.error?.code}`);
    const noAtt = await admin.post('/api/rooms/1/messages', { kind: 'voice', body: '', meta: { durationMs: 800 } });
    ok('没有附件不能发语音', noAtt.status === 400 && noAtt.body.error?.code === 'voice_need_attachment', `${noAtt.status}/${noAtt.body.error?.code}`);
    const txt = await upload(admin, Buffer.from('hello'), 'note.txt', 'text/plain');
    const badMime = await admin.post('/api/rooms/1/messages', {
      kind: 'voice', body: '', attachmentId: txt.body.id, meta: { durationMs: 800 },
    });
    ok('非音频附件不能当语音', badMime.status === 400 && badMime.body.error?.code === 'voice_bad_mime', `${badMime.status}/${badMime.body.error?.code}`);
    const badKind = await admin.post('/api/rooms/1/messages', { kind: 'hack', body: 'x' });
    ok('未知 kind 会被拒或降级成文本', badKind.status === 201 && badKind.body.message.kind === 'text', `${badKind.status}/${badKind.body.message?.kind}`);

    section('消息转发');
    const src = await admin.post('/api/rooms/1/messages', { body: '要被转发的原文' });
    ok('造一条待转发消息', src.status === 201, String(src.status));
    const fwd = await admin.post(`/api/messages/${src.body.message.id}/forward`, { roomId: 2 });
    ok('转发到另一个房间成功', fwd.status === 201 && fwd.body.message.meta?.forwarded?.messageId === src.body.message.id, `${fwd.status}`);
    ok('转发消息标注来源房间', fwd.body.message.meta?.forwarded?.roomName && fwd.body.message.meta.forwarded.roomId === 1, JSON.stringify(fwd.body.message.meta?.forwarded));
    ok('转发消息标注原作者', fwd.body.message.meta?.forwarded?.author === admin.user.displayName, fwd.body.message.meta?.forwarded?.author);
    ok('转发消息正文保留原文', fwd.body.message.body === '要被转发的原文', fwd.body.message.body);
    ok('新消息落在目标房间', fwd.body.roomId === 2 && fwd.body.message.roomId === 2, `${fwd.body.roomId}/${fwd.body.message.roomId}`);
    const inTarget = await admin.get('/api/rooms/2/messages?limit=5');
    ok('目标房间历史里能看到转发', inTarget.body.messages.some((m) => m.id === fwd.body.message.id));
    const toUser = await admin.post(`/api/messages/${src.body.message.id}/forward`, { userId: bob.user.id });
    ok('转发给成员会开私信', toUser.status === 201 && typeof toUser.body.roomId === 'number', `${toUser.status}`);
    const dmRoom = await admin.get(`/api/rooms/${toUser.body.roomId}`);
    ok('私信房间标记为 isDm', dmRoom.body.room.isDm === true, JSON.stringify({ isDm: dmRoom.body.room?.isDm }));
    const toSelf = await admin.post(`/api/messages/${src.body.message.id}/forward`, { userId: admin.user.id });
    ok('不能转发给自己', toSelf.status === 400 && toSelf.body.error?.code === 'bad_target', `${toSelf.status}/${toSelf.body.error?.code}`);
    const badTarget = await admin.post(`/api/messages/${src.body.message.id}/forward`, { roomId: 99999 });
    ok('目标房间不存在时报 404', badTarget.status === 404, String(badTarget.status));
    const noTarget = await admin.post(`/api/messages/${src.body.message.id}/forward`, {});
    ok('不选目标报 400', noTarget.status === 400 && noTarget.body.error?.code === 'bad_target', `${noTarget.status}/${noTarget.body.error?.code}`);
    const ghost = await admin.post('/api/messages/999999/forward', { roomId: 2 });
    ok('源消息不存在时报 404', ghost.status === 404, String(ghost.status));

    section('按类型筛选');
    const img = await upload(admin, PNG_1PX, 'dot.png', 'image/png');
    const imgMsg = await admin.post('/api/rooms/1/messages', { body: '', kind: 'file', attachmentId: img.body.id });
    ok('图片消息落地', imgMsg.status === 201 && /^image\//.test(imgMsg.body.message.attachment.mime), `${imgMsg.status}/${imgMsg.body.message?.attachment?.mime}`);
    const fileMsg = await admin.post('/api/rooms/1/messages', { body: 'note.txt', kind: 'file', attachmentId: txt.body.id });
    ok('文件消息落地', fileMsg.status === 201);
    const mentionMsg = await admin.post('/api/rooms/1/messages', { body: '@bob194 这条只给鲍勃看' });
    ok('提及消息落地', mentionMsg.status === 201);

    const fSticker = await admin.get('/api/rooms/1/messages?filter=sticker&limit=10');
    ok('filter=sticker 只回贴纸', fSticker.body.messages.length >= 1 && fSticker.body.messages.every((m) => m.kind === 'sticker'), String(fSticker.body.messages.length));
    const fVoice = await admin.get('/api/rooms/1/messages?filter=voice&limit=10');
    ok('filter=voice 只回语音', fVoice.body.messages.length >= 1 && fVoice.body.messages.every((m) => m.kind === 'voice'), String(fVoice.body.messages.length));
    const fImage = await admin.get('/api/rooms/1/messages?filter=image&limit=10');
    ok('filter=image 只回图片', fImage.body.messages.every((m) => m.attachment && /^image\//.test(m.attachment.mime)) && fImage.body.messages.length >= 1, String(fImage.body.messages.length));
    const fFile = await admin.get('/api/rooms/1/messages?filter=file&limit=10');
    ok('filter=file 排除图片', fFile.body.messages.every((m) => m.attachment && !/^image\//.test(m.attachment.mime)) && fFile.body.messages.length >= 1, String(fFile.body.messages.length));
    const fBad = await admin.get('/api/rooms/1/messages?filter=wat');
    ok('未知筛选类型报 400', fBad.status === 400 && fBad.body.error?.code === 'bad_filter', `${fBad.status}/${fBad.body.error?.code}`);

    const fMentionBob = await bob.get('/api/rooms/1/messages?filter=mention&limit=10');
    ok('鲍勃能筛出提到自己的消息', fMentionBob.body.messages.some((m) => m.id === mentionMsg.body.message.id), String(fMentionBob.body.messages.length));
    const fMentionAdmin = await admin.get('/api/rooms/1/messages?filter=mention&limit=10');
    ok('提及筛选按查看者身份区分', !fMentionAdmin.body.messages.some((m) => m.id === mentionMsg.body.message.id), String(fMentionAdmin.body.messages.length));

    const more = [];
    for (let i = 0; i < 3; i += 1) {
      const r = await admin.post('/api/rooms/1/messages', { kind: 'sticker', body: ['tide-ok', 'work-bug', 'night-cat'][i] });
      more.push(r.body.message.id);
    }
    const page1 = await admin.get('/api/rooms/1/messages?filter=sticker&limit=2');
    ok('筛选结果支持分页', page1.body.messages.length === 2 && page1.body.hasMore === true, `${page1.body.messages.length}/${page1.body.hasMore}`);
    const page2 = await admin.get(`/api/rooms/1/messages?filter=sticker&limit=2&before=${page1.body.messages[0].id}`);
    ok('翻页拿到更早的贴纸', page2.body.messages.length >= 1 && page2.body.messages.every((m) => m.id < page1.body.messages[0].id), String(page2.body.messages.length));

    section('其它');
    ok('服务端日志没有报错', !/ERROR|Unhandled/.test(child.log), child.log.split('\n').filter((l) => /ERROR/.test(l)).slice(0, 2).join(' / '));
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
