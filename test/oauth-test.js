'use strict';
/** 第三方登录：GitHub 授权码流程 + 通用 OIDC（含 PKCE）、账号绑定与邮箱合并 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { Client } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-oauth-'));
const DB = path.join(TMP, 'o.db');
const PORT = Number(process.env.OAUTH_PORT || 3951);
const IDP_PORT = PORT + 1;
const BASE = `http://127.0.0.1:${PORT}`;
const IDP = `http://127.0.0.1:${IDP_PORT}`;

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}
function waitHealth(port) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const req = http.get(`http://127.0.0.1:${port}/api/health`, (res) => { res.resume(); resolve(); });
      req.on('error', () => { if (Date.now() - started > 15000) reject(new Error('启动超时')); else setTimeout(tick, 150); });
    };
    tick();
  });
}
function noRedirect(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      res.resume();
      resolve({ status: res.statusCode, location: res.headers.location });
    });
    req.on('error', reject);
  });
}

/** 只算一个当前 TOTP，避免测试进程为读密钥再开一份数据库 */
function totpNow(secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const key = [];
  for (const ch of String(secret).toUpperCase().replace(/=+$/, '')) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) throw new Error('bad base32');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) { key.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const hmac = crypto.createHmac('sha1', Buffer.from(key)).update(counter).digest();
  const off = hmac[hmac.length - 1] & 0x0f;
  const bin = ((hmac[off] & 0x7f) << 24) | ((hmac[off + 1] & 0xff) << 16)
    | ((hmac[off + 2] & 0xff) << 8) | (hmac[off + 3] & 0xff);
  return String(bin % 1000000).padStart(6, '0');
}

/** 假 IdP：同时提供 GitHub 风格与 OIDC 风格端点 */
function fakeIdp() {
  const captured = { tokenBodies: [], codeVerifier: null, nextCode: null };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, IDP);
    const json = (obj) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

    if (url.pathname === '/login/oauth/authorize') {
      const code = captured.nextCode || 'gh-code';
      captured.nextCode = null;
      res.writeHead(302, { location: `${url.searchParams.get('redirect_uri')}?code=${code}&state=${url.searchParams.get('state')}` });
      return res.end();
    }
    if (url.pathname === '/login/oauth/access_token') {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        captured.tokenBodies.push(body);
        const code = (JSON.parse(body || '{}').code) || 'gh-code';
        json({ access_token: `gh-token:${code}`, token_type: 'bearer', scope: 'read:user' });
      });
      return;
    }
    if (url.pathname === '/user') {
      const token = String(req.headers.authorization || '');
      if (token.endsWith('gh-code-2')) {
        return json({ id: 555001, login: 'newbie', name: '新人', email: 'newbie@example.com', avatar_url: null });
      }
      return json({ id: 424242, login: 'octocat', name: '章鱼猫', email: null, avatar_url: 'https://example.com/a.png' });
    }
    if (url.pathname === '/user/emails') {
      const token = String(req.headers.authorization || '');
      if (token.endsWith('gh-code-2')) return json([{ email: 'newbie@example.com', primary: true, verified: true }]);
      return json([{ email: 'octo@example.com', primary: true, verified: true }]);
    }

    if (url.pathname === '/.well-known/openid-configuration') {
      return json({
        issuer: IDP,
        authorization_endpoint: `${IDP}/oidc/authorize`,
        token_endpoint: `${IDP}/oidc/token`,
        userinfo_endpoint: `${IDP}/oidc/userinfo`,
      });
    }
    if (url.pathname === '/oidc/authorize') {
      res.writeHead(302, { location: `${url.searchParams.get('redirect_uri')}?code=oidc-code&state=${url.searchParams.get('state')}` });
      return res.end();
    }
    if (url.pathname === '/oidc/token') {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        captured.codeVerifier = params.get('code_verifier');
        json({ access_token: 'oidc-token', token_type: 'bearer' });
      });
      return;
    }
    if (url.pathname === '/oidc/userinfo') {
      return json({ sub: 'oidc-777', name: '单点用户', preferred_username: 'sso_user', email: 'sso@example.com', email_verified: true, picture: null });
    }
    res.writeHead(404); res.end('{}');
  });
  return new Promise((resolve) => server.listen(IDP_PORT, '127.0.0.1', () => resolve({ server, captured })));
}

