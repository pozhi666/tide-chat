'use strict';
/* OAuth 2.0 授权码流程：GitHub + 通用 OIDC。
   没配 client id 时 /api/auth/providers 返回空，前端入口自动隐藏。
   状态与 PKCE 落库（oauth_states，10 分钟过期、一次性消费），
   多实例共用同一个数据库时，回调落到任意实例都能校验通过。 */
const crypto = require('node:crypto');
const config = require('./config');
const { get, run } = require('./db');
const U = require('./util');
const auth = require('./auth');
const metrics = require('./metrics');

const STATE_TTL_MS = 600000;

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function providers() {
  const list = [];
  if (config.oauth.github.clientId) {
    list.push({ id: 'github', name: 'GitHub', kind: 'github' });
  }
  if (config.oauth.oidc.clientId && config.oauth.oidc.issuer) {
    list.push({ id: 'oidc', name: config.oauth.oidc.name || '单点登录', kind: 'oidc' });
  }
  return list;
}

function providerConfig(id) {
  if (id === 'github' && config.oauth.github.clientId) {
    return {
      id: 'github',
      kind: 'github',
      clientId: config.oauth.github.clientId,
      clientSecret: config.oauth.github.clientSecret,
      authorizeUrl: `${config.oauth.github.base}/login/oauth/authorize`,
      tokenUrl: `${config.oauth.github.base}/login/oauth/access_token`,
      scope: 'read:user user:email',
      apiBase: config.oauth.github.apiBase,
    };
  }
  if (id === 'oidc' && config.oauth.oidc.clientId && config.oauth.oidc.issuer) {
    return {
      id: 'oidc',
      kind: 'oidc',
      clientId: config.oauth.oidc.clientId,
      clientSecret: config.oauth.oidc.clientSecret,
      issuer: config.oauth.oidc.issuer.replace(/\/$/, ''),
      scope: config.oauth.oidc.scope || 'openid email profile',
    };
  }
  return null;
}

async function discovery(p) {
  if (p.kind !== 'oidc') return null;
  if (p._disc) return p._disc;
  const res = await fetch(`${p.issuer}/.well-known/openid-configuration`);
  if (!res.ok) throw new Error('OIDC 发现文档拉取失败');
  p._disc = await res.json();
  return p._disc;
}

function redirectUri(providerId) {
  return `${config.publicUrl.replace(/\/$/, '')}/api/auth/oauth/${providerId}/callback`;
}

async function buildAuthorizeUrl(providerId, { redirect = '/', origin } = {}) {
  const p = providerConfig(providerId);
  if (!p) throw new Error('这个登录方式没有启用');
  const state = U.randomToken(24);
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  run('INSERT OR REPLACE INTO oauth_states (state, provider, verifier, redirect, created_at) VALUES (?, ?, ?, ?, ?)',
    state, providerId, verifier, String(redirect || '/').slice(0, 200), Date.now());
  // 顺手清理过期 state，避免表无限增长
  run('DELETE FROM oauth_states WHERE created_at < ?', Date.now() - STATE_TTL_MS);

  if (p.kind === 'github') {
    const url = new URL(p.authorizeUrl);
    url.searchParams.set('client_id', p.clientId);
    url.searchParams.set('redirect_uri', redirectUri(p.id));
    url.searchParams.set('scope', p.scope);
    url.searchParams.set('state', state);
    return url.toString();
  }
  const disc = await discovery(p);
  const url = new URL(disc.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', p.clientId);
  url.searchParams.set('redirect_uri', redirectUri(p.id));
  url.searchParams.set('scope', p.scope);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

async function exchangeCode(p, code, verifier) {
  if (p.kind === 'github') {
    const res = await fetch(p.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client_id: p.clientId, client_secret: p.clientSecret,
        code, redirect_uri: redirectUri(p.id),
      }),
    });
    const data = await res.json();
    if (!data.access_token) throw new Error(data.error_description || 'GitHub 换取 token 失败');
    return data.access_token;
  }
  const disc = await discovery(p);
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(p.id),
    client_id: p.clientId,
    client_secret: p.clientSecret,
    code_verifier: verifier,
  });
  const res = await fetch(disc.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body,
  });
  const data = await res.json();
  if (!data.access_token) throw new Error(data.error_description || 'OIDC 换取 token 失败');
  return data.access_token;
}

