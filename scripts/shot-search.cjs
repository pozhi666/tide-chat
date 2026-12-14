'use strict';
/**
 * 1.23.0 搜索筛选 —— 真实 Chromium 三场景核验截图。
 * 用法：node scripts/shot-search.cjs
 * 输出：/tmp/tide123/ 下 PNG（1440×900 浅色筛选展开、1440×900 深色、390×844 浅色）。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.SHOT_PORT || 3983);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide123-data-'));
const OUT = process.env.SHOT_OUT || '/tmp/tide123';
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
      SECRET: 'shot-search-secret-123456789', BACKUP_ENABLED: '0', LOG_REQUESTS: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(d));
  await waitHealth();

  const alice = await api('POST', '/api/auth/register', null, { username: 'shot_s1', password: 'test1234', displayName: '检索甲' });
  const bob = await api('POST', '/api/auth/register', null, { username: 'shot_s2', password: 'test1234', displayName: '检索乙' });
  const token = alice.body.token;
  const room = (await api('POST', '/api/rooms', token, { name: '搜索示例房' })).body.room;
  await api('POST', `/api/rooms/${room.id}/join`, bob.body.token, {});

  await api('POST', `/api/rooms/${room.id}/messages`, bob.body.token, { body: '季度复盘 第一项进展' });
  await api('POST', `/api/rooms/${room.id}/messages`, bob.body.token, { body: '季度复盘 第二项跟进' });
  await api('POST', `/api/rooms/${room.id}/messages`, token, { body: '季度复盘 我的记录' });
  const fd = new FormData();
  fd.append('file', new Blob([solidPng([51, 144, 236])], { type: 'image/png' }), '复盘.png');
  const imgRes = await fetch(`${BASE}/api/upload`, { method: 'POST', headers: { Authorization: `Bearer ${bob.body.token}` }, body: fd });
  const img = await imgRes.json();
  await api('POST', `/api/rooms/${room.id}/messages`, bob.body.token, { body: '季度复盘配图', kind: 'file', attachmentIds: [img.id] });
  await api('POST', `/api/rooms/${room.id}/messages`, bob.body.token, { body: '季度复盘见 https://example.com 详情' });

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

  // 1. 浅色 1440：搜索 + 筛选展开 + 已选条件 chips
  const pageLight = await loginPage('light');
  await pageLight.click('#btn-open-search');
  await sleep(200);
  await pageLight.type('.search-input-wrap input', '复盘');
  await sleep(500);
  const hitCount = await pageLight.evaluate(() => document.querySelectorAll('.search-hit').length);
  console.log('命中条数：', hitCount);
  await pageLight.evaluate(() => {
    const btn = [...document.querySelectorAll('.btn.ghost')].find((b) => b.textContent === '筛选');
    if (btn) btn.click();
  });
  await sleep(200);
  await pageLight.select('.search-filters select', 'image');
  await pageLight.type('.search-filters input[placeholder="作者昵称 / 用户名"]', 'shot_s2');
  await sleep(500);
  const chips = await pageLight.evaluate(() => [...document.querySelectorAll('.search-chip')].map((c) => c.textContent.replace('×', '').trim()));
  console.log('已选条件：', JSON.stringify(chips));
  await pageLight.screenshot({ path: `${OUT}/01-search-light-1440.png` });

  const openSearchOf = async (p) => {
    await p.evaluate(() => document.querySelector('#btn-open-search')?.click());
    await sleep(200);
  };

  // 2. 深色 1440
  const pageDark = await loginPage('dark');
  await openSearchOf(pageDark);
  await pageDark.type('.search-input-wrap input', '复盘');
  await sleep(500);
  await pageDark.screenshot({ path: `${OUT}/02-search-dark-1440.png` });
  await pageDark.close();

  // 3. 390×844 浅色：筛选展开态
  const pageMobile = await loginPage('light', 390, 844);
  await openSearchOf(pageMobile);
  await sleep(200);
  await pageMobile.type('.search-input-wrap input', '复盘');
  await sleep(500);
  await pageMobile.evaluate(() => {
    const btn = [...document.querySelectorAll('.btn.ghost')].find((b) => b.textContent === '筛选');
    if (btn) btn.click();
  });
  await sleep(200);
  await pageMobile.screenshot({ path: `${OUT}/03-search-mobile-390.png` });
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
