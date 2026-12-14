'use strict';
/**
 * 1.29.0 列表密度与键盘可访问性 —— 真实 Chromium 核验截图。
 * 用法：node scripts/shot-density.cjs
 * 输出：/tmp/tide129/ 下 PNG（1440 浅色快速切换、1440 深色主壳、390 移动端会话列表）。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.SHOT_PORT || 4001);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide129-data-'));
const OUT = process.env.SHOT_OUT || '/tmp/tide129';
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
      SECRET: 'shot-density-secret-123456789', BACKUP_ENABLED: '0', LOG_REQUESTS: 'false', TEST_HOOKS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(d));
  await waitHealth();

  const alice = await api('POST', '/api/auth/register', null, { username: 'shot_d1', password: 'test1234', displayName: '阿澈' });
  const bob = await api('POST', '/api/auth/register', null, { username: 'shot_d2', password: 'test1234', displayName: '小北' });
  const group = (await api('POST', '/api/rooms', alice.body.token, { name: '产品讨论群', topic: '版本节奏与设计细节' })).body.room;
  await api('POST', `/api/rooms/${group.id}/join`, bob.body.token, {});
  await api('POST', `/api/rooms/${group.id}/messages`, alice.body.token, { body: '这一版先把列表密度和键盘可达性收干净。' });
  await api('POST', `/api/rooms/${group.id}/messages`, bob.body.token, { body: '未读置顶、分割线、焦点环都补齐了。' });
  const channel = (await api('POST', '/api/rooms', alice.body.token, { name: 'Tide 更新频道', topic: '版本通知', kind: 'channel' })).body.room;
  await api('POST', `/api/rooms/${channel.id}/messages`, alice.body.token, { body: '1.29.0 列表密度重排完成。' });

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

  // 1. 浅色 1440：搜索弹窗里的快速切换会话
  const pageLight = await loginAs(alice.body.token, 'light', group.id);
  await pageLight.evaluate(() => document.querySelector('#btn-open-search')?.click());
  await sleep(400);
  const quickCount = await pageLight.evaluate(() => document.querySelectorAll('.quick-switch-item').length);
  console.log('快速切换项数：', quickCount);
  await pageLight.screenshot({ path: `${OUT}/01-quick-switch-light-1440.png` });

  // 2. 深色 1440：主壳
  const pageDark = await loginAs(alice.body.token, 'dark', group.id);
  await pageDark.screenshot({ path: `${OUT}/02-density-dark-1440.png` });
  await pageDark.close();

  // 3. 390×844：移动端会话列表
  const pageMobile = await loginAs(alice.body.token, 'light', group.id, 390, 844);
  await pageMobile.evaluate(() => document.querySelector('#btn-drawer')?.click());
  await sleep(300);
  await pageMobile.screenshot({ path: `${OUT}/03-list-mobile-390.png` });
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
