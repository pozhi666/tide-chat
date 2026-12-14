'use strict';
/** 1.25.0 语音消息：附件链路、波形归一化、时长边界、权限、删除与归档 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { Client } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-voice-'));
const PORT = Number(process.env.VOICE_PORT || 3991);
const BASE = `http://127.0.0.1:${PORT}`;
const DB = path.join(TMP, 'v.db');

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

const PNG = fs.readFileSync(path.join(ROOT, 'public/icons/icon-192.png'));

async function uploadAudio(client) {
  const head = Buffer.from('OggS');
  const blob = new Blob([head, Buffer.alloc(4096, 0x20)], { type: 'audio/ogg' });
  const fd = new FormData();
  fd.append('file', blob, 'voice.ogg');
  const r = await client.request('POST', '/api/upload', fd);
  return r.body;
}
async function uploadImage(client) {
  const blob = new Blob([PNG], { type: 'image/png' });
  const fd = new FormData();
  fd.append('file', blob, 'pic.png');
  const r = await client.request('POST', '/api/upload', fd);
  return r.body;
}

let child = null;
async function main() {
  console.log('\n\x1b[1m语音消息\x1b[0m');
  child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DB_PATH: DB,
      UPLOAD_DIR: path.join(TMP, 'up'), SECRET: 'voice-secret', RATE_API_LIMIT: '100000',
      BACKUP_ENABLED: '0', ARCHIVE_AFTER_DAYS: '0', VOICE_MAX_SEC: '300',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });

  try {
    await waitHealth();
    const alice = new Client(BASE);
    await alice.register('vc_alice', 'pass1234', '语音甲');
    const bob = new Client(BASE);
    await bob.register('vc_bob', 'pass1234', '语音乙');

    const room = (await alice.post('/api/rooms', { name: '语音房间' })).body.room;
    const priv = (await alice.post('/api/rooms', { name: '私密语音房', isPrivate: true })).body.room;
    await bob.post(`/api/rooms/${room.id}/join`, {});

    section('上传与创建');
    const audioAtt = await uploadAudio(alice);
    ok('音频附件上传成功', audioAtt && audioAtt.id && /^audio\//.test(audioAtt.mime), JSON.stringify(audioAtt && audioAtt.mime));

    const peaks = Array.from({ length: 24 }, (_, i) => 0.2 + 0.6 * Math.abs(Math.sin(i)));
    const voice = (await alice.post(`/api/rooms/${room.id}/messages`, {
      body: '', kind: 'voice', attachmentId: audioAtt.id,
      meta: { durationMs: 5000, peaks },
    })).body.message;
    ok('语音消息创建 201 且 hydrate 带时长与波形', !!voice && voice.kind === 'voice'
      && voice.meta.durationMs === 5000 && Array.isArray(voice.meta.peaks),
      `kind=${voice && voice.kind} dur=${voice && voice.meta && voice.meta.durationMs}`);
    ok('波形归一化为 48 个整数点（0–100）', Array.isArray(voice.meta.peaks) && voice.meta.peaks.length === 48
      && voice.meta.peaks.every((p) => Number.isInteger(p) && p >= 0 && p <= 100),
      `len=${voice.meta.peaks.length} sample=${voice.meta.peaks.slice(0, 5).join(',')}`);

    const noPeaksAtt = await uploadAudio(alice);
    const noPeaks = (await alice.post(`/api/rooms/${room.id}/messages`, {
      body: '', kind: 'voice', attachmentId: noPeaksAtt.id, meta: { durationMs: 4200 },
    })).body.message;
    ok('缺波形时服务端补默认 48 点波形', !!noPeaks && Array.isArray(noPeaks.meta.peaks) && noPeaks.meta.peaks.length === 48,
      `len=${noPeaks && noPeaks.meta.peaks.length}`);

    section('非法入参与边界');
    const noAtt = await alice.post(`/api/rooms/${room.id}/messages`, { body: '', kind: 'voice', meta: { durationMs: 3000 } });
    ok('语音缺附件 400 voice_need_attachment', noAtt.status === 400 && noAtt.body.error.code === 'voice_need_attachment',
      `${noAtt.status} ${noAtt.body.error?.code}`);

    const imgAtt = await uploadImage(alice);
    const badMime = await alice.post(`/api/rooms/${room.id}/messages`, { body: '', kind: 'voice', attachmentId: imgAtt.id, meta: { durationMs: 3000 } });
    ok('非音频附件 400 voice_bad_mime', badMime.status === 400 && badMime.body.error.code === 'voice_bad_mime',
      `${badMime.status} ${badMime.body.error?.code}`);

    const shortAtt = await uploadAudio(alice);
    const tooShort = await alice.post(`/api/rooms/${room.id}/messages`, { body: '', kind: 'voice', attachmentId: shortAtt.id, meta: { durationMs: 200 } });
    ok('时长过短 400 voice_too_short', tooShort.status === 400 && tooShort.body.error.code === 'voice_too_short',
      `${tooShort.status} ${tooShort.body.error?.code}`);

    const longAtt = await uploadAudio(alice);
    const tooLong = await alice.post(`/api/rooms/${room.id}/messages`, { body: '', kind: 'voice', attachmentId: longAtt.id, meta: { durationMs: 301000 } });
    ok('时长超上限 400 voice_too_long', tooLong.status === 400 && tooLong.body.error.code === 'voice_too_long',
      `${tooLong.status} ${tooLong.body.error?.code}`);

    const otherAtt = await uploadAudio(bob);
    const notOwner = await alice.post(`/api/rooms/${room.id}/messages`, { body: '', kind: 'voice', attachmentId: otherAtt.id, meta: { durationMs: 3000 } });
    ok('他人附件不能用作语音 403 attachment_not_owner', notOwner.status === 403 && notOwner.body.error.code === 'attachment_not_owner',
      `${notOwner.status} ${notOwner.body.error?.code}`);

    section('权限与可读');
    const privForbidden = await bob.post(`/api/rooms/${priv.id}/messages`, { body: '你好', kind: 'voice', attachmentId: audioAtt.id, meta: { durationMs: 3000 } });
    ok('私密房间非成员发语音 403', privForbidden.status === 403 && privForbidden.body.error.code === 'not_member',
      `${privForbidden.status} ${privForbidden.body.error?.code}`);
    const privRead = await bob.get(`/api/rooms/${priv.id}/messages`);
    ok('私密房间非成员读取 403', privRead.status === 403, `status=${privRead.status}`);

    const textOk = await bob.post(`/api/rooms/${room.id}/messages`, { body: '普通文本不受语音校验影响' });
    ok('普通文本消息正常发送', textOk.status === 201, `status=${textOk.status}`);

    section('删除与归档');
    const del = await alice.del(`/api/messages/${voice.id}`);
    ok('语音消息可删除', del.status === 200, `status=${del.status}`);
    const gone = await alice.get(`/api/messages/${voice.id}`);
    ok('删除后单条不可读', gone.status === 404 || (gone.body.message && gone.body.message.deletedAt), `status=${gone.status}`);

    const db = new DatabaseSync(DB);
    const archAtt = await uploadAudio(alice);
    const arch = (await alice.post(`/api/rooms/${room.id}/messages`, {
      body: '', kind: 'voice', attachmentId: archAtt.id, meta: { durationMs: 6600, peaks: [0.5, 0.4, 0.6] },
    })).body.message;
    db.prepare(`INSERT INTO messages_archive (id, room_id, user_id, body, kind, reply_to, thread_root, attachment_id, meta, edited_at, deleted_at, created_at)
      SELECT id, room_id, user_id, body, kind, reply_to, thread_root, attachment_id, meta, edited_at, deleted_at, created_at FROM messages WHERE id = ?`)
      .run(arch.id);
    db.prepare('DELETE FROM messages WHERE id = ?').run(arch.id);
    const archived = (await bob.get(`/api/messages/${arch.id}`)).body.message;
    ok('归档搬迁后语音可经单条回捞且带波形', !!archived && archived.kind === 'voice'
      && Array.isArray(archived.meta.peaks) && archived.meta.peaks.length === 48,
      `found=${!!archived} peaks=${archived && archived.meta.peaks.length}`);
    db.close();

    const fileRes = await bob.request('GET', `/api/files/${audioAtt.id}`);
    ok('语音附件可访问', fileRes.status === 200, `status=${fileRes.status}`);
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
  if (failed === 0) console.log(`\x1b[32m语音消息测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
