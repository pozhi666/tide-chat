'use strict';
const zlib = require('node:zlib');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.png.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
};

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code || 'error';
  }
}

const COMPRESSIBLE_TYPE = /^(?:text\/|application\/(?:json|javascript|xml|manifest)|image\/svg)/i;

function pickEncoding(req) {
  const ae = String((req && req.headers && req.headers['accept-encoding']) || '');
  if (/\bbr\b/.test(ae)) return 'br';
  if (/\bgzip\b/.test(ae)) return 'gzip';
  return null;
}

function compressBuffer(buf, encoding) {
  try {
    if (encoding === 'br') {
      return zlib.brotliCompressSync(buf, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length },
      });
    }
    if (encoding === 'gzip') return zlib.gzipSync(buf, { level: 6 });
  } catch { /* 压缩失败就发原文 */ }
  return null;
}

function send(res, status, body, headers = {}) {
  if (res.writableEnded) return;
  let buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''));
  const out = { ...headers };

  // 文本类响应超过 1KB 就压一下，前端资源总量能有 4~6 倍收益
  const type = out['Content-Type'] || '';
  if (res.req && buf.length >= 1024 && !out['Content-Encoding'] && COMPRESSIBLE_TYPE.test(type)) {
    const encoding = pickEncoding(res.req);
    if (encoding) {
      const packed = compressBuffer(buf, encoding);
      if (packed && packed.length < buf.length) {
        buf = packed;
        out['Content-Encoding'] = encoding;
        out.Vary = out.Vary ? `${out.Vary}, Accept-Encoding` : 'Accept-Encoding';
      }
    }
  }

  res.writeHead(status, {
    'Content-Length': buf.length,
    'X-Content-Type-Options': 'nosniff',
    ...out,
  });
  res.end(buf);
}

function json(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  send(res, status, body, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    let overflow = false;
    const tooLarge = () => new HttpError(413, '请求体过大', 'payload_too_large');

    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (!overflow && size > limit) {
        overflow = true;
        chunks.length = 0;
        // 已经承诺要拒绝，但继续把剩余字节读完，客户端才能正常收到 413
      }
      if (overflow) {
        if (size > limit + 8 * 1024 * 1024) {
          done = true;
          req.destroy();
          reject(tooLarge());
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      if (overflow) reject(tooLarge());
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => { if (!done) { done = true; reject(err); } });
    req.on('aborted', () => { if (!done) { done = true; reject(new HttpError(400, '请求被中断', 'aborted')); } });
  });
}

async function readJson(req, limit = 1024 * 1024) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    if (parsed === null || typeof parsed !== 'object') {
      throw new HttpError(400, '请求体必须是 JSON 对象', 'bad_json');
    }
    return parsed;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, 'JSON 解析失败', 'bad_json');
  }
}

/** 解析 multipart/form-data，仅保留单个文件与若干文本字段 */
function parseMultipart(req, opts = {}) {
  const maxSize = opts.maxSize || 25 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const ctype = req.headers['content-type'] || '';
    const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ctype);
    if (!/^multipart\/form-data/i.test(ctype) || !m) {
      return reject(new HttpError(400, '需要 multipart/form-data', 'bad_content_type'));
    }
    const boundary = Buffer.from('--' + (m[1] || m[2]));
    const chunks = [];
    let size = 0;
    let done = false;
    let overflow = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (!overflow && size > maxSize + 64 * 1024) {
        overflow = true;
        chunks.length = 0;
      }
      if (overflow) {
        if (size > maxSize + 8 * 1024 * 1024) {
          done = true;
          req.destroy();
          reject(new HttpError(413, '文件过大', 'too_large'));
        }
        return;
      }
      chunks.push(c);
    });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
    req.on('end', () => {
      if (done) return;
      done = true;
      if (overflow) return reject(new HttpError(413, '文件过大', 'too_large'));
      try {
        resolve(parseMultipartBuffer(Buffer.concat(chunks), boundary));
      } catch (e) { reject(e); }
    });
  });
}

