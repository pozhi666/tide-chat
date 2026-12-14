'use strict';
/**
 * 1.21.0 媒体相册与灯箱 —— 真实 Chromium 三场景核验截图。
 * 用法：node scripts/shot-album.cjs
 * 输出：/tmp/tide121/ 下的 PNG（1440×900 浅色网格 + 灯箱、1440×900 深色、390×844 浅色）。
 * 仅本地核验用，不参与运行时依赖。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.SHOT_PORT || 3981);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide121-data-'));
const OUT = process.env.SHOT_OUT || '/tmp/tide121';
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, p, token, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

// 生成不透明纯色 PNG，避免图标透明角在网格 / 灯箱里露出底色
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
const PALETTE = [
  [51, 144, 236], [46, 139, 128], [217, 119, 87], [120, 113, 208],
  [74, 144, 110], [196, 104, 136], [96, 128, 176], [158, 130, 76],
  [86, 140, 140], [140, 100, 120], [100, 130, 90], [120, 120, 140],
];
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
  const res = await fetch(`${BASE}/api/upload`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd,
  });
  return res.json();
}

async function waitHealth() {
  for (let i = 0; i < 150; i++) {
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
      ...process.env,
      PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: TMP, DB_PATH: path.join(TMP, 't.db'),
      SECRET: 'shot-album-secret-123456789', BACKUP_ENABLED: '0', LOG_REQUESTS: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(d));
  await waitHealth();

  const a = await api('POST', '/api/auth/register', null, { username: 'shot_al', password: 'test1234', displayName: '阿澈' });
  const token = a.body.token;
  const rooms = (await api('GET', '/api/rooms', token)).body.rooms;
  const room = rooms.find((r) => !r.isDm);

  // 3 图相册
  const three = [];
  for (let i = 0; i < 3; i += 1) three.push(await upload(token, `al-${i}`, i));
  await api('POST', `/api/rooms/${room.id}/messages`, token, { body: '', kind: 'file', attachmentIds: three.map((x) => x.id) });

  // 9 图相册
  const nine = [];
  for (let i = 0; i < 9; i += 1) nine.push(await upload(token, `ni-${i}`, i + 3));
  await api('POST', `/api/rooms/${room.id}/messages`, token, { body: '', kind: 'file', attachmentIds: nine.map((x) => x.id) });

  await api('POST', `/api/rooms/${room.id}/messages`, token, { body: '上面是 3 图与 9 图相册网格' });

  const browser = await puppeteer.launch({
    executablePath: '/usr/local/bin/chromium', headless: 'new', protocolTimeout: 60000,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  async function loginPage(theme, width = 1440, height = 900) {
    const ctx = await browser.createBrowserContext();
    const p = await ctx.newPage();
    await p.setViewport({ width, height, deviceScaleFactor: 2 });
    await p.goto(BASE, { waitUntil: 'networkidle0' });
    await p.evaluate((t) => localStorage.setItem('tide.token', t), token);
    await p.evaluate((t) => localStorage.setItem('tide.theme', t), theme);
    await p.goto(BASE, { waitUntil: 'networkidle0' });
    await p.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    await p.bringToFront();
    await sleep(300);
    return p;
  }

  // 1. 1440×900 浅色：3 图 + 9 图网格
  const pageLight = await loginPage('light');
  await sleep(300);
  await pageLight.screenshot({ path: `${OUT}/01-album-grid-light-1440.png` });

  // 2. 打开 9 图相册灯箱，定位第 3 张，核验计数「3 / 9」与切换
  await pageLight.evaluate(() => {
    const grid = document.querySelector('.album-9');
    const cells = grid.querySelectorAll('.album-cell');
    cells[2].click();
  });
  await sleep(400);
  let counter = await pageLight.evaluate(() => document.querySelector('.lightbox-counter')?.textContent.trim());
  console.log('灯箱计数：', counter);
  await pageLight.keyboard.press('ArrowRight');
  await sleep(200);
  counter = await pageLight.evaluate(() => document.querySelector('.lightbox-counter')?.textContent.trim());
  console.log('右切后计数：', counter);
  await pageLight.screenshot({ path: `${OUT}/02-lightbox-light-1440.png` });

  // Esc 关闭核验
  await pageLight.keyboard.press('Escape');
  await sleep(200);
  const closed = await pageLight.evaluate(() => !document.querySelector('.lightbox-modal'));
  console.log('Esc 关闭灯箱：', closed);

  // 3. 1440×900 深色
  const pageDark = await loginPage('dark');
  await sleep(300);
  await pageDark.screenshot({ path: `${OUT}/03-album-dark-1440.png` });
  await pageDark.close();

  // 4. 390×844 浅色
  const pageMobile = await loginPage('light', 390, 844);
  await sleep(300);
  await pageMobile.screenshot({ path: `${OUT}/04-album-light-390.png` });
  await pageMobile.close();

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
