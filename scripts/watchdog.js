'use strict';
/* 轻量看门狗：只盯 /api/health 与监听端口，坏了就把 node 重新拉起来。
   它自己是一个独立进程，不碰 server 里的归档与备份定时器。 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const INTERVAL_SEC = Math.max(5, Number(process.env.WATCHDOG_INTERVAL_SEC || 30));
const MAX_FAILS = Math.max(1, Number(process.env.WATCHDOG_FAILS || 2));
const LOG_DIR = process.env.LOG_DIR || path.join(ROOT, 'logs');
const LOG_FILE = process.env.WATCHDOG_LOG || path.join(LOG_DIR, 'watchdog.log');
const SERVER_LOG = path.join(LOG_DIR, 'server.log');

fs.mkdirSync(LOG_DIR, { recursive: true });
const state = { fails: 0, restarts: 0, startedAt: Date.now(), lastOkAt: 0, lastReason: null };

function log(msg, fields = {}) {
  const line = JSON.stringify({ at: new Date().toISOString(), msg, ...fields });
  console.log(line);
  try { fs.appendFileSync(LOG_FILE, `${line}\n`); } catch { /* ignore */ }
}

function httpHealth(timeout = 4000) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/api/health', timeout }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        try {
          const data = JSON.parse(body || '{}');
          resolve(data.ok === true ? { ok: true, data } : { ok: false, error: `health 返回 ok=${data.ok}` });
        } catch (e) { resolve({ ok: false, error: `健康检查返回不是 JSON：${e.message}` }); }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
  });
}

function portOpen(timeout = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: PORT });
    const done = (v) => { socket.destroy(); resolve(v); };
    socket.setTimeout(timeout);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function portPid() {
  try {
    const out = execFileSync('ss', ['-ltnp'], { encoding: 'utf8', timeout: 4000 });
    const line = out.split('\n').find((l) => l.includes(`:${PORT} `));
    const m = line && line.match(/pid=(\d+)/);
    return m ? Number(m[1]) : null;
  } catch { return null; }
}

function startServer(reason) {
  log('重启分支：拉起 node server/index.js', { reason, port: PORT });
  const out = fs.openSync(SERVER_LOG, 'a');
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', out, out],
    env: { ...process.env, PORT: String(PORT), HOST },
  });
  child.unref();
  state.restarts += 1;
  state.lastReason = reason;
  log('重启分支：已派生子进程', { pid: child.pid, restarts: state.restarts });
  return child.pid;
}

async function stopStale(reason) {
  const pid = portPid();
  if (!pid || pid === process.pid) {
    log('重启分支：端口上没有残留进程，直接重启', { reason });
    return;
  }
  log('重启分支：先停掉占着端口的旧进程', { pid, reason });
  try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 300));
    if (!(await portOpen(500))) return;
  }
  try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 500));
}

async function tick() {
  const health = await httpHealth();
  if (health.ok) {
    if (state.fails > 0) log('恢复分支：健康检查恢复正常', { failsCleared: state.fails });
    state.fails = 0;
    state.lastOkAt = Date.now();
    return;
  }
  const open = await portOpen();
  state.fails += 1;
  log('异常分支：健康检查失败', { fails: state.fails, portOpen: open, error: health.error });
  if (state.fails < MAX_FAILS) return;
  await stopStale(`health=${health.error}; portOpen=${open}`);
  startServer(`health=${health.error}; portOpen=${open}`);
  state.fails = 0;
  // 给新进程一点时间，下一轮再判定
  await new Promise((r) => setTimeout(r, 2000));
}

function main() {
  log('启动', { port: PORT, intervalSec: INTERVAL_SEC, maxFails: MAX_FAILS, root: ROOT });
  const timer = setInterval(tick, INTERVAL_SEC * 1000);
  tick();
  const bye = (signal) => {
    clearInterval(timer);
    log('退出', { signal, restarts: state.restarts, uptimeSec: Math.round((Date.now() - state.startedAt) / 1000) });
    process.exit(0);
  };
  process.on('SIGTERM', () => bye('SIGTERM'));
  process.on('SIGINT', () => bye('SIGINT'));
  process.on('uncaughtException', (e) => log('看门狗自身异常', { error: e.message }));
}

if (require.main === module) main();
module.exports = { tick, httpHealth, portOpen, state, log };
