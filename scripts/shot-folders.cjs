'use strict';
/**
 * 1.19.0 聊天文件夹 —— 真实 Chromium 三场景核验截图。
 * 用法：node scripts/shot-folders.cjs
 * 输出：/tmp/tide119/ 下的 PNG（1440×900 浅色 / 1440×900 深色 / 390×844 浅色）。
 * 仅本地核验用，不参与运行时依赖。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');

const PORT = Number(process.env.SHOT_PORT || 3977);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide119-data-'));
const OUT = process.env.SHOT_OUT || '/tmp/tide119';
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
      SECRET: 'shot-secret-0123456789', BACKUP_ENABLED: '0', LOG_REQUESTS: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(d));
  await waitHealth();

  // 种子：两个账号、群消息、私信、两个文件夹
  let a = await api('POST', '/api/auth/register', null, { username: 'shot_a', password: 'test1234', displayName: '阿澈' });
  if (a.status !== 201) a = await api('POST', '/api/auth/login', null, { username: 'shot_a', password: 'test1234' });
  const b = await api('POST', '/api/auth/register', null, { username: 'shot_b', password: 'test1234', displayName: '小北' });
  const rooms = (await api('GET', '/api/rooms', a.body.token)).body.rooms;
  const room = rooms.find((r) => !r.isDm);
  await api('POST', `/api/rooms/${room.id}/messages`, b.body.token, { body: '看看分组标签和角标是否正常' });
  await api('POST', `/api/rooms/${room.id}/messages`, a.body.token, { body: '新版本上线，文件夹分组已经就位' });
  await api('POST', `/api/dm/${b.body.user.id}`, a.body.token);
  await api('POST', `/api/dm/${a.body.user.id}`, b.body.token, { body: '私信里也能按文件夹归类' });
  await api('POST', '/api/folders', a.body.token, { name: '群聊', rules: { includeTypes: ['group'], includeIds: [], excludeMuted: false, excludeRead: false } });
  await api('POST', '/api/folders', a.body.token, { name: '私聊', rules: { includeTypes: ['dm'], includeIds: [], excludeMuted: false, excludeRead: false } });

  const browser = await puppeteer.launch({
    executablePath: '/usr/local/bin/chromium', headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  async function fresh({ width, height, theme = 'light' }) {
    const p = await browser.newPage();
    await p.setViewport({ width, height, deviceScaleFactor: 2 });
    await p.goto(BASE, { waitUntil: 'networkidle0' });
    await p.evaluate((t) => localStorage.setItem('tide.token', t), a.body.token);
    await p.evaluate((t) => localStorage.setItem('tide.theme', t), theme);
    await p.goto(BASE, { waitUntil: 'networkidle0' });
    await p.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    await sleep(300);
    return p;
  }

  // 1. 1440×900 浅色：标签行 + 角标 + 列表
  {
    const p = await fresh({ width: 1440, height: 900 });
    await p.screenshot({ path: `${OUT}/01-main-light-1440.png` });
    await p.close();
  }
  // 2. 1440×900 浅色：文件夹管理 / 编辑弹窗
  {
    const p = await fresh({ width: 1440, height: 900 });
    await p.click('.folder-tab.add');
    await sleep(350);
    await p.screenshot({ path: `${OUT}/02-folder-modal-light.png` });
    await p.close();
  }
  // 3. 1440×900 浅色：右键文件夹标签弹出操作菜单
  {
    const p = await fresh({ width: 1440, height: 900 });
    const tab = await p.evaluateHandle(() => [...document.querySelectorAll('.folder-tab')].find((x) => x.textContent.includes('群聊')));
    await tab.asElement().click();
    await sleep(150);
    await p.evaluate(() => {
      const el = [...document.querySelectorAll('.folder-tab')].find((x) => x.textContent.includes('群聊'));
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 60 }));
    });
    await sleep(200);
    await p.screenshot({ path: `${OUT}/03-folder-menu-light.png` });
    await p.close();
  }
  // 4. 1440×900 深色：主界面
  {
    const p = await fresh({ width: 1440, height: 900, theme: 'dark' });
    await p.screenshot({ path: `${OUT}/04-main-dark-1440.png` });
    await p.close();
  }
  // 5. 1440×900 浅色：筛选到「群聊」分组
  {
    const p = await fresh({ width: 1440, height: 900 });
    await p.evaluate(() => {
      const t = [...document.querySelectorAll('.folder-tab-label')].find((x) => x.textContent === '群聊');
      t && t.closest('.folder-tab').click();
    });
    await sleep(250);
    await p.screenshot({ path: `${OUT}/05-filtered-group-light.png` });
    await p.close();
  }
  // 6. 390×844 浅色：移动端抽屉内的标签行
  {
    const p = await fresh({ width: 390, height: 844 });
    await p.click('#btn-drawer');
    await sleep(300);
    await p.screenshot({ path: `${OUT}/06-sidebar-light-390.png` });
    await p.close();
  }

  await browser.close();
  console.log('shots ->', OUT);
})().catch((e) => {
  console.error(e);
  if (child) child.kill('SIGTERM');
  process.exit(1);
}).finally(() => {
  if (child && !child.killed) child.kill('SIGTERM');
});