function parseMultipartBuffer(buf, boundaryBuf) {
  const fields = {};
  const files = [];
  // 补上前导 CRLF，让首个分隔符也能匹配
  const body = Buffer.concat([Buffer.from('\r\n'), buf]);
  const marker = Buffer.concat([Buffer.from('\r\n'), boundaryBuf]);
  let pos = 0;

  while (true) {
    const start = body.indexOf(marker, pos);
    if (start === -1) break;
    const afterMarker = start + marker.length;
    // 结束分隔符 "--boundary--"
    if (body[afterMarker] === 0x2d && body[afterMarker + 1] === 0x2d) break;

    const headerEnd = body.indexOf('\r\n\r\n', afterMarker);
    if (headerEnd === -1) break;
    const headerText = body.subarray(afterMarker, headerEnd).toString('utf8');
    const dataStart = headerEnd + 4;
    const next = body.indexOf(marker, dataStart);
    if (next === -1) break;
    const data = body.subarray(dataStart, next);
    pos = next;

    const nameMatch = /name="([^"]*)"/i.exec(headerText);
    if (!nameMatch) continue;
    const name = nameMatch[1];
    const fileMatch = /filename="([^"]*)"/i.exec(headerText);
    const typeMatch = /content-type:\s*([^\r\n]+)/i.exec(headerText);

    if (fileMatch) {
      if (fileMatch[1]) {
        files.push({
          field: name,
          filename: path.basename(fileMatch[1]).slice(0, 200),
          mime: (typeMatch ? typeMatch[1] : 'application/octet-stream').trim(),
          data,
        });
      }
    } else {
      fields[name] = data.toString('utf8');
    }
  }
  return { fields, files };
}

class Router {
  constructor() {
    this.routes = [];
  }
  add(method, pattern, handler) {
    const keys = [];
    const regex = new RegExp(
      '^' + pattern.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_, k) => {
        keys.push(k);
        return '([^/]+)';
      }).replace(/\*/g, '.*') + '/?$'
    );
    this.routes.push({ method, regex, keys, handler });
    return this;
  }
  get(p, h) { return this.add('GET', p, h); }
  post(p, h) { return this.add('POST', p, h); }
  patch(p, h) { return this.add('PATCH', p, h); }
  put(p, h) { return this.add('PUT', p, h); }
  delete(p, h) { return this.add('DELETE', p, h); }

  match(method, pathname) {
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.regex.exec(pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      const params = {};
      r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
      return { handler: r.handler, params };
    }
    return pathMatched ? { methodNotAllowed: true } : null;
  }
}

/** 静态文件服务，带扩展名白名单与目录穿越防护 */
const staticCache = new Map();

function cachedCompressed(full, stat, encoding) {
  const key = `${full}|${encoding}`;
  const hit = staticCache.get(key);
  if (hit && hit.mtime === stat.mtimeMs) return hit.body;
  try {
    const raw = fs.readFileSync(full);
    const body = compressBuffer(raw, encoding);
    if (!body) return null;
    if (staticCache.size > 120) staticCache.clear();
    staticCache.set(key, { mtime: stat.mtimeMs, body });
    return body;
  } catch {
    return null;
  }
}

function serveStatic(req, res, rootDir, pathname, opts = {}) {
  let rel = decodeURIComponent(pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const full = path.join(rootDir, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!full.startsWith(rootDir)) return false;
  let stat;
  try { stat = fs.statSync(full); } catch { return false; }
  if (!stat.isFile()) return false;

  const ext = path.extname(full).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
  const cacheControl = opts.cache === false ? 'no-cache' : (ext === '.html' ? 'no-cache' : 'public, max-age=300');

  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl });
    res.end();
    return true;
  }

  const headers = {
    'Content-Type': type,
    'Content-Length': stat.size,
    'Cache-Control': cacheControl,
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
  };
  if (opts.headers) Object.assign(headers, opts.headers);

  if (req.method === 'HEAD') {
    res.writeHead(200, headers);
    res.end();
    return true;
  }

  // 静态资源：按 mtime 缓存压缩结果，避免每次请求都重新压
  if (COMPRESSIBLE_TYPE.test(type) && stat.size >= 1024) {
    const encoding = pickEncoding(req);
    if (encoding) {
      const packed = cachedCompressed(full, stat, encoding);
      if (packed) {
        res.writeHead(200, {
          ...headers,
          'Content-Encoding': encoding,
          'Content-Length': packed.length,
          Vary: 'Accept-Encoding',
        });
        res.end(packed);
        return true;
      }
    }
  }

  res.writeHead(200, headers);
  fs.createReadStream(full).pipe(res);
  return true;
}

function clientIp(req) {
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function parseUrl(req) {
  return new URL(req.url, 'http://localhost');
}

module.exports = {
  HttpError, send, json, readBody, readJson, parseMultipart, Router,
  serveStatic, clientIp, parseUrl, MIME,
};
