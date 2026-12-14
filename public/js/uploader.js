/* 客户端分片上传：大文件切片 + 每片校验 + 断点续传 + 秒传 + 取消；
   顺带在本地生成图片/视频缩略图，省得服务器装图形库。 */
import { api, getToken } from './api.js';

const SMALL_FILE = 256 * 1024;      // 小于这个直接走单次上传
const CHUNK = 512 * 1024;

export async function sha256Hex(buffer) {
  if (!globalThis.crypto?.subtle) return null;
  try {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch { return null; }
}

function authHeaders(extra = {}) {
  const token = getToken();
  return token ? { ...extra, Authorization: `Bearer ${token}` } : extra;
}

async function putChunk(uploadId, index, part, hash, signal) {
  const res = await fetch(`/api/uploads/${uploadId}/chunk?index=${index}`, {
    method: 'PUT',
    headers: authHeaders({ 'Content-Type': 'application/octet-stream', 'X-Chunk-Sha256': hash || '' }),
    body: part,
    signal,
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data?.error?.message || `分片 ${index} 上传失败`);
  }
  return res.json();
}

/** 生成缩略图：图片缩到最长边 320，视频抓第一帧 */
export function makeThumbnail(file, signal) {
  return new Promise((resolve) => {
    const isImage = /^image\//.test(file.type) && file.type !== 'image/svg+xml';
    const isVideo = /^video\//.test(file.type);
    if (!isImage && !isVideo) return resolve(null);
    if (typeof document === 'undefined' || !document.createElement) return resolve(null);
    const url = URL.createObjectURL(file);
    const stop = () => done(null);
    const timeout = setTimeout(stop, 5000);
    const done = (blob) => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', stop);
      URL.revokeObjectURL(url);
      resolve(blob);
    };
    signal?.addEventListener('abort', stop, { once: true });

    if (isImage) {
      const img = new Image();
      img.onload = () => {
        try {
          const scale = Math.min(1, 320 / Math.max(img.width, img.height));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.width * scale));
          canvas.height = Math.max(1, Math.round(img.height * scale));
          canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
          canvas.toBlob((blob) => done(blob), file.type === 'image/jpeg' ? 'image/jpeg' : 'image/webp', 0.8);
        } catch { done(null); }
      };
      img.onerror = () => done(null);
      img.src = url;
      return;
    }

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.onloadeddata = () => { try { video.currentTime = Math.min(0.2, video.duration || 0.2); } catch { /* ignore */ } };
    video.onseeked = () => {
      try {
        const canvas = document.createElement('canvas');
        const scale = Math.min(1, 320 / Math.max(video.videoWidth || 1, video.videoHeight || 1));
        canvas.width = Math.max(1, Math.round((video.videoWidth || 320) * scale));
        canvas.height = Math.max(1, Math.round((video.videoHeight || 180) * scale));
        canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((blob) => done(blob), 'image/jpeg', 0.75);
      } catch { done(null); }
    };
    video.onerror = () => done(null);
    video.src = url;
  });
}

async function uploadThumbnail(attachmentId, file, signal) {
  try {
    if (signal?.aborted) return null;
    const blob = await makeThumbnail(file, signal);
    if (!blob) return null;
    const res = await fetch(`/api/attachments/${attachmentId}/thumb`, {
      method: 'PUT',
      headers: authHeaders({ 'Content-Type': blob.type || 'image/jpeg' }),
      body: blob, signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.thumbUrl || null;
  } catch { return null; }
}

/**
 * 上传一个文件，返回 attachment。
 * onProgress(ratio, extra) 里 extra 会带 phase（hashing/uploading/merging）与分片进度。
 */
export async function uploadFile(file, { onProgress = () => {}, signal } = {}) {
  onProgress(0, { phase: 'hashing' });

  if (file.size <= SMALL_FILE) {
    const att = await api.upload(file, (p) => onProgress(p, { phase: 'uploading' }), signal);
    const thumbUrl = await uploadThumbnail(att.id, file, signal);
    if (thumbUrl) att.thumbUrl = thumbUrl;
    return att;
  }

  const buffer = await file.arrayBuffer();
  const hash = await sha256Hex(buffer);
  const init = await api.post('/api/uploads/init', {
    name: file.name,
    size: file.size,
    mime: file.type || 'application/octet-stream',
    sha256: hash,
    chunkSize: CHUNK,
    freshAttachment: true,
  }, { signal });

  if (init.instant) {
    onProgress(1, { phase: 'done', instant: true });
    const att = init.attachment;
    if (!att.thumbUrl) att.thumbUrl = await uploadThumbnail(att.id, file, signal);
    return att;
  }

  const upload = init.upload;
  const received = new Set(upload.received || []);
  const total = upload.totalChunks;

  for (let i = 0; i < total; i++) {
    if (signal?.aborted) {
      // 主动取消：告诉服务端扔掉这个任务
      api.del(`/api/uploads/${upload.uploadId}`).catch(() => {});
      throw new DOMException('上传已取消', 'AbortError');
    }
    if (received.has(i)) {
      onProgress(Math.min(0.98, received.size / total), { phase: 'uploading', chunk: i, total, resumed: true });
      continue;
    }
    const start = i * upload.chunkSize;
    const part = buffer.slice(start, Math.min(buffer.length, start + upload.chunkSize));
    const partHash = await sha256Hex(part);
    await putChunk(upload.uploadId, i, part, partHash, signal);
    received.add(i);
    onProgress(Math.min(0.98, received.size / total), { phase: 'uploading', chunk: i, total });
  }

  onProgress(0.99, { phase: 'merging' });
  const att = await api.post(`/api/uploads/${upload.uploadId}/complete`, {}, { signal });
  const thumbUrl = await uploadThumbnail(att.id, file, signal);
  if (thumbUrl) att.thumbUrl = thumbUrl;
  onProgress(1, { phase: 'done' });
  return att;
}
