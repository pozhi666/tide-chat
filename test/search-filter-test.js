'use strict';
/** 1.23.0 搜索筛选：作者 / 类型 / 日期区间 / 会话 / 只看我参与的 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { Client } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-search-'));
const PORT = Number(process.env.SEARCH_PORT || 3971);
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}
const section = (t) => console.log(`\n\x1b[36m${t}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function waitHealth() {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const req = http.get(`${BASE}/api/health`, (res) => { res.resume(); resolve(); });
      req.on('error', () => { if (Date.now() - started > 15000) reject(new Error('启动超时')); else setTimeout(tick, 150); });
    };
    tick();
  });
}

async function upload(token, name, mime, bytes) {
  const fd = new FormData();
  fd.append('file', new Blob([bytes], { type: mime }), name);
  const res = await fetch(`${BASE}/api/upload`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd,
  });
  return res.json();
}

let child = null;
async function main() {
  console.log('\n\x1b[1m搜索筛选\x1b[0m');
  child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DB_PATH: path.join(TMP, 's.db'),
      UPLOAD_DIR: path.join(TMP, 'up'), SECRET: 'search-secret', RATE_API_LIMIT: '100000',
      BACKUP_ENABLED: '0', ARCHIVE_AFTER_DAYS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });

  try {
    await waitHealth();
    const alice = new Client(BASE);
    await alice.register('sf_alice', 'pass1234', '搜索甲');
    const bob = new Client(BASE);
    await bob.register('sf_bob', 'pass1234', '搜索乙');
    const carol = new Client(BASE);
    await carol.register('sf_carol', 'pass1234', '搜索丙');

    const roomA = (await alice.post('/api/rooms', { name: '筛选房间 A' })).body.room;
    const roomB = (await alice.post('/api/rooms', { name: '筛选房间 B' })).body.room;
    await bob.post(`/api/rooms/${roomA.id}/join`, {});
    await carol.post(`/api/rooms/${roomA.id}/join`, {});

    // 文本消息
    await bob.post(`/api/rooms/${roomA.id}/messages`, { body: '季度总结汇报材料 第一部分' });
    await carol.post(`/api/rooms/${roomA.id}/messages`, { body: '季度总结简短版 备忘' });
    await alice.post(`/api/rooms/${roomA.id}/messages`, { body: '季度总结我的草稿' });
    await bob.post(`/api/rooms/${roomB.id}/messages`, { body: '季度总结 B 房间另一条' });

    // 图片 / 文件 / 链接
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 10, 73, 72, 68, 0, 0, 1, 0, 0, 0, 1, 0, 8, 6, 0, 0, 0, 31, 21, 196, 13, 0, 0, 0, 13, 10, 73, 68, 65, 84, 120, 156, 99, 248, 207, 177, 240, 95, 112, 148, 245, 212, 172, 16, 132, 96, 133, 97, 112, 14, 137, 147, 162, 17, 22, 22, 0, 245, 218, 25, 128, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);
    const img = await upload(bob.token, '季度总结图.png', 'image/png', png);
    await bob.post(`/api/rooms/${roomA.id}/messages`, { body: '季度总结配图', kind: 'file', attachmentIds: [img.id] });

    const txt = await upload(bob.token, '季度总结附件.txt', 'text/plain', Buffer.from('季度总结附件内容'));
    await bob.post(`/api/rooms/${roomA.id}/messages`, { body: '季度总结附件', kind: 'file', attachmentId: txt.id });

    await bob.post(`/api/rooms/${roomA.id}/messages`, { body: '季度总结参考 https://example.com 详情见链接' });

    section('基础检索');
    const all = await alice.get('/api/search?q=季度总结');
    ok('关键词命中多条', all.body.messages.length >= 5, String(all.body.messages.length));

    section('作者筛选');
    const byBob = await alice.get('/api/search?q=季度总结&author=sf_bob');
    ok('按用户名只命中作者本人', byBob.body.messages.every((m) => m.user.username === 'sf_bob') && byBob.body.messages.length >= 3,
      String(byBob.body.messages.length));
    const byDisplay = await alice.get('/api/search?q=季度总结&author=%E6%90%9C%E7%B4%A2%E4%B9%99');
    ok('按昵称关键词命中', byDisplay.body.messages.every((m) => m.user.username === 'sf_bob'));
    const byId = await alice.get(`/api/search?q=季度总结&author=${carol.user.id}`);
    ok('按用户 id 命中', byId.body.messages.every((m) => m.user.username === 'sf_carol'));

    section('类型筛选');
    const texts = await alice.get('/api/search?q=季度总结&kind=text');
    ok('kind=text 只返回文本', texts.body.messages.every((m) => m.kind === 'text'));
    const images = await alice.get('/api/search?q=季度总结&kind=image');
    ok('kind=image 返回图片消息', images.body.messages.length === 1 && images.body.messages[0].attachments?.some((a) => a.mime?.startsWith('image/')),
      JSON.stringify(images.body.messages[0]?.attachments?.map((a) => a.mime)));
    const files = await alice.get('/api/search?q=季度总结&kind=file');
    ok('kind=file 返回非图片文件', files.body.messages.length === 1 && files.body.messages[0].attachments?.every((a) => !a.mime?.startsWith('image/')));
    const links = await alice.get('/api/search?q=季度总结&kind=link');
    ok('kind=link 返回链接消息', links.body.messages.length === 1 && /https?:\/\//.test(links.body.messages[0].body));

    section('会话与我参与的');
    const roomOnly = await alice.get(`/api/rooms/${roomA.id}/search?q=季度总结`);
    ok('房间内搜索限定会话', roomOnly.body.messages.every((m) => m.roomId === roomA.id) && roomOnly.body.messages.length >= 5);
    const mine = await alice.get('/api/search?q=季度总结&mineOnly=1');
    ok('mineOnly 只返回本人消息', mine.body.messages.every((m) => m.userId === alice.user.id) && mine.body.messages.length === 1);

    section('日期区间');
    const futureFrom = await alice.get(`/api/search?q=季度总结&from=${Date.now() + 86400000}`);
    ok('起始时间在未来 → 空', futureFrom.body.messages.length === 0);
    const pastTo = await alice.get(`/api/search?q=季度总结&to=${Date.now() - 86400000}`);
    ok('结束时间在过去 → 空', pastTo.body.messages.length === 0);

    section('非法入参');
    const badKind = await alice.get('/api/search?q=季度总结&kind=video');
    ok('非法类型 400', badKind.status === 400 && badKind.body.error?.code === 'bad_search_filter', `${badKind.status}/${badKind.body.error?.code}`);
    const badFrom = await alice.get('/api/search?q=季度总结&from=abc');
    ok('非数字起始时间 400', badFrom.status === 400 && badFrom.body.error?.code === 'bad_search_filter');
    const longAuthor = await alice.get(`/api/search?q=季度总结&author=${'x'.repeat(41)}`);
    ok('作者参数过长 400', longAuthor.status === 400 && longAuthor.body.error?.code === 'bad_search_filter');

    section('兼容性');
    const noFilter = await alice.get('/api/search?q=季度总结');
    ok('不带筛选参数等价既有行为', Array.isArray(noFilter.body.messages) && noFilter.body.messages.length >= 5);
    const anon = await new Client(BASE).get('/api/search?q=季度总结');
    ok('未登录仍 401', anon.status === 401);
  } finally {
    await new Promise((resolve) => {
      if (child) child.once('exit', resolve);
      child && child.kill('SIGTERM');
      setTimeout(() => { try { child && child.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
      setTimeout(resolve, 2500);
    });
    fs.rmSync(TMP, { recursive: true, force: true });
    if (failed) console.log(log.slice(-1200));
  }

  console.log(`\n${'─'.repeat(48)}`);
  if (failed === 0) console.log(`\x1b[32m搜索筛选测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
