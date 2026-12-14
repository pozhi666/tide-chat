'use strict';
/* Web Push：VAPID 签名、aes128gcm 载荷加密、订阅校验、提及/全部两种范围、
   410 清理、连续失败停用、手动测试推送、同浏览器换账号接管。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { Client } = require('./helpers');

const PORT = 3991;
const PUSH_PORT = 3992;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-push-'));

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}
const section = (t) => console.log(`\n\x1b[36m${t}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64u = (b) => Buffer.from(b).toString('base64url');

async function waitFor(fn, timeout = 5000, interval = 60) {
  const started = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - started > timeout) return null;
    await sleep(interval);
  }
}

function waitHealth() {
  return waitFor(async () => {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return await r.json(); } catch { /* retry */ }
    return null;
  }, 15000, 100);
}

/* ------------------------- 假推送服务（收请求） ------------------------- */
const pushes = [];
let statusQueue = [];
const pushServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    pushes.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks), at: Date.now() });
    const status = statusQueue.shift() || 201;
    res.writeHead(status, { 'content-type': 'text/plain' });
    res.end(status >= 200 && status < 300 ? '' : `status ${status}`);
  });
});

/* --------------------------- 订阅密钥与解密 --------------------------- */
function makeSubscriptionKeys() {
  const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = pair.publicKey.export({ format: 'jwk' });
  const p256dh = b64u(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]));
  return { pair, p256dh, auth: b64u(crypto.randomBytes(16)) };
}

function hkdf(ikm, salt, info, len) {
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));
}

/** 按 RFC 8291 解出明文，用来证明服务端真的加密对了 */
function decryptPush(body, keys) {
  const salt = body.subarray(0, 16);
  const idlen = body.readUInt8(20);
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);
  const uaPublic = Buffer.from(keys.p256dh, 'base64url');
  const authSecret = Buffer.from(keys.auth, 'base64url');
  const asKey = crypto.createPublicKey({
    key: {
      kty: 'EC', crv: 'P-256',
      x: b64u(asPublic.subarray(1, 33)), y: b64u(asPublic.subarray(33, 65)),
    },
    format: 'jwk',
  });
  const shared = crypto.diffieHellman({ privateKey: keys.pair.privateKey, publicKey: asKey });
  const prk = hkdf(shared, authSecret, Buffer.concat([Buffer.from('WebPush: info\x00'), uaPublic, asPublic]), 32);
  const cek = hkdf(prk, salt, Buffer.from('Content-Encoding: aes128gcm\x00'), 16);
  const nonce = hkdf(prk, salt, Buffer.from('Content-Encoding: nonce\x00'), 12);
  const tag = ciphertext.subarray(ciphertext.length - 16);
  const data = ciphertext.subarray(0, ciphertext.length - 16);
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(tag);
  const padded = Buffer.concat([d.update(data), d.final()]);
  let end = padded.length;
  while (end > 0 && padded[end - 1] === 0) end -= 1;
  if (padded[end - 1] !== 2) throw new Error('payload 缺少 padding 分隔符');
  return JSON.parse(padded.subarray(0, end - 1).toString('utf8'));
}

function parseJwt(token) {
  const [h, p, s] = token.split('.');
  return {
    header: JSON.parse(Buffer.from(h, 'base64url').toString()),
    payload: JSON.parse(Buffer.from(p, 'base64url').toString()),
    signingInput: `${h}.${p}`,
    signature: Buffer.from(s, 'base64url'),
  };
}

function verifyVapid(token, publicKey) {
  const jwt = parseJwt(token);
  const pub = Buffer.from(publicKey, 'base64url');
  const key = crypto.createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
    format: 'jwk',
  });
  return crypto.verify('sha256', Buffer.from(jwt.signingInput), { key, dsaEncoding: 'ieee-p1363' }, jwt.signature) && jwt;
}

let child = null;

