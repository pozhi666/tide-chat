/* Web Push 前端：向浏览器申请订阅、上报服务端、维护每台设备的状态。
   Service Worker 只负责收推送与点击跳转（见 /sw.js），这里负责权限与 API。 */
import { api } from './api.js';

export function supported() {
  return typeof navigator !== 'undefined'
    && 'serviceWorker' in navigator
    && 'PushManager' in window
    && 'Notification' in window;
}

function urlBase64ToUint8Array(base64) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

function bufToBase64(buf) {
  if (!buf) return '';
  const bytes = new Uint8Array(buf);
  let text = '';
  for (let i = 0; i < bytes.length; i += 1) text += String.fromCharCode(bytes[i]);
  return btoa(text);
}

function keyOf(sub) {
  // Chrome 用 getKey，标准里是 options.keys；两边都兜一下
  const p256dh = sub.getKey ? sub.getKey('p256dh') : (sub.options && sub.options.keys && sub.options.keys.p256dh);
  const auth = sub.getKey ? sub.getKey('auth') : (sub.options && sub.options.keys && sub.options.keys.auth);
  return { p256dh: bufToBase64(p256dh), auth: bufToBase64(auth) };
}

async function registration() {
  const reg = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready.catch(() => {});
  return reg;
}

export async function getConfig() {
  return api.get('/api/push/config');
}

export async function getState() {
  const out = { supported: supported(), permission: 'default', browserSubscribed: false, subscriptions: [], config: null };
  if (!supported()) return out;
  out.permission = Notification.permission;
  try { out.config = await getConfig(); } catch { /* 服务端没开也照常返回 */ }
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    out.browserSubscribed = !!sub;
  } catch { /* ignore */ }
  try { out.subscriptions = (await api.get('/api/push/subscriptions')).subscriptions || []; } catch { /* ignore */ }
  return out;
}

export async function enablePush(mode = 'mentions') {
  if (!supported()) throw new Error('当前浏览器不支持后台推送');
  const config = await getConfig();
  if (!config.enabled || !config.publicKey) throw new Error('服务器没有开启推送');
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('通知权限被拒绝，请在浏览器设置里允许');
  const reg = await registration();
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(config.publicKey),
    });
  }
  const keys = keyOf(sub);
  if (!keys.p256dh || !keys.auth) throw new Error('浏览器没有返回推送密钥');
  await api.post('/api/push/subscribe', {
    endpoint: sub.endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    mode: mode === 'all' ? 'all' : 'mentions',
  });
  return { endpoint: sub.endpoint, mode };
}

export async function setMode(mode) {
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = reg ? await reg.pushManager.getSubscription() : null;
  if (!sub) return enablePush(mode);
  const keys = keyOf(sub);
  await api.post('/api/push/subscribe', {
    endpoint: sub.endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    mode: mode === 'all' ? 'all' : 'mentions',
  });
  return { endpoint: sub.endpoint, mode };
}

export async function disablePush() {
  if (!supported()) return { ok: true };
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = reg ? await reg.pushManager.getSubscription() : null;
  if (sub) {
    await api.del(`/api/push/subscriptions?endpoint=${encodeURIComponent(sub.endpoint)}`).catch(() => {});
    await sub.unsubscribe().catch(() => {});
  }
  // 服务端还有别的设备（或浏览器订阅已丢失）时，按 id 一并清掉本账号的订阅
  const subs = (await api.get('/api/push/subscriptions')).subscriptions || [];
  for (const s of subs) {
    await api.del(`/api/push/subscriptions/${s.id}`).catch(() => {});
  }
  return { ok: true };
}

export async function sendTest() {
  return api.post('/api/push/test');
}
