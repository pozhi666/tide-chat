'use strict';
/* 前端 SFU 客户端单测：把 public/js/sfu.js 与 call.js 用 esbuild 打成 CJS，
   对着一个按契约应答的本地 WebSocket 假媒体服务器跑。覆盖连接、发布、离开、
   超时、被拒、断线、以及 CallManager 在 SFU 失败时回退到 mesh。 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execSync } = require('node:child_process');
const { WebSocketServer } = require('ws');

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-sfu-client-'));
function bundle(entry, name) {
  const out = path.join(TMP, `${name}.cjs`);
  execSync(`npx esbuild ${entry} --bundle --format=cjs --outfile=${out} --log-level=error`, { cwd: path.resolve(__dirname, '..'), stdio: 'pipe' });
  return require(out);
}

/** 假媒体服务器：按 docs/sfu.md 的契约应答，mode 控制异常分支 */
function startFakeSfu(port) {
  const wss = new WebSocketServer({ port, host: '127.0.0.1' });
  const log = [];
  let mode = 'ok';
  let seq = 0;
  wss.on('connection', (ws, req) => {
    log.push({ event: 'connection', url: req.url });
    ws.on('message', (raw) => {
      let msg = null;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      log.push({ event: 'message', msg });
      if (mode === 'reject') {
        ws.send(JSON.stringify({ type: 'error', code: 'sfu_unauthorized', message: 'token 无效' }));
        return ws.close();
      }
      if (mode === 'hang') return; // 什么都不回，等客户端超时
      if (msg.type === 'join') {
        ws.send(JSON.stringify({
          type: 'joined',
          room: msg.room,
          participants: [
            { id: 'u1', name: '甲' },
            { id: 'u2', name: '乙' },
          ],
        }));
      } else if (msg.type === 'publish') {
        seq += 1;
        ws.send(JSON.stringify({ type: 'published', id: `track-${seq}`, kind: msg.kind }));
      } else if (msg.type === 'unpublish') {
        ws.send(JSON.stringify({ type: 'unpublished', id: msg.id }));
      } else if (msg.type === 'leave') {
        ws.send(JSON.stringify({ type: 'left' }));
        ws.close();
      }
    });
  });
  return new Promise((resolve) => wss.on('listening', () => resolve({ wss, log, setMode: (m) => { mode = m; } })));
}

class ClientWebSocket {
  constructor(url) {
    this.ws = new WebSocket(url);
    this._listeners = { open: [], message: [], close: [], error: [] };
    this.ws.addEventListener('open', () => this._fire('open', {}));
    this.ws.addEventListener('message', (ev) => this._fire('message', { data: ev.data }));
    this.ws.addEventListener('close', () => this._fire('close', {}));
    this.ws.addEventListener('error', () => this._fire('error', {}));
  }
  get readyState() { return this.ws.readyState; }
  _fire(type, ev) { for (const fn of this._listeners[type] || []) fn(ev); }
  addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); }
  send(data) { this.ws.send(data); }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}
const { WebSocket } = require('ws');

