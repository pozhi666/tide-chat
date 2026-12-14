'use strict';
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const config = require('./config');
// 恢复必须在 db 打开之前跑完：data 目录被清空时从备份归档里把库和密钥搬回来
const backup = require('./backup');
const restoreInfo = backup.restoreIfNeeded();
const { HttpError, json, readJson, serveStatic, parseUrl, clientIp } = require('./http');
const api = require('./api');
const auth = require('./auth');
const repo = require('./repo');
const bots = require('./bots');
const { Hub } = require('./ws-hub');
const cluster = require('./cluster');
const metrics = require('./metrics');
const logger = require('./logger');
const { seed } = require('./schema-seed');
const rl = require('./ratelimit');
const archive = require('./archive');
const totp = require('./totp');
const webauthn = require('./webauthn');
const scheduled = require('./scheduled');

const startedAt = Date.now();
const seedResult = seed();

const server = http.createServer(async (req, res) => {
  const started = process.hrtime.bigint();
  const url = parseUrl(req);
  const ip = clientIp(req);

  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    metrics.inc('http_requests_total', 'HTTP 请求总数', { method: req.method, status: res.statusCode });
    metrics.observe('http_request_duration_seconds', 'HTTP 请求耗时（秒）', ms / 1000, { method: req.method });
    // 邀请码即邀请权限，不把它写到应用访问日志中。
    const logPath = url.pathname.replace(/^(\/api\/invites\/|\/join\/)[^/]+/, '$1[redacted]');
    logger.request({
      method: req.method, path: logPath, status: res.statusCode,
      ms: Number(ms.toFixed(1)), ip, uid: (req.__uid || null),
    });
  });

  // 基础安全响应头
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self)');

  try {
    // CORS：仅允许同源与本地开发
    const origin = req.headers.origin;
    if (origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    // 实例间通信（不走公网限流，但要校验共享密钥）
    if (url.pathname.startsWith('/internal/')) {
      const secret = req.headers['x-tide-internal'];
      if (!config.internalSecret || secret !== config.internalSecret) {
        return json(res, 403, { error: { code: 'forbidden', message: '内部接口' } });
      }
      const body = await readJson(req, 512 * 1024).catch(() => ({}));
      if (url.pathname === '/internal/event') hub.handleClusterEvent(body);
      else if (url.pathname === '/internal/heartbeat') cluster.acceptHeartbeat(body.from, body.ids || []);
      else return json(res, 404, { error: { code: 'not_found', message: '内部接口' } });
      return json(res, 200, { ok: true });
    }

    // Prometheus 指标：默认公开，配 METRICS_TOKEN 后需要带 ?token=
    if (url.pathname === '/metrics') {
      const token = config.metricsToken;
      const given = url.searchParams.get('token') || req.headers['x-metrics-token'] || '';
      if (token && given !== token) {
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('unauthorized\n');
      }
      const body = metrics.renderText();
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
      return res.end(body);
    }

    // 全局 API 限流
    if (url.pathname.startsWith('/api/')) {
      const r = rl.check('api', ip);
      if (!r.ok) {
        return json(res, 429, { error: { code: 'rate_limited', message: '请求过于频繁' } }, { 'Retry-After': Math.ceil(r.retryAfterMs / 1000) });
      }
    }

    const ctx = {
      req, res, url, ip,
      user: auth.authenticate(req),
      sessionId: null,
    };
    if (ctx.user) {
      ctx.sessionId = ctx.user.session_id || null;
      req.__uid = ctx.user.id;
    }

    if (url.pathname.startsWith('/api/')) {
      const handled = await api.handle(ctx);
      if (!handled) throw new HttpError(404, '接口不存在', 'not_found');
      return;
    }

    // 静态资源
    if (serveStatic(req, res, config.publicDir, url.pathname)) return;

    // SPA 回退：/join/:code 等前端路由
    if (req.method === 'GET' && !path.extname(url.pathname)) {
      if (serveStatic(req, res, config.publicDir, '/index.html')) return;
    }

    throw new HttpError(404, '页面不存在', 'not_found');
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status >= 500) {
      console.error('[http]', req.method, url.pathname, err);
    }
    const payload = {
      error: {
        code: err.code || (status >= 500 ? 'internal' : 'error'),
        message: status >= 500 ? '服务器内部错误' : err.message,
      },
    };
    if (err.details) payload.error.details = err.details;
    if (!res.headersSent) {
      if (status === 413) res.setHeader('Connection', 'close');
      if (status === 429 && err.retryAfterMs) res.setHeader('Retry-After', String(Math.max(1, Math.ceil(err.retryAfterMs / 1000))));
      json(res, status, payload);
    }
    else try { res.end(); } catch { /* ignore */ }
  } finally {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    if (ms > 500) console.warn(`[slow] ${req.method} ${url.pathname} ${ms.toFixed(0)}ms`);
  }
});

