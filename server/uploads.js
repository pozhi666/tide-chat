'use strict';
/* 分片上传：init → 逐片 PUT → complete。支持断点续传（查缺失分片）、秒传（同 sha256 秒回）、
   分片级校验（每片自带 sha256）、完成前统一做魔数与危险内容扫描。 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('./config');
const { all, get, run } = require('./db');
const U = require('./util');
const { HttpError } = require('./http');
const filecheck = require('./filecheck');

const MIN_CHUNK = 64 * 1024;
const MAX_CHUNK = 8 * 1024 * 1024;
const DEFAULT_CHUNK = 512 * 1024;

function tmpDir(uploadId) {
  return path.join(config.uploadDir, 'tmp', uploadId);
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function publicUpload(row) {
  const chunks = all('SELECT idx, size, sha256 FROM upload_chunks WHERE upload_id = ? ORDER BY idx', row.id);
  return {
    uploadId: row.id,
    filename: row.filename,
    mime: row.mime,
    size: row.size,
    chunkSize: row.chunk_size,
    totalChunks: row.total_chunks,
    received: chunks.map((c) => c.idx),
    receivedBytes: chunks.reduce((n, c) => n + c.size, 0),
    status: row.status,
    attachmentId: row.attachment_id || null,
    createdAt: row.created_at,
  };
}

// 原文件只读。不同存储路径可独立清理，不支持硬链接的文件系统走正常分片上传。
function duplicateAttachment(source) {
  const id = U.shortId(20);
  const stored = id + path.extname(source.stored_name);
  const target = path.join(config.uploadDir, stored);
  try {
    fs.linkSync(path.join(config.uploadDir, source.stored_name), target);
  } catch { return null; }
  try {
    run(
      'INSERT INTO attachments (id, user_id, filename, stored_name, mime, size, created_at, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id, source.user_id, source.filename, stored, source.mime, source.size, Date.now(), source.sha256
    );
  } catch (err) {
    fs.rmSync(target, { force: true });
    throw err;
  }
  return get('SELECT * FROM attachments WHERE id = ?', id);
}

function init(user, body) {
  const name = String(body.name || '').slice(0, 200) || '未命名文件';
  const size = Number(body.size);
  const mime = String(body.mime || '').slice(0, 120);
  const hash = body.sha256 ? String(body.sha256).toLowerCase() : null;
  if (!Number.isFinite(size) || size <= 0) throw new HttpError(400, '文件大小不正确', 'bad_size');
  if (size > config.maxUpload) throw new HttpError(413, `文件超过 ${Math.round(config.maxUpload / 1048576)}MB 上限`, 'too_large');
  if (hash && !/^[a-f0-9]{64}$/.test(hash)) throw new HttpError(400, 'sha256 格式不正确', 'bad_hash');

  // 聊天中重复选择同一文件也要有独立 ID，避免新消息抢占旧附件。
  if (hash) {
    const existing = get('SELECT * FROM attachments WHERE user_id = ? AND sha256 = ? AND size = ? ORDER BY created_at DESC LIMIT 1', user.id, hash, size);
    if (existing && fs.existsSync(path.join(config.uploadDir, existing.stored_name))) {
      if (body.freshAttachment !== true) return { instant: true, attachment: attachmentOut(existing) };
      if (existing.filename === name && existing.mime === mime) {
        const copy = duplicateAttachment(existing);
        if (copy) return { instant: true, attachment: attachmentOut(copy) };
      }
    }
  }

  // 断点续传：同一个用户、同内容、同大小的待传任务直接复用
  const pending = hash
    ? get("SELECT * FROM uploads WHERE user_id = ? AND sha256 = ? AND size = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1", user.id, hash, size)
    : null;
  if (pending) return { instant: false, resumed: true, upload: publicUpload(pending) };

  let chunkSize = Number(body.chunkSize) || DEFAULT_CHUNK;
  if (!Number.isFinite(chunkSize) || chunkSize < MIN_CHUNK) chunkSize = DEFAULT_CHUNK;
  if (chunkSize > MAX_CHUNK) chunkSize = MAX_CHUNK;
  const totalChunks = Math.max(1, Math.ceil(size / chunkSize));

  const id = U.shortId(18);
  fs.mkdirSync(tmpDir(id), { recursive: true });
  const now = Date.now();
  run(
    `INSERT INTO uploads (id, user_id, filename, mime, size, chunk_size, total_chunks, sha256, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    id, user.id, name, mime, size, chunkSize, totalChunks, hash, now, now
  );
  return { instant: false, upload: publicUpload(get('SELECT * FROM uploads WHERE id = ?', id)) };
}

function own(user, uploadId) {
  const row = get('SELECT * FROM uploads WHERE id = ?', String(uploadId));
  if (!row) throw new HttpError(404, '上传任务不存在', 'no_upload');
  if (row.user_id !== user.id) throw new HttpError(403, '不能操作别人的上传任务', 'forbidden');
  if (row.status === 'complete') throw new HttpError(409, '这个上传已经完成', 'already_complete');
  return row;
}

function putChunk(user, uploadId, index, buf, chunkHash) {
  const row = own(user, uploadId);
  const idx = Number(index);
  if (!Number.isInteger(idx) || idx < 0 || idx >= row.total_chunks) {
    throw new HttpError(400, '分片序号越界', 'bad_chunk_index');
  }
  if (!buf || !buf.length) throw new HttpError(400, '分片内容为空', 'empty_chunk');
  const isLast = idx === row.total_chunks - 1;
  const expectedMax = isLast ? row.size - idx * row.chunk_size : row.chunk_size;
  if (buf.length > expectedMax) throw new HttpError(413, '分片比声明的更大', 'chunk_too_large');

  const digest = sha256(buf);
  if (chunkHash && String(chunkHash).toLowerCase() !== digest) {
    throw new HttpError(400, '分片校验失败（sha256 不匹配）', 'chunk_hash_mismatch');
  }

  const dir = tmpDir(row.id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${idx}.part`);
  // 已经传过同一片就直接返回成功，允许重试
  const existing = get('SELECT * FROM upload_chunks WHERE upload_id = ? AND idx = ?', row.id, idx);
  if (existing && existing.sha256 === digest && fs.existsSync(file)) {
    return { ok: true, duplicate: true, ...publicUpload(row) };
  }

  fs.writeFileSync(file, buf);
  run(
    `INSERT INTO upload_chunks (upload_id, idx, size, sha256) VALUES (?, ?, ?, ?)
     ON CONFLICT(upload_id, idx) DO UPDATE SET size = excluded.size, sha256 = excluded.sha256`,
    row.id, idx, buf.length, digest
  );
  run('UPDATE uploads SET updated_at = ? WHERE id = ?', Date.now(), row.id);
  return { ok: true, ...publicUpload(get('SELECT * FROM uploads WHERE id = ?', row.id)) };
}

function status(user, uploadId) {
  const row = get('SELECT * FROM uploads WHERE id = ?', String(uploadId));
  if (!row) throw new HttpError(404, '上传任务不存在', 'no_upload');
  if (row.user_id !== user.id) throw new HttpError(403, '不能查看别人的上传任务', 'forbidden');
  const info = publicUpload(row);
  const received = new Set(info.received);
  info.missing = Array.from({ length: row.total_chunks }, (_, i) => i).filter((i) => !received.has(i));
  return info;
}

function complete(user, uploadId, body = {}) {
  const row = own(user, uploadId);
  const info = status(user, row.id);
  if (info.missing.length) {
    const err = new HttpError(409, `还有 ${info.missing.length} 个分片没传`, 'incomplete');
    err.details = { missing: info.missing.slice(0, 50) };
    throw err;
  }

  const dir = tmpDir(row.id);
  const buffers = [];
  for (let i = 0; i < row.total_chunks; i++) {
    const file = path.join(dir, `${i}.part`);
    if (!fs.existsSync(file)) throw new HttpError(409, `第 ${i} 个分片文件丢失，请重传`, 'missing_chunk_file');
    buffers.push(fs.readFileSync(file));
  }
  const data = Buffer.concat(buffers);
  if (data.length !== row.size) {
    throw new HttpError(400, `合并后大小 ${data.length} 与声明的 ${row.size} 不一致`, 'size_mismatch');
  }
  const digest = sha256(data);
  if (row.sha256 && row.sha256 !== digest) {
    throw new HttpError(400, '整文件校验失败，请重新上传', 'file_hash_mismatch');
  }

  const verdict = filecheck.inspect(data, {
    filename: row.filename,
    declaredMime: body.mime || row.mime,
  });
  if (!verdict.ok) {
    cleanup(row.id);
    run("UPDATE uploads SET status = 'rejected', updated_at = ? WHERE id = ?", Date.now(), row.id);
    const err = new HttpError(400, `文件未通过安全检查：${verdict.reason}`, 'unsafe_file');
    err.details = { threats: verdict.threats };
    throw err;
  }

  const id = row.id;
  const ext = path.extname(row.filename).slice(0, 12).replace(/[^.a-zA-Z0-9]/g, '');
  const storedName = `${id}${ext}`;
  const dest = path.join(config.uploadDir, storedName);
  fs.writeFileSync(dest, data, { mode: 0o644 });
  const now = Date.now();
  const attachmentId = U.shortId(20);
  run(
    `INSERT INTO attachments (id, user_id, filename, stored_name, mime, size, created_at, sha256)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    attachmentId, user.id, row.filename.slice(0, 200), storedName, verdict.detectedMime, data.length, now, digest
  );
  run("UPDATE uploads SET status = 'complete', attachment_id = ?, updated_at = ? WHERE id = ?", attachmentId, now, id);
  cleanup(id);
  fs.rmSync(path.join(config.uploadDir, 'tmp', id), { recursive: true, force: true });

  return attachmentOut(get('SELECT * FROM attachments WHERE id = ?', attachmentId));
}

function cleanup(uploadId) {
  for (const file of all('SELECT idx FROM upload_chunks WHERE upload_id = ?', uploadId)) {
    fs.rmSync(path.join(tmpDir(uploadId), `${file.idx}.part`), { force: true });
  }
}

function abort(user, uploadId) {
  const row = get('SELECT * FROM uploads WHERE id = ?', String(uploadId));
  if (!row) throw new HttpError(404, '上传任务不存在', 'no_upload');
  if (row.user_id !== user.id) throw new HttpError(403, '不能取消别人的上传任务', 'forbidden');
  fs.rmSync(tmpDir(row.id), { recursive: true, force: true });
  run('DELETE FROM upload_chunks WHERE upload_id = ?', row.id);
  run('DELETE FROM uploads WHERE id = ?', row.id);
  return { ok: true };
}

/** 清理超过 24 小时没动静的待传任务 */
function sweepStale(maxAgeMs = 24 * 3600 * 1000) {
  const rows = all("SELECT id FROM uploads WHERE status = 'pending' AND updated_at < ?", Date.now() - maxAgeMs);
  for (const r of rows) {
    fs.rmSync(tmpDir(r.id), { recursive: true, force: true });
    run('DELETE FROM upload_chunks WHERE upload_id = ?', r.id);
    run('DELETE FROM uploads WHERE id = ?', r.id);
  }
  return rows.length;
}

function attachmentOut(att) {
  return {
    id: att.id,
    filename: att.filename,
    mime: att.mime,
    size: att.size,
    url: `/api/files/${att.id}`,
    thumbUrl: att.thumb_name ? `/api/files/${att.id}/thumb` : null,
    sha256: att.sha256 || null,
  };
}

module.exports = { init, putChunk, status, complete, abort, sweepStale, attachmentOut, sha256, MIN_CHUNK, MAX_CHUNK, DEFAULT_CHUNK };
