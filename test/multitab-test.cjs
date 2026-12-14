'use strict';
// 真实 Chromium + 独立临时 SQLite。CHROME_PATH 指向本地浏览器可执行文件。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { Client } = require('./helpers');

const root = path.resolve(__dirname, '..');
const port = process.env.BROWSER_TEST_PORT || '4279';
const base = 'http://127.0.0.1:' + port;
const chrome = process.env.CHROME_PATH || [
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/local/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find(file => fs.existsSync(file));
const errors = [];
let checks = 0;
function check(ok, name) {
  assert.ok(ok, name);
  checks++;
  console.log('  ✓', name);
}

async function main() {
  if (!chrome) throw Error('请设置 CHROME_PATH 指向 Chrome / Chromium');
  const puppeteer = await import('puppeteer-core');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-browser-'));
  const server = spawn(process.execPath, ['server/index.js'], {
    cwd: root, stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, HOST: '127.0.0.1', PORT: port, DATA_DIR: tmp, STORAGE: 'sqlite',
      DB_PATH: path.join(tmp, 'browser.db'), UPLOAD_DIR: path.join(tmp, 'up'), BACKUP_ENABLED: '0',
      ALBUM_MAX_IMAGES: '2', RATE_MESSAGE_LIMIT: '1000', RATE_API_LIMIT: '10000', LOG_REQUESTS: 'false' },
  });
  let browser;
  try {
    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null) throw Error('测试服务器启动失败');
      if (await fetch(base + '/api/health').then(r => r.ok).catch(() => false)) break;
      await sleep(100);
    }
    const account = new Client(base);
    await account.register('shore', 'tide-test-133', '海风');
    const sender = new Client(base);
    await sender.register('sender', 'tide-test-133', '发送者');
    const lobby = (await account.get('/api/me')).body.rooms.find(r => r.slug === 'lobby').id;
    browser = await puppeteer.launch({ headless: true, executablePath: chrome,
      args: process.env.CHROME_NO_SANDBOX === '1' ? ['--no-sandbox'] : [] });
    async function open(context, username) {
      const page = await context.newPage();
      page.setDefaultTimeout(6000);
      await page.setViewport({ width: 1366, height: 900 });
      page.on('pageerror', e => errors.push(String(e)));
      const session = await page.createCDPSession();
      await session.send('Network.enable');
      const frames = [];
      session.on('Network.webSocketFrameReceived', ({ response }) => {
        const { type, message } = JSON.parse(response.payloadData);
        if (type === 'ready' || type === 'message:new') frames.push({ type, body: message?.body });
      });
      await page.goto(base);
      if (username) {
        await page.waitForSelector('#server-status[data-state=online]');
        await page.type('#login-form [name=username]', username);
        await page.type('#login-password', 'tide-test-133');
        await page.click('#login-submit');
      }
      const row = '#room-list [data-room-id="' + lobby + '"]';
      await page.waitForSelector(row);
      await page.click(row);
      await page.waitForFunction(id => location.hash === '#/room/' + id &&
        !document.querySelector('#messages').hasAttribute('aria-busy'), {}, lobby);
      for (let i = 0; i < 50 && !frames.some(f => f.type === 'ready'); i++) await sleep(100);
      assert.ok(frames.some(f => f.type === 'ready'));
      return { page, frames };
    }
    const first = await open(browser.defaultBrowserContext(), 'shore');
    const second = await open(browser.defaultBrowserContext());
    const writer = await open(await browser.createBrowserContext(), 'sender');
    async function send(text, readers) {
      await writer.page.type('#composer-input', text);
      await writer.page.click('#btn-send');
      for (const { page, frames } of readers) {
        for (let i = 0; i < 50 && !frames.some(f => f.body === text); i++) await sleep(100);
        await sleep(300);
        check(frames.filter(f => f.body === text).length === 1, text + ' 收到一帧');
        check(frames.filter(f => f.type === 'ready').length === 1, '连接未重建');
        check(await page.$$eval('#messages article.msg', (rows, t) =>
          rows.filter(n => n.textContent.includes(t)).length === 1, text), text + ' 页面仅一条');
      }
    }
    await send('before-close', [first, second]);
    await first.page.close();
    await sleep(400);
    await send('after-close', [second]);
    check(errors.length === 0, '浏览器无脚本异常 ' + errors.join(', '));
    console.log('浏览器检查通过 ' + checks + ' 项');
  } finally {
    await browser?.close();
    if (server.exitCode === null) {
      const exit = new Promise(resolve => server.once('exit', resolve));
      server.kill();
      await exit;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
