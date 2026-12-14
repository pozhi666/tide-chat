'use strict';
/**
 * 1.25.0 语音消息 —— 真实 Chromium 三场景核验截图。
 * 用法：node scripts/shot-voice.cjs
 * 输出：/tmp/tide125/ 下 PNG（1440×900 浅色播放中 2×、1440×900 深色、390×844 浅色录音中）。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.SHOT_PORT || 3995);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide125-data-'));
const OUT = process.env.SHOT_OUT || '/tmp/tide125';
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

async function uploadAudio(token) {
  const head = Buffer.from('OggS');
  const blob = new Blob([head, Buffer.alloc(4096, 0x20)], { type: 'audio/ogg' });
  const fd = new FormData();
  fd.append('file', blob, 'voice.ogg');
  const res = await fetch(`${BASE}/api/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd });
  return res.json();
}

let child = null;
(async () => {
  child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: TMP, DB_PATH: path.join(TMP, 't.db'),
      SECRET: 'shot-voice-secret-123456789', BACKUP_ENABLED: '0', LOG_REQUESTS: 'false', VOICE_MAX_SEC: '300',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(d));
  await waitHealth();

  const alice = await api('POST', '/api/auth/register', null, { username: 'shot_v1', password: 'test1234', displayName: '语音主' });
  const bob = await api('POST', '/api/auth/register', null, { username: 'shot_v2', password: 'test1234', displayName: '订阅者' });
  const room = (await api('POST', '/api/rooms', alice.body.token, { name: '语音示例房' })).body.room;
  await api('POST', `/api/rooms/${room.id}/join`, bob.body.token, {});

  const att = await uploadAudio(alice.body.token);
  const peaks = Array.from({ length: 48 }, (_, i) => 25 + 55 * Math.abs(Math.sin(i * 0.7)));
  await api('POST', `/api/rooms/${room.id}/messages`, alice.body.token, {
    body: '', kind: 'voice', attachmentId: att.id, meta: { durationMs: 8600, peaks },
  });

  const browser = await puppeteer.launch({
    executablePath: '/usr/local/bin/chromium', headless: 'new', protocolTimeout: 60000,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });

  async function loginAs(token, theme, width = 1440, height = 900) {
    const ctx = await browser.createBrowserContext();
    await ctx.overridePermissions(BASE, ['microphone']);
    const p = await ctx.newPage();
    await p.setViewport({ width, height, deviceScaleFactor: 2 });
    await p.goto(BASE, { waitUntil: 'networkidle0' });
    await p.evaluate((t) => localStorage.setItem('tide.token', t), token);
    await p.evaluate((t) => localStorage.setItem('tide.theme', t), theme);
    await p.evaluate((id) => { location.hash = `#/room/${id}`; }, room.id);
    await p.reload({ waitUntil: 'networkidle0' });
    await p.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    await p.bringToFront();
    await sleep(350);
    return p;
  }

  // 1. 浅色 1440：播放中波形 + 倍速 2×（截图环境无真实音频输出，按播放态呈现波形与进度）
  const pageLight = await loginAs(alice.body.token, 'light');
  await pageLight.evaluate(() => {
    const wave = document.querySelector('.voice-wave');
    if (wave) {
      wave.classList.add('playing');
      const n = wave.children.length || 1;
      [...wave.children].forEach((b, i) => b.classList.toggle('on', i / n <= 0.5));
    }
    const sp = document.querySelector('.voice-speed');
    if (sp) { sp.click(); sp.click(); }
    const t = document.querySelector('.voice-time');
    if (t) t.textContent = '0:04 / 0:09';
    document.querySelectorAll('.toast-root').forEach((el) => el.remove());
  });
  await sleep(300);
  const lightState = await pageLight.evaluate(() => ({
    playing: document.querySelector('.voice-wave')?.classList.contains('playing'),
    speed: document.querySelector('.voice-speed')?.textContent,
    time: document.querySelector('.voice-time')?.textContent,
  }));
  console.log('浅色播放态：', JSON.stringify(lightState));
  await pageLight.screenshot({ path: `${OUT}/01-voice-play-light-1440.png` });

  // 2. 深色 1440：订阅者视角语音气泡
  const pageDark = await loginAs(bob.body.token, 'dark');
  await sleep(200);
  await pageDark.screenshot({ path: `${OUT}/02-voice-dark-1440.png` });
  await pageDark.close();

  // 3. 390×844 浅色：录音中状态（按住说话）
  const pageMobile = await loginAs(alice.body.token, 'light', 390, 844);
  await pageMobile.evaluate(() => {
    const btn = document.querySelector('#btn-voice');
    btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  });
  await sleep(500);
  const recState = await pageMobile.evaluate(() => ({
    hidden: document.querySelector('.voice-rec')?.hidden,
    time: document.querySelector('.voice-rec-time')?.textContent,
  }));
  console.log('录音态：', JSON.stringify(recState));
  await pageMobile.screenshot({ path: `${OUT}/03-voice-rec-mobile-390.png` });
  await pageMobile.evaluate(() => { document.querySelector('.voice-rec-cancel')?.click(); });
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
