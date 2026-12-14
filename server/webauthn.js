'use strict';
/*
 * WebAuthn / 通行密钥（Passkey）
 *
 * 只支持 ES256（P-256）与 attestation=none：这是目前浏览器默认、也是最少依赖的一条路。
 * 服务端自己解析 CBOR / COSE，不引第三方库；注册与登录都要求 user verification。
 *
 * 安全边界：
 * - challenge 只存 SHA-256 摘要，5 分钟过期、一次性消费；
 * - 校验 clientData 的 type / challenge / origin / crossOrigin；
 * - 校验 authenticatorData 的 rpIdHash、UP / UV 标志与签名计数；
 * - 公钥存成 JWK，签名用 node:crypto 验，私钥永远不离开认证器。
 */
const crypto = require('node:crypto');
const config = require('./config');
const { all, get, run } = require('./db');
const { HttpError } = require('./http');
const auth = require('./auth');

const B64_RE = /^[A-Za-z0-9_-]+={0,2}$/;

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function fromB64url(value, field = 'base64url') {
  const s = String(value || '');
  if (!s || !B64_RE.test(s)) throw new HttpError(400, `无效的 ${field}`, 'webauthn_bad_request');
  try { return Buffer.from(s, 'base64url'); }
  catch { throw new HttpError(400, `无效的 ${field}`, 'webauthn_bad_request'); }
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

function enabled() {
  return !!(config.webauthn.enabled && config.webauthn.rpId && config.webauthn.origin);
}

function requireEnabled() {
  if (!enabled()) throw new HttpError(404, '当前实例没有开启通行密钥', 'webauthn_disabled');
}

/* ------------------------------- CBOR ------------------------------- */

/** 只实现 WebAuthn 会出现的确定长度 CBOR；遇到 indefinite / 标签直接报错。 */
function readCbor(buf, start = 0) {
  let pos = start;
  const take = (n) => {
    if (pos + n > buf.length) throw new Error('CBOR 越界');
    const out = buf.subarray(pos, pos + n);
    pos += n;
    return out;
  };
  const uint = (ai) => {
    if (ai < 24) return ai;
    if (ai === 24) return take(1)[0];
    if (ai === 25) return take(2).readUInt16BE(0);
    if (ai === 26) return take(4).readUInt32BE(0);
    if (ai === 27) {
      const n = take(8).readBigUInt64BE(0);
      if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('CBOR 整数过大');
      return Number(n);
    }
    throw new Error('不支持的 CBOR 长度');
  };
  const item = () => {
    const first = take(1)[0];
    const major = first >> 5;
    const ai = first & 31;
    if (major === 0) return uint(ai);
    if (major === 1) return -1 - uint(ai);
    if (major === 2 || major === 3) {
      const len = uint(ai);
      const bytes = take(len);
      return major === 2 ? Buffer.from(bytes) : bytes.toString('utf8');
    }
    if (major === 4) {
      const len = uint(ai);
      const out = [];
      for (let i = 0; i < len; i++) out.push(item());
      return out;
    }
    if (major === 5) {
      const len = uint(ai);
      const out = new Map();
      for (let i = 0; i < len; i++) {
        const k = item();
        out.set(k, item());
      }
      return out;
    }
    if (major === 6) {
      // 标签不参与 WebAuthn 的字段判断，跳过标签本身继续读内容
      item();
      throw new Error('不支持的 CBOR 标签');
    }
    if (major === 7) {
      if (ai === 20) return false;
      if (ai === 21) return true;
      if (ai === 22) return null;
      if (ai === 25) return take(2).readUInt16BE(0);
      if (ai === 26) return take(4).readFloatBE(0);
      if (ai === 27) return take(8).readDoubleBE(0);
      throw new Error('不支持的 CBOR simple value');
    }
    throw new Error('不支持的 CBOR major type');
  };
  const value = item();
  return { value, offset: pos };
}

function cborMap(value, label) {
  if (!(value instanceof Map)) throw new HttpError(400, `无效的 ${label}`, 'webauthn_bad_attestation');
  return value;
}

/* --------------------------- COSE / 签名 --------------------------- */

function parseCoseKey(buf) {
  let decoded;
  try { decoded = readCbor(buf).value; }
  catch { throw new HttpError(400, '无法解析通行密钥公钥', 'webauthn_bad_public_key'); }
  const m = cborMap(decoded, 'COSE 公钥');
  const kty = m.get(1);
  const alg = m.get(3);
  const crv = m.get(-1);
  const x = m.get(-2);
  const y = m.get(-3);
  if (kty !== 2 || alg !== -7 || crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
    throw new HttpError(400, '只支持 ES256（P-256）通行密钥', 'webauthn_bad_public_key');
  }
  return { kty: 'EC', crv: 'P-256', x: b64url(x), y: b64url(y) };
}

function verifySignature(jwk, data, signature) {
  try {
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    return crypto.verify('sha256', data, { key, dsaEncoding: 'der' }, signature);
  } catch {
    return false;
  }
}

/* --------------------------- authData --------------------------- */

function parseAuthData(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 37) {
    throw new HttpError(400, '无效的 authenticatorData', 'webauthn_bad_authenticator');
  }
  const rpIdHash = buf.subarray(0, 32);
  const flags = buf[32];
  const signCount = buf.readUInt32BE(33);
  let credentialId = null;
  let publicKeyBuf = null;
  let offset = 37;
  if (flags & 0x40) {
    if (buf.length < 55) throw new HttpError(400, '注册数据不完整', 'webauthn_bad_authenticator');
    offset += 16; // AAGUID
    const idLen = buf.readUInt16BE(offset);
    offset += 2;
    if (!idLen || offset + idLen > buf.length) {
      throw new HttpError(400, '通行密钥 ID 无效', 'webauthn_bad_authenticator');
    }
    credentialId = buf.subarray(offset, offset + idLen);
    offset += idLen;
    let decoded;
    try { decoded = readCbor(buf, offset); }
    catch { throw new HttpError(400, '无法解析通行密钥公钥', 'webauthn_bad_public_key'); }
    publicKeyBuf = buf.subarray(offset, decoded.offset);
  }
  return {
    rpIdHash,
    flags: {
      up: !!(flags & 0x01),
      uv: !!(flags & 0x04),
      at: !!(flags & 0x40),
      ed: !!(flags & 0x80),
    },
    signCount,
    credentialId,
    publicKeyBuf,
  };
}