async function main() {
  console.log('\n\x1b[1m前端 SFU 客户端（假媒体服务器）\x1b[0m');
  const { SfuClient, SfuError } = bundle('public/js/sfu.js', 'sfu');
  const { CallManager } = bundle('public/js/call.js', 'call');
  const fake = await startFakeSfu(3964);
  const url = 'ws://127.0.0.1:3964';

  const events = [];
  const client = new SfuClient({ url, token: 'tok-abc', room: 'tide-7', WebSocketImpl: ClientWebSocket, onEvent: (e) => events.push(e) });
  ok('初始状态是 idle', client.state === 'idle');
  const joined = await client.connect();
  ok('连上后状态是 connected', client.state === 'connected', client.state);
  ok('joined 带回参与者', joined.participants.length === 2 && joined.room === 'tide-7', JSON.stringify(joined).slice(0, 120));
  ok('连接 URL 带 room 与 token', /room=tide-7/.test(fake.log[0].url) && /token=tok-abc/.test(fake.log[0].url), fake.log[0].url);
  const pub = await client.publish('video');
  ok('发布视频拿到 track id', pub.id === 'track-1' && pub.kind === 'video', JSON.stringify(pub));
  const audio = await client.publish('audio');
  ok('再发布音频拿到第二个 id', audio.id === 'track-2', JSON.stringify(audio));
  ok('状态变化会通知外面', events.some((e) => e.type === 'state' && e.state === 'connected'));
  await client.leave();
  await new Promise((r) => setTimeout(r, 150));
  ok('离开后状态是 closed', client.state === 'closed', client.state);
  ok('离开消息发到了服务器', fake.log.some((l) => l.msg && l.msg.type === 'leave'));

  fake.setMode('reject');
  const denied = new SfuClient({ url, token: 'bad', room: 'tide-7', WebSocketImpl: ClientWebSocket });
  const err = await denied.connect().catch((e) => e);
  ok('被拒绝时抛 sfu_unauthorized', err instanceof SfuError && err.code === 'sfu_unauthorized', err && err.code);

  fake.setMode('hang');
  const slow = new SfuClient({ url, token: 'tok', room: 'tide-7', WebSocketImpl: ClientWebSocket, timeoutMs: 300 });
  const started = Date.now();
  const terr = await slow.connect().catch((e) => e);
  ok('服务器不回 joined 时按超时失败', terr.code === 'sfu_timeout' && Date.now() - started < 2000, `${terr.code} ${Date.now() - started}ms`);

  let badUrl = null;
  try { new SfuClient({ url: '', token: 'x' }); } catch (e) { badUrl = e; }
  ok('没有地址时构造就报错', badUrl && badUrl.code === 'sfu_no_url', badUrl && badUrl.code);
  let badToken = null;
  try { new SfuClient({ url: 'ws://x', token: '' }); } catch (e) { badToken = e; }
  ok('没有凭证时构造就报错', badToken && badToken.code === 'sfu_no_token', badToken && badToken.code);

  console.log('\n\x1b[1mCallManager 的 SFU 分支与回退\x1b[0m');
  const sent = [];
  const socket = { send: (type, payload) => sent.push({ type, payload }) };
  const updates = [];
  const sfuOk = new CallManager({
    socket,
    onUpdate: (snap) => updates.push(snap),
    sfuFactory: () => ({
      connect: async () => ({ participants: [{ id: 'u1' }] }),
      publish: async () => ({ id: 't1' }),
      close: () => {},
    }),
  });
  await sfuOk.onJoined({ callId: 'c1', roomId: 5, self: 1, participants: [], transport: { id: 'sfu', name: 'SFU' }, sfu: { token: 't', url: 'ws://x', room: 'tide-5' } });
  ok('SFU 模式下 mode 是 sfu', sfuOk.mode === 'sfu' && sfuOk.transport.id === 'sfu');
  ok('SFU 模式下不再给对端发 offer', sent.filter((s) => s.type === 'call:offer').length === 0);
  const snap = updates[updates.length - 1];
  ok('快照里带 transport 供界面显示', snap && snap.transport && snap.transport.id === 'sfu', JSON.stringify(snap && snap.transport));

  const sfuFail = new CallManager({
    socket,
    onUpdate: (s2) => updates.push(s2),
    sfuFactory: () => ({ connect: async () => { throw new Error('连不上'); }, publish: async () => null, close: () => {} }),
  });
  await sfuFail.onJoined({ callId: 'c2', roomId: 6, self: 1, participants: [], transport: { id: 'sfu' }, sfu: { token: 't', url: 'ws://x', room: 'tide-6' } });
  ok('SFU 连不上时回退到 mesh', sfuFail.mode === 'mesh');
  ok('回退会告诉界面（phase=fallback）', updates.some((u) => u.phase === 'fallback'));

  fake.setMode('ok');
  fake.wss.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${'─'.repeat(48)}`);
  if (failed === 0) console.log(`\x1b[32m前端 SFU 客户端测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
