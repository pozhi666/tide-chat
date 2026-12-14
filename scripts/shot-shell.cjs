'use strict';
/**
 * 1.28.0 前端壳重构 —— 真实 Chromium 核验截图。
 * 用法：node scripts/shot-shell.cjs
 * 输出：/tmp/tide128/ 下 PNG（1440 浅色 / 1440 深色 / 390 移动端；另拍频道、相册、话题串各一组）。
 * 仅本地核验用，不参与运行时依赖。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.SHOT_PORT || 3999);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide128-data-'));
const OUT = process.env.SHOT_OUT || '/tmp/tide128';
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, p, token, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const CRC_TABLE = (() => {
  const t = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const t = Buffer.from(type);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}
const PALETTE = [[51, 144, 236], [46, 139, 128], [217, 119, 87], [120, 113, 208]];
function solidPng([r, g, b], size = 160) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.concat(Array.from({ length: size }, () => {
    const s = Buffer.alloc(1 + size * 3);
    s[0] = 0;
    for (let x = 0; x < size; x += 1) { s[1 + x * 3] = r; s[2 + x * 3] = g; s[3 + x * 3] = b; }
    return s;
  }));
  const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([SIG, pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}
async function upload(token, label, i) {
  const fd = new FormData();
  fd.append('file', new Blob([solidPng(PALETTE[i % PALETTE.length])], { type: 'image/png' }), `${label}.png`);
  const res = await fetch(`${BASE}/api/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd });
  return res.json();
}

async function waitHealth() {
  for (let i = 0; i < 150; i += 1) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return; } catch { /* retry */ }
    await sleep(100);
  }
  throw new Error('服务没起来');
}

let child = null;
(async () => {
  child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: TMP, DB_PATH: path.join(TMP, 't.db'),
      SECRET: 'shot-shell-secret-123456789', BACKUP_ENABLED: '0', LOG_REQUESTS: 'false', TEST_HOOKS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(d));
  await waitHealth();

  const alice = await api('POST', '/api/auth/register', null, { username: 'shot_s1', password: 'test1234', displayName: '阿澈' });
  const bob = await api('POST', '/api/auth/register', null, { username: 'shot_s2', password: 'test1234', displayName: '小北' });

  const group = (await api('POST', '/api/rooms', alice.body.token, { name: '产品讨论群', topic: '版本节奏与设计细节' })).body.room;
  await api('POST', `/api/rooms/${group.id}/join`, bob.body.token, {});
  const m1 = (await api('POST', `/api/rooms/${group.id}/messages`, alice.body.token, { body: '这一版先把输入区和成员栏收干净。' })).body.message;
  await api('POST', `/api/rooms/${group.id}/messages`, bob.body.token, { body: '头像改成低饱和之后，列表里确实安静不少。', replyTo: m1.id, threadRoot: m1.id });
  await api('POST', `/api/rooms/${group.id}/messages`, alice.body.token, { body: '连续几条同人消息间距压到 2px，换人留 12px。' });
  const pics = [];
  for (let i = 0; i < 2; i += 1) pics.push(await upload(alice.body.token, `sh-${i}`, i));
  await api('POST', `/api/rooms/${group.id}/messages`, alice.body.token, { body: '', kind: 'file', attachmentIds: pics.map((x) => x.id) });

  const channel = (await api('POST', '/api/rooms', alice.body.token, {
    name: 'Tide 更新频道', topic: '版本上线通知', kind: 'channel',
  })).body.room;
  await api('POST', `/api/rooms/${channel.id}/messages`, alice.body.token, { body: '1.28.0 前端壳重构完成：成员栏改为覆盖式侧滑。' });
  await api('POST', `/api/rooms/${channel.id}/messages`, alice.body.token, { body: '顶栏只留搜索、通话、更多三个高频动作。' });

  const browser = await puppeteer.launch({
    executablePath: '/usr/local/bin/chromium', headless: 'new', protocolTimeout: 60000,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  async function loginAs(token, theme, roomId, width = 1440, height = 900) {
    const ctx = await browser.createBrowserContext();
    const p = await ctx.newPage();
    await p.setViewport({ width, height, deviceScaleFactor: 2 });
    await p.goto(BASE, { waitUntil: 'networkidle0' });
    await p.evaluate((t) => localStorage.setItem('tide.token', t), token);
    await p.evaluate((t) => localStorage.setItem('tide.theme', t), theme);
    await p.evaluate((id) => { location.hash = `#/room/${id}`; }, roomId);
    await p.reload({ waitUntil: 'networkidle0' });
    await p.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    await p.bringToFront();
    await sleep(350);
    return p;
  }

  // 1. 1440 浅色：群聊主壳
  const pageLight = await loginAs(alice.body.token, 'light', group.id);
  const topbarCount = await pageLight.evaluate(() =>
    document.querySelectorAll('.topbar-actions > .icon-btn:not(.topbar-extra)').length);
  console.log('顶栏可见动作数：', topbarCount);
  await pageLight.screenshot({ path: `${OUT}/01-shell-light-1440.png` });

  // 2. 1440 深色：群聊主壳
  const pageDark = await loginAs(alice.body.token, 'dark', group.id);
  await pageDark.screenshot({ path: `${OUT}/02-shell-dark-1440.png` });
  await pageDark.close();

  // 3. 390×844 移动端：群聊
  const pageMobile = await loginAs(alice.body.token, 'light', group.id, 390, 844);
  await pageMobile.screenshot({ path: `${OUT}/03-shell-mobile-390.png` });
  await pageMobile.close();

  // 4. 频道场景
  const pageChannel = await loginAs(alice.body.token, 'light', channel.id);
  await sleep(200);
  await pageChannel.screenshot({ path: `${OUT}/04-channel-light-1440.png` });

  // 5. 相册场景：回到群聊，确认两图相册网格未退化
  const albumOk = await pageChannel.evaluate((id) => {
    location.hash = `#/room/${id}`;
  }, group.id);
  await pageChannel.reload({ waitUntil: 'networkidle0' });
  await sleep(300);
  const albumCount = await pageChannel.evaluate(() => document.querySelectorAll('.album-grid img, .album-cell img').length);
  console.log('相册图片数：', albumCount);
  await pageChannel.screenshot({ path: `${OUT}/05-album-light-1440.png` });

  // 6. 话题串场景：从「更多 → 话题列表」打开回复线程
  await pageChannel.evaluate(() => document.querySelector('#btn-room-menu')?.click());
  await sleep(300);
  await pageChannel.evaluate(() => {
    const row = [...document.querySelectorAll('.menu-row')].find((r) => r.textContent.includes('话题列表'));
    if (row) row.click();
  });
  await sleep(400);
  await pageChannel.evaluate(() => {
    const card = document.querySelector('.thread-row');
    if (card) card.click();
  });
  await sleep(400);
  await pageChannel.screenshot({ path: `${OUT}/06-thread-light-1440.png` });

  await pageChannel.close();
  await pageLight.close();
  await browser.close();
  console.log('shots ->', OUT);
})().catch((e) => {
  console.error(e);
  if (child) child.kill('SIGTERM');
  process.exit(1);
}).finally(() => {
  if (child && !child.killed) child.kill('SIGTERM');
});
