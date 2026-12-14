'use strict';
/**
 * 1.32.3 Telegram 级打磨 —— 桌面 / 移动核验截图 + 关键尺寸测量，可重跑。
 * 用法：node scripts/tg-shot.cjs
 * 输出：docs/ui-shots/tg/ 下 PNG，以及 docs/ui-shots/tg/metrics.json
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.SHOT_PORT || 4021);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-tg-'));
const OUT = path.join(ROOT, 'docs', 'ui-shots', 'tg');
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
      UPLOAD_DIR: path.join(TMP, 'up'), SECRET: 'tg-shot-secret-123456789', BACKUP_ENABLED: '0',
      LOG_REQUESTS: 'false', TEST_HOOKS: '1', RATE_API_LIMIT: '100000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write(d));
  await waitHealth();

  const a = await api('POST', '/api/auth/register', null, { username: 'ache', password: 'test1234', displayName: '阿澈' });
  const b = await api('POST', '/api/auth/register', null, { username: 'xiaobei', password: 'test1234', displayName: '小北' });
  const c = await api('POST', '/api/auth/register', null, { username: 'lin', password: 'test1234', displayName: '林深' });
  const A = a.body.token;
  const mk = async (name, topic) => (await api('POST', '/api/rooms', A, { name, isPrivate: false, topic })).body.room;
  // 首次启动会自带默认房间，这里只补一个演示房间，避免列表里出现同名重复项
  const existing = (await api('GET', '/api/rooms', A)).body.rooms || [];
  const find = (n) => existing.find((r) => r.name === n);
  const lobby = find('大厅') || await mk('大厅', '欢迎来到 Tide');
  const dev = find('开发日志') || await mk('开发日志', '功能清单见 README');
  const tech = find('技术讨论') || await mk('技术讨论', '代码、工具、踩坑记录');
  const chat = await mk('打磨演示房间', '气泡、输入区、侧栏对齐到统一节奏');
  for (const r of [lobby, dev, tech, chat]) {
    await api('POST', `/api/rooms/${r.id}/join`, b.body.token);
    await api('POST', `/api/rooms/${r.id}/join`, c.body.token);
  }
  await api('POST', `/api/rooms/${chat.id}/messages`, A, { body: '打磨演示房间 的第一条消息，用来检查列表预览与时间。' });
  // 让其他房间带上未读，验证未读行的加粗 / 时间高亮
  await api('POST', `/api/rooms/${lobby.id}/messages`, b.body.token, { body: '欢迎来到 Tide，左上角可以新建房间。' });
  await api('POST', `/api/rooms/${dev.id}/messages`, c.body.token, { body: '功能清单见 README，输入 /help 可以看房间里的命令。' });
  await api('POST', `/api/rooms/${tech.id}/messages`, b.body.token, { body: '代码、工具、踩坑记录都丢这里。' });
  await api('POST', `/api/rooms/${chat.id}/messages`, b.body.token, { body: '收到，气泡、输入区和侧栏都需要对齐到统一节奏。' });
  await api('POST', `/api/rooms/${chat.id}/messages`, c.body.token, { body: '我这边也看了一下，列表行高和顶栏可以再收一点。' });
  await api('POST', `/api/rooms/${chat.id}/messages`, c.body.token, { body: '连续两条消息会合并成一个组，只在组尾显示时间和头像。' });
  await api('POST', `/api/rooms/${chat.id}/messages`, A, { body: '好，那这一版就按 Telegram 的密度来对齐。' });
  const dm = (await api('POST', '/api/dms', A, { userId: b.body.user.id })).body.room || (await api('POST', '/api/dms', A, { userId: b.body.user.id })).body.dm;
  if (dm) await api('POST', `/api/rooms/${dm.id}/messages`, b.body.token, { body: '私信预览：今晚一起把设置页过一遍？' });

  const browser = await puppeteer.launch({
    executablePath: '/usr/local/bin/chromium', headless: 'new', protocolTimeout: 60000,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const errors = [];
  const metrics = {};

  async function openApp(token, roomId, width, height, theme = 'light', mobile = false) {
    const ctx = await browser.createBrowserContext(mobile ? { isMobile: true, hasTouch: true } : {});
    const p = await ctx.newPage();
    await p.setViewport({ width, height, deviceScaleFactor: 2, isMobile: mobile, hasTouch: mobile });
    p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    p.on('pageerror', (e) => errors.push(String(e)));
    await p.goto(BASE, { waitUntil: 'networkidle0' });
    await p.evaluate((t) => localStorage.setItem('tide.token', t), token);
    await p.evaluate((th) => localStorage.setItem('tide.theme', th), theme);
    if (roomId) await p.evaluate((id) => { location.hash = `#/room/${id}`; }, roomId);
    await p.reload({ waitUntil: 'networkidle0' });
    await p.evaluate((th) => { document.documentElement.dataset.theme = th; }, theme);
    await sleep(350);
    return p;
  }

  const measure = () => {
    const r = (sel) => { const n = document.querySelector(sel); if (!n) return null; const b = n.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }; };
    const cs = (sel, props) => { const n = document.querySelector(sel); if (!n) return null; const s = getComputedStyle(n); const o = {}; props.forEach((p) => { o[p] = s[p]; }); return o; };
    const msgs = [...document.querySelectorAll('#messages > article.msg')];
    const gaps = [];
    for (let i = 1; i < msgs.length; i += 1) {
      const prev = msgs[i - 1].getBoundingClientRect();
      const cur = msgs[i].getBoundingClientRect();
      gaps.push(Math.round(cur.top - prev.bottom));
    }
    const rows = [...document.querySelectorAll('.room-list li')].filter((n) => !n.classList.contains('list-group-title') && !n.classList.contains('empty-line'));
    return {
      sidebar: r('.sidebar'),
      topbar: r('.topbar'),
      roomRow: rows[0] ? Math.round(rows[0].getBoundingClientRect().height) : null,
      roomRowCount: rows.length,
      messages: r('#messages'),
      msgGaps: gaps,
      msgBody: cs('.msg-body', ['fontSize', 'lineHeight', 'padding', 'borderRadius', 'backgroundColor', 'color']),
      msgText: cs('.msg-text', ['fontSize', 'lineHeight']),
      composerBox: r('.composer-box'),
      composerInput: cs('#composer-input', ['fontSize', 'padding']),
      sendBtn: r('.send-btn'),
      typing: r('#typing'),
      dayDivider: r('.day-divider'),
      listTitle: r('.list-title'),
      searchTrigger: r('.search-trigger'),
      meBar: r('.me-bar'),
      scroll: (() => { const n = document.querySelector('#messages'); return n ? { sh: n.scrollHeight, ch: n.clientHeight, st: n.scrollTop } : null; })(),
    };
  };

  // ---------- 桌面 ----------
  const login = await browser.newPage();
  await login.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await login.goto(BASE, { waitUntil: 'networkidle0' });
  await login.evaluate(() => { localStorage.clear(); });
  await login.reload({ waitUntil: 'networkidle0' });
  await sleep(300);
  await login.screenshot({ path: `${OUT}/01-login-1440.png` });
  await login.close();

  const desk = await openApp(A, chat.id, 1440, 900, 'light');
  await desk.screenshot({ path: `${OUT}/02-shell-light-1440.png` });
  metrics.desktop = await desk.evaluate(measure);

  await desk.evaluate(() => document.getElementById('btn-settings')?.click());
  await sleep(350);
  await desk.screenshot({ path: `${OUT}/03-settings-light-1440.png` });
  metrics.desktopSettings = await desk.evaluate(() => {
    const row = document.querySelector('.setting-row');
    const nav = document.querySelector('.settings-nav__item');
    return {
      rowH: row ? Math.round(row.getBoundingClientRect().height) : null,
      navH: nav ? Math.round(nav.getBoundingClientRect().height) : null,
      pane: (() => { const n = document.querySelector('.settings-pane'); if (!n) return null; const b = n.getBoundingClientRect(); return { w: Math.round(b.width), h: Math.round(b.height) }; })(),
    };
  });
  await desk.evaluate(() => document.querySelector('.modal-head .icon-btn')?.click());
  await sleep(200);

  await desk.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await sleep(250);
  await desk.screenshot({ path: `${OUT}/04-shell-dark-1440.png` });
  await desk.evaluate(() => document.getElementById('btn-settings')?.click());
  await sleep(350);
  await desk.screenshot({ path: `${OUT}/05-settings-dark-1440.png` });
  await desk.close();

  // ---------- 移动 ----------
  const m = await openApp(A, chat.id, 390, 844, 'light', true);
  await m.screenshot({ path: `${OUT}/06-chat-390.png` });
  metrics.mobileChat = await m.evaluate(measure);
  await m.evaluate(() => document.getElementById('btn-back')?.click());
  await sleep(300);
  await m.screenshot({ path: `${OUT}/07-list-390.png` });
  metrics.mobileList = await m.evaluate(measure);
  await m.evaluate(() => document.getElementById('btn-settings')?.click());
  await sleep(350);
  await m.screenshot({ path: `${OUT}/08-settings-390.png` });
  await m.close();

  await browser.close();
  fs.writeFileSync(path.join(OUT, 'metrics.json'), JSON.stringify(metrics, null, 2));
  console.log(JSON.stringify(metrics, null, 2));
  if (errors.length) { console.error('页面错误:', errors); process.exit(1); }
  console.log('tg shots ->', OUT);
})().catch((e) => {
  console.error(e);
  if (child) child.kill('SIGTERM');
  process.exit(1);
}).finally(() => {
  if (child && !child.killed) child.kill('SIGTERM');
});
