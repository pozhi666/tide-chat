'use strict';
/**
 * 1.22.0 通知与免打扰 —— 真实 Chromium 三场景核验截图。
 * 用法：node scripts/shot-notify.cjs
 * 输出：/tmp/tide122/ 下 PNG（1440×900 浅色：聚合 / 静音菜单 / 设置；1440×900 深色；390×844 浅色）。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.SHOT_PORT || 3982);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide122-data-'));
const OUT = process.env.SHOT_OUT || '/tmp/tide122';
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
      ...process.env,
      PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: TMP, DB_PATH: path.join(TMP, 't.db'),
      SECRET: 'shot-notify-secret-123456789', BACKUP_ENABLED: '0', LOG_REQUESTS: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(d));
  await waitHealth();

  const alice = await api('POST', '/api/auth/register', null, { username: 'shot_n1', password: 'test1234', displayName: '阿宁' });
  const bob = await api('POST', '/api/auth/register', null, { username: 'shot_n2', password: 'test1234', displayName: '小柏' });
  const token = alice.body.token;
  const room = (await api('POST', '/api/rooms', token, { name: '免打扰示例房' })).body.room;
  await api('POST', `/api/rooms/${room.id}/join`, bob.body.token, {});

  await api('POST', `/api/rooms/${room.id}/messages`, bob.body.token, { body: '早上好，今天聊点什么' });
  await api('POST', `/api/rooms/${room.id}/messages`, bob.body.token, { body: '第二条跟进一下进度' });
  await api('POST', `/api/rooms/${room.id}/messages`, bob.body.token, { body: '@shot_n1 请确认这份安排' });
  await api('POST', `/api/rooms/${room.id}/messages`, bob.body.token, { body: '第三条收尾' });

  const dm = (await api('POST', `/api/dm/${bob.body.user.id}`, token, {})).body.room;
  await api('POST', `/api/rooms/${dm.id}/messages`, bob.body.token, { body: '私信里的一句提醒' });

  // 预置 DND 与勿扰时段，截图里能看到倒计时与时段输入
  await api('PATCH', '/api/me', token, { dndUntil: Date.now() + 3600000 });
  await api('PATCH', '/api/me', token, { quietHours: { start: '23:00', end: '07:00', offset: 0 } });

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

  // 1. 浅色 1440：通知中心聚合
  const pageLight = await loginPage('light');
  await pageLight.click('#btn-notify');
  await sleep(400);
  const groups = await pageLight.evaluate(() => document.querySelectorAll('.notify-group').length);
  console.log('聚合条目数：', groups);
  await pageLight.screenshot({ path: `${OUT}/01-notify-light-1440.png` });

  // 展开第一条聚合明细
  await pageLight.evaluate(() => { const b = document.querySelector('.notify-expand'); if (b) b.click(); });
  await sleep(200);
  await pageLight.screenshot({ path: `${OUT}/01b-notify-expanded-light-1440.png` });
  await pageLight.click('#btn-notify');
  await sleep(200);

  // 2. 浅色 1440：房间静音菜单（点开静音选项）
  await pageLight.click('#btn-room-menu');
  await sleep(300);
  await pageLight.evaluate(() => {
    const row = [...document.querySelectorAll('.menu-row')].find((r) => r.textContent.includes('静音通知'));
    if (row) row.click();
  });
  await sleep(300);
  await pageLight.screenshot({ path: `${OUT}/02-mute-menu-light-1440.png` });
  await pageLight.keyboard.press('Escape');
  await sleep(200);

  // 3. 浅色 1440：设置里的勿扰时段与 DND
  await pageLight.click('#btn-settings');
  await sleep(300);
  await pageLight.evaluate(() => {
    const block = [...document.querySelectorAll('.e2e-block')].find((b) => b.textContent.includes('免打扰'));
    if (block) block.scrollIntoView({ block: 'center' });
  });
  await sleep(200);
  const dndText = await pageLight.evaluate(() => {
    const block = [...document.querySelectorAll('.e2e-block')].find((b) => b.textContent.includes('免打扰'));
    return block ? block.textContent.replace(/\s+/g, ' ').trim() : '';
  });
  console.log('设置免打扰区块：', dndText.slice(0, 120));
  await pageLight.screenshot({ path: `${OUT}/03-settings-light-1440.png` });
  await pageLight.keyboard.press('Escape');

  // 4. 深色 1440：通知聚合
  const pageDark = await loginPage('dark');
  await pageDark.click('#btn-notify');
  await sleep(400);
  await pageDark.screenshot({ path: `${OUT}/04-notify-dark-1440.png` });
  await pageDark.close();

  // 5. 390×844 浅色：静音菜单
  const pageMobile = await loginPage('light', 390, 844);
  await pageMobile.click('#btn-room-menu');
  await sleep(300);
  await pageMobile.evaluate(() => {
    const row = [...document.querySelectorAll('.menu-row')].find((r) => r.textContent.includes('静音通知'));
    if (row) row.click();
  });
  await sleep(300);
  await pageMobile.screenshot({ path: `${OUT}/05-mute-mobile-390.png` });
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
