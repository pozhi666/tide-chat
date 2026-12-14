'use strict';
/**
 * 1.20.0 在线状态与正在输入 + 隐私开关 —— 真实 Chromium 三场景核验截图。
 * 用法：node scripts/shot-presence.cjs
 * 输出：/tmp/tide120/ 下的 PNG（1440×900 浅色 / 深色、390×844 浅色、隐私设置弹窗）。
 * 仅本地核验用，不参与运行时依赖。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');

const PORT = Number(process.env.SHOT_PORT || 3978);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide120-data-'));
const OUT = process.env.SHOT_OUT || '/tmp/tide120';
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
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return; } catch { /* retry */ }
    await sleep(100);
  }
  throw new Error('服务没起来');
}

let child = null;
(async () => {
  child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: TMP, DB_PATH: path.join(TMP, 't.db'),
      SECRET: 'shot-secret-1234567890', BACKUP_ENABLED: '0', LOG_REQUESTS: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(d));
  await waitHealth();

  // 种子：两个账号、群消息、私信
  let a = await api('POST', '/api/auth/register', null, { username: 'shot_a', password: 'test1234', displayName: '阿澈' });
  if (a.status !== 201) a = await api('POST', '/api/auth/login', null, { username: 'shot_a', password: 'test1234' });
  const b = await api('POST', '/api/auth/register', null, { username: 'shot_b', password: 'test1234', displayName: '小北' });
  const rooms = (await api('GET', '/api/rooms', a.body.token)).body.rooms;
  const room = rooms.find((r) => !r.isDm);
  await api('POST', `/api/rooms/${room.id}/messages`, b.body.token, { body: '看看在线圆点和副标题是否正常' });
  await api('POST', `/api/rooms/${room.id}/messages`, a.body.token, { body: '正在输入与隐私开关这一版收尾' });
  await api('POST', `/api/dm/${b.body.user.id}`, a.body.token);
  await api('POST', `/api/dm/${a.body.user.id}`, b.body.token);
  const meA = (await api('GET', '/api/me', a.body.token)).body;
  const dmRoom = meA.dms.find((d) => d.peer && d.peer.id === b.body.user.id);
  if (dmRoom) await api('POST', `/api/rooms/${dmRoom.id}/messages`, b.body.token, { body: '私信里也能看到在线状态' });

  const browser = await puppeteer.launch({
    executablePath: '/usr/local/bin/chromium', headless: 'new', protocolTimeout: 60000,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  const contexts = [];
  async function loginPage(token, theme) {
    const ctx = await browser.createBrowserContext();
    contexts.push(ctx);
    const p = await ctx.newPage();
    await p.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
    await p.goto(BASE, { waitUntil: 'networkidle0' });
    await p.evaluate((t) => localStorage.setItem('tide.token', t), token);
    await p.evaluate((t) => localStorage.setItem('tide.theme', t), theme);
    await p.goto(BASE, { waitUntil: 'networkidle0' });
    await p.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    await p.bringToFront();
    await sleep(300);
    return p;
  }

  async function openDm(p, peerName) {
    await p.evaluate((name) => {
      const li = [...document.querySelectorAll('#dm-list li')].find((x) => x.textContent.includes(name));
      li && li.click();
    }, peerName);
    await sleep(250);
  }

  // 两端先都登录，保证私信对端在线
  const pageA = await loginPage(a.body.token, 'light');
  const pageB = await loginPage(b.body.token, 'light');
  await openDm(pageB, a.body.user.displayName);

  // 1. 1440×900 浅色：私信会话头副标题（在线）+ 列表圆点
  await openDm(pageA, b.body.user.displayName);
  await pageA.screenshot({ path: `${OUT}/01-dm-online-light-1440.png` });

  // 2. 第二端（小北）在私信里输入，阿澈侧看到「正在输入…」
  await pageB.evaluate(() => {
    const ta = document.querySelector('#composer-input');
    ta.value = '在';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await sleep(300);
  await openDm(pageA, b.body.user.displayName);
  await sleep(200);
  await pageA.screenshot({ path: `${OUT}/02-typing-light-1440.png` });

  // 3. 1440×900 深色：主界面在线状态
  const pageDark = await loginPage(a.body.token, 'dark');
  await openDm(pageDark, b.body.user.displayName);
  await pageDark.screenshot({ path: `${OUT}/03-dm-online-dark-1440.png` });
  await pageDark.close();

  // 4. 390×844 浅色：移动端抽屉
  const pageMobile = await loginPage(a.body.token, 'light');
  await pageMobile.setViewport({ width: 390, height: 844, deviceScaleFactor: 2 });
  await pageMobile.evaluate(() => document.querySelector('#btn-drawer').click());
  await sleep(300);
  await pageMobile.screenshot({ path: `${OUT}/04-sidebar-light-390.png` });
  await pageMobile.close();

  // 5. 设置弹窗：隐私区块（可见范围 + 正在输入开关）
  const pageSettings = await loginPage(a.body.token, 'light');
  await pageSettings.evaluate(() => document.querySelector('#btn-settings').click());
  await sleep(350);
  await pageSettings.screenshot({ path: `${OUT}/05-privacy-settings-light.png` });
  await pageSettings.close();
  await pageA.close();
  await pageB.close();

  await browser.close();
  console.log('shots ->', OUT);
})().catch((e) => {
  console.error(e);
  if (child) child.kill('SIGTERM');
  process.exit(1);
}).finally(() => {
  if (child && !child.killed) child.kill('SIGTERM');
});
