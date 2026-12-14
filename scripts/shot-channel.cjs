'use strict';
/**
 * 1.24.0 广播频道 —— 真实 Chromium 三场景核验截图。
 * 用法：node scripts/shot-channel.cjs
 * 输出：/tmp/tide124/ 下 PNG（1440×900 浅色管理视角、1440×900 深色订阅视角、390×844 浅色订阅视角）。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.SHOT_PORT || 3984);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide124-data-'));
const OUT = process.env.SHOT_OUT || '/tmp/tide124';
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
      SECRET: 'shot-channel-secret-123456789', BACKUP_ENABLED: '0', LOG_REQUESTS: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(d));
  await waitHealth();

  const alice = await api('POST', '/api/auth/register', null, { username: 'shot_c1', password: 'test1234', displayName: '公告主' });
  const bob = await api('POST', '/api/auth/register', null, { username: 'shot_c2', password: 'test1234', displayName: '订阅者' });
  const carol = await api('POST', '/api/auth/register', null, { username: 'shot_c3', password: 'test1234', displayName: '订阅者乙' });

  const channel = (await api('POST', '/api/rooms', alice.body.token, {
    name: 'Tide 官方公告', topic: '版本更新与社区通知', kind: 'channel',
  })).body.room;
  const normal = (await api('POST', '/api/rooms', alice.body.token, { name: '日常闲聊房' })).body.room;
  await api('POST', `/api/rooms/${channel.id}/join`, bob.body.token, {});
  await api('POST', `/api/rooms/${channel.id}/join`, carol.body.token, {});
  await api('POST', `/api/rooms/${normal.id}/join`, bob.body.token, {});

  await api('POST', `/api/rooms/${channel.id}/messages`, alice.body.token, { body: '欢迎订阅 Tide 官方公告频道，版本更新将在这里第一时间推送。' });
  await api('POST', `/api/rooms/${channel.id}/messages`, alice.body.token, { body: '1.24.0 已上线：新增广播频道，仅房主与管理员可发言。' });
  await api('POST', `/api/rooms/${normal.id}/messages`, bob.body.token, { body: '普通房间里照常聊天。' });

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
    await p.evaluate((id) => { location.hash = `#/room/${id}`; }, channel.id);
    await p.reload({ waitUntil: 'networkidle0' });
    await p.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    await p.bringToFront();
    await sleep(350);
    return p;
  }

  // 1. 浅色 1440：房主 / 管理员视角，输入框可用，成员面板折叠订阅者
  const pageOwner = await loginAs(alice.body.token, 'light');
  await pageOwner.evaluate(() => document.querySelector('#btn-members')?.click());
  await sleep(300);
  const ownerBar = await pageOwner.evaluate(() => !!document.getElementById('channel-readonly-bar'));
  const ownerComposerHidden = await pageOwner.evaluate(() => document.getElementById('composer')?.hidden);
  console.log('管理视角：只读条=', ownerBar, 'composer隐藏=', ownerComposerHidden);
  await pageOwner.screenshot({ path: `${OUT}/01-channel-owner-light-1440.png` });

  // 2. 深色 1440：订阅者视角，输入框替换为只读提示条
  const pageSubDark = await loginAs(bob.body.token, 'dark');
  await sleep(200);
  const subBarText = await pageSubDark.evaluate(() => document.getElementById('channel-readonly-bar')?.textContent.trim());
  const subComposerHidden = await pageSubDark.evaluate(() => document.getElementById('composer')?.hidden);
  console.log('订阅视角：提示条=', subBarText, 'composer隐藏=', subComposerHidden);
  await pageSubDark.screenshot({ path: `${OUT}/02-channel-sub-dark-1440.png` });
  await pageSubDark.close();

  // 3. 390×844 浅色：订阅者视角移动端
  const pageMobile = await loginAs(bob.body.token, 'light', 390, 844);
  await sleep(200);
  await pageMobile.screenshot({ path: `${OUT}/03-channel-sub-mobile-390.png` });
  await pageMobile.close();

  await pageOwner.close();
  await browser.close();
  console.log('shots ->', OUT);
})().catch((e) => {
  console.error(e);
  if (child) child.kill('SIGTERM');
  process.exit(1);
}).finally(() => {
  if (child && !child.killed) child.kill('SIGTERM');
});
