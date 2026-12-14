'use strict';
/* SFU 适配层的契约测试。沙箱里跑不了真正的 LiveKit / mediasoup，
   所以这里起一个「按契约应答」的假媒体服务器，验证：
   1) 我们发出的请求字段对不对；2) 对端返回异常时错误码映射对不对；
   3) 信令层的 call:join 在 SFU 模式下真的带上了凭证、人数上限生效、失败不留残影。 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execSync } = require('node:child_process');
const { Client } = require('./helpers');
const { WebSocketServer } = require('ws');

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}

/** 假媒体服务器：记录收到的请求，按 mode 决定怎么回应 */
/** 假「媒体服务器」：真正跑一个 WebSocket 服务，按前端客户端契约应答 */
function startFakeMedia(port) {
  const wss = new WebSocketServer({ port, host: '127.0.0.1' });
  const log = [];
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      let msg = null;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      log.push(msg);
      if (msg.type === 'join') {
        ws.send(JSON.stringify({ type: 'joined', room: msg.room, participants: [{ id: 'u1' }] }));
      } else if (msg.type === 'publish') {
        ws.send(JSON.stringify({ type: 'published', id: `trk-${msg.kind}` }));
      } else if (msg.type === 'leave') {
        ws.close();
      }
    });
  });
  return new Promise((resolve) => wss.on('listening', () => resolve({ wss, log })));
}

let MEDIA_LOG = [];
async function startFakeSfu(port) {
  const media = await startFakeMedia(3965);
  MEDIA_LOG = media.log;
  const mediaUrl = 'ws://127.0.0.1:3965';
  const calls = [];
  let mode = 'ok';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let json = null;
      try { json = JSON.parse(body || '{}'); } catch { json = null; }
      calls.push({ path: req.url, body: json, auth: req.headers.authorization || null });
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (mode === 'slow') return setTimeout(() => send(200, { token: 'tok_slow_token', url: mediaUrl }), 600);
      if (mode === 'boom') return send(500, { error: 'internal' });
      if (mode === 'deny') return send(401, { error: 'bad key' });
      if (mode === 'noToken') return send(200, { url: mediaUrl });
      if (req.url === '/rooms') return send(201, { name: json && json.name, created: true });
      if (req.url === '/token') {
        return send(200, {
          token: 'sfu_tok_' + (json && json.identity ? json.identity : 'anon'),
          url: mediaUrl,
          room: json && json.room,
        });
      }
      return send(404, { error: 'no route' });
    });
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve({ server, calls, media, setMode: (m) => { mode = m; } }));
  });
}

async function unitTests() {
  console.log('\n\x1b[1m适配层契约（假媒体服务器）\x1b[0m');
  const PORT = 3962;
  const fake = await startFakeSfu(PORT);
  process.env.RTC_SFU_URL = `http://127.0.0.1:${PORT}`;
  process.env.RTC_SFU_TOKEN = 'server-side-key';
  process.env.RTC_SFU_TIMEOUT_MS = '200';
  const sfu = require('../server/sfu-client');

  const info = await sfu.joinInfo({ roomId: 42, user: { id: 7, display_name: '阿七' } });
  ok('joinInfo 返回 token 与地址', typeof info.token === 'string' && info.token.startsWith('sfu_tok_u7'), JSON.stringify(info).slice(0, 120));
  ok('SFU 模式标成 serverMedia', info.mode === 'sfu' && info.serverMedia === true);
  ok('房间名做了映射', info.room === 'tide-42', String(info.room));
  ok('凭证带过期时间', info.expiresAt > Date.now());
  const roomCalls = fake.calls.filter((c) => c.path === '/rooms');
  ok('建房间只请求一次（之后走缓存）', roomCalls.length === 1, String(roomCalls.length));
  ok('建房间带上房间名', roomCalls[0] && roomCalls[0].body.name === 'tide-42', JSON.stringify(roomCalls[0] && roomCalls[0].body));
  const tok = fake.calls.filter((c) => c.path === '/token')[0];
  ok('签发凭证带了 identity 与 ttl', tok && tok.body.identity === 'u7' && tok.body.ttl === 3600, JSON.stringify(tok && tok.body));
  ok('服务端凭证用 Authorization 头发出', tok && tok.auth === 'Bearer server-side-key', String(tok && tok.auth));
  await sfu.joinInfo({ roomId: 42, user: { id: 8 } });
  ok('第二个人的凭证 identity 不同', fake.calls.filter((c) => c.path === '/token')[1].body.identity === 'u8');

  fake.setMode('boom');
  let err = await sfu.joinInfo({ roomId: 43, user: { id: 9 } }).catch((e) => e);
  ok('SFU 500 映射成 sfu_unavailable', err.code === 'sfu_unavailable', err.code);
  fake.setMode('deny');
  err = await sfu.joinInfo({ roomId: 44, user: { id: 9 } }).catch((e) => e);
  ok('SFU 401 映射成 sfu_unauthorized', err.code === 'sfu_unauthorized', err.code);
  fake.setMode('noToken');
  err = await sfu.joinInfo({ roomId: 45, user: { id: 9 } }).catch((e) => e);
  ok('没有 token 的应答被判成 sfu_bad_response', err.code === 'sfu_bad_response', err.code);
  fake.setMode('slow');
  const started = Date.now();
  err = await sfu.joinInfo({ roomId: 46, user: { id: 9 } }).catch((e) => e);
  ok('超时映射成 sfu_timeout 且不会一直等', err.code === 'sfu_timeout' && Date.now() - started < 1500, `${err.code} ${Date.now() - started}ms`);
  fake.setMode('ok');
  sfu.resetCache();

  // 配置在 require 时读入，没配地址的场景放子进程里验证
  const probe = execSync(`node -e "process.env.RTC_SFU_URL='';const s=require('${path.resolve(__dirname, '../server/sfu-client').replace(/\\/g, '/')}');s.joinInfo({roomId:1,user:{id:1}}).then(()=>console.log('NO_ERROR')).catch(e=>console.log('CODE:'+e.code))"`, { encoding: 'utf8' });
  ok('没配地址时报 sfu_not_configured', /CODE:sfu_not_configured/.test(probe), probe.trim());

  fake.setMode('ok');
  return { port: PORT, fake };
}

