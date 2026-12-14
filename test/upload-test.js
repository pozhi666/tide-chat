'use strict';
/** 分片上传：断点续传、秒传、分片校验、魔数白名单、危险内容拦截、缩略图 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { Client } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-up-'));
const PORT = Number(process.env.UPLOAD_PORT || 3949);
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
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
async function rawPut(url, body, headers = {}) {
  const res = await fetch(url, { method: 'PUT', body, headers });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, body: data };
}

async function main() {
  console.log('\n\x1b[1m分片上传与文件安全\x1b[0m');
  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DB_PATH: path.join(TMP, 'u.db'),
      UPLOAD_DIR: path.join(TMP, 'up'), SECRET: 'upload-secret',
      RATE_API_LIMIT: '100000', RATE_UPLOAD_LIMIT: '1000', MAX_UPLOAD: String(2 * 1024 * 1024),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });

  try {
    await waitHealth();
    const alice = new Client(BASE);
    await alice.register('up_alice', 'pass1234', '上传甲');
    const bob = new Client(BASE);
    await bob.register('up_bob', 'pass1234', '上传乙');

    // Distinct deterministic blocks preserve reassembly coverage without randomly
    // generating ASCII-looking signatures from the production file-safety checks.
    const png = fs.readFileSync(path.join(ROOT, 'public/icons/icon-192.png'));
    const pictureFixtureTail = Buffer.alloc(300 * 1024);
    for (let i = 0; i < pictureFixtureTail.length; i++) pictureFixtureTail[i] = 0x80 + Math.floor(i / 8192) % 64;
    const payload = Buffer.concat([png, pictureFixtureTail]);
    const CHUNK = 64 * 1024;
    const chunks = [];
    for (let i = 0; i < payload.length; i += CHUNK) chunks.push(payload.subarray(i, i + CHUNK));

    const init = await alice.post('/api/uploads/init', {
      name: '大图.png', size: payload.length, mime: 'image/png', sha256: sha(payload), chunkSize: CHUNK,
    });
    ok('init 返回上传任务', init.status === 200 && !!init.body.upload?.uploadId, JSON.stringify(init.body).slice(0, 120));
    const uploadId = init.body.upload.uploadId;
    ok('分片数量与大小正确', init.body.upload.totalChunks === chunks.length && init.body.upload.chunkSize === CHUNK);

    const st0 = await alice.get(`/api/uploads/${uploadId}`);
    ok('初始状态所有分片都缺', st0.body.missing.length === chunks.length && st0.body.receivedBytes === 0);

    // 乱序上传：先传最后一片和第 0 片
    const order = [chunks.length - 1, 0];
    for (const idx of order) {
      const r = await rawPut(`${BASE}/api/uploads/${uploadId}/chunk?index=${idx}`, chunks[idx], {
        'content-type': 'application/octet-stream', 'x-chunk-sha256': sha(chunks[idx]),
        authorization: `Bearer ${alice.token}`,
      });
      ok(`分片 ${idx} 上传成功`, r.status === 200 && r.body.received.includes(idx));
    }

    const dup = await rawPut(`${BASE}/api/uploads/${uploadId}/chunk?index=0`, chunks[0], {
      'content-type': 'application/octet-stream', 'x-chunk-sha256': sha(chunks[0]),
      authorization: `Bearer ${alice.token}`,
    });
    ok('重复上传同一片是幂等的', dup.status === 200 && dup.body.duplicate === true);

    const badHash = await rawPut(`${BASE}/api/uploads/${uploadId}/chunk?index=1`, chunks[1], {
      'content-type': 'application/octet-stream', 'x-chunk-sha256': 'deadbeef'.repeat(8),
      authorization: `Bearer ${alice.token}`,
    });
    ok('分片 sha256 不符会被拒绝', badHash.status === 400 && badHash.body.error.code === 'chunk_hash_mismatch');

    const badIndex = await rawPut(`${BASE}/api/uploads/${uploadId}/chunk?index=999`, chunks[0], {
      'content-type': 'application/octet-stream', authorization: `Bearer ${alice.token}`,
    });
    ok('越界分片被拒绝', badIndex.status === 400);

    const stolen = await rawPut(`${BASE}/api/uploads/${uploadId}/chunk?index=1`, chunks[1], {
      'content-type': 'application/octet-stream', authorization: `Bearer ${bob.token}`,
    });
    ok('别人不能往我的任务里塞分片', stolen.status === 403);

    // 断点续传：重新 init 同样内容应拿回同一个任务和已收分片
    const resume = await alice.post('/api/uploads/init', {
      name: '大图.png', size: payload.length, mime: 'image/png', sha256: sha(payload), chunkSize: CHUNK,
    });
    ok('相同内容 init 会续传', resume.body.resumed === true && resume.body.upload.uploadId === uploadId);
    ok('续传知道哪些片已经传过', resume.body.upload.received.length === 2);

    const premature = await alice.post(`/api/uploads/${uploadId}/complete`, {});
    ok('分片不齐时 complete 返回 409', premature.status === 409 && Array.isArray(premature.body.error.details?.missing));

    for (let idx = 1; idx < chunks.length - 1; idx++) {
      const r = await rawPut(`${BASE}/api/uploads/${uploadId}/chunk?index=${idx}`, chunks[idx], {
        'content-type': 'application/octet-stream', 'x-chunk-sha256': sha(chunks[idx]),
        authorization: `Bearer ${alice.token}`,
      });
      if (r.status !== 200) throw new Error(`分片 ${idx} 上传失败: ${JSON.stringify(r.body)}`);
    }

    const done = await alice.post(`/api/uploads/${uploadId}/complete`, {});
    ok('全部分片到齐后合并成功', done.status === 201 && !!done.body.id, JSON.stringify(done.body).slice(0, 160));
    ok('合并后的文件类型按魔数识别', done.body.mime === 'image/png', done.body.mime);
    ok('合并后的文件大小一致', done.body.size === payload.length);
    ok('attachment 带 sha256', done.body.sha256 === sha(payload));

    const download = await fetch(`${BASE}${done.body.url}`);
    const got = Buffer.from(await download.arrayBuffer());
    ok('下载回来的字节与上传一致', got.length === payload.length && sha(got) === sha(payload));

    // 秒传
    const again = await alice.post('/api/uploads/init', {
      name: '大图副本.png', size: payload.length, mime: 'image/png', sha256: sha(payload),
    });
    ok('同样内容再次上传直接秒传', again.body.instant === true && again.body.attachment.id === done.body.id);

    const fresh = await alice.post('/api/uploads/init', {
      name: '大图.png', size: payload.length, mime: 'image/png', sha256: sha(payload), freshAttachment: true,
    });
    ok('聊天重复上传分配独立附件或回退分片上传', fresh.body.instant
      ? fresh.body.attachment.id !== done.body.id && sha(Buffer.from(await (await fetch(BASE + fresh.body.attachment.url)).arrayBuffer())) === sha(payload)
      : !!fresh.body.upload?.uploadId);

    // 安全检查
    const fakeImage = Buffer.from('这不是图片，只是一段文字'.repeat(200));
    const initFake = await alice.post('/api/uploads/init', {
      name: 'x.png', size: fakeImage.length, mime: 'image/png', sha256: sha(fakeImage), chunkSize: CHUNK,
    });
    const fid = initFake.body.upload.uploadId;
    for (let i = 0; i < initFake.body.upload.totalChunks; i++) {
      const part = fakeImage.subarray(i * CHUNK, (i + 1) * CHUNK);
      await rawPut(`${BASE}/api/uploads/${fid}/chunk?index=${i}`, part, {
        'content-type': 'application/octet-stream', authorization: `Bearer ${alice.token}`,
      });
    }
    const mismatch = await alice.post(`/api/uploads/${fid}/complete`, {});
    ok('伪装成 PNG 的文本被拦下', mismatch.status === 400 && mismatch.body.error.code === 'unsafe_file', JSON.stringify(mismatch.body).slice(0, 120));

    async function tryUpload(name, mime, buf) {
      const i2 = await alice.post('/api/uploads/init', { name, size: buf.length, mime, sha256: sha(buf), chunkSize: CHUNK });
      const id = i2.body.upload.uploadId;
      for (let i = 0; i < i2.body.upload.totalChunks; i++) {
        await rawPut(`${BASE}/api/uploads/${id}/chunk?index=${i}`, buf.subarray(i * CHUNK, (i + 1) * CHUNK), {
          'content-type': 'application/octet-stream', authorization: `Bearer ${alice.token}`,
        });
      }
      return alice.post(`/api/uploads/${id}/complete`, {});
    }

    const docxMacro = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('word/vbaProject.bin'.padEnd(2000, 'A'))]);
    const macro = await tryUpload('报价单.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', docxMacro);
    ok('带宏的 docx 被拒绝', macro.status === 400 && (macro.body.error.details?.threats || []).includes('office_macro'), JSON.stringify(macro.body).slice(0, 120));

    const pdfJs = Buffer.from('%PDF-1.7\n1 0 obj << /JavaScript (app.alert(1)) >> endobj\n'.padEnd(4000, ' '));
    const pdf = await tryUpload('合同.pdf', 'application/pdf', pdfJs);
    ok('PDF 里的 JavaScript 被拒绝', pdf.status === 400 && (pdf.body.error.details?.threats || []).includes('pdf_javascript'));

    const html = Buffer.from('<!DOCTYPE html><html><body><script>alert(1)</script></body></html>'.padEnd(2000, ' '));
    const htmlRes = await tryUpload('index.html', 'text/html', html);
    ok('HTML 文件被拒绝', htmlRes.status === 400);

    const elf = Buffer.concat([Buffer.from('\x7fELF\x02\x01\x01'), Buffer.alloc(4000, 0)]);
    const elfRes = await tryUpload('payload.bin', 'application/octet-stream', elf);
    ok('可执行文件被拒绝', elfRes.status === 400);

    const plain = Buffer.from('这是一份普通文本说明\n'.repeat(100));
    const txt = await tryUpload('说明.txt', 'text/plain', plain);
    ok('普通文本可以上传', txt.status === 201 && txt.body.mime === 'text/plain', JSON.stringify(txt.body).slice(0, 100));

    // 缩略图
    const thumb = await rawPut(`${BASE}/api/attachments/${done.body.id}/thumb`, png, {
      'content-type': 'image/png', authorization: `Bearer ${alice.token}`,
    });
    ok('可以给图片补缩略图', thumb.status === 200 && thumb.body.thumbUrl === `/api/files/${done.body.id}/thumb`);
    const thumbGet = await fetch(`${BASE}/api/files/${done.body.id}/thumb`);
    ok('缩略图能访问且是图片', thumbGet.status === 200 && thumbGet.headers.get('content-type') === 'image/png');
    const thumbSteal = await rawPut(`${BASE}/api/attachments/${done.body.id}/thumb`, png, {
      'content-type': 'image/png', authorization: `Bearer ${bob.token}`,
    });
    ok('别人不能给我的附件加缩略图', thumbSteal.status === 403);
    const notImage = await rawPut(`${BASE}/api/attachments/${done.body.id}/thumb`, Buffer.from('nope'), {
      'content-type': 'image/png', authorization: `Bearer ${alice.token}`,
    });
    ok('非图片缩略图被拒绝', notImage.status === 400);

    // 取消上传
    const toAbort = await alice.post('/api/uploads/init', { name: '取消.bin', size: 200000, mime: 'application/octet-stream' });
    const aid = toAbort.body.upload.uploadId;
    const aborted = await alice.del(`/api/uploads/${aid}`);
    ok('可以取消上传', aborted.status === 200);
    ok('取消后任务不存在', (await alice.get(`/api/uploads/${aid}`)).status === 404);

    // 超过上限
    const tooBig = await alice.post('/api/uploads/init', { name: 'huge.bin', size: 5 * 1024 * 1024, mime: 'application/octet-stream' });
    ok('超过单文件上限被拒绝', tooBig.status === 413);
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
  if (failed === 0) console.log(`\x1b[32m上传测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