function checkClientData(response, expectedType, expectedChallenge) {
  const raw = fromB64url(response?.clientDataJSON, 'clientDataJSON');
  let data;
  try { data = JSON.parse(raw.toString('utf8')); }
  catch { throw new HttpError(400, 'clientDataJSON 不是合法 JSON', 'webauthn_bad_client_data'); }
  if (data.type !== expectedType) {
    throw new HttpError(400, 'clientData 类型不匹配', 'webauthn_bad_client_data');
  }
  if (data.challenge !== expectedChallenge) {
    throw new HttpError(400, '挑战不匹配或已过期', 'webauthn_challenge_invalid');
  }
  if (data.origin !== config.webauthn.origin) {
    throw new HttpError(400, '来源不匹配，请确认 WEBAUTHN_ORIGIN 配置', 'webauthn_bad_origin');
  }
  if (data.crossOrigin === true) {
    throw new HttpError(400, '不允许跨域通行密钥', 'webauthn_bad_origin');
  }
  return { raw, data };
}

function checkRpId(authData) {
  const expected = sha256(Buffer.from(config.webauthn.rpId, 'utf8'));
  if (!crypto.timingSafeEqual(authData.rpIdHash, expected)) {
    throw new HttpError(400, 'RP ID 不匹配，请确认 WEBAUTHN_RP_ID 配置', 'webauthn_bad_rp');
  }
}

/* --------------------------- challenge --------------------------- */

function issueChallenge(userId, kind) {
  requireEnabled();
  const challenge = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  const expiresAt = now + config.webauthn.challengeTtlMs;
  run('DELETE FROM webauthn_challenges WHERE expires_at < ?', now);
  run(
    'INSERT INTO webauthn_challenges (id, user_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    b64url(sha256(Buffer.from(challenge, 'utf8'))), userId, kind, now, expiresAt
  );
  return { challenge, expiresAt, expiresIn: Math.ceil(config.webauthn.challengeTtlMs / 1000) };
}

/** 原子消费；返回 challenge 行，失败返回 null。错误的 kind/user 不会误删别人的挑战。 */
function consumeChallenge(challenge, userId, kind) {
  if (!challenge || typeof challenge !== 'string') return null;
  const id = b64url(sha256(Buffer.from(challenge, 'utf8')));
  const row = get('SELECT * FROM webauthn_challenges WHERE id = ?', id);
  if (!row) return null;
  if (row.user_id !== userId || row.kind !== kind || row.expires_at < Date.now()) {
    // 过期记录顺手清掉；不属于这个用户/类型的记录不动，避免被枚举删除
    if (row.expires_at < Date.now()) run('DELETE FROM webauthn_challenges WHERE id = ?', id);
    return null;
  }
  const result = run('DELETE FROM webauthn_challenges WHERE id = ?', id);
  return result.changes === 1 ? row : null;
}

/* --------------------------- 凭证存储 --------------------------- */

