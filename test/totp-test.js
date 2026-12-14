'use strict';
/* 两步验证：RFC 6238 向量、密钥加密落库、设置/开启/关闭、登录挑战、
   恢复码一次性、挑战单次消费与尝试上限、管理员重置、审计。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { Client } = require('./helpers');

const PORT = 3998;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-totp-'));
const DATA = path.join(TMP, 'data');
const DB_PATH = path.join(DATA, 't.db');
process.env.DATA_DIR = DATA;
process.env.DB_PATH = DB_PATH;
process.env.SECRET = 'totp-test-secret-0123456789';
process.env.BACKUP_ENABLED = '0';
const totp = require('../server/totp');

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

function login(username, password = 'test1234') {
  return new Client(BASE).post('/api/auth/login', { username, password });
}
function submitTotp(challenge, code, recovery = false) {
  return new Client(BASE).post('/api/auth/login/totp', { challenge, code, recovery });
}
function newChallenge(username, password = 'test1234') {
  return login(username, password).then((r) => r.body?.challenge);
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
        SECRET: 'totp-test-secret-0123456789',
        LOG_FORMAT: 'pretty',
        LOG_REQUESTS: 'false',
        BACKUP_ENABLED: '0',
        RATE_TOTP_LIMIT: '100',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.log = '';
    child.stdout.on('data', (d) => { child.log += d; });
    child.stderr.on('data', (d) => { child.log += d; });
    const health = await waitHealth();
    if (!health) throw new Error(`服务没起来：${child.log.slice(-800)}`);

    section('算法（RFC 6238 附录 B）');
    const rfcSecret = totp.base32Encode(Buffer.from('12345678901234567890'));
    const vectors = [
      [59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'],
      [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130'],
    ];
    for (const [time, expected] of vectors) {
      const got = totp.codeAt(rfcSecret, time * 1000, 8);
      ok(`T=${time} 的 8 位验证码`, got === expected, `${got} != ${expected}`);
    }
    const secret = totp.generateSecret();
    ok('密钥是 32 位 Base32', /^[A-Z2-7]{32}$/.test(secret), secret);
    ok('Base32 编解码往返', totp.base32Decode(totp.base32Encode(Buffer.from('hello'))).toString() === 'hello');
    const code = totp.codeAt(secret);
    const hit = totp.verify(secret, code);
    ok('当前验证码可以校验', !!hit && Number.isInteger(hit.step), JSON.stringify(hit));
    ok('错误验证码被拒绝', totp.verify(secret, '000000') === null);
    ok('前后一个窗口内可以校验',
      !!totp.verify(secret, totp.codeAt(secret, Date.now() + 30000), { window: 1 }));
    ok('超出窗口被拒绝',
      totp.verify(secret, totp.codeAt(secret, Date.now() + 90000), { window: 1 }) === null);
    const uri = totp.otpauthUri(secret, 'alice', 'TideTest');
    ok('otpauth URI 带账号、密钥、发行方', uri.startsWith('otpauth://totp/')
      && uri.includes(encodeURIComponent('TideTest:alice')) && uri.includes('secret=') && uri.includes('issuer=TideTest'), uri);
    const codes = totp.generateRecoveryCodes(8);
    ok('生成 8 张不重复恢复码', codes.length === 8 && new Set(codes).size === 8
      && codes.every((c) => /^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(c)), codes.join(','));
    ok('恢复码规范化与哈希稳定',
      totp.recoveryHash('abcde-fghjk') === totp.recoveryHash('ABCDE FGHJK')
      && totp.normalizeRecovery('abcde-fghjk') === 'ABCDEFGHJK');

    section('未登录与游客');
    const anon = new Client(BASE);
    const anonStatus = await anon.get('/api/me/totp');
    ok('未登录不能读两步验证状态', anonStatus.status === 401, String(anonStatus.status));
    const guest = new Client(BASE);
    const guestLogin = await guest.post('/api/auth/guest', { displayName: '临时访客' });
    ok('游客可以进入', guestLogin.status === 201 && !!guestLogin.body.token, String(guestLogin.status));
    guest.token = guestLogin.body.token;
    const guestSetup = await guest.post('/api/me/totp/setup', { password: 'x' });
    ok('游客不能开启两步验证', guestSetup.status === 403 && guestSetup.body.error?.code === 'guest_not_allowed', `${guestSetup.status}/${guestSetup.body.error?.code}`);

    section('设置与开启');
    const alice = new Client(BASE);
    await alice.register('alicetotp', 'test1234', '爱丽丝');
    const initial = await alice.get('/api/me/totp');
    ok('默认未开启', initial.status === 200 && initial.body.enabled === false && initial.body.pending === false, JSON.stringify(initial.body));
    const badPw = await alice.post('/api/me/totp/setup', { password: 'wrong-pass' });
    ok('设置时校验当前密码', badPw.status === 403 && badPw.body.error?.code === 'bad_password', `${badPw.status}/${badPw.body.error?.code}`);
    const setup = await alice.post('/api/me/totp/setup', { password: 'test1234' });
    ok('设置返回密钥与 otpauth URI', setup.status === 200 && /^[A-Z2-7]{32}$/.test(setup.body.secret)
      && setup.body.uri.startsWith('otpauth://totp/'), JSON.stringify(setup.body).slice(0, 120));
    const aliceSecret = setup.body.secret;
    const pending = await alice.get('/api/me/totp');
    ok('设置后处于待确认状态', pending.body.pending === true && pending.body.enabled === false, JSON.stringify(pending.body));
    ok('状态接口不泄露密钥', !JSON.stringify(pending.body).includes('secret'), JSON.stringify(pending.body));
    const earlyEnable = await alice.post('/api/me/totp/enable', { code: '123456' });
    ok('错误验证码不能开启', earlyEnable.status === 400 && earlyEnable.body.error?.code === 'bad_totp', `${earlyEnable.status}/${earlyEnable.body.error?.code}`);
    const enable = await alice.post('/api/me/totp/enable', { code: totp.codeAt(aliceSecret) });
    ok('正确验证码开启成功并返回恢复码', enable.status === 200 && Array.isArray(enable.body.recoveryCodes)
      && enable.body.recoveryCodes.length === 8, `${enable.status}/${enable.body.recoveryCodes?.length}`);
    const aliceCodes = enable.body.recoveryCodes;
    const enabled = await alice.get('/api/me/totp');
    ok('开启后状态正确', enabled.body.enabled === true && enabled.body.pending === false
      && enabled.body.recoveryRemaining === 8, JSON.stringify(enabled.body));
    ok('状态里没有明文密钥', !JSON.stringify(enabled.body).includes(aliceSecret));

    section('密钥落库');
    if (process.env.STORAGE === 'pg') {
      ok('PG 后端跳过直接打开 SQLite 的密文断言（API 流程已全过）', true);
    } else {
      const raw = new DatabaseSync(DB_PATH);
      const stored = raw.prepare('SELECT * FROM user_totp WHERE user_id = ?').get(alice.user.id);
      const storedRecovery = raw.prepare('SELECT * FROM user_totp_recovery WHERE user_id = ?').all(alice.user.id);
      raw.close();
      ok('数据库里存的是密文', !!stored && stored.secret_enc !== aliceSecret && !stored.secret_enc.includes(aliceSecret), stored?.secret_enc?.slice(0, 24));
      ok('恢复码只存哈希', storedRecovery.length === 8
        && storedRecovery.every((r) => /^[a-f0-9]{64}$/.test(r.code_hash))
        && !storedRecovery.some((r) => aliceCodes.includes(r.code_hash)), String(storedRecovery.length));
    }

    section('登录挑战');
    const login1 = await login('alicetotp');
    ok('密码正确也不直接发会话', login1.status === 200 && login1.body.twoFactorRequired === true
      && !!login1.body.challenge && !login1.body.token, JSON.stringify({ status: login1.status, keys: Object.keys(login1.body) }));
    ok('挑战有有效期', login1.body.expiresIn >= 1 && login1.body.expiresIn <= 600, String(login1.body.expiresIn));
    const badTotp = await submitTotp(login1.body.challenge, '000000');
    ok('错误动态码登录失败', badTotp.status === 401 && badTotp.body.error?.code === 'bad_totp', `${badTotp.status}/${badTotp.body.error?.code}`);
    const goodTotp = await submitTotp(login1.body.challenge, totp.codeAt(aliceSecret));
    ok('正确动态码换到会话', goodTotp.status === 200 && !!goodTotp.body.token && goodTotp.body.user?.id === alice.user.id, String(goodTotp.status));
    const replay = await submitTotp(login1.body.challenge, totp.codeAt(aliceSecret));
    ok('同一个挑战不能二次使用', replay.status === 401 && replay.body.error?.code === 'totp_expired', `${replay.status}/${replay.body.error?.code}`);

    const challenge2 = await newChallenge('alicetotp');
    const wrongFive = [];
    for (let i = 0; i < 5; i += 1) wrongFive.push((await submitTotp(challenge2, '111111')).status);
    ok('连续 5 次错误都拒绝', wrongFive.every((s) => s === 401), wrongFive.join(','));
    const afterLimit = await submitTotp(challenge2, totp.codeAt(aliceSecret));
    ok('尝试用尽后挑战失效', afterLimit.status === 401 && afterLimit.body.error?.code === 'totp_expired', `${afterLimit.status}/${afterLimit.body.error?.code}`);

    section('恢复码');
    const recoveryChallenge = await newChallenge('alicetotp');
    const recoveryLogin = await submitTotp(recoveryChallenge, aliceCodes[0], true);
    ok('恢复码可以登录', recoveryLogin.status === 200 && !!recoveryLogin.body.token, String(recoveryLogin.status));
    const afterRecovery = await alice.get('/api/me/totp');
    ok('恢复码用掉一张后剩 7 张', afterRecovery.body.recoveryRemaining === 7, String(afterRecovery.body.recoveryRemaining));
    const reuseRecovery = await submitTotp(await newChallenge('alicetotp'), aliceCodes[0], true);
    ok('同一张恢复码不能复用', reuseRecovery.status === 401 && reuseRecovery.body.error?.code === 'bad_totp', `${reuseRecovery.status}/${reuseRecovery.body.error?.code}`);

    section('重新生成恢复码');
    const regen = await alice.post('/api/me/totp/recovery', { password: 'test1234', code: totp.codeAt(aliceSecret) });
    ok('验证动态码后可以重新生成', regen.status === 200 && regen.body.recoveryCodes?.length === 8, `${regen.status}/${regen.body.recoveryCodes?.length}`);
    const oldRecoveryAfterRegen = await submitTotp(await newChallenge('alicetotp'), aliceCodes[1], true);
    ok('旧恢复码全部失效', oldRecoveryAfterRegen.status === 401, String(oldRecoveryAfterRegen.status));
    const newRecovery = await submitTotp(await newChallenge('alicetotp'), regen.body.recoveryCodes[0], true);
    ok('新恢复码可以登录', newRecovery.status === 200 && !!newRecovery.body.token, String(newRecovery.status));

    section('关闭');
    const badDisable = await alice.post('/api/me/totp/disable', { password: 'wrong', code: totp.codeAt(aliceSecret) });
    ok('关闭要校验密码', badDisable.status === 403 && badDisable.body.error?.code === 'bad_password', String(badDisable.status));
    const wrongDisable = await alice.post('/api/me/totp/disable', { password: 'test1234', code: '000000' });
    ok('关闭要校验动态码', wrongDisable.status === 401 && wrongDisable.body.error?.code === 'bad_totp', String(wrongDisable.status));
    const disable = await alice.post('/api/me/totp/disable', { password: 'test1234', code: totp.codeAt(aliceSecret) });
    ok('密码 + 动态码可以关闭', disable.status === 200 && disable.body.ok === true, String(disable.status));
    const afterDisable = await login('alicetotp');
    ok('关闭后登录恢复为一步', afterDisable.status === 200 && !!afterDisable.body.token && !afterDisable.body.twoFactorRequired, JSON.stringify(Object.keys(afterDisable.body)));
    const disabledStatus = await alice.get('/api/me/totp');
    ok('关闭后状态清零', disabledStatus.body.enabled === false && disabledStatus.body.recoveryRemaining === 0, JSON.stringify(disabledStatus.body));

    section('管理员重置');
    const bob = new Client(BASE);
    await bob.register('bobtotp', 'test1234', '小博');
    const bobSetup = await bob.post('/api/me/totp/setup', { password: 'test1234' });
    await bob.post('/api/me/totp/enable', { code: totp.codeAt(bobSetup.body.secret) });
    const admin = new Client(BASE);
    await admin.login('admin', 'admin123');
    const users = await admin.get('/api/admin/users');
    const bobRow = users.body.users.find((u) => u.id === bob.user.id);
    ok('管理端能看到谁开了两步验证', bobRow?.totpEnabled === true, JSON.stringify(bobRow));
    const forbidden = await bob.post(`/api/admin/users/${bob.user.id}/totp-reset`);
    ok('普通用户不能重置', forbidden.status === 403, String(forbidden.status));
    const reset = await admin.post(`/api/admin/users/${bob.user.id}/totp-reset`);
    ok('管理员可以重置', reset.status === 200 && reset.body.ok === true, String(reset.status));
    const bobAfterReset = await login('bobtotp');
    ok('重置后只需密码', bobAfterReset.status === 200 && !!bobAfterReset.body.token && !bobAfterReset.body.twoFactorRequired, String(bobAfterReset.status));
    const resetMissing = await admin.post('/api/admin/users/999999/totp-reset');
    ok('重置未开启的账号返回 404', resetMissing.status === 404, String(resetMissing.status));

    section('审计');
    const totpAudit = await admin.get('/api/admin/audit?action=totp.enabled&limit=20');
    ok('开启动作写审计', totpAudit.body.entries.some((e) => e.actor_id === alice.user.id && e.category === 'auth'), JSON.stringify(totpAudit.body.entries.slice(0, 1)));
    const resetAudit = await admin.get('/api/admin/audit?action=admin.totp_reset&limit=20');
    ok('管理员重置写 alert 级审计', resetAudit.body.entries.some((e) => e.level === 'alert' && e.action === 'admin.totp_reset'), JSON.stringify(resetAudit.body.entries.slice(0, 1)));
    const failAudit = await admin.get('/api/admin/audit?action=totp.fail&limit=20');
    ok('验证失败写审计', failAudit.body.entries.length >= 1 && failAudit.body.entries[0].level === 'warn', String(failAudit.body.entries.length));

  } catch (e) {
    failed += 1;
    failures.push({ name: '测试异常', detail: e.stack });
    console.error('\n测试异常：', e.message);
    if (child && child.log) console.error(child.log.slice(-2000));
  } finally {
    if (child) {
      await new Promise((resolve) => {
        child.once('exit', resolve);
        child.kill('SIGTERM');
        setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
        setTimeout(resolve, 2500);
      });
    }
    console.log(`\n${'─'.repeat(48)}`);
    if (failed === 0) console.log(`\x1b[32m两步验证测试全部通过：${passed} 项\x1b[0m`);
    else {
      console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
      for (const f of failures) console.log(`  · ${f.name}\n    ${(f.detail || '').slice(0, 800)}`);
    }
    process.exit(failed === 0 ? 0 : 1);
  }
})();