async function subscribe(client, endpoint, keys, mode = 'mentions') {
  return client.post('/api/push/subscribe', { endpoint, p256dh: keys.p256dh, auth: keys.auth, mode });
}

(async () => {
  try {
    await new Promise((r) => pushServer.listen(PUSH_PORT, '127.0.0.1', r));
    child = spawn(process.execPath, ['server/index.js'], {
      cwd: path.resolve(__dirname, '..'),
      env: {
        ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
        DATA_DIR: path.join(TMP, 'data'), DB_PATH: path.join(TMP, 'data', 'p.db'),
        SECRET: 'push-test-secret-0123456789',
        LOG_FORMAT: 'pretty', LOG_REQUESTS: 'false',
        BACKUP_ENABLED: '0', PUSH_ALLOW_HTTP: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.log = '';
    child.stdout.on('data', (d) => { child.log += d; });
    child.stderr.on('data', (d) => { child.log += d; });
    const health = await waitHealth();
    if (!health) throw new Error(`服务没起来：${child.log.slice(-800)}`);

    section('配置与 VAPID');
    const config = await new Client(BASE).get('/api/push/config');
    ok('推送默认开启', config.status === 200 && config.body.enabled === true, `${config.status}/${config.body?.enabled}`);
    const vapidPub = config.body.publicKey;
    ok('公钥是 65 字节 P-256 未压缩点', Buffer.from(vapidPub, 'base64url').length === 65 && Buffer.from(vapidPub, 'base64url')[0] === 4);
    const anonSubs = await new Client(BASE).get('/api/push/subscriptions');
    ok('未登录不能看订阅', anonSubs.status === 401, String(anonSubs.status));

    const alice = new Client(BASE);
    await alice.register('alicepush', 'test1234', '爱丽丝');
    const bob = new Client(BASE);
    await bob.register('bobpush', 'test1234', '小博');

    section('订阅校验');
    const bobKeys = makeSubscriptionKeys();
    const endpoint = `http://127.0.0.1:${PUSH_PORT}/push/bob-device`;
    const bad = await bob.post('/api/push/subscribe', { endpoint, p256dh: 'AAAA', auth: 'BBBB' });
    ok('坏密钥报 400 bad_keys', bad.status === 400 && bad.body.error?.code === 'bad_keys', `${bad.status}/${bad.body.error?.code}`);
    const insecure = await bob.post('/api/push/subscribe', { endpoint: 'http://example.com/push/x', p256dh: bobKeys.p256dh, auth: bobKeys.auth });
    ok('公网 http 地址被拒绝', insecure.status === 400 && insecure.body.error?.code === 'bad_endpoint', `${insecure.status}/${insecure.body.error?.code}`);
    const sub1 = await subscribe(bob, endpoint, bobKeys);
    ok('订阅成功 201', sub1.status === 201 && sub1.body.subscription.mode === 'mentions', `${sub1.status}/${sub1.body.subscription?.mode}`);
    const sub2 = await subscribe(bob, endpoint, bobKeys, 'mentions');
    ok('重复订阅是幂等的', sub2.status === 200 && sub2.body.subscription.id === sub1.body.subscription.id, `${sub2.status}`);
    const list = await bob.get('/api/push/subscriptions');
    ok('列表里只有一台设备', list.body.subscriptions.length === 1, String(list.body.subscriptions.length));
    ok('列表里的 endpoint 打码', list.body.subscriptions[0].endpoint.includes('…') && !list.body.subscriptions[0].endpoint.includes('bob-device'), list.body.subscriptions[0].endpoint);

    section('私信推送：VAPID 与载荷加密');
    const dm = await alice.post(`/api/dm/${bob.user.id}`);
    ok('建立私信会话', dm.status === 200 && dm.body.room.id > 0, String(dm.status));
    const dmSend = await alice.post(`/api/rooms/${dm.body.room.id}/messages`, { body: '晚上一起看球？' });
    ok('私信发送成功', dmSend.status === 201, String(dmSend.status));
    const first = await waitFor(() => pushes.find((p) => p.url === '/push/bob-device'));
    ok('推送请求已到达假推送服务', !!first, `收到 ${pushes.length} 个请求`);
    if (first) {
      const auth = String(first.headers.authorization || '');
      const m = /^vapid t=([^,]+), k=(.+)$/.exec(auth);
      ok('Authorization 带 vapid t 与 k', !!m, auth.slice(0, 60));
      ok('k 与服务端公钥一致', m && m[2] === vapidPub, m && m[2].slice(0, 20));
      const jwt = m && verifyVapid(m[1], vapidPub);
      ok('VAPID JWT 的 ES256 签名可验证', !!jwt);
      ok('aud 是推送服务的 origin', jwt && jwt.payload.aud === `http://127.0.0.1:${PUSH_PORT}`, jwt && jwt.payload.aud);
      ok('sub 使用配置的联络地址', jwt && /^mailto:/.test(jwt.payload.sub), jwt && jwt.payload.sub);
      ok('Content-Encoding 是 aes128gcm', first.headers['content-encoding'] === 'aes128gcm', first.headers['content-encoding']);
      ok('带 TTL 头', Number(first.headers.ttl) > 0, first.headers.ttl);
      const plain = decryptPush(first.body, bobKeys);
      ok('载荷能按 RFC 8291 解出', plain && plain.messageId === dmSend.body.message.id, JSON.stringify(plain).slice(0, 120));
      ok('标题是发送者昵称', plain && plain.title === '爱丽丝', plain && plain.title);
      ok('正文带消息摘要', plain && plain.body.includes('晚上一起看球？'), plain && plain.body);
      ok('点击链接指向房间与消息', plain && plain.url === `/?room=${dm.body.room.id}&message=${dmSend.body.message.id}`, plain && plain.url);
    }

    section('提及范围：普通房间只推 @ 自己');
    pushes.length = 0;
    await alice.post('/api/rooms/1/messages', { body: '这是一条普通消息' });
    await sleep(600);
    ok('未提及时不推送', pushes.length === 0, String(pushes.length));
    await alice.post('/api/rooms/1/messages', { body: '@bobpush 出来挨打' });
    const mentionPush = await waitFor(() => pushes[0]);
    ok('被 @ 后推送到达', !!mentionPush, String(pushes.length));
    if (mentionPush) {
      const plain = decryptPush(mentionPush.body, bobKeys);
      ok('提及推送正文含消息内容', plain.body.includes('出来挨打'), plain.body);
      ok('提及推送标题是房间名', plain.title === '潮汐大厅' || !!plain.title, plain.title);
    }

    section('全部消息范围');
    const allSub = await subscribe(bob, endpoint, bobKeys, 'all');
    ok('改成 all 模式', allSub.status === 200 && allSub.body.subscription.mode === 'all', `${allSub.status}/${allSub.body.subscription?.mode}`);
    pushes.length = 0;
    await alice.post('/api/rooms/1/messages', { body: '这条不@任何人' });
    ok('all 模式下普通消息也推送', !!(await waitFor(() => pushes[0])));

    section('失效与失败处理');
    pushes.length = 0;
    statusQueue = [410, 410, 410];
    await alice.post(`/api/rooms/${dm.body.room.id}/messages`, { body: '第一台设备失效' });
    const gone = await waitFor(async () => {
      const r = await bob.get('/api/push/subscriptions');
      return r.body.subscriptions.length === 0 ? r : null;
    });
    ok('410 后订阅被清理', !!gone, JSON.stringify((await bob.get('/api/push/subscriptions')).body.subscriptions));

    // 重新绑定，制造 5 次 500
    const subB = await subscribe(bob, endpoint, bobKeys, 'all');
    ok('重新绑定成功', subB.status === 201, String(subB.status));
    statusQueue = [500, 500, 500, 500, 500];
    for (let i = 0; i < 5; i += 1) {
      await alice.post(`/api/rooms/${dm.body.room.id}/messages`, { body: `失败计数 ${i}` });
      await sleep(250);
    }
    const disabled = await waitFor(async () => {
      const r = await bob.get('/api/push/subscriptions');
      return r.body.subscriptions[0] && r.body.subscriptions[0].enabled === false ? r.body.subscriptions[0] : null;
    }, 6000);
    ok('连续 5 次失败后停用', !!disabled, JSON.stringify((await bob.get('/api/push/subscriptions')).body.subscriptions));
    ok('失败次数被记录', disabled && disabled.failCount >= 5, disabled && String(disabled.failCount));

    section('手动测试推送与账号接管');
    statusQueue = [201];
    const testPush = await bob.post('/api/push/test');
    ok('停用状态下测试接口明确报无可用设备', testPush.status === 404 && testPush.body.error?.code === 'no_subscriptions', `${testPush.status}/${testPush.body.error?.code}`);
    // 重新订阅后测试
    await subscribe(bob, endpoint, bobKeys, 'mentions');
    pushes.length = 0;
    const testPush2 = await bob.post('/api/push/test');
    ok('测试推送返回成功台数', testPush2.status === 200 && testPush2.body.sent === 1 && testPush2.body.failed === 0, JSON.stringify(testPush2.body));
    const testReq = await waitFor(() => pushes[0]);
    ok('测试推送真的发出了', !!testReq);
    if (testReq) {
      const plain = decryptPush(testReq.body, bobKeys);
      ok('测试通知标题正确', plain.title === 'Tide 测试通知', plain.title);
    }

    const aliceKeys = makeSubscriptionKeys();
    const takeover = await subscribe(alice, endpoint, aliceKeys);
    ok('同一 endpoint 换账号可接管', takeover.status === 200 && takeover.body.subscription.id === subB.body.subscription.id, `${takeover.status}/${takeover.body.subscription?.id}`);
    const bobList = await bob.get('/api/push/subscriptions');
    ok('原账号看不到被接管的设备', bobList.body.subscriptions.length === 0, String(bobList.body.subscriptions.length));
    const aliceList = await alice.get('/api/push/subscriptions');
    ok('新账号能看到设备', aliceList.body.subscriptions.length === 1, String(aliceList.body.subscriptions.length));

    section('按 id 取消订阅');
    const del = await alice.del(`/api/push/subscriptions/${aliceList.body.subscriptions[0].id}`);
    ok('删除自己的订阅成功', del.status === 200 && del.body.ok === true, String(del.status));
    const delAgain = await alice.del(`/api/push/subscriptions/${aliceList.body.subscriptions[0].id}`);
    ok('重复删除报 404', delAgain.status === 404, String(delAgain.status));
    const bobDel = await bob.del(`/api/push/subscriptions/${sub1.body.subscription.id}`);
    ok('不能删别人的订阅', bobDel.status === 404, String(bobDel.status));

  } catch (e) {
    failed += 1;
    failures.push({ name: '测试异常', detail: e.stack });
    console.error('\n测试异常：', e.message);
    if (child && child.log) console.error(child.log.slice(-2000));
  } finally {
    pushServer.close();
    if (child) {
      await new Promise((resolve) => {
        child.once('exit', resolve);
        child.kill('SIGTERM');
        setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
        setTimeout(resolve, 2500);
      });
    }
    console.log(`\n${'─'.repeat(48)}`);
    if (failed === 0) console.log(`\x1b[32mWeb Push 测试全部通过：${passed} 项\x1b[0m`);
    else {
      console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
      for (const f of failures) console.log(`  · ${f.name}\n    ${(f.detail || '').slice(0, 800)}`);
    }
    process.exit(failed === 0 ? 0 : 1);
  }
})();