function publicCredential(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name || '',
    transports: (() => { try { return JSON.parse(row.transports || '[]'); } catch { return []; } })(),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at || row.created_at,
  };
}

function listCredentials(userId) {
  return all(
    'SELECT id, name, transports, created_at, last_used_at FROM webauthn_credentials WHERE user_id = ? ORDER BY created_at DESC',
    userId
  ).map(publicCredential);
}

function getCredential(id) {
  return get('SELECT * FROM webauthn_credentials WHERE id = ?', String(id || ''));
}

function cleanupExpired() {
  return run('DELETE FROM webauthn_challenges WHERE expires_at < ?', Date.now()).changes;
}

function removeCredential(userId, id) {
  const row = getCredential(id);
  if (!row || row.user_id !== userId) return false;
  run('DELETE FROM webauthn_credentials WHERE id = ?', id);
  return true;
}

/* --------------------------- 注册 --------------------------- */

function registrationOptions(user, req) {
  requireEnabled();
  const existing = listCredentials(user.id);
  const challenge = issueChallenge(user.id, 'register');
  return {
    challenge: challenge.challenge,
    expiresIn: challenge.expiresIn,
    publicKey: {
      challenge: challenge.challenge,
      rp: { name: config.webauthn.rpName, id: config.webauthn.rpId },
      user: {
        id: b64url(Buffer.from(String(user.id), 'utf8')),
        name: user.username,
        displayName: String(user.display_name || user.username).slice(0, 64),
      },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      timeout: config.webauthn.timeoutMs,
      attestation: 'none',
      authenticatorSelection: {
        userVerification: 'required',
        residentKey: 'preferred',
      },
      excludeCredentials: existing.map((c) => ({ type: 'public-key', id: c.id, transports: c.transports })),
    },
  };
}

function parseRegistrationCredential(user, body) {
  const credential = body?.credential;
  if (!credential || credential.type !== 'public-key') {
    throw new HttpError(400, '缺少通行密钥凭证', 'webauthn_bad_request');
  }
  const rawId = fromB64url(credential.rawId || credential.id, 'credential id');
  const id = b64url(rawId);
  if (credential.id && b64url(fromB64url(credential.id, 'credential id')) !== id) {
    throw new HttpError(400, '凭证 ID 不一致', 'webauthn_bad_request');
  }
  const response = credential.response || {};
  const clientData = checkClientData(response, 'webauthn.create', body.challenge);
  let attestation;
  try {
    attestation = cborMap(readCbor(fromB64url(response.attestationObject, 'attestationObject')).value, 'attestationObject');
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, '无法解析 attestationObject', 'webauthn_bad_attestation');
  }
  if (attestation.get('fmt') !== 'none') {
    throw new HttpError(400, '只接受 attestation=none 的通行密钥', 'webauthn_bad_attestation');
  }
  const authDataBuf = attestation.get('authData');
  if (!Buffer.isBuffer(authDataBuf)) throw new HttpError(400, '缺少 authenticatorData', 'webauthn_bad_attestation');
  const authData = parseAuthData(authDataBuf);
  if (!authData.flags.up || !authData.flags.uv || !authData.flags.at) {
    throw new HttpError(400, '认证器没有完成用户验证', 'webauthn_bad_authenticator');
  }
  checkRpId(authData);
  if (!authData.credentialId || b64url(authData.credentialId) !== id) {
    throw new HttpError(400, '凭证 ID 与认证器数据不一致', 'webauthn_bad_authenticator');
  }
  const jwk = parseCoseKey(authData.publicKeyBuf);
  const transports = Array.isArray(response.transports)
    ? [...new Set(response.transports.filter((x) => typeof x === 'string').slice(0, 8))]
    : [];
  const name = String(body.name || '').replace(/[<>]/g, '').trim().slice(0, 40) || auth.deviceLabel(
    String(body.userAgent || '')
  );
  return { id, jwk, signCount: authData.signCount, transports, name, clientData };
}

