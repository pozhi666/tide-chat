'use strict';
/* WebAuthn/通行密钥：注册、登录、挑战一次性、origin/rpId/签名/计数器校验、
   凭证管理、数量上限、游客/越权、审计。签名使用真实 ECDSA P-256。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { Client } = require('./helpers');

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
const RP_ID = 'tide.test';
const ORIGIN = 'http://localhost:3999';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-webauthn-'));
const DATA = path.join(TMP, 'data');
const DB_PATH = path.join(DATA, 'w.db');
const SECRET = 'webauthn-test-secret-0123456789';
process.env.DATA_DIR = DATA;
process.env.DB_PATH = DB_PATH;
process.env.SECRET = SECRET;
process.env.BACKUP_ENABLED = '0';
process.env.WEBAUTHN_ENABLED = '1';
process.env.WEBAUTHN_RP_ID = RP_ID;
process.env.WEBAUTHN_ORIGIN = ORIGIN;
process.env.WEBAUTHN_MAX_CREDENTIALS = '2';

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}
const section = (t) => console.log(`\n\x1b[36m${t}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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

/* --------------------------- CBOR 编码（测试侧） --------------------------- */

function cborHead(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b;
}
function cbor(value) {
  if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value]);
  if (typeof value === 'string') { const b = Buffer.from(value, 'utf8'); return Buffer.concat([cborHead(3, b.length), b]); }
  if (typeof value === 'boolean') return Buffer.from([value ? 0xf5 : 0xf4]);
  if (value === null) return Buffer.from([0xf6]);
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value >= 0) return cborHead(0, value);
    if (Number.isInteger(value) && value < 0) return cborHead(1, -1 - value);
    throw new Error('测试 CBOR 只支持整数');
  }
  if (Array.isArray(value)) return Buffer.concat([cborHead(4, value.length), ...value.map(cbor)]);
  if (value instanceof Map) {
    const parts = [cborHead(5, value.size)];
    for (const [k, v] of value) parts.push(cbor(k), cbor(v));
    return Buffer.concat(parts);
  }
  throw new Error('测试 CBOR 不支持的类型');
}
const b64 = (b) => Buffer.from(b).toString('base64url');
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
function u32(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; }
function u16(n) { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; }

/* --------------------------- 伪造认证器 --------------------------- */

function newKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { publicKey, privateKey, jwk: publicKey.export({ format: 'jwk' }) };
}
function coseKey(jwk) {
  return cbor(new Map([
    [1, 2], [3, -7], [-1, 1],
    [-2, Buffer.from(jwk.x, 'base64url')],
    [-3, Buffer.from(jwk.y, 'base64url')],
  ]));
}
function authData({ rpId = RP_ID, flags, signCount, credId, cose }) {
  let buf = Buffer.concat([sha256(Buffer.from(rpId)), Buffer.from([flags]), u32(signCount)]);
  if (flags & 0x40) {
    buf = Buffer.concat([buf, Buffer.alloc(16), u16(credId.length), credId, cose]);
  }
  return buf;
}
function clientData(type, challenge, origin = ORIGIN) {
  return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
}
function regCredential(challenge, key, opts = {}) {
  const credId = opts.credId || crypto.randomBytes(16);
  const flags = opts.flags ?? 0x45;
  const data = authData({ rpId: opts.rpId || RP_ID, flags, signCount: opts.signCount || 1, credId, cose: coseKey(key.jwk) });
  const cd = clientData('webauthn.create', challenge, opts.origin || ORIGIN);
  const att = cbor(new Map([['fmt', opts.fmt || 'none'], ['attStmt', new Map()], ['authData', data]]));
  return {
    id: b64(credId),
    rawId: b64(credId),
    type: 'public-key',
    response: {
      clientDataJSON: b64(cd),
      attestationObject: b64(att),
      transports: ['internal'],
    },
  };
}
function assertion(challenge, credId, privateKey, opts = {}) {
  const flags = opts.flags ?? 0x05;
  const data = authData({ rpId: opts.rpId || RP_ID, flags, signCount: opts.signCount ?? 2 });
  const cd = clientData('webauthn.get', challenge, opts.origin || ORIGIN);
  const signed = Buffer.concat([data, sha256(cd)]);
  const signature = crypto.sign('sha256', signed, { key: privateKey, dsaEncoding: 'der' });
  return {
    id: b64(credId),
    rawId: b64(credId),
    type: 'public-key',
    response: {
      clientDataJSON: b64(cd),
      authenticatorData: b64(data),
      signature: b64(signature),
      userHandle: b64(Buffer.from('1')),
    },
  };
}
function registerBody(challenge, credential, password = 'test1234', name = '测试钥匙') {
  return { challenge, password, name, credential };
}

