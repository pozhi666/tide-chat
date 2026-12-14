/* 私信端到端加密：浏览器里生成 ECDH 密钥对，双方各自推导出同一把 AES-GCM 密钥。
   服务器只见到密文（形如 e2e:v1:<iv>:<密文>），拿不到明文，也不需要知道密钥。 */

const IDENTITY_KEY = 'tide.e2e.identity.v1';
const PREFIX = 'e2e:v1:';
const keyCache = new Map();

export function supported() {
  return !!(globalThis.crypto && globalThis.crypto.subtle && globalThis.crypto.subtle.generateKey);
}

function b64(buf) {
  const bytes = new Uint8Array(buf);
  let out = '';
  for (const b of bytes) out += String.fromCharCode(b);
  return btoa(out);
}

function unb64(str) {
  const raw = atob(str);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);

export function loadIdentity() {
  try {
    const raw = localStorage.getItem(IDENTITY_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

export function hasIdentity() { return !!loadIdentity(); }

export async function ensureIdentity() {
  const existing = loadIdentity();
  if (existing && existing.priv && existing.pub) return existing;
  if (!supported()) return null;
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey', 'deriveBits']);
  const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const priv = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const identity = { pub, priv, createdAt: Date.now() };
  localStorage.setItem(IDENTITY_KEY, JSON.stringify(identity));
  return identity;
}

export function exportIdentity() {
  const id = loadIdentity();
  if (!id) return null;
  return JSON.stringify({ v: 1, pub: id.pub, priv: id.priv, createdAt: id.createdAt }, null, 2);
}

export async function importIdentity(text) {
  const data = JSON.parse(text);
  if (!data || !data.pub || !data.priv) throw new Error('密钥文件格式不正确');
  // 试推导一次，确认私钥可用
  const privKey = await crypto.subtle.importKey('jwk', data.priv, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  if (!privKey) throw new Error('私钥无效');
  localStorage.setItem(IDENTITY_KEY, JSON.stringify({ pub: data.pub, priv: data.priv, createdAt: data.createdAt || Date.now() }));
  keyCache.clear();
  return true;
}

export function fingerprint() {
  const id = loadIdentity();
  if (!id || !id.pub || !id.pub.x) return '';
  const raw = id.pub.x + id.pub.y;
  // 简单可读指纹：每 4 个字符一组，保留 8 组
  const hash = raw.replace(/[^A-Za-z0-9]/g, '').slice(0, 32).toUpperCase();
  return (hash.match(/.{1,4}/g) || []).join(' ');
}

async function importPeer(jwk) {
  const data = typeof jwk === 'string' ? JSON.parse(jwk) : jwk;
  return crypto.subtle.importKey('jwk', data, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
}

/** 双方推导出的对称密钥相同（ECDH 的对称性） */
export async function sharedKey(peerJwk) {
  const id = loadIdentity();
  if (!id) throw new Error('本机还没有加密身份');
  const peer = typeof peerJwk === 'string' ? JSON.parse(peerJwk) : peerJwk;
  if (!peer || !peer.x) throw new Error('对方没有公钥');
  const cacheKey = `${peer.x}.${peer.y}`;
  if (keyCache.has(cacheKey)) return keyCache.get(cacheKey);

  const privKey = await crypto.subtle.importKey('jwk', id.priv, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const peerKey = await importPeer(peer);
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: peerKey }, privKey, 256);
  const hkdf = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  const aes = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc('tide-dm-v1'), info: enc('aes-256-gcm') },
    hkdf, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
  keyCache.set(cacheKey, aes);
  return aes;
}

export async function encryptFor(peerJwk, text) {
  const key = await sharedKey(peerJwk);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc(text));
  return `${PREFIX}${b64(iv)}:${b64(ct)}`;
}

export function looksEncrypted(body) {
  return typeof body === 'string' && body.startsWith(PREFIX);
}

export async function decryptFrom(peerJwk, payload) {
  if (!looksEncrypted(payload)) return payload;
  const rest = payload.slice(PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep < 0) throw new Error('密文格式不正确');
  const iv = unb64(rest.slice(0, sep));
  const ct = unb64(rest.slice(sep + 1));
  const key = await sharedKey(peerJwk);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return dec(plain);
}

/** 重新生成本机加密身份：旧私钥被覆盖，此前由旧私钥加密的本地消息将无法解开；服务端仍只存密文。 */
export async function regenerateIdentity() {
  if (!supported()) return null;
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey', 'deriveBits']);
  const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const priv = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const identity = { pub, priv, createdAt: Date.now() };
  localStorage.setItem(IDENTITY_KEY, JSON.stringify(identity));
  keyCache.clear();
  return identity;
}

/** 对端公钥的可读指纹（安全码比对用）：x+y 取 32 字符分 4 组大写 */
export function peerFingerprint(peerJwk) {
  const data = typeof peerJwk === 'string' ? JSON.parse(peerJwk || '{}') : peerJwk;
  if (!data || !data.x) return '';
  const hash = String(data.x + data.y).replace(/[^A-Za-z0-9]/g, '').slice(0, 32).toUpperCase();
  return (hash.match(/.{1,4}/g) || []).join(' ');
}

export function clearCache() { keyCache.clear(); }
