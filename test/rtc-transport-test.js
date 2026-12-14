'use strict';
/** 通话传输层抽象：mesh 元信息、SFU 占位行为、人数上限拦截、/api/rtc-config 下发 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const ws = require('ws');
const { Client } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-rtc-'));
const PORT = Number(process.env.RTC_PORT || 3959);
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}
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
function connect(token) {
  return new Promise((resolve, reject) => {
    const sock = new ws(`ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(token)}`);
    const queue = [];
    const waiters = [];
    sock.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      const idx = waiters.findIndex((w) => w.pred(msg));
      if (idx >= 0) { const w = waiters.splice(idx, 1)[0]; clearTimeout(w.timer); w.resolve(msg); }
      else queue.push(msg);
    });
    sock.on('open', () => resolve({
      sock,
      send: (type, payload = {}) => sock.send(JSON.stringify({ type, ...payload })),
      next: (pred = () => true, ms = 4000) => new Promise((res, rej) => {
        const hit = queue.findIndex(pred);
        if (hit >= 0) return res(queue.splice(hit, 1)[0]);
        const w = { pred, resolve: res };
        w.timer = setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); rej(new Error('等待消息超时')); }, ms);
        waiters.push(w);
      }),
      close: () => sock.close(),
    }));
    sock.on('error', reject);
  });
}

async function main() {
  console.log('\n\x1b[1m通话传输层与人数上限\x1b[0m');

  // 纯模块部分（不启服务）
  const transport = require(path.join(ROOT, 'server/rtc-transport.js'));
  const list = transport.list();
  ok('至少注册了两种传输层', list.length >= 2, JSON.stringify(list.map((t) => t.id)));
  ok('mesh 实现报告不碰媒体', list.find((t) => t.id === 'mesh')?.serverMedia === false);
  ok('SFU 占位实现报告需要服务端媒体', list.find((t) => t.id === 'sfu')?.serverMedia === true);
  ok('默认用的是 mesh', transport.current().id === 'mesh');

  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DB_PATH: path.join(TMP, 'r.db'),
      UPLOAD_DIR: path.join(TMP, 'up'), SECRET: 'rtc-secret', CALL_MAX_PARTICIPANTS: '2',
      RATE_API_LIMIT: '100000', ARCHIVE_AFTER_DAYS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });

  const sockets = [];
  try {
    await waitHealth();
    const a = new Client(BASE);
    await a.register('rtc_a', 'pass1234', '通话甲');
    const b = new Client(BASE);
    await b.register('rtc_b', 'pass1234', '通话乙');
    const c = new Client(BASE);
    await c.register('rtc_c', 'pass1234', '通话丙');

    const cfg = await a.get('/api/rtc-config');
    ok('rtc-config 下发人数上限', cfg.body.maxParticipants === 2, String(cfg.body.maxParticipants));
    ok('rtc-config 下发当前传输层', cfg.body.transport && cfg.body.transport.id === 'mesh', JSON.stringify(cfg.body.transport));
    ok('rtc-config 列出可选传输层', Array.isArray(cfg.body.transports) && cfg.body.transports.some((t) => t.id === 'sfu'));
    ok('rtc-config 仍然带屏幕共享标记', cfg.body.screenShare === true);

    const room = (await a.post('/api/rooms', { name: '通话上限测试' })).body.room;
    for (const cl of [b, c]) await cl.post(`/api/rooms/${room.id}/join`, {});

    const sa = await connect(a.token); sockets.push(sa);
    const sb = await connect(b.token); sockets.push(sb);
    const sc = await connect(c.token); sockets.push(sc);
    await sa.next((m) => m.type === 'ready');
    await sb.next((m) => m.type === 'ready');
    await sc.next((m) => m.type === 'ready');

    sa.send('call:join', { roomId: room.id, media: 'audio' });
    const joined = await sa.next((m) => m.type === 'call:joined');
    ok('第一个人加入成功', joined.callId && joined.participants.length === 1, JSON.stringify(joined).slice(0, 100));
    ok('call:joined 带传输层信息', joined.transport && joined.transport.id === 'mesh', JSON.stringify(joined.transport));
    const state1 = await sb.next((m) => m.type === 'call:state');
    ok('房间其他人收到通话状态', state1.roomId === room.id && state1.participants.length === 1);
    ok('状态里也带传输层', state1.transport && state1.transport.maxParticipants === 2, JSON.stringify(state1.transport));

    sb.send('call:join', { roomId: room.id, media: 'audio' });
    await sb.next((m) => m.type === 'call:joined');

    sc.send('call:join', { roomId: room.id, media: 'audio' });
    const full = await sc.next((m) => m.type === 'error');
    ok('第三个人被人数上限拦住', full.code === 'call_full', JSON.stringify(full));
    ok('错误里说明了上限人数', /2/.test(full.message || ''), full.message);
  } finally {
    for (const s of sockets) { try { s.close(); } catch { /* ignore */ } }
    await new Promise((resolve) => {
      proc.once('exit', resolve);
      proc.kill('SIGTERM');
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
      setTimeout(resolve, 2500);
    });
    fs.rmSync(TMP, { recursive: true, force: true });
    if (failed) console.log(log.slice(-1200));
  }

  console.log(`\n${'─'.repeat(48)}`);
  if (failed === 0) console.log(`\x1b[32m传输层测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