function register(user, body) {
  requireEnabled();
  const count = get('SELECT COUNT(*) AS n FROM webauthn_credentials WHERE user_id = ?', user.id).n;
  if (Number(count) >= config.webauthn.maxCredentials) {
    throw new HttpError(409, `最多只能添加 ${config.webauthn.maxCredentials} 个通行密钥`, 'webauthn_too_many');
  }
  if (!consumeChallenge(body.challenge, user.id, 'register')) {
    throw new HttpError(400, '注册挑战已过期或已使用', 'webauthn_challenge_invalid');
  }
  const parsed = parseRegistrationCredential(user, body);
  if (getCredential(parsed.id)) {
    throw new HttpError(409, '这个通行密钥已经注册过了', 'webauthn_credential_exists');
  }
  const now = Date.now();
  run(
    `INSERT INTO webauthn_credentials (id, user_id, public_key, sign_count, transports, name, created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    parsed.id, user.id, JSON.stringify(parsed.jwk), parsed.signCount,
    JSON.stringify(parsed.transports), parsed.name, now, now
  );
  return { credential: publicCredential(getCredential(parsed.id)) };
}

/* --------------------------- 登录 --------------------------- */

function authenticationOptions(username) {
  requireEnabled();
  const user = auth.findUserByUsername(username);
  if (!user || user.deleted_at) {
    // 不区分“用户不存在”和“没注册通行密钥”，避免账号枚举
    throw new HttpError(400, '这个账号没有可用的通行密钥', 'webauthn_no_credentials');
  }
  const credentials = listCredentials(user.id);
  if (!credentials.length) {
    throw new HttpError(400, '这个账号没有可用的通行密钥', 'webauthn_no_credentials');
  }
  const challenge = issueChallenge(user.id, 'login');
  return {
    challenge: challenge.challenge,
    expiresIn: challenge.expiresIn,
    publicKey: {
      challenge: challenge.challenge,
      rpId: config.webauthn.rpId,
      timeout: config.webauthn.timeoutMs,
      userVerification: 'required',
      allowCredentials: credentials.map((c) => ({ type: 'public-key', id: c.id, transports: c.transports })),
    },
  };
}

function verifyLogin(body) {
  requireEnabled();
  const credential = body?.credential;
  if (!credential || credential.type !== 'public-key') {
    throw new HttpError(400, '缺少通行密钥凭证', 'webauthn_bad_request');
  }
  const id = b64url(fromB64url(credential.rawId || credential.id, 'credential id'));
  const stored = getCredential(id);
  if (!stored) throw new HttpError(401, '通行密钥未注册', 'webauthn_unknown_credential');
  const row = get('SELECT id, user_id, kind, expires_at FROM webauthn_challenges WHERE id = ?',
    b64url(sha256(Buffer.from(String(body.challenge || ''), 'utf8'))));
  if (!row || row.user_id !== stored.user_id || row.kind !== 'login' || row.expires_at < Date.now()) {
    throw new HttpError(400, '登录挑战已过期或已使用', 'webauthn_challenge_invalid');
  }
  if (!consumeChallenge(body.challenge, stored.user_id, 'login')) {
    throw new HttpError(400, '登录挑战已过期或已使用', 'webauthn_challenge_invalid');
  }
  const user = get('SELECT * FROM users WHERE id = ?', stored.user_id);
  if (!user || user.deleted_at) throw new HttpError(401, '账号不存在', 'webauthn_unknown_credential');
  if (auth.isBanned(user)) {
    const e = new HttpError(403, `账号已被封禁：${user.ban_reason || '违反社区规范'}`, 'banned');
    e.user = user;
    throw e;
  }
  const response = credential.response || {};
  const clientData = checkClientData(response, 'webauthn.get', body.challenge);
  const authDataBuf = fromB64url(response.authenticatorData, 'authenticatorData');
  const authData = parseAuthData(authDataBuf);
  if (!authData.flags.up || !authData.flags.uv) {
    throw new HttpError(400, '认证器没有完成用户验证', 'webauthn_bad_authenticator');
  }
  checkRpId(authData);
  if (stored.sign_count > 0 && authData.signCount > 0 && authData.signCount <= stored.sign_count) {
    throw new HttpError(401, '认证器计数异常，可能是克隆的密钥', 'webauthn_counter');
  }
  let jwk;
  try { jwk = JSON.parse(stored.public_key); }
  catch { throw new HttpError(500, '通行密钥公钥损坏', 'webauthn_bad_public_key'); }
  const signed = Buffer.concat([authDataBuf, sha256(clientData.raw)]);
  const signature = fromB64url(response.signature, 'signature');
  if (!verifySignature(jwk, signed, signature)) {
    throw new HttpError(401, '通行密钥签名校验失败', 'webauthn_bad_signature');
  }
  const now = Date.now();
  run('UPDATE webauthn_credentials SET sign_count = ?, last_used_at = ? WHERE id = ?',
    Math.max(Number(stored.sign_count) || 0, authData.signCount), now, id);
  return { user, credential: publicCredential(getCredential(id)) };
}

module.exports = {
  enabled, requireEnabled, b64url, fromB64url,
  // 导出给测试/运维排查用，不经过 HTTP 暴露
  _readCbor: readCbor, _parseCoseKey: parseCoseKey,
  issueChallenge, consumeChallenge,
  registrationOptions, register,
  authenticationOptions, verifyLogin,
  listCredentials, removeCredential, getCredential, cleanupExpired,
};
