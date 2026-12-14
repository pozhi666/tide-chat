'use strict';
/**
 * 1.27.0 设备管理与跨端草稿 —— 真实 Chromium 三场景核验截图。
 * 用法：node scripts/shot-devices.cjs
 * 输出：/tmp/tide127/ 下 PNG（1440×900 浅色设备列表、1440×900 深色设备列表、390×844 浅色草稿回填）。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.SHOT_PORT || 3999);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide127-data-'));
const OUT = process.env.SHOT_OUT || '/tmp/tide127';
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
      SECRET: 'shot-dev-secret-123456789', BACKUP_ENABLED: '0', LOG_REQUESTS: 'false', TEST_HOOKS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(d));
  await waitHealth();

  const alice = await api('POST', '/api/auth/register', null, { username: 'shot_d1', password: 'test1234', displayName: '设备甲' });
  // 同账号再登录一次，让设备列表出现两台会话
  const aliceB = await api('POST', '/api/auth/login', null, { username: 'shot_d1', password: 'test1234' });
  const bob = await api('POST', '/api/auth/register', null, { username: 'shot_d2', password: 'test1234', displayName: '设备乙' });
  const dm = await api('POST', `/api/dm/${bob.body.user.id}`, alice.body.token);
  const roomId = dm.body.room.id;
  await api('POST', `/api/rooms/${roomId}/messages`, alice.body.token, { body: '先聊两句，草稿稍后接着写' });
  // 预置一份跨端草稿，打开会话时回填
  await api('PUT', `/api/rooms/${roomId}/draft`, alice.body.token, { body: '晚上把项目 README 补完，再回归一遍语音那条。' });

  const browser = await puppeteer.launch({
    executablePath: '/usr/local/bin/chromium', headless: 'new', protocolTimeout: 60000,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  async function loginAs(token, theme, width = 1440, height = 900) {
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

  // 1. 浅色 1440：设置里的登录设备列表
  const pageLight = await loginAs(alice.body.token, 'light');
  await pageLight.click('#btn-settings');
  await sleep(400);
  await pageLight.evaluate(() => {
    const row = document.querySelector('.session-row');
    if (row) row.scrollIntoView({ block: 'center' });
  });
  await sleep(200);
  const lightState = await pageLight.evaluate(() => ({
    rows: [...document.querySelectorAll('.session-row')].map((r) => ({
      device: r.querySelector('strong')?.textContent,
      meta: r.querySelector('.hint')?.textContent,
      buttons: [...r.querySelectorAll('button')].map((b) => b.textContent),
    })),
    allBtn: [...document.querySelectorAll('.modal-body button')].find((b) => b.textContent.includes('退出其它')),
  }));
  console.log('浅色设备列表：', JSON.stringify(lightState, null, 2));
  await pageLight.screenshot({ path: `${OUT}/01-devices-light-1440.png` });

  // 2. 深色 1440：设备列表深色层级
  const pageDark = await loginAs(alice.body.token, 'dark');
  await pageDark.click('#btn-settings');
  await sleep(400);
  await pageDark.evaluate(() => {
    const row = document.querySelector('.session-row');
    if (row) row.scrollIntoView({ block: 'center' });
  });
  await sleep(200);
  await pageDark.screenshot({ path: `${OUT}/02-devices-dark-1440.png` });
  await pageDark.close();

  // 3. 390×844 浅色：移动端会话回填草稿
  const pageMobile = await loginAs(alice.body.token, 'light', 390, 844);
  await sleep(200);
  const draftState = await pageMobile.evaluate(() => ({
    draft: document.querySelector('#composer-input')?.value,
  }));
  console.log('移动端草稿回填：', JSON.stringify(draftState));
  await pageMobile.screenshot({ path: `${OUT}/03-draft-refill-mobile-390.png` });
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
