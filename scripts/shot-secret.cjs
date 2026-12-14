'use strict';
/**
 * 1.31.0 秘密聊天 —— 真实 Chromium 核验截图。
 * 用法：node scripts/shot-secret.cjs
 * 输出：/tmp/tide131/ 下 PNG（会话标识、安全码弹窗、TTL 提示条）。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.SHOT_PORT || 4006);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide131-data-'));
const OUT = process.env.SHOT_OUT || '/tmp/tide131';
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

// 测试用固定公钥（仅用于安全码指纹展示，不参与真实解密）
const bobJwk = JSON.stringify({
  kty: 'ECR', crv: 'P-256',
  x: 'B9k2xQp7vZcA4nT1wE3rYhK6mP8sDfGgHjKlMnOpQ',
  y: 'A1bC3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7bC',
});

let child = null;
(async () => {
  child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: TMP, DB_PATH: path.join(TMP, 't.db'),
      SECRET: 'shot-secret-secret-123456789', BACKUP_ENABLED: '0', LOG_REQUESTS: 'false', TEST_HOOKS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(d));
  await waitHealth();

  const alice = await api('POST', '/api/auth/register', null, { username: 'shot_x1', password: 'test1234', displayName: '阿澈' });
  const bob = await api('POST', '/api/auth/register', null, { username: 'shot_x2', password: 'test1234', displayName: '小北' });
  await api('POST', '/api/me/pubkey', bob.body.token, { pubKey: bobJwk });
  const secretDm = (await api('POST', `/api/dm/${bob.body.user.id}`, alice.body.token, { secret: true, ttlSeconds: 3600 })).body.room;
  await api('POST', `/api/rooms/${secretDm.id}/messages`, alice.body.token, { body: '这条消息在秘密会话里，一小时后自动消失。' });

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
    await sleep(400);
    return p;
  }

  // 1. 会话标识：顶栏「端到端加密 · 秘密会话」、列表锁标、TTL 提示条
  const page = await loginAs(alice.body.token, 'light', secretDm.id);
  await sleep(300);
  await page.screenshot({ path: `${OUT}/01-secret-indicator.png` });

  // 2. 安全码弹窗：本设备 / 对方指纹 + 比对提示
  await page.evaluate(() => document.querySelector('.secret-bar__code')?.click());
  await sleep(300);
  await page.screenshot({ path: `${OUT}/02-security-code.png` });

  // 3. TTL 提示条（输入区上方）特写
  await page.evaluate(() => document.querySelector('.modal .icon-btn')?.click());
  await sleep(200);
  const bar = await page.$('#secret-chat-bar');
  if (bar) await bar.screenshot({ path: `${OUT}/03-ttl-bar.png` });

  await page.close();
  await browser.close();
  console.log('shots ->', OUT);
})().catch((e) => {
  console.error(e);
  if (child) child.kill('SIGTERM');
  process.exit(1);
}).finally(() => {
  if (child && !child.killed) child.kill('SIGTERM');
});