const hub = new Hub(server);

// 多实例：对端在线人数变化时刷新本机客户端的在线统计，并启动心跳快照
cluster.setChangeHandler(() => {
  hub.broadcastGlobal({ type: 'presence:count', count: hub.onlineCount() });
});
cluster.startHeartbeat(() => hub.localOnlineUserIds());
api.setHub(hub);

// 定时消失：启动先补扫一次（进程重启后按 expire_at <= now 追回漏掉的到期消息），再周期清扫
const burnTick = () => {
  try {
    const burned = repo.sweepBurns();
    for (const b of burned) {
      hub.publishMessageRemoval('message:burned', b.roomId, b.messageId, b.threadRoot);
    }
  } catch (e) { console.warn('[burn] 定时消失清扫失败：', e.message); }
};
burnTick();
setInterval(burnTick, 15000).unref();

// 命令处理需要在消息落库后广播，这里包一层给 API 与 WS 共用
const originalCreate = repo.createMessage;
function tryCommand(room, user, body) {
  if (typeof body !== 'string' || !body.startsWith('/')) return null;
  try {
    return bots.handleCommand(room, user, body);
  } catch (e) {
    console.error('[command]', e);
    return null;
  }
}
repo.tryCommand = tryCommand;

server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[${signal}] 正在关闭……`);
  try { backup.flush(signal); } catch (e) { console.error('[backup]', e.message); }
  try { hub.close(); } catch { /* ignore */ }
  server.close(() => {
    console.log('[exit] 已安全关闭');
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (err) => console.error('[uncaught]', err));
process.on('unhandledRejection', (err) => console.error('[unhandled]', err));

backup.start();

server.listen(config.port, config.host, () => {
  const addr = server.address();
  const shown = config.host === '0.0.0.0' ? 'localhost' : config.host;
  if (restoreInfo && restoreInfo.restored) {
    console.log(`[backup] 已从 ${path.basename(restoreInfo.from)} 恢复：用户 ${restoreInfo.users}、消息 ${restoreInfo.messages}`);
  }
  console.log('');
  console.log('  ┌─────────────────────────────────────────────┐');
  console.log('  │   Tide 聊天室 v' + config.version + '                       │');
  console.log('  └─────────────────────────────────────────────┘');
  console.log(`  地址     http://${shown}:${addr.port}`);
  console.log(`  数据库   ${config.dbPath}`);
  console.log(`  上传目录 ${config.uploadDir}`);
  if (seedResult.rooms) console.log(`  已初始化 ${seedResult.rooms} 个系统房间`);
  if (config.archive.enabled) {
    archive.startScheduler(logger);
    console.log(`  归档策略 超过 ${config.archive.afterDays} 天的消息每 ${config.archive.intervalMinutes} 分钟归档一次`);
  }
  if (config.audit.retentionDays > 0) {
    const sweep = () => {
      try {
        const before = Date.now() - config.audit.retentionDays * 86400000;
        const n = repo.purgeAudit(before);
        if (n) logger.info('审计日志已清理', { deleted: n, before });
      } catch (e) { logger.warn('审计清理失败', { error: e.message }); }
    };
    setTimeout(sweep, 60000).unref();
    setInterval(sweep, 6 * 3600 * 1000).unref();
    console.log(`  审计保留 ${config.audit.retentionDays} 天，每 6 小时清理一次`);
  }
  const sweepChallenges = () => {
    try {
      const n = totp.cleanupExpired() + webauthn.cleanupExpired() + scheduled.cleanup();
      if (n) logger.info('登录挑战已清理', { deleted: n });
    } catch (e) { logger.warn('登录挑战清理失败', { error: e.message }); }
  };
  setTimeout(sweepChallenges, 60000).unref();
  setInterval(sweepChallenges, 3600 * 1000).unref();
  if (config.scheduled.enabled) {
    scheduled.startScheduler({
      onSent: (row, message) => {
        try {
          const hydrated = repo.hydrateMessages([message], row.user_id)[0];
          hub.broadcastRoom(row.room_id, { type: 'message:new', message: hydrated, roomId: row.room_id });
          hub.sendToUser(row.user_id, { type: 'scheduled:update', roomId: row.room_id, action: 'sent', scheduledId: row.id, messageId: message.id });
        } catch (e) { console.warn('[scheduled] 广播失败：', e.message); }
      },
      onFailed: (row, error) => {
        try { hub.sendToUser(row.user_id, { type: 'scheduled:update', roomId: row.room_id, action: 'failed', scheduledId: row.id, error }); } catch { /* ignore */ }
      },
    });
    console.log(`  定时消息 每 ${Math.round(config.scheduled.tickMs / 1000)} 秒检查一次，单房间最多 ${config.scheduled.maxPerRoom} 条`);
  }
  console.log('');
});

module.exports = { server, hub };