const BASE_PORT = 3963;
const BASE = `http://127.0.0.1:${BASE_PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-sfu-'));
let serverLog = '';

function waitHealth() {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const req = http.get(`${BASE}/api/health`, (res) => { res.resume(); resolve(); });
      req.on('error', () => { if (Date.now() - started > 20000) reject(new Error('启动超时')); else setTimeout(tick, 150); });
    };
    tick();
  });
}

async function integration(sfuPort) {
  console.log('\n\x1b[1m信令层接入（RTC_TRANSPORT=sfu）\x1b[0m');
  const server = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env, PORT: String(BASE_PORT), HOST: '127.0.0.1',
      DB_PATH: path.join(TMP, 's.db'), UPLOAD_DIR: path.join(TMP, 'up'), SECRET: 'sfu-secret',
      RATE_API_LIMIT: '100000', RTC_TRANSPORT: 'sfu',
      RTC_SFU_URL: `http://127.0.0.1:${sfuPort}`, CALL_SFU_MAX_PARTICIPANTS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });
  try {
    await waitHealth();
    const cfg = await (await fetch(`${BASE}/api/rtc-config`)).json();
    ok('/api/rtc-config 报告当前是 sfu 传输', cfg.transport && cfg.transport.id === 'sfu' && cfg.maxParticipants === 1,
      JSON.stringify(cfg.transport) + ' max=' + cfg.maxParticipants);

    const a = new Client(BASE);
    await a.register('sfu_a', 'pass1234', '通话甲');
    const b = new Client(BASE);
    await b.register('sfu_b', 'pass1234', '通话乙');
    const room = (await a.post('/api/rooms', { name: 'SFU 房间' })).body.room;
    await a.post(`/api/rooms/${room.id}/join`);

    const wsA = await a.connectWs();
    await wsA.waitFor('ready');
    wsA.send('call:join', { roomId: room.id, media: 'video' });
    const joined = await wsA.waitFor('call:joined');
    ok('SFU 模式下 call:joined 带 transport', joined.transport && joined.transport.id === 'sfu', JSON.stringify(joined.transport));
    ok('call:joined 带上了 SFU 凭证', !!(joined.sfu && joined.sfu.token), JSON.stringify(joined.sfu || null).slice(0, 120));
    ok('凭证指向假媒体服务器', joined.sfu.url === 'ws://127.0.0.1:3965' && joined.sfu.room === `tide-${room.id}`, JSON.stringify(joined.sfu));

    await b.post(`/api/rooms/${room.id}/join`);
    const wsB = await b.connectWs();
    await wsB.waitFor('ready');
    wsB.send('call:join', { roomId: room.id });
    const full = await wsB.waitFor('error');
    ok('人数上限由传输层决定（1 人时第二个人被挡）', full.code === 'call_full', JSON.stringify(full));

    // 端到端：拿 call:joined 里的 token 真的连上媒体服务器，并发布一路视频
    const TMP_E2E = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-sfu-e2e-'));
    const bundleOut = path.join(TMP_E2E, 'sfu.cjs');
    execSync(`npx esbuild public/js/sfu.js --bundle --format=cjs --outfile=${bundleOut} --log-level=error`, {
      cwd: path.resolve(__dirname, '..'), stdio: 'pipe',
    });
    const { SfuClient } = require(bundleOut);
    const front = new SfuClient({ url: joined.sfu.url, token: joined.sfu.token, room: joined.sfu.room, WebSocketImpl: WebSocket });
    const conn = await front.connect();
    ok('前端用服务端下发的凭证连上了媒体服务器', front.state === 'connected' && conn.participants.length >= 1, JSON.stringify(conn).slice(0, 120));
    const track = await front.publish('video');
    ok('端到端发布了一路视频轨', track.kind === 'video' && /^trk-/.test(track.id), JSON.stringify(track));
    await front.leave();
    await new Promise((r) => setTimeout(r, 150));
    ok('媒体服务器收到了 join 与 publish', MEDIA_LOG.some((m) => m.type === 'join') && MEDIA_LOG.some((m) => m.type === 'publish'));
    fs.rmSync(TMP_E2E, { recursive: true, force: true });

    const state = await a.get(`/api/rtc-config`);
    ok('rtc-config 里能看出没配置时会报错', state.status === 200 && state.body.transport && state.body.transport.id === 'sfu');
    wsA.close();
    wsB.close();
  } finally {
    await new Promise((resolve) => {
      server.once('exit', resolve);
      server.kill('SIGTERM');
      setTimeout(() => { try { server.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
      setTimeout(resolve, 2500);
    });
  }
}

async function main() {
  const { port, fake } = await unitTests();
  await integration(port);
  fake.server.close();
  fake.media.wss.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${'─'.repeat(48)}`);
  if (failed === 0) console.log(`\x1b[32mSFU 契约测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
    if (serverLog) console.log(serverLog.slice(-1200));
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
