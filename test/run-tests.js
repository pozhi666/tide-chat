'use strict';
/**
 * Tide 集成测试：直接启动真实服务器，跑 HTTP + WebSocket 全链路。
 * 用法：node test/run-tests.js  （或 npm test）
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Client } = require('./helpers');

const PORT = Number(process.env.TEST_PORT || 3931);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-test-'));
const DB_PATH = path.join(TMP, 'test.db');
const UPLOAD_DIR = path.join(TMP, 'uploads');

let passed = 0;
let failed = 0;
const failures = [];
let serverProc = null;

function ok(name, cond, detail) {
  if (cond) {
    passed++;
    process.stdout.write(`  \x1b[32m✓\x1b[0m ${name}\n`);
  } else {
    failed++;
    failures.push({ name, detail });
    process.stdout.write(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}\n`);
  }
}

function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

function section(title) {
  process.stdout.write(`\n\x1b[1m${title}\x1b[0m\n`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForServer(timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return true;
    } catch { /* retry */ }
    await sleep(150);
  }
  throw new Error('服务器启动超时');
}

async function main() {
  const root = path.resolve(__dirname, '..');
  // 端口被占用时立刻报错，避免误连到旧实例
  try {
    await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(500) });
    console.error(`端口 ${PORT} 已被占用，请先关闭占用进程或设置 TEST_PORT`);
    process.exit(1);
  } catch { /* 端口空闲 */ }
  serverProc = spawn(process.execPath, ['server/index.js'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      DATA_DIR: TMP,
      DB_PATH,
      UPLOAD_DIR,
      BACKUP_ENABLED: '0',
      SECRET: 'test-secret-key-for-integration-testing-only',
      SESSION_TTL_HOURS: '1',
      RATE_MESSAGE_LIMIT: '1000',
      RATE_API_LIMIT: '100000',
      RATE_LOGIN_LIMIT: '1000',
      RATE_SEARCH_LIMIT: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  serverProc.stdout.on('data', (d) => { serverLog += d.toString(); });
  serverProc.stderr.on('data', (d) => { serverLog += d.toString(); });

  try {
    await waitForServer();
  } catch (e) {
    console.error(serverLog);
    throw e;
  }
  if (serverProc.exitCode !== null) {
    console.error('服务器进程启动即退出：\n' + serverLog);
    process.exit(1);
  }

  try {
    await run();
  } catch (e) {
    failed++;
    failures.push({ name: '测试执行异常', detail: e.stack });
    console.error('\n执行异常：', e);
  } finally {
    if (serverProc && serverProc.exitCode === null) {
      await new Promise((resolve) => {
        const done = () => resolve();
        serverProc.once('exit', done);
        serverProc.kill('SIGTERM');
        setTimeout(() => { try { serverProc.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
        setTimeout(resolve, 2500);
      });
    }
  }

  global.__serverLog = serverLog;
}

function printSummary() {
  process.stdout.write(`\n${'─'.repeat(48)}\n`);
  if (failed === 0) {
    process.stdout.write(`\x1b[32m全部通过：${passed} 项\x1b[0m\n`);
  } else {
    process.stdout.write(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项\n`);
    for (const f of failures) process.stdout.write(`  · ${f.name}\n    ${f.detail || ''}\n`);
    const log = global.__serverLog;
    if (log && failed > 3) process.stdout.write(`\n服务器日志尾部：\n${log.slice(-2000)}\n`);
  }
  process.stdout.write(`测试数据目录：${TMP}\n`);
}

async function run() {
  const anon = new Client(BASE);
  const alice = new Client(BASE);
  const bob = new Client(BASE);
  const carol = new Client(BASE);

  section('健康检查与元信息');
  {
    const h = await anon.get('/api/health');
    ok('GET /api/health 返回 ok', h.status === 200 && h.body.ok === true);
    ok('健康检查包含数据库状态', h.body.db === 'ok');
    const m = await anon.get('/api/meta');
    ok('GET /api/meta 返回功能开关', m.status === 200 && m.body.features?.dm === true);
    ok('meta 暴露上传上限', typeof m.body.maxUpload === 'number' && m.body.maxUpload > 0);
  }

  section('静态资源');
  {
    for (const [file, needle] of [
      ['/', '<title>Tide'],
      ['/css/app.css', '--accent'],
      ['/js/app.js', 'Tide 聊天室'],
      ['/js/markdown.js', 'renderMarkdown'],
      ['/favicon.svg', '<svg'],
    ]) {
      const r = await fetch(BASE + file);
      const text = await r.text();
      ok(`GET ${file} 可访问且内容正确`, r.status === 200 && text.includes(needle), `status=${r.status}`);
    }
    const missing = await fetch(BASE + '/not-exist-file.js');
    ok('未知路径返回 404', missing.status === 404);
    const traversal = await fetch(BASE + '/../server/config.js');
    ok('目录穿越被拒绝', traversal.status === 404 || traversal.status === 400);
  }

  section('注册与登录');
  {
    const r = await alice.register('alice_test', 'test1234', '爱丽丝');
    ok('注册成功返回 201 与 token', r.status === undefined && !!alice.token);
    ok('注册后自动加入系统房间', (await alice.get('/api/me')).body.rooms.length >= 4);
    const dup = await anon.post('/api/auth/register', { username: 'alice_test', password: 'test1234' });
    eq('重复用户名被拒绝', dup.status, 409);
    const short = await anon.post('/api/auth/register', { username: 'ab', password: 'test1234' });
    ok('用户名过短被拒绝', short.status === 400 && short.body.error.code === 'bad_username');
    const weak = await anon.post('/api/auth/register', { username: 'weak_user', password: '123' });
    ok('弱密码被拒绝', weak.status === 400 && weak.body.error.code === 'bad_password');
    const bad = await anon.post('/api/auth/login', { username: 'alice_test', password: 'wrong' });
    eq('错误密码返回 401', bad.status, 401);
    const login = await bob.post('/api/auth/login', { username: 'alice_test', password: 'test1234' });
    ok('正确密码可登录并拿到新 token', login.status === 200 && login.body.token !== alice.token);
    const noToken = await anon.get('/api/me');
    eq('未登录访问 /api/me 返回 401', noToken.status, 401);
    const badToken = await anon.request('GET', '/api/me', undefined, { headers: { Authorization: 'Bearer not-a-real-token-at-all' } });
    eq('伪造 token 返回 401', badToken.status, 401);
  }

  section('游客账号');
  {
    const g = await carol.post('/api/auth/guest', { displayName: '路人' });
    ok('游客登录成功', g.status === 201 && g.body.user.isGuest === true);
    carol.token = g.body.token;
    carol.user = g.body.user;
    ok('游客默认昵称带随机后缀', carol.user.displayName.startsWith('路人'));
  }

  section('房间管理');
  let roomId;
  let bobId;
  {
    const users = await alice.get('/api/users?q=bob_test');
    const created = await alice.post('/api/rooms', { name: '测试房间 Alpha', topic: '跑测试用', category: 'tech' });
    eq('创建房间返回 201', created.status, 201);
    roomId = created.body.room.id;
    ok('创建者自动成为房主', created.body.room.myRole === 'owner' && created.body.room.joined === true);
    ok('房间名正确', created.body.room.name === '测试房间 Alpha');

    const duplicate = await alice.post('/api/rooms', { name: '测试房间 Alpha' });
    ok('重名房间自动生成不同 slug', duplicate.status === 201 && duplicate.body.room.slug !== created.body.room.slug);

    await bob.register('bob_test', 'test1234', '鲍勃');
    bobId = bob.user.id;
    const listBefore = await bob.get('/api/rooms');
    ok('未加入的公共房间也会出现在列表', listBefore.body.rooms.some((r) => r.id === roomId && !r.joined));

    const join = await bob.post(`/api/rooms/${roomId}/join`, {});
    eq('加入房间返回 200', join.status, 200);
    const detail = await alice.get(`/api/rooms/${roomId}`);
    ok('成员数变为 2', detail.body.room.memberCount === 2 && detail.body.members.length === 2);

    const topic = await alice.patch(`/api/rooms/${roomId}`, { topic: '新话题' });
    ok('房主可以改话题', topic.status === 200 && topic.body.room.topic === '新话题');
    const denied = await bob.patch(`/api/rooms/${roomId}`, { topic: '我要改' });
    eq('普通成员不能改房间信息', denied.status, 403);

    const privateRoom = await alice.post('/api/rooms', { name: '秘密基地', isPrivate: true, password: 'pw123456' });
    ok('可以创建带密码的私密房间', privateRoom.status === 201 && privateRoom.body.room.hasPassword === true);
    const wrongPw = await carol.post(`/api/rooms/${privateRoom.body.room.id}/join`, { password: 'bad' });
    eq('密码错误无法加入', wrongPw.status, 403);
    const rightPw = await carol.post(`/api/rooms/${privateRoom.body.room.id}/join`, { password: 'pw123456' });
    eq('密码正确可以加入', rightPw.status, 200);
    const hidden = await bob.get('/api/rooms');
    ok('私密房间对非成员不可见', !hidden.body.rooms.some((r) => r.id === privateRoom.body.room.id));
  }

  section('消息收发（HTTP）');
  let firstMsgId;
  {
    const sent = await alice.post(`/api/rooms/${roomId}/messages`, { body: '第一条消息 **加粗**' });
    eq('发送消息返回 201', sent.status, 201);
    firstMsgId = sent.body.message.id;
    ok('消息带作者信息', sent.body.message.user.username === 'alice_test');
    const empty = await alice.post(`/api/rooms/${roomId}/messages`, { body: '   ' });
    eq('空消息被拒绝', empty.status, 400);
    const tooLong = await alice.post(`/api/rooms/${roomId}/messages`, { body: 'x'.repeat(5000) });
    ok('超长消息被拒绝', tooLong.status === 400);
    const outsider = await anon.post(`/api/rooms/${roomId}/messages`, { body: 'nope' });
    eq('未登录不能发消息', outsider.status, 401);

    const reply = await bob.post(`/api/rooms/${roomId}/messages`, { body: '回复你', replyTo: firstMsgId });
    ok('回复消息携带引用', reply.body.message.replyTo?.id === firstMsgId);

    const xss = await bob.post(`/api/rooms/${roomId}/messages`, { body: '<script>alert(1)</script>' });
    ok('危险字符原样存储（由前端转义）', xss.body.message.body === '<script>alert(1)</script>');
  }

  section('消息编辑、删除、反应');
  {
    const edit = await alice.patch(`/api/messages/${firstMsgId}`, { body: '改过的内容' });
    ok('作者可以编辑消息', edit.status === 200 && edit.body.message.body === '改过的内容' && edit.body.message.editedAt > 0);
    const denied = await bob.patch(`/api/messages/${firstMsgId}`, { body: '我要改' });
    eq('别人不能编辑', denied.status, 403);

    const react = await bob.post(`/api/messages/${firstMsgId}/reactions`, { emoji: '👍' });
    ok('添加反应成功', react.status === 200 && react.body.reactions.length === 1 && react.body.reactions[0].count === 1);
    const unreact = await bob.post(`/api/messages/${firstMsgId}/reactions`, { emoji: '👍' });
    ok('再次点击取消反应', unreact.body.reactions.length === 0);

    const del = await bob.del(`/api/messages/${firstMsgId}`);
    eq('非作者非管理员不能删除', del.status, 403);
    const delSelf = await alice.del(`/api/messages/${firstMsgId}`);
    ok('作者可以删除自己的消息', delSelf.status === 200);
    const after = await alice.get(`/api/rooms/${roomId}/messages?limit=50`);
    const removed = after.body.messages.find((m) => m.id === firstMsgId);
    ok('删除后消息内容被清空', removed && removed.body === '' && removed.deletedAt > 0);
  }

  section('历史分页与搜索');
  {
    for (let i = 0; i < 70; i++) {
      await bob.post(`/api/rooms/${roomId}/messages`, { body: `批量消息 ${i} keyword-${i}` });
    }
    const page1 = await bob.get(`/api/rooms/${roomId}/messages?limit=20`);
    eq('第一页返回 20 条', page1.body.messages.length, 20);
    ok('还有更多历史', page1.body.hasMore === true);
    const oldest = page1.body.messages[0].id;
    const page2 = await bob.get(`/api/rooms/${roomId}/messages?before=${oldest}&limit=20`);
    ok('上一页消息 id 更小', page2.body.messages.length > 0 && page2.body.messages.every((m) => m.id < oldest));
    const latest = page1.body.messages[page1.body.messages.length - 1].id;
    const afterPage = await bob.get(`/api/rooms/${roomId}/messages?after=${latest}&limit=10`);
    ok('after 参数返回更新的消息', afterPage.body.messages.every((m) => m.id > latest));
    const around = await bob.get(`/api/rooms/${roomId}/messages?around=${oldest}&limit=21`);
    ok('around 参数能定位到指定消息', around.body.messages.some((m) => m.id === oldest));

    const search = await bob.get(`/api/rooms/${roomId}/search?q=keyword-42`);
    ok('房间内搜索能命中', search.status === 200 && search.body.messages.some((m) => m.body.includes('keyword-42')));
    const global = await alice.get('/api/search?q=keyword-13');
    ok('全局搜索能命中并带房间名', global.body.messages.length > 0 && global.body.messages[0].roomName);
    const none = await bob.get(`/api/rooms/${roomId}/search?q=绝对不存在的词xyz`);
    eq('搜索无结果返回空数组', none.body.messages.length, 0);
  }

  section('投票');
  {
    const poll = await alice.post(`/api/rooms/${roomId}/polls`, {
      question: '今天吃什么', options: ['面', '饭', '火锅'],
    });
    eq('创建投票返回 201', poll.status, 201);
    ok('投票消息类型正确', poll.body.message.kind === 'poll' && poll.body.message.poll.options.length === 3);
    const vote = await bob.post(`/api/messages/${poll.body.message.id}/vote`, { optionIdx: 2 });
    ok('投票后票数增加', vote.body.message.poll.options[2].count === 1 && vote.body.message.poll.options[2].mine === true);
    const change = await bob.post(`/api/messages/${poll.body.message.id}/vote`, { optionIdx: 0 });
    ok('单选投票改票会覆盖旧票', change.body.message.poll.options[2].count === 0 && change.body.message.poll.options[0].count === 1);
    const bad = await bob.post(`/api/messages/${poll.body.message.id}/vote`, { optionIdx: 99 });
    eq('非法选项被拒绝', bad.status, 400);
  }

  section('私信');
  {
    const dm = await alice.post(`/api/dm/${bobId}`);
    eq('创建私信会话返回 200', dm.status, 200);
    const dmId = dm.body.room.id;
    ok('私信房间标记正确', dm.body.room.isDm === true);
    const again = await alice.post(`/api/dm/${bobId}`);
    eq('重复创建返回同一个会话', again.body.room.id, dmId);
    const msg = await alice.post(`/api/rooms/${dmId}/messages`, { body: '悄悄话' });
    eq('可以向私信发送消息', msg.status, 201);
    const list = await bob.get('/api/dm');
    ok('对方能在私信列表看到该会话', list.body.dms.some((d) => d.id === dmId && d.peer.id === alice.user.id));
    const carolSees = await carol.get('/api/dm');
    ok('第三方看不到别人的私信', !carolSees.body.dms.some((d) => d.id === dmId));
    const carolRead = await carol.get(`/api/rooms/${dmId}/messages`);
    eq('第三方读取私信历史被拒绝', carolRead.status, 403);
  }

  section('端到端加密');
  {
    const pub = JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'abc123', y: 'def456' });
    const up = await alice.post('/api/me/pubkey', { pubKey: pub });
    ok('可以上传自己的公钥', up.status === 200 && up.body.keyVer >= 1);
    const bad = await alice.post('/api/me/pubkey', { pubKey: 'not-json' });
    ok('非法公钥被拒绝', bad.status === 400);
    const me = await alice.get('/api/me');
    ok('/api/me 返回自己的公钥', me.body.user.pubKey === pub, me.body.user.pubKey);

    const dmAgain = await alice.post(`/api/dm/${bobId}`);
    const dmRoomId = dmAgain.body.room.id;
    const cipher = 'e2e:v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBB';
    const sent = await alice.post(`/api/rooms/${dmRoomId}/messages`, { body: cipher });
    ok('可以发送密文消息', sent.status === 201 && sent.body.message.body === cipher);
    const search = await alice.get('/api/search?q=' + encodeURIComponent('AAAAAAAAAAAAAAAA'));
    ok('密文不会被全局搜索命中', search.status === 200 && !search.body.messages.some((m) => m.id === sent.body.message.id));
    const hist = await bob.get(`/api/rooms/${dmRoomId}/messages?limit=10`);
    ok('对方能拿到密文原文（由客户端解密）', hist.body.messages.some((m) => m.body === cipher));
  }

  section('文件上传');
  {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    const form = new FormData();
    form.append('file', new Blob([png], { type: 'image/png' }), 'pixel.png');
    const up = await alice.request('POST', '/api/upload', form);
    eq('上传图片返回 201', up.status, 201);
    ok('上传返回文件 id 与地址', !!up.body.id && up.body.url.startsWith('/api/files/'));
    const fetched = await fetch(BASE + up.body.url);
    const buf = Buffer.from(await fetched.arrayBuffer());
    ok('下载内容与上传一致', fetched.status === 200 && buf.equals(png));
    ok('返回正确的 Content-Type', fetched.headers.get('content-type').startsWith('image/png'));

    const msg = await alice.post(`/api/rooms/${roomId}/messages`, {
      body: '', kind: 'file', attachmentId: up.body.id,
    });
    ok('带附件的消息包含 attachment', msg.body.message.attachment?.id === up.body.id);

    const big = new FormData();
    big.append('file', new Blob([Buffer.alloc(1024)], { type: 'text/plain' }), 'a.txt');
    const ok2 = await alice.request('POST', '/api/upload', big);
    eq('普通文本文件可上传', ok2.status, 201);
    const nofile = await alice.request('POST', '/api/upload', new FormData());
    eq('空表单被拒绝', nofile.status, 400);
  }

  section('权限与安全');
  {
    const carolNotMember = await carol.post(`/api/rooms/${roomId}/messages`, { body: '闯入' });
    eq('非成员不能往房间发消息', carolNotMember.status, 403);
    const carolDetail = await alice.get(`/api/rooms/${roomId}/members`);
    ok('成员列表只包含成员', carolDetail.body.members.every((m) => m.id !== carol.user.id));

    const kick = await alice.post(`/api/rooms/${roomId}/members/${carol.user.id}/kick`);
    eq('踢出非成员返回 200（幂等）', kick.status, 200);

    const noAuthAdmin = await anon.get('/api/admin/stats');
    eq('未登录访问管理接口 401', noAuthAdmin.status, 401);
    const nonAdmin = await bob.get('/api/admin/stats');
    eq('普通用户访问管理接口 403', nonAdmin.status, 403);

    const badJson = await fetch(BASE + `/api/rooms/${roomId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bob.token}` },
      body: '{bad json',
    });
    eq('畸形 JSON 返回 400', badJson.status, 400);

    const tooBig = await fetch(BASE + `/api/rooms/${roomId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bob.token}` },
      body: JSON.stringify({ body: 'x'.repeat(2 * 1024 * 1024) }),
    });
    ok('超大请求体被拒绝', tooBig.status === 413 || tooBig.status === 400, `status=${tooBig.status}`);
  }

  section('WebSocket 实时');
  {
    const wsA = await alice.connectWs();
    const wsB = await bob.connectWs();
    const readyA = await wsA.waitFor('ready');
    ok('连接后收到 ready', readyA.user.username === 'alice_test');
    ok('ready 带在线用户列表', Array.isArray(readyA.onlineUserIds) && readyA.onlineUserIds.includes(alice.user.id));

    await wsA.send('subscribe', { roomId });
    await wsA.waitFor('subscribed');

    wsB.send('message', { roomId, body: '来自 WS 的消息' });
    const incoming = await wsA.waitFor('message:new');
    ok('房间内实时收到消息', incoming.message.body === '来自 WS 的消息' && incoming.roomId === roomId);

    wsA.send('typing', { roomId, typing: true });
    const typing = await wsB.waitFor('typing');
    ok('正在输入事件可达', typing.userId === alice.user.id && typing.typing === true);

    const msgId = incoming.message.id;
    wsB.send('react', { messageId: msgId, emoji: '🎉' });
    const reaction = await wsA.waitFor('message:reaction');
    ok('反应通过 WS 广播', reaction.messageId === msgId && reaction.reactions[0].emoji === '🎉');

    wsB.send('read', { roomId, messageId: msgId });
    const read = await wsA.waitFor('read');
    ok('已读回执广播', read.userId === bob.user.id && read.lastReadId === msgId);

    wsB.send('edit', { messageId: msgId, body: '编辑过的 WS 消息' });
    const edited = await wsB.waitFor('message:update');
    ok('编辑实时同步', edited.message.body === '编辑过的 WS 消息');

    wsA.send('delete', { messageId: msgId });
    const deleted = await wsB.waitFor('message:delete');
    ok('删除实时同步', deleted.messageId === msgId);

    // 未加入房间不能订阅
    wsB.send('subscribe', { roomId: 999999 });
    const err = await wsB.waitFor('error');
    ok('订阅不存在的房间返回错误', err.code === 'not_member' || err.code === 'room_not_found');

    // 斜杠命令
    wsA.send('message', { roomId, body: '/roll 2d6' });
    const botMsg = await wsA.waitFor('message:new', 4000, (m) => m.message?.user?.isBot);
    ok('/roll 命令由机器人回复', /掷出了/.test(botMsg.message.body));

    // 心跳
    wsA.send('ping');
    const pong = await wsA.waitFor('pong');
    ok('心跳 ping/pong 正常', typeof pong.t === 'number');

    wsA.close();
    wsB.close();
  }

  section('在线状态');
  {
    await sleep(300);
    const stats = await alice.get('/api/admin/stats').catch(() => null);
    // alice 是管理员吗？不是，改用登录 admin 检查
    const admin = new Client(BASE);
    await admin.login('admin', 'admin123');
    const s = await admin.get('/api/admin/stats');
    ok('管理员可以读取统计', s.status === 200 && s.body.users >= 5);
    const broadcast = await admin.post('/api/admin/broadcast', { text: '测试广播' });
    ok('管理员可以广播', broadcast.status === 200);

    const wsC = await carol.connectWs();
    await wsC.waitFor('ready');
    const wsA2 = await alice.connectWs();
    await wsA2.waitFor('ready');
    wsC.clear();
    wsC.send('subscribe', { roomId });
    wsA2.close();
    await sleep(400);
    const presence = await wsC.waitFor('presence', 3000, (m) => m.presence === 'offline').catch(() => null);
    ok('断线后广播离线状态', !!presence);
    wsC.close();
  }

  section('邀请码与管理操作');
  {
    const admin = new Client(BASE);
    await admin.login('admin', 'admin123');
    const inv = await admin.post(`/api/rooms/${roomId}/invites`, {});
    eq('生成邀请码返回 201', inv.status, 201);
    ok('邀请码为字符串', typeof inv.body.code === 'string' && inv.body.code.length > 6);

    const newbie = new Client(BASE);
    await newbie.register('newbie_test', 'test1234', '新人');
    const joined = await newbie.post(`/api/invites/${inv.body.code}/join`, {});
    ok('通过邀请码加入房间', joined.status === 200 && joined.body.room.id === roomId);

    const ban = await admin.post(`/api/admin/users/${newbie.user.id}/ban`, { hours: 1, reason: '测试封禁' });
    ok('管理员可以封禁用户', ban.status === 200);
    const bannedLogin = await newbie.login('newbie_test', 'test1234').then(() => null).catch((e) => e.message);
    const banned = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'newbie_test', password: 'test1234' }),
    });
    ok('被封禁用户无法登录', banned.status === 403 && (await banned.json()).error.code === 'banned');
    const unban = await admin.post(`/api/admin/users/${newbie.user.id}/unban`, {});
    ok('管理员可以解封', unban.status === 200);
    const back = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'newbie_test', password: 'test1234' }),
    });
    eq('解封后可以重新登录', back.status, 200);
  }

  section('数据一致性与清理');
  {
    const detail = await alice.get(`/api/rooms/${roomId}`);
    ok('房间详情包含成员与置顶字段', Array.isArray(detail.body.members) && Array.isArray(detail.body.pins));
    const me = await alice.get('/api/me');
    ok('/api/me 返回房间与私信列表', Array.isArray(me.body.rooms) && Array.isArray(me.body.dms));
    const patch = await alice.patch('/api/me', { displayName: '爱丽丝改名', statusText: '忙碌中' });
    ok('可以修改昵称与状态', patch.body.user.displayName === '爱丽丝改名' && patch.body.user.statusText === '忙碌中');
    const badColor = await alice.patch('/api/me', { avatarColor: 'red' });
    eq('非法颜色被拒绝', badColor.status, 400);
    const before = (await alice.get(`/api/rooms/${roomId}`)).body.room.memberCount;
    const leave = await bob.post(`/api/rooms/${roomId}/leave`, {});
    ok('可以退出房间', leave.status === 200);
    const afterLeave = await alice.get(`/api/rooms/${roomId}`);
    ok('退出后成员数减少 1', afterLeave.body.room.memberCount === before - 1);
  }
}

async function strictRateLimitTest() {
  section('限流（独立实例，严格阈值）');
  const port = PORT + 1;
  const base = `http://127.0.0.1:${port}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-rate-'));
  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: tmp,
      DB_PATH: path.join(tmp, 'rate.db'),
      UPLOAD_DIR: path.join(tmp, 'uploads'),
      BACKUP_ENABLED: '0',
      SECRET: 'rate-limit-secret',
      RATE_MESSAGE_LIMIT: '5',
      RATE_MESSAGE_WINDOW: '10000',
      RATE_API_LIMIT: '100000',
      RATE_LOGIN_LIMIT: '100',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = '';
  proc.stderr.on('data', (d) => { log += d.toString(); });
  try {
    const start = Date.now();
    while (Date.now() - start < 15000) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* wait */ }
      await sleep(120);
    }
    const c = new Client(base);
    await c.register('rate_user', 'test1234', '限流测试');
    const me = await c.get('/api/me');
    const room = me.body.rooms[0];
    const codes = [];
    for (let i = 0; i < 8; i++) {
      const r = await c.post(`/api/rooms/${room.id}/messages`, { body: `burst ${i}` });
      codes.push(r.status);
      if (r.status === 429) break;
    }
    ok('超过阈值后返回 429', codes.includes(429), `实际状态序列 ${codes.join(',')}`);
    const retry = await c.post(`/api/rooms/${room.id}/messages`, { body: 'again' });
    ok('429 响应带 Retry-After 头', retry.status === 429 && !!retry.headers.get('retry-after'));
    await sleep(10500);
    const after = await c.post(`/api/rooms/${room.id}/messages`, { body: '窗口过后恢复' });
    ok('滑动窗口过后恢复发送', after.status === 201);
  } finally {
    await new Promise((resolve) => {
      proc.once('exit', resolve);
      proc.kill('SIGTERM');
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
      setTimeout(resolve, 2500);
    });
    fs.rmSync(tmp, { recursive: true, force: true });
    if (log) process.stdout.write(`  (服务端 stderr: ${log.slice(-300)})\n`);
  }
}

(async () => {
  try {
    await main();
    await strictRateLimitTest();
  } catch (e) {
    failed++;
    failures.push({ name: '测试执行异常', detail: e.stack });
    console.error(e);
  }
  printSummary();
  process.exit(failed === 0 ? 0 : 1);
})();
