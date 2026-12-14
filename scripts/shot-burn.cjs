'use strict';
/**
 * 1.26.0 阅后即焚 —— 真实 Chromium 三场景核验截图。
 * 用法：node scripts/shot-burn.cjs
 * 输出：/tmp/tide126/ 下 PNG（1440×900 浅色 TTL 选择器、1440×900 深色焚毁占位、390×844 浅色秘密会话提示条）。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.SHOT_PORT || 3997);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide126-data-'));
const OUT = process.env.SHOT_OUT || '/tmp/tide126';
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
      SECRET: 'shot-burn-secret-123456789', BACKUP_ENABLED: '0', LOG_REQUESTS: 'false', TEST_HOOKS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(d));
  await waitHealth();

  const alice = await api('POST', '/api/auth/register', null, { username: 'shot_b1', password: 'test1234', displayName: '焚毁甲' });
  const bob = await api('POST', '/api/auth/register', null, { username: 'shot_b2', password: 'test1234', displayName: '焚毁乙' });
  const dm = await api('POST', `/api/dm/${bob.body.user.id}`, alice.body.token);
  const roomId = dm.body.room.id;
  await api('POST', `/api/rooms/${roomId}/secret`, alice.body.token, { secret: true, ttlSeconds: 3600 });

  const msgA = (await api('POST', `/api/rooms/${roomId}/messages`, alice.body.token, { body: '秘密会话里的第一条' })).body.message;
  const msgB = (await api('POST', `/api/rooms/${roomId}/messages`, bob.body.token, { body: '马上就会消失的一条' })).body.message;
  await api('POST', '/api/_test/ttl-past', alice.body.token, { messageId: msgB.id });
  await api('POST', '/api/_test/burn-sweep', alice.body.token, {});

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

  // 1. 浅色 1440：秘密会话提示条 + 打开 TTL 选择器
  const pageLight = await loginAs(alice.body.token, 'light');
  await pageLight.hover(`#m${msgA.id}`);
  await sleep(120);
  await pageLight.evaluate((id) => {
    const btn = document.querySelector(`#m${id} .msg-actions button[title^="定时消失"]`);
    if (btn) btn.click();
  }, msgA.id);
  await sleep(250);
  const lightState = await pageLight.evaluate(() => ({
    menu: !!document.querySelector('.ttl-menu'),
    options: [...document.querySelectorAll('.ttl-option')].map((o) => o.textContent),
    bar: document.querySelector('#secret-chat-bar span')?.textContent,
  }));
  console.log('浅色 TTL 选择器：', JSON.stringify(lightState));
  await pageLight.screenshot({ path: `${OUT}/01-burn-ttl-light-1440.png` });

  // 2. 深色 1440：焚毁占位「消息已消失」
  const pageDark = await loginAs(bob.body.token, 'dark');
  await sleep(200);
  const darkState = await pageDark.evaluate((id) => {
    const node = document.getElementById(`m${id}`);
    return { burned: node?.querySelector('.msg-text')?.textContent, cls: node?.className };
  }, msgB.id);
  console.log('深色焚毁占位：', JSON.stringify(darkState));
  await pageDark.screenshot({ path: `${OUT}/02-burned-dark-1440.png` });
  await pageDark.close();

  // 3. 390×844 浅色：移动端秘密会话提示条
  const pageMobile = await loginAs(alice.body.token, 'light', 390, 844);
  await sleep(200);
  await pageMobile.screenshot({ path: `${OUT}/03-secret-bar-mobile-390.png` });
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
