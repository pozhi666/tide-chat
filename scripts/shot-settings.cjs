'use strict';
/**
 * 1.30.0 资料页与设置中心重构 —— 真实 Chromium 核验截图。
 * 用法：node scripts/shot-settings.cjs
 * 输出：/tmp/tide130/ 下 PNG（设置浅色 / 深色 / 移动端钻取、频道资料、私聊资料）。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.SHOT_PORT || 4004);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide130-data-'));
const OUT = process.env.SHOT_OUT || '/tmp/tide130';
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
      SECRET: 'shot-settings-secret-123456789', BACKUP_ENABLED: '0', LOG_REQUESTS: 'false', TEST_HOOKS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(d));
  await waitHealth();

  const alice = await api('POST', '/api/auth/register', null, { username: 'shot_s1', password: 'test1234', displayName: '阿澈' });
  const bob = await api('POST', '/api/auth/register', null, { username: 'shot_s2', password: 'test1234', displayName: '小北' });
  const carol = await api('POST', '/api/auth/register', null, { username: 'shot_s3', password: 'test1234', displayName: '晚晚' });
  const channel = (await api('POST', '/api/rooms', alice.body.token, { name: 'Tide 更新频道', topic: '版本通知', kind: 'channel' })).body.room;
  await api('POST', `/api/rooms/${channel.id}/join`, bob.body.token, {});
  await api('POST', `/api/rooms/${channel.id}/messages`, alice.body.token, { body: '1.30.0 设置中心与资料页重构完成。' });
  const dm = (await api('POST', `/api/dm/${carol.body.user.id}`, alice.body.token, {})).body.room;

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

  // 1. 浅色 1440：设置中心双栏（通用）
  const pageLight = await loginAs(alice.body.token, 'light', channel.id);
  await pageLight.evaluate(() => document.querySelector('#btn-settings')?.click());
  await sleep(400);
  await pageLight.screenshot({ path: `${OUT}/01-settings-light-1440.png` });

  // 2. 深色 1440：设置中心隐私与安全分组
  const pageDark = await loginAs(alice.body.token, 'dark', channel.id);
  await pageDark.evaluate(() => document.querySelector('#btn-settings')?.click());
  await sleep(300);
  await pageDark.evaluate(() => [...document.querySelectorAll('.settings-nav__item')].find((b) => b.textContent.includes('隐私'))?.click());
  await sleep(300);
  await pageDark.screenshot({ path: `${OUT}/02-settings-dark-1440.png` });
  await pageDark.close();

  // 3. 390×844：移动端钻取到二级页
  const pageMobile = await loginAs(alice.body.token, 'light', channel.id, 390, 844);
  await pageMobile.evaluate(() => document.querySelector('#btn-settings')?.click());
  await sleep(300);
  await pageMobile.evaluate(() => [...document.querySelectorAll('.settings-nav__item')].find((b) => b.textContent.includes('设备'))?.click());
  await sleep(300);
  await pageMobile.screenshot({ path: `${OUT}/03-settings-mobile-390.png` });
  await pageMobile.close();

  // 4. 频道资料页：成员面板 → 订阅者资料（订阅者计数 + 管理员列表）
  await pageLight.evaluate(() => {
    document.querySelector('#btn-room-menu')?.click();
  });
  await sleep(250);
  await pageLight.evaluate(() => [...document.querySelectorAll('.menu-row')].find((r) => r.textContent.includes('成员列表'))?.click());
  await sleep(300);
  await pageLight.evaluate(() => document.querySelector('#member-list .member')?.click());
  await sleep(300);
  await pageLight.screenshot({ path: `${OUT}/04-channel-profile.png` });

  // 5. 私聊资料页：对方在线状态 + 最后上线
  const pageDm = await loginAs(alice.body.token, 'light', dm.id);
  await sleep(200);
  await pageDm.evaluate(() => document.querySelector('#btn-room-menu')?.click());
  await sleep(250);
  await pageDm.evaluate(() => [...document.querySelectorAll('.menu-row')].find((r) => r.textContent.includes('成员列表'))?.click());
  await sleep(300);
  await pageDm.evaluate(() => [...document.querySelectorAll('#member-list .member')].find((m) => !m.textContent.includes('阿澈'))?.click());
  await sleep(300);
  await pageDm.screenshot({ path: `${OUT}/05-dm-profile.png` });
  await pageDm.close();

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