async function fetchProfile(p, token) {
  if (p.kind === 'github') {
    const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'tide-chat' };
    const user = await (await fetch(`${p.apiBase}/user`, { headers })).json();
    let email = user.email || null;
    if (!email) {
      const emails = await (await fetch(`${p.apiBase}/user/emails`, { headers })).json().catch(() => []);
      const primary = Array.isArray(emails) ? emails.find((e) => e.primary && e.verified) || emails.find((e) => e.verified) : null;
      email = primary ? primary.email : null;
    }
    return {
      subject: String(user.id),
      login: user.login,
      name: user.name || user.login,
      email: email ? String(email).toLowerCase() : null,
      emailVerified: !!email,
      avatarUrl: user.avatar_url || null,
    };
  }
  const disc = await discovery(p);
  const info = await (await fetch(disc.userinfo_endpoint, { headers: { authorization: `Bearer ${token}` } })).json();
  return {
    subject: String(info.sub),
    login: info.preferred_username || info.email || info.sub,
    name: info.name || info.preferred_username || info.email || 'OIDC 用户',
    email: info.email ? String(info.email).toLowerCase() : null,
    emailVerified: !!info.email_verified,
    avatarUrl: info.picture || null,
  };
}

/** 找账号 → 绑定 → 或创建。返回 { user, created, linked } */
function resolveUser(providerId, profile) {
  const linked = get('SELECT * FROM oauth_accounts WHERE provider = ? AND subject = ?', providerId, profile.subject);
  if (linked) {
    const user = get('SELECT * FROM users WHERE id = ?', linked.user_id);
    if (user && !user.deleted_at) {
      run('UPDATE oauth_accounts SET email = ?, login = ?, avatar_url = ? WHERE provider = ? AND subject = ?',
        profile.email, profile.login, profile.avatarUrl, providerId, profile.subject);
      return { user, created: false, linked: true };
    }
  }

  // 邮箱相同就合并到已有账号（只在对方邮箱已验证时，避免抢注）
  if (profile.email && profile.emailVerified) {
    const byEmail = get('SELECT * FROM users WHERE lower(email) = ? AND deleted_at IS NULL', profile.email);
    if (byEmail) {
      run('INSERT OR REPLACE INTO oauth_accounts (provider, subject, user_id, email, login, avatar_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        providerId, profile.subject, byEmail.id, profile.email, profile.login, profile.avatarUrl, Date.now());
      if (!byEmail.avatar_url && profile.avatarUrl) run('UPDATE users SET avatar_url = ? WHERE id = ?', profile.avatarUrl, byEmail.id);
      return { user: get('SELECT * FROM users WHERE id = ?', byEmail.id), created: false, linked: true, merged: true };
    }
  }

  // 新建账号：用户名从 login 派生，重名加后缀
  const base = String(profile.login || 'user').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 20) || 'user';
  let username = base;
  let n = 1;
  while (get('SELECT id FROM users WHERE username = ?', username)) {
    username = `${base}${++n}`;
    if (n > 200) { username = `${base}_${U.randomToken(4).toLowerCase()}`; break; }
  }
  const now = Date.now();
  run(
    `INSERT INTO users (username, display_name, is_guest, role, avatar_color, bio, status_text, presence, created_at, last_seen_at, email, email_verified_at)
     VALUES (?, ?, 0, 'user', ?, '', '', 'offline', ?, ?, ?, ?)`,
    username, String(profile.name || username).slice(0, 40), randomColor(), now, now,
    profile.email, profile.emailVerified ? now : null
  );
  const user = get('SELECT * FROM users WHERE username = ?', username);
  run('INSERT INTO oauth_accounts (provider, subject, user_id, email, login, avatar_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    providerId, profile.subject, user.id, profile.email, profile.login, profile.avatarUrl, now);
  if (profile.avatarUrl) run('UPDATE users SET avatar_url = ? WHERE id = ?', profile.avatarUrl, user.id);
  return { user, created: true, linked: false };
}

function randomColor() {
  const palette = ['#4f8cff', '#38b2ac', '#ed8936', '#9f7aea', '#f56565', '#48bb78'];
  return palette[Math.floor(Math.random() * palette.length)];
}

function consumeState(state) {
  const key = String(state || '');
  if (!key) return null;
  const entry = get('SELECT * FROM oauth_states WHERE state = ?', key);
  if (!entry) return null;
  // 先删再判过期：并发回调只有一个能删到行，天然做到一次性
  const res = run('DELETE FROM oauth_states WHERE state = ?', key);
  if (!res.changes) return null;
  if (Date.now() - Number(entry.created_at) > STATE_TTL_MS) return null;
  return { provider: entry.provider, verifier: entry.verifier, redirect: entry.redirect, createdAt: entry.created_at };
}

async function handleCallback(providerId, { code, state }) {
  const entry = consumeState(state);
  if (!entry || entry.provider !== providerId) throw new Error('state 校验失败，请重新登录');
  const p = providerConfig(providerId);
  if (!p) throw new Error('这个登录方式没有启用');
  const token = await exchangeCode(p, code, entry.verifier);
  const profile = await fetchProfile(p, token);
  const { user, created, linked, merged } = resolveUser(providerId, profile);
  metrics.inc('oauth_logins_total', 'OAuth 登录次数', { provider: providerId });
  return { user, created, linked, merged, redirect: entry.redirect || '/' };
}

module.exports = { providers, buildAuthorizeUrl, handleCallback, providerConfig };
