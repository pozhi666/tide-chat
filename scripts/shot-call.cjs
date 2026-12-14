'use strict';
/**
 * 1.32.0 通话记录与通话面板 —— 真实 Chromium 核验截图。
 * 用法：node scripts/shot-call.cjs
 * 输出：/tmp/tide132/ 下 PNG（通话中面板浅色/深色、通话记录页、系统消息）。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.SHOT_PORT || 4008);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide132-data-'));
const OUT = process.env.SHOT_OUT || '/tmp/tide132';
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
      UPLOAD_DIR: path.join(TMP, 'up'), SECRET: 'shot-call-secret-123456789', BACKUP_ENABLED: '0',
      LOG_REQUESTS: 'false', TEST_HOOKS: '1', RATE_API_LIMIT: '100000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(d));
  await waitHealth();

  const alice = await api('POST', '/api/auth/register', null, { username: 'shot_c1', password: 'test1234', displayName: '阿澈' });
  const bob = await api('POST', '/api/auth/register', null, { username: 'shot_c2', password: 'test1234', displayName: '小北' });
  const dm = (await api('POST', `/api/dm/${bob.body.user.id}`, alice.body.token, {})).body.room;

  const browser = await puppeteer.launch({
    executablePath: '/usr/local/bin/chromium', headless: 'new', protocolTimeout: 60000,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });

  async function loginAs(token, theme, roomId) {
    const ctx = await browser.createBrowserContext();
    const p = await ctx.newPage();
    await p.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
    await p.goto(BASE, { waitUntil: 'networkidle0' });
    await p.evaluate((t) => localStorage.setItem('tide.token', t), token);
    await p.evaluate((t) => localStorage.setItem('tide.theme', t), theme);
    await p.evaluate((id) => { location.hash = `#/room/${id}`; }, roomId);
    await p.reload({ waitUntil: 'networkidle0' });
    await p.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    await p.bringToFront();
    await sleep(400);
    return p;
  }

  const pa = await loginAs(alice.body.token, 'light', dm.id);
  const pb = await loginAs(bob.body.token, 'dark', dm.id);
  await sleep(300);

  // 发起语音通话；对方接听
  await pa.evaluate(() => document.getElementById('btn-call-audio')?.click());
  await sleep(600);
  await pb.waitForSelector('.call-incoming:not([hidden])', { timeout: 4000 });
  await pb.evaluate(() => {
    const btn = [...document.querySelectorAll('.call-incoming button')].find((b) => /接听/.test(b.textContent));
    btn?.click();
  });
  await sleep(2600);

  // 1. 通话中面板（浅色 · 主叫侧）
  await pa.screenshot({ path: `${OUT}/01-call-panel-light.png` });
  // 2. 通话中面板（深色 · 被叫侧）
  await pb.screenshot({ path: `${OUT}/02-call-panel-dark.png` });

  // 挂断后系统消息
  await pa.evaluate(() => document.getElementById('call-hangup')?.click());
  await sleep(600);
  await pa.waitForSelector('.msg-system', { timeout: 4000 });
  await pa.screenshot({ path: `${OUT}/04-system-message.png` });

  // 3. 通话记录二级页（主叫侧菜单进入）
  await pa.evaluate(() => document.getElementById('btn-room-menu')?.click());
  await sleep(250);
  await pa.evaluate(() => {
    const row = [...document.querySelectorAll('.menu-row')].find((r) => /通话记录/.test(r.textContent));
    row?.click();
  });
  await sleep(350);
  await pa.screenshot({ path: `${OUT}/03-call-log.png` });

  await pa.close();
  await pb.close();
  await browser.close();
  console.log('shots ->', OUT);
})().catch((e) => {
  console.error(e);
  if (child) child.kill('SIGTERM');
  process.exit(1);
}).finally(() => {
  if (child && !child.killed) child.kill('SIGTERM');
});