async function main() {
  console.log('\n\x1b[1m第三方登录\x1b[0m');
  const idp = await fakeIdp();
  const spawnServer = () => spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DB_PATH: DB, UPLOAD_DIR: path.join(TMP, 'up'),
      DATA_DIR: path.join(TMP, 'data'), BACKUP_ENABLED: '0',
      SECRET: 'oauth-secret', PUBLIC_URL: BASE,
      GITHUB_CLIENT_ID: 'gh-client', GITHUB_CLIENT_SECRET: 'gh-secret',
      GITHUB_OAUTH_BASE: IDP, GITHUB_API_BASE: IDP,
      OIDC_ISSUER: IDP, OIDC_CLIENT_ID: 'oidc-client', OIDC_CLIENT_SECRET: 'oidc-secret', OIDC_NAME: '公司单点',
      RATE_API_LIMIT: '100000', TEST_HOOKS: '1', RATE_LOGIN_LIMIT: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let proc = spawnServer();
  let log = '';
  const bind = (p) => {
    p.stdout.on('data', (d) => { log += d; });
    p.stderr.on('data', (d) => { log += d; });
  };
  bind(proc);
  const stop = (p) => new Promise((resolve) => {
    p.once('exit', resolve);
    p.kill('SIGTERM');
    setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* ignore */ } }, 1500);
    setTimeout(resolve, 2800);
  });

  try {
    await waitHealth(PORT);
    const prov = await new Client(BASE).get('/api/auth/providers');
    ok('已配置的登录方式会出现在列表里', prov.status === 200 && prov.body.providers.length === 2, JSON.stringify(prov.body));
    ok('GitHub 与 OIDC 各自有名字', prov.body.providers.some((p) => p.id === 'github') && prov.body.providers.some((p) => p.id === 'oidc' && p.name === '公司单点'));

    // GitHub 流程
    const start = await noRedirect(`${BASE}/api/auth/oauth/github/start`);
    ok('start 会跳转到 GitHub 授权页', start.status === 302 && start.location.startsWith(`${IDP}/login/oauth/authorize`), start.location);
    const startUrl = new URL(start.location);
    ok('带上了 client_id 与 redirect_uri', startUrl.searchParams.get('client_id') === 'gh-client' && startUrl.searchParams.get('redirect_uri') === `${BASE}/api/auth/oauth/github/callback`);
    const state = startUrl.searchParams.get('state');
    ok('state 是随机串', !!state && state.length >= 20);

    const authz = await noRedirect(start.location);
    ok('假 IdP 带着 code 回调', authz.status === 302 && authz.location.includes('code=gh-code'));

    const cb = await noRedirect(authz.location);
    ok('回调成功后跳到前端并带 token', cb.status === 302 && /#oauth-token=/.test(cb.location), cb.location);
    const token = /#oauth-token=([^&]+)/.exec(cb.location)[1];
    const meClient = new Client(BASE);
    meClient.token = token;
    const me = await meClient.get('/api/me');
    ok('拿到的 token 能直接用', me.status === 200 && me.body.user.username === 'octocat');
    ok('第三方昵称与头像回填了', me.body.user.displayName === '章鱼猫' && me.body.user.avatarUrl === 'https://example.com/a.png');
    ok('邮箱从 GitHub 拉到了且已标记验证', me.body.user.email === 'octo@example.com' && me.body.user.emailVerified === true);
    ok('GitHub token 请求带上了 client_secret', idp.captured.tokenBodies.some((b) => b.includes('gh-secret')));

    // 第二次登录复用同一账号
    const start2 = await noRedirect(`${BASE}/api/auth/oauth/github/start`);
    const state2 = new URL(start2.location).searchParams.get('state');
    const cb2 = await noRedirect(`${BASE}/api/auth/oauth/github/callback?code=gh-code&state=${state2}`);
    const token2 = /#oauth-token=([^&]+)/.exec(cb2.location)[1];
    const me2 = new Client(BASE);
    me2.token = token2;
    const me2body = await me2.get('/api/me');
    ok('同一 GitHub 账号第二次登录不会重复建号', me2body.body.user.id === me.body.user.id, `${me2body.body.user.id} vs ${me.body.user.id}`);

    // state 复用与伪造
    const replay = await noRedirect(`${BASE}/api/auth/oauth/github/callback?code=gh-code&state=${state2}`);
    ok('state 用过一次就失效', /#oauth-error=/.test(replay.location), replay.location);
    const forged = await noRedirect(`${BASE}/api/auth/oauth/github/callback?code=gh-code&state=forged-state-value`);
    ok('伪造的 state 被拒绝', /#oauth-error=/.test(forged.location));

    // OIDC + PKCE
    const oidcStart = await noRedirect(`${BASE}/api/auth/oauth/oidc/start`);
    ok('OIDC start 走发现文档里的授权端点', oidcStart.status === 302 && oidcStart.location.startsWith(`${IDP}/oidc/authorize`), oidcStart.location);
    const oidcUrl = new URL(oidcStart.location);
    ok('OIDC 请求带 PKCE challenge', oidcUrl.searchParams.get('code_challenge_method') === 'S256' && (oidcUrl.searchParams.get('code_challenge') || '').length > 20);
    const oidcState = oidcUrl.searchParams.get('state');
    const oidcAuthz = await noRedirect(oidcStart.location);
    const oidcCb = await noRedirect(oidcAuthz.location.replace('code=oidc-code', 'code=oidc-code'));
    ok('OIDC 回调成功', oidcCb.status === 302 && /#oauth-token=/.test(oidcCb.location), oidcCb.location);
    ok('OIDC token 请求带上了 code_verifier', !!idp.captured.codeVerifier && idp.captured.codeVerifier.length > 20);
    const oidcToken = /#oauth-token=([^&]+)/.exec(oidcCb.location)[1];
    const oidcClient = new Client(BASE);
    oidcClient.token = oidcToken;
    const oidcMe = await oidcClient.get('/api/me');
    ok('OIDC 账号也建出来了', oidcMe.status === 200 && oidcMe.body.user.username === 'sso_user');
    ok('OIDC 的邮箱已验证', oidcMe.body.user.emailVerified === true);

    // 邮箱合并：本地账号先占用了同名邮箱，另一个 GitHub 账号（不同 subject）登录时应合并进来
    const local = new Client(BASE);
    await local.register('merge_user', 'pass1234', '合并用户');
    // 用测试钩子写邮箱，两种存储后端都能跑（不再直接打开 SQLite 文件）
    const setMail = await local.post('/api/_test/user-email', { email: 'newbie@example.com', verified: true });
    ok('测试钩子写好了本地账号的验证邮箱', setMail.status === 200 && setMail.body.email === 'newbie@example.com', JSON.stringify(setMail.body));
    idp.captured.nextCode = 'gh-code-2';
    const start3 = await noRedirect(`${BASE}/api/auth/oauth/github/start`);
    const state3 = new URL(start3.location).searchParams.get('state');
    const cb3 = await noRedirect(`${BASE}/api/auth/oauth/github/callback?code=gh-code-2&state=${state3}`);
    ok('邮箱冲突时合并到已有账号', cb3.status === 302, cb3.location);
    const mergedClient = new Client(BASE);
    mergedClient.token = /#oauth-token=([^&]+)/.exec(cb3.location)[1];
    const mergedMe = await mergedClient.get('/api/me');
    ok('合并后登录的是本地账号', mergedMe.body.user.username === 'merge_user', mergedMe.body.user.username);
    ok('合并没有丢原来的昵称', mergedMe.body.user.displayName === '合并用户');

    // 同一个合并账号开启两步验证后，再走 GitHub 登录不能绕过
    const oauthTotpSetup = await mergedClient.post('/api/me/totp/setup', { password: 'pass1234' });
    const oauthSecret = oauthTotpSetup.body.secret;
    const oauthTotpEnable = await mergedClient.post('/api/me/totp/enable', { code: totpNow(oauthSecret) });
    ok('合并账号可以开启两步验证', oauthTotpSetup.status === 200 && oauthTotpEnable.status === 200, `${oauthTotpSetup.status}/${oauthTotpEnable.status}`);
    idp.captured.nextCode = 'gh-code-2';
    const startWith2fa = await noRedirect(`${BASE}/api/auth/oauth/github/start`);
    const stateWith2fa = new URL(startWith2fa.location).searchParams.get('state');
    const cbWith2fa = await noRedirect(`${BASE}/api/auth/oauth/github/callback?code=gh-code-2&state=${stateWith2fa}`);
    ok('OAuth 回调遇到 2FA 只发挑战不发 token', /#oauth-2fa=/.test(cbWith2fa.location) && !/#oauth-token=/.test(cbWith2fa.location), cbWith2fa.location);
    const oauthChallenge = /#oauth-2fa=([A-Za-z0-9_-]+)/.exec(cbWith2fa.location)[1];
    const oauthTotpLogin = await new Client(BASE).post('/api/auth/login/totp', {
      challenge: oauthChallenge,
      code: totpNow(oauthSecret),
    });
    ok('OAuth 挑战同样能用动态码换会话', oauthTotpLogin.status === 200 && !!oauthTotpLogin.body.token, String(oauthTotpLogin.status));

    // state 落库：换一个进程（模拟多实例）后仍能完成回调
    const beforeRestart = await noRedirect(`${BASE}/api/auth/oauth/github/start`);
    const carriedState = new URL(beforeRestart.location).searchParams.get('state');
    await stop(proc);
    proc = spawnServer();
    bind(proc);
    await waitHealth(PORT);
    const afterRestart = await noRedirect(`${BASE}/api/auth/oauth/github/callback?code=gh-code&state=${carriedState}`);
    ok('重启后 state 仍然有效（落库而非内存）', afterRestart.status === 302 && /#oauth-token=/.test(afterRestart.location), afterRestart.location);
    const replayAfterRestart = await noRedirect(`${BASE}/api/auth/oauth/github/callback?code=gh-code&state=${carriedState}`);
    ok('重启后 state 仍然只能消费一次', /#oauth-error=/.test(replayAfterRestart.location), replayAfterRestart.location);

    // 并发回调同一个 state：只能有一个成功
    const raceStart = await noRedirect(`${BASE}/api/auth/oauth/github/start`);
    const raceState = new URL(raceStart.location).searchParams.get('state');
    const [race1, race2] = await Promise.all([
      noRedirect(`${BASE}/api/auth/oauth/github/callback?code=gh-code&state=${raceState}`),
      noRedirect(`${BASE}/api/auth/oauth/github/callback?code=gh-code&state=${raceState}`),
    ]);
    const successes = [race1, race2].filter((r) => /#oauth-token=/.test(r.location)).length;
    ok('并发消费同一 state 只有一个成功', successes === 1, `${successes} 次成功`);

    // 未启用的 provider
    const bad = await noRedirect(`${BASE}/api/auth/oauth/google/start`);
    ok('未配置的 provider 返回 400', bad.status === 400);
  } finally {
    await stop(proc);
    await new Promise((r) => idp.server.close(r));
    fs.rmSync(TMP, { recursive: true, force: true });
    if (failed) console.log(log.slice(-1500));
  }

  console.log(`\n${'─'.repeat(48)}`);
  if (failed === 0) console.log(`\x1b[32m第三方登录测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
