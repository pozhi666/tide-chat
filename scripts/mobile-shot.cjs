'use strict';
/**
 * 1.32.2 移动端专项 —— 真实 Chromium 触屏模式核验截图，可重跑。
 * 用法：node scripts/mobile-shot.cjs
 * 输出：docs/ui-shots/mobile/ 下 PNG（390×844 与 360×800）。
 * 覆盖：列表页 / 聊天页 / 长按操作 sheet / 设置页 / 设置钻取二级 / 成员抽屉。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.SHOT_PORT || 4014);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-mobile-'));
const OUT = path.join(ROOT, 'docs', 'ui-shots', 'mobile');
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, p, token, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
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
      UPLOAD_DIR: path.join(TMP, 'up'), SECRET: 'mobile-secret-123456789', BACKUP_ENABLED: '0',
      LOG_REQUESTS: 'false', TEST_HOOKS: '1', RATE_API_LIMIT: '100000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write(d));
  await waitHealth();

  const alice = await api('POST', '/api/auth/register', null, { username: 'mob_a', password: 'test1234', displayName: '阿澈' });
  const bob = await api('POST', '/api/auth/register', null, { username: 'mob_b', password: 'test1234', displayName: '小北' });
  const room = (await api('POST', '/api/rooms', alice.body.token, { name: '移动端演示房间', isPrivate: false })).body.room;
  await api('POST', `/api/rooms/${room.id}/join`, bob.body.token);
  await api('POST', `/api/rooms/${room.id}/messages`, alice.body.token, { body: '大家好，这是一条移动端演示消息，检查气泡与排版。' });
  await api('POST', `/api/rooms/${room.id}/messages`, bob.body.token, { body: '长按这条消息试试底部操作 sheet。' });
  await api('POST', `/api/rooms/${room.id}/messages`, alice.body.token, { body: '/me 正在整理移动端界面' });

  const browser = await puppeteer.launch({
    executablePath: '/usr/local/bin/chromium', headless: 'new', protocolTimeout: 60000,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const errors = [];

  async function openApp(token, roomId, width, height) {
    const ctx = await browser.createBrowserContext({ isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    await p.setViewport({ width, height, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    p.on('pageerror', (e) => errors.push(String(e)));
    await p.goto(BASE, { waitUntil: 'networkidle0' });
    await p.evaluate((t) => localStorage.setItem('tide.token', t), token);
    await p.evaluate(() => localStorage.setItem('tide.theme', 'light'));
    await p.evaluate((id) => { location.hash = `#/room/${id}`; }, roomId);
    await p.reload({ waitUntil: 'networkidle0' });
    await p.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await sleep(300);
    return p;
  }

  const VIEWPORTS = [
    { w: 390, h: 844 },
    { w: 360, h: 800 },
  ];

  for (const { w, h } of VIEWPORTS) {
    // 聊天页
    const chat = await openApp(alice.body.token, room.id, w, h);
    await chat.screenshot({ path: `${OUT}/chat-${w}.png` });

    // 列表页：返回箭头回到会话列表
    await chat.evaluate(() => document.getElementById('btn-back')?.click());
    await sleep(250);
    await chat.screenshot({ path: `${OUT}/list-${w}.png` });

    // 长按消息 → 底部操作 sheet
    await chat.evaluate(() => {
      const node = document.querySelector('article.msg');
      if (!node) return;
      const t = new Touch({ identifier: 1, target: node, clientX: 120, clientY: 120 });
      node.dispatchEvent(new TouchEvent('touchstart', { touches: [t], bubbles: true }));
    });
    await sleep(450);
    await chat.screenshot({ path: `${OUT}/sheet-${w}.png` });
    await chat.evaluate(() => document.querySelector('.sheet-scrim')?.click());
    await sleep(150);

    // 设置页
    await chat.evaluate(() => document.getElementById('btn-settings')?.click());
    await sleep(300);
    await chat.screenshot({ path: `${OUT}/settings-${w}.png` });

    // 设置钻取二级页（通用：资料头 + 资料字段）
    await chat.evaluate(() => {
      const nav = [...document.querySelectorAll('.settings-nav__item')].find((b) => b.textContent.includes('通用'));
      nav?.click();
    });
    await sleep(300);
    await chat.screenshot({ path: `${OUT}/settings-drill-${w}.png` });
    await chat.evaluate(() => document.querySelector('.modal-head .icon-btn')?.click());
    await sleep(200);

    // 成员抽屉
    await chat.evaluate(() => document.getElementById('btn-members')?.click());
    await sleep(250);
    await chat.screenshot({ path: `${OUT}/drawer-${w}.png` });
    await chat.close();
  }

  await browser.close();
  if (errors.length) { console.error('页面错误:', errors); process.exit(1); }
  console.log('mobile shots ->', OUT);
})().catch((e) => {
  console.error(e);
  if (child) child.kill('SIGTERM');
  process.exit(1);
}).finally(() => {
  if (child && !child.killed) child.kill('SIGTERM');
});