let child = null;
(async () => {
  try {
    child = spawn(process.execPath, ['server/index.js'], {
      cwd: path.resolve(__dirname, '..'),
      env: {
        ...process.env,
        PORT: String(PORT),
        HOST: '127.0.0.1',
        DATA_DIR: DATA,
        DB_PATH,
        SECRET,
        PUBLIC_URL: ORIGIN,
        LOG_FORMAT: 'pretty',
        LOG_REQUESTS: 'false',
        BACKUP_ENABLED: '0',
        WEBAUTHN_ENABLED: '1',
        WEBAUTHN_RP_ID: RP_ID,
        WEBAUTHN_ORIGIN: ORIGIN,
        WEBAUTHN_MAX_CREDENTIALS: '2',
        RATE_WEBAUTHN_LIMIT: '1000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.log = '';
    child.stdout.on('data', (d) => { child.log += d; });
    child.stderr.on('data', (d) => { child.log += d; });
    const health = await waitHealth();
    if (!health) throw new Error(`服务没起来：${child.log.slice(-1200)}`);
    ok('健康检查报告当前版本', health.version === require('../package.json').version, health.version);

    const anon = new Client(BASE);
    const alice = new Client(BASE);
    await alice.register('alice-wa', 'test1234', 'Alice Passkey');

    section('元信息与入口');
    const meta = await anon.get('/api/meta');
    ok('meta 标出通行密钥开关', meta.body.features.webauthn === true, JSON.stringify(meta.body.features));
    ok('未登录不能看自己的通行密钥', (await anon.get('/api/me/webauthn')).status === 401);
    const initial = await alice.get('/api/me/webauthn');
    ok('初始没有通行密钥', initial.status === 200 && initial.body.credentials.length === 0, JSON.stringify(initial.body));

    section('注册挑战与凭证');
    const opt1 = await alice.post('/api/me/webauthn/options', {});
    ok('注册选项返回挑战', opt1.status === 200 && typeof opt1.body.challenge === 'string' && opt1.body.challenge.length >= 40, JSON.stringify(opt1.body).slice(0, 120));
    ok('RP ID 与用户信息正确', opt1.body.publicKey.rp.id === RP_ID
      && opt1.body.publicKey.user.name === 'alice-wa'
      && opt1.body.publicKey.authenticatorSelection.userVerification === 'required', JSON.stringify(opt1.body.publicKey.rp));
    ok('算法只给 ES256', opt1.body.publicKey.pubKeyCredParams.length === 1 && opt1.body.publicKey.pubKeyCredParams[0].alg === -7);
    const key1 = newKey();
    const badPw = await alice.post('/api/me/webauthn/register', registerBody(opt1.body.challenge, regCredential(opt1.body.challenge, key1), 'wrong'));
    ok('注册要求当前密码', badPw.status === 403 && badPw.body.error.code === 'bad_password', `${badPw.status}/${badPw.body.error?.code}`);
    // 密码错误不消费挑战，同一个挑战还能继续注册
    const reg1 = await alice.post('/api/me/webauthn/register', registerBody(opt1.body.challenge, regCredential(opt1.body.challenge, key1)));
    ok('通行密钥注册成功', reg1.status === 200 && reg1.body.credential.id, `${reg1.status}/${JSON.stringify(reg1.body).slice(0, 160)}`);
    const credId1 = Buffer.from(reg1.body.credential.id, 'base64url');
    const list1 = await alice.get('/api/me/webauthn');
    ok('列表里有刚注册的钥匙', list1.body.credentials.length === 1 && list1.body.credentials[0].id === reg1.body.credential.id);
    ok('列表不泄露公钥', list1.body.credentials[0].public_key === undefined && list1.body.credentials[0].publicKey === undefined);
    const reuseReg = await alice.post('/api/me/webauthn/register', registerBody(opt1.body.challenge, regCredential(opt1.body.challenge, key1)));
    ok('注册挑战只能消费一次', reuseReg.status === 400 && reuseReg.body.error.code === 'webauthn_challenge_invalid', `${reuseReg.status}/${reuseReg.body.error?.code}`);

    const opt2 = await alice.post('/api/me/webauthn/options', {});
    ok('再次注册会排除已有凭证', opt2.body.publicKey.excludeCredentials.some((x) => x.id === reg1.body.credential.id));
    const badOrigin = await alice.post('/api/me/webauthn/register',
      registerBody(opt2.body.challenge, regCredential(opt2.body.challenge, key1, { origin: 'http://evil.test' })));
    ok('注册拒绝错误 origin', badOrigin.status === 400 && badOrigin.body.error.code === 'webauthn_bad_origin', `${badOrigin.status}/${badOrigin.body.error?.code}`);

    const opt3 = await alice.post('/api/me/webauthn/options', {});
    const badRp = await alice.post('/api/me/webauthn/register',
      registerBody(opt3.body.challenge, regCredential(opt3.body.challenge, key1, { rpId: 'evil.test' })));
    ok('注册拒绝错误 rpId', badRp.status === 400 && badRp.body.error.code === 'webauthn_bad_rp', `${badRp.status}/${badRp.body.error?.code}`);

    const opt4 = await alice.post('/api/me/webauthn/options', {});
    const badAtt = await alice.post('/api/me/webauthn/register',
      registerBody(opt4.body.challenge, regCredential(opt4.body.challenge, key1, { fmt: 'packed' })));
    ok('只接受 attestation=none', badAtt.status === 400 && badAtt.body.error.code === 'webauthn_bad_attestation', `${badAtt.status}/${badAtt.body.error?.code}`);

    section('登录挑战与签名');
    const noCred = await anon.post('/api/auth/webauthn/options', { username: 'nobody-wa' });
    ok('不存在的账号返回通用错误', noCred.status === 400 && noCred.body.error.code === 'webauthn_no_credentials', `${noCred.status}/${noCred.body.error?.code}`);
    const loginOpt1 = await anon.post('/api/auth/webauthn/options', { username: 'alice-wa' });
    ok('登录选项带上允许的凭证', loginOpt1.status === 200
      && loginOpt1.body.publicKey.allowCredentials.some((x) => x.id === reg1.body.credential.id)
      && loginOpt1.body.publicKey.userVerification === 'required', `${loginOpt1.status}/${JSON.stringify(loginOpt1.body).slice(0, 160)}`);
    const badSig = await anon.post('/api/auth/webauthn/verify', {
      challenge: loginOpt1.body.challenge,
      credential: assertion(loginOpt1.body.challenge, credId1, newKey().privateKey),
    });
    ok('错误私钥的签名被拒', badSig.status === 401 && badSig.body.error.code === 'webauthn_bad_signature', `${badSig.status}/${badSig.body.error?.code}`);

    const loginOpt2 = await anon.post('/api/auth/webauthn/options', { username: 'alice-wa' });
    const login1 = await anon.post('/api/auth/webauthn/verify', {
      challenge: loginOpt2.body.challenge,
      credential: assertion(loginOpt2.body.challenge, credId1, key1.privateKey, { signCount: 5 }),
    });
    ok('正确签名能换到会话', login1.status === 200 && login1.body.token && login1.body.user.username === 'alice-wa', `${login1.status}/${JSON.stringify(login1.body).slice(0, 160)}`);
    const reuseLogin = await anon.post('/api/auth/webauthn/verify', {
      challenge: loginOpt2.body.challenge,
      credential: assertion(loginOpt2.body.challenge, credId1, key1.privateKey, { signCount: 6 }),
    });
    ok('登录挑战只能消费一次', reuseLogin.status === 400 && reuseLogin.body.error.code === 'webauthn_challenge_invalid', `${reuseLogin.status}/${reuseLogin.body.error?.code}`);

    const loginOpt3 = await anon.post('/api/auth/webauthn/options', { username: 'alice-wa' });
    const replay = await anon.post('/api/auth/webauthn/verify', {
      challenge: loginOpt3.body.challenge,
      credential: assertion(loginOpt3.body.challenge, credId1, key1.privateKey, { signCount: 5 }),
    });
    ok('签名计数回退被拒', replay.status === 401 && replay.body.error.code === 'webauthn_counter', `${replay.status}/${replay.body.error?.code}`);

    const loginOpt4 = await anon.post('/api/auth/webauthn/options', { username: 'alice-wa' });
    const login2 = await anon.post('/api/auth/webauthn/verify', {
      challenge: loginOpt4.body.challenge,
      credential: assertion(loginOpt4.body.challenge, credId1, key1.privateKey, { signCount: 6 }),
    });
    ok('计数器前进后可以登录', login2.status === 200 && login2.body.token, `${login2.status}/${login2.body.error?.code}`);
    const aliceToken = new Client(BASE);
    aliceToken.token = login2.body.token;
    const listAfterLogin = await aliceToken.get('/api/me/webauthn');
    ok('登录后能看到最后使用时间', listAfterLogin.body.credentials[0].lastUsedAt > 0, JSON.stringify(listAfterLogin.body.credentials[0]));

    const wrongChallenge = await anon.post('/api/auth/webauthn/verify', {
      challenge: 'not-the-challenge',
      credential: assertion('not-the-challenge', credId1, key1.privateKey, { signCount: 7 }),
    });
    ok('不存在的挑战被拒', wrongChallenge.status === 400 && wrongChallenge.body.error.code === 'webauthn_challenge_invalid', `${wrongChallenge.status}/${wrongChallenge.body.error?.code}`);

    section('凭证管理');
    const noPw = await alice.post(`/api/me/webauthn/${reg1.body.credential.id}/remove`, {});
    ok('删除需要密码', noPw.status === 403 && noPw.body.error.code === 'bad_password', `${noPw.status}/${noPw.body.error?.code}`);
    const removed = await alice.post(`/api/me/webauthn/${reg1.body.credential.id}/remove`, { password: 'test1234' });
    ok('删除通行密钥成功', removed.status === 200 && removed.body.ok === true, `${removed.status}/${JSON.stringify(removed.body)}`);
    const listEmpty = await alice.get('/api/me/webauthn');
    ok('删除后列表为空', listEmpty.body.credentials.length === 0);
    const afterRemove = await anon.post('/api/auth/webauthn/options', { username: 'alice-wa' });
    ok('没有凭证后不能发起通行密钥登录', afterRemove.status === 400 && afterRemove.body.error.code === 'webauthn_no_credentials', `${afterRemove.status}/${afterRemove.body.error?.code}`);

    section('数量上限与游客');
    const regKeys = [newKey(), newKey()];
    const saved = [];
    for (const k of regKeys) {
      const o = await alice.post('/api/me/webauthn/options', {});
      const r = await alice.post('/api/me/webauthn/register', registerBody(o.body.challenge, regCredential(o.body.challenge, k)));
      saved.push(r.body.credential);
    }
    ok('最多添加两个通行密钥', saved.length === 2 && saved.every(Boolean));
    const optLimit = await alice.post('/api/me/webauthn/options', {});
    const over = await alice.post('/api/me/webauthn/register', registerBody(optLimit.body.challenge, regCredential(optLimit.body.challenge, newKey())));
    ok('超过上限被拒', over.status === 409 && over.body.error.code === 'webauthn_too_many', `${over.status}/${over.body.error?.code}`);
    const guest = new Client(BASE);
    const guestLogin = await guest.post('/api/auth/guest', { displayName: '游客WA' });
    guest.token = guestLogin.body.token;
    guest.user = guestLogin.body.user;
    const guestOpt = await guest.post('/api/me/webauthn/options', {});
    ok('游客不能添加通行密钥', guestOpt.status === 403 && guestOpt.body.error.code === 'guest_not_allowed', `${guestOpt.status}/${guestOpt.body.error?.code}`);

    section('落库与审计');
    if ((process.env.STORAGE || 'sqlite') !== 'pg') {
      const db = new DatabaseSync(DB_PATH);
      const rows = db.prepare('SELECT id, public_key, sign_count FROM webauthn_credentials WHERE user_id = ? ORDER BY created_at').all(alice.user.id);
      db.close();
      ok('SQLite 里存了 JWK 公钥而不是私钥', rows.length === 2 && rows.every((r) => r.public_key.includes('"kty":"EC"') && !r.public_key.includes('"d"')), JSON.stringify(rows).slice(0, 160));
      ok('签名计数已落库', rows.some((r) => Number(r.sign_count) >= 1), JSON.stringify(rows.map((r) => r.sign_count)));
    } else {
      ok('PG 模式跳过直接读 SQLite', true);
    }
    const admin = new Client(BASE);
    await admin.login('admin', 'admin123');
    const regRows = await admin.get(`/api/admin/audit?action=webauthn.registered&actor=${alice.user.id}&limit=50`);
    ok('注册写审计且分类为 auth', regRows.status === 200 && regRows.body.entries.length >= 2 && regRows.body.entries.every((e) => e.category === 'auth'), `${regRows.status}/${regRows.body.entries?.length}`);
    const removeRows = await admin.get(`/api/admin/audit?action=webauthn.removed&actor=${alice.user.id}`);
    ok('删除写 warn 审计', removeRows.body.entries.length >= 1 && removeRows.body.entries[0].level === 'warn', JSON.stringify(removeRows.body.entries?.map((e) => e.level)));
    const failRows = await admin.get(`/api/admin/audit?action=webauthn.fail&limit=50`);
    ok('失败尝试写审计', failRows.body.entries.length >= 1 && failRows.body.entries.some((e) => e.level === 'warn'), String(failRows.body.entries?.length));

    console.log(`\n${failed ? '\x1b[31m有失败：' : '\x1b[32m'}${passed} 项${failed ? `，失败 ${failed} 项\x1b[0m` : '全过\x1b[0m'}`);
    if (failed) {
      for (const f of failures) console.log(`  - ${f.name}${f.detail ? `: ${f.detail}` : ''}`);
      process.exitCode = 1;
    }
  } catch (e) {
    console.error('\n测试异常：', e);
    if (child?.log) console.error(child.log.slice(-1500));
    process.exitCode = 1;
  } finally {
    if (child && !child.killed) child.kill('SIGTERM');
    await sleep(100);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  }
})();
