'use strict';
/**
 * 1.32.1 UI 打磨 —— 现状 / 改后对照截图，可重跑。
 * 用法：node scripts/polish-shot.cjs [before|after]
 * 输出：docs/ui-shots/<before|after>/ 下 PNG。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const PHASE = process.argv[2] || 'before';
const PORT = Number(process.env.SHOT_PORT || 4013);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-polish-'));
const OUT = path.join(ROOT, 'docs', 'ui-shots', PHASE);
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
      UPLOAD_DIR: path.join(TMP, 'up'), SECRET: 'polish-secret-123456789', BACKUP_ENABLED: '0',
      LOG_REQUESTS: 'false', TEST_HOOKS: '1', RATE_API_LIMIT: '100000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write(d));
  await waitHealth();

  const alice = await api('POST', '/api/auth/register', null, { username: 'pol_a', password: 'test1234', displayName: '阿澈' });
  const bob = await api('POST', '/api/auth/register', null, { username: 'pol_b', password: 'test1234', displayName: '小北' });
  const room = (await api('POST', '/api/rooms', alice.body.token, { name: '打磨演示房间', isPrivate: false })).body.room;
  await api('POST', `/api/rooms/${room.id}/join`, bob.body.token);
  await api('POST', `/api/rooms/${room.id}/messages`, alice.body.token, { body: '大家好，这是一条演示消息，用来检查气泡与排版。' });
  await api('POST', `/api/rooms/${room.id}/messages`, bob.body.token, { body: '收到，气泡、输入区和侧栏都需要对齐到统一节奏。' });
  await api('POST', `/api/rooms/${room.id}/messages`, alice.body.token, { body: '/me 正在整理界面细节' });

  // 只读频道：管理员发布，订阅者不可发言
  const channel = (await api('POST', '/api/rooms', alice.body.token, { name: '官方公告频道', kind: 'channel' })).body.room;
  await api('POST', `/api/rooms/${channel.id}/join`, bob.body.token);
  await api('POST', `/api/rooms/${channel.id}/messages`, alice.body.token, { body: '欢迎订阅，这里发布版本更新与重要通知。' });

  // 三图相册消息
  const png = fs.readFileSync(path.join(ROOT, 'public/icons/icon-192.png'));
  async function uploadShot(label) {
    const fd = new FormData();
    fd.append('file', new Blob([png], { type: 'image/png' }), `${label}.png`);
    const r = await fetch(BASE + '/api/upload', {
      method: 'POST', headers: { Authorization: `Bearer ${alice.body.token}` }, body: fd,
    });
    return r.json();
  }
  const shotIds = [];
  for (const l of ['a', 'b', 'c']) shotIds.push((await uploadShot(l)).id);
  await api('POST', `/api/rooms/${room.id}/messages`, alice.body.token, { body: '', kind: 'file', attachmentIds: shotIds });

  // 带两条回复的话题串
  const threadRoot = (await api('POST', `/api/rooms/${room.id}/messages`, alice.body.token, { body: '这个话题需要两条回复，用来检查话题串排版。' })).body.message;
  await api('POST', `/api/rooms/${room.id}/messages`, bob.body.token, { body: '第一条回复：气泡、头像与时间戳对齐。', threadRoot: threadRoot.id, replyTo: threadRoot.id });
  await api('POST', `/api/rooms/${room.id}/messages`, alice.body.token, { body: '第二条回复：串内回复缩进与分隔线。', threadRoot: threadRoot.id, replyTo: threadRoot.id });

  const browser = await puppeteer.launch({
    executablePath: '/usr/local/bin/chromium', headless: 'new', protocolTimeout: 60000,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const errors = [];

  async function openApp(token, theme, roomId, width, height) {
    const ctx = await browser.createBrowserContext();
    const p = await ctx.newPage();
    await p.setViewport({ width, height, deviceScaleFactor: 2 });
    p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    p.on('pageerror', (e) => errors.push(String(e)));
    await p.goto(BASE, { waitUntil: 'networkidle0' });
    await p.evaluate((t) => localStorage.setItem('tide.token', t), token);
    await p.evaluate((t) => localStorage.setItem('tide.theme', t), theme);
    await p.evaluate((id) => { location.hash = `#/room/${id}`; }, roomId);
    await p.reload({ waitUntil: 'networkidle0' });
    await p.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    await sleep(300);
    return p;
  }

  // 登录页（未登录）
  for (const theme of ['light', 'dark']) {
    const ctx = await browser.createBrowserContext();
    const p = await ctx.newPage();
    await p.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
    await p.goto(BASE, { waitUntil: 'networkidle0' });
    await p.evaluate((t) => localStorage.setItem('tide.theme', t), theme);
    await p.reload({ waitUntil: 'networkidle0' });
    await p.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    await sleep(250);
    await p.screenshot({ path: `${OUT}/01-login-${theme}-1440.png` });
    await ctx.close();
  }

  // 桌面：浅色 / 深色
  for (const theme of ['light', 'dark']) {
    const page = await openApp(alice.body.token, theme, room.id, 1440, 900);
    await page.screenshot({ path: `${OUT}/02-shell-${theme}-1440.png` });
    // 设置中心
    await page.evaluate(() => document.getElementById('btn-settings')?.click());
    await sleep(350);
    await page.screenshot({ path: `${OUT}/03-settings-${theme}-1440.png` });
    await page.close();
  }

  // 移动端 390
  const mob = await openApp(alice.body.token, 'light', room.id, 390, 844);
  await mob.screenshot({ path: `${OUT}/04-shell-light-390.png` });
  await mob.evaluate(() => document.getElementById('btn-drawer')?.click());
  await sleep(300);
  await mob.screenshot({ path: `${OUT}/06-drawer-light-390.png` });
  await mob.evaluate(() => document.getElementById('btn-settings')?.click());
  await sleep(350);
  await mob.screenshot({ path: `${OUT}/05-settings-light-390.png` });
  await mob.close();

  // 频道 / 相册 / 话题串：桌面 1440 浅色
  const channelPage = await openApp(alice.body.token, 'light', channel.id, 1440, 900);
  await channelPage.screenshot({ path: `${OUT}/07-channel-light-1440.png` });
  await channelPage.close();

  const albumPage = await openApp(alice.body.token, 'light', room.id, 1440, 900);
  await albumPage.evaluate(() => { const m = document.getElementById('messages'); m.scrollTop = m.scrollHeight; });
  await sleep(200);
  await albumPage.screenshot({ path: `${OUT}/08-album-light-1440.png` });

  const threadPage = await openApp(alice.body.token, 'light', room.id, 1440, 900);
  await threadPage.evaluate(() => { const chip = [...document.querySelectorAll('.thread-chip')].find((x) => /条回复/.test(x.textContent)); chip?.click(); });
  await sleep(300);
  await threadPage.screenshot({ path: `${OUT}/09-thread-light-1440.png` });
  await threadPage.close();

  // 频道 / 相册 / 话题串：移动 390 浅色
  const channelMob = await openApp(alice.body.token, 'light', channel.id, 390, 844);
  await channelMob.screenshot({ path: `${OUT}/10-channel-light-390.png` });
  await channelMob.close();

  const albumMob = await openApp(alice.body.token, 'light', room.id, 390, 844);
  await albumMob.evaluate(() => { const m = document.getElementById('messages'); m.scrollTop = m.scrollHeight; });
  await sleep(200);
  await albumMob.screenshot({ path: `${OUT}/11-album-light-390.png` });
  await albumMob.close();

  const threadMob = await openApp(alice.body.token, 'light', room.id, 390, 844);
  await threadMob.evaluate(() => { const chip = [...document.querySelectorAll('.thread-chip')].find((x) => /条回复/.test(x.textContent)); chip?.click(); });
  await sleep(300);
  await threadMob.screenshot({ path: `${OUT}/12-thread-light-390.png` });
  await threadMob.close();

  await browser.close();
  if (errors.length) { console.error('页面错误:', errors); process.exit(1); }
  console.log('shots ->', OUT);
})().catch((e) => {
  console.error(e);
  if (child) child.kill('SIGTERM');
  process.exit(1);
}).finally(() => {
  if (child && !child.killed) child.kill('SIGTERM');
});
