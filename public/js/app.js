/* ==========================================================================
   Tide 聊天室 — 前端主程序
   单页应用，无框架。模块：状态 → 渲染 → 事件 → 实时同步。
   ========================================================================== */
import { api, getToken, setToken, ApiError } from './api.js';
import {
  $, $$, el, escapeHtml, timeOf, dayKey, dayLabel, fullTime, relativeTime,
  initials, avatarEl, debounce, throttle, toast, copyText, autoGrow, EMOJI_SET, playBeep,
} from './util.js';
import { createDrafts } from './drafts.js';
import { createThreadDrafts } from './thread-drafts.js';
import { showHistory } from './history.js';
import { showSearch, highlight } from './search.js';
import { renderMarkdown } from './markdown.js';
import { bytesLabel, isPicture, previewFiles, viewImages } from './media.js';
import { uploadFile } from './uploader.js';
import {
  ensureIdentity, hasIdentity, encryptFor, decryptFrom, looksEncrypted,
  fingerprint as e2eFingerprint, exportIdentity, importIdentity,
  regenerateIdentity, peerFingerprint,
} from './crypto.js';
import { Socket } from './ws.js';
import { CallManager } from './call.js';
import {
  supported as pushSupported, getState as getPushState, enablePush as enableWebPush,
  disablePush as disableWebPush, setMode as setWebPushMode, sendTest as sendWebPushTest,
} from './push.js';

/* ------------------------------- 状态 ------------------------------- */

const PREFS_KEY = 'tide.prefs';
const S = {
  selectMode: false,
  selected: new Set(),
  filterState: null,
  filterViews: [],
  me: null,
  rooms: [],
  dms: [],
  folders: [],
  activeFolder: 'all',
  roomId: null,
  room: null,
  members: [],
  messages: [],
  byId: new Map(),
  online: new Set(),
  presence: new Map(),
  presenceMeta: new Map(),
  typing: new Map(),
  replyTo: null,
  hasMore: false,
  loadingOlder: false,
  unread: new Map(),
  unreadResume: null,
  threadUnread: new Map(),
  threadUnreadOrder: new Map(),
  threadUnreadRevision: 0,
  installPrompt: null,
  pins: [],
  meta: null,
  socket: null,
  connectionGap: null,
  pendingText: new Map(),
  connectionStatus: 'idle',
  call: null,
  roomCalls: new Map(),
  lastDay: null,
  atBottom: true,
  prefs: { sound: true, notify: true, compact: false },
  uploadAbort: null,
  roomEpoch: 0,
  loadingRoom: false,
  bookmarkRefresh: null,
  threadPanel: null,
  channelRoleRevision: 0,
};

try {
  Object.assign(S.prefs, JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'));
} catch { /* ignore */ }

function savePrefs() {
  localStorage.setItem(PREFS_KEY, JSON.stringify(S.prefs));
}

const isMobile = () => window.matchMedia('(max-width: 760px)').matches;

/* ------------------------------- DOM ------------------------------- */

const D = {};
function cacheDom() {
  const ids = [
    'auth-screen', 'app', 'login-form', 'register-form', 'guest-form', 'server-status',
    'room-list', 'me-avatar', 'me-name', 'me-status', 'messages', 'empty-state',
    'room-name', 'room-topic', 'member-list', 'members-panel', 'composer', 'composer-input',
    'typing', 'reply-preview', 'reply-name', 'reply-body', 'jump-latest', 'jump-count',
    'modal-root', 'call-overlay', 'call-remotes', 'call-local', 'call-peer', 'call-state',
    'call-banner', 'call-banner-text', 'call-banner-join', 'call-incoming', 'call-stats',
    'call-timer', 'call-stats-text',
    'file-input', 'avatar-input', 'upload-progress', 'composer-hint', 'composer-keys', 'pin-banner', 'sidebar',
    'btn-notify', 'notify-panel', 'notify-badge', 'notify-list', 'notify-close', 'notify-read-all', 'notify-room',
    'btn-threads',
    'filter-bar', 'filter-name', 'filter-clear', 'btn-voice', 'filter-save', 'filter-views',
    'folder-tabs', 'send-retry', 'send-retry-title', 'send-retry-preview', 'btn-retry-send', 'btn-dismiss-send', 'connection-bar', 'connection-title', 'connection-detail', 'connection-retry',
  ];
  for (const id of ids) D[id.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = document.getElementById(id);
}

/* ------------------------------- 启动 ------------------------------- */

boot();

async function boot() {
  cacheDom();
  const legacyInvite = /^\/join\/([a-z0-9]{12})\/?$/.exec(location.pathname);
  if (legacyInvite && !location.hash) history.replaceState(null, '', '/#/join/' + legacyInvite[1]);
  initPwa();
  initCrossTab();
  $('#btn-forgot')?.addEventListener('click', openForgot);
  loadAuthProviders();
  bindAuth();
  applyTheme(localStorage.getItem('tide.theme') || 'light');
  try {
    S.meta = await api.get('/api/meta');
  } catch {
    setServerStatus('服务器暂不可达，请确认已启动', true);
  }
  if (S.meta) {
    setServerStatus(`服务正常 · Tide v${S.meta.version}`);
    // 默认管理员口令改过之后，登录页不再展示首次运行提示
    const hint = document.getElementById('login-hint');
    if (hint) hint.hidden = !S.meta.firstRun || !!totpChallenge;
    $('[data-auth-tab=register]').hidden = S.meta.allowRegister === false;
    $('[data-auth-tab=guest]').hidden = S.meta.allowGuest === false;
    $('.auth-tabs').hidden = $$('.auth-tabs .tab:not([hidden])').length === 1;
    if ($('.auth-tabs .tab.active').hidden) $('[data-auth-tab=login]').click();
    if (S.meta.maxMessageLength > 0) D.composerInput.maxLength = S.meta.maxMessageLength;
    updateWebauthnLoginButton();
    updateScheduleButton();
  }
  // 先等 hash 流程走完：OAuth 回调/验证邮件/重置密码都可能直接改变登录状态
  const hashResult = await handleAuthHash();
  if (hashResult === 'app' || hashResult === 'oauth2fa') return;
  if (getToken()) {
    try {
      const data = await api.get('/api/me');
      return enterApp(data);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setToken('');
      else setServerStatus(e.message, true);
      if (e.status !== 401) return showAuth();
    }
  }
  showAuth();
}

function setServerStatus(text, isError = false) {
  if (!D.serverStatus) return;
  D.serverStatus.dataset.state = isError ? 'error' : 'online';
  D.serverStatus.textContent = text;
  D.serverStatus.style.color = isError ? 'var(--danger)' : '';
}

function showAuth() {
  resetMobilePrimary();
  closeActionSheet();
  S.pendingText.clear();
  clearConnectionGap();
  S.connectionStatus = 'idle';
  renderConnection();
  resetTotpLogin();
  $('[data-auth-tab=login]').click();
  D.authScreen.hidden = false;
  $('#auth-invite-hint').hidden = !inviteFromHash(location.hash);
  D.app.hidden = true;
}

function applyTheme(theme) {
  let resolved = theme;
  if (theme === 'auto') {
    resolved = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  document.documentElement.dataset.theme = resolved === 'light' ? 'light' : 'dark';
  document.querySelector('meta[name=theme-color]').content = resolved === 'light' ? '#ffffff' : '#152234';
  localStorage.setItem('tide.theme', theme);
}

/* ---------------------------- 通知中心 ---------------------------- */

const notifyState = { filter: 'unread', roomId: '', items: [], counts: { total: 0, mention: 0, dm: 0 }, expanded: new Set() };

function updateNotifyBadge() {
  if (!D.notifyBadge) return;
  const n = notifyState.counts.total || 0;
  D.notifyBadge.hidden = n === 0;
  D.notifyBadge.textContent = n > 99 ? '99+' : String(n);
  D.btnNotify?.classList.toggle('has-unread', n > 0);
}

async function refreshNotifications() {
  try {
    const params = new URLSearchParams({ filter: notifyState.filter, limit: '40' });
    if (notifyState.roomId) params.set('roomId', notifyState.roomId);
    const data = await api.get(`/api/notifications?${params}`);
    notifyState.items = data.items || [];
    notifyState.counts = data.counts || notifyState.counts;
    updateNotifyBadge();
    renderNotifyList();
  } catch (e) {
    notifyState.items = [];
    renderNotifyList();
  }
}

function renderNotifyList() {
  if (!D.notifyList) return;
  D.notifyList.innerHTML = '';
  if (!notifyState.items.length) {
    D.notifyList.append(el('li', { class: 'empty-line', text: notifyState.filter === 'mention' ? '还没有人 @ 你' : '没有未读消息' }));
    return;
  }
  const groups = new Map();
  for (const item of notifyState.items) {
    if (!groups.has(item.roomId)) {
      groups.set(item.roomId, { roomId: item.roomId, roomName: item.roomName, isDm: item.isDm, mention: false, items: [] });
    }
    const g = groups.get(item.roomId);
    g.items.push(item);
    g.mention = g.mention || item.mention;
  }
  for (const g of groups.values()) {
    const latest = g.items[0];
    const expanded = notifyState.expanded.has(g.roomId);
    const li = el('li', { class: `notify-group${g.isDm ? ' dm' : ''}${g.mention ? ' mention' : ''}` });
    const head = el('div', {
      class: 'notify-group-head',
      onclick: () => { closeNotifications(); openRoom(g.roomId, latest.id); },
    }, [
      el('div', { class: 'notify-meta' }, [
        el('strong', { text: g.isDm ? `${latest.displayName}（私信）` : g.roomName }),
        el('span', { class: 'notify-room-name', text: g.isDm ? '私信' : g.roomName }),
        g.mention ? el('span', { class: 'notify-tag', text: '提到你' }) : null,
      ]),
      el('span', { class: 'notify-count', text: `${g.items.length} 条新消息` }),
    ]);
    li.append(head, el('p', { class: 'notify-body', text: latest.body || '（文件消息）' }));
    if (g.items.length > 1) {
      const toggle = el('button', {
        class: 'notify-expand', type: 'button',
        text: expanded ? '收起明细' : `展开 ${g.items.length} 条`,
      });
      toggle.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (expanded) notifyState.expanded.delete(g.roomId);
        else notifyState.expanded.add(g.roomId);
        renderNotifyList();
      });
      li.append(toggle);
      if (expanded) {
        const detail = el('div', { class: 'notify-details' });
        for (const it of g.items) {
          detail.append(el('div', { class: 'notify-detail' }, [
            el('span', { class: 'notify-detail-name', text: it.displayName }),
            el('span', { class: 'notify-detail-body', text: it.body || '（文件消息）' }),
          ]));
        }
        li.append(detail);
      }
    }
    D.notifyList.append(li);
  }
}

function openNotifications() {
  if (!D.notifyPanel) return;
  const roomSel = D.notifyRoom;
  if (roomSel && roomSel.options.length <= 1) {
    for (const r of [...S.rooms, ...S.dms]) {
      roomSel.append(el('option', { value: String(r.id), text: r.isDm ? '私信' : r.name }));
    }
  }
  D.notifyPanel.hidden = false;
  refreshNotifications();
}

function closeNotifications() {
  if (D.notifyPanel) D.notifyPanel.hidden = true;
}

function bindNotificationCenter() {
  D.btnNotify?.addEventListener('click', () => {
    if (D.notifyPanel?.hidden === false) closeNotifications();
    else openNotifications();
  });
  D.notifyClose?.addEventListener('click', closeNotifications);
  document.querySelectorAll('.notify-filter').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.notify-filter').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      notifyState.filter = btn.dataset.filter;
      refreshNotifications();
    });
  });
  D.notifyRoom?.addEventListener('change', () => {
    notifyState.roomId = D.notifyRoom.value;
    refreshNotifications();
  });
  D.notifyReadAll?.addEventListener('click', async () => {
    try {
      const res = await api.post('/api/notifications/read-all', {});
      notifyState.counts = res.counts;
      updateNotifyBadge();
      S.unread.clear();
      renderRoomList();
      updateUnreadTitle();
      refreshNotifications();
      toast('已全部标记为已读');
    } catch (e) { toast(e.message, 'error'); }
  });
  document.addEventListener('click', (ev) => {
    if (!D.notifyPanel || D.notifyPanel.hidden) return;
    const inside = D.notifyPanel.contains(ev.target) || D.btnNotify?.contains(ev.target);
    if (!inside) closeNotifications();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && D.notifyPanel && !D.notifyPanel.hidden) closeNotifications();
  });
  refreshNotifications();
  setInterval(() => { if (!document.hidden) refreshNotifications(); }, 60000);
}

async function loadAuthProviders() {
  const row = document.getElementById('oauth-row');
  if (!row) return;
  try {
    const { providers } = await api.get('/api/auth/providers');
    if (!providers || !providers.length) { row.hidden = true; return; }
    row.innerHTML = '';
    row.hidden = false;
    for (const p of providers) {
      row.append(el('a', {
        class: 'btn ghost block oauth-btn',
        href: `/api/auth/oauth/${encodeURIComponent(p.id)}/start`,
        text: `用 ${p.name} 登录`,
      }));
    }
  } catch { row.hidden = true; }
}

async function handleAuthHash() {
  const hash = location.hash || '';
  const oauthToken = /#oauth-token=([A-Za-z0-9_-]+)/.exec(hash);
  const oauth2fa = /#oauth-2fa=([A-Za-z0-9_-]+)/.exec(hash);
  const oauthError = /#oauth-error=([^&]+)/.exec(hash);
  const verify = /#verify-email\?token=([A-Za-z0-9_-]+)/.exec(hash);
  const reset = /#reset-password\?token=([A-Za-z0-9_-]+)/.exec(hash);

  if (oauth2fa) {
    history.replaceState(null, '', location.pathname + '#/');
    setToken('');
    showAuth();
    totpChallenge = oauth2fa[1];
    showTotpLogin(true);
    toast('第三方登录还需要两步验证', 'success');
    return 'oauth2fa';
  }

  if (oauthToken) {
    history.replaceState(null, '', location.pathname + '#/');
    setToken(oauthToken[1]);
    try {
      const me = await api.get('/api/me');
      enterApp(me);
      toast(`欢迎，${me.user.displayName}`, 'success');
    } catch (e) { toast(e.message || '第三方登录失败', 'error'); showAuth(); }
    return 'app';
  }

  if (oauthError) {
    history.replaceState(null, '', location.pathname + '#/');
    toast(decodeURIComponent(oauthError[1]), 'error');
    return false;
  }

  if (verify) {
    history.replaceState(null, '', location.pathname + '#/');
    try {
      const r = await api.post('/api/auth/verify-email', { token: verify[1] });
      toast(`邮箱已验证：${r.email}`, 'success');
      if (S.me) { S.me.emailVerified = true; }
    } catch (e) { toast(e.message, 'error'); }
    return false;
  }

  if (reset) {
    history.replaceState(null, '', location.pathname + '#/');
    const pw = el('input', { type: 'password', placeholder: '新密码，至少 6 位' });
    openModal({
      title: '重置密码',
      body: [
        el('p', { class: 'hint', text: '设置新密码后，所有已登录设备都会退出。' }),
        el('label', { class: 'field' }, [el('span', { text: '新密码' }), pw]),
      ],
      footer: [
        el('button', { class: 'btn ghost', text: '取消', onclick: () => closeModal() }),
        el('button', {
          class: 'btn primary', text: '确认重置',
          onclick: async () => {
            try {
              const r = await api.post('/api/auth/reset', { token: reset[1], password: pw.value });
              toast('密码已重置，请用新密码登录', 'success');
              closeModal();
              setToken('');
              if (r.username) {
                const loginUser = document.querySelector('#login-form [name=username]');
                if (loginUser) loginUser.value = r.username;
              }
              showAuth();
            } catch (e) { toast(e.message, 'error'); }
          },
        }),
      ],
    });
  }
}

function openForgot() {
  const account = el('input', { placeholder: '用户名或邮箱' });
  openModal({
    title: '找回密码',
    body: [
      el('p', { class: 'hint', text: '填账号或邮箱，服务器会发一封重置邮件。没配邮件服务时，链接会写进服务端日志。' }),
      el('label', { class: 'field' }, [el('span', { text: '账号' }), account]),
    ],
    footer: [
      el('button', { class: 'btn ghost', text: '取消', onclick: () => closeModal() }),
      el('button', {
        class: 'btn primary', text: '发送重置邮件',
        onclick: async () => {
          try {
            const r = await api.post('/api/auth/forgot', { account: account.value.trim() });
            toast(r.delivered === 'smtp' ? '邮件已发出，请查收' : '请求已受理，请找管理员取重置链接', 'success');
            closeModal();
          } catch (e) { toast(e.message, 'error'); }
        },
      }),
    ],
  });
}

function initPwa() {
  if ('serviceWorker' in navigator) {
    const local = ['localhost', '127.0.0.1'].includes(location.hostname);
    if (location.protocol === 'https:' || local) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  }
  window.addEventListener('beforeinstallprompt', (ev) => {
    ev.preventDefault();
    S.installPrompt = ev;
  });
  window.addEventListener('appinstalled', () => { S.installPrompt = null; });
}

function initCrossTab() {
  if (!('BroadcastChannel' in window)) return;
  try {
    S.syncChannel = new BroadcastChannel('tide-sync');
  } catch { return; }
  S.syncChannel.addEventListener('message', (ev) => {
    const data = ev.data || {};
    if (data.userId !== S.me?.id || data.type !== 'unread' || !Array.isArray(data.entries)) return;
    S.unread = new Map(data.entries);
    renderRoomList(); updateUnreadTitle();
  });
}

/** 未读数变化后同步给其它标签页，并更新标题 */
function syncUnread() {
  updateUnreadTitle();
  if (S.syncChannel) {
    S.syncChannel.postMessage({ type: 'unread', userId:S.me?.id, entries: [...S.unread.entries()] });
  }
}

function updateUnreadTitle() {
  let total = 0;
  for (const n of S.unread.values()) total += n;
  const base = 'Tide 聊天室';
  document.title = total > 0 ? `(${total}) ${base}` : base;
  if (navigator.setAppBadge) {
    if (total > 0) navigator.setAppBadge(total).catch(() => {});
    else navigator.clearAppBadge?.().catch(() => {});
  }
}

/* ------------------------------- 认证 ------------------------------- */

function field(form, name) {
  return form.querySelector(`[name="${name}"]`);
}

let totpChallenge = null;

function webauthnBrowserSupported() {
  return typeof window !== 'undefined' && !!window.PublicKeyCredential
    && !!navigator.credentials && typeof navigator.credentials.get === 'function';
}

function webauthnSupported() {
  return webauthnBrowserSupported() && !!(S.meta && S.meta.features && S.meta.features.webauthn);
}

function b64urlToBuf(value) {
  const s = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = s + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bufToB64url(value) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function preparePublicKey(options) {
  const out = { ...options, challenge: b64urlToBuf(options.challenge) };
  if (out.user) out.user = { ...out.user, id: b64urlToBuf(out.user.id) };
  for (const key of ['allowCredentials', 'excludeCredentials']) {
    if (Array.isArray(out[key])) out[key] = out[key].map((c) => ({ ...c, id: b64urlToBuf(c.id) }));
  }
  return out;
}

function credentialToJSON(credential) {
  const r = credential.response || {};
  const response = {
    clientDataJSON: bufToB64url(r.clientDataJSON),
  };
  if (r.attestationObject) response.attestationObject = bufToB64url(r.attestationObject);
  if (r.authenticatorData) response.authenticatorData = bufToB64url(r.authenticatorData);
  if (r.signature) response.signature = bufToB64url(r.signature);
  if (r.userHandle) response.userHandle = bufToB64url(r.userHandle);
  try {
    const transports = typeof r.getTransports === 'function' ? r.getTransports() : null;
    if (transports && transports.length) response.transports = transports;
  } catch { /* ignore */ }
  return {
    id: credential.id,
    rawId: bufToB64url(credential.rawId),
    type: credential.type,
    response,
  };
}

function updateWebauthnLoginButton() {
  const btn = document.getElementById('btn-webauthn-login');
  if (btn) btn.hidden = !webauthnSupported() || !!totpChallenge;
}

async function loginWithWebauthn() {
  const username = field(D.loginForm, 'username').value.trim();
  if (!username) return toast('请先填写用户名，再使用通行密钥', 'error');
  const btn = document.getElementById('btn-webauthn-login');
  if (btn) btn.disabled = true;
  try {
    const opt = await api.post('/api/auth/webauthn/options', { username });
    if (!webauthnBrowserSupported()) throw new Error('当前浏览器不支持通行密钥');
    const credential = await navigator.credentials.get({ publicKey: preparePublicKey(opt.publicKey) });
    if (!credential) throw new Error('没有选择通行密钥');
    const data = await api.post('/api/auth/webauthn/verify', {
      challenge: opt.challenge,
      credential: credentialToJSON(credential),
    });
    setToken(data.token);
    enterApp({ user: data.user, rooms: [], dms: [] });
    toast(`欢迎，${data.user.displayName}`, 'success');
  } catch (e) {
    toast(e.message || '通行密钥登录失败，可改用密码登录', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function showTotpLogin(on) {
  const toggle = (id, hidden) => {
    const node = document.getElementById(id);
    if (node) node.hidden = hidden;
  };
  $('#auth-title').textContent = on ? '两步验证' : '欢迎回来';
  toggle('login-hint', on || !S.meta?.firstRun);
  for (const input of D.loginForm.querySelectorAll('[name=username], [name=password]')) input.disabled = on;
  for (const id of ['login-user-field', 'login-password-field', 'login-submit', 'btn-forgot']) {
    toggle(id, on);
  }
  const oauth = document.getElementById('oauth-row');
  if (oauth) oauth.hidden = on || !oauth.childElementCount;
  toggle('login-totp', !on);
  updateWebauthnLoginButton();
  if (on) {
    const errBox = D.loginForm.querySelector('#login-totp [data-error]');
    if (errBox) errBox.textContent = '';
    const input = D.loginForm.querySelector('[name=totp]');
    if (input) {
      input.value = '';
      setTimeout(() => input.focus(), 30);
    }
  }
}

function resetTotpLogin() {
  totpChallenge = null;
  const form = document.getElementById('login-form');
  if (!form) return;
  showTotpLogin(false);
  const toggle = document.getElementById('totp-recovery-toggle');
  if (toggle) toggle.checked = false;
  const input = form.querySelector('[name=totp]');
  if (input) {
    input.value = '';
    input.maxLength = 6;
    input.inputMode = 'numeric';
    input.placeholder = '000000';
  }
  const label = document.getElementById('totp-code-label');
  if (label) label.textContent = '验证码';
  const errBox = form.querySelector('[data-error]');
  if (errBox) errBox.textContent = '';
}

async function submitTotpLogin(form) {
  const errBox = form.querySelector('#login-totp [data-error]');
  const btn = document.getElementById('login-totp-submit');
  const input = form.querySelector('[name=totp]');
  const recovery = !!document.getElementById('totp-recovery-toggle')?.checked;
  const code = String(input?.value || '').trim();
  errBox.textContent = '';
  if (!code) {
    errBox.textContent = recovery ? '请输入恢复码' : '请输入 6 位验证码';
    return;
  }
  btn.disabled = true;
  try {
    const data = await api.post('/api/auth/login/totp', { challenge: totpChallenge, code, recovery });
    totpChallenge = null;
    showTotpLogin(false);
    setToken(data.token);
    enterApp({ user: data.user, rooms: [], dms: [] });
  } catch (e) {
    errBox.textContent = e.message;
    if (e.code === 'totp_expired' || e.code === 'totp_used') {
      totpChallenge = null;
      errBox.textContent = `${e.message}，请点“返回重新登录”`;
    }
    input?.focus();
  } finally {
    btn.disabled = false;
  }
}

function bindAuth() {
  $('#auth-theme').addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  });
  const titles = { login: '欢迎回来', register: '创建账号', guest: '游客体验' };
  const tabs = $$('[data-auth-tab]');
  tabs.forEach((tab) => {
    tab.addEventListener('keydown', (ev) => {
      const visible = tabs.filter(t => !t.hidden);
      const index = visible.indexOf(tab);
      const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: visible.length - 1 }[ev.key];
      if (next === undefined) return;
      ev.preventDefault();
      const target = visible[(next + visible.length) % visible.length];
      target.click();
      target.focus();
    });
    tab.addEventListener('click', () => {
      const target = tab.dataset.authTab;
      if (target !== 'login' && totpChallenge) resetTotpLogin();
      tabs.forEach((t) => {
        t.classList.toggle('active', t === tab);
        t.setAttribute('aria-selected', String(t === tab));
        t.tabIndex = t === tab ? 0 : -1;
      });
      $('#auth-title').textContent = totpChallenge ? '两步验证' : titles[target];
      $$('.auth-form').forEach((form) => { form.hidden = form.dataset.panel !== target; });
      $$('.reveal[aria-pressed=true]').forEach((btn) => btn.click());
    });
  });
  $$('.reveal').forEach((btn) => btn.addEventListener('click', () => {
    const input = btn.previousElementSibling;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.setAttribute('aria-pressed', String(show));
    btn.setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
  }));

  D.loginForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.currentTarget;
    if (totpChallenge) return submitTotpLogin(form);
    const errBox = form.querySelector('[data-error]');
    errBox.textContent = '';
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const data = await api.post('/api/auth/login', {
        username: field(form, 'username').value.trim(),
        password: field(form, 'password').value,
      });
      if (data.twoFactorRequired) {
        totpChallenge = data.challenge;
        showTotpLogin(true);
        return;
      }
      setToken(data.token);
      enterApp({ user: data.user, rooms: [], dms: [] });
    } catch (e) {
      errBox.textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  });

  const totpBack = $('#btn-totp-back');
  if (totpBack) totpBack.addEventListener('click', () => resetTotpLogin());
  const webauthnBtn = $('#btn-webauthn-login');
  if (webauthnBtn) webauthnBtn.addEventListener('click', loginWithWebauthn);
  const recoveryToggle = $('#totp-recovery-toggle');
  if (recoveryToggle) {
    recoveryToggle.addEventListener('change', () => {
      const input = D.loginForm.querySelector('[name=totp]');
      const label = $('#totp-code-label');
      input.value = '';
      input.maxLength = recoveryToggle.checked ? 12 : 6;
      input.inputMode = recoveryToggle.checked ? 'text' : 'numeric';
      input.placeholder = recoveryToggle.checked ? 'XXXXX-XXXXX' : '000000';
      if (label) label.textContent = recoveryToggle.checked ? '恢复码' : '验证码';
      input.focus();
    });
  }

  D.registerForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.currentTarget;
    const errBox = form.querySelector('[data-error]');
    errBox.textContent = '';
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const data = await api.post('/api/auth/register', {
        username: field(form, 'username').value.trim(),
        displayName: field(form, 'displayName').value.trim(),
        password: field(form, 'password').value,
      });
      setToken(data.token);
      enterApp({ user: data.user, rooms: [], dms: [] });
    } catch (e) {
      errBox.textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  });

  D.guestForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.currentTarget;
    const errBox = form.querySelector('[data-error]');
    errBox.textContent = '';
    try {
      form.querySelector('button[type=submit]').disabled = true;
      const data = await api.post('/api/auth/guest', { displayName: field(form, 'displayName').value.trim() });
      setToken(data.token);
      enterApp({ user: data.user, rooms: [], dms: [] });
    } catch (e) {
      errBox.textContent = e.message;
    } finally {
      form.querySelector('button[type=submit]').disabled = false;
    }
  });

  window.addEventListener('tide:unauthorized', () => {
    setToken('');
    if (S.socket) { S.socket.close(); S.socket = null; }
    S.pendingText.clear();
    drafts.clear();
    cancelRoomMedia();
    S.roomEpoch++;
    S.roomId = null;
    S.room = null;
    S.me = null;
    S.unread.clear();
    S.byId.clear();
    D.composerInput.value = '';
    D.messages.replaceChildren();
    closeModal();
    toast('登录已过期，请重新登录', 'error');
    showAuth();
  });
}

/* ------------------------------- 进入应用 ------------------------------- */

async function enterApp(data) {
  D.authScreen.hidden = true;
  $$('.reveal[aria-pressed=true]').forEach((btn) => btn.click());
  $$('.auth-form').forEach((form) => form.reset());
  D.app.hidden = false;
  S.me = data.user;
  applyTheme(S.me.theme || 'light');
  S.unread.clear();
  S.rooms = data.rooms || [];
  S.dms = data.dms || [];
  allChats().forEach((r) => { if (r.unread) S.unread.set(r.id, r.unread); });

  S.activeFolder = "all";
  inboxState.clear();
  await syncInbox();
  if (S.me?.id!==data.user.id) return;
  renderMe();
  initFriends();
  renderRoomList();
  loadFolders();

  connectSocket();
  bindAppEvents();
  void syncIdentity();

  const hash = /^#\/room\/(\d+)(?:\?m=(\d+))?/.exec(location.hash);
  const handle = handleFromHash(location.hash);
  const invite = inviteFromHash(location.hash);
  const target = hash ? Number(hash[1]) : initialRoomId();
  if (invite) void openInviteLink(invite);
  else if (isMobile() && mobileTabFromHash()) selectMobilePrimary(mobileTabFromHash(), false);
  else if (target && (hash || !isMobile())) openRoom(target, hash?.[2] ? Number(hash[2]) : null, false);
  else if (isMobile()) showList();
  if (handle) void openHandle(handle);

  // 登录后补全房间/私信（来自 /api/auth 的响应不含列表）
  if (!S.rooms.length) {
    try {
      const me = await api.get('/api/me');
      S.rooms = me.rooms;
      S.dms = me.dms;
      renderRoomList();
      if (!inviteFromHash(location.hash) && !S.roomId && !isMobile() && initialRoomId()) openRoom(initialRoomId(), null, false);
    } catch { /* ignore */ }
  }
}

function renderMe() {
  const avatar = avatarEl(S.me);
  D.meAvatar.replaceWith(avatar);
  avatar.id = 'me-avatar';
  D.meAvatar = avatar;
  D.meName.textContent = S.me.displayName;
  updateMeStatus();
}

function updateMeStatus() {
  const map = { online: '在线', away: '离开', busy: '忙碌', offline: '离线' };
  const status = S.presence.get(S.me.id) || 'online';
  D.meStatus.replaceChildren(el('i', { class: 'dot ' + status }),
    el('em', { text: S.me.statusText || map[status] || '在线' }));
}

/* ------------------------------- 实时连接 ------------------------------- */

function browserOffline() { return navigator.onLine === false; }

function renderConnection() {
  if (!D.connectionBar) return;
  const state = S.connectionStatus;
  const gap = S.connectionGap;
  let title = '', detail = '', action = '';
  if (state === 'offline') {
    title = '当前离线';
    detail = '仍可编辑草稿，网络恢复后再发送。';
  } else if (state === 'connecting' || state === 'reconnecting') {
    title = state === 'connecting' ? '正在连接' : '实时连接已断开';
    detail = '正在重连。只要服务器可达，仍可发送文字消息。';
    if (state === 'reconnecting') action = '立即重连';
  } else if (state === 'online' && gap?.running) {
    title = '已重连';
    detail = '正在补齐这段时间的消息。';
  } else if (state === 'online' && gap?.pending) {
    title = '已重连';
    detail = gap.error ? '部分消息未能同步，可以重试。' : '还有消息待同步。';
    action = gap.error ? '重试同步' : '继续同步';
  }
  D.connectionBar.hidden = !title;
  D.connectionBar.dataset.state = state;
  D.connectionTitle.textContent = title;
  D.connectionDetail.textContent = detail;
  D.connectionRetry.hidden = !action;
  if (action) D.connectionRetry.textContent = action;
}

function clearConnectionGap() {
  S.connectionGap?.controller?.abort();
  S.connectionGap = null;
}

function rememberConnectionGap() {
  if (!S.roomId || S.loadingRoom || S.around || filterActive() || S.connectionGap) return;
  S.connectionGap = {
    roomId: S.roomId, epoch: S.roomEpoch,
    cursor: S.messages.at(-1)?.id ?? 0,
    running: false, pending: false, error: false, controller: null,
  };
}

function mergeRecoveredMessages(incoming, roomId) {
  const recovered = incoming.filter(m => !S.byId.has(m.id));
  if (!recovered.length) return;
  const stick = isNearBottom() && (!isMobile() || D.app.classList.contains('in-chat'));
  const last = S.messages.at(-1)?.id ?? 0;
  if (recovered[0].id > last) {
    for (const msg of recovered) appendMessageNode(msg, false);
  } else {
    // 实时包可能在补齐请求前抵达。保持消息顺序和当前阅读锚点，不重复通知。
    const baseTop = D.messages.getBoundingClientRect().top;
    const anchor = [...D.messages.querySelectorAll('[data-id]')].find(n => n.getBoundingClientRect().bottom > baseTop);
    const anchorId = anchor?.dataset.id;
    const offset = anchor?.getBoundingClientRect().top;
    const previousTop = D.messages.scrollTop;
    const merged = [...S.messages, ...recovered].sort((a, b) => a.id - b.id);
    D.messages.replaceChildren();
    S.messages = [];
    S.byId.clear();
    S.lastDay = null;
    for (const msg of merged) appendMessageNode(msg, false);
    if (S.hasMore) prependLoadMore();
    else showRoomIntro();
    if (!stick) {
      const node = anchorId && D.messages.querySelector(`[data-id="${anchorId}"]`);
      D.messages.scrollTop = node ? previousTop + node.getBoundingClientRect().top - offset : previousTop;
    }
  }
  updateRoomPreview(roomId, recovered.at(-1));
  if (stick) {
    scrollToBottom();
    markRead();
  } else {
    S.atBottom = false;
    setJump(Number(D.jumpCount.textContent || 0) + recovered.length);
  }
}

async function recoverRoomMessages(socket) {
  const gap = S.connectionGap;
  if (!gap || gap.running || socket !== S.socket || socket.status !== 'online') return;
  if (S.around || filterActive()) { clearConnectionGap(); renderConnection(); return; }
  const controller = new AbortController();
  gap.controller = controller;
  gap.running = true;
  gap.error = false;
  renderConnection();
  const current = () => !controller.signal.aborted && gap === S.connectionGap && socket === S.socket &&
    socket.status === 'online' && gap.roomId === S.roomId && gap.epoch === S.roomEpoch && !S.around && !filterActive();
  try {
    for (let page = 0; page < 5 && current(); page++) {
      const unreadRevision = S.threadUnreadRevision;
      const result = await api.get(`/api/rooms/${gap.roomId}/messages?after=${gap.cursor}&limit=100&threadUnread=1`, { signal: controller.signal });
      if (!current()) return;
      const items = result.messages.filter(m => m.id > gap.cursor).sort((a, b) => a.id - b.id);
      applyThreadUnreadSnapshot(result.threadUnread, unreadRevision);
      mergeRecoveredMessages(items, gap.roomId);
      for (const msg of items) updateDiscussionCount(msg);
      if (items.length) gap.cursor = items.at(-1).id;
      // 兼容旧后端：满页时多取一次确认，不把表示更早历史的 hasMore 当成向后游标。
      if (!items.length || !(result.hasMoreAfter ?? items.length === 100)) {
        clearConnectionGap();
        break;
      }
      gap.pending = true;
    }
  } catch {
    if (current()) { gap.pending = true; gap.error = true; }
  } finally {
    if (gap.controller === controller) {
      gap.controller = null;
      gap.running = false;
    }
    if (socket === S.socket) renderConnection();
  }
}

function connectSocket() {
  if (S.socket) S.socket.close();
  const socket = new Socket(getToken());
  S.socket = socket;

  socket.on('status', ({ status }) => {
    if (socket !== S.socket) return;
    if (status === 'offline' || status === 'reconnecting') {
      if (S.call?.mode || S.call?.pendingInvite) {
        S.call.cleanup();
        endCallUI();
        toast('实时连接断开，通话已结束。重连后可重新拨打。','error');
      }
      S.roomCalls.clear();
      renderCallBanner();
      rememberConnectionGap();
      const discussion = S.threadPanel;
      if (discussion && !discussion.unavailable) {
        discussion.catchupAt ??= discussion.newestId;
        discussion.catchupKnown = null;
        discussion.catchupController?.abort();
        discussion.catchupController = null;
        discussion.syncConnection();
      }
      const gap = S.connectionGap;
      gap?.controller?.abort();
      if (gap) { gap.running = false; gap.controller = null; }
      S.typing.clear();
      renderTyping();
    }
    S.connectionStatus = status;
    syncSendState();
    renderConnection();
    if (status === 'online') {
      if (S.roomId && !S.loadingRoom) socket.send('subscribe', { roomId: S.roomId });
      void recoverRoomMessages(socket);
      S.threadPanel?.syncConnection();
      void recoverOpenDiscussion(socket);
    }
  });

  const endSession = () => {
    if (socket === S.socket) window.dispatchEvent(new CustomEvent('tide:unauthorized'));
  };
  socket.on('session-ended', endSession);
  socket.on('hello', ({ needAuth }) => { if (needAuth) endSession(); });

  socket.on('ready', (data) => {
    if (socket !== S.socket) return;
    S.roomCalls.clear();
    renderCallBanner();
    S.me = data.user;
    S.rooms = data.rooms;
    S.dms = data.dms;
    S.online = new Set(data.onlineUserIds || []);
    S.unread.clear();
    allChats().forEach((r) => { if (r.unread) S.unread.set(r.id, r.unread); });
    syncUnread();
    renderRoomList();
    renderMe();
    void refreshFriends();
    syncInbox();
    if (!S.roomId && !isMobile() && initialRoomId()) openRoom(initialRoomId());
  });

  socket.on('message:new', ({ message, roomId }) => {
    if (roomId === S.roomId) historyListener?.({type:'new'});
    onIncoming(message, roomId);
  });
  socket.on('scheduled:update', ({ roomId, action, error }) => {
    if (action === 'failed') toast(`定时消息发送失败：${error || '房间或成员状态已变化'}`, 'error');
    if (scheduleRefresh && roomId === S.roomId) scheduleRefresh();
  });
  socket.on('message:update', ({ message }) => {
    if (message.roomId === S.roomId) historyListener?.({type:'edit',id:message.id});
    updateMessage(message);
  });
  socket.on('bookmark:update', ({ messageId, bookmarked }) => {
    historyListener?.({type:'bookmark',id:messageId,value:bookmarked});
    const msg = S.byId.get(messageId);
    if (msg) { msg.bookmarked = !!bookmarked; refreshMessageNode(msg); }
    if (S.bookmarkRefresh) S.bookmarkRefresh();
  });
  socket.on('message:delete', ({ messageId, roomId, discussion }) => {
    if (socket !== S.socket || roomId !== S.roomId) return;
    historyListener?.({type:'delete',id:messageId});
    applyDiscussionStats(discussion);
    removeMessage(messageId);
    if (threadsModalOpen) refreshThreadsList();
  });
  socket.on('message:burned', ({ messageId, roomId, discussion }) => {
    if (socket !== S.socket || roomId !== S.roomId) return;
    historyListener?.({type:'delete',id:messageId});
    applyDiscussionStats(discussion);
    markDiscussionUnavailable(messageId);
    if (threadsModalOpen) refreshThreadsList();
    const msg = S.byId.get(messageId);
    if (!msg) return;
    msg.burned = true;
    msg.deletedAt = Date.now();
    msg.body = '';
    msg.attachment = null;
    msg.attachments = [];
    msg.ttlSeconds = null;
    msg.expireAt = null;
    refreshMessageNode(msg);
  });
  socket.on('draft:update', ({ roomId, body }) => {
    if (socket !== S.socket) return;
    drafts.receive(roomId, body);
  });
  socket.on('message:reaction', ({ messageId, reactions }) => {
    const msg = S.byId.get(messageId);
    if (msg) { msg.reactions = reactions; refreshMessageNode(msg); }
  });

  socket.on('thread:new', ({ roomId, rootId, message }) => {
    if (socket !== S.socket || roomId !== S.roomId) return;
    updateDiscussionCount(message);
    const panel = S.threadPanel;
    if (panel?.rootId === rootId) appendThreadItem(panel, message);
    if (threadOpening?.rootId === rootId && threadOpening.epoch === S.roomEpoch) {
      threadOpening.messages.set(message.id, message);
    }
  });

  socket.on('thread:unread', ({ roomId, rootId, unread, revision }) => {
    if (socket !== S.socket || roomId !== S.roomId) return;
    if (!setThreadUnread(rootId, unread, revision)) return;
    if (unread > 0 && S.threadPanel?.rootId === rootId && !S.threadPanel.unavailable) markDiscussionRead(rootId);
    if (threadsModalOpen) refreshThreadsList();
  });

  socket.on('thread:read', ({ roomId, rootId, revision }) => {
    if (socket !== S.socket || roomId !== S.roomId) return;
    if (!setThreadUnread(rootId, 0, revision, true)) return;
    if (threadsModalOpen) refreshThreadsList();
  });

  socket.on('folder:update', async () => {
    await loadFolders();
    renderRoomList();
  });

  socket.on('typing', ({ roomId, userId, displayName, typing }) => {
    if (userId === S.me.id) return;
    if (typing) S.typing.set(userId, { name: displayName, at: Date.now(), roomId });
    else S.typing.delete(userId);
    renderTyping();
    renderRoomList();
  });

  socket.on('presence', ({ userId, presence, statusText, displayName, lastSeenAt, hidden }) => {
    if (presence === 'offline') S.online.delete(userId); else S.online.add(userId);
    S.presence.set(userId, presence);
    S.presenceMeta.set(userId, { lastSeenAt: lastSeenAt || 0, hidden: !!hidden });
    const update = (person) => {
      if (person?.id !== userId) return;
      person.presence = presence;
      if (typeof displayName === 'string') person.displayName = displayName;
      if (typeof statusText === 'string') person.statusText = statusText;
    };
    update(S.members.find(m=>m.id===userId));
    for (const dm of S.dms) update(dm.peer);
    if (S.room?.peer?.id === userId) { update(S.room.peer); renderTopbar(); }
    if (userId === S.me.id) { if (!hidden) update(S.me); updateMeStatus(); }
    renderMembers();
    renderRoomList();
  });

  socket.on('read:ack', ({ roomId, lastReadId }) => {
    const room = allChats().find((r) => r.id === roomId);
    if (room?.lastMessage?.id > lastReadId) return;
    // 同一账号在别的设备上已读，这边的角标要立刻跟着清掉
    if (S.unread.delete(roomId)) {
      renderRoomList();
      syncUnread();
    }
    if (room) room.unread = 0;
  });

  socket.on('read', ({ roomId, userId, lastReadId }) => {
    if (roomId !== S.roomId) return;
    const member = S.members.find((m) => m.id === userId);
    if (member) { member.lastReadId = lastReadId; renderMembers(); }
  });

  socket.on('inbox:update', ({entry})=>{if(socket===S.socket) applyInbox(entry);});
  socket.on('friends:changed', () => { if (socket === S.socket) void refreshFriends(); });

  socket.on('room:joined', ({ room, passive }) => {
    upsertRoom(room);
    if (isFriendGroup(room)) repaintFriendViews();
    if (!passive && !S.roomId) openRoom(room.id);
  });

  socket.on('room:update', ({ room }) => {
    // 房间广播可能来自其他成员，保留当前用户自己的角色和阅读状态。
    const mine = allChats().find(r => r.id === room.id);
    if (mine) {
      room = { ...room };
      for (const key of ['joined','myRole','lastReadId','muted','unread']) room[key] = mine[key];
    }
    upsertRoom(room);
    if (isFriendGroup(room)) repaintFriendViews();
    if (room.secretChat) {
      threadDrafts.forgetRoom(S.me?.id, room.id);
      if (room.id === S.roomId && S.threadPanel) closeModal();
    }
    if (room.id === S.roomId && S.room) {
      S.room = { ...S.room, ...room };
      renderTopbar();
    }
  });

  socket.on('group:owner', event => { if (socket === S.socket) applyGroupOwner(event); });
  socket.on('room:deleted', ({ roomId }) => {
    if (!allChats().some(r => r.id === roomId)) return;
    removeJoinedRoom(roomId);
    toast('房间已删除');
  });
  socket.on('room:kicked', ({ roomId }) => removeJoinedRoom(roomId));

  socket.on('room:activity', ({ roomId, message }) => {
    const room = [...S.rooms, ...S.dms].find((r) => r.id === roomId);
    if (room && room.lastMessage?.id !== message.id && roomId !== S.roomId) {
      room.lastMessage = message;
      const n = (S.unread.get(roomId) || 0) + 1;
      S.unread.set(roomId, n);
      renderRoomList(); syncUnread();
    }
  });

  socket.on('mute:update', ({ roomId, muted }) => {
    const target = [...S.rooms, ...S.dms].find((r) => r.id === roomId);
    if (target) target.muted = !!muted;
    if (S.roomId === roomId) S.room.muted = !!muted;
    renderRoomList();
  });
  socket.on('dnd:update', ({ dndUntil, quietHours }) => {
    S.me = { ...S.me, dndUntil: dndUntil || null, quietHours: quietHours || S.me.quietHours };
  });

  socket.on('member:join', ({ roomId, user, members }) => {
    const listed = S.rooms.find(r => r.id === roomId);
    if (listed) listed.memberCount = members;
    if (isFriendGroup(listed)) repaintFriendViews();
    if (roomId !== S.roomId) return;
    if (!S.members.find((m) => m.id === user.id)) S.members.push({ ...user, roomRole: 'member' });
    if (S.room) S.room.memberCount = members;
    renderMembers(); renderTopbar();
  });

  socket.on('member:leave', ({ roomId, userId, displayName }) => {
    if (roomId !== S.roomId) return;
    S.members = S.members.filter((m) => m.id !== userId);
    renderMembers(); renderTopbar();
  });

  socket.on('member:role', ({ roomId, userId, role }) => {
    if (socket !== S.socket) return;
    if (userId === S.me?.id) {
      const room = allChats().find(r => r.id === roomId);
      if (room) room.myRole = role;
      if (roomId === S.roomId && S.room) {
        S.room.myRole = role;
        S.channelRoleRevision += 1;
        renderComposerGate();
        S.threadPanel?.setPostingAllowed?.(viewerMayPost());
      }
    }
    if (roomId !== S.roomId) return;
    const member = S.members.find(m => m.id === userId);
    if (member) member.roomRole = role;
    renderMembers();
  });

  socket.on('member:kick', ({ roomId, userId }) => {
    if (roomId !== S.roomId) return;
    S.members = S.members.filter((m) => m.id !== userId);
    renderMembers(); renderTopbar();
  });

  socket.on('broadcast', ({ text, from }) => {
    toast(`${from || '管理员'}：${text}`);
  });

  socket.on('error', (err) => {
    if (err.code === 'rate_limited') toast(err.message, 'error');
    else if (err.code === 'kicked') { toast(err.message || '连接被断开', 'error'); }
    else if (err.code !== 'unknown_type') console.warn('[ws]', err);
  });

  bindCallEvents(socket);
  socket.connect();
}

/* ------------------------------- 房间列表 ------------------------------- */

function removeJoinedRoom(roomId) {
  inboxState.delete(roomId);
  S.unread.delete(roomId);updateUnreadTitle();
  S.rooms = S.rooms.filter(r => r.id !== roomId);
  S.dms = S.dms.filter(r => r.id !== roomId);
  repaintFriendViews();
  if (S.roomId === roomId) {
    cancelRoomMedia();
    closeModal();
    S.room = S.roomId = null;
    S.members = []; S.messages = [];
    D.memberList.replaceChildren(); D.messages.replaceChildren();
    D.app.classList.remove('members-open');
    D.roomName.textContent = '已离开房间';
    D.roomTopic.textContent = '';
    $('#room-avatar-slot').replaceChildren();
    $('#room-identity').disabled = true;
    const next = S.rooms[0] || S.dms[0];
    if (next) openRoom(next.id);
  }
  renderRoomList();
}

function upsertRoom(room) {
  const list = room.isDm ? S.dms : S.rooms;
  const idx = list.findIndex((r) => r.id === room.id);
  if (idx >= 0) list[idx] = { ...list[idx], ...room };
  else list.push(room);
  renderRoomList();
}

function sortRooms(list) {
  return [...list].sort((a, b) => {
      const at = a.lastMessage ? a.lastMessage.createdAt : a.createdAt;
    const bt = b.lastMessage ? b.lastMessage.createdAt : b.createdAt;
    return bt - at;
  });
}

/* 未读分组：未读置顶，分组间用「已读」分割线 */
function unreadOf(chat) { return S.unread.get(chat.id) || 0; }
function hasUnreadResume(chat) { return unreadOf(chat) > 0 && chat.joined && !chat.secretChat; }
function openUnreadResume(chat) { return openRoom(chat.id, null, true, true, true); }

/* ---------- 会话列表的 Telegram 风格辅助 ---------- */
const roomSymbols = {
  lobby: [211, '<path d="M3 11 12 3l9 8v9H3zM9 20v-6h6v6"/>'],
  random: [153, '<path d="M21 11a9 8 0 0 1-9 8q-2 0-4-.8L3 21l1.4-5.7A9 8 0 1 1 21 11Z"/><path d="M8 11h.1m4 0h.1m4 0h.1"/>'],
  tech: [266, '<path d="m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16"/>'],
  'dev-log': [26, '<rect x="5" y="3" width="15" height="18" rx="3"/><path d="M3 8h4m-4 8h4m4-8h5m-5 4h4"/>'],
};
function roomAvatar(room) {
  if (room.isDm) return avatarEl(room.peer, 'sm');
  const shape = room.kind === 'channel' ? 'channel' : 'room';
  const node = avatarEl({ id: room.id, displayName: room.name, avatarUrl: room.avatarUrl }, 'sm', { shape });
  if (isFriendGroup(room)) node.classList.add('friend-group-avatar');
  const symbol = room.isSystem && roomSymbols[room.slug];
  if (symbol && !room.avatarUrl) {
    node.style.setProperty('--av-hue', symbol[0]);
    node.innerHTML = `<svg class="symbol" viewBox="0 0 24 24" aria-hidden="true">${symbol[1]}</svg>`;
  }
  return node;
}

function previewNode(room, typing) {
  const draft = drafts.body(room.id).trim();
  const showDraft = draft && (room.id !== S.roomId || (isMobile() && !D.app.classList.contains('in-chat')));
  if (showDraft) return el('span', { class: 'rpreview' }, [
    el('strong', { class: 'draft-label', text: '草稿' }),
    room.secretChat || room.isDm ? '未发送消息' : draft.slice(0, 60),
  ]);
  return el('span', { class: 'rpreview' + (typing ? ' typing-preview' : ''),
    text: typing ? '正在输入…' : roomPreview(room) });
}

function rowTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  if (dayKey(ts) === dayKey(now.getTime())) return timeOf(ts);
  const y = new Date(now.getTime() - 86400_000);
  if (dayKey(ts) === dayKey(y.getTime())) return '昨天';
  return `${d.getMonth() + 1}/${d.getDate()}`;
}
function previewOf(last) {
  if (!last) return '';
  if (!last.body) return ({file:'[附件]',voice:'[语音]',sticker:'[贴纸]',poll:'[投票]'})[last.kind] || '（无内容）';
  if (looksEncrypted(last.body)) return '加密消息';
  return String(last.body).replace(/\s+/g, ' ').slice(0, 60);
}
function roomPreview(room) {
  if (room.lastMessage) return previewOf(room.lastMessage);
  return room.topic || '还没有消息';
}

/* ---------- 聊天文件夹（1.19.0） ---------- */

function allChats() { return [...S.rooms, ...S.dms]; }

function matchFolder(room, folder) {
  const rules = (folder && folder.rules) || {};
  const types = Array.isArray(rules.includeTypes) ? rules.includeTypes : [];
  if (types.length) {
    let hit = false;
    if (types.includes('dm') && room.isDm) hit = true;
    if (types.includes('group') && !room.isDm) hit = true;
    if (types.includes('unread') && pendingChat(room)) hit = true;
    if (types.includes('muted') && room.muted) hit = true;
    if (!hit) return false;
  }
  if (Array.isArray(rules.includeIds) && rules.includeIds.length && !rules.includeIds.includes(room.id)) return false;
  if (rules.excludeMuted && room.muted) return false;
  if (rules.excludeRead && !pendingChat(room)) return false;
  return true;
}

const inboxState = new Map();
let inboxRevision = 0;
const builtins = ['all','unread','dm','groups','channels','archive'];
function inboxOf(chat) { return inboxState.get(chat.id) || {}; }
function pendingChat(chat) { return unreadOf(chat)>0 || inboxOf(chat).flagged; }
function inboxName(chat) { return chat.isDm ? localName(chat.peer) || '已注销用户' : chat.name; }
function activeChats() {
  return allChats().filter(chat => chat.joined && !inboxOf(chat).archived);
}
function initialRoomId() {
  const rooms=activeChats().filter(r=>!r.isDm);
  return (rooms.find(r=>!r.isSystem) || rooms[0])?.id;
}
function selectInbox(id) {
  S.activeFolder = id;
  renderRoomList();
  D.sidebar.querySelector('.sidebar-scroll').scrollTop = 0;
  D.folderTabs.querySelector('.active')?.scrollIntoView({block:'nearest',inline:'nearest'});
}
let inboxLoad=0;
async function syncInbox() {
  const uid=S.me?.id, revision=inboxRevision, load=++inboxLoad;
  try {
    const {entries}=await api.get('/api/inbox');
    if (S.me?.id!==uid || load!==inboxLoad) return;
    if (revision!==inboxRevision) return syncInbox();
    inboxState.clear();
    for (const entry of entries) inboxState.set(entry.roomId,entry);
    renderRoomList();
  } catch { if (S.me?.id===uid) toast('暂时无法同步会话设置','error'); }
}
function applyInbox(entry) {
  inboxRevision++;
  inboxState.set(entry.roomId,entry);
  if (S.activeFolder==='archive' && !allChats().some(r=>inboxOf(r).archived)) S.activeFolder='all';
  renderRoomList();
}
async function patchInbox(chat,patch) {
  const uid=S.me?.id;
  try {
    const {entry}=await api.patch('/api/inbox/'+chat.id,patch);
    if (uid===S.me?.id) applyInbox(entry);
  } catch(e) {toast(e.message,'error');}
}
function chatsForFolder() {
  if (S.activeFolder==='archive') return allChats().filter(r=>r.joined && inboxOf(r).archived);
  const chats=activeChats();
  if (S.activeFolder==='unread') return chats.filter(pendingChat);
  if (S.activeFolder==='dm') return chats.filter(r=>r.isDm);
  if (S.activeFolder==='groups') return chats.filter(r=>!r.isDm && r.kind!=='channel');
  if (S.activeFolder==='channels') return chats.filter(r=>r.kind==='channel');
  const f=S.folders.find(x=>x.id===S.activeFolder);
  return f ? chats.filter(r=>matchFolder(r,f)) : chats;
}
function badgeForFolder(id) {
  if (id==='all') return 0;
  if (id==='unread') return activeChats().filter(pendingChat).length;
  const f=S.folders.find(x=>x.id===id);
  if (!f) return 0;
  return activeChats().filter(r=>matchFolder(r,f)).reduce((sum,r)=>sum+unreadOf(r),0);
}

function openChatActions(chat) {
  const state=inboxOf(chat);
  const read=pendingChat(chat);
  const row=(icon,label,fn)=>menuRow(icon,label,'',async()=>{
    closeModal();
    try {await fn();} catch(e) {toast(e.message,'error');}
  });
  const items=[
    row('pin',state.pinnedAt?'取消置顶':'置顶会话',()=>patchInbox(chat,{pinned:!state.pinnedAt})),
    row('archive',state.archived?'移回消息列表':'收起会话',()=>patchInbox(chat,{archived:!state.archived})),
    row('thread',read?'标为已读':'标为未读',async()=>{
      if (read && unreadOf(chat) && chat.lastMessage?.id) {
        const {lastReadId}=await api.post('/api/rooms/'+chat.id+'/read',{messageId:chat.lastMessage.id});
        if (lastReadId>=chat.lastMessage.id) { S.unread.delete(chat.id); syncUnread(); }
      }
      await patchInbox(chat,{flagged:!read});
    }),
    row(chat.muted?'bell':'bellOff',chat.muted?'恢复通知':'消息免打扰',async()=>{
      const {muted}=await api.put('/api/rooms/'+chat.id+'/mute',{mode:chat.muted?'off':'forever'});
      const target=allChats().find(r=>r.id===chat.id);
      if (target) target.muted=muted;
      if (S.room?.id===chat.id) S.room.muted=muted;
      renderRoomList();
    }),
  ];
  if (hasUnreadResume(chat)) {
    items.push(row('thread','从第一条未读开始',()=>openUnreadResume(chat)));
  }
  openModal({title:inboxName(chat),modalClass:'inbox-actions',body:[
    el('div',{class:'menu-list'},items),
    el('p',{class:'hint',text:'收起的会话保留消息和通知，可从「已收起」找回。'}),
  ]});
}

function bindChatRow(li,chat) {
  let press, touch, suppress=false;
  const menu=()=>{suppress=true;clearTimeout(press);openChatActions(chat);};
  const openLatest = () => S.roomId === chat.id && S.unreadResume
    ? openRoom(chat.id,null,true,true,'overflow') : openRoom(chat.id);
  li.addEventListener('click',()=>{if(!suppress)void openLatest();suppress=false;});
  li.querySelector('.room-unread-entry')?.addEventListener('click',e=>{
    e.stopPropagation();
    if (!suppress) void openUnreadResume(chat);
    suppress = false;
  });
  li.addEventListener('contextmenu',e=>{e.preventDefault();if(!suppress)menu();});
  li.addEventListener('keydown',e=>{
    if(e.key==='ContextMenu'||(e.shiftKey&&e.key==='F10')) {e.preventDefault();menu();}
    else suppress=false;
  });
  li.addEventListener('pointerdown',e=>{
    clearTimeout(press);suppress=false;
    if (e.pointerType!=='touch'||!e.isPrimary) return;
    touch={x:e.clientX,y:e.clientY,resume:!!e.target.closest('.room-unread-entry')};
    press=setTimeout(()=>{if(li.isConnected)menu();},480);
  });
  li.addEventListener('pointermove',e=>{
    if (!touch) return;
    if (Math.abs(e.clientY-touch.y)>12) {touch=null;suppress=true;clearTimeout(press);}
    else if (Math.abs(e.clientX-touch.x)>10) clearTimeout(press);
  });
  li.addEventListener('pointerup',e=>{
    clearTimeout(press);
    if (touch && !suppress && e.isPrimary) {
      const dx=touch.x-e.clientX, dy=Math.abs(touch.y-e.clientY);
      if (dx>54 && dy<16) menu();
      else if (Math.abs(dx)<=10 && dy<=10) {
        // 滑动后浏览器可能吞掉下一次 click。仅在确认为轻点时直接进入。
        if (!touch.resume) { suppress=true; void openLatest(); }
      } else suppress=true;
    }
    touch=null;
  });
  li.addEventListener('pointercancel',()=>{clearTimeout(press);touch=null;});
}

function typingIn(roomId) { return [...S.typing.values()].some((t) => t.roomId === roomId); }
function typingName(roomId) { const t = [...S.typing.values()].find((x) => x.roomId === roomId); return t ? t.name : ''; }
function presenceMetaOf(userId) { return S.presenceMeta.get(userId) || {}; }

function renderFolderTabs() {
  const box = D.folderTabs;
  if (!box) return;
  if (!builtins.includes(S.activeFolder) && !S.folders.some((f) => f.id === S.activeFolder)) {
    S.activeFolder = 'all';
  }
  box.innerHTML = '';
  const tabs = [
    { id: 'all', label: '全部' },
    { id: 'unread', label: '未读' },
    { id:'dm',label:'私信' }, { id:'groups',label:'群聊' }, { id:'channels',label:'频道' },
    ...S.folders.map((f) => ({ id: f.id, label: f.name, folder: f })),
  ];
  tabs.forEach((tab, idx) => {
    const unread = badgeForFolder(tab.id);
    const btn = el('button', {
      class: `folder-tab${S.activeFolder === tab.id ? ' active' : ''}`,
      role: 'tab', type: 'button',
      'aria-selected': S.activeFolder === tab.id ? 'true' : 'false',
      onclick: () => selectInbox(tab.id),
    }, [
      el('span', { class: 'folder-tab-label', text: tab.label }),
      unread > 0 ? el('span', { class: 'badge', text: unread > 99 ? '99+' : unread }) : null,
    ]);
    if (tab.folder) {
      btn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openFolderMenu(btn, tab.folder, idx - 5);
      });
      bindFolderLongPress(btn, tab.folder, idx - 5);
    }
    box.append(btn);
  });
  box.append(el('button', {
    class: 'folder-tab add', type: 'button', title: '新建 / 管理文件夹',
    'aria-label': '新建 / 管理文件夹', onclick: openFolderModal,
    html: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  }));
}

let folderMenuEl = null;
function closeFolderMenu() {
  if (folderMenuEl) { folderMenuEl.remove(); folderMenuEl = null; }
  document.removeEventListener('click', closeFolderMenu, true);
  document.removeEventListener('keydown', onFolderMenuKey, true);
}
function onFolderMenuKey(e) { if (e.key === 'Escape') closeFolderMenu(); }

function openFolderMenu(anchor, folder, idx) {
  closeFolderMenu();
  const items = [
    { label: '重命名', action: () => openFolderEditor(folder) },
    { label: '上移', disabled: idx <= 0, action: () => moveFolder(idx, -1) },
    { label: '下移', disabled: idx >= S.folders.length - 1, action: () => moveFolder(idx, 1) },
    { label: '删除', danger: true, action: () => deleteFolderFlow(folder.id) },
  ];
  folderMenuEl = el('div', { class: 'folder-menu', role: 'menu' },
    items.filter((it) => !it.disabled).map((it) =>
      el('button', {
        class: `folder-menu-item${it.danger ? ' danger' : ''}`, type: 'button', role: 'menuitem',
        onclick: () => { closeFolderMenu(); it.action(); },
      }, [el('span', { text: it.label })])
    ));
  document.body.append(folderMenuEl);
  const rect = anchor.getBoundingClientRect();
  const mw = folderMenuEl.offsetWidth;
  const left = Math.min(rect.left, window.innerWidth - mw - 8);
  folderMenuEl.style.left = `${Math.max(8, left)}px`;
  folderMenuEl.style.top = `${rect.bottom + 4}px`;
  document.addEventListener('click', closeFolderMenu, true);
  document.addEventListener('keydown', onFolderMenuKey, true);
}

function bindFolderLongPress(btn, folder, idx) {
  let timer = null;
  let longPressed = false;
  btn.addEventListener('touchstart', () => {
    longPressed = false;
    timer = setTimeout(() => { longPressed = true; openFolderMenu(btn, folder, idx); }, 500);
  }, { passive: true });
  const clear = () => { clearTimeout(timer); timer = null; };
  btn.addEventListener('touchend', () => {
    clear();
    if (longPressed) { longPressed = false; btn.addEventListener('click', (ev) => ev.stopPropagation(), { once: true }); }
  });
  btn.addEventListener('touchcancel', clear);
}

async function loadFolders() {
  try {
    const data = await api.get('/api/folders');
    S.folders = data.folders || [];
  } catch { S.folders = []; }
  renderFolderTabs();
}

function openFolderModal() {
  const listRows = () => S.folders.map((f, idx) => el('div', { class: 'folder-manage-row' }, [
    el('div', { class: 'folder-manage-info' }, [
      el('div', { class: 'folder-manage-name', text: f.name }),
      el('div', { class: 'folder-manage-meta', text: folderRuleSummary(f.rules) }),
    ]),
    el('button', { class: 'mini-btn', title: '上移', onclick: () => moveFolder(idx, -1) }, '↑'),
    el('button', { class: 'mini-btn', title: '下移', onclick: () => moveFolder(idx, 1) }, '↓'),
    el('button', { class: 'mini-btn', title: '编辑', onclick: () => openFolderEditor(f) }, '编辑'),
    el('button', { class: 'mini-btn danger', title: '删除', onclick: () => deleteFolderFlow(f.id) }, '删除'),
  ]));

  const listWrap = el('div', { class: 'folder-manage-list' }, listRows());

  const form = folderEditorForm(null);
  const body = [listWrap, el('div', { class: 'form-divider' }), form];

  openModal({ title: '聊天文件夹', body, onClose: () => { renderRoomList(); } });
}

function folderRuleSummary(rules = {}) {
  const parts = [];
  const t = rules.includeTypes || [];
  if (t.includes('dm')) parts.push('私聊');
  if (t.includes('group')) parts.push('群');
  if (t.includes('unread')) parts.push('未读');
  if (t.includes('muted')) parts.push('静音');
  if (rules.excludeMuted) parts.push('排除静音');
  if (rules.excludeRead) parts.push('排除已读');
  return parts.length ? parts.join(' · ') : '全部会话';
}

function folderEditorForm(existing) {
  const nameInput = el('input', { type: 'text', maxlength: 32, placeholder: '文件夹名称', value: existing ? existing.name : '' });
  const typeBox = el('label', { class: 'check-row' }, [
    el('input', { type: 'checkbox', checked: (existing?.rules?.includeTypes || []).includes('dm') }),
    el('span', { text: '包含：私聊' }),
  ]);
  const groupBox = el('label', { class: 'check-row' }, [
    el('input', { type: 'checkbox', checked: (existing?.rules?.includeTypes || []).includes('group') }),
    el('span', { text: '包含：群' }),
  ]);
  const unreadBox = el('label', { class: 'check-row' }, [
    el('input', { type: 'checkbox', checked: (existing?.rules?.includeTypes || []).includes('unread') }),
    el('span', { text: '包含：未读' }),
  ]);
  const mutedBox = el('label', { class: 'check-row' }, [
    el('input', { type: 'checkbox', checked: (existing?.rules?.includeTypes || []).includes('muted') }),
    el('span', { text: '包含：静音' }),
  ]);
  const exMuted = el('label', { class: 'check-row' }, [
    el('input', { type: 'checkbox', checked: !!existing?.rules?.excludeMuted }),
    el('span', { text: '排除静音会话' }),
  ]);
  const exRead = el('label', { class: 'check-row' }, [
    el('input', { type: 'checkbox', checked: !!existing?.rules?.excludeRead }),
    el('span', { text: '排除已读会话' }),
  ]);
  const idsInput = el('input', { type: 'text', placeholder: '指定会话 id，逗号分隔', value: (existing?.rules?.includeIds || []).join(',') });

  const saveBtn = el('button', {
    class: 'btn primary', type: 'button',
    onclick: () => saveFolder(existing?.id, { nameInput, typeBox, groupBox, unreadBox, mutedBox, exMuted, exRead, idsInput }),
  }, [el('span', { text: existing ? '保存修改' : '新建文件夹' })]);

  return el('div', { class: 'folder-editor' }, [
    el('div', { class: 'field' }, [el('label', { text: '名称' }), nameInput]),
    el('div', { class: 'check-grid' }, [typeBox, groupBox, unreadBox, mutedBox, exMuted, exRead]),
    el('div', { class: 'field' }, [el('label', { text: '指定会话' }), idsInput]),
    el('div', { class: 'modal-foot' }, [saveBtn]),
  ]);
}

async function saveFolder(folderId, refs) {
  const name = refs.nameInput.value.trim();
  if (!name) return toast('名称不能为空', 'error');
  if (name.length > 32) return toast('名称最长 32 字', 'error');
  const includeTypes = [];
  if (refs.typeBox.querySelector('input').checked) includeTypes.push('dm');
  if (refs.groupBox.querySelector('input').checked) includeTypes.push('group');
  if (refs.unreadBox.querySelector('input').checked) includeTypes.push('unread');
  if (refs.mutedBox.querySelector('input').checked) includeTypes.push('muted');
  const rawIds = refs.idsInput.value.split(',').map((s) => s.trim()).filter(Boolean);
  const includeIds = [];
  for (const token of rawIds) {
    const n = Number(token);
    if (!Number.isInteger(n) || n <= 0) return toast('指定会话需为正整数 id', 'error');
    includeIds.push(n);
  }
  const rules = {
    includeTypes, includeIds: [...new Set(includeIds)],
    excludeMuted: refs.exMuted.querySelector('input').checked,
    excludeRead: refs.exRead.querySelector('input').checked,
  };
  try {
    if (folderId) await api.patch(`/api/folders/${folderId}`, { name, rules });
    else await api.post('/api/folders', { name, rules });
    await loadFolders();
    closeModal();
  } catch (e) {
    toast(e.message || '保存文件夹失败', 'error');
  }
}

async function deleteFolderFlow(id) {
  if (!confirm('删除这个文件夹？不会影响会话与已读状态。')) return;
  try {
    await api.del(`/api/folders/${id}`);
    if (S.activeFolder === id) S.activeFolder = 'all';
    await loadFolders();
    renderRoomList();
  } catch (e) { toast(e.message || '删除失败', 'error'); }
}

async function moveFolder(idx, delta) {
  const next = idx + delta;
  if (next < 0 || next >= S.folders.length) return;
  const ordered = S.folders.map((f) => f.id);
  [ordered[idx], ordered[next]] = [ordered[next], ordered[idx]];
  try {
    await api.post('/api/folders/reorder', { orderedIds: ordered });
    S.folders = (await api.get('/api/folders')).folders;
    renderFolderTabs();
  } catch (e) { toast(e.message || '排序失败', 'error'); }
}

function openFolderEditor(folder) {
  openModal({ title: '编辑文件夹', body: [folderEditorForm(folder)] });
}

function renderRoomList() {
  if (!S.me) return;
  renderFolderTabs();
  const active=activeChats();
  const hidden=allChats().filter(r=>r.joined && inboxOf(r).archived);
  const total=active.reduce((n,r)=>n+unreadOf(r),0);
  const counter=$('#inbox-count');
  counter.hidden=!total;
  counter.textContent=total>99?'99+':total;
  const archived=S.activeFolder==='archive';
  $('#inbox-title').textContent=archived?'已收起':'消息';
  const archive=$('#archive-entry');
  archive.hidden=!archived && (S.activeFolder!=='all'||!hidden.length);
  const unreadHidden=hidden.filter(pendingChat).length;
  if(!archive.hidden)archive.replaceChildren(menuIcon(archived?'exit':'archive'),
    el('strong',{text:archived?'返回消息列表':'已收起 · '+hidden.length}),
    el('span',{text:!archived&&unreadHidden?unreadHidden+' 个会话未读':'›'}));
  const ts=r=>r.lastMessage?.createdAt || r.createdAt || r.updatedAt || 0;
  const list=chatsForFolder().sort((a,b)=>(inboxOf(b).pinnedAt||0)-(inboxOf(a).pinnedAt||0)||ts(b)-ts(a)||b.id-a.id);
  const activeElement = document.activeElement;
  const focused = D.roomList.contains(activeElement) ? activeElement.closest('[data-room-id]')?.dataset.roomId : null;
  const focusedBadge = activeElement?.classList.contains('room-unread-entry');
  const nodes=list.map(chat=>{
    const state=inboxOf(chat), unread=unreadOf(chat), peer=chat.peer, title=inboxName(chat);
    const tag=chat.kind==='channel'?'频道':isFriendGroup(chat)?'群聊':'';
    const online=peer&&S.online.has(peer.id)&&!presenceMetaOf(peer.id).hidden;
    const canResume = hasUnreadResume(chat);
    const badge = unread ? el('span',{class:'badge',text:unread>99?'99+':unread}) : null;
    const open = el('button',{class:'room-open',type:'button',
      'aria-current':chat.id===S.roomId?'true':null, title:title+' · 右键或长按管理会话',
      'aria-label':`打开${title}${unread ? '，' + unread + ' 条未读' : state.flagged ? '，已标未读' : ''}`,
    },[
      chat.isDm ? el('span',{class:'avatar-wrap'},[roomAvatar(chat),el('i',{class:'dot '+(online?'online':'offline')})]) : roomAvatar(chat),
      el('span',{class:'room-item-main'},[
        el('span',{class:'room-item-top'},[
          el('span',{class:'rname'},[el('span',{class:'chat-name',text:title}),tag?el('span',{class:'channel-tag',text:tag}):null]),
          chat.secretChat?el('span',{class:'secret-tag',title:'秘密会话',html:LOCK_SVG}):null,
          chat.muted?menuIcon('bellOff'):null,
          el('span',{class:'rtime',text:rowTime(ts(chat))}),
        ]),
        el('span',{class:'room-item-bottom'},[
          previewNode(chat,typingIn(chat.id)),
          state.pinnedAt?menuIcon('pin'):null,
          !canResume && badge ? badge : state.flagged && !unread ? el('span',{class:'inbox-dot','aria-label':'已标未读'}):null,
        ]),
      ]),
    ]);
    const resume = canResume ? el('button',{class:'room-unread-entry',type:'button',
      title:'从第一条未读开始', 'aria-label':`${title}，${unread} 条未读，从第一条未读开始`,
    },[badge]) : null;
    const li=el('li',{
      class:[chat.id===S.roomId?'active':'',chat.muted?'muted':'',pendingChat(chat)?'unread':'',state.pinnedAt?'inbox-pinned':''].join(' '),
      dataset:{roomId:chat.id,chatType:chat.isDm?'dm':chat.kind==='channel'?'channel':'group'},
    },[open,resume]);
    bindChatRow(li,chat);
    return li;
  });
  if(!nodes.length) {
    const labels={all:'还没有会话',unread:'消息都读完了',channels:'还没有订阅频道',dm:'还没有私信',groups:'还没有群聊',archive:'没有收起的会话'};
    const action=S.activeFolder==='channels'?['发现频道',()=>openBrowseRooms('channels')]:
      S.activeFolder==='dm'?['发起私信',openNewDm]:S.activeFolder==='groups'?['发起群聊',openCreateGroup]:
      S.activeFolder==='all'?['发起会话',openComposeMenu]:['查看全部会话',()=>selectInbox('all')];
    nodes.push(el('li',{class:'empty-line inbox-empty'},[
      menuIcon('thread'),el('strong',{text:labels[S.activeFolder]||'此分组暂无会话'}),
      el('button',{class:'btn',text:action[0],onclick:action[1]}),
    ]));
  }
  D.roomList.replaceChildren(...nodes);
  if (focused) {
    const row = D.roomList.querySelector('[data-room-id="'+focused+'"]');
    const control = (focusedBadge && row?.querySelector('.room-unread-entry')) || row?.querySelector('.room-open');
    control?.focus({preventScroll:true});
  }
}

/* ------------------------------- 打开房间 ------------------------------- */

// 手机只保留一层“列表 → 聊天”历史；切换房间复用当前聊天页。
function showChat(roomId, push) {
  const mobile = isMobile();
  const roomUrl = `#/room/${roomId}`;
  const fromList = mobile && !D.app.classList.contains('in-chat');
  const state = { tide: 'room', roomId, canBack: !!history.state?.canBack };
  if (fromList && (push || history.state?.tide !== 'room')) {
    const tab = isMobile() ? mobilePrimary : 'messages';
    history.replaceState({ tide: 'list', tab }, '', location.pathname + location.search + mobileTabs[tab].hash);
    history.pushState({ ...state, canBack: true }, '', roomUrl);
  } else history.replaceState(state, '', roomUrl);
  D.app.classList.add('in-chat');
  closeDrawer();
  closeActionSheet();
}

function showRoomIntro() {
  if (!S.room || S.messages.length || S.hasMore || filterActive()) return;
  const room = S.room;
  const title = room.isDm ? (localName(room.peer) || '私信') : room.name;
  const intro = el('div', { class: 'room-intro' }, [
    room.isSystem && room.slug === 'lobby'
      ? el('span', { class: 'harbor-medallion', 'aria-hidden': 'true' })
      : roomAvatar(room),
    el('h3', { text: room.isDm ? title : '欢迎来到' + title }),
    el('p', { text: room.isDm ? '你们的对话从这里开始' : room.topic || '这里是会话的起点' }),
    el('button', { type: 'button', class: 'intro-members', text: room.isDm || isFriendGroup(room) ? '查看资料' : '查看成员',
      onclick: () => isFriendGroup(room) ? openGroupInfo() : room.isDm && room.peer
        ? openProfileModal(room.peer) : D.app.classList.add('members-open') }),
  ]);
  D.messages.prepend(intro);
}

async function openRoom(roomId, focusId = null, push = true, force = false, resumeUnread = false) {
  // 切房间时如果正在这个房间的多人通话里，先退出，避免幽灵参与者
  if (S.call && S.call.active && S.call.mode === 'room' && S.call.roomId && S.call.roomId !== roomId) {
    S.call.leave('切换房间');
  }
  roomId = Number(roomId);
  if (S.roomId !== roomId) historyListener?.({type:'close'});
  if (!Number.isInteger(roomId) || roomId <= 0) return;
  const chat = allChats().find(r=>r.id===roomId);
  if (chat && inboxOf(chat).flagged) void patchInbox(chat,{flagged:false});
  showChat(roomId, push);
  if (S.roomId === roomId && !force) {
    if (focusId) focusMessageNode(focusId);
    if (S.atBottom) markRead();
    syncSendState();
    renderRoomList();
    return;
  }
  cancelRoomMedia();
  clearConnectionGap();
  renderConnection();
  const epoch = ++S.roomEpoch;
  drafts.flush(S.roomId);
  closeMentions();
  if (S.threadPanel || threadsModalOpen) closeModal();
  S.threadUnread.clear();
  S.threadUnreadOrder.clear();
  S.threadUnreadRevision += 1;
  const unreadRevision = S.threadUnreadRevision;
  S.roomId = roomId;
  renderCallBanner();
  S.room = allChats().find(r => r.id === roomId) || null;
  const unreadMode = resumeUnread === true ? '1' : resumeUnread === 'overflow' || !force && !focusId ? 'overflow' : '';
  S.members = [];
  S.loadingOlder = false;
  S.loadingRoom = true;
  S.around = false;
  S.unreadResume = null;
  document.getElementById('unread-resume-bar')?.remove();
  S.atBottom = false;
  D.composerInput.value = drafts.body(roomId);
  D.composerInput.placeholder = '输入消息…';
  syncSendState();
  D.messages.setAttribute('aria-busy', 'true');
  $('#composer-extra').hidden = true;
  $('#btn-composer-more').setAttribute('aria-expanded', 'false');
  S.filter = null;
  S.filterHasMore = false;
  renderFilterBar();
  S.messages = [];
  S.byId.clear();
  S.lastDay = null;
  S.replyTo = null;
  S.typing.clear();
  S.hasMore = false;
  S.pins = [];
  S.filterState = { filter: null, senderId: null, from: null, to: null };
  S.filter = null;
  S.selectMode = false;
  S.selected.clear();
  renderMergeBar();
  renderFilterBar();
  D.messages.innerHTML = '';
  D.replyPreview.hidden = true;
  D.jumpLatest.hidden = true;
  D.typing.hidden = true;
  D.pinBanner.hidden = true;
  renderRoomList();
  if (S.room) renderTopbar();
  else {
    D.roomName.textContent = '正在加载…';
    D.roomTopic.textContent = '';
    $('#room-avatar-slot').replaceChildren();
    $('#room-identity').disabled = true;
    D.composer.hidden = true;
  }
  D.memberList.replaceChildren();
  D.messages.append(el('div', { class: 'room-loading', role: 'status', text: '正在加载消息…' }));
  drafts.load(roomId);

  try {
    const [detail, history] = await Promise.all([
      api.get(`/api/rooms/${roomId}`),
      api.get(`/api/rooms/${roomId}/messages?limit=40&threadUnread=1${unreadMode ? '&resumeUnread=' + unreadMode : ''}`),
    ]);
    if (epoch !== S.roomEpoch || S.roomId !== roomId) return;
    S.room = detail.room;
    if (S.room.secretChat) threadDrafts.forgetRoom(S.me?.id, roomId);
    S.members = detail.members;
    S.pins = detail.pins || [];
    renderTopbar();
    renderMembers();
    renderPins();

    // 请求消息期间收到的实时推送也要保留，只按 id 合并一次。
    const recent = new Map(history.messages.map(m => [m.id, m]));
    const unreadWindow = () => {
      S.around = true;
      S.atBottom = false;
      const end = history.messages.at(-1)?.id ?? 0;
      const newestSeen = Math.max(end, detail.room.lastMessage?.id ?? 0, S.messages.at(-1)?.id ?? 0);
      S.unreadResume = { firstId:history.firstUnreadId, more:!S.byId.has(newestSeen) && (!!history.hasMoreAfter || newestSeen > end), newestSeen, loading:false };
      if (detail.room.unread > unreadOf(S.room)) { S.unread.set(roomId,detail.room.unread); syncUnread(); renderRoomList(); }
    };
    if (history.resumeFromUnread && history.firstUnreadId) {
      unreadWindow();
    } else {
      for (const m of S.messages) recent.set(m.id, m);
    }
    D.messages.replaceChildren();
    S.messages = [];
    S.byId.clear();
    S.lastDay = null;
    S.hasMore = history.hasMore;
    applyThreadUnreadSnapshot(history.threadUnread, unreadRevision);
    for (const msg of [...recent.values()].sort((a,b) => a.id - b.id)) appendMessageNode(msg, false);
    for (const msg of recent.values()) updateDiscussionCount(msg);
    if (S.hasMore) prependLoadMore();
    else showRoomIntro();
    // Even when the first unread is loaded, don't mark it if the last-page layout
    // would place it above the viewport (e.g. a few long messages or tall media).
    if (!S.unreadResume && unreadMode === 'overflow' && history.firstUnreadId && D.messages.clientHeight > 0) {
      const first = D.messages.querySelector(`[data-id="${history.firstUnreadId}"]`);
      const distance = Math.max(0,D.messages.scrollHeight - D.messages.clientHeight - D.messages.scrollTop);
      if (first && first.getBoundingClientRect().top - distance < D.messages.getBoundingClientRect().top - 8) unreadWindow();
    }
    S.loadingRoom = false;
    syncSendState();
    if (S.unreadResume) {
      const first = D.messages.querySelector(`[data-id="${S.unreadResume.firstId}"]`);
      const divider = el('div',{class:'unread-resume-divider',text:'从这条开始未读'});
      if (first) first.before(divider);
      renderComposerGate();
      divider.scrollIntoView({block:'start',behavior:'instant'});
      setJump(0);
    } else scrollToBottom(true);
    if (S.socket?.status === 'online') S.socket.send('subscribe', { roomId });
    else if (S.socket) rememberConnectionGap();
    markRead();
    if (focusId) focusMessageNode(focusId);
    if (!isMobile() && !activeModal && !S.unreadResume) D.composerInput.focus({ preventScroll: true });
  } catch (e) {
    if (epoch !== S.roomEpoch || S.roomId !== roomId) return;
    D.composer.hidden = true;
    const locked = e.status === 403;
    D.messages.replaceChildren(el('div', { class: 'empty-state' }, [
      el('h3', { text: locked ? '还没有加入这个房间' : '消息加载失败' }),
      el('p', { text: locked ? '这是一个私密房间，需要密码或邀请才能进入。' : e.message }),
      el('button', { class: 'btn primary', text: locked ? '输入密码加入' : '重新加载',
        onclick: () => locked ? promptJoinRoom(roomId) : openRoomForce(roomId) }),
    ]));
  } finally {
    if (epoch === S.roomEpoch) D.messages.removeAttribute('aria-busy');
  }
}

async function focusMessageNode(messageId) {
  const epoch = S.roomEpoch;
  let node = document.getElementById(`m${messageId}`);
  if (!node) {
    // 深链可能指向已经归档的消息：先用单条回捞接口确认它存在、并判断是否归档
    try {
      const res = await api.get(`/api/messages/${messageId}`);
      if (epoch !== S.roomEpoch) return;
      if (res.roomId && res.roomId !== S.roomId) {
        toast('这条消息属于另一个房间', 'error');
        return;
      }
      if (res.archived) {
        toast('这条消息已归档（只读），正在定位到归档位置', 'info');
      }
    } catch (e) {
      toast(e.status === 403 ? '没有访问这条消息的权限' : '消息不存在或已删除', 'error');
      return;
    }
    // 让服务端在冷热表并集上取窗口，再试一次找 DOM
    await jumpToMessage(messageId);
    if (epoch !== S.roomEpoch) return;
    node = document.getElementById(`m${messageId}`);
    if (!node) {
      toast('这条消息不在当前加载的范围内', 'error');
      return;
    }
  }
  S.atBottom = false;
  node.scrollIntoView({ block: 'center', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  node.classList.add('msg-flash');
  setTimeout(() => node.classList.remove('msg-flash'), 2400);
}

function renderTopbar() {
  if (!S.room) return;
  if (S.room.secretChat) historyListener?.({type:'close'});
  const identity = $('#room-identity');
  identity.title = isFriendGroup(S.room) ? '群聊资料' : S.room.isDm ? '成员资料' : '查看成员';
  identity.disabled = false;
  $('#room-avatar-slot').replaceChildren(roomAvatar(S.room));
  refreshGroupInfo?.();
  refreshGroupAdmins?.();
  refreshInviteManagerAccess?.();
  const isDm = S.room.isDm;
  const peer = isDm ? S.room.peer : null;
  D.roomName.textContent = isDm ? (peer ? localName(peer) : '私信') : S.room.name;
  const bits = [];
  if (isDm) {
    if (peer) {
      if (typingIn(S.roomId)) bits.push('正在输入…');
      else {
        const meta = presenceMetaOf(peer.id);
        if (meta.hidden) bits.push('最后上线时间未知');
        else if (S.online.has(peer.id)) bits.push('在线');
        else if (meta.lastSeenAt) bits.push(`最后上线 ${relativeTime(meta.lastSeenAt)}`);
        else bits.push('离线');
      }
      if (peer.statusText) bits.push(peer.statusText);
    }
  } else {
    const count = S.members.length || S.room.memberCount || 0;
    bits.push(S.room.kind === 'channel' ? `${count} 位订阅者` : `${count} 位成员`);
    if (S.room.kind === 'channel') bits.push('频道');
    if (isFriendGroup(S.room)) bits.push('私密群聊');
    else if (S.room.isPrivate) bits.push('私密');
    if (S.room.topic) bits.push(S.room.topic);
  }
  if (S.room.secretChat) bits.unshift('端到端加密 · 秘密会话');
  D.roomTopic.textContent = bits.join(' · ');
  identity.setAttribute('aria-label', [D.roomName.textContent, D.roomTopic.textContent, identity.title].filter(Boolean).join('，'));
  renderComposerGate();
}

function viewerMayPost(room = S.room) {
  return room?.kind !== 'channel' || room.ownerId === S.me?.id || S.me?.role === 'admin'
    || ['owner', 'moderator'].includes(room.myRole);
}

/** 频道非房主 / 管理员：隐藏输入框，显示只读提示条 */
function renderComposerGate() {
  const room = S.room;
  if (!room || !D.composer) return;
  const resume = S.unreadResume;
  let resumeBar = document.getElementById('unread-resume-bar');
  if (resume) {
    if (!resumeBar) {
      resumeBar = el('div',{id:'unread-resume-bar',class:'unread-resume-bar'},[
        el('span',{text:'正在补看未读消息'}),
        el('button',{type:'button',class:'btn ghost unread-next',text:'加载后续消息',onclick:()=>loadUnreadNext()}),
        el('button',{type:'button',class:'btn ghost unread-finish',text:'回到最新',onclick:()=>openRoomForce(S.roomId)}),
      ]);
      D.composer.before(resumeBar);
    }
    const more = resumeBar.querySelector('.unread-next');
    more.hidden = !resume.more;
    more.disabled = resume.loading;
    more.textContent = resume.loading ? '加载中…' : '加载后续消息';
  } else if (resumeBar) resumeBar.remove();
  const canPost = viewerMayPost(room);
  let bar = document.getElementById('channel-readonly-bar');
  if (!canPost) {
    D.composer.hidden = true;
    if (!bar) {
      bar = el('div', { class: 'channel-bar', id: 'channel-readonly-bar' }, [
        el('span', { text: '仅管理员可发言' }),
        el('button', { type:'button', class:'btn ghost channel-notification-button', onclick:openMuteMenu }),
      ]);
      D.composer.parentElement.insertBefore(bar, D.composer);
    }
    const notification = bar.querySelector('.channel-notification-button');
    notification.hidden = !room.joined;
    notification.textContent = room.muted ? '通知已静音' : '通知设置';
  } else {
    D.composer.hidden = false;
    if (bar) bar.remove();
  }
  if (resume) D.composer.hidden = true;
  // 秘密会话提示条：新消息默认带 TTL，会话内常驻一条中性灰提示
  let secretBar = document.getElementById('secret-chat-bar');
  if (room.secretChat) {
    if (!secretBar) {
      secretBar = el('div', { class: 'secret-bar', id: 'secret-chat-bar' }, [
        el('span', { class: 'secret-bar__text', text: `秘密会话 · 新消息将在 ${ttlLabel(room.ttlSeconds)} 后自动消失` }),
        el('button', { type: 'button', class: 'secret-bar__code', text: '安全码', onclick: () => openSecurityCode() }),
      ]);
      D.composer.parentElement.insertBefore(secretBar, D.composer);
    } else {
      secretBar.querySelector('.secret-bar__text').textContent = `秘密会话 · 新消息将在 ${ttlLabel(room.ttlSeconds)} 后自动消失`;
    }
  } else if (secretBar) {
    secretBar.remove();
  }
}

function renderPins() {
  const pin = S.pins[0];
  if (!pin) { D.pinBanner.hidden = true; return; }
  D.pinBanner.hidden = false;
  D.pinBanner.innerHTML = '';
  D.pinBanner.append(
    el('strong', { text: '置顶' }),
    el('span', { text: `${pin.user ? pin.user.displayName : '某人'}：${pin.body.slice(0, 90)}` }),
    el('button', {
      text: '查看全部',
      onclick: () => openPinsModal(),
    })
  );
}

/* ------------------------------- 消息渲染 ------------------------------- */

function shouldGroup(prev, msg) {
  if (!prev || prev.kind === 'system' || msg.kind === 'system') return false;
  if (prev.userId !== msg.userId) return false;
  if (msg.replyTo || prev.kind === 'poll' || msg.kind === 'poll') return false;
  if (dayKey(prev.createdAt) !== dayKey(msg.createdAt)) return false;
  return msg.createdAt - prev.createdAt < 5 * 60 * 1000;
}

/** 气泡串的组尾标记：下一条不是同人续接时，本条就是组尾（尖角只落在组尾） */
function syncGroupEnds() {
  const nodes = D.messages.querySelectorAll('article.msg');
  for (let i = 0; i < nodes.length; i += 1) {
    const next = nodes[i + 1];
    nodes[i].classList.toggle('group-end', !(next && next.classList.contains('continuation')));
  }
}

function appendMessageNode(msg, scroll = true) {
  const prev = S.messages[S.messages.length - 1];
  if (!prev) D.messages.querySelector('.room-intro')?.remove();
  const grouped = shouldGroup(prev, msg);
  S.messages.push(msg);
  S.byId.set(msg.id, msg);

  const day = dayKey(msg.createdAt);
  if (day !== S.lastDay) {
    D.messages.append(el('div', { class: 'day-divider' }, [el('span', { text: dayLabel(msg.createdAt) })]));
    S.lastDay = day;
  }

  const node = buildMessageNode(msg, grouped);
  if (grouped) D.messages.lastElementChild?.classList.remove('group-end');
  if (node.matches('article.msg')) node.classList.add('group-end');
  D.messages.append(node);

  if (scroll && S.atBottom) scrollToBottom();
}

function buildMessageNode(msg, grouped) {
  if (msg.kind === 'system') {
    return el('div', { class: 'msg-system', dataset: { id: msg.id } }, [
      el('span', { class: 'msg-system__text', text: msg.body }),
      el('span', { class: 'msg-system__time', text: timeOf(msg.createdAt) }),
    ]);
  }
  const mine = S.me && msg.userId === S.me.id;
  const node = el('article', {
    class: `msg${mine ? ' mine' : ''}${grouped ? ' continuation' : ''}${msg.deletedAt ? ' deleted' : ''}${msg.meta?.action ? ' action' : ''}`,
    dataset: { id: msg.id },
    id: `m${msg.id}`,
  });

  const user = msg.user || { displayName: '系统', username: 'system' };
  node.append(el('div', { class: 'msg-avatar' }, [avatarEl(user)]));

  const body = el('div', { class: 'msg-body' });

  if (!grouped) {
    const head = el('div', { class: 'msg-head' }, [
      user.id && user.username && !user.isGuest
        ? el('button',{class:'name author-profile',text:user.displayName || user.username,
            title:'查看个人名片',onclick:()=>openHandle(user.username)})
        : el('span', { class: 'name', text: user.displayName || user.username }),
    ]);
    if (user.isBot) head.append(el('span', { class: 'tag bot', text: 'BOT' }));
    if (user.role === 'admin') head.append(el('span', { class: 'tag admin', text: 'ADMIN' }));
    if (user.isGuest) head.append(el('span', { class: 'tag guest', text: '访客' }));
    body.append(head);
  }

  // 旧消息会同时带 threadRoot 和指向根消息的 replyTo。那是讨论归属，不是普通引用。
  if (msg.replyTo && msg.replyTo.id !== msg.threadRoot) {
    const author = msg.replyTo.displayName || '某人';
    body.append(el('button', {
      type: 'button', class: 'reply-quote',
      onclick: event => jumpToMessage(msg.replyTo.id, { focus:event.detail === 0 }),
      title: '跳到原消息', 'aria-label': `跳到 ${author} 的原消息`,
    }, [
      el('strong', { text: `回复 ${author}` }),
      el('span', { text: replyExcerpt(msg.replyTo) }),
    ]));
  }

  if (S.selectMode && !msg.deletedAt) {
    const box = el('input', { type: 'checkbox', class: 'msg-select', 'aria-label': '选择这条消息' });
    box.checked = S.selected.has(msg.id);
    box.addEventListener('change', () => selectedToggle(msg.id, box.checked));
    body.append(box);
  }
  const isSticker = msg.kind === 'sticker' && !msg.deletedAt;
  const isVoice = msg.kind === 'voice' && !msg.deletedAt;
  const isMerged = msg.kind === 'forward' && !msg.deletedAt;
  const forwarded = msg.meta?.forwarded;
  if (isMerged) {
    body.append(buildMerged(msg));
  } else if (isSticker) {
    const st = msg.meta?.sticker || { url: `/stickers/${encodeURIComponent(msg.body)}.svg`, name: '贴纸' };
    body.append(el('img', {
      class: 'sticker-img',
      src: st.url,
      alt: st.name || '贴纸',
      title: `贴纸：${st.name || ''}`,
      loading: 'lazy',
      dataset: { sticker: msg.body },
    }));
  } else if (isVoice) {
    body.append(buildVoice(msg));
  } else {
    const textHost = el('div', { class: 'msg-text' });
    if (!msg.deletedAt && looksEncrypted(msg.body)) {
      textHost.textContent = '加密消息，正在解密…';
      textHost.classList.add('encrypted');
      decryptInto(textHost, msg);
    } else if (msg.burned) {
      textHost.textContent = '消息已消失';
      textHost.classList.add('burned');
    } else if (msg.deletedAt) {
      textHost.textContent = '这条消息已被删除';
    } else if (msg.meta?.action) {
      textHost.innerHTML = `* ${escapeHtml(user.displayName)} ${renderMarkdown(msg.body, { meName: S.me.username })}`;
    } else {
      renderChatText(textHost, msg.body);
    }
    if (forwarded) body.append(buildForwarded(forwarded));
    body.append(textHost);
  }

  const atts = (Array.isArray(msg.attachments) && msg.attachments.length ? msg.attachments : msg.attachment ? [msg.attachment] : []);
  if (atts.length && !isVoice && !msg.deletedAt && !msg.burned) {
    if (atts.length > 1) body.append(buildAlbum(msg, atts));
    else if (atts.length === 1) body.append(buildAttachment(atts[0]));
  }
  if (msg.poll) body.append(buildPoll(msg));
  if (msg.reactions && msg.reactions.length) body.append(buildReactions(msg));

  const meta = el('div', { class: 'msg-meta' }, [
    msg.bookmarked && !msg.deletedAt ? el('span', { class: 'bookmark-flag', title: '已收藏', text: '★' }) : null,
    msg.editedAt ? el('button', {
      class: 'edited', type: 'button', text: '已编辑', title: '查看编辑历史',
      onclick: (ev) => { ev.stopPropagation(); openEditHistory(msg); },
    }) : null,
    el('span', { class: 'time', text: timeOf(msg.createdAt), title: fullTime(msg.createdAt) }),
  ]);
  body.append(meta);
  const text = body.querySelector('.msg-text');
  const plain = text?.textContent || '';
  // Keep rich messages and long text in their existing stacked layout.
  const widthUnits = [...plain].reduce((n, char) => n + (/[^\x20-\x7e]/.test(char) ? 2 : 1), 0);
  if (msg.kind === 'text' && !msg.deletedAt && !msg.burned && !msg.editedAt && !msg.bookmarked &&
      !msg.meta?.action && !msg.replyTo && !forwarded && !atts.length && !msg.reactions?.length &&
      text && !text.children.length && !text.classList.contains('encrypted') &&
      plain && !plain.includes('\n') && widthUnits <= 30) body.classList.add('msg-body-compact');
  const content = el('div', { class: 'msg-content' }, [body]);
  node.append(content, buildActions(msg));
  syncDiscussionEntry(msg, node);
  attachLongPress(node, msg);
  return node;
}

async function syncIdentity() {
  try {
    if (!hasIdentity() && !(globalThis.crypto && globalThis.crypto.subtle)) return;
    const id = await ensureIdentity();
    if (!id) return;
    const local = JSON.stringify(id.pub);
    if (S.me.pubKey !== local) {
      await api.post('/api/me/pubkey', { pubKey: local });
      S.me.pubKey = local;
    }
  } catch { /* 加密不可用不影响聊天 */ }
}

const SECRET_TTL_OPTIONS = [
  { value: 60, label: '1 分钟后消失' },
  { value: 3600, label: '1 小时后消失' },
  { value: 86400, label: '1 天后消失' },
  { value: 604800, label: '7 天后消失' },
];

function openSecurityCode() {
  const room = S.room;
  if (!room) return;
  const myCode = e2eFingerprint() || '尚未生成密钥';
  const peerPub = room.peer?.pubKey;
  const peerCode = peerPub ? peerFingerprint(peerPub) : '对方尚未上传公钥';
  const match = peerPub && myCode === peerCode;
  openModal({
    title: '安全码',
    body: [
      el('p', { class: 'hint', text: '双方用各自设备核对下面两段安全码；完全一致表示这条秘密会话没有被中间人替换。' }),
      el('div', { class: 'secret-code' }, [
        el('span', { class: 'secret-code__label', text: '本设备' }),
        el('strong', { class: 'secret-code__value', text: myCode }),
      ]),
      el('div', { class: 'secret-code' }, [
        el('span', { class: 'secret-code__label', text: room.peer?.displayName || '对方' }),
        el('strong', { class: 'secret-code__value', text: peerCode }),
      ]),
      el('p', {
        class: match ? 'secret-code__ok' : 'secret-code__warn',
        text: match ? '两段安全码一致，会话可信。' : '安全码不一致：可能存在中间人，或一方刚重新生成了密钥。请不要在未核对前发送敏感信息。',
      }),
    ],
  });
}

function openSecretTtlMenu() {
  const room = S.room;
  if (!room) return;
  const { close, bodyEl } = openModal({ title: '消息消失时长', body: [] });
  for (const opt of SECRET_TTL_OPTIONS) {
    bodyEl.append(el('div', {
      class: `setting-row setting-row--select${room.ttlSeconds === opt.value ? ' is-active' : ''}`,
      onclick: async () => {
        try {
          const r = await api.post(`/api/rooms/${room.id}/secret`, { secret: true, ttlSeconds: opt.value });
          upsertRoom(r.room);
          close();
          toast(`消息将在 ${ttlLabel(opt.value)} 后消失`, 'success');
        } catch (e) { toast(e.message, 'error'); }
      },
    }, [
      el('span', { class: 'setting-row__title', text: opt.label }),
      el('span', { class: 'setting-row__value', text: room.ttlSeconds === opt.value ? '当前' : '' }),
    ]));
  }
}

async function regenerateSecretIdentity() {
  const room = S.room;
  if (!room) return;
  const ok = await confirm('重新生成密钥后，本设备此前收到的旧消息将无法解开；服务端仍只保存密文。确定继续？');
  if (!ok) return;
  const id = await regenerateIdentity();
  if (!id) { toast('当前浏览器不支持加密', 'error'); return; }
  try {
    await api.post('/api/me/pubkey', { pubKey: JSON.stringify(id.pub) });
    S.me.pubKey = JSON.stringify(id.pub);
    toast('密钥已重新生成', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

function renderChatText(textHost, text) {
  textHost.innerHTML = renderMarkdown(text, { meName: S.me.username });
  const raw = text?.trim() || '';
  const prefix = location.origin + '/';
  const handle = raw.startsWith(prefix) && handleFromHash(raw.slice(prefix.length));
  if (handle) {
    textHost.replaceChildren(el('button',{class:'message-card',onclick:()=>openHandle(handle)},[
      menuIcon('members'),el('span',{},[el('strong',{text:'@'+handle}),el('small',{text:'Tide 个人名片 · 点击查看'})])
    ]));
  }
  highlightMentions(textHost);
}

async function decryptInto(node, msg) {
  const senderIsMe = msg.userId === S.me.id;
  const peerPub = senderIsMe ? S.room?.peer?.pubKey : msg.user?.pubKey;
  if (!peerPub || !hasIdentity()) {
    node.textContent = '加密消息（需要在对方设备上查看）';
    return;
  }
  try {
    const plain = await decryptFrom(peerPub, msg.body);
    renderChatText(node, plain);
    node.classList.remove('encrypted');
  } catch {
    node.textContent = '无法解密（密钥不匹配）';
  }
}

/** 把 @我 的提及和 @所有人 高亮出来（只看文本节点，不动 HTML 结构） */
function highlightMentions(root) {
  const names = new Set();
  if (S.me) {
    if (S.me.displayName) names.add(S.me.displayName);
    if (S.me.username) names.add(S.me.username);
  }
  names.add('所有人');
  names.add('all');
  const list = [...names].filter(Boolean).sort((a, b) => b.length - a.length);
  if (!list.length || typeof document === 'undefined' || !document.createTreeWalker) return;
  const pattern = new RegExp(`(?<![a-zA-Z0-9_.-])@([a-zA-Z0-9_一-龥-]{3,24}|${list.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'g');

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  const targets = [];
  while (walker.nextNode()) targets.push(walker.currentNode);

  for (const node of targets) {
    const text = node.nodeValue || '';
    if (!text.includes('@') || node.parentElement?.closest('a,button,code,pre')) continue;
    pattern.lastIndex = 0;
    if (!pattern.test(text)) continue;
    pattern.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    let m;
    while ((m = pattern.exec(text))) {
      if (m.index > last) frag.append(document.createTextNode(text.slice(last, m.index)));
      const mark = document.createElement('mark');
      mark.className = 'mention';
      mark.textContent = m[0];
      const name=m[1];
      if (!['all','所有人'].includes(name) && handleFromHash('#/@'+name)) {
        mark.classList.add('mention-profile');
        mark.tabIndex=0;
        mark.setAttribute('role','button');
        mark.addEventListener('click',()=>openHandle(name));
        mark.addEventListener('keydown',e=>{
          if (e.key==='Enter'||e.key===' ') { e.preventDefault();openHandle(name); }
        });
      }
      frag.append(mark);
      last = m.index + m[0].length;
    }
    if (last < text.length) frag.append(document.createTextNode(text.slice(last)));
    node.parentNode.replaceChild(frag, node);
  }
}

function buildAlbum(msg, atts) {
  const n = atts.length;
  const cls = n === 2 ? 'album-2' : n === 3 ? 'album-3' : n === 4 ? 'album-4' : n <= 6 ? 'album-6' : 'album-9';
  const grid = el('div', { class: `album-grid ${cls}` });
  atts.slice(0, 9).forEach((att, i) => {
    const cell = el('button', { type: 'button', class: 'album-cell', 'aria-label': '查看图片 ' + (i + 1) + '/' + n + ' ' + att.filename });
    const img = el('img', { src: att.thumbUrl || att.url, alt: att.filename || '', loading: 'lazy', class: 'album-img fade-in' });
    img.decoding = 'async';
    img.addEventListener('load', () => img.classList.add('is-loaded'));
    cell.appendChild(img);
    if (n > 9 && i === 8) cell.appendChild(el('span', { class: 'album-more', text: `+${n - 9}` }));
    cell.addEventListener('click', () => openLightbox(att, atts, i, msg));
    grid.appendChild(cell);
  });
  return el('div', { class: 'album' }, [grid]);
}

function buildAttachment(att) {
  if (isPicture(att.mime)) {
    const img = el('img', { src: att.url, alt: att.filename, loading: 'lazy' });
    return el('button', { type: 'button', class: 'msg-attachment picture-button',
      'aria-label': '查看图片 ' + att.filename, onclick: () => openLightbox(att) }, [img]);
  }
  return el('div', { class: 'msg-attachment' }, [
    el('a', {
      class: 'file-chip', href: att.url, download: att.filename, target: '_blank', rel: 'noopener',
    }, [
      el('span', { html: '<svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6"/></svg>' }),
      el('span', { class: 'meta' }, [
        el('strong', { text: att.filename }),
        el('span', { text: `${bytesLabel(att.size)} · 点击下载` }),
      ]),
    ]),
  ]);
}

function buildPoll(msg) {
  const poll = msg.poll;
  const wrap = el('div', { class: 'poll' }, [el('h4', { text: poll.question })]);
  poll.options.forEach((opt, idx) => {
    const pct = poll.totalVotes ? Math.round((opt.count / poll.totalVotes) * 100) : 0;
    const btn = el('button', {
      class: `poll-option${opt.mine ? ' voted' : ''}`,
      onclick: async () => {
        try {
          const r = await api.post(`/api/messages/${msg.id}/vote`, { optionIdx: idx });
          updateMessage(r.message);
        } catch (e) { toast(e.message, 'error'); }
      },
    }, [
      el('span', { class: 'fill', style: { width: `${pct}%` } }),
      el('span', { class: 'label' }, [
        el('span', { text: opt.label }),
        el('span', { text: `${opt.count} 票 · ${pct}%` }),
      ]),
    ]);
    wrap.append(btn);
  });
  wrap.append(el('div', { class: 'poll-foot' }, [
    el('span', { text: `共 ${poll.totalVotes} 票${poll.multiple ? ' · 多选' : ' · 单选'}` }),
    el('span', { text: poll.closed ? '已结束' : '点击选项投票' }),
  ]));
  return wrap;
}

function buildReactions(msg) {
  const wrap = el('div', { class: 'reactions' });
  for (const r of msg.reactions) {
    wrap.append(el('button', {
      class: `reaction${r.mine ? ' mine' : ''}`,
      onclick: () => toggleReaction(msg.id, r.emoji),
      title: r.mine ? '取消反应' : '添加同样的反应',
    }, [
      el('span', { text: r.emoji }),
      el('span', { class: 'count', text: r.count }),
    ]));
  }
  return wrap;
}

/* ------------------------------ @ 选人 ------------------------------ */
const mentionState = { open: false, items: [], index: 0, range: null, node: null };

function mentionNode() {
  if (mentionState.node && mentionState.node.isConnected) return mentionState.node;
  const node = el('div', { class: 'mention-pop', hidden: 'hidden' });
  node.setAttribute('role', 'listbox');
  D.composer.appendChild(node);
  mentionState.node = node;
  return node;
}

function closeMentions() {
  if (!mentionState.open) return;
  mentionState.open = false;
  mentionState.items = [];
  mentionState.index = 0;
  if (mentionState.node) mentionState.node.hidden = true;
}

function mentionQuery() {
  const input = D.composerInput;
  const caret = input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, caret);
  const at = before.lastIndexOf('@');
  if (at < 0) return null;
  if (at > 0 && !/\s/.test(before[at - 1])) return null;
  const frag = before.slice(at + 1);
  if (frag.length > 20 || /\s/.test(frag)) return null;
  return { at, frag, caret };
}

function renderMentions(q) {
  const node = mentionNode();
  const needle = q.frag.toLowerCase();
  const pool = (S.members || []).filter((m) => m.id !== (S.me && S.me.id));
  const hits = pool
    .filter((m) => !needle || m.username.toLowerCase().includes(needle) || (m.displayName || '').toLowerCase().includes(needle))
    .slice(0, 6);
  if (!hits.length) return closeMentions();
  mentionState.open = true;
  mentionState.items = hits;
  mentionState.index = Math.min(mentionState.index, hits.length - 1);
  mentionState.range = { at: q.at, caret: q.caret };
  node.innerHTML = '';
  hits.forEach((m, i) => {
    node.append(el('button', {
      class: `mention-item${i === mentionState.index ? ' active' : ''}`,
      type: 'button',
      role: 'option',
      onclick: (ev) => { ev.preventDefault(); insertMention(m); },
      onmouseenter: () => { mentionState.index = i; renderMentions(q); },
    }, [
      el('span', { class: 'mention-item-name', text: m.displayName || m.username }),
      el('span', { class: 'mention-item-handle', text: `@${m.username}` }),
    ]));
  });
  node.hidden = false;
}

function insertMention(member) {
  const range = mentionState.range;
  if (!range) return closeMentions();
  const input = D.composerInput;
  const after = input.value.slice(range.caret);
  const insert = `@${member.username} `;
  input.value = input.value.slice(0, range.at) + insert + after;
  const pos = range.at + insert.length;
  input.focus();
  input.selectionStart = input.selectionEnd = pos;
  input.dispatchEvent(new Event('input'));
  closeMentions();
}

function onMentionInput() {
  const q = mentionQuery();
  if (!q) return closeMentions();
  mentionState.index = 0;
  renderMentions(q);
}

function onMentionKey(ev) {
  if (!mentionState.open) return false;
  const items = mentionState.items;
  if (ev.key === 'ArrowDown') { mentionState.index = (mentionState.index + 1) % items.length; renderMentions(mentionQuery() || { frag: '' }); return true; }
  if (ev.key === 'ArrowUp') { mentionState.index = (mentionState.index - 1 + items.length) % items.length; renderMentions(mentionQuery() || { frag: '' }); return true; }
  if (ev.key === 'Enter' || ev.key === 'Tab') { insertMention(items[mentionState.index]); return true; }
  if (ev.key === 'Escape') { closeMentions(); return true; }
  return false;
}

function buildForwarded(f) {
  const go = () => {
    if (!f || !f.messageId) return;
    if (Number(f.roomId) === Number(S.roomId)) jumpToMessage(f.messageId);
    else openRoom(Number(f.roomId), f.messageId);
  };
  return el('div', {
    class: 'forward-card',
    title: '跳到来源消息',
    onclick: go,
  }, [
    el('div', { class: 'forward-head' }, [
      el('span', { class: 'forward-from', text: `转发自 ${f.roomName || '原房间'}` }),
      el('span', { class: 'forward-author', text: f.author || '某人' }),
    ]),
    el('p', { class: 'forward-body', text: f.body || '' }),
  ]);
}

/** 全局当前播放的语音：同会话同时只播一条，新的播放自动暂停上一条 */
let activeVoice = null;

function buildVoice(msg) {
  const durationMs = Math.max(0, Number(msg.meta?.durationMs) || 0);
  const peaks = Array.isArray(msg.meta?.peaks) && msg.meta.peaks.length
    ? msg.meta.peaks
    : Array.from({ length: 20 }, (_, i) => 0.35 + 0.3 * Math.abs(Math.sin(i * 0.9)));
  const wrap = el('div', { class: 'voice-bubble' });
  const url = msg.attachment ? msg.attachment.url : '';
  const playBtn = el('button', {
    type: 'button', class: 'voice-play', 'aria-label': '播放语音',
    html: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
  });
  const wave = el('div', {
    class: 'voice-wave', role: 'slider', 'aria-label': '拖动跳转', tabindex: '0',
  }, peaks.map((p) => el('span', {
    style: { height: `${Math.max(10, Math.min(100, Number(p) || 0))}%` },
  })));
  const time = el('span', { class: 'voice-time' });
  const SPEEDS = [1, 1.5, 2];
  let speedIdx = 0;
  const speedBtn = el('button', { type: 'button', class: 'voice-speed', text: '1×', title: '切换倍速' });
  let audio = null;
  let raf = 0;
  let seeking = false;

  const fmt = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  const renderTime = () => {
    if (!audio || !audio.duration) { time.textContent = fmt(durationMs); return; }
    time.textContent = `${fmt(audio.currentTime * 1000)} / ${fmt(audio.duration * 1000)}`;
  };
  const paint = () => {
    if (!audio) return;
    const ratio = audio.duration ? audio.currentTime / audio.duration : 0;
    const n = wave.children.length || 1;
    [...wave.children].forEach((bar, i) => bar.classList.toggle('on', i / n <= ratio));
  };
  const stopAnim = () => { if (raf) cancelAnimationFrame(raf); raf = 0; wave.classList.remove('playing'); };

  const seekFromEvent = (ev) => {
    if (!audio || !audio.duration) return;
    const rect = wave.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    audio.currentTime = ratio * audio.duration;
    paint();
    renderTime();
  };
  wave.addEventListener('pointerdown', (ev) => { if (!audio) return; seeking = true; try { wave.setPointerCapture(ev.pointerId); } catch { /* ignore */ } seekFromEvent(ev); });
  wave.addEventListener('pointermove', (ev) => { if (seeking) seekFromEvent(ev); });
  wave.addEventListener('pointerup', () => { seeking = false; });
  wave.addEventListener('pointercancel', () => { seeking = false; });

  speedBtn.addEventListener('click', () => {
    speedIdx = (speedIdx + 1) % SPEEDS.length;
    const s = SPEEDS[speedIdx];
    speedBtn.textContent = `${s}×`;
    if (audio) audio.playbackRate = s;
  });

  const holder = { audio: null, stopAnim };
  playBtn.addEventListener('click', async () => {
    if (!url) return toast('语音已经不可用', 'error');
    if (audio && !audio.paused) { audio.pause(); stopAnim(); return; }
    if (!audio) {
      audio = new Audio(url);
      audio.playbackRate = SPEEDS[speedIdx];
      audio.addEventListener('ended', () => { stopAnim(); renderTime(); });
      audio.addEventListener('timeupdate', () => { paint(); renderTime(); });
      holder.audio = audio;
    }
    if (activeVoice && activeVoice !== holder) { activeVoice.audio.pause(); activeVoice.stopAnim(); }
    activeVoice = holder;
    try {
      await audio.play();
      wave.classList.add('playing');
      const tick = () => { paint(); renderTime(); if (!audio.paused) raf = requestAnimationFrame(tick); };
      raf = requestAnimationFrame(tick);
    } catch {
      toast('播放失败，可以点下载听', 'error');
    }
  });

  renderTime();
  wrap.append(playBtn, wave, speedBtn, time);
  if (msg.attachment) {
    wrap.append(el('a', { class: 'voice-dl', href: url, download: msg.attachment.filename || 'voice.webm', text: '下载', title: '下载语音' }));
  }
  return wrap;
}

const MORE_MESSAGE_ICON = '<circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/>';

function buildActions(msg) {
  const wrap = el('div', { class:'msg-actions', role:'group', 'aria-label':'消息快捷操作' });
  const icon = (svg, label, fn, quick = false) => el('button', {
    class:quick ? 'msg-quick-action' : 'msg-more-action', type:'button',
    title:label, 'aria-label':label, html:`<svg viewBox="0 0 24 24" aria-hidden="true">${svg}</svg>`,
    onclick:event => { event.stopPropagation(); fn(event.currentTarget); },
  });
  const open = button => openActionSheet(msg, { anchor:button, opener:button, overflowOnly:true });
  for (const action of messageActions(msg).filter(action => action.key === 'reply' || action.key === 'react')) {
    wrap.append(icon(action.icon, action.label, action.fn, true));
  }
  const more = icon(MORE_MESSAGE_ICON,'更多消息操作',open);
  more.setAttribute('aria-haspopup','dialog');
  more.setAttribute('aria-expanded','false');
  wrap.append(more);
  return wrap;
}

let actionSheet = null;

function messageActions(msg, anchor = null) {
  const mine = !!S.me && msg.userId === S.me.id;
  const isAdmin = S.me?.role === 'admin';
  const isMod = S.room?.myRole === 'owner' || S.room?.myRole === 'moderator';
  const age = Date.now() - Number(msg.createdAt || 0);
  const editWindow = Number(S.meta?.editWindowMs) || 0;
  const retractWindow = Number(S.meta?.retractWindowMs) || 0;
  const unavailable = !!(msg.deletedAt || msg.burned);
  const canEdit = mine && !unavailable && (isAdmin || editWindow <= 0 || age < editWindow);
  const canDelete = !unavailable && (isAdmin || (isMod && !mine) || (mine && (retractWindow <= 0 || age < retractWindow)));
  const icons = {
    reply:'<path d="M9 17H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v4"/><path d="M9 11h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H9z"/>',
    react:'<circle cx="12" cy="12" r="9"/><path d="M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01"/>',
    thread:'<path d="M17 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9.5" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-4M16 3a4 4 0 0 1 0 8"/>',
    bookmark:`<path fill="${msg.bookmarked ? 'currentColor' : 'none'}" d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.6l6.2-.9z"/>`,
    timer:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
    copy:'<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 4H6a2 2 0 0 0-2 2v10"/>',
    forward:'<path d="m15 5 4 4-4 4m4-4H9a4 4 0 0 0-4 4v6"/>',
    link:'<path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1m2 7a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/>',
    edit:'<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
    delete:'<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>',
    pin:'<path d="M9 4h6l-1 7 4 3v2H6v-2l4-3zM12 16v5"/>',
  };
  const roomId = msg.roomId || S.roomId;
  const acts = [];
  if (!unavailable) {
    acts.push({ key: 'reply', label:'引用回复', icon:icons.reply, fn:() => startReply(msg) });
    acts.push({ key: 'react', label:'反应', icon:icons.react, fn:() => openReactionPicker(msg) });
    const hasDiscussion = msg.threadRoot || msg.threadCount > 0;
    if (!S.room?.secretChat && !msg.threadUnavailable && (hasDiscussion || viewerMayPost())) {
      acts.push({ key: 'thread', label: hasDiscussion ? '查看话题讨论' : '开启话题讨论',
        icon: icons.thread, fn: () => openThread(msg.threadRoot || msg.id) });
    }
    acts.push({ key: 'bookmark', label:msg.bookmarked ? '取消收藏' : '收藏',
      icon:icons.bookmark, fn:() => toggleBookmark(msg) });
    if (msg.body && !looksEncrypted(msg.body)) acts.push({ key:'copy', label:'复制正文', icon:icons.copy, fn:async () => {
      await copyText(msg.body);
      toast('已复制');
    } });
    acts.push({ key:'forward', label:'转发', icon:icons.forward, fn:() => openForward(msg) });
    if (anchor) acts.push({ key:'ttl', label:msg.ttlSeconds ? `定时消失 · ${ttlLabel(msg.ttlSeconds)}` : '定时消失',
      icon:icons.timer, fn:() => openTtlPicker(msg,anchor) });
  }
  acts.push({ key:'link', label:'复制链接', icon:icons.link, fn:async () => {
    await copyText(`${location.origin}/#/room/${roomId}?m=${msg.id}`);
    toast('消息链接已复制');
  } });
  if (canEdit) acts.push({ key: 'edit', label:'编辑', icon:icons.edit, fn:() => editMessage(msg) });
  if ((isAdmin || isMod) && !unavailable) acts.push({
    key:'pin', label:msg.pinned ? '取消置顶' : '置顶', icon:icons.pin, fn:async () => {
      await api.post(`/api/rooms/${roomId}/pin`,{ messageId:msg.id, pinned:!msg.pinned });
      toast(msg.pinned ? '已取消置顶' : '已置顶');
    },
  });
  if (canDelete) acts.push({ key: 'delete', label:mine && !isMod && !isAdmin ? '撤回' : '删除',
    icon:icons.delete, danger:true, fn:() => deleteMessage(msg) });
  return acts;
}

function openActionSheet(msg, { anchor = null, opener = null, overflowOnly = false } = {}) {
  closeActionSheet();
  closeTtlPicker();
  if (activeModal) closeModal();
  const popover = !!anchor && window.matchMedia('(hover: hover) and (min-width: 761px)').matches;
  const excluded = popover && overflowOnly ? new Set(['reply','react']) : null;
  const actions = messageActions(msg,anchor).filter(a => !excluded?.has(a.key));
  const scrim = el('div', { class:popover ? 'sheet-scrim action-scrim-clear' : 'sheet-scrim',
    onclick:() => closeActionSheet() });
  const sheet = el('div', { class:`action-sheet${popover ? ' action-popover' : ''}`,
    role:'dialog', tabindex:'-1', 'aria-modal':'true', 'aria-label':'消息操作' });
  const list = el('div', { class:'sheet-list' });
  const actionRow = a => el('button', {
    type:'button', class:`sheet-row${a.danger ? ' danger' : ''}`,
    dataset:{ messageAction:a.key },
    onclick:async event => {
      event.stopPropagation();
      closeActionSheet();
      try { await a.fn(); } catch (error) { toast(error.message || '操作失败', 'error'); }
    },
  }, [
    el('span', { class:'sheet-row__icon', html:`<svg viewBox="0 0 24 24" aria-hidden="true">${a.icon}</svg>` }),
    el('span', { text:a.label }),
  ]);
  if (popover) list.append(...actions.map(actionRow));
  else {
    const primaryKeys = ['reply', 'react', 'thread', 'copy', 'link'];
    const primary = actions.filter(a => primaryKeys.includes(a.key));
    // Keep a useful first screen even on messages without a body or a discussion.
    const rest = actions.filter(a => !primary.slice(0, 4).includes(a));
    list.append(...primary.slice(0, 4).map(actionRow));
    if (rest.length) {
      const extras = el('div', { class:'sheet-extras', id:'extra-message-actions', hidden:true }, rest.map(actionRow));
      const label = el('span', { text:'更多操作' });
      const toggle = el('button', { type:'button', class:'sheet-row sheet-more',
        'aria-expanded':'false', 'aria-controls':extras.id,
        onclick:() => {
          extras.hidden = !extras.hidden;
          toggle.setAttribute('aria-expanded', String(!extras.hidden));
          label.textContent = extras.hidden ? '更多操作' : '收起更多操作';
          if (!extras.hidden) extras.querySelector('button')?.focus();
        },
      }, [el('span', { class:'sheet-row__icon',
        html:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>' }), label]);
      list.append(toggle, extras);
    }
    sheet.append(el('div', { class:'sheet-grip', 'aria-hidden':'true' }));
  }
  sheet.append(list);
  sheet.addEventListener('keydown', ev => {
    if (ev.key !== 'Tab') return;
    const buttons = $$('button', list).filter(button => button.getClientRects().length);
    if (!buttons.length) return;
    if ((!ev.shiftKey && document.activeElement === buttons.at(-1)) || (ev.shiftKey && (document.activeElement === buttons[0] || document.activeElement === sheet))) {
      ev.preventDefault();
      (ev.shiftKey ? buttons.at(-1) : buttons[0]).focus();
    }
  });
  D.modalRoot.append(scrim,sheet);
  D.app.inert = true;
  if (opener) opener.setAttribute('aria-expanded','true');
  const place = () => {
    if (!popover) return;
    if (!anchor.isConnected) { closeActionSheet(); return; }
    const rect = anchor.getBoundingClientRect(), edge = 8, gap = 7;
    const width = sheet.offsetWidth, height = sheet.offsetHeight;
    const left = rect.left + rect.width / 2 > innerWidth / 2 ? rect.right - width : rect.left;
    const top = rect.bottom + gap + height <= innerHeight - edge ? rect.bottom + gap : rect.top - height - gap;
    sheet.style.left = `${Math.max(edge, Math.min(left, innerWidth - width - edge))}px`;
    sheet.style.top = `${Math.max(edge, Math.min(top, innerHeight - height - edge))}px`;
  };
  window.addEventListener('resize',place);
  actionSheet = { scrim, sheet, opener, place };
  place();
  const pointerOpened = !popover && matchMedia('(pointer: coarse)').matches && !opener?.matches(':focus-visible');
  (pointerOpened ? sheet : list.querySelector('button'))?.focus({ preventScroll:true });
}

function closeActionSheet() {
  if (!actionSheet) return;
  const { scrim, sheet, opener, place } = actionSheet;
  actionSheet = null;
  window.removeEventListener('resize',place);
  scrim.remove();
  sheet.remove();
  D.app.inert = false;
  if (opener?.isConnected) {
    opener.setAttribute('aria-expanded','false');
    opener.focus({ preventScroll:true });
  }
}

function attachLongPress(node, msg) {
  let timer = null;
  let startX = 0;
  let startY = 0;
  let fired = false;
  const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };
  node.addEventListener('touchstart', (e) => {
    if (e.target.closest?.('button, a, input, textarea')) return;
    fired = false;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    timer = setTimeout(() => { fired = true; openActionSheet(msg, { anchor:node.querySelector('.msg-body') }); }, 400);
  }, { passive: true });
  node.addEventListener('touchmove', (e) => {
    if (Math.abs(e.touches[0].clientX - startX) > 8 || Math.abs(e.touches[0].clientY - startY) > 8) clear();
  }, { passive: true });
  node.addEventListener('touchend', event => {
    if (fired && event.cancelable) event.preventDefault();
    clear();
  }, { passive:false });
  node.addEventListener('touchcancel', clear);
  node.addEventListener('contextmenu', (e) => {
    if (e.target.closest?.('a, input, textarea')) return;
    e.preventDefault();
    if (!fired) openActionSheet(msg, {
      anchor:node.querySelector('.msg-more-action'),
      opener:e.target.closest?.('button') || null,
    });
  });
}

function refreshMessageNode(msg) {
  const node = document.getElementById(`m${msg.id}`);
  if (!node) return;
  const prev = S.messages[S.messages.findIndex((m) => m.id === msg.id) - 1];
  const grouped = shouldGroup(prev, msg);
  const fresh = buildMessageNode(msg, grouped);
  fresh.classList.toggle('group-end', node.classList.contains('group-end'));
  node.replaceWith(fresh);
}

function updateMessage(msg) {
  const idx = S.messages.findIndex((m) => m.id === msg.id);
  if (idx === -1) return;
  S.messages[idx] = { ...S.messages[idx], ...msg };
  S.byId.set(msg.id, S.messages[idx]);
  refreshMessageNode(S.messages[idx]);
  // 如果改的是房间最后一条，侧栏预览也跟着更新
  if (msg.body !== undefined) {
    const roomId = msg.roomId || S.messages[idx].roomId;
    const room = [...S.rooms, ...S.dms].find((r) => r.id === roomId);
    if (room && room.lastMessage && room.lastMessage.id === msg.id) {
      room.lastMessage = { ...room.lastMessage, body: msg.body.slice(0, 90), kind: msg.kind || room.lastMessage.kind };
      renderRoomList();
    }
  }
  if (msg.pinned !== undefined) {
    // 置顶状态变化时刷新横幅
    if (msg.pinned) {
      if (!S.pins.find((p) => p.id === msg.id)) S.pins.unshift(msg);
    } else {
      S.pins = S.pins.filter((p) => p.id !== msg.id);
    }
    renderPins();
  }
}

async function toggleBookmark(msg) {
  const next = !msg.bookmarked;
  try {
    const r = next
      ? await api.post(`/api/messages/${msg.id}/bookmark`)
      : await api.del(`/api/messages/${msg.id}/bookmark`);
    updateMessage({ id: msg.id, bookmarked: !!r.bookmarked });
    toast(next ? '已加入收藏' : '已取消收藏');
  } catch (e) {
    toast(e.message, 'error');
  }
}

const TTL_OPTIONS = [
  { sec: 60, label: '1 分钟' },
  { sec: 3600, label: '1 小时' },
  { sec: 86400, label: '1 天' },
  { sec: 604800, label: '7 天' },
];
function ttlLabel(sec) {
  const hit = TTL_OPTIONS.find((o) => o.sec === Number(sec));
  return hit ? hit.label : '';
}

function openTtlPicker(msg, anchor) {
  closeTtlPicker();
  const menu = el('div', { class: 'ttl-menu', id: 'ttl-menu' }, [
    el('div', { class: 'ttl-menu-title', text: '定时消失' }),
    ...TTL_OPTIONS.map((o) => el('button', {
      type: 'button', class: `ttl-option${msg.ttlSeconds === o.sec ? ' active' : ''}`,
      text: o.label,
      onclick: async () => {
        try {
          const r = await api.post(`/api/messages/${msg.id}/ttl`, { ttlSeconds: o.sec });
          updateMessage(r.message);
          toast(`已设为 ${o.label} 后消失`);
        } catch (e) { toast(e.message, 'error'); }
        closeTtlPicker();
      },
    })),
  ]);
  document.body.append(menu);
  const rect = anchor.getBoundingClientRect();
  menu.style.top = `${Math.min(rect.bottom + 4, window.innerHeight - menu.offsetHeight - 8)}px`;
  menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8))}px`;
  const onDocClick = (ev) => { if (!menu.contains(ev.target)) closeTtlPicker(); };
  const onKey = (ev) => { if (ev.key === 'Escape') closeTtlPicker(); };
  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onKey);
  menu._cleanup = () => { document.removeEventListener('click', onDocClick); document.removeEventListener('keydown', onKey); };
}
function closeTtlPicker() {
  const menu = document.getElementById('ttl-menu');
  if (menu) { if (menu._cleanup) menu._cleanup(); menu.remove(); }
}

function removeMessage(messageId) {
  markDiscussionUnavailable(messageId);
  const idx = S.messages.findIndex((m) => m.id === messageId);
  if (idx === -1) return;
  const msg = S.messages[idx];
  msg.deletedAt = Date.now();
  msg.body = '';
  msg.attachment = null;
  refreshMessageNode(msg);
}

function scrollToBottom(instant = false) {
  const node = D.messages;
  if (instant) {
    node.style.scrollBehavior = 'auto';
    node.scrollTop = node.scrollHeight;
    requestAnimationFrame(() => { node.style.scrollBehavior = ''; });
  } else {
    node.scrollTop = node.scrollHeight;
  }
  S.atBottom = true;
  setJump(0);
}

function setJump(count) {
  D.jumpCount.textContent = count;
  D.jumpCount.hidden = count === 0;
  D.jumpLatest.hidden = S.atBottom && !S.around && !count;
  D.jumpLatest.setAttribute('aria-label', count ? `${count} 条新消息，回到最新消息` : '回到最新消息');
}

function isNearBottom() {
  const node = D.messages;
  return node.scrollHeight - node.scrollTop - node.clientHeight < 120;
}

/* ------------------------------- 新消息 ------------------------------- */

function matchesFilter(msg) {
  if (!S.filter) return true;
  if (S.filter === 'voice') return msg.kind === 'voice';
  if (S.filter === 'sticker') return msg.kind === 'sticker';
  if (S.filter === 'file') return msg.kind === 'file' && msg.attachment && !/^image\//.test(msg.attachment.mime);
  if (S.filter === 'image') return msg.kind === 'file' && msg.attachment && /^image\//.test(msg.attachment.mime);
  if (S.filter === 'mention') {
    const me = S.me;
    if (!me) return false;
    return (msg.body || '').includes(`@${me.username}`) || (msg.body || '').includes(`@${me.displayName || ''}`);
  }
  return true;
}

function inQuietNow(qh) {
  if (!qh || !qh.start || !qh.end) return false;
  const off = Number(qh.offset || 0);
  const parse = (v) => { const m = /^(\d\d):(\d\d)/.exec(v); return m ? +m[1] * 60 + +m[2] : null; };
  const s = parse(qh.start);
  const e = parse(qh.end);
  if (s == null || e == null || s === e) return false;
  const t = (((Math.floor(Date.now() / 60000) + off) % 1440) + 1440) % 1440;
  return s < e ? (t >= s && t < e) : (t >= s || t < e);
}

/** 静音 / DND / 勿扰时段下不发声、不弹桌面通知；未读与 @提及展示不受影响 */
function notifySuppressed(room) {
  if (room?.muted) return true;
  if (S.me?.dndUntil && S.me.dndUntil > Date.now()) return true;
  return inQuietNow(S.me?.quietHours);
}

function updateRoomPreview(roomId, msg) {
  const room = allChats().find(r => r.id === roomId);
  if (!room || room.lastMessage?.id >= msg.id) return;
  room.lastMessage = { id: msg.id, body: (msg.body || '').slice(0, 90), kind: msg.kind, createdAt: msg.createdAt };
  room.updatedAt = msg.createdAt;
  renderRoomList();
}

function onIncoming(msg, roomId) {
  const isCurrent = roomId === S.roomId;
  let suppressRoom = null;
  if (isCurrent && S.unreadResume) {
    const view = S.unreadResume;
    if (msg.id > view.newestSeen) {
      view.newestSeen = msg.id;
      view.more = msg.id > (S.messages.at(-1)?.id ?? 0) || view.more;
      if (msg.userId !== S.me?.id) { S.unread.set(roomId, unreadOf(S.room) + 1); syncUnread(); }
      updateRoomPreview(roomId, msg);
      renderComposerGate();
    }
    return;
  }
  if (isCurrent) {
    updateDiscussionCount(msg);
    updateRoomPreview(roomId, msg);
    if (isMobile() && !D.app.classList.contains('in-chat') && msg.userId !== S.me?.id) {
      S.unread.set(roomId, (S.unread.get(roomId) || 0) + 1);
      renderRoomList(); syncUnread();
    }
    if (!matchesFilter(msg)) return;
    const exists = S.byId.has(msg.id);
    if (!exists) {
      const shouldStick = isNearBottom() || (S.me && msg.userId === S.me.id);
      S.atBottom = shouldStick && !S.around;
      appendMessageNode(msg, S.atBottom);
      if (S.atBottom) markRead();
      else setJump(Number(D.jumpCount.textContent || 0) + 1);
    }
  } else {
    const room = [...S.rooms, ...S.dms].find((r) => r.id === roomId);
    if (room) {
      if (msg.userId !== S.me?.id && room.lastMessage?.id !== msg.id) S.unread.set(roomId, unreadOf(room) + 1);
      updateRoomPreview(roomId, msg);
      syncUnread();
    }
    suppressRoom = room;
  }

  const isMine = S.me && msg.userId === S.me.id;
  const mentioned = S.me && (new RegExp(`@${S.me.username}\\b`, 'i').test(msg.body)
    || msg.body.includes(`@${S.me.displayName}`));
  const suppress = notifySuppressed(suppressRoom);
  if (!isMine && !suppress) {
    if (S.prefs.sound) playBeep(mentioned ? 'mention' : 'message');
    if (S.prefs.notify && (document.hidden || !isCurrent)) notify(msg, roomId, mentioned);
  }
  if (isCurrent) {
    if (mentioned) {
      const m = S.members.find((x) => x.id === msg.userId);
      if (m) toast(`${m.displayName} 提到了你`);
    }
  }
}

function notify(msg, roomId, mentioned) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  if (S.room?.muted) return;
  const room = [...S.rooms, ...S.dms].find((r) => r.id === roomId);
  const title = room ? `${room.isDm ? '' : '# '}${room.isDm ? (room.peer?.displayName || '私信') : room.name}` : 'Tide';
  try {
    const n = new Notification(mentioned ? `${title} · 有人提到你` : title, {
      body: `${msg.user ? msg.user.displayName : '某人'}：${msg.body.slice(0, 90)}`,
      tag: `tide-${roomId}`,
      silent: !S.prefs.sound,
    });
    n.onclick = () => { window.focus(); openRoom(roomId); n.close(); };
  } catch { /* ignore */ }
}

function markRead() {
  if (!S.roomId || !S.messages.length || S.around || S.loadingRoom) return;
  if (isMobile() && !D.app.classList.contains('in-chat')) return;
  const last = S.messages[S.messages.length - 1];
  if (S.unread.delete(S.roomId)) {
    renderRoomList();
    syncUnread();
  }
  if (S.socket) S.socket.send('read', { roomId: S.roomId, messageId: last.id });
  api.post(`/api/rooms/${S.roomId}/read`, { messageId: last.id }).catch(() => {});
}

/* ------------------------------- 正在输入 ------------------------------- */

function renderTyping() {
  const now = Date.now();
  for (const [uid, info] of S.typing) {
    if (now - info.at > 7000) S.typing.delete(uid);
  }
  const names = [...S.typing.values()].filter((v) => v.roomId === S.roomId).map((v) => v.name);
  if (!names.length) { D.typing.hidden = true; D.typing.innerHTML = ''; return; }
  D.typing.hidden = false;
  const text = names.length === 1
    ? `${names[0]} 正在输入`
    : `${names.slice(0, 2).join('、')}${names.length > 2 ? ` 等 ${names.length} 人` : ''} 正在输入`;
  D.typing.innerHTML = `${escapeHtml(text)}<span class="dots"><i></i><i></i><i></i></span>`;
}

/* ------------------------------- 成员列表 ------------------------------- */

function renderMembers() {
  refreshGroupInfo?.();
  refreshGroupAdmins?.();
  refreshInviteManagerAccess?.();
  if (!S.roomId) return;
  D.memberList.innerHTML = '';
  if (canInviteFriends(S.room)) {
    D.memberList.append(el('button', { class:'btn group-invite', text:'＋ 邀请好友入群', onclick:() => openGroupPicker(S.room) }));
  }
  if (!S.members.length) {
    D.memberList.append(el('div', { class: 'empty-line', text: '暂无成员信息' }));
    return;
  }
  const groups = { owner: [], moderator: [], member: [] };
  for (const m of S.members) {
    const presence = S.presence.get(m.id) || (S.online.has(m.id) ? 'online' : m.presence) || 'offline';
    m.presence = presence;
    (groups[m.roomRole] || groups.member).push(m);
  }
  const online = (list) => list.filter((m) => m.presence !== 'offline');
  const offline = (list) => list.filter((m) => m.presence === 'offline');

  const renderGroup = (title, list) => {
    if (!list.length) return;
    D.memberList.append(el('div', { class: 'member-group-title', text: `${title} — ${list.length}` }));
    for (const m of list) D.memberList.append(memberNode(m));
  };

  if (S.room.kind === 'channel') {
    const admins = [...groups.owner, ...groups.moderator];
    renderGroup('管理员', admins);
    if (groups.member.length) {
      D.memberList.append(el('div', { class: 'member-group-title muted', text: `${groups.member.length} 位订阅者` }));
    }
    return;
  }

  const all = [...groups.owner, ...groups.moderator, ...groups.member];
  renderGroup('在线', online(all));
  renderGroup('离线', offline(all));
}

function memberNode(m) {
  return el('button', {
    type:'button', class: 'member',
    onclick: () => openProfileModal(m),
    title: m.statusText || m.displayName,
  }, [
    el('span', { class: 'avatar-wrap' }, [
      avatarEl(m, 'sm'),
      el('i', { class: `dot ${m.presence || 'offline'}` }),
    ]),
    el('span', { class: 'info' }, [
      el('strong', { text: m.displayName }),
      el('span', { text: m.statusText || (m.roomRole === 'owner' ? '房主' : m.roomRole === 'moderator' ? '管理员' : m.username) }),
    ]),
    m.isBot ? el('span', { class: 'tag bot', text: 'BOT' }) : null,
  ]);
}

/* ------------------------------- 模态框 ------------------------------- */

let activeModal = null;
const mobileTabs = {
  messages:{ selector:'#nav-messages', hash:'#/' },
  friends:{ selector:'#btn-friends', hash:'#/contacts' },
  discover:{ selector:'#btn-browse-rooms', hash:'#/discover' },
  settings:{ selector:'#btn-settings', hash:'#/me' },
};
let mobilePrimary = 'messages', closePrimary = null;
const primaryMemory = new Map();

function mobileTabFromHash() {
  return Object.keys(mobileTabs).find(id=>mobileTabs[id].hash===location.hash) || null;
}

function setPrimaryNav(tab) {
  for (const [id, value] of Object.entries(mobileTabs)) {
    const button = $(value.selector);
    if (id === tab) button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
  }
  D.sidebar.dataset.primary = tab;
}

function resetMobilePrimary(keepMemory = false) {
  closePrimary?.();
  if (!keepMemory) primaryMemory.clear();
  closePrimary = null;
  const host = $('#mobile-primary-host');
  if (host) {
    if (host.contains(document.activeElement)) document.activeElement.blur();
    host.replaceChildren(); host.hidden = true;
  }
  mobilePrimary = 'messages';
  if (D.sidebar) setPrimaryNav(mobilePrimary);
}

function selectMobilePrimary(tab, write = true) {
  if (!isMobile() || !S.me || !mobileTabs[tab]) return;
  closeModal();
  if (D.app.classList.contains('in-chat')) showList();
  if (write) history.replaceState({ tide:'list', tab },'',location.pathname+location.search+mobileTabs[tab].hash);
  if (mobilePrimary === tab) return;
  resetMobilePrimary(true);
  mobilePrimary = tab;
  setPrimaryNav(tab);
  if (tab === 'friends') openFriends({primary:true});
  if (tab === 'discover') void openBrowseRooms('all', {primary:true});
  if (tab === 'settings') openSettings({primary:true});
}

function mountMobilePrimary({ title, body, footer, wide, onClose, modalClass }) {
  const host = $('#mobile-primary-host');
  const section = el('section',{class:`modal mobile-primary-page${wide?' wide':''} ${modalClass}`,
    'aria-labelledby':'mobile-page-title'},[
    el('header',{class:'modal-head'},[el('h3',{id:'mobile-page-title',text:title,tabindex:'-1'})]),
  ]);
  const bodyEl = el('div',{class:'modal-body'},body);
  section.append(bodyEl);
  if (footer) section.append(el('footer',{class:'modal-foot'},footer));
  host.replaceChildren(section);
  host.hidden = false;
  closePrimary = onClose || null;
  // Primary destinations stay mounted when an item opens a dialog or a chat.
  return { bodyEl, modal:section, close:()=>{} };
}

function openModal({ title, body, footer, wide = false, onClose, modalClass = '', focusClose = false, primary = false }) {
  if (primary && isMobile()) return mountMobilePrimary({title,body,footer,wide,onClose,modalClass});
  closeActionSheet();
  closeModal();
  const backdrop = el('div', { class: `modal-backdrop${modalClass ? ` ${modalClass}` : ''}` });
  const modal = el('div', { class: `modal${wide ? ' wide' : ''}${modalClass ? ` ${modalClass}` : ''}`,
    role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'dialog-title' });
  const head = el('div', { class: 'modal-head' }, [
    el('h3', { text: title, id: 'dialog-title' }),
    el('button', { class: 'icon-btn modal-close', 'aria-label': '关闭', html: '<svg viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>', onclick: () => closeModal() }),
  ]);
  const bodyEl = el('div', { class: 'modal-body' });
  if (body) bodyEl.append(...[].concat(body));
  modal.append(head, bodyEl);
  if (footer) {
    const foot = el('div', { class: 'modal-foot' });
    foot.append(...[].concat(footer));
    modal.append(foot);
  }
  backdrop.append(modal);
  backdrop.addEventListener('mousedown', (ev) => { if (ev.target === backdrop) closeModal(); });
  D.modalRoot.append(backdrop);
  activeModal = { backdrop, onClose, opener: document.activeElement };
  modal.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const nodes = $$('button, input, textarea, select, a[href], [tabindex]', modal)
      .filter(n => !n.disabled && n.tabIndex >= 0 && n.getClientRects().length);
    const edge = e.shiftKey ? nodes[0] : nodes[nodes.length - 1];
    if (edge && document.activeElement === edge) {
      e.preventDefault();
      (e.shiftKey ? nodes[nodes.length - 1] : nodes[0]).focus();
    }
  });
  // 只关闭自己：异步回调结束时如果用户已经打开了另一个弹窗，不能把新弹窗关掉
  const closeSelf = () => {
    if (activeModal && activeModal.backdrop === backdrop) closeModal();
  };
  requestAnimationFrame(() => {
    if (backdrop.isConnected && !modal.contains(document.activeElement)) {
      const initial = (!focusClose && $$('input:not([type=hidden]):not([disabled]), textarea:not([disabled])', modal)
        .find(node => node.getClientRects().length)) || $('.modal-close', modal);
      initial?.focus({ preventScroll: true });
    }
  });
  return { bodyEl, modal, close: closeSelf };
}

function closeModal() {
  if (!activeModal) return;
  activeModal.backdrop.remove();
  const { onClose: cb, opener } = activeModal;
  activeModal = null;
  if (opener?.isConnected && document.activeElement === document.body) opener.focus({ preventScroll: true });
  if (cb) cb();
}

/* ------------------------------- 发送消息 ------------------------------- */

const sendTyping = throttle(() => {
  if (!S.socket || !S.roomId) return;
  S.socket.send('typing', { roomId: S.roomId, typing: true });
}, 400);

/* ------------------------------- 跨端草稿 ------------------------------- */

const drafts = createDrafts({
  warn: message => toast(message, 'error'),
  update(roomId, body) {
    if (roomId === S.roomId) {
      if (D.composerInput.value !== body) D.composerInput.value = body;
      syncSendState();
    }
    if (roomId !== S.roomId || isMobile() && !D.app.classList.contains('in-chat')) {
      renderRoomList();
    }
  },
});

function eligibleTextRequest(text) {
  return S.meta?.features?.reliableTextSend === true && !text.startsWith('/') && !!globalThis.crypto?.getRandomValues;
}

function textRequestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

function isUnconfirmedSend(error) {
  return !Number.isInteger(error?.status) || error.status === 0 || error.status === 408 || error.status >= 500;
}

async function postPreparedText(entry, preserveDraft = false) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const result = await api.post(`/api/rooms/${entry.roomId}/messages`, {
      ...entry.envelope, ...(preserveDraft ? { preserveDraft: true } : {}),
    }, { signal: controller.signal });
    if (!result?.message?.id) throw new Error('服务器未确认发送结果');
    return result;
  } finally { clearTimeout(timer); }
}

function touchComposer() {
  return isMobile() && window.matchMedia('(pointer: coarse)').matches;
}

function syncComposerKeys() {
  const help = touchComposer() ? '回车换行，点发送按钮发送' : 'Enter 发送，Shift+Enter 换行';
  D.composerKeys.textContent = help;
  D.composerInput.title = help;
  D.composerInput.setAttribute('enterkeyhint', touchComposer() ? 'enter' : 'send');
}

function composerAnchor() {
  if (!S.atBottom || S.around || !S.roomId || S.loadingRoom || !isNearBottom()) return null;
  return { epoch:S.roomEpoch, scrollTop:D.messages.scrollTop };
}

function preserveComposerAnchor(anchor) {
  if (!anchor) return;
  requestAnimationFrame(() => {
    if (anchor.epoch !== S.roomEpoch || !S.atBottom || S.around || S.loadingRoom) return;
    // A wheel/touch scroll can change scrollTop before its scroll event is delivered.
    if (Math.abs(anchor.scrollTop - D.messages.scrollTop) > 2 && !isNearBottom()) return;
    scrollToBottom();
  });
}

function syncSendState() {
  const input = D.composerInput;
  const len = input.value.length;
  const view = parseFloat(document.documentElement.style.getPropertyValue('--vv-h')) || window.innerHeight || 720;
  const maxHeight = isMobile() ? Math.max(56, Math.min(168, Math.round(view * .32))) : 200;
  const anchor = composerAnchor();
  const grows = autoGrow(input, maxHeight);
  const hint = len > input.maxLength * .75 ? `${len} / ${input.maxLength}` : '';
  if (D.composerHint.textContent !== hint) D.composerHint.textContent = hint;
  D.composerHint.classList.toggle('at-limit', len >= input.maxLength);
  if (grows) preserveComposerAnchor(anchor);
  const pending = S.pendingText.get(S.roomId);
  D.sendRetry.hidden = !pending;
  if (pending) {
    D.sendRetryTitle.textContent = pending.running ? '正在核对并重试…' : '这条消息尚未确认';
    D.sendRetryPreview.textContent = pending.text.replace(/\s+/g, ' ');
    D.btnRetrySend.disabled = pending.running || browserOffline() || S.loadingRoom;
    D.btnDismissSend.disabled = pending.running;
  } else {
    D.sendRetryTitle.textContent = D.sendRetryPreview.textContent = '';
  }
  $('#btn-send').disabled = browserOffline() || !!pending || !S.roomId || S.loadingRoom ||
    drafts.sending(S.roomId) || !input.value.trim() || len > input.maxLength;
}

function displaySentText(roomId, result) {
  const message = result.message;
  updateRoomPreview(roomId, message);
  if (roomId !== S.roomId) return;
  if (!S.byId.has(message.id) && matchesFilter(message)) {
    const lastVisible = S.messages.at(-1)?.id ?? 0;
    if (message.id >= lastVisible) appendMessageNode(message, !result.deduplicated);
    else if (!S.around && !filterActive()) {
      mergeRecoveredMessages([message], roomId);
      return;
    }
  }
  if (!result.deduplicated) scrollToBottom();
}

async function submitMessage() {
  const roomId = S.roomId;
  const text = D.composerInput.value.trim();
  const reply = S.replyTo;
  const token = getToken();
  const peerKey = S.room?.isDm && S.room.peer?.pubKey;
  if (browserOffline() || S.pendingText.has(roomId)) return;
  if (!text || !roomId || S.loadingRoom || D.composer.hidden || drafts.sending(roomId)) return;
  if (D.composerInput.value.length > D.composerInput.maxLength) return toast('消息太长，请分开发送', 'error');
  const entry = { roomId, text, reply, running: false, envelope: null };
  closeMentions();
  S.replyTo = null;
  D.replyPreview.hidden = true;
  try {
    const result = await drafts.send(roomId, text, async () => {
      let payload = text;
      if (peerKey && hasIdentity()) {
        try { payload = await encryptFor(peerKey, text); }
        catch { throw new Error('加密失败，这条消息没有发送'); }
      }
      if (getToken() !== token) return;
      const envelope = { body: payload, replyTo: reply?.id || null };
      if (!eligibleTextRequest(text)) return api.post(`/api/rooms/${roomId}/messages`, envelope);
      entry.envelope = { ...envelope, clientRequestId: textRequestId() };
      return postPreparedText(entry);
    }, { unconfirmed: error => !!entry.envelope && isUnconfirmedSend(error) });
    if (!result || getToken() !== token) return;
    displaySentText(roomId, result);
  } catch (error) {
    if (getToken() !== token) return;
    if (entry.envelope && isUnconfirmedSend(error)) S.pendingText.set(roomId, entry);
    else toast(error.message, 'error');
    if (reply && roomId === S.roomId && !S.replyTo) startReply(reply);
  } finally {
    if (roomId === S.roomId) syncSendState();
  }
}

async function retryPendingText() {
  const roomId = S.roomId;
  const entry = S.pendingText.get(roomId);
  if (!entry || entry.running || browserOffline() || S.loadingRoom) return;
  const token = getToken();
  const matchesComposer = D.composerInput.value.trim() === entry.text &&
    (S.replyTo?.id ?? null) === (entry.reply?.id ?? null);
  entry.running = true;
  if (matchesComposer) {
    S.replyTo = null;
    D.replyPreview.hidden = true;
  }
  syncSendState();
  try {
    const result = matchesComposer
      ? await drafts.send(roomId, entry.text, () => postPreparedText(entry), { unconfirmed: isUnconfirmedSend })
      : await postPreparedText(entry, true);
    if (getToken() !== token || S.pendingText.get(roomId) !== entry || !result) return;
    S.pendingText.delete(roomId);
    displaySentText(roomId, result);
  } catch (error) {
    if (getToken() !== token || S.pendingText.get(roomId) !== entry) return;
    if (error.code === 'send_already_removed') S.pendingText.delete(roomId);
    toast(isUnconfirmedSend(error) ? '仍未收到确认，可以稍后再试。' : error.message, 'error');
    if (matchesComposer && entry.reply && roomId === S.roomId && !S.replyTo) startReply(entry.reply);
  } finally {
    entry.running = false;
    if (roomId === S.roomId) syncSendState();
  }
}

/* ------------------------------- 定时消息 ------------------------------- */

let scheduleRefresh = null;

function scheduledFeatureAvailable() {
  return !!(S.meta && S.meta.features && S.meta.features.scheduled);
}

function updateScheduleButton() {
  const btn = $('#btn-schedule');
  if (btn) btn.hidden = !scheduledFeatureAvailable();
}

function localDateTimeInput(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function scheduleTimeText(ms) {
  return new Date(ms).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

async function openScheduleModal() {
  if (!S.room) return toast('先选一个房间');
  if (!scheduledFeatureAvailable()) return toast('当前实例没有开启定时消息');
  const room = S.room;
  const initial = D.composerInput.value.trim();
  const replyTo = S.replyTo ? S.replyTo.id : null;
  const maxDelay = Number(S.meta.features.scheduledMaxDelayMs) || 30 * 86400000;
  const minDelay = Number(S.meta.features.scheduledMinDelayMs) || 30000;
  const text = el('textarea', { rows: '4', maxlength: '4000', placeholder: '定时消息的内容' });
  text.value = initial;
  const when = el('input', {
    type: 'datetime-local',
    step: '1',
    value: localDateTimeInput(Math.ceil((Date.now() + 5 * 60000) / 1000) * 1000),
    min: localDateTimeInput(Math.ceil((Date.now() + minDelay) / 1000) * 1000),
    max: localDateTimeInput(Date.now() + maxDelay),
  });
  const list = el('div', { class: 'scheduled-list' }, [el('p', { class: 'hint', text: '加载中…' })]);

  const refresh = async () => {
    try {
      const data = await api.get(`/api/rooms/${room.id}/scheduled`);
      list.innerHTML = '';
      if (!data.scheduled || !data.scheduled.length) {
        list.append(el('p', { class: 'hint', text: '这个房间还没有安排中的消息。' }));
        return;
      }
      for (const item of data.scheduled) {
        const row = el('div', { class: 'scheduled-item' }, [
          el('div', { class: 'scheduled-main' }, [
            el('strong', { text: scheduleTimeText(item.sendAt) }),
            el('p', { text: item.body.startsWith('e2e:') ? '（端到端加密消息，发送后解密）' : item.body.slice(0, 180) }),
            item.replyTo ? el('small', { text: '回复一条消息' }) : null,
          ]),
          el('button', {
            type: 'button', class: 'btn ghost small', text: '取消',
            onclick: async () => {
              try {
                await api.del(`/api/scheduled/${item.id}`);
                toast('已取消定时消息');
                await refresh();
              } catch (e) { toast(e.message, 'error'); }
            },
          }),
        ]);
        list.append(row);
      }
    } catch (e) {
      list.innerHTML = '';
      list.append(el('p', { class: 'hint', text: `读取定时消息失败：${e.message}` }));
    }
  };
  scheduleRefresh = () => { if (S.roomId === room.id) refresh(); };

  openModal({
    title: '定时消息',
    body: [
      el('p', { class: 'hint', text: `按本机时间发送；至少提前 ${Math.ceil(minDelay / 1000)} 秒，最多 ${Math.round(maxDelay / 86400000)} 天。` }),
      el('label', { class: 'field' }, [el('span', { text: '发送时间' }), when]),
      el('label', { class: 'field' }, [el('span', { text: '内容' }), text]),
      ...(S.replyTo ? [el('p', { class: 'hint', text: `将回复：${S.replyTo.user ? S.replyTo.user.displayName : '消息'}` })] : []),
      el('h3', { class: 'scheduled-title', text: '已安排的' }),
      list,
    ],
    footer: [
      el('button', { class: 'btn ghost', text: '关闭', onclick: () => closeModal() }),
      el('button', {
        class: 'btn primary', text: '安排发送',
        onclick: async () => {
          const raw = text.value.trim();
          if (!raw) return toast('先写点内容', 'error');
          const sendAt = new Date(when.value).getTime();
          if (!Number.isFinite(sendAt)) return toast('请选择发送时间', 'error');
          let payload = raw;
          if (room.isDm && room.peer?.pubKey && hasIdentity()) {
            try { payload = await encryptFor(room.peer.pubKey, raw); }
            catch { return toast('加密失败，这条定时消息没有安排', 'error'); }
          }
          try {
            await api.post(`/api/rooms/${room.id}/scheduled`, { body: payload, replyTo, sendAt });
            if (room.id === S.roomId && D.composerInput.value.trim() === initial) {
              D.composerInput.value = '';
              syncSendState();
              drafts.edit(room.id, '');
            }
            S.replyTo = null;
            D.replyPreview.hidden = true;
            toast(`已安排，${scheduleTimeText(sendAt)} 发送`);
            closeModal();
          } catch (e) { toast(e.message, 'error'); }
        },
      }),
    ],
    onClose: () => { if (scheduleRefresh === refresh) scheduleRefresh = null; },
  });
  await refresh();
}

function replyExcerpt(msg) {
  if (msg.deletedAt || msg.burned) return '原消息已不可用';
  const body = String(msg.body ?? '').replace(/\s+/g, ' ').trim();
  if (looksEncrypted(body)) return '加密消息';
  if (msg.kind === 'voice') return '语音消息';
  if (msg.kind === 'sticker') return '贴纸';
  return body.slice(0,160) || '附件';
}

function startReply(msg) {
  const anchor = composerAnchor();
  S.replyTo = msg;
  D.replyName.textContent = msg.user?.displayName || msg.user?.username || '消息';
  D.replyBody.textContent = replyExcerpt(msg);
  D.replyPreview.hidden = false;
  preserveComposerAnchor(anchor);
  D.composerInput.focus({ preventScroll: true });
}

function cancelComposerReply({ refocus = false } = {}) {
  if (!S.replyTo) return;
  const anchor = composerAnchor();
  S.replyTo = null;
  D.replyPreview.hidden = true;
  preserveComposerAnchor(anchor);
  if (refocus) D.composerInput.focus({ preventScroll: true });
}

async function editMessage(msg) {
  const backdrop = el('div', { class: 'modal-backdrop' });
  const modal = el('div', { class: 'modal' });
  const textarea = el('textarea', { rows: '5', style: { width: '100%', resize: 'vertical' } });
  textarea.value = msg.body;
  const { close } = openModal({
    title: '编辑消息',
    body: [textarea],
    footer: [
      el('button', { class: 'btn ghost', text: '取消', onclick: () => closeModal() }),
      el('button', {
        class: 'btn primary', text: '保存',
        onclick: async () => {
          try {
            const r = await api.patch(`/api/messages/${msg.id}`, { body: textarea.value });
            updateMessage(r.message);
            close();
          } catch (e) { toast(e.message, 'error'); }
        },
      }),
    ],
  });
}

async function deleteMessage(msg) {
  if (!confirm('确定删除这条消息？删除后无法恢复。')) return;
  try {
    const { discussion } = await api.del(`/api/messages/${msg.id}`);
    if (msg.roomId && msg.roomId !== S.roomId) return;
    applyDiscussionStats(discussion);
    removeMessage(msg.id);
  } catch (e) { toast(e.message, 'error'); }
}

async function toggleReaction(messageId, emoji) {
  try {
    const r = await api.post(`/api/messages/${messageId}/reactions`, { emoji });
    const msg = S.byId.get(messageId);
    if (msg) { msg.reactions = r.reactions; refreshMessageNode(msg); }
  } catch (e) { toast(e.message, 'error'); }
}

function openReactionPicker(msg) {
  const wrap = el('div', { class: 'emoji-grid' });
  for (const emoji of EMOJI_SET.slice(0, 45)) {
    wrap.append(el('button', {
      text: emoji,
      onclick: () => { closeModal(); toggleReaction(msg.id, emoji); },
    }));
  }
  openModal({ title: '选择一个反应', body: [wrap] });
}

function jumpToMessage(id, { focus = false } = {}) {
  const show = node => {
    if (focus) { node.tabIndex = -1; node.focus({ preventScroll:true }); }
    node.scrollIntoView({ block:'center' });
    node.classList.add('highlight');
    setTimeout(() => node.classList.remove('highlight'), 1700);
  };
  const node = document.getElementById(`m${id}`);
  if (node) {
    show(node);
    return;
  }
  const epoch = S.roomEpoch;
  // 不在当前窗口内：按 id 拉取一页
  return api.get(`/api/rooms/${S.roomId}/messages?around=${id}&limit=41`).then((res) => {
    if (epoch !== S.roomEpoch) return;
    S.unreadResume = null;
    renderComposerGate();
    S.around = true;
    S.hasMore = false;
    S.atBottom = false;
    setJump(0);
    D.messages.innerHTML = '';
    S.messages = [];
    S.byId.clear();
    S.lastDay = null;
    for (const m of res.messages) appendMessageNode(m, false);
    const target = document.getElementById(`m${id}`);
    if (target) show(target);
  }).catch(() => toast('跳转失败', 'error'));
}

async function loadUnreadNext() {
  const view = S.unreadResume, last = S.messages.at(-1), room = S.roomId;
  if (!view?.more || view.loading || !last) return;
  view.loading = true;
  renderComposerGate();
  try {
    const res = await api.get(`/api/rooms/${room}/messages?after=${last.id}&limit=40`);
    if (S.unreadResume !== view || S.roomId !== room) return;
    for (const item of res.messages) if (!S.byId.has(item.id)) {
      appendMessageNode(item,false);
      updateDiscussionCount(item);
    }
    view.more = !!res.hasMoreAfter || view.newestSeen > (S.messages.at(-1)?.id ?? 0);
  } catch (e) {
    if (S.unreadResume === view) toast(e.message || '加载后续消息失败','error');
  } finally {
    if (S.unreadResume === view) { view.loading = false; renderComposerGate(); }
  }
}

function prependLoadMore() {
  const btn = el('button', { class: 'load-more', text: '加载更早的消息' });
  btn.addEventListener('click', () => loadOlder());
  D.messages.prepend(btn);
}

async function loadOlder() {
  if (S.loadingOlder || !S.hasMore || !S.messages.length) return;
  S.loadingOlder = true;
  const btn = D.messages.querySelector('.load-more');
  if (btn) btn.textContent = '加载中…';
  const first = S.messages[0];
  const epoch = S.roomEpoch;
  try {
    const res = await api.get(`/api/rooms/${S.roomId}/messages?before=${first.id}&limit=40`);
    if (epoch !== S.roomEpoch || S.messages[0] !== first || !btn?.isConnected) return;
    S.hasMore = res.hasMore;
    prependHistory(res.messages, btn, S.hasMore);
  } catch (e) {
    if (epoch === S.roomEpoch) toast(e.message, 'error');
  } finally {
    if (epoch === S.roomEpoch) S.loadingOlder = false;
    if (btn?.isConnected) btn.textContent = '加载更早的消息';
  }
}

// 普通与筛选历史共用同一条路径。按时间正序一次插入，保留滚动位置并合并跨页的日期和气泡。
function prependHistory(page, btn, more) {
  const prevHeight = D.messages.scrollHeight;
  const prevTop = D.messages.scrollTop;
  const older = page.filter(m => !S.byId.has(m.id));
  if (older.length) {
    const first = S.messages[0];
    const last = older[older.length - 1];
    const fragment = document.createDocumentFragment();
    let previous = null;
    for (const m of older) {
      if (!previous || dayKey(m.createdAt) !== dayKey(previous.createdAt)) {
        fragment.append(el('div', { class: 'day-divider' }, [el('span', { text: dayLabel(m.createdAt) })]));
      }
      S.byId.set(m.id, m);
      fragment.append(buildMessageNode(m, shouldGroup(previous, m)));
      previous = m;
    }
    if (first && dayKey(last.createdAt) === dayKey(first.createdAt)) {
      D.messages.querySelector('.day-divider')?.remove();
      if (shouldGroup(last, first)) document.getElementById('m' + first.id)?.classList.add('continuation');
    }
    S.messages = older.concat(S.messages);
    btn.after(fragment);
    syncGroupEnds();
  }
  if (!more) btn.remove();
  D.messages.scrollTop = prevTop + D.messages.scrollHeight - prevHeight;
}

/* ------------------------------- 附件上传 ------------------------------- */

function cancelRoomMedia() {
  if (activeModal?.backdrop.matches('.attachment-modal, .lightbox-modal')) closeModal();
  stopVoice(true);
  S.uploadAbort?.abort();
}

function uploadFiles(files) {
  if (!files.length || !S.roomId || S.loadingRoom || D.composer.hidden) return;
  const { roomId, roomEpoch, replyTo } = S;
  const token = getToken();
  const key = S.room?.isDm && S.room.peer?.pubKey;
  const valid = () => S.roomEpoch === roomEpoch && S.roomId === roomId && getToken() === token;
  previewFiles({
    files, openModal, destination: D.roomName.textContent,
    limit: S.meta?.maxUpload || 25 * 1024 * 1024,
    albumMax: S.meta?.albumMaxImages || 10,
    captionMax: Math.min(1000, S.meta?.maxMessageLength || 4000),
    async sendGroup(atts, caption, first, signal) {
      let body = caption;
      if (body && key && hasIdentity()) {
        try { body = await encryptFor(key, body); }
        catch { throw new Error('说明加密失败，附件未发送'); }
        if (body.length > (S.meta?.maxMessageLength || 4000)) throw new Error('加密后的说明过长，请缩短后重试');
      }
      if (!valid() || signal.aborted) throw new Error('会话已切换，请重新选择附件');
      const { message } = await api.post('/api/rooms/' + roomId + '/messages', {
        kind: 'file', preserveDraft: true, body: body || (isPicture(atts[0].mime) ? '' : atts[0].filename),
        replyTo: first ? replyTo?.id : null,
        ...(atts.length === 1 ? { attachmentId: atts[0].id } : { attachmentIds: atts.map(a => a.id) }),
      });
      if (getToken() !== token) return;
      updateRoomPreview(roomId, message);
      if (!valid()) return;
      if (first && replyTo && S.replyTo === replyTo) {
        S.replyTo = null;
        D.replyPreview.hidden = true;
      }
      if (!S.byId.has(message.id) && matchesFilter(message)) appendMessageNode(message, true);
      scrollToBottom();
    },
  });
}

function roomImages() {
  return S.messages.flatMap(m => {
    if (m.deletedAt || m.burned) return [];
    const atts = m.attachments?.length ? m.attachments : [m.attachment];
    return atts.filter(a => isPicture(a?.mime)).map(a => ({ ...a, owner: m }));
  });
}

function openLightbox(att, list, startIndex, msg) {
  const images = list?.length ? list.map(a => ({ ...a, owner: msg })) : roomImages();
  const index = startIndex ?? images.findIndex(a => a.id === att.id);
  viewImages(index < 0 ? [att] : images, Math.max(index, 0), openModal);
}

/* --------------------------- 转发 / 语音 / 筛选 --------------------------- */

function openForward(msg) {
  if (S.room?.secretChat) { toast('秘密会话消息不能转发', 'error'); return; }
  const targets = [...S.rooms, ...S.dms].filter((r) => r.id !== S.roomId && !r.archived && !r.secretChat);
  const others = (S.members || []).filter((m) => !S.me || m.id !== S.me.id);
  const send = async (payload) => {
    try {
      const res = await api.post(`/api/messages/${msg.id}/forward`, payload);
      toast(payload.roomId ? '已转发到房间' : '已转发给成员');
      closeModal();
      if (payload.roomId && res.roomId && Number(res.roomId) !== Number(S.roomId)) {
        openRoom(Number(res.roomId), res.message?.id || null);
      }
    } catch (e) { toast(e.message || '转发失败', 'error'); }
  };
  const roomList = el('div', { class: 'forward-list' },
    targets.length
      ? targets.map((r) => el('button', {
        type: 'button', class: 'forward-target',
        onclick: () => send({ roomId: r.id }),
      }, [
        el('span', { class: 'forward-target-name', text: `${r.isDm ? '私信 · ' : '#'}${r.name}` }),
        el('span', { class: 'forward-target-kind', text: r.isDm ? '会话' : '房间' }),
      ]))
      : [el('p', { class: 'muted', text: '没有其它可转发的房间' })]);
  const userList = el('div', { class: 'forward-list' },
    others.length
      ? others.map((m) => el('button', {
        type: 'button', class: 'forward-target',
        onclick: () => send({ userId: m.id }),
      }, [
        el('span', { class: 'forward-target-name', text: m.displayName || m.username }),
        el('span', { class: 'forward-target-kind', text: '发私信' }),
      ]))
      : [el('p', { class: 'muted', text: '房间里还没有别的成员' })]);

  openModal({
    title: '转发这条消息',
    body: [
      el('div', { class: 'forward-section' }, [el('h4', { text: '转发到房间' }), roomList]),
      el('div', { class: 'forward-section' }, [el('h4', { text: '转发给成员' }), userList]),
      el('p', { class: 'muted small', text: '转发出去的消息会标注来源房间和原作者，点标注能跳回原消息。' }),
    ],
  });
}

const FILTER_LABELS = { image: '图片', file: '文件', voice: '语音', sticker: '贴纸', mention: '提及我' };

function fmtTs(ts) {
  const d = new Date(Number(ts));
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

function filterState() {
  return S.filterState || { filter: null, senderId: null, from: null, to: null };
}

function filterActive() {
  const st = filterState();
  return !!(st.filter || st.senderId || st.from || st.to);
}

function filterQuery(extra = {}) {
  const st = filterState();
  const q = new URLSearchParams();
  if (st.filter) q.set('filter', st.filter);
  if (st.senderId) q.set('senderId', String(st.senderId));
  if (st.from) q.set('from', String(st.from));
  if (st.to) q.set('to', String(st.to));
  for (const [k, v] of Object.entries(extra)) q.set(k, String(v));
  return q.toString();
}

function filterSummary() {
  const st = filterState();
  const parts = [];
  if (st.filter) parts.push(`类型：${FILTER_LABELS[st.filter]}`);
  if (st.senderId) {
    const m = (S.members || []).find((x) => x.id === st.senderId);
    parts.push(`发送人：${m ? (m.displayName || m.username) : st.senderId}`);
  }
  if (st.from) parts.push(`从 ${fmtTs(st.from)}`);
  if (st.to) parts.push(`到 ${fmtTs(st.to)}`);
  return parts.join(' · ') || '全部消息';
}

function renderFilterBar() {
  if (!D.filterBar) return;
  const active = filterActive();
  D.filterBar.hidden = !active;
  if (!active) { if (D.filterViews) D.filterViews.innerHTML = ''; return; }
  D.filterName.textContent = filterSummary();
  if (!D.filterViews) return;
  D.filterViews.innerHTML = '';
  for (const v of S.filterViews || []) {
    const chip = el('button', {
      type: 'button', class: 'view-chip', title: `视图：${v.name}`,
    }, [el('span', { text: v.name })]);
    chip.addEventListener('click', () => applyFilters({
      filter: v.filter || null, senderId: v.senderId || null, from: v.from || null, to: v.to || null,
    }));
    const del = el('span', { class: 'view-chip-del', text: '×', title: '删除视图' });
    del.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      try { await api.del(`/api/filter-views/${v.id}`); await loadFilterViews(); toast('视图已删除'); } catch (e) { toast(e.message || '删除失败', 'error'); }
    });
    chip.append(del);
    D.filterViews.append(chip);
  }
}

async function loadFilterViews() {
  if (!S.roomId) return;
  try {
    const res = await api.get(`/api/filter-views?roomId=${S.roomId}`);
    S.filterViews = res.views || [];
  } catch { S.filterViews = []; }
  renderFilterBar();
}

function renderFilteredMessages(messages, hasMore) {
  D.messages.innerHTML = '';
  S.messages = [];
  S.byId.clear();
  S.lastDay = null;
  for (const m of messages) appendMessageNode(m, false);
  if (hasMore) {
    const btn = el('button', { class: 'load-more', text: '加载更早的筛选结果' });
    btn.addEventListener('click', () => loadFilteredOlder(btn));
    D.messages.prepend(btn);
  }
  scrollToBottom(true);
  if (!messages.length) {
    D.messages.append(el('div', { class: 'empty-state' }, [el('h3', { text: '没有符合条件的消息' })]));
  }
}

async function applyFilters(patch = {}, { silent = false } = {}) {
  if (!S.roomId || S.loadingRoom) return;
  const next = { ...filterState(), ...patch };
  if (next.filter && !FILTER_LABELS[next.filter]) next.filter = null;
  S.filterState = next;
  S.filter = next.filter || null;
  renderFilterBar();
  if (!filterActive()) return openRoomForce(S.roomId);
  try {
    const res = await api.get(`/api/rooms/${S.roomId}/messages?${filterQuery({ limit: 40 })}`);
    if (S.filterState !== next) return;
    S.unreadResume = null;
    renderComposerGate();
    S.around = false;
    renderFilteredMessages(res.messages, res.hasMore);
    if (!silent) toast(`筛选中：${filterSummary()}`);
  } catch (e) { toast(e.message || '筛选失败', 'error'); }
}

async function loadFilteredOlder(btn) {
  const oldest = S.messages.length ? S.messages[0].id : null;
  if (!oldest || btn.disabled) return;
  btn.disabled = true;
  btn.textContent = '加载中…';
  try {
    const res = await api.get(`/api/rooms/${S.roomId}/messages?${filterQuery({ before: oldest, limit: 40 })}`);
    if (!btn.isConnected) return;
    prependHistory(res.messages, btn, res.hasMore);
    btn.textContent = '加载更早的筛选结果';
  } catch (e) { btn.textContent = '加载更早的筛选结果'; toast(e.message || '加载失败', 'error'); }
  finally { btn.disabled = false; }
}

function clearFilter() {
  S.filterState = { filter: null, senderId: null, from: null, to: null };
  S.filter = null;
  S.filterHasMore = false;
  renderFilterBar();
  if (S.roomId) openRoomForce(S.roomId);
}

function reloadCurrentView() {
  if (S.roomId) return openRoomForce(S.roomId);
}

/** 强制重开当前房间（openRoom 遇到同 id 会直接返回） */
async function openRoomForce(roomId) {
  await openRoom(roomId || S.roomId, null, false, true);
}

function openFilterMenu() {
  const st = filterState();
  const typeRow = el('div', { class: 'filter-chips' }, Object.entries(FILTER_LABELS).map(([key, label]) => {
    const btn = el('button', { type: 'button', class: `filter-chip${st.filter === key ? ' active' : ''}`, text: label });
    btn.addEventListener('click', () => {
      st.filter = st.filter === key ? null : key;
      [...typeRow.children].forEach((c) => c.classList.toggle('active', c === btn && st.filter === key));
    });
    return btn;
  }));
  const senderSel = el('select', { class: 'filter-input' });
  senderSel.append(el('option', { value: '', text: '所有人' }));
  for (const m of S.members || []) {
    senderSel.append(el('option', { value: String(m.id), text: m.displayName || m.username, selected: Number(st.senderId) === m.id }));
  }
  const fromInput = el('input', { type: 'datetime-local', class: 'filter-input', value: st.from ? new Date(st.from).toISOString().slice(0, 16) : '' });
  const toInput = el('input', { type: 'datetime-local', class: 'filter-input', value: st.to ? new Date(st.to).toISOString().slice(0, 16) : '' });
  const nameInput = el('input', { type: 'text', class: 'filter-input', placeholder: '视图名字，例如「我发的图片」', maxlength: '24' });

  const readForm = () => {
    const from = fromInput.value ? new Date(fromInput.value).getTime() : null;
    const to = toInput.value ? new Date(toInput.value).getTime() : null;
    return {
      filter: st.filter || null,
      senderId: senderSel.value ? Number(senderSel.value) : null,
      from: Number.isFinite(from) ? from : null,
      to: Number.isFinite(to) ? to : null,
    };
  };

  openModal({
    title: '筛选消息',
    body: [
      el('div', { class: 'filter-section' }, [el('h4', { text: '类型' }), typeRow]),
      el('div', { class: 'filter-section' }, [el('h4', { text: '发送人' }), senderSel]),
      el('div', { class: 'filter-section' }, [el('h4', { text: '时间范围' }), el('div', { class: 'filter-range' }, [fromInput, el('span', { text: '—' }), toInput])]),
      el('div', { class: 'filter-section' }, [el('h4', { text: '保存成视图' }), el('div', { class: 'filter-range' }, [nameInput,
        el('button', {
          type: 'button', class: 'btn small', text: '保存',
          onclick: async () => {
            const name = nameInput.value.trim();
            if (!name) return toast('先起个名字', 'error');
            try {
              await api.post('/api/filter-views', { name, roomId: S.roomId, ...readForm() });
              await loadFilterViews();
              toast('视图已保存');
            } catch (e) { toast(e.message || '保存失败', 'error'); }
          },
        })])]),
      el('p', { class: 'muted small', text: '条件可以叠加：类型 + 发送人 + 时间范围；保存的视图跨设备可见，点筛选条上的视图名就能一键切换。' }),
    ],
    footer: [
      el('button', { type: 'button', class: 'btn', text: '清除', onclick: () => { closeModal(); clearFilter(); } }),
      el('button', { type: 'button', class: 'btn primary', text: '应用', onclick: () => { const form = readForm(); closeModal(); applyFilters(form); } }),
    ],
  });
}

/* ------------------------------- 表情与贴纸 ------------------------------- */

async function openEmojiPanel() {
  if (!S.stickerPacks) {
    try {
      const res = await api.get('/api/stickers');
      S.stickerPacks = res.packs || [];
      S.stickerCanManage = !!res.canManage;
    } catch (e) {
      S.stickerPacks = [];
      toast(e.message || '贴纸加载失败', 'error');
    }
  }
  const tabs = el('div', { class: 'emoji-tabs' });
  const pane = el('div', { class: 'emoji-pane' });
  const showEmoji = () => {
    pane.innerHTML = '';
    const grid = el('div', { class: 'emoji-grid' });
    for (const emoji of EMOJI_SET) {
      grid.append(el('button', {
        text: emoji,
        onclick: () => {
          const input = D.composerInput;
          const start = input.selectionStart || 0;
          const end = input.selectionEnd || 0;
          input.value = input.value.slice(0, start) + emoji + input.value.slice(end);
          input.focus();
          input.selectionStart = input.selectionEnd = start + emoji.length;
          input.dispatchEvent(new Event('input'));
          closeModal();
        },
      }));
    }
    pane.append(grid);
  };
  const showPack = (pack) => {
    pane.innerHTML = '';
    const grid = el('div', { class: 'sticker-grid' });
    for (const st of pack.stickers) {
      const item = el('div', { class: 'sticker-item', title: st.name }, [
        el('img', { src: st.url, alt: st.name, loading: 'lazy' }),
        el('span', { text: st.name }),
      ]);
      item.addEventListener('click', async () => {
        try {
          const res = await api.post(`/api/rooms/${S.roomId}/messages`, { kind: 'sticker', body: st.id });
          if (!S.byId.has(res.message.id)) appendMessageNode(res.message, true);
          scrollToBottom();
          closeModal();
        } catch (e) { toast(e.message || '发送失败', 'error'); }
      });
      if (st.packId === 'custom' && S.stickerCanManage) {
        const del = el('button', { type: 'button', class: 'sticker-del', text: '删除', title: '删除贴纸' });
        del.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          try {
            await api.del(`/api/stickers/${st.id}`);
            S.stickerPacks = null;
            toast('贴纸已删除');
            closeModal();
            openEmojiPanel();
          } catch (e2) { toast(e2.message || '删除失败', 'error'); }
        });
        item.append(del);
      }
      grid.append(item);
    }
    if (pack.id === 'custom' && S.stickerCanManage) {
      grid.append(el('button', {
        type: 'button', class: 'sticker-item sticker-add', text: '＋ 添加贴纸',
        onclick: () => { closeModal(); openStickerUpload(); },
      }));
    }
    pane.append(grid);
  };
  const tabsList = [{ id: 'emoji', name: '表情' }, ...(S.stickerPacks || [])];
  tabsList.forEach((pack, i) => {
    const btn = el('button', { type: 'button', class: `emoji-tab${i === 0 ? ' active' : ''}`, text: pack.name });
    btn.addEventListener('click', () => {
      [...tabs.children].forEach((c) => c.classList.toggle('active', c === btn));
      if (pack.id === 'emoji') showEmoji(); else showPack(pack);
    });
    tabs.append(btn);
  });
  showEmoji();
  openModal({ title: '表情与贴纸', body: [tabs, pane] });
}

function openStickerUpload() {
  const nameInput = el('input', { type: 'text', class: 'filter-input', placeholder: '贴纸名字，最多 24 个字', maxlength: '24' });
  const fileInput = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp' });
  const hint = el('p', { class: 'muted small', text: '只支持 png / jpeg / gif / webp，单张不超过 512KB，会归到「自定义贴纸」包。' });
  openModal({
    title: '添加自定义贴纸',
    body: [
      el('div', { class: 'filter-section' }, [el('h4', { text: '名字' }), nameInput]),
      el('div', { class: 'filter-section' }, [el('h4', { text: '图片' }), fileInput]),
      hint,
    ],
    footer: [
      el('button', { type: 'button', class: 'btn', text: '取消', onclick: () => closeModal() }),
      el('button', {
        type: 'button', class: 'btn primary', text: '上传',
        onclick: async () => {
          const file = fileInput.files && fileInput.files[0];
          if (!file) return toast('先选一张图片', 'error');
          const fd = new FormData();
          fd.append('name', nameInput.value.trim());
          fd.append('file', file);
          try {
            await api.request('POST', '/api/stickers', fd);
            S.stickerPacks = null;
            closeModal();
            toast('贴纸已添加');
            openEmojiPanel();
          } catch (e) { toast(e.message || '上传失败', 'error'); }
        },
      }),
    ],
  });
}

/* ------------------------------ 多选合并转发 ------------------------------ */

function buildMerged(msg) {
  const merged = msg.meta?.merged || { count: 0, items: [] };
  return el('div', {
    class: 'merged-card', title: '查看合并转发的消息',
    onclick: () => openMergedList(msg),
  }, [
    el('div', { class: 'merged-head' }, [
      el('span', { class: 'merged-icon', html: '<svg viewBox="0 0 24 24"><path d="M4 7h9M4 12h9M4 17h6"/><path d="M16 8l4 4-4 4"/></svg>' }),
      el('span', { class: 'merged-title', text: `合并转发的 ${merged.count} 条消息` }),
    ]),
    el('ul', { class: 'merged-preview' }, (merged.items || []).slice(0, 3).map((it) => el('li', { text: `${it.author}：${it.body}` }))),
    merged.count > 3 ? el('div', { class: 'merged-more', text: `还有 ${merged.count - 3} 条` }) : null,
  ].filter(Boolean));
}

function openMergedList(msg) {
  const merged = msg.meta?.merged || { count: 0, items: [] };
  const list = el('div', { class: 'merged-list' }, (merged.items || []).map((it) => el('button', {
    type: 'button', class: 'merged-item',
    onclick: () => {
      closeModal();
      if (Number(it.roomId) === Number(S.roomId)) jumpToMessage(it.messageId);
      else openRoom(Number(it.roomId), it.messageId);
    },
  }, [
    el('div', { class: 'merged-item-head' }, [
      el('strong', { text: it.author }),
      el('span', { class: 'merged-item-room', text: `#${it.roomName}` }),
      el('span', { class: 'merged-item-time', text: it.createdAt ? fmtTs(it.createdAt) : '' }),
    ]),
    el('p', { class: 'merged-item-body', text: it.body }),
  ])));
  openModal({ title: `合并转发的 ${merged.count} 条消息`, body: [list] });
}

/* ------------------------------ 话题串 ------------------------------ */

const THREAD_BRANCH_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4v8a5 5 0 0 0 5 5h8m-4-4 4 4-4 4"/><circle cx="6" cy="4" r="2"/></svg>';
const THREAD_OPEN_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';

function syncDiscussionEntry(msg, node = document.getElementById(`m${msg.id}`)) {
  const content = node?.querySelector('.msg-content');
  if (!content) return;
  let entry = content.querySelector('.discussion-entry');
  const isReply = !!msg.threadRoot;
  const available = !S.room?.secretChat && !msg.deletedAt && !msg.burned && (isReply || msg.threadCount > 0);
  node.classList.toggle('has-discussion-entry', !!available);
  if (!available) { entry?.remove(); return; }
  const rootId = msg.threadRoot || msg.id;
  const count = msg.threadCount || 0;
  const unread = isReply ? 0 : S.threadUnread.get(rootId) || 0;
  const closed = isReply && (msg.threadUnavailable || S.byId.get(rootId)?.deletedAt);
  const text = closed ? '话题原消息已不可用' : isReply ? '来自话题讨论' : `查看讨论 · ${count} 条`;
  if (!entry) {
    entry = el('button', {
      type: 'button', class: 'discussion-entry', 'aria-haspopup': 'dialog',
      onclick: () => openThread(rootId),
    }, [
      el('span', { class: 'discussion-icon', html: THREAD_BRANCH_ICON }),
      el('span', { class: 'discussion-label' }),
      el('span', { class: 'discussion-unread', hidden: true }),
      el('span', { class: 'discussion-chevron', html: THREAD_OPEN_ICON }),
    ]);
    content.append(entry);
  }
  entry.disabled = !!closed;
  if (closed) entry.removeAttribute('aria-haspopup');
  else entry.setAttribute('aria-haspopup', 'dialog');
  entry.querySelector('.discussion-chevron').hidden = !!closed;
  entry.setAttribute('aria-label', isReply && !closed ? '打开这条消息所属的话题讨论' : text + (unread ? `，${unread} 条未读` : ''));
  entry.querySelector('.discussion-label').textContent = text;
  const badge = entry.querySelector('.discussion-unread');
  badge.hidden = !unread;
  badge.textContent = unread ? `${unread > 99 ? '99+' : unread} 未读` : '';
}

function markDiscussionUnavailable(messageId) {
  if (threadOpening?.epoch === S.roomEpoch) {
    if (threadOpening.rootId === messageId) threadOpening.unavailable = true;
    else threadOpening.deleted.add(messageId);
  }
  const panel = S.threadPanel;
  if (panel?.rootId === messageId) {
    panel.setUnavailable();
  } else if (panel) {
    // Tombstone for an older response or a delayed WebSocket event already in flight.
    panel.seen.add(messageId);
    const item = panel.listEl.querySelector(`[data-thread-message-id="${messageId}"]`);
    if (item) {
      const above = item.getBoundingClientRect().bottom <= panel.listEl.getBoundingClientRect().top;
      const previousHeight = panel.listEl.scrollHeight, previousTop = panel.listEl.scrollTop;
      item.remove();
      if (above) panel.listEl.scrollTop = Math.max(0, previousTop + panel.listEl.scrollHeight - previousHeight);
    }
    panel.empty.hidden = !!panel.before || panel.listEl.children.length > 0;
  }
  for (const msg of S.messages) {
    if (msg.threadRoot !== messageId || msg.threadUnavailable) continue;
    msg.threadUnavailable = true;
    syncDiscussionEntry(msg);
  }
}

function applyDiscussionStats(stats) {
  if (!stats?.rootId || !Number.isInteger(stats.count)) return;
  const root = S.byId.get(stats.rootId);
  if (!root) return;
  // Both message:new and thread:new contain the same snapshot. Older cluster events never undo a withdrawal.
  if (Number.isInteger(stats.revision)) {
    if (stats.revision < (root.threadRevision || 0)) return;
    root.threadRevision = stats.revision;
  } else if (stats.count < (root.threadCount || 0)) return;
  if (root.threadCount === stats.count) return;
  root.threadCount = stats.count;
  syncDiscussionEntry(root);
}

function updateDiscussionCount(msg) {
  if (msg.threadRoot) applyDiscussionStats({ rootId: msg.threadRoot, count: msg.threadCount, revision: msg.threadRevision });
}

function setThreadUnread(rootId, unread, revision, isRead = false) {
  if (Number.isInteger(revision)) {
    const previous = S.threadUnreadOrder.get(rootId);
    if (previous && (revision < previous.revision || (revision === previous.revision && previous.isRead && !isRead))) return false;
    S.threadUnreadOrder.set(rootId, { revision, isRead });
  }
  S.threadUnreadRevision += 1;
  if (unread > 0) S.threadUnread.set(rootId, unread);
  else S.threadUnread.delete(rootId);
  const root = S.byId.get(rootId);
  if (root) syncDiscussionEntry(root);
  return true;
}

function applyThreadUnreadSnapshot(snapshot, revision) {
  if (!snapshot || revision !== S.threadUnreadRevision) return;
  const before = S.threadUnread;
  S.threadUnread = new Map(Object.entries(snapshot).map(([id, count]) => [Number(id), count]));
  for (const id of new Set([...before.keys(), ...S.threadUnread.keys()])) {
    if (before.get(id) !== S.threadUnread.get(id) && S.byId.has(id)) syncDiscussionEntry(S.byId.get(id));
  }
}

function buildThreadItem(m, root = false) {
  const user = m.user || { displayName: '某人', username: '某人' };
  const plainText = !m.body || looksEncrypted(m.body) || m.burned || m.deletedAt;
  return el('div', { class: root ? 'thread-root' : 'thread-item', dataset: { threadMessageId: m.id } }, [
    root && el('span', { class: 'thread-context-label', text: '话题原消息' }),
    el('div', { class: 'thread-item-head' }, [
      el('strong', { text: user.displayName || user.username }),
      el('span', { class: 'thread-item-time', text: m.createdAt ? fmtTs(m.createdAt) : '' }),
    ]),
    el('div', { class: 'thread-item-body', ...(plainText
      ? { text: replyExcerpt(m) } : { html: renderMarkdown(m.body, { meName: S.me?.username }) }) }),
  ]);
}

function scrollDiscussionToLatest(panel) {
  panel.listEl.scrollTop = panel.listEl.scrollHeight;
  panel.latest.hidden = true;
}

function appendThreadItem(panel, msg) {
  if (panel.seen.has(msg.id)) return;
  const list = panel.listEl;
  const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 28;
  panel.seen.add(msg.id);
  panel.newestId = Math.max(panel.newestId ?? 0, msg.id);
  panel.empty.hidden = true;
  const later = Number(list.lastElementChild?.dataset.threadMessageId) > msg.id
    ? [...list.children].find(n => Number(n.dataset.threadMessageId) > msg.id) : null;
  const aboveViewport = later && later.getBoundingClientRect().top < list.getBoundingClientRect().top;
  const priorHeight = list.scrollHeight, priorTop = list.scrollTop;
  list.insertBefore(buildThreadItem(msg), later);
  if (atEnd) scrollDiscussionToLatest(panel);
  else {
    if (aboveViewport) list.scrollTop = priorTop + list.scrollHeight - priorHeight;
    panel.latest.hidden = false;
  }
}

async function loadEarlierDiscussion(panel) {
  if (panel.unavailable || !panel.before || panel.earlier.disabled) return;
  const { earlier, listEl: list } = panel;
  earlier.disabled = true;
  earlier.textContent = '正在加载…';
  try {
    const { messages, hasMore } = await api.get(`/api/messages/${panel.rootId}/thread?before=${panel.before}`);
    if (S.threadPanel !== panel || panel.unavailable) return;
    const newItems = messages.filter(msg => !panel.seen.has(msg.id));
    const previousHeight = list.scrollHeight, previousTop = list.scrollTop;
    list.prepend(...newItems.map(msg => buildThreadItem(msg)));
    for (const msg of newItems) panel.seen.add(msg.id);
    list.scrollTop = previousTop + list.scrollHeight - previousHeight;
    panel.before = hasMore && messages.length ? messages[0].id : null;
    panel.empty.hidden = !!panel.before || list.children.length > 0;
    if (!panel.before && document.activeElement === earlier) list.focus({ preventScroll: true });
    earlier.hidden = !panel.before;
  } catch (error) {
    if (S.threadPanel === panel) {
      if (error.status === 404) markDiscussionUnavailable(panel.rootId);
      else toast(error.message, 'error');
    }
  } finally {
    earlier.disabled = false;
    earlier.textContent = '加载更早的讨论';
  }
}

async function recoverOpenDiscussion(socket) {
  const panel = S.threadPanel;
  if (!panel || panel.unavailable || panel.catchupAt === null || panel.catchupController ||
      socket !== S.socket || socket?.status !== 'online') return;
  const controller = new AbortController();
  panel.catchupController = controller;
  panel.syncConnection();
  const current = () => !controller.signal.aborted && panel === S.threadPanel && socket === S.socket &&
    socket.status === 'online' && !panel.unavailable;
  panel.catchupKnown ??= new Set([...panel.listEl.children]
    .map(n => Number(n.dataset.threadMessageId)).filter(Number.isSafeInteger));
  let more = true;
  try {
    for (let page = 0; page < 12 && current() && (more || panel.catchupKnown.size); page++) {
      const batch = [...panel.catchupKnown].slice(0, 100);
      const path = `/api/messages/${panel.rootId}/thread?after=${panel.catchupAt}&known=${batch.join(',')}`;
      const roleRevision = S.channelRoleRevision;
      const data = await api.get(path, { signal: controller.signal });
      if (!current()) return;
      // Older backend during a rolling update: do not treat an unrelated response as a reconciliation.
      if (!Array.isArray(data.missing)) throw new Error('讨论同步不可用');
      applyDiscussionStats({ rootId: panel.rootId, count: data.root.threadCount, revision: data.root.threadRevision });
      if (roleRevision === S.channelRoleRevision && typeof data.canPost === 'boolean') panel.setPostingAllowed(data.canPost);
      for (const id of data.missing) removeMessage(id);
      for (const msg of data.messages) appendThreadItem(panel, msg);
      if (data.messages.length) panel.catchupAt = data.messages.at(-1).id;
      more = data.hasMore && data.messages.length > 0;
      for (const id of batch) panel.catchupKnown.delete(id);
    }
    if (!current() || more || panel.catchupKnown.size) return;
    panel.catchupAt = null;
    panel.catchupKnown = null;
    markDiscussionRead(panel.rootId);
  } catch (error) {
    if (current() && (error.status === 404 || error.status === 403)) removeMessage(panel.rootId);
  } finally {
    if (panel.catchupController === controller) {
      panel.catchupController = null;
      panel.syncConnection();
    }
  }
}

function markDiscussionRead(rootId) {
  setThreadUnread(rootId, 0);
  return api.post(`/api/messages/${rootId}/thread/read`, {}).catch(() => {});
}

const threadDrafts = createThreadDrafts();
const threadSending = new Set();
let threadOpenRevision = 0;
let threadOpening = null;

async function openThread(rootId) {
  if (S.room?.secretChat) return;
  const roomId = S.roomId, epoch = S.roomEpoch, request = ++threadOpenRevision;
  const previousModal = activeModal;
  const roleRevision = S.channelRoleRevision;
  const opening = { rootId, epoch, messages: new Map(), deleted: new Set() };
  threadOpening = opening;
  let data;
  try {
    data = await api.get(`/api/messages/${rootId}/thread`);
  } catch (e) {
    if (epoch === S.roomEpoch && request === threadOpenRevision) {
      if (e.status === 404) {
        markDiscussionUnavailable(rootId);
        toast('话题原消息已不可用', 'error');
      } else toast(e.message, 'error');
    }
    return;
  } finally {
    if (threadOpening === opening) threadOpening = null;
  }
  if (epoch !== S.roomEpoch || request !== threadOpenRevision || activeModal !== previousModal || S.room?.secretChat) return;
  rootId = data.root.id;
  const rootCard = buildThreadItem(data.root, true);
  const list = el('div', { class: 'thread-list', role: 'log', tabindex: '0', 'aria-label': '讨论消息' });
  const empty = el('p', { class: 'thread-empty' });
  const before = data.hasMore ? data.messages[0]?.id : null;
  const earlier = el('button', { type: 'button', class: 'thread-history-button', hidden: !before, text: '加载更早的讨论' });
  const latest = el('button', { type: 'button', class: 'thread-history-button', hidden: true, text: '跳到最新讨论' });
  const draftKey = `${S.me?.id}/${roomId}/${rootId}`;
  const panel = { rootId, listEl: list, empty, seen: new Set(), before, earlier, latest, draftKey,
    newestId: 0, catchupAt: null, catchupKnown: null, catchupController: null };
  earlier.addEventListener('click', () => loadEarlierDiscussion(panel));
  latest.addEventListener('click', () => {
    list.focus({ preventScroll: true });
    scrollDiscussionToLatest(panel);
  });
  list.addEventListener('scroll', () => {
    if (list.scrollHeight - list.scrollTop - list.clientHeight < 28) latest.hidden = true;
  }, { passive: true });
  for (const id of opening.deleted) panel.seen.add(id);
  for (const m of data.messages) opening.messages.set(m.id, m);
  [...opening.messages.values()].sort((a, b) => a.id - b.id).forEach(m => appendThreadItem(panel, m));
  empty.hidden = !!panel.before || list.children.length > 0;
  const syncing = el('p', { class: 'discussion-recovery', role: 'status', hidden: true });
  const retrySync = el('button', {
    type: 'button', class: 'thread-history-button discussion-retry', text: '重新同步讨论', hidden: true,
    onclick: () => recoverOpenDiscussion(S.socket),
  });
  panel.syncConnection = () => {
    const pending = !panel.unavailable && panel.catchupAt !== null;
    syncing.hidden = !pending;
    retrySync.hidden = !pending || !!panel.catchupController || S.socket?.status !== 'online';
    syncing.textContent = panel.catchupController ? '正在同步离线期间的讨论…' :
      S.socket?.status === 'online' ? '讨论尚未同步完成。' : '连接恢复后会同步讨论。';
    panel.syncSend?.();
  };
  const input = el('textarea', {
    rows: '2', class: 'thread-input', id: 'thread-input',
    placeholder: '在话题里发消息…', enterkeyhint: touchComposer() ? 'enter' : 'send',
  });
  if (S.meta?.maxMessageLength > 0) input.maxLength = S.meta.maxMessageLength;
  input.value = threadDrafts.read(draftKey)?.text || '';
  panel.input = input;
  const button = el('button', { type: 'button', class: 'btn primary', text: '发送到讨论' });
  const draftNote = el('p', { class: 'discussion-draft-note', id: 'thread-draft-note', text: '未发送的草稿只保留在此标签页，不会同步到其他设备。' });
  input.setAttribute('aria-describedby', 'thread-draft-note');
  const compose = el('div', { class: 'discussion-compose' }, [
    el('label', { for: 'thread-input', text: '发到这个话题' }), input, draftNote,
  ]);
  const readOnly = el('p', { class: 'discussion-readonly', role: 'status', text: '这是只读频道，只有房主和管理员能参与讨论。' });
  const manualCopy = el('textarea', {
    class: 'thread-input discussion-copy-fallback', rows: '3', readonly: true, hidden: true,
    'aria-label': '自动复制失败，可手动复制这段草稿',
  });
  const copyDraft = el('button', {
    type: 'button', class: 'thread-history-button', text: '复制未发送的草稿', hidden: true,
    onclick: async () => {
      try { await copyText(input.value); toast('已复制草稿'); }
      catch {
        if (S.threadPanel !== panel || !input.value) return;
        manualCopy.value = input.value;
        manualCopy.hidden = false;
        manualCopy.focus({ preventScroll: true });
        manualCopy.select();
        toast('无法自动复制，请手动复制已选文字');
      }
    },
  });
  const closedNotice = el('div', { class: 'discussion-ended', hidden: true }, [
    el('p', { role: 'status', text: '话题原消息已不可用。仍可查看已加载的讨论，但不能继续发言。' }), copyDraft, manualCopy,
  ]);
  let mayPost = false;
  const syncSend = () => {
    const sending = threadSending.has(draftKey);
    button.disabled = !mayPost || sending || panel.catchupAt !== null || !input.value.trim();
    button.textContent = sending ? '发送中…' : '发送到讨论';
    copyDraft.hidden = !panel.unavailable || !input.value;
    if (copyDraft.hidden) { manualCopy.hidden = true; manualCopy.value = ''; }
  };
  panel.syncSend = syncSend;
  panel.setPostingAllowed = allowed => {
    mayPost = allowed = !!allowed && !panel.unavailable;
    empty.textContent = allowed ? '还没有讨论，发一条消息开始。' : '还没有讨论。';
    if (!allowed && (document.activeElement === input || document.activeElement === button)) {
      list.focus({ preventScroll: true });
    }
    compose.hidden = !allowed;
    button.closest('.modal-foot')?.toggleAttribute('hidden', !allowed);
    readOnly.hidden = allowed || panel.unavailable;
    syncSend();
  };
  panel.setUnavailable = () => {
    if (panel.unavailable) return;
    panel.unavailable = true;
    panel.catchupController?.abort();
    panel.catchupController = null;
    panel.catchupAt = null;
    panel.syncConnection();
    panel.before = null;
    if (document.activeElement === earlier) list.focus({ preventScroll: true });
    earlier.hidden = true;
    rootCard.replaceChildren(el('span', { class: 'thread-context-label', text: '话题原消息已不可用' }));
    closedNotice.hidden = false;
    panel.setPostingAllowed(false);
  };
  const send = async () => {
    const original = input.value;
    const text = original.trim();
    if (!mayPost || !text || threadSending.has(draftKey) || panel.catchupAt !== null ||
        S.threadPanel !== panel || S.roomEpoch !== epoch || S.room?.secretChat) return;
    const saved = threadDrafts.read(draftKey);
    const sentDraft = saved?.text === original ? saved : null;
    threadSending.add(draftKey);
    syncSend();
    try {
      const { message } = await api.post(`/api/rooms/${roomId}/messages`, {
        body: text, threadRoot: rootId, replyTo: rootId, preserveDraft: true,
      });
      if (S.roomEpoch === epoch && !S.byId.has(message.id)) onIncoming(message, roomId);
      const cleared = threadDrafts.clearIfCurrent(draftKey, sentDraft);
      const visiblePanel = S.threadPanel;
      if (visiblePanel?.draftKey === draftKey) {
        if (cleared && visiblePanel.input.value === original) visiblePanel.input.value = '';
        appendThreadItem(visiblePanel, message);
        scrollDiscussionToLatest(visiblePanel);
      }
    } catch (e) {
      if (S.threadPanel?.draftKey === draftKey) {
        if (e.code === 'channel_readonly') S.threadPanel.setPostingAllowed(false);
        else if (e.status === 404 && e.code === 'not_found') markDiscussionUnavailable(rootId);
        else toast(e.message, 'error');
      }
    } finally {
      threadSending.delete(draftKey);
      if (S.threadPanel?.draftKey === draftKey) S.threadPanel.syncSend();
    }
  };
  button.addEventListener('click', send);
  input.addEventListener('input', () => {
    if (mayPost && S.threadPanel === panel && !S.room?.secretChat) threadDrafts.write(draftKey, input.value);
    syncSend();
  });
  input.addEventListener('keydown', ev => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.altKey && !ev.isComposing && ev.keyCode !== 229 &&
        (ev.ctrlKey || ev.metaKey || !touchComposer())) {
      ev.preventDefault();
      send();
    }
  });
  syncSend();
  openModal({
    title: '话题讨论', modalClass: 'discussion-modal', focusClose: touchComposer(),
    body: [
      rootCard,
      el('div', { class: 'discussion-section' }, [
        el('h4', { text: '讨论消息' }), syncing, retrySync, earlier, empty, list, latest,
      ]),
      readOnly, closedNotice,
    ],
    footer: [compose, button],
    onClose: () => { panel.catchupController?.abort(); S.threadPanel = null; },
  });
  S.threadPanel = panel;
  if (S.socket?.status !== 'online') {
    panel.catchupAt = panel.newestId;
    panel.syncConnection();
  }
  if (opening.unavailable || S.byId.get(rootId)?.deletedAt) {
    panel.setUnavailable();
  } else {
    panel.setPostingAllowed(roleRevision === S.channelRoleRevision && typeof data.canPost === 'boolean'
      ? data.canPost : viewerMayPost());
    markDiscussionRead(rootId);
  }
  scrollDiscussionToLatest(panel);
}

/* 房间话题列表（未读角标） */
let threadsModalOpen = false;
let threadsBodyEl = null;
let threadListRevision = 0;

async function openThreadsModal() {
  if (S.room?.secretChat) return;
  threadsModalOpen = true;
  const { bodyEl } = openModal({
    title: '话题列表', wide: true,
    body: [el('p', { class: 'hint', text: '加载中…' })],
    onClose: () => { threadsModalOpen = false; threadsBodyEl = null; },
  });
  threadsBodyEl = bodyEl;
  await refreshThreadsList();
}

async function refreshThreadsList() {
  const body = threadsBodyEl, roomId = S.roomId;
  if (!body) return;
  const revision = ++threadListRevision;
  const current = () => body === threadsBodyEl && roomId === S.roomId && revision === threadListRevision;
  let data;
  try { data = await api.get(`/api/rooms/${roomId}/threads`); }
  catch (e) { if (current()) body.replaceChildren(el('p', { class: 'hint', text: e.message })); return; }
  if (!current()) return;
  body.replaceChildren();
  const list = data.threads || [];
  if (!list.length) { threadsBodyEl.append(el('p', { class: 'hint', text: '这个房间还没有话题。' })); return; }
  for (const t of list) {
    const unread = t.unread || 0;
    threadsBodyEl.append(el('button', {
      type: 'button', class: 'search-hit thread-row',
      onclick: () => { closeModal(); openThread(t.root.id); },
    }, [
      el('div', { class: 'meta' }, [
        el('strong', { text: t.root.user?.displayName || t.root.user?.username || '某人' }),
        el('span', { class: 'thread-item-time', text: t.lastReply ? fmtTs(t.lastReply.createdAt) : '' }),
        unread > 0 ? el('span', { class: 'badge', text: unread > 99 ? '99+' : String(unread) }) : null,
      ]),
      el('p', { class: 'thread-item-body', text: replyExcerpt(t.root).slice(0, 120) }),
      el('p', { class: 'thread-row-sub', text: `查看讨论 · ${t.replyCount} 条` }),
    ]));
  }
}

const CALL_REASON_LABEL = { ended: '已结束', rejected: '已拒接', cancelled: '已取消', missed: '未接' };
function fmtCallDuration(sec) {
  sec = Math.max(0, Number(sec) || 0);
  return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
}

async function openCallLogModal() {
  let data;
  try { data = await api.get(`/api/rooms/${S.roomId}/calls`); }
  catch (e) { return openModal({ title: '通话记录', body: [el('p', { class: 'hint', text: e.message })] }); }
  const list = el('div', { class: 'call-log-list' });
  const calls = data.calls || [];
  if (!calls.length) {
    list.append(el('p', { class: 'hint', text: '这里还没有通话记录。' }));
  }
  for (const log of calls) {
    const parts = log.participants || [];
    const names = parts.map((p) => p.user?.displayName || p.user?.username || '某人').join('、');
    const item = el('div', {
      class: 'call-log-row',
      onclick: () => {
        closeModal();
        if (S.room?.isDm) {
          const peer = parts.find((p) => p.user && p.user.id !== S.me.id)?.user || S.room.peer;
          if (peer) startCallWith(peer, log.kind === 'video' ? 'video' : 'audio');
        } else {
          ensureCallManager().joinRoom(S.roomId, { media: log.kind === 'video' ? 'video' : 'audio' });
        }
      },
    }, [
      el('div', { class: 'meta' }, [
        el('strong', { text: names || '通话' }),
        el('span', { class: 'thread-item-time', text: fmtTs(log.startedAt) }),
      ]),
      el('div', { class: 'call-log-sub' }, [
        el('span', { class: `call-log-reason ${log.endReason}`, text: CALL_REASON_LABEL[log.endReason] || '通话' }),
        el('span', { class: 'call-log-kind', text: log.kind === 'video' ? '视频' : '语音' }),
        log.endReason === 'ended' ? el('span', { class: 'call-log-duration', text: fmtCallDuration(log.duration) }) : null,
      ]),
    ]);
    list.append(item);
  }
  openModal({ title: '通话记录', body: [list] });
}

function renderMergeBar() {
  let bar = document.getElementById('merge-bar');
  if (!S.selectMode) { if (bar) bar.remove(); return; }
  if (!bar) {
    bar = el('div', { class: 'merge-bar', id: 'merge-bar' });
    D.composer.parentElement.insertBefore(bar, D.composer);
  }
  bar.innerHTML = '';
  bar.append(
    el('span', { class: 'merge-count', text: `已选 ${S.selected.size} 条` }),
    el('button', {
      type: 'button', class: 'btn small primary', text: '合并转发',
      onclick: () => {
        if (!S.selected.size) return toast('先勾选消息', 'error');
        openMergeTargets([...S.selected]);
      },
    }),
    el('button', { type: 'button', class: 'btn small', text: '取消', onclick: () => toggleSelectMode(false) }),
  );
}

function rerenderMessages() {
  const msgs = [...S.messages];
  const scrollTop = D.messages.scrollTop;
  const intro = D.messages.querySelector('.room-intro');
  const more = D.messages.querySelector('.load-more');
  D.messages.replaceChildren();
  if (more || intro) D.messages.append(more || intro);
  S.messages = [];
  S.byId.clear();
  S.lastDay = null;
  for (const m of msgs) appendMessageNode(m, false);
  D.messages.scrollTop = scrollTop;
}

function toggleSelectMode(on) {
  S.selectMode = typeof on === 'boolean' ? on : !S.selectMode;
  S.selected.clear();
  renderMergeBar();
  rerenderMessages();
}

function selectedToggle(id, on) {
  if (on) S.selected.add(id); else S.selected.delete(id);
  renderMergeBar();
}

async function openMergeTargets(ids) {
  const targets = [...S.rooms, ...S.dms].filter((r) => !r.archived && !r.secretChat);
  const others = (S.members || []).filter((m) => !S.me || m.id !== S.me.id);
  const send = async (payload) => {
    try {
      const res = await api.post('/api/messages/forward', { messageIds: ids, ...payload });
      toast(`已合并转发 ${ids.length} 条`);
      closeModal();
      S.selectMode = false;
      S.selected.clear();
      renderMergeBar();
      if (payload.roomId && Number(res.roomId) !== Number(S.roomId)) openRoom(Number(res.roomId), res.message?.id || null);
      else openRoomForce(S.roomId);
    } catch (e) { toast(e.message || '转发失败', 'error'); }
  };
  const make = (list, kind) => el('div', { class: 'forward-list' }, list.length
    ? list.map((x) => el('button', {
      type: 'button', class: 'forward-target',
      onclick: () => send(kind === 'room' ? { roomId: x.id } : { userId: x.id }),
    }, [
      el('span', { class: 'forward-target-name', text: kind === 'room' ? `${x.isDm ? '私信 · ' : '#'}${x.name}` : (x.displayName || x.username) }),
      el('span', { class: 'forward-target-kind', text: kind === 'room' ? '房间' : '发私信' }),
    ]))
    : [el('p', { class: 'muted', text: kind === 'room' ? '没有可转发的房间' : '房间里还没有别的成员' })]);
  openModal({
    title: `合并转发 ${ids.length} 条消息`,
    body: [
      el('div', { class: 'forward-section' }, [el('h4', { text: '转发到房间' }), make(targets, 'room')]),
      el('div', { class: 'forward-section' }, [el('h4', { text: '转发给成员' }), make(others, 'user')]),
    ],
  });
}

/* --------------------------------- 语音 --------------------------------- */

const REC = { active: false, mr: null, chunks: [], peaks: [], startedAt: 0, timer: 0, stream: null, cancelled: false, bar: null };

function recBar() {
  if (REC.bar) return REC.bar;
  const bar = el('div', { class: 'voice-rec', hidden: true }, [
    el('span', { class: 'voice-rec-dot' }),
    el('span', { class: 'voice-rec-time', text: '0.0s' }),
    el('span', { class: 'voice-rec-tip', text: '松开发送 · 上滑取消' }),
    el('button', { type: 'button', class: 'btn small voice-rec-stop', text: '完成' }),
    el('button', { type: 'button', class: 'btn small voice-rec-cancel', html: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>', 'aria-label': '取消录音' }),
  ]);
  D.composer.append(bar);
  bar.querySelector('.voice-rec-stop').addEventListener('click', () => stopVoice(false));
  bar.querySelector('.voice-rec-cancel').addEventListener('click', () => stopVoice(true));
  let dragY = 0;
  bar.addEventListener('pointerdown', (ev) => { dragY = ev.clientY; });
  bar.addEventListener('pointermove', (ev) => { if (dragY && ev.clientY - dragY < -40) stopVoice(true); });
  bar.addEventListener('pointerup', () => { dragY = 0; });
  bar.addEventListener('pointercancel', () => { dragY = 0; });
  REC.bar = bar;
  return bar;
}

async function startVoice() {
  if (REC.active || REC.pending || S.uploadAbort || !S.roomId) return;
  const { roomId, roomEpoch, replyTo } = S;
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    return toast('这个浏览器不支持录音', 'error');
  }
  try {
    REC.pending = true;
    REC.cancelled = false;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (REC.cancelled || S.roomEpoch !== roomEpoch || S.roomId !== roomId) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    REC.stream = stream;
    REC.chunks = [];
    REC.peaks = [];
    REC.cancelled = false;
    REC.startedAt = Date.now();
    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : '';
    REC.mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const ctx = window.AudioContext ? new window.AudioContext() : null;
    let analyser = null;
    if (ctx) {
      const srcNode = ctx.createMediaStreamSource(stream);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      srcNode.connect(analyser);
    }
    REC.mr.addEventListener('dataavailable', (ev) => { if (ev.data && ev.data.size) REC.chunks.push(ev.data); });
    REC.mr.addEventListener('stop', () => {
      ctx?.close().catch(() => {});
      finishVoice(roomId, roomEpoch, replyTo);
    });
    REC.mr.start();
    REC.active = true;
    const bar = recBar();
    bar.hidden = false;
    bar.classList.remove('cancelled');
    const tick = () => {
      const ms = Date.now() - REC.startedAt;
      bar.querySelector('.voice-rec-time').textContent = `${(ms / 1000).toFixed(1)}s`;
      if (analyser) {
        const buf = new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (const v of buf) sum += Math.abs(v - 128);
        REC.peaks.push(Math.min(1, (sum / buf.length) / 40));
      }
      if (S.meta?.voiceMaxMs && ms >= S.meta.voiceMaxMs) { toast('到时长上限了，自动发送'); stopVoice(false); }
    };
    tick();
    REC.timer = setInterval(tick, 100);
  } catch (e) {
    toast(e.name === 'NotAllowedError' ? '没有麦克风权限' : `录音失败：${e.message}`, 'error');
    releaseVoice();
  } finally { REC.pending = false; }
}

function releaseVoice() {
  if (REC.timer) clearInterval(REC.timer);
  REC.timer = 0;
  if (REC.stream) { REC.stream.getTracks().forEach((t) => t.stop()); REC.stream = null; }
  REC.active = false;
}

function stopVoice(cancel = false) {
  if (REC.pending) REC.cancelled = true;
  if (!REC.active || !REC.mr) return;
  REC.cancelled = cancel;
  const bar = recBar();
  if (cancel) bar.classList.add('cancelled');
  try { REC.mr.stop(); } catch { /* ignore */ }
}

async function finishVoice(roomId, roomEpoch, replyTo) {
  const durationMs = Date.now() - REC.startedAt;
  const cancel = REC.cancelled;
  const peaks = REC.peaks.slice(-32).map((p) => Math.round(p * 100) / 100);
  releaseVoice();
  if (REC.bar) { REC.bar.hidden = true; }

  if (cancel) { REC.mr = null; return toast('已取消录音'); }
  if (durationMs < 300) { REC.mr = null; return toast('太短了，按住多说一会儿', 'error'); }
  const max = Number(S.meta?.voiceMaxMs || 120000);
  if (durationMs > max) { REC.mr = null; return toast('语音超出时长上限', 'error'); }
  const blob = new Blob(REC.chunks, { type: REC.mr?.mimeType || 'audio/webm' });
  REC.mr = null;
  if (blob.size > (Number(S.meta?.maxUpload) || 25 * 1024 * 1024)) return toast('语音文件太大', 'error');
  const file = new File([blob], `voice-${Date.now()}.webm`, { type: blob.type || 'audio/webm' });
  const controller = new AbortController();
  S.uploadAbort = controller;
  D.uploadProgress.hidden = false;
  const bar = D.uploadProgress.querySelector('.bar');
  const label = D.uploadProgress.querySelector('span');
  label.textContent = `上传语音 ${(durationMs / 1000).toFixed(1)}s`;
  try {
    const att = await uploadFile(file, {
      signal: controller.signal,
      onProgress: (ratio, extra = {}) => {
        if (bar) bar.style.setProperty('--progress', `${Math.round(ratio * 100)}%`);
        label.textContent = `${extra.phase === 'merging' ? '合并分片' : '上传语音'} ${Math.round(ratio * 100)}%`;
      },
    });
    if (controller.signal.aborted || S.roomEpoch !== roomEpoch || roomId !== S.roomId) return;
    $('#upload-cancel').disabled = true;
    const res = await api.post('/api/rooms/' + roomId + '/messages', {
      body: '',
      kind: 'voice',
      attachmentId: att.id,
      replyTo: replyTo?.id, preserveDraft: true,
      meta: { durationMs, peaks },
    });
    if (S.roomEpoch !== roomEpoch || roomId !== S.roomId) return;
    if (replyTo && replyTo === S.replyTo) { S.replyTo = null; D.replyPreview.hidden = true; }
    if (!S.byId.has(res.message.id) && matchesFilter(res.message)) appendMessageNode(res.message, true);
    scrollToBottom();
    toast('语音已发送');
  } catch (e) {
    if (e.name !== 'AbortError') toast(e.message || '语音发送失败', 'error');
  } finally {
    S.uploadAbort = null;
    $('#upload-cancel').disabled = false;
    D.uploadProgress.hidden = true;
    if (bar) bar.style.removeProperty('--progress');
  }
}

function handleFromHash(hash) {
  if (!hash.startsWith('#/@')) return '';
  try {
    const name=decodeURIComponent(hash.slice(3));
    return /^[a-zA-Z0-9_\u4e00-\u9fa5-]{3,24}$/.test(name) ? name : '';
  } catch { return ''; }
}

function profileLink(user) {
  return location.origin + '/#/@' + encodeURIComponent(user.username);
}

async function openHandle(name) {
  if (!S.me) return;
  const loading=el('p',{class:'hint',role:'status',text:'正在查找 @'+name+'…'});
  const view=openModal({title:'个人名片',body:[loading]});
  try {
    const {users}=await api.get('/api/directory?handle='+encodeURIComponent(name));
    if (!view.modal.isConnected) return;
    if (!users.length) { loading.textContent='找不到这个用户名，链接可能已失效。'; return; }
    openProfileModal(users[0]);
  } catch {
    if (!view.modal.isConnected) return;
    loading.textContent='暂时无法打开名片';
    view.bodyEl.append(el('button',{class:'btn',text:'重试',onclick:()=>openHandle(name)}));
  }
}

function identityActions(member) {
  const copy = (text,label) => async () => {
    try { await copyText(text); toast(label+'已复制','success'); }
    catch { toast('复制失败，请检查剪贴板权限','error'); }
  };
  return el('div',{class:'identity-actions'},[
    el('button',{class:'copy-handle',title:'复制用户名','aria-label':'复制用户名 @'+member.username,
      onclick:copy('@'+member.username,'用户名')},[
      el('span',{text:'@'+member.username}),
      el('span',{html:'<svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="13" rx="3"/><path d="M15 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v10a1 1 0 0 0 1 1h1"/></svg>'}),
    ]),
    el('button',{class:'copy-profile',text:'复制名片链接',onclick:copy(profileLink(member),'名片链接')}),
  ]);
}

function openProfileModal(member) {
  const presenceMap = { online: '在线', away: '离开', busy: '忙碌', offline: '离线' };
  const presence = S.online.has(member.id) ? S.presence.get(member.id) || 'online' : 'offline';
  const meta = presenceMetaOf(member.id);
  const lastSeen = meta.lastSeenAt;
  const knownPresence = !meta.hidden && (S.online.has(member.id) || lastSeen);
  const head = el('div', { class: 'profile-head' }, [
    avatarEl(member, 'lg'),
    el('div', { class: 'profile-head__text' }, [
      el('strong', { text: member.displayName }),
      knownPresence ? el('span', { text: presence === 'offline' && lastSeen ? '最后上线 '+relativeTime(lastSeen) : presenceMap[presence] }) : null,
      member.statusText ? el('span', { text: member.statusText }) : null,
    ]),
  ]);

  const infoItems = [];
  if (member.bio) infoItems.push(el('div', { class: 'setting-row' }, [
    el('div', { class: 'setting-row__text' }, [el('strong', { text: '简介' }), el('span', { text: member.bio })])
  ]));
  infoItems.push(el('div', { class: 'setting-row' }, [
    el('div', { class: 'setting-row__text' }, [el('strong', { text: member.joinedAt ? '加入时间' : '注册时间' }), el('span', { text: relativeTime(member.joinedAt || member.createdAt) })])
  ]));

  const contextRoom = S.roomId;
  const shared = el('div', { class:'profile-list', 'aria-live':'polite' });
  const media = el('div', { class:'profile-list' });
  async function showShared() {
    shared.replaceChildren(el('p', { class:'hint', text:'正在查找共同房间…' }));
    try {
      const { sharedRooms } = await api.get('/api/users/' + member.id);
      if (!shared.isConnected) return;
      shared.replaceChildren();
      if (!sharedRooms.length) shared.append(el('p', { class:'hint', text:'暂无共同房间' }));
      for (const room of sharedRooms) {
        shared.append(el('button', { class:'contact-row group-link', onclick:() => {
          view.close(); openRoom(room.id);
        } }, [menuIcon('members'), el('strong', { class:'contact-label', text:room.name }),
          el('span', { text:room.id === S.roomId ? '当前房间' : '进入 ›' })]));
      }
    } catch (e) {
      shared.replaceChildren(el('p', { class:'hint', text:e.message }),
        el('button', { class:'btn', text:'重试', onclick:showShared }));
    }
  }
  function showMedia() {
    const pictures = () => contextRoom !== S.roomId ? [] : roomImages().filter(({owner}) =>
      (owner.userId ?? owner.user?.id) === member.id);
    const images = pictures();
    media.replaceChildren(el('p', { class:'hint', text:images.length ?
      `当前会话已加载的图片 · ${images.length} 张` : '当前会话已加载的消息中没有该成员发过的图片。' }));
    const gallery = el('div', { class:'profile-gallery' });
    for (const image of images) {
      gallery.append(el('button', { type:'button', onclick:() => {
        const current = pictures();
        const index = current.findIndex(item => item.id === image.id && item.owner.id === image.owner.id);
        if (index < 0) { showMedia(); return; }
        viewImages(current, index, openModal);
      } }, [el('img', { src:image.thumbUrl || image.url, loading:'lazy', alt:image.filename || '查看图片' })]));
    }
    if (!S.room?.secretChat && S.room?.joined && contextRoom === S.roomId) {
      media.append(el('button',{class:'btn',text:'查看此成员全部图片',onclick:()=>openHistory({kind:'image',sender:member.id})}));
    }
    media.append(gallery);
  }

  const tabs = el('div', { class: 'profile-tabs' });
  const paneWrap = el('div', { class: 'profile-panes' });
  const tabDefs = [
    { id: 'info', label: '信息', node: el('div', { class: 'profile-list' }, infoItems) },
    { id:'shared', label:'共同房间', node:shared, load:showShared },
    { id:'media', label:'图片', node:media, load:showMedia },
  ];
  tabDefs.forEach((t, i) => {
    const b = el('button', { class: i === 0 ? 'active' : '', onclick: () => {
      [...tabs.children].forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      for (const n of paneWrap.children) n.hidden = n !== t.node;
      t.load?.();
    } }, [el('span', { text: t.label })]);
    t.node.hidden = i !== 0;
    tabs.append(b);
    paneWrap.append(t.node);
  });

  const body = [head, tabs, paneWrap];
  if (!member.isGuest && member.username) body.splice(1,0,identityActions(member));

  const footer = [];
  if (member.id !== S.me.id) {
    footer.push(el('button', {
      class: 'btn primary', text: '发私信',
      onclick: async () => {
        try {
          const r = await api.post(`/api/dm/${member.id}`);
          closeModal();
          upsertRoom(r.room);
          openRoom(r.room.id);
        } catch (e) { toast(e.message, 'error'); }
      },
    }));
    footer.push(el('button', {
      class: 'btn', text: '语音通话',
      onclick: () => { closeModal(); startCallWith(member, 'audio'); },
    }));
    footer.push(el('button', {
      class: 'btn', text: '视频通话',
      onclick: () => { closeModal(); startCallWith(member, 'video'); },
    }));
  }
  if (member.roomRole && S.room && (S.room.kind === 'channel' || isFriendGroup(S.room)) && S.room.ownerId === S.me.id
    && member.id !== S.me.id && member.roomRole !== 'owner') {
    const isMod = member.roomRole === 'moderator';
    const group = isFriendGroup(S.room);
    const changeMember = async (event, operation, payload) => {
      const btn = event.currentTarget;
      btn.disabled = true;
      try {
        const endpoint = `/api/rooms/${contextRoom}/members/${member.id}/`;
        await api.post(endpoint + operation, payload);
        if (view.modal.isConnected) view.close();
        if (contextRoom !== S.roomId) return;
        const detail = await api.get('/api/rooms/' + contextRoom);
        if (contextRoom !== S.roomId) return;
        S.members = detail.members;
        renderMembers(); renderTopbar();
        toast(operation === 'kick' ? '已移出群聊' : '已更新管理员', 'success');
      } catch (e) { toast(e.message, 'error'); }
      finally { btn.disabled = false; }
    };
    footer.push(el('button', {
      class:'btn', text:isMod ? '移除管理员' : '设为管理员',
      onclick:event => changeMember(event, 'role', { role:isMod ? 'member' : 'moderator' }),
    }));
    if (group) footer.push(el('button', {
      class:'btn danger', text:'移出群聊', onclick:event => {
        if (confirm(`确定将「${member.displayName}」移出群聊？`)) void changeMember(event, 'kick');
      },
    }));
  }
  const relation = el('div', { class:'profile-relation' });
  const showRelation = member.id !== S.me.id && !member.isBot;
  if (showRelation) body.splice(body.indexOf(tabs), 0, relation);
  const view = openModal({ title:member.id===S.me.id?'我的名片':'成员资料', body, footer:footer.length ? footer : null,
    modalClass:'member-profile', onClose:() => { repaintFriends = null; } });
  if (!showRelation) return;
  let pending = false;
  repaintFriends = () => {
    const state = friendContacts.find(c => c.user.id === member.id)?.status;
    const labels = { friend:'已是好友', incoming:'对方想加你为好友', outgoing:'已发送好友申请' };
    const button = (text, method, suffix) => el('button', { class:'btn', text, disabled:pending, onclick:async () => {
      pending = true;
      repaintFriends();
      try {
        await api[method]('/api/friends/' + member.id + suffix);
        if (!await refreshFriends()) toast('已提交，请稍后刷新好友列表');
      } catch (e) { toast(e.message, 'error'); }
      finally { pending = false; if (view.modal.isConnected) repaintFriends(); }
    } });
    relation.replaceChildren(el('span', { text:labels[state] || '还不是好友' }));
    if (state === 'friend') relation.append(
      el('button',{class:'btn',text:'好友设置',onclick:()=>openFriendPreferences(member,()=>openProfileModal(member))}),
      el('button', { class:'btn', text:'一起建群', onclick:() => openGroupPicker(null, member.id) }));
    else if (state === 'incoming') relation.append(button('同意','post','/accept'),button('拒绝','del',''));
    else if (state === 'outgoing') relation.append(button('撤回申请','del',''));
    else relation.append(button('加好友','post','/request'));
  };
  repaintFriends();
  void refreshFriends();
}

async function openPinsModal() {
  const { bodyEl } = openModal({ title: '置顶消息', wide: true, body: [el('p', { class: 'hint', text: '加载中…' })] });
  try {
    const r = await api.get(`/api/rooms/${S.roomId}/pins`);
    bodyEl.innerHTML = '';
    if (!r.pins.length) { bodyEl.append(el('p', { class: 'hint', text: '还没有置顶消息。' })); return; }
    for (const m of r.pins) {
      bodyEl.append(el('div', {
        class: 'search-hit',
        style: { cursor: 'pointer' },
        onclick: () => { closeModal(); jumpToMessage(m.id); },
      }, [
        el('div', { class: 'meta' }, [el('span', { text: m.user ? m.user.displayName : '系统' }), el('span', { text: fullTime(m.createdAt) })]),
        el('p', { text: m.body.slice(0, 200) }),
      ]));
    }
  } catch (e) {
    bodyEl.innerHTML = '';
    bodyEl.append(el('p', { class: 'hint', text: e.message }));
  }
}

function promptJoinRoom(roomId) {
  const input = el('input', { type: 'password', placeholder: '房间密码' });
  const { close } = openModal({
    title: '加入私密房间',
    body: [el('label', { class: 'field' }, [el('span', { text: '密码' }), input])],
    footer: [
      el('button', { class: 'btn ghost', text: '取消', onclick: () => closeModal() }),
      el('button', {
        class: 'btn primary', text: '加入',
        onclick: async () => {
          try {
            const r = await api.post(`/api/rooms/${roomId}/join`, { password: input.value });
            upsertRoom(r.room);
            close();
            openRoomForce(roomId);
          } catch (e) { toast(e.message, 'error'); }
        },
      }),
    ],
  });
}


/* 线性图标：和界面其它 svg 同一线宽，不再用 emoji 混排 */
const MENU_ICONS = {
  broadcast:'<path d="M4 10h4l12-5v14l-12-5H4zM8 14l2 6H6l-1-6"/>',
  star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.6l6.2-.9z"/>',
  settings: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-2a6 6 0 0 1 6-5h4a6 6 0 0 1 6 5v2"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  pin: '<path d="M9 4h6l-1 6 3 3v2H7v-2l3-3-1-6Z"/><path d="M12 15v5"/>',
  bell: '<path d="M18 9a6 6 0 1 0-12 0c0 5-2 6-2 6h16s-2-1-2-6"/><path d="M10.5 20a2 2 0 0 0 3 0"/>',
  bellOff: '<path d="M18 9a6 6 0 0 0-9.3-5"/><path d="M6 9c0 5-2 6-2 6h13"/><path d="M10.5 20a2 2 0 0 0 3 0"/><path d="m3 3 18 18"/>',
  download: '<path d="M12 4v11"/><path d="m7 11 5 5 5-5"/><path d="M5 20h14"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3.5 2"/>',
  edit: '<path d="M4 20h4L20 8l-4-4L4 16v4Z"/><path d="m14 6 4 4"/>',
  ticket: '<path d="M4 8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v1a2 2 0 0 0 0 6v1a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-1a2 2 0 0 0 0-6V8Z"/><path d="M12 6v12"/>',
  archive: '<path d="M4 8h16"/><path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8"/><path d="M9 12h6"/><path d="M4 5h16v3H4z"/>',
  exit: '<path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4"/><path d="M10 8 6 12l4 4"/><path d="M6 12h10"/>',
  phone: '<path d="M21 16.9v2.6a1.8 1.8 0 0 1-2 1.8 17.6 17.6 0 0 1-7.7-2.7 17.3 17.3 0 0 1-5.3-5.3A17.6 17.6 0 0 1 3.3 5.6 1.8 1.8 0 0 1 5.1 3.6h2.6a1.8 1.8 0 0 1 1.8 1.5c.1.9.3 1.7.6 2.5a1.8 1.8 0 0 1-.4 1.9L8.5 10.7a14.4 14.4 0 0 0 5.4 5.4l1.2-1.2a1.8 1.8 0 0 1 1.9-.4c.8.3 1.6.5 2.5.6a1.8 1.8 0 0 1 1.5 1.8Z"/>',
  video: '<rect x="3" y="6.5" width="12.5" height="11" rx="2.5"/><path d="m15.5 10.5 5.5-3v9l-5.5-3z"/>',
  trash: '<path d="M4 7h16"/><path d="M9 7V5h6v2"/><path d="M6 7v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7"/><path d="M10 11v5M14 11v5"/>',
  thread: '<path d="M6 3v5a3 3 0 0 0 3 3h6"/><path d="M18 3v5a3 3 0 0 1-3 3H9"/><path d="M12 14v7"/><circle cx="12" cy="21" r="1.6"/>',
  members: '<path d="M17 20v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9.5" cy="7" r="4"/><path d="M22 20v-2a4 4 0 0 0-3-3.9"/><path d="M16 3.1a4 4 0 0 1 0 7.8"/>',
  shield: '<path d="M12 3 5 6v5c0 4.5 3 7.5 7 9 4-1.5 7-4.5 7-9V6Z"/><path d="m9 12 2 2 4-4"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-2.6-6.3"/><path d="M21 4v5h-5"/>',
};
const LOCK_SVG = '<svg viewBox="0 0 24 24"><rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>';
function menuIcon(name) {
  const path = MENU_ICONS[name] || MENU_ICONS.file;
  return el('span', { class: 'menu-icon', html: `<svg viewBox="0 0 24 24">${path}</svg>` });
}

function menuRow(icon, label, desc, onClick, danger = false) {
  const row = el('button', { class: `menu-row${danger ? ' danger' : ''}`, type: 'button' }, [
    menuIcon(icon),
    el('span', { class: 'menu-text' }, [
      el('strong', { text: label }),
      desc ? el('small', { text: desc }) : null,
    ]),
  ]);
  row.addEventListener('click', onClick);
  return row;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function downloadRoomExport(format) {
  try {
    const res = await api.get(`/api/rooms/${S.room.id}/export?format=${format}`, { raw: true });
    if (!res.ok) throw new Error('导出失败');
    const blob = await res.blob();
    const ext = format === 'json' ? 'json' : 'md';
    const safe = String(S.room.name).replace(/[\\/:*?"<>|]/g, '_');
    downloadBlob(blob, `${safe}-${new Date().toISOString().slice(0, 10)}.${ext}`);
    toast('已开始下载导出文件');
  } catch (e) {
    toast(e.message || '导出失败');
  }
}

async function applyMute(mode, room, view) {
  if (S.roomId !== room.id) return;
  try {
    const res = await api.put(`/api/rooms/${room.id}/mute`, { mode });
    const target = allChats().find(r=>r.id===room.id);
    if (target) target.muted = !!res.muted;
    if (S.roomId === room.id) {
      S.room.muted = !!res.muted;
      renderComposerGate();
    }
    renderRoomList();
    if (!view.modal.isConnected) return;
    view.close();
    toast(res.muted ? '已静音' : '已取消静音');
  } catch (e) {
    if (view.modal.isConnected) toast(e.message, 'error');
  }
}

function openMuteMenu() {
  const room = S.room;
  if (!room) return;
  const rows = [
    menuRow('clock', '1 小时', '1 小时后自动恢复', () => applyMute('1h',room,view)),
    menuRow('clock', '8 小时', '8 小时后自动恢复', () => applyMute('8h',room,view)),
    menuRow('clock', '1 天', '1 天后自动恢复', () => applyMute('24h',room,view)),
    menuRow('bellOff', '永久静音', '不主动恢复，直到手动取消', () => applyMute('forever',room,view)),
  ];
  if (room.muted) rows.push(menuRow('bell', '取消静音', '恢复通知提醒', () => applyMute('off',room,view)));
  const view = openModal({
    title: room.muted ? '静音设置' : '静音通知',
    body: [el('div', { class: 'menu-list' }, rows)],
    footer: [el('button', { class: 'btn ghost', text: '关闭', onclick: closeModal })],
  });
}

function inviteFromHash(hash) {
  return /^#\/join\/([a-z0-9]{12})\/?$/.exec(hash)?.[1] || '';
}

async function openInviteLink(code) {
  if (!S.me) {
    $('#auth-invite-hint').hidden = false;
    return;
  }
  const accountId = S.me.id;
  const path = '/api/invites/' + code;
  const name = el('strong', { class: 'invite-room-name' });
  const status = el('p', { class: 'hint', role: 'status', text: '正在检查邀请链接…' });
  const accept = el('button', { type: 'button', class: 'btn primary invite-accept', disabled: true, hidden: true });
  let entering = false;
  const view = openModal({
    title: '加入邀请', modalClass: 'invite-join-modal', body: [name, status],
    footer: [el('button', { type: 'button', class: 'btn ghost', text: '关闭', onclick: () => view.close() }), accept],
    onClose: () => {
      if (inviteFromHash(location.hash) !== code) return;
      const current = S.roomId;
      history.replaceState(null, '', '/#' + (current ? '/room/' + current : '/'));
      if (!entering && !current && !isMobile() && initialRoomId()) void openRoom(initialRoomId(), null, false);
    },
  });
  const isCurrent = () => view.modal.isConnected && S.me?.id === accountId && inviteFromHash(location.hash) === code;
  try {
    const invite = await api.get(path);
    if (!isCurrent()) return;
    name.textContent = invite.name;
    accept.textContent = invite.joined ? '打开会话' : invite.kind === 'channel' ? '订阅频道' : invite.kind === 'group' ? '加入群聊' : '加入房间';
    status.textContent = invite.joined ? '你已经加入了这个会话。' : '确认后才会加入。';
    accept.hidden = accept.disabled = false;
    accept.onclick = async () => {
      if (!isCurrent()) return;
      accept.disabled = true;
      status.textContent = invite.joined ? '正在打开…' : '正在加入…';
      try {
        const { room } = await api.post(path + '/join', {});
        if (S.me?.id !== accountId) return;
        upsertRoom(room);
        if (!isCurrent()) return;
        entering = true;
        view.close();
        void openRoom(room.id);
      } catch (error) {
        if (!isCurrent()) return;
        status.textContent = error.message;
        accept.disabled = [403, 404, 410].includes(error.status);
      }
    };
  } catch (error) {
    if (isCurrent()) status.textContent = error.message;
  }
}

let refreshInviteManagerAccess = null;
function canManageInviteLinks(room) {
  return !room.isDm && !room.secretChat &&
    (room.ownerId === S.me.id || S.me.role === 'admin' || ['owner','moderator'].includes(room.myRole));
}

function openInviteManager(room) {
  if (!room || !canManageInviteLinks(room)) return;
  const accountId = S.me.id;
  const path = '/api/rooms/' + room.id + '/invites';
  const list = el('div', { class: 'invite-manager-list', 'aria-label': '有效邀请链接' });
  const status = el('p', { class: 'hint', role: 'status', text: '正在加载邀请链接…' });
  const create = el('button', { class: 'btn primary invite-create', text: '生成新链接' });
  const more = el('button', { class: 'btn ghost invite-more', text: '加载更早的链接', hidden: true });
  const view = openModal({
    title: '邀请链接', modalClass: 'invite-manager-modal',
    body: [el('p',{class:'invite-manager-room',text:room.name}),
      el('p',{class:'hint',text:'新链接 7 天内有效，可重复使用。停用链接不会移除已加入的成员。'}),
      status,list,more],
    footer: [el('button',{class:'btn ghost',text:'关闭', onclick: () => view.close()}),create],
    onClose:()=>{refreshInviteManagerAccess = null;},
  });
  const alive = () => view.modal.isConnected && S.me?.id === accountId && S.roomId === room.id &&
    !!S.room && canManageInviteLinks(S.room);
  refreshInviteManagerAccess = () => { if (!alive()) view.close(); };
  let offset = 0, busy = false, hasMore = false;
  const controls = () => {
    create.disabled = more.disabled = busy;
    more.hidden = !hasMore;
    more.textContent = offset ? '加载更早的链接' : '重试加载';
    list.querySelectorAll('.invite-revoke').forEach(b => { b.disabled = busy; });
  };
  async function load(reset = false) {
    if (reset) { offset = 0; list.replaceChildren(); hasMore = false; controls(); }
    const result = await api.get(path + '?offset=' + offset);
    if (!alive()) return;
    for (const invite of result.invites) {
      const link = `${location.origin}/#/join/${invite.code}`;
      const end = invite.expiresAt
        ? new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(invite.expiresAt) + ' 到期'
        : '长期有效';
      const revoke = el('button',{class:'btn ghost invite-revoke',text:'停用',onclick:() => perform(async () => {
        if (!confirm('停用这条链接？之后不能再用它加入，已经加入的成员不受影响。')) return;
        await api.post(path + '/revoke',{code:invite.code});
        if (!alive()) return;
        // Refresh from the beginning so newly added/expired rows cannot shift the page.
        await load(true);
        if (alive()) status.textContent = '链接已停用。' + (offset ? '' : '目前没有有效链接。');
      })});
      list.append(el('article',{class:'invite-manager-row'},[
        el('p',{class:'invite-manager-link',text:link}),
        el('p',{class:'hint',text:`${end} · 已使用 ${invite.uses}${invite.maxUses ? '/' + invite.maxUses : ''} 次`}),
        el('div',{class:'invite-manager-actions'},[
          el('button',{class:'btn invite-copy',text:'复制链接',onclick:() => copyText(link,'邀请链接已复制')}), revoke]),
      ]));
    }
    offset += result.invites.length;
    hasMore = result.hasMore;
    status.textContent = offset ? '' : '还没有有效链接。';
  }
  async function perform(action) {
    if (busy || !alive()) return;
    busy = true;
    controls();
    try { await action(); }
    catch (e) {
      if (alive()) {
        status.textContent = e.message;
        if (!offset) hasMore = true;
      }
    } finally { busy = false; if (alive()) controls(); }
  }
  create.onclick = () => perform(async () => {
    await api.post(path,{});
    if (!alive()) return;
    await load(true);
    if (alive()) status.textContent = '新链接已生成，可以复制发送。';
  });
  more.onclick = () => perform(() => load());
  void perform(() => load());
}

function openRetentionModal() {
  const room = S.room;
  if (!room) return;
  const days = el('input', {
    class: 'input', type: 'number', min: '0', max: '3650',
    value: room.retentionDays == null ? '' : String(room.retentionDays),
    placeholder: '留空＝跟随全局设置',
  });
  const { bodyEl } = openModal({
    title: '消息保留期',
    body: [
      el('p', { class: 'hint', text: '超过天数的消息会被搬到归档表：还能翻、还能搜，但不能再编辑或删除。填 0 表示这个房间永不自动归档，留空则跟随全局。' }),
      el('label', { class: 'field' }, [el('span', { text: '保留天数' }), days]),
    ],
    footer: [
      el('button', { class: 'btn ghost', text: '取消', onclick: closeModal }),
      el('button', {
        class: 'btn primary',
        text: '保存',
        onclick: async () => {
          const raw = days.value.trim();
          try {
            const res = await api.patch(`/api/rooms/${room.id}/retention`, { days: raw === '' ? null : Number(raw) });
            Object.assign(S.room, res.room);
            const target = S.rooms.find((r) => r.id === room.id);
            if (target) Object.assign(target, res.room);
            renderTopbar();
            closeModal();
            toast(res.room.retentionDays == null ? '已改为跟随全局保留期' : `已设成保留 ${res.room.retentionDays} 天`);
          } catch (e) {
            toast(e.message || '保存失败');
          }
        },
      }),
    ],
  });
  bodyEl.querySelector('input')?.focus();
}

let refreshGroupInfo = null;
let refreshGroupAdmins = null;

function applyGroupOwner({ roomId, previousId, ownerId }) {
  const update = room => {
    if (room?.id !== roomId) return;
    room.ownerId = ownerId;
    if (S.me.id === previousId) room.myRole = 'member';
    if (S.me.id === ownerId) room.myRole = 'owner';
  };
  update(S.rooms.find(r => r.id === roomId));
  repaintFriendViews();
  if (roomId !== S.roomId) return;
  update(S.room);
  for (const member of S.members) {
    if (member.id === previousId) member.roomRole = 'member';
    if (member.id === ownerId) member.roomRole = 'owner';
  }
  renderMembers();
}

function openGroupInfo() {
  const id = S.roomId;
  if (!isFriendGroup(S.room)) return;
  const hero = el('div', { class:'group-hero' });
  const controls = el('div', { class:'group-tools' });
  const note = el('section', { class:'group-note' });
  const inviteLinks = el('div', { class:'group-invite-links' });
  const field = el('input', { type:'search', placeholder:'搜索群成员', 'aria-label':'搜索群成员' });
  const list = el('div', { class:'group-roster' });
  const exit = el('button', { class:'btn ghost' });
  const view = openModal({ title:'群聊资料', modalClass:'group-info', focusClose:true,
    body:[hero, controls, inviteLinks, note, el('div', { class:'friend-search' },[field]), list],
    footer:[exit,el('button', { class:'btn', text:'更多设置', onclick:openRoomMenu })],
    onClose:() => { refreshGroupInfo = null; },
  });
  const tool = (icon, text, onclick) => el('button', { type:'button', onclick }, [menuIcon(icon), el('span',{text})]);
  const roster = () => {
    const query = field.value.trim().toLowerCase().replace(/^@/,'');
    const ranks = {owner:0,moderator:1,member:2};
    const members = S.members.filter(m => matchesContact(m,query))
      .sort((a,b) => ranks[a.roomRole]-ranks[b.roomRole] || a.displayName.localeCompare(b.displayName,'zh'));
    list.replaceChildren();
    for (const member of members) {
      const role = member.roomRole === 'owner' ? '群主' : member.roomRole === 'moderator' ? '管理员' : '';
      list.append(el('button', { class:'contact-row roster-person', onclick:() => openProfileModal(member) }, [
        ...contactIdentity(member),
        member.id === S.me.id ? el('small',{text:'我'}) : null,
        role ? el('small',{ class:'role-label',text:role }) : null,
        el('span',{class:'roster-arrow',text:'›','aria-hidden':'true'}),
      ]));
    }
    if (!members.length) list.append(el('p',{class:'contact-empty',text:query ? '没有匹配的成员' : '暂无成员信息'}));
  };
  field.addEventListener('input', roster);
  refreshGroupInfo = () => {
    if (!view.modal.isConnected) return;
    if (id !== S.roomId || !S.room) return view.close();
    const room = S.room;
    const admin = canInviteFriends(room);
    const owner = room.ownerId === S.me.id;
    const online = S.members.filter(m => S.online.has(m.id)).length;
    hero.replaceChildren(roomAvatar(room), el('div',{},[
      el('strong',{text:room.name}), el('span',{text:`私密群聊 · ${S.members.length} 人${online ? ' · ' + online + ' 在线' : ''}`}),
    ]));
    controls.replaceChildren(tool('archive','聊天记录',()=>openHistory()),
      tool(room.muted?'bellOff':'bell',room.muted?'已静音':'通知',openMuteMenu),
      tool('pin','置顶',()=>{view.close();openPinsModal();}));
    if (admin) controls.append(tool('members','邀请好友',()=>openGroupPicker(room)));
    inviteLinks.replaceChildren();
    inviteLinks.hidden = !canManageInviteLinks(room);
    if (!inviteLinks.hidden) inviteLinks.append(menuRow('ticket','邀请链接','生成、复制或停用链接',()=>openInviteManager(room)));
    if (owner) {
      inviteLinks.hidden = false;
      const entry = menuRow('shield','群管理员','设置或移除管理员',()=>openGroupAdmins(room));
      entry.classList.add('group-admin-entry');
      inviteLinks.append(entry);
    }
    note.replaceChildren(el('div',{},[el('strong',{text:'群公告'}),
      admin ? el('button',{class:'group-edit',text:'编辑群资料',onclick:()=>openRoomEdit(true)}) : null]),
      el('p',{text:room.topic || '暂无公告'}));
    exit.textContent = owner ? '转让群主' : '退出群聊';
    exit.onclick = owner ? () => openTransfer(room) : () => leaveCurrentRoom();
    roster();
  };
  refreshGroupInfo();
}

function openGroupAdmins(room) {
  const accountId = S.me?.id;
  if (!isFriendGroup(room) || room.ownerId !== accountId || S.roomId !== room.id) return;
  const query = el('input', { type:'search', placeholder:'搜索群成员', 'aria-label':'搜索群成员' });
  const status = el('p', { class:'hint', role:'status' });
  const list = el('div', { class:'group-admin-list', 'aria-label':'群管理员和可任命的成员' });
  const view = openModal({
    title:'群管理员', modalClass:'group-info group-admin-modal', focusClose:true,
    body:[el('p',{class:'hint',text:'管理员可以管理邀请链接、群公告和成员。只有群主可以在这里任免管理员。'}),
      el('div',{class:'friend-search'},[query]),status,list],
    footer:[el('button',{class:'btn',text:'返回群资料',onclick:()=>{if (S.roomId === room.id) openGroupInfo(); else view.close();}})],
    onClose:()=>{refreshGroupAdmins = null;},
  });
  let saving = false;
  const ownsGroup = () => view.modal.isConnected && S.me?.id === accountId &&
    S.roomId === room.id && S.room?.ownerId === accountId;
  const refresh = () => {
    if (!ownsGroup()) { view.close(); return; }
    const active = document.activeElement?.dataset?.groupAdminFor;
    const listTop = view.bodyEl.scrollTop;
    const term = query.value.trim().toLowerCase().replace(/^@/,'');
    const candidates = S.members.filter(m => m.id !== accountId && m.roomRole !== 'owner' && !m.isBot && matchesContact(m,term))
      .sort((a,b) => Number(b.roomRole === 'moderator') - Number(a.roomRole === 'moderator') ||
        a.displayName.localeCompare(b.displayName,'zh') || a.id - b.id);
    list.replaceChildren();
    for (const member of candidates) {
      const moderator = member.roomRole === 'moderator';
      const action = moderator ? '移除管理员' : '设为管理员';
      const label = moderator ? '管理员' : '普通成员';
      const toggle = el('button',{type:'button',class:'btn group-admin-toggle',
        'data-group-admin-for':String(member.id), 'aria-label':action+'：'+member.displayName,
        text:action,disabled:saving,onclick:async()=>{
          if (!ownsGroup() || saving) return;
          if (!confirm(moderator ? `移除「${member.displayName}」的管理员权限？对方仍是群成员。` :
            `将「${member.displayName}」设为管理员？对方将能管理邀请链接、群公告和成员。`)) return;
          saving = true;
          list.querySelectorAll('button').forEach(button=>{button.disabled = true;});
          status.textContent = '正在保存…';
          try {
            const result = await api.post('/api/rooms/'+room.id+'/members/'+member.id+'/role',
              {role:moderator ? 'member' : 'moderator'});
            if (!ownsGroup()) return;
            const current = S.members.find(m=>m.id===member.id);
            if (current) current.roomRole = result.role;
            status.textContent = moderator ? '已移除管理员权限，对方仍是群成员。' : '已设为管理员。';
          } catch (e) { if (ownsGroup()) status.textContent = e.message; }
          finally {
            saving = false;
            if (ownsGroup()) {
              renderMembers();
              list.querySelector('[data-group-admin-for="'+member.id+'"]')?.focus({preventScroll:true});
            }
          }
        }});
      list.append(el('article',{class:'group-admin-row'},[
        ...contactIdentity(member), el('span',{class:'group-admin-role',text:label}),toggle,
      ]));
    }
    if (!candidates.length) list.append(el('p',{class:'contact-empty',text:term?'没有匹配的成员':'暂无可任命的群成员。'}));
    view.bodyEl.scrollTop = listTop;
    if (active && !saving) list.querySelector('[data-group-admin-for="'+active+'"]')?.focus({preventScroll:true});
  };
  refreshGroupAdmins = refresh;
  query.addEventListener('input',refresh);
  refresh();
}

function openTransfer(room) {
  const filter = el('input',{type:'search',placeholder:'搜索新群主','aria-label':'搜索新群主'});
  const choices = el('div',{class:'group-roster'});
  const status = el('p',{class:'hint',role:'status',text:'转让后你将成为普通成员。新群主可以管理成员和解散群聊。'});
  const submit = el('button',{class:'btn primary',disabled:true,text:'确认转让'});
  let selected = null, saving = false;
  const view = openModal({title:'转让群主',modalClass:'group-info',focusClose:true,
    body:[status,el('div',{class:'friend-search'},[filter]),choices],
    footer:[el('button',{class:'btn',text:'返回',onclick:openGroupInfo}),submit]});
  const render = () => {
    choices.replaceChildren();
    const query = filter.value.trim().toLowerCase().replace(/^@/,'');
    for (const member of S.members) {
      if (member.isBot || member.id === S.me.id || !matchesContact(member,query)) continue;
      const radio = el('input',{type:'radio',name:'owner',value:member.id,disabled:saving});
      radio.checked = selected?.id === member.id;
      radio.onchange = () => { selected = member; submit.disabled = false; };
      choices.append(el('label',{class:'contact-row roster-person'},[...contactIdentity(member),radio]));
    }
    if (!choices.children.length) choices.append(el('p',{class:'contact-empty',text:query ? '没有匹配的成员' : '暂无可接任的成员。可先邀请好友，或在更多设置中解散群聊。'}));
  };
  filter.oninput = () => { selected = null; submit.disabled = true; render(); };
  render();
  submit.onclick = async () => {
    if (!selected || saving || room.id !== S.roomId) return;
    if (!confirm(`确定将「${room.name}」转让给 ${selected.displayName}（@${selected.username}）？你将失去群主权限。`)) return;
    const ownerId = selected.id;
    saving = true; submit.disabled = filter.disabled = true; render();
    try {
      await api.post('/api/groups/'+room.id+'/transfer',{userId:ownerId});
      if (S.roomId === room.id && S.room.ownerId === S.me.id) applyGroupOwner({roomId:room.id,previousId:S.me.id,ownerId});
      if (view.modal.isConnected && room.id === S.roomId) openGroupInfo();
      toast('已转让群主','success');
    } catch(e) {
      status.textContent = e.message;
      saving = false; submit.disabled = filter.disabled = false; render();
    }
  };
}

function openRoomEdit(backToGroup = false) {
  const room = S.room, group = isFriendGroup(room);
  const name = el('input', { class:'input', value:room.name, maxlength:60 });
  const topic = el(group ? 'textarea' : 'input', { class:'input', maxlength:200, rows:4, placeholder:group ? '写下群成员需要知道的事' : '' });
  topic.value = room.topic || '';
  const category = el('input', { class:'input', value:room.category || '', maxlength:30 });
  const status = el('p',{class:'hint',role:'status'});
  const save = el('button',{ class:'btn primary',text:'保存' });
  const view = openModal({
    title:group ? '编辑群资料' : '房间信息', modalClass:group ? 'group-editor' : '',
    body:[
      el('label',{class:'field'},[el('span',{text:group?'群名称':'房间名'}),name]),
      el('label',{class:'field'},[el('span',{text:group?'群公告':'话题'}),topic]),
      ...(group ? [] : [el('label',{class:'field'},[el('span',{text:'分类'}),category])]), status,
    ],
    footer:[el('button',{class:'btn ghost',text:'取消',onclick:() => {
      view.close(); if (backToGroup && S.roomId === room.id) openGroupInfo();
    }}),save],
  });
  function validate() {
    save.disabled = !name.value.trim();
    status.textContent = save.disabled ? '名称不能为空' : group ? `群公告 ${topic.value.length} / 200` : '';
  }
  name.oninput = topic.oninput = validate;
  validate();
  save.onclick = async () => {
    save.disabled = name.disabled = topic.disabled = true;
    try {
      const res = await api.patch('/api/rooms/'+room.id, {
        name:name.value.trim(), topic:topic.value.trim(), ...(group?{}:{category:category.value.trim()}),
      });
      upsertRoom(res.room);
      if (S.roomId === room.id) { Object.assign(S.room,res.room); renderTopbar(); }
      if (!view.modal.isConnected) return;
      view.close();
      if (backToGroup && S.roomId === room.id) openGroupInfo();
      toast(group?'群资料已更新':'房间信息已更新','success');
    } catch(e) {
      status.textContent = e.message;
      save.disabled = name.disabled = topic.disabled = false;
    }
  };
}

async function leaveCurrentRoom() {
  const room = S.room;
  if (!room) return;
  if (room.kind === 'channel' && !confirm(`取消订阅「${room.name}」？频道将从会话列表移除。`)) return;
  if (isFriendGroup(room) && !confirm(`退出「${room.name}」后需要重新受邀才能加入，确定退出？`)) return;
  closeModal();
  try {
    await api.post('/api/rooms/'+room.id+'/leave', {});
    toast(room.kind === 'channel' ? '已取消订阅' : isFriendGroup(room) ? '已退出群聊' : '已退出房间');
    if (S.rooms.some(r => r.id === room.id)) removeJoinedRoom(room.id);
  } catch(e) { toast(e.message,'error'); }
}

async function deleteCurrentRoom() {
  const room = S.room;
  if (!room) return;
  const action = isFriendGroup(room) ? '解散群聊' : '删除房间';
  if (!confirm(`${action}「${room.name}」？所有成员的群内消息将一并删除，无法恢复。`)) return;
  try {
    await api.del('/api/rooms/'+room.id);
    if (allChats().some(r => r.id === room.id)) { removeJoinedRoom(room.id); toast('已'+action); }
  } catch(e) { toast(e.message); }
}

function openRoomMenu() {
  const room = S.room;
  if (!room) return;
  const canManage = room.ownerId === S.me.id || S.me.role === 'admin';
  const rows = [];
  if (isFriendGroup(room)) rows.push(menuRow('members','群聊资料','群公告、成员与群管理',openGroupInfo));

  if (room.joined && !room.secretChat) rows.push(menuRow('archive','聊天记录','图片、文件、链接、语音与收藏',()=>openHistory()));
  rows.push(menuRow('search', '在房间内搜索', `只搜「${room.name}」里的消息`, () => { closeModal(); openSearch('room'); }));
  if (canInviteFriends(room)) rows.push(menuRow('members', '邀请好友入群', '选择尚未入群的好友', () => openGroupPicker(room)));
  rows.push(menuRow('members', '成员列表', room.kind === 'channel' ? '查看管理员与订阅者' : '查看房间成员', () => { closeModal(); D.app.classList.add('members-open'); }));
  if (room.kind !== 'channel') rows.push(menuRow('phone', '通话记录', '最近的语音 / 视频通话，可直接回拨', () => { closeModal(); openCallLogModal(); }));
  rows.push(menuRow('bell', '通知中心', '未读与 @ 我的消息', () => { closeModal(); openNotifications(); }));
  if (!room.secretChat) {
    rows.push(menuRow('forward', S.selectMode ? '退出多选' : '多选合并转发', '勾选多条消息合成一条转发', () => { closeModal(); toggleSelectMode(!S.selectMode); }));
  }
  rows.push(menuRow('pin', '置顶消息', '查看房间里被置顶的内容', () => { closeModal(); openPinsModal(); }));
  rows.push(menuRow('thread', '话题列表', '查看房间里的话题讨论', () => { closeModal(); openThreadsModal(); }));
  rows.push(menuRow('filter', '筛选消息', S.filter ? `当前只看${FILTER_LABELS[S.filter]}` : '只看图片 / 文件 / 语音 / 贴纸 / 提及我', () => { closeModal(); openFilterMenu(); }));
  if (scheduledFeatureAvailable()) rows.push(menuRow('clock', '定时消息', '安排到点自动发送，也可以在这里取消', () => { closeModal(); openScheduleModal(); }));
  rows.push(menuRow('phone', '语音通话', '窄屏时通话入口收在这里', () => { closeModal(); startCallFlow('audio'); }));
  rows.push(menuRow('video', '视频通话', '走 mesh 或 SFU，看服务端配置', () => { closeModal(); startCallFlow('video'); }));
  rows.push(menuRow(room.muted ? 'bell' : 'bellOff', room.muted ? '静音设置' : '静音通知', '只影响你自己的通知，可选时长或永久', openMuteMenu));
  if (!room.secretChat) {
    rows.push(menuRow('download', '导出记录（Markdown）', '带发言人、时间、附件信息', () => downloadRoomExport('md')));
    rows.push(menuRow('file', '导出记录（JSON）', '方便二次处理或归档', () => downloadRoomExport('json')));
  } else {
    rows.push(menuRow('shield', '安全码', '比对双方公钥指纹，确认没有中间人', () => { closeModal(); openSecurityCode(); }));
    rows.push(menuRow('clock', '消息消失时长', room.ttlSeconds ? ttlLabel(room.ttlSeconds) : '未设置', () => { closeModal(); openSecretTtlMenu(); }));
    rows.push(menuRow('refresh', '重新生成密钥', '旧私钥被覆盖，此前本机收到的旧消息将无法解开', () => { closeModal(); regenerateSecretIdentity(); }, true));
  }

  if (canManageInviteLinks(room)) rows.push(menuRow('ticket','邀请链接','生成、复制或停用链接',()=>openInviteManager(room)));

  if (canManage) {
    rows.push(menuRow('edit', isFriendGroup(room)?'编辑群资料':'修改房间信息', isFriendGroup(room)?'群名称和群公告':'名字、话题、分类', () => { closeModal(); openRoomEdit(); }));
    rows.push(menuRow('archive', '消息保留期', '这个房间单独设定归档天数', () => { closeModal(); openRetentionModal(); }));
  }

  if (!room.isDm && !room.isSystem) {
    if (isFriendGroup(room) && room.ownerId === S.me.id) {
      rows.push(menuRow('members','转让群主','将群管理权交给其他成员',()=>openTransfer(room)));
    } else {
      rows.push(menuRow('exit', room.kind==='channel'?'取消订阅':isFriendGroup(room)?'退出群聊':'退出房间', room.isPrivate?'重新加入需要邀请或密码':'可重新加入',leaveCurrentRoom));
    }
  }
  if (canManage && !room.isSystem) {
    rows.push(menuRow('trash', isFriendGroup(room)?'解散群聊':'删除房间', '消息会一起删除，不可恢复', deleteCurrentRoom, true));
  }

  openModal({
    title: room.name,
    body: [
      el('p', { class: 'hint', text: room.topic || '这个房间还没有话题' }),
      el('div', { class: 'menu-list' }, rows),
    ],
    footer: [el('button', { class: 'btn ghost', text: '关闭', onclick: closeModal })],
  });
}

function emailBlock() {
  const wrap = el('div', { class: 'settings-block' });
  const input = el('input', { type: 'email', placeholder: 'you@example.com', value: S.me.email || '' });
  const status = el('span', {
    class: 'hint',
    text: S.me.email ? (S.me.emailVerified ? '已验证' : '未验证') : '绑定后可以用邮箱找回密码',
  });
  const save = el('button', {
    class: 'btn', text: S.me.email ? '重新发送验证' : '绑定邮箱',
    onclick: async () => {
      try {
        const r = await api.post('/api/me/email', { email: input.value.trim() });
        S.me.email = r.email;
        S.me.emailVerified = false;
        status.textContent = r.delivered === 'smtp' ? '验证邮件已发送，去收件箱点链接' : '服务器没配邮件服务，验证链接已写入日志';
        toast('已发送验证邮件', 'success');
      } catch (e) { toast(e.message, 'error'); }
    },
  });
  wrap.append(el('div', { class: 'row' }, [input, save]), status);
  return wrap;
}

function ipSegment(ip) {
  if (!ip) return '未知地理位置';
  const m = String(ip).match(/^(\d+)\.(\d+)\.\d+\.\d+/);
  return m ? `${m[1]}.${m[2]}.*.*` : '未知地理位置';
}

function sessionsBlock() {
  const wrap = el('div', { class: 'settings-block' }, [
    el('div', { class: 'hint', text: '所在地按 IP 段概略展示，未接入定位库。' }),
  ]);
  const render = async () => {
    let data;
    try { data = await api.get('/api/me/sessions'); }
    catch (e) { wrap.textContent = '读取登录设备失败：' + e.message; return; }
    wrap.innerHTML = '';
    wrap.append(el('div', { class: 'hint', text: '所在地按 IP 段概略展示，未接入定位库。' }));
    for (const s of data.sessions) {
      if (s.revoked) continue;
      const when = new Date(s.lastSeenAt).toLocaleString('zh-CN', { hour12: false });
      wrap.append(el('div', { class: 'session-row' }, [
        el('div', { class: 'info' }, [
          el('strong', { text: s.device + (s.current ? '（当前设备）' : '') }),
          el('span', { class: 'hint', text: `${ipSegment(s.ip)} · ${when}` }),
        ]),
        s.current ? null : el('button', {
          class: 'btn ghost', text: '退出',
          onclick: async () => {
            try { await api.del('/api/me/sessions/' + s.id); toast('已退出该设备', 'success'); render(); }
            catch (e) { toast(e.message, 'error'); }
          },
        }),
      ]));
    }
    wrap.append(el('button', {
      class: 'btn ghost', text: '退出其它所有设备',
      onclick: async () => {
        try {
          const r = await api.post('/api/me/sessions/revoke-others', {});
          toast(`已退出 ${r.revoked} 台设备`, 'success');
          render();
        } catch (e) { toast(e.message, 'error'); }
      },
    }));
  };
  render();
  return wrap;
}

function openTotpSettings() {
  const { bodyEl, close } = openModal({ title: '两步验证', body: [el('p', { class: 'hint', text: '正在读取状态…' })] });
  let status = null;
  let setupData = null;

  const hint = (text) => el('p', { class: 'hint', text });
  const fieldRow = (label, input) => el('label', { class: 'field' }, [el('span', { text: label }), input]);
  const copyText = async (text, okText) => {
    try { await navigator.clipboard.writeText(text); toast(okText || '已复制'); }
    catch { toast('复制失败，请手动选中文本', 'error'); }
  };
  const recoveryToggle = (input, label) => {
    const box = el('input', { type: 'checkbox' });
    box.addEventListener('change', () => {
      input.value = '';
      input.maxLength = box.checked ? 12 : 6;
      input.inputMode = box.checked ? 'text' : 'numeric';
      input.placeholder = box.checked ? 'XXXXX-XXXXX' : '000000';
      if (label) label.textContent = box.checked ? '恢复码' : '验证码';
      input.focus();
    });
    return box;
  };
  const codeField = (labelText = '验证码', placeholder = '000000') => {
    const label = el('span', { text: labelText });
    const input = el('input', { inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '6', placeholder });
    return { input, label, node: el('label', { class: 'field' }, [label, input]) };
  };

  const showRecoveryCodes = (codes) => {
    bodyEl.innerHTML = '';
    bodyEl.append(
      el('h4', { text: '恢复码（只显示这一次）', style: { fontSize: '12px', color: 'var(--text-faint)' } }),
      hint('每张恢复码只能用一次。请保存到密码管理器或打印出来；设备丢失时用它登录。'),
      el('div', { class: 'totp-codes' }, codes.map((code) => el('span', { text: code }))),
      el('div', { class: 'e2e-actions' }, [
        el('button', { class: 'btn', text: '复制全部', onclick: () => copyText(codes.join('\n'), '恢复码已复制') }),
        el('button', { class: 'btn primary', text: '我已保存，完成', onclick: () => { toast('两步验证已开启', 'success'); close(); } }),
      ]),
      hint(`提示：关闭弹窗后不会再显示这些恢复码。恢复码剩余 ${codes.length} 个。`)
    );
  };

  const renderStart = () => {
    setupData = null;
    bodyEl.innerHTML = '';
    const pw = el('input', { type: 'password', autocomplete: 'current-password', placeholder: '当前密码' });
    const start = el('button', { class: 'btn primary', text: '开始设置' });
    bodyEl.append(
      hint('开启后，登录时除了密码，还要输入身份验证器（Google Authenticator、1Password、Microsoft Authenticator 等）里的 6 位验证码。'),
      hint(status && status.pending ? '上次设置没有完成，重新开始会生成一把新密钥，旧密钥立即失效。' : '为了防止会话被盗后被人偷偷开启，需要先验证当前密码。'),
      fieldRow('当前密码', pw),
      start
    );
    if (status && status.enabledFeature === false) {
      start.disabled = true;
      bodyEl.append(hint('当前实例通过 TOTP_ENABLED=0 关闭了两步验证。'));
    }
    start.addEventListener('click', async () => {
      if (!pw.value) return toast('请输入当前密码', 'error');
      start.disabled = true;
      try {
        setupData = await api.post('/api/me/totp/setup', { password: pw.value });
        renderSetup();
      } catch (e) {
        toast(e.message, 'error');
        start.disabled = false;
      }
    });
  };

  const renderSetup = () => {
    bodyEl.innerHTML = '';
    const code = codeField();
    const enable = el('button', { class: 'btn primary', text: '验证并开启' });
    const secret = el('div', { class: 'totp-secret', text: setupData.secret, title: '点击复制密钥' });
    secret.addEventListener('click', () => copyText(setupData.secret, '密钥已复制'));
    bodyEl.append(
      hint('1. 在身份验证器里添加账号，手动输入下面的密钥；也可以点下面的链接直接打开验证器。'),
      secret,
      el('a', { class: 'totp-uri', href: setupData.uri, target: '_blank', rel: 'noopener', text: '在验证器 App 中打开（otpauth://）' }),
      hint('2. 输入验证器当前显示的 6 位验证码，确认密钥正确。'),
      code.node,
      enable,
      el('button', { class: 'btn ghost', text: '重新生成密钥', onclick: () => { renderStart(); } })
    );
    enable.addEventListener('click', async () => {
      if (!code.input.value.trim()) return toast('请输入验证码', 'error');
      enable.disabled = true;
      try {
        const r = await api.post('/api/me/totp/enable', { code: code.input.value.trim() });
        setupData = null;
        showRecoveryCodes(r.recoveryCodes || []);
      } catch (e) {
        toast(e.message, 'error');
        enable.disabled = false;
      }
    });
    setTimeout(() => code.input.focus(), 30);
  };

  const renderEnabled = () => {
    bodyEl.innerHTML = '';
    const when = status.enabledAt ? fullTime(status.enabledAt) : '';
    bodyEl.append(
      hint(`两步验证已开启${when ? `（${when}）` : ''}。当前还剩 ${status.recoveryRemaining} 张恢复码。`),
      hint('登录时需要密码 + 验证码。恢复码只用于设备丢失时救急，每张只能用一次。'),
      el('div', { class: 'e2e-actions' }, [
        el('button', { class: 'btn', text: '重新生成恢复码', onclick: () => renderRegenerate() }),
        el('button', { class: 'btn danger', text: '关闭两步验证', onclick: () => renderDisable() }),
      ])
    );
  };

  const renderRegenerate = () => {
    bodyEl.innerHTML = '';
    const pw = el('input', { type: 'password', autocomplete: 'current-password', placeholder: '当前密码' });
    const code = codeField();
    const recovery = recoveryToggle(code.input, code.label);
    const submit = el('button', { class: 'btn primary', text: '生成新的恢复码' });
    bodyEl.append(
      hint('需要同时验证密码和验证码（或一张旧恢复码）。生成后旧恢复码全部失效。'),
      fieldRow('当前密码', pw),
      code.node,
      el('label', { class: 'row' }, [recovery, el('span', { text: '使用旧恢复码代替验证码' })]),
      submit,
      el('button', { class: 'btn ghost', text: '返回', onclick: renderEnabled })
    );
    submit.addEventListener('click', async () => {
      if (!pw.value) return toast('请输入当前密码', 'error');
      if (!code.input.value.trim()) return toast('请输入验证码或恢复码', 'error');
      submit.disabled = true;
      try {
        const r = await api.post('/api/me/totp/recovery', {
          password: pw.value, code: code.input.value.trim(), recovery: recovery.checked,
        });
        showRecoveryCodes(r.recoveryCodes || []);
      } catch (e) {
        toast(e.message, 'error');
        submit.disabled = false;
      }
    });
  };

  const renderDisable = () => {
    bodyEl.innerHTML = '';
    const pw = el('input', { type: 'password', autocomplete: 'current-password', placeholder: '当前密码' });
    const code = codeField();
    const recovery = recoveryToggle(code.input, code.label);
    const submit = el('button', { class: 'btn danger', text: '确认关闭两步验证' });
    bodyEl.append(
      hint('关闭后账号只剩密码保护。如果只是换手机，建议先保存新的恢复码，不要关闭。'),
      fieldRow('当前密码', pw),
      code.node,
      el('label', { class: 'row' }, [recovery, el('span', { text: '使用恢复码代替验证码' })]),
      submit,
      el('button', { class: 'btn ghost', text: '返回', onclick: renderEnabled })
    );
    submit.addEventListener('click', async () => {
      if (!pw.value) return toast('请输入当前密码', 'error');
      if (!code.input.value.trim()) return toast('请输入验证码或恢复码', 'error');
      submit.disabled = true;
      try {
        await api.post('/api/me/totp/disable', {
          password: pw.value, code: code.input.value.trim(), recovery: recovery.checked,
        });
        toast('两步验证已关闭', 'success');
        close();
      } catch (e) {
        toast(e.message, 'error');
        submit.disabled = false;
      }
    });
  };

  const render = () => {
    if (!status) return;
    if (setupData) return renderSetup();
    if (status.enabled) return renderEnabled();
    return renderStart();
  };

  api.get('/api/me/totp').then((data) => {
    status = data;
    render();
  }).catch((e) => {
    bodyEl.innerHTML = '';
    bodyEl.append(el('p', { class: 'hint', text: e.message }));
  });
}

function openWebauthnSettings() {
  const { bodyEl } = openModal({ title: '通行密钥', body: [el('p', { class: 'hint', text: '正在读取…' })] });
  let state = null;

  const hint = (text) => el('p', { class: 'hint', text });
  const when = (ms) => (ms ? fullTime(ms) : '');
  const load = async () => {
    try {
      state = await api.get('/api/me/webauthn');
      render();
    } catch (e) {
      bodyEl.innerHTML = '';
      bodyEl.append(hint(e.message || '读取失败'));
    }
  };

  const render = () => {
    bodyEl.innerHTML = '';
    if (!state || !state.enabledFeature) {
      bodyEl.append(hint('当前实例没有开启通行密钥（WEBAUTHN_ENABLED=0）。'));
      return;
    }
    bodyEl.append(hint('通行密钥保存在系统钥匙串或安全密钥里，登录时用指纹、面容或设备 PIN 验证。它不能离开设备，也不能被钓鱼网站复用。'));
    if (!webauthnBrowserSupported()) {
      bodyEl.append(hint('当前浏览器不支持 WebAuthn，无法添加或使用通行密钥。'));
    }
    const list = Array.isArray(state.credentials) ? state.credentials : [];
    if (!list.length) {
      bodyEl.append(hint('还没有添加通行密钥。'));
    } else {
      const box = el('div', { class: 'webauthn-list' });
      for (const c of list) {
        const label = c.name || '未命名通行密钥';
        box.append(el('div', { class: 'webauthn-item' }, [
          el('div', { class: 'webauthn-meta' }, [
            el('strong', { text: label }),
            el('span', { text: `添加于 ${when(c.createdAt)}${c.lastUsedAt ? ` · 最近使用 ${when(c.lastUsedAt)}` : ''}` }),
          ]),
          el('button', { class: 'btn ghost', text: '移除', onclick: () => renderRemove(c) }),
        ]));
      }
      bodyEl.append(box);
    }
    const add = el('button', {
      class: 'btn primary', text: '添加通行密钥',
      disabled: !webauthnBrowserSupported(),
      onclick: renderAdd,
    });
    bodyEl.append(hint('添加和移除都需要当前密码，防止会话被盗后被人偷偷加一把钥匙。'), add);
    bodyEl.append(el('button', { class: 'btn ghost', text: '返回设置', onclick: () => openSettings() }));
  };

  const renderAdd = () => {
    bodyEl.innerHTML = '';
    const pw = el('input', { type: 'password', autocomplete: 'current-password', placeholder: '当前密码' });
    const name = el('input', { maxlength: '40', placeholder: '给这把钥匙起个名字，可留空' });
    const submit = el('button', { class: 'btn primary', text: '开始注册' });
    bodyEl.append(
      hint('浏览器会弹出系统验证窗口；注册成功后，这把通行密钥只保存在当前设备/安全密钥中。'),
      el('label', { class: 'field' }, [el('span', { text: '当前密码' }), pw]),
      el('label', { class: 'field' }, [el('span', { text: '名称' }), name]),
      submit,
      el('button', { class: 'btn ghost', text: '返回', onclick: render })
    );
    submit.addEventListener('click', async () => {
      if (!pw.value) return toast('请输入当前密码', 'error');
      submit.disabled = true;
      try {
        const opt = await api.post('/api/me/webauthn/options', {});
        const credential = await navigator.credentials.create({ publicKey: preparePublicKey(opt.publicKey) });
        if (!credential) throw new Error('没有完成通行密钥注册');
        await api.post('/api/me/webauthn/register', {
          challenge: opt.challenge,
          password: pw.value,
          name: name.value.trim(),
          credential: credentialToJSON(credential),
        });
        toast('通行密钥已添加', 'success');
        await load();
      } catch (e) {
        toast(e.message || '添加通行密钥失败', 'error');
        submit.disabled = false;
      }
    });
  };

  const renderRemove = (credential) => {
    bodyEl.innerHTML = '';
    const pw = el('input', { type: 'password', autocomplete: 'current-password', placeholder: '当前密码' });
    const submit = el('button', { class: 'btn danger', text: '确认移除' });
    bodyEl.append(
      hint(`确定移除「${credential.name || '未命名通行密钥'}」？移除后这台设备不能再用它登录。`),
      el('label', { class: 'field' }, [el('span', { text: '当前密码' }), pw]),
      submit,
      el('button', { class: 'btn ghost', text: '返回', onclick: render })
    );
    submit.addEventListener('click', async () => {
      if (!pw.value) return toast('请输入当前密码', 'error');
      submit.disabled = true;
      try {
        await api.post(`/api/me/webauthn/${encodeURIComponent(credential.id)}/remove`, { password: pw.value });
        toast('通行密钥已移除', 'success');
        await load();
      } catch (e) {
        toast(e.message || '移除失败', 'error');
        submit.disabled = false;
      }
    });
  };

  load();
}

/* 1.30.0 标准设置控件：开关行 / 选择行 / 动作行 */
function settingToggle({ title, sub, input }) {
  return el('label', { class: 'setting-row' }, [
    el('div', { class: 'setting-row__text' }, [
      el('strong', { text: title }),
      sub ? el('span', { text: sub }) : null,
    ]),
    el('span', { class: 'switch' }, [input, el('span', { class: 'switch__track' }), el('span', { class: 'switch__knob' })]),
  ]);
}
function settingSelect({ title, sub, select }) {
  return el('div', { class: 'setting-row' }, [
    el('div', { class: 'setting-row__text' }, [
      el('strong', { text: title }),
      sub ? el('span', { text: sub }) : null,
    ]),
    el('div', { class: 'setting-row__right' }, [select]),
  ]);
}
function settingAction({ title, sub, danger, id, onclick }) {
  return el('button', {
    class: `setting-row setting-row--action${danger ? ' setting-row--danger' : ''}`,
    id, onclick,
  }, [
    el('div', { class: 'setting-row__text' }, [
      el('strong', { text: title }),
      sub ? el('span', { text: sub }) : null,
    ]),
  ]);
}

const SETTING_ICONS = {
  general: '<svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/></svg>',
  notify: '<svg viewBox="0 0 24 24"><path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0"/></svg>',
  privacy: '<svg viewBox="0 0 24 24"><rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>',
  devices: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M9 20h6"/></svg>',
  data: '<svg viewBox="0 0 24 24"><path d="M4 13l2-6h12l2 6M4 13h16v6H4z"/><path d="M8 16h.01"/></svg>',
  about: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>',
};

function settingPicker({ title, value, options, onChange }) {
  const current = options.find((o) => o.value === value) || options[0];
  const row = el('button', { class: 'setting-row setting-row--select' }, [
    el('div', { class: 'setting-row__text' }, [el('strong', { text: title })]),
    el('div', { class: 'setting-row__right' }, [
      el('span', { class: 'setting-row__value', text: current.label }),
      el('span', { class: 'setting-row__chevron', html: '<svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>' }),
    ]),
  ]);
  const pop = el('div', { class: 'setting-picker', hidden: '' }, options.map((o) => el(
    'button', { class: 'setting-picker__option', onclick: () => {
      row.querySelector('.setting-row__value').textContent = o.label;
      pop.hidden = true;
      onChange(o.value);
    } }, [
      el('span', { class: 'setting-picker__check', html: o.value === current.value ? '<svg viewBox="0 0 24 24"><path d="m5 13 4 4L19 7"/></svg>' : '' }),
      el('span', { text: o.label }),
    ],
  )));
  row.addEventListener('click', (e) => {
    if (e.target.closest('.setting-picker')) return;
    pop.hidden = !pop.hidden;
  });
  return el('div', { class: 'setting-picker-wrap' }, [row, pop]);
}

function openSettings(options = {}) {
  const primary = options.primary === true;
  const nameInput = el('input', { value: S.me.displayName, maxlength: '40' });
  const statusInput = el('input', { value: S.me.statusText || '', maxlength: '80', placeholder: '在忙什么？' });
  const bioInput = el('textarea', { rows: '2', maxlength: '300' });
  bioInput.value = S.me.bio || '';
  const themeValue = localStorage.getItem('tide.theme') || 'light';

  const soundToggle = el('input', { type: 'checkbox' });
  soundToggle.checked = !!S.prefs.sound;
  const notifyToggle = el('input', { type: 'checkbox' });
  notifyToggle.checked = !!S.prefs.notify;
  const visibilityValue = S.me.presenceVisibility || 'everyone';
  const typingToggle = el('input', { type: 'checkbox', dataset: { field: 'share-typing' } });
  typingToggle.checked = S.me.shareTyping !== false;

  const oldPw = el('input', { type: 'password', placeholder: '当前密码' });
  const newPw = el('input', { type: 'password', placeholder: '新密码（至少 6 位）' });

  // 1.32.1：设置项即时生效，去掉底部保存栏
  const persistMe = async (patch) => {
    const r = await api.patch('/api/me', patch);
    S.me = { ...S.me, ...r.user };
    renderMe();
    return r.user;
  };
  const persistProfile = () => persistMe({
    displayName: nameInput.value.trim(),
    statusText: statusInput.value.trim(),
    bio: bioInput.value.trim(),
  }).catch((e) => toast(e.message, 'error'));
  [nameInput, statusInput, bioInput].forEach((node) => node.addEventListener('blur', persistProfile));
  const themePicker = settingPicker({
    title: '主题', value: themeValue,
    options: [{ value: 'light', label: '浅色' }, { value: 'dark', label: '深色' }, { value: 'auto', label: '跟随系统' }],
    onChange: (v) => {
      applyTheme(v); savePrefs();
      persistMe({ theme: v }).catch((e) => toast(e.message, 'error'));
    },
  });
  const visibilityPicker = settingPicker({
    title: '谁可以看到我的在线状态', value: visibilityValue,
    options: [{ value: 'everyone', label: '所有人' }, { value: 'members', label: '仅同房间成员' }, { value: 'nobody', label: '没有人' }],
    onChange: (v) => {
      persistMe({ presenceVisibility: v }).catch((e) => toast(e.message, 'error'));
    },
  });
  typingToggle.addEventListener('change', () => {
    persistMe({ shareTyping: typingToggle.checked }).catch((e) => toast(e.message, 'error'));
  });
  soundToggle.addEventListener('change', () => { S.prefs.sound = soundToggle.checked; savePrefs(); });
  notifyToggle.addEventListener('change', () => {
    S.prefs.notify = notifyToggle.checked; savePrefs();
    if (S.prefs.notify && 'Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission();
    }
  });

  const fieldRow = (label, input) => el('label', { class: 'field' }, [el('span', { text: label }), input]);
  const pwBlock = el('div', { class: 'settings-block' }, [
    fieldRow('当前密码', oldPw),
    fieldRow('新密码（至少 6 位）', newPw),
    el('button', {
      class: 'btn ghost', text: '更新密码',
      onclick: async () => {
        try {
          const pw = await api.post('/api/me/password', { oldPassword: oldPw.value, newPassword: newPw.value });
          setToken(pw.token);
          oldPw.value = ''; newPw.value = '';
          toast('密码已更新', 'success');
        } catch (e) { toast(e.message, 'error'); }
      },
    }),
  ]);

  const saveQuietHours = async () => {
    const qh = (qStart.value || qEnd.value)
      ? { start: qStart.value, end: qEnd.value, offset: Number(qOffset.value) || 0 }
      : { start: null, end: null, offset: 0 };
    try {
      await persistMe({ quietHours: qh });
      toast('免打扰时段已保存', 'success');
    } catch (e) { /* toast already shown */ }
  };

  const avatarRow = el('div', { class: 'profile-actions' }, [
    el('button', {
      class: 'text-btn', text: '更换头像',
      onclick: () => D.avatarInput.click(),
    }),
    el('button', {
      class: 'text-btn', text: '使用纯色',
      onclick: async () => {
        try {
          await api.patch('/api/me', { avatarUrl: null });
          S.me.avatarUrl = null;
          toast('已切换为纯色头像');
        } catch (e) { toast(e.message, 'error'); }
      },
    }),
  ]);
  const profileHead = el('div', { class: 'settings-profile-head' }, [
    avatarEl(S.me, 'lg'),
    el('div', { class: 'settings-profile-head__info' }, [
      el('strong', { text: S.me.displayName || S.me.username || '我' }),
      el('span', { text: S.me.statusText || '在线' }),
    ]),
    el('button', { class: 'text-btn', text: '编辑', onclick: () => nameInput.focus() }),
  ]);

  // 后台推送：权限、每台设备的订阅、推送范围都在这里管
  const pushToggle = el('input', { type: 'checkbox', id: 'pref-push' });
  let pushModeState = 'mentions';
  const pushModePicker = settingPicker({
    title: '推送范围', value: pushModeState,
    options: [{ value: 'mentions', label: '仅提及我的和私信' }, { value: 'all', label: '所有新消息' }],
    onChange: async (v) => {
      pushModeState = v;
      try { await setWebPushMode(v); toast('推送范围已更新', 'success'); }
      catch (e) { toast(e.message, 'error'); }
    },
  });
  const pushStatus = el('p', { class: 'hint', text: pushSupported() ? '正在读取推送状态…' : '当前浏览器不支持后台推送（需要 HTTPS 或 localhost）' });
  const pushActions = el('div', { class: 'e2e-actions' }, [
    el('button', {
      class: 'btn ghost', text: '发送测试通知', id: 'btn-push-test',
      onclick: async () => {
        try {
          const r = await sendWebPushTest();
          toast(`测试通知已发出：成功 ${r.sent} 台，失败 ${r.failed} 台`, r.failed ? 'error' : 'success');
        } catch (e) { toast(e.message, 'error'); }
      },
    }),
  ]);
  const pushBlock = el('div', { class: 'e2e-block' }, [
    el('h4', { text: '后台推送', style: { fontSize: '12px', color: 'var(--text-faint)' } }),
    el('p', { class: 'hint', text: '开启后即使关掉页面，被提及或有私信时也能收到系统通知。推送内容经过加密，由浏览器推送服务转发。' }),
    el('label', { class: 'row' }, [pushToggle, el('span', { text: '接收后台推送' })]),
    pushModePicker,
    pushStatus,
    pushActions,
  ]);
  const setPushModeEnabled = (on) => {
    pushModePicker.classList.toggle('is-disabled', !on);
    pushModePicker.querySelector('.setting-row').style.pointerEvents = on ? '' : 'none';
  };
  if (pushSupported()) {
    setPushModeEnabled(false);
    pushActions.hidden = true;
    getPushState().then((state) => {
      const hasSub = state.subscriptions.length > 0;
      pushToggle.checked = hasSub;
      setPushModeEnabled(hasSub);
      pushActions.hidden = !hasSub;
      if (hasSub) {
        pushModeState = state.subscriptions[0].mode === 'all' ? 'all' : 'mentions';
        pushModePicker.querySelector('.setting-row__value').textContent = pushModeState === 'all' ? '所有新消息' : '仅提及我的和私信';
      }
      const labels = { granted: '已允许', denied: '已被浏览器拒绝', default: '尚未授权' };
      pushStatus.textContent = hasSub
        ? `本账号已绑定 ${state.subscriptions.length} 台设备（权限：${labels[state.permission] || state.permission}）`
        : `未开启（通知权限：${labels[state.permission] || state.permission}）`;
    }).catch((e) => { pushStatus.textContent = `读取推送状态失败：${e.message}`; });
    pushToggle.addEventListener('change', async () => {
      pushToggle.disabled = true;
      try {
        if (pushToggle.checked) {
          await enableWebPush(pushModeState);
          setPushModeEnabled(true);
          pushActions.hidden = false;
          pushStatus.textContent = '已开启，关掉页面也能收到通知';
          toast('后台推送已开启', 'success');
        } else {
          await disableWebPush();
          setPushModeEnabled(false);
          pushActions.hidden = true;
          pushStatus.textContent = '已关闭后台推送';
          toast('后台推送已关闭');
        }
      } catch (e) {
        pushToggle.checked = !pushToggle.checked;
        pushStatus.textContent = e.message || '操作失败';
        toast(e.message || '操作失败', 'error');
      } finally {
        pushToggle.disabled = false;
      }
    });
  } else {
    pushToggle.disabled = true;
    setPushModeEnabled(false);
    pushActions.hidden = true;
  }

  const fpText = hasIdentity() ? e2eFingerprint() : '尚未生成（点下面的按钮创建）';  const keyDump = el('textarea', { rows: '3', readonly: '', placeholder: '点「导出密钥」显示备份内容' });
  const e2eBlock = el('div', { class: 'e2e-block' }, [
    el('h4', { text: '私信端到端加密', style: { fontSize: '12px', color: 'var(--text-faint)' } }),
    el('p', { class: 'hint', text: '私信在浏览器里加密后再上传，服务器只存密文。换设备时需要用这里的密钥备份恢复，否则看不到旧密文。' }),
    el('div', { class: 'e2e-fp', text: `密钥指纹：${fpText}` }),
    el('div', { class: 'e2e-actions' }, [
      el('button', {
        class: 'btn', text: '创建/刷新身份',
        onclick: async () => {
          try { await ensureIdentity(); await syncIdentity(); toast('加密身份已就绪', 'success'); close(); openSettings(); }
          catch (e) { toast(e.message || '创建失败', 'error'); }
        },
      }),
      el('button', {
        class: 'btn ghost', text: '导出密钥',
        onclick: () => {
          const dump = exportIdentity();
          if (!dump) return toast('还没有加密身份', 'error');
          keyDump.value = dump;
          keyDump.select();
          toast('已填入下方文本框，请复制保存');
        },
      }),
      el('button', {
        class: 'btn ghost', text: '导入密钥',
        onclick: async () => {
          const text = keyDump.value.trim();
          if (!text) return toast('先把备份内容粘贴到下面的文本框', 'error');
          try { await importIdentity(text); await syncIdentity(); toast('密钥已导入', 'success'); close(); openSettings(); }
          catch (e) { toast(e.message || '导入失败', 'error'); }
        },
      }),
    ]),
    keyDump,
  ]);

  const qh = S.me.quietHours || { start: null, end: null, offset: -new Date().getTimezoneOffset() };
  const qStart = el('input', { type: 'time', value: qh.start || '' });
  const qEnd = el('input', { type: 'time', value: qh.end || '' });
  const qOffset = el('input', { type: 'number', value: String(qh.offset ?? 0) });
  const dndStatus = el('span', { class: 'hint' });
  const renderDnd = () => {
    const until = S.me.dndUntil;
    if (until && until > Date.now()) {
      const mins = Math.max(1, Math.ceil((until - Date.now()) / 60000));
      dndStatus.textContent = `暂停所有通知中，剩余 ${mins} 分钟`;
    } else dndStatus.textContent = '未暂停';
  };
  renderDnd();
  const pauseDnd = async (hours) => {
    try {
      const r = await api.patch('/api/me', { dndUntil: Date.now() + hours * 3600000 });
      S.me = { ...S.me, ...r.user }; renderDnd();
    } catch (e) { toast(e.message, 'error'); }
  };
  const resumeDnd = async () => {
    try {
      const r = await api.patch('/api/me', { dndUntil: null });
      S.me = { ...S.me, ...r.user }; renderDnd();
    } catch (e) { toast(e.message, 'error'); }
  };
  const dndBlock = el('div', { class: 'e2e-block' }, [
    el('h4', { text: '免打扰', style: { fontSize: '12px', color: 'var(--text-faint)' } }),
    el('p', { class: 'hint', text: '时段内所有会话静音，未读正常累计；@提及仍高亮，只是不发声、不推送。' }),
    el('label', { class: 'field' }, [el('span', { text: '勿扰时段（本地时间）' }),
      el('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, [qStart, el('span', { class: 'hint', text: '至' }), qEnd])]),
    el('label', { class: 'field' }, [el('span', { text: '时区偏移（分钟，UTC-8 为 -480）' }), qOffset]),
    dndStatus,
    el('div', { class: 'e2e-actions' }, [
      el('button', { class: 'btn ghost', text: '保存时段', onclick: saveQuietHours }),
      el('button', { class: 'btn ghost', text: '暂停 1 小时', onclick: () => pauseDnd(1) }),
      el('button', { class: 'btn ghost', text: '暂停 8 小时', onclick: () => pauseDnd(8) }),
      el('button', { class: 'btn ghost', text: '暂停 24 小时', onclick: () => pauseDnd(24) }),
      el('button', { class: 'btn ghost', text: '恢复通知', onclick: resumeDnd }),
    ]),
  ]);

  const installAction = settingAction({
    title: '安装到桌面', sub: '把 Tide 加到系统应用列表',
    onclick: async () => {
      if (!S.installPrompt) return toast('当前浏览器不支持一键安装，可用地址栏右侧的安装图标', 'error');
      S.installPrompt.prompt();
      const r = await S.installPrompt.userChoice.catch(() => null);
      if (r && r.outcome === 'accepted') toast('已添加到桌面', 'success');
      S.installPrompt = null;
    },
  });
  const updateAction = settingAction({
    title: '检查更新', sub: '刷新离线缓存与版本',
    onclick: async () => {
      const reg = await navigator.serviceWorker?.getRegistration();
      if (!reg) return toast('当前环境没有启用离线缓存', 'error');
      await reg.update().catch(() => {});
      toast('已检查更新，刷新后生效', 'success');
    },
  });

  const groups = [
    {
      id: 'general', label: '通用',
      items: [
        profileHead,
        ...(!S.me.isGuest ? [identityActions(S.me)] : []),
        avatarRow,
        fieldRow('昵称', nameInput),
        fieldRow('状态', statusInput),
        fieldRow('个人简介', bioInput),
        themePicker,
        settingToggle({ title: '消息提示音', sub: '收到新消息时播放声音', input: soundToggle }),
        settingToggle({ title: '桌面通知', sub: '在系统通知栏提醒新消息', input: notifyToggle }),
      ],
    },
    { id: 'notify', label: '通知与免打扰', items: [dndBlock, pushBlock] },
    {
      id: 'privacy', label: '隐私与安全',
      items: [
        visibilityPicker,
        settingToggle({ title: '发送「正在输入」状态', input: typingToggle }),
        ...(S.me.isGuest ? [] : [
          pwBlock,
          settingAction({ title: '两步验证', sub: '登录时额外要求动态验证码', id: 'btn-totp-settings', onclick: openTotpSettings }),
          settingAction({ title: '通行密钥', sub: '系统钥匙串、指纹或安全密钥登录', id: 'btn-webauthn-settings', onclick: openWebauthnSettings }),
          emailBlock(),
          e2eBlock,
        ]),
      ],
    },
    {
      id: 'devices', label: '设备',
      items: [
        S.me.isGuest ? el('p', { class: 'hint', text: '访客账号不展示登录设备' }) : sessionsBlock(),
      ],
    },
    {
      id: 'data', label: '数据与存储',
      items: [
        installAction,
        updateAction,
        el('p', { class: 'hint', text: '消息在本机浏览器保留最近会话；服务端只存必要的会话与消息记录。' }),
      ],
    },
    {
      id: 'about', label: '关于',
      items: [
        el('div', { class: 'setting-row' }, [
          el('div', { class: 'setting-row__text' }, [
            el('strong', { text: 'Tide 版本' }),
            el('span', { text: S.meta.version || '1.30.0' }),
          ]),
          el('div', { class: 'setting-row__right', text: '开源预览' }),
        ]),
        settingAction({
          title: '退出登录', danger: true,
          onclick: async () => {
            try { await api.post('/api/auth/logout'); } catch { /* ignore */ }
            setToken('');
            location.reload();
          },
        }),
        S.me.role === 'admin' ? settingAction({
          title: '管理后台',
          onclick: () => { closeModal(); openAdmin(); },
        }) : null,
      ],
    },
  ];

  const shell = el('div', { class: 'settings-shell' });
  const nav = el('nav', { class: 'settings-nav' });
  const panes = [];
  const backSvg = '<svg viewBox="0 0 24 24"><path d="M15 18l-6-6 6-6"/></svg>';
  const chevronSvg = '<svg viewBox="0 0 24 24"><path d="m9 18 6-6-6-6"/></svg>';
  const logoutFlow = async () => {
    try { await api.post('/api/auth/logout'); } catch { /* ignore */ }
    setToken('');
    location.reload();
  };
  const profileCard = el('button', {
    class: 'settings-profile-card', onclick: () => showGroup('general'),
  }, [
    avatarEl(S.me, 'lg'),
    el('div', { class: 'settings-profile-card__info' }, [
      el('strong', { text: S.me.displayName || S.me.username || '我' }),
      el('span', { text: S.me.statusText || S.me.username || '在线' }),
    ]),
    el('span', { class: 'settings-profile-card__chevron', html: chevronSvg }),
  ]);
  groups.forEach((g, idx) => {
    const btn = el('button', {
      class: 'settings-nav__item', dataset: { group: g.id },
      onclick: () => showGroup(g.id),
    }, [
      el('span', { class: 'settings-nav__icon', html: SETTING_ICONS[g.id] }),
      el('span', { text: g.label }),
    ]);
    nav.append(btn);
    const pane = el('div', { class: 'settings-pane', dataset: { group: g.id }, hidden: '' });
    const head = el('div', { class: 'settings-pane__head' }, [
      el('button', { class: 'settings-pane__back icon-btn', html: backSvg, onclick: () => backToNav() }),
      el('span', { class: 'settings-pane__title', text: g.label }),
    ]);
    const section = el('div', { class: 'setting-section' }, g.items.filter(Boolean));
    pane.append(head, el('h4', { class: 'setting-section__title', text: g.label }), section);
    panes.push(pane);
    if (idx === 0) { pane.hidden = false; btn.classList.add('active'); }
  });
  nav.prepend(profileCard);
  const logoutRow = el('button', { class: 'settings-nav__logout', onclick: logoutFlow }, [
    el('span', { text: '退出登录' }),
  ]);
  nav.append(logoutRow);
  shell.append(nav, ...panes);

  const modalRef = openModal({
    title: primary ? '我的' : '设置',
    wide: true, primary,
    body: [shell],
  });
  const headTitle = modalRef.modal.querySelector('.modal-head h3');
  const headBack = el('button', { class: 'icon-btn settings-head-back', html: backSvg, onclick: backToNav });
  modalRef.modal.querySelector('.modal-head').prepend(headBack);
  if (primary) backToNav();

  function showGroup(id) {
    const group = groups.find((g) => g.id === id);
    [...nav.children].forEach((b) => b.classList.toggle('active', b.dataset.group === id));
    panes.forEach((p) => { p.hidden = p.dataset.group !== id; });
    shell.classList.add('settings-shell--detail');
    if (group) headTitle.textContent = group.label;
    headBack.classList.add('show');
  }
  function backToNav() {
    shell.classList.remove('settings-shell--detail');
    panes.forEach((p) => { p.hidden = true; });
    [...nav.children].forEach((b) => b.classList.remove('active'));
    headTitle.textContent = primary ? '我的' : '设置';
    headBack.classList.remove('show');
  }
}


function openCreateRoom(channel = false) {
  const name = el('input', { placeholder: '例如：周末组队', maxlength: '60' });
  const topic = el('input', { placeholder: '一句话说明这个房间聊什么', maxlength: '200' });
  const category = el('select', {}, [
    el('option', { value: 'general', text: '日常' }),
    el('option', { value: 'tech', text: '技术' }),
    el('option', { value: 'game', text: '游戏' }),
    el('option', { value: 'study', text: '学习' }),
    el('option', { value: 'random', text: '其他' }),
  ]);
  const isPrivate = el('input', { type: 'checkbox' });
  const isChannel = el('input', { type: 'checkbox' });
  const password = el('input', { type: 'password', placeholder: '留空表示仅凭邀请加入' });
  isChannel.checked = channel === true;
  const pwField = el('label', { class: 'field', hidden: true }, [el('span', { text: '房间密码' }), password]);
  isPrivate.addEventListener('change', () => { pwField.hidden = !isPrivate.checked; });

  const { close } = openModal({
    title: channel === true ? '创建频道' : '新建房间',
    body: [
      el('label', { class: 'field' }, [el('span', { text: '房间名' }), name]),
      el('label', { class: 'field' }, [el('span', { text: '话题' }), topic]),
      el('label', { class: 'field' }, [el('span', { text: '分类' }), category]),
      el('label', { class: 'row' }, [isPrivate, el('span', { text: '私密房间（不出现在公共列表）' })]),
      el('label', { class: 'row' }, [isChannel, el('span', { text: '广播频道（仅房主 / 管理员可发言）' })]),
      pwField,
    ],
    footer: [
      el('button', { class: 'btn ghost', text: '取消', onclick: () => closeModal() }),
      el('button', {
        class: 'btn primary', text: '创建',
        onclick: async () => {
          if (!name.value.trim()) return toast('请填写房间名', 'error');
          try {
            const r = await api.post('/api/rooms', {
              name: name.value.trim(),
              topic: topic.value.trim(),
              category: category.value,
              isPrivate: isPrivate.checked,
              kind: isChannel.checked ? 'channel' : 'room',
              password: password.value,
            });
            upsertRoom(r.room);
            close();
            openRoom(r.room.id);
            toast('房间创建成功', 'success');
          } catch (e) { toast(e.message, 'error'); }
        },
      }),
    ],
  });
}

function openComposeMenu() {
  const actions=[
    ['btn-new-dm','edit','发起私信','通过昵称或用户名找人',openNewDm],
    ['btn-new-group','members','发起群聊','邀请好友创建私密群',openCreateGroup],
    ['btn-new-room','thread','新建房间','创建一个多人讨论空间',openCreateRoom],
    ['btn-new-channel','broadcast','创建频道','向订阅者发布消息',()=>openCreateRoom(true)],
  ];
  openModal({title:'发起会话',modalClass:'inbox-actions',body:actions.map(([id,icon,label,desc,fn])=>{
    const row=menuRow(icon,label,desc,fn);row.id=id;return row;
  })});
}

async function openBrowseRooms(mode='all', options={}) {
  const primary = options.primary === true;
  const saved = primary ? primaryMemory.get('discover') : null;
  let section=saved?.section || (mode==='channels'?'channels':'all'), rooms=[];
  const input=el('input',{type:'search',placeholder:'搜索名称或简介','aria-label':'查找房间或频道',value:saved?.query || ''});
  const tabs=el('div',{class:'social-tabs discover-tabs'});
  const list=el('div',{class:'discover-list'});
  const view=openModal({title:'发现',modalClass:'discover-modal',focusClose:isMobile(),primary,
    onClose:()=>{if(primary) primaryMemory.set('discover',{section,query:input.value,top:view.bodyEl.scrollTop});},
    body:[el('div',{class:'friend-search'},[input]),tabs,list],
    footer:[el('button',{class:'btn',text:'创建频道',onclick:()=>openCreateRoom(true)}),
      el('button',{class:'btn primary',text:'新建房间',onclick:()=>openCreateRoom()})]});
  function render(){
    const q=input.value.trim().toLowerCase();
    tabs.replaceChildren(...[['all','全部'],['channels','频道'],['rooms','房间'],['joined','已加入']].map(([id,text])=>
      el('button',{text,'aria-pressed':String(section===id),onclick:()=>{section=id;render();}})));
    list.replaceChildren();
    const matches=rooms.filter(r=>(section==='all'||(section==='joined'?r.joined:section==='channels'?r.kind==='channel':r.kind!=='channel'))
      && [r.name,r.topic,r.description].some(v=>v?.toLowerCase().includes(q)));
    for(const joined of [false,true]){
      const group=matches.filter(r=>!!r.joined===joined);
      if(!group.length)continue;
      list.append(el('h4',{text:(joined?'已加入':'可以加入')+' · '+group.length}));
      for(const room of group)list.append(roomOption(room,joined));
    }
    if(!matches.length)list.append(el('p',{class:'contact-empty',text:q?'没有匹配的结果':'暂无可显示的内容'}));
  }
  async function load(){
    list.replaceChildren(el('p',{class:'hint',text:'正在加载…'}));
    try{
      rooms=(await api.get('/api/rooms')).rooms.filter(r=>!r.isDm && (!r.isPrivate||r.joined));
      if(view.modal.isConnected) {
        render();
        if(saved) view.bodyEl.scrollTop = saved.top;
      }
    } catch(e) {
      list.replaceChildren(el('p',{class:'hint',text:e.message}),el('button',{class:'btn',text:'重试',onclick:load}));
    }
  }
  input.oninput=render;
  await load();
}

function roomOption(room, joined) {
  return el('button', {
    class: 'room-option',
    onclick: async () => {
      if (joined) { closeModal(); return openRoom(room.id); }
      if (room.kind === 'channel' && !room.isPrivate) return openChannelPreview(room);
      if (room.isPrivate && room.hasPassword) {
        closeModal();
        return promptJoinRoom(room.id);
      }
      try {
        const r = await api.post(`/api/rooms/${room.id}/join`, {});
        upsertRoom(r.room);
        closeModal();
        openRoom(room.id);
        toast(`已加入 ${room.name}`, 'success');
      } catch (e) { toast(e.message, 'error'); }
    },
  }, [
    roomAvatar(room),
    el('span', { class: 'info' }, [
      el('strong', { text: room.name }),
      el('span', { text: room.topic || `${room.memberCount} 位成员` }),
    ]),
    el('span', { class: 'tag', text: joined ? '进入' : room.kind==='channel'?'预览':'加入' }),
  ]);
}

function openChannelPreview(room) {
  const entries = el('div', { class:'channel-preview-posts', 'aria-label':'最近发布' });
  const status = el('p', { class:'hint', role:'status' });
  const join = el('button', { type:'button', class:'btn primary', text:'订阅频道' });
  const controller = new AbortController();
  const meta = [`${room.memberCount} 位订阅者`, '公开频道'].join(' · ');
  const view = openModal({
    title:room.name, modalClass:'channel-preview-modal', focusClose:true,
    body:[
      el('div', { class:'channel-preview-head' }, [roomAvatar(room), el('div', {}, [
        el('p', { class:'hint', text:meta }),
        el('p', { text:room.description || room.topic || '频道只有管理员可以发布。' }),
      ])]),
      el('h4', { text:'最近发布' }), status, entries,
    ],
    footer:[
      el('button', { type:'button', class:'btn ghost', text:'返回发现', onclick:()=>openBrowseRooms('channels') }),
      join,
    ],
    onClose:()=>controller.abort(),
  });
  const show = (text) => { status.textContent=text; status.hidden=!text; };
  async function load() {
    show('正在加载最近发布…');
    entries.replaceChildren();
    try {
      const result = await api.get(`/api/rooms/${room.id}/messages?limit=20`, { signal:controller.signal });
      if (!view.modal.isConnected) return;
      // Only show a short, passive preview; no hidden messages, discussions or embeds.
      const recent = result.messages.filter(m=>!m.deletedAt && !m.burned && !m.threadRoot).slice(-4).reverse();
      for (const m of recent) entries.append(el('article', { class:'channel-preview-post' }, [
        el('time', { datetime:new Date(m.createdAt).toISOString(), text:fullTime(m.createdAt) }),
        el('p', { text:m.body?.trim().slice(0,300) || (m.attachment || m.attachments?.length ? '附件 · 进入频道后查看' : '进入频道后查看') }),
      ]));
      show(recent.length ? '' : '暂时没有可预览的发布。');
    } catch (e) {
      if (e.name === 'AbortError' || !view.modal.isConnected) return;
      show('暂时加载不了最近发布。');
      entries.append(el('button', { type:'button', class:'btn', text:'重试预览', onclick:load }));
    }
  }
  join.onclick = async () => {
    if (join.disabled) return;
    join.disabled=true;
    join.textContent='正在订阅…';
    try {
      const result=await api.post(`/api/rooms/${room.id}/join`,{});
      upsertRoom(result.room);
      if (!view.modal.isConnected) return;
      view.close();
      openRoom(room.id);
      toast(`已订阅 ${room.name}`, 'success');
    } catch (e) {
      if (!view.modal.isConnected) return;
      show(e.message || '订阅失败，请重试。');
      join.disabled=false;
      join.textContent='订阅频道';
    }
  };
  void load();
}

const isFriendGroup = room => !!room?.isPrivate && !room.isDm && room.kind !== 'channel' && room.category === 'friend-group';
let friendContacts = [];
let friendRevision = 0;
let repaintFriends = null;
let repaintPrimaryFriends = null;
function repaintFriendViews() {
  repaintFriends?.();
  repaintPrimaryFriends?.();
}

const friendIndex = new Map();
function localName(user) {
  return friendIndex.get(user?.id)?.alias || user?.displayName || user?.username || '';
}

function openFriendPreferences(user, back) {
  const current = friendIndex.get(user.id);
  if (!current) return;
  const alias = el('input',{id:'friend-alias',type:'text',maxlength:32,autocomplete:'off',
    value:current.alias || '',placeholder:user.displayName || user.username});
  const star = el('input',{id:'friend-star',type:'checkbox',checked:current.starred});
  const hint = el('span',{class:'alias-length'});
  const error = el('p',{class:'hint',role:'alert',hidden:true});
  const save = el('button',{class:'btn primary',text:'保存'});
  const remove = el('button',{class:'remove-contact',text:'删除好友'});
  const cancel = el('button',{class:'btn',text:'取消',onclick:back});
  const view = openModal({title:'好友设置',modalClass:'friend-preferences',focusClose:isMobile(),
    body:[
      el('div',{class:'group-hero'},[avatarEl(user,'sm'),el('div',{},[
        el('strong',{text:user.displayName || user.username}),el('span',{text:'@'+user.username})])]),
      el('label',{class:'field'},[el('span',{class:'alias-heading'},[el('strong',{text:'备注名'}),hint]),alias]),
      el('label',{class:'star-setting'},[el('span',{},[el('strong',{text:'星标好友'}),
        el('small',{text:'在好友列表和选人时优先显示'})]),star]),
      el('p',{class:'hint',text:'仅自己可见，自动同步到你的其他设备。清空备注即可恢复原昵称。'}),error,
    ],footer:[remove,cancel,save]});
  const validate = () => {
    hint.textContent = alias.value.length + ' / 32';
    save.disabled = alias.value.trim() === (current.alias || '') && star.checked === current.starred;
  };
  alias.oninput = star.onchange = validate;
  alias.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) save.click(); };
  validate();
  const commit = async deleting => {
    if (deleting && !confirm(`确定删除好友「${user.displayName}」（@${user.username}）？备注和星标将清空，既有私信和群聊保留。`)) return;
    const controls = [alias,star,save,remove,cancel];
    controls.forEach(node => node.disabled = true);
    try {
      const endpoint = '/api/friends/' + user.id;
      if (deleting) await api.del(endpoint);
      else await api.put(endpoint+'/preferences',{alias:alias.value,starred:star.checked});
      const ok = await refreshFriends();
      if (!view.modal.isConnected) return;
      if (deleting) openFriends(); else back();
      toast(ok ? (deleting ? '已删除好友' : '已保存好友设置') : '已提交，请重新打开好友列表刷新');
    } catch(e) {
      error.hidden = false; error.textContent = e.message;
      controls.forEach(node => node.disabled = false);
      validate();
    }
  };
  save.onclick = () => commit(false);
  remove.onclick = () => commit(true);
}

function initFriends() {
  friendRevision++;
  friendContacts = [];
  friendIndex.clear();
  syncFriendBadge();
  void refreshFriends();
}
function syncFriendBadge() {
  const count = friendContacts.filter(c => c.status === 'incoming').length;
  const badge = $('#friend-pending-count');
  if (!badge) return;
  badge.hidden = !count;
  badge.textContent = count > 99 ? '99+' : count;
  $('#btn-friends').setAttribute('aria-label', count ? `通讯录，${count} 条待处理申请` : '通讯录');
}
async function refreshFriends() {
  if (!S.me) return false;
  const owner = S.me.id;
  const revision = ++friendRevision;
  try {
    const result = await api.get('/api/friends');
    if (S.me?.id === owner && revision === friendRevision) {
      const changed = result.contacts.length !== friendContacts.length || result.contacts.some((entry,index) => {
        const before = friendContacts[index];
        return entry.alias !== before?.alias || entry.starred !== before?.starred || entry.status !== before?.status || ['id','displayName','username','avatarUrl','avatarColor']
          .some(key => entry.user[key] !== before?.user[key]);
      });
      friendContacts = result.contacts;
      syncFriendBadge();
      if (changed) {
        friendIndex.clear();
        for (const item of friendContacts) if (item.status === 'friend') friendIndex.set(item.user.id,item);
        repaintFriendViews();
        renderRoomList();
        if (S.room?.isDm) renderTopbar();
        refreshGroupInfo?.();
      }
    }
    return true;
  } catch { return false; }
}
function contactIdentity(user) {
  const entry = friendIndex.get(user.id);
  return [avatarEl(user, 'sm'), el('span', { class:'contact-label' }, [
    el('strong', { title:localName(user) },[
      entry?.starred ? el('span',{class:'friend-star',text:'★',title:'星标好友'}) : null,localName(user)]),
    el('span', { text:(entry?.alias ? user.displayName + ' · ' : '') + '@' + user.username }),
  ])];
}

function openFriends(options = {}) {
  const primary = options.primary === true;
  const saved = primary ? primaryMemory.get('friends') : null;
  const input = el('input', { type:'search', placeholder:'用户名或昵称', maxlength:50, 'aria-label':'搜索要添加的好友' });
  const form = el('form', { class:'friend-search' }, [
    input, el('button', { type:'submit', class:'btn', text:'找人' }),
  ]);
  const results = el('section', { class:'contact-section', 'aria-label':'搜索结果', hidden:true });
  const contacts = el('div', { class:'contact-sections' });
  const tabs = el('div', { class:'social-tabs', role:'group', 'aria-label':'通讯录筛选' });
  let section = saved?.section || options.section || 'all';
  input.value = saved?.query || options.query || '';
  const status = el('p', { class:'hint', role:'status', hidden:true });
  const busy = new Set();
  let found = saved?.found || null, searchLabel = saved?.searchLabel || '', sequence = 0;
  if (saved?.showResults) results.hidden = false;
  const view = openModal({ title:primary?'通讯录':'好友', modalClass:'friends-modal', focusClose:isMobile(), primary,
    body:[tabs, form, status, results, contacts], onClose:() => {
      if (primary) {
        primaryMemory.set('friends',{
          section, query:input.value, top:view.bodyEl.scrollTop,
          showResults:!results.hidden && searchLabel !== '正在查找…', found, searchLabel,
        });
        repaintPrimaryFriends = null;
      } else repaintFriends = null;
      sequence++;
    },
    footer:[el('button', { class:'btn primary', text:'发起群聊', onclick:openCreateGroup })],
  });
  const report = (text) => { status.textContent = text; status.hidden = !text; };
  const action = (id, className, label, fn) => el('button', {
    type:'button', class:`btn ${className}`, text:label, disabled:busy.has(id),
    onclick:async (event) => {
      if (busy.has(id)) return;
      const b = event.currentTarget;
      busy.add(id); b.disabled = true; report('');
      try { await fn(); }
      catch (e) { if (view.modal.isConnected) report(e.message || '操作失败，请重试'); }
      finally {
        busy.delete(id);
        if (view.modal.isConnected) {
          for (const node of view.modal.querySelectorAll(`[data-contact-id="${id}"] button`)) node.disabled = false;
        }
      }
    },
  });
  const change = async (fn, notice) => {
    await fn();
    if (view.modal.isConnected) report(await refreshFriends() ? notice : '已提交，暂时不能刷新列表');
  };
  const row = (user, state) => {
    const id = user.id, endpoint = '/api/friends/' + id;
    const buttons = [];
    if (state === 'incoming') {
      buttons.push(action(id, 'primary', '同意', () => change(() => api.post(endpoint + '/accept'), '已添加好友')));
      buttons.push(action(id, 'ghost', '拒绝', () => change(() => api.del(endpoint), '已拒绝申请')));
    } else if (state === 'outgoing') {
      buttons.push(action(id, 'ghost', '撤回申请', () => change(() => api.del(endpoint), '已撤回申请')));
    } else if (state === 'friend') {
      buttons.push(action(id, '', '私信', async () => {
        const { room } = await api.post('/api/dm/' + id);
        if (!view.modal.isConnected) return;
        upsertRoom(room);
        view.close();
        openRoom(room.id);
      }));
      buttons.push(action(id, 'ghost edit-contact', '设置', () =>
        openFriendPreferences(user, () => primary ? closeModal() : openFriends({section,query:input.value}))));
    } else buttons.push(action(id, 'primary', '加好友', () => change(() => api.post(endpoint + '/request'), '已更新好友申请')));
    return el('div', { class:'contact-row', dataset:{ contactId:id, contactStatus:state || 'none' } },
      [el('button',{class:'contact-open',onclick:()=>openProfileModal(user)},contactIdentity(user)), el('div', { class:'contact-actions' }, buttons)]);
  };
  const render = () => {
    if (!view.modal.isConnected) return;
    contacts.replaceChildren();
    const groups = sortRooms(S.rooms.filter(r => isFriendGroup(r) && r.joined));
    const requests = friendContacts.filter(c => c.status !== 'friend').length;
    const query = input.value.trim().replace(/^@/, '').toLowerCase();
    const entries = [['all','全部',friendContacts.length],['friend','好友',friendContacts.length-requests],
      ['requests','申请',requests],['groups','群聊',groups.length]];
    tabs.replaceChildren(...entries.map(([id,label,count]) => el('button', {
      type:'button', text:label + ' ' + count, 'aria-pressed':String(section === id), onclick:() => {
        section = id; sequence++; input.value = ''; results.hidden = true; report('');
        render(); tabs.querySelector('[aria-pressed="true"]').focus();
      },
    })));
    input.placeholder = section === 'groups' ? '搜索群名称' : '备注、昵称或用户名';
    input.setAttribute('aria-label', section === 'groups' ? '搜索群名称' : '搜索要添加的好友');
    form.querySelector('button').hidden = section === 'groups';
    if (section === 'groups') {
      for (const room of groups.filter(r => r.name.toLowerCase().includes(query))) {
        contacts.append(el('button', { class:'contact-row group-link', onclick:() => {
          view.close(); openRoom(room.id);
        } }, [
          roomAvatar(room),
          el('span', { class:'contact-label' }, [el('strong', { text:room.name }),
            el('span', { text:room.myRole === 'owner' ? '我管理的群' : '我加入的群' })]),
          el('span', { text:'进入 ›' }),
        ]));
      }
      if (!contacts.children.length) contacts.append(el('p', { class:'contact-empty', text:query ? '没有匹配的群聊' : '还没有群聊，选两位好友发起群聊吧。' }));
      return;
    }
    for (const [key, heading] of [['incoming','收到的申请'],['outgoing','发出的申请'],['friend','我的好友']]) {
      if (section === 'requests' && key === 'friend' || section === 'friend' && key !== 'friend') continue;
      const list = friendContacts.filter(c => c.status === key && (!results.hidden || matchesContact(c.user, query))).sort(starredFirst);
      if (!list.length && key !== 'friend') continue;
      contacts.append(el('section', { class:'contact-section', 'aria-label':heading }, [
        el('h4', { text:heading }),
        ...(list.length ? list.map(c => row(c.user, key)) : [el('p', { class:'contact-empty', text:query && results.hidden ? '没有匹配的好友，点击「找人」搜索其他用户。' : '还没有好友。搜索用户名或昵称，发出一条好友申请。' })]),
      ]));
    }
    if (!contacts.children.length) contacts.append(el('p', { class:'contact-empty', text:query ? '没有匹配的申请' : '暂无好友申请' }));
    if (!results.hidden) results.replaceChildren(el('h4', { text:'搜索结果' }),
      ...(found?.length ? found.map(u => row(u, friendContacts.find(c => c.user.id === u.id)?.status))
        : [el('p', { class:'contact-empty', text:searchLabel })]));
  };
  if (primary) repaintPrimaryFriends = render; else repaintFriends = render;
  render();
  if (saved) view.bodyEl.scrollTop = saved.top;
  void refreshFriends().then(ok => { if (!ok && view.modal.isConnected) report('暂时无法加载好友，请重新打开通讯录。'); });
  input.addEventListener('input', () => { sequence++; results.hidden = true; found = null; report(''); render(); });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (section === 'groups') return;
    const q = input.value.trim().replace(/^@/, '');
    if (!q) { input.focus(); return; }
    const version = ++sequence;
    results.hidden = false; found = null; searchLabel = '正在查找…'; render();
    try {
      const { users } = await api.get('/api/users?q=' + encodeURIComponent(q));
      if (version !== sequence || !view.modal.isConnected) return;
      found = users.filter(u => u.id !== S.me?.id && !u.isBot);
      searchLabel = '没有找到匹配的用户。试试对方的完整用户名。';
    } catch(e) { if (version === sequence) searchLabel = e.message || '搜索失败，请重试。'; }
    if (version === sequence) render();
  });
}

function starredFirst(a,b) { return Number(b.starred) - Number(a.starred); }

function matchesContact(user, query) {
  return [user.username, user.displayName,friendIndex.get(user.id)?.alias].some(value => (value || '').toLowerCase().includes(query));
}

function canInviteFriends(room) {
  return isFriendGroup(room) && room.joined &&
    (room.ownerId === S.me.id || room.myRole === 'moderator' || S.me.role === 'admin');
}

function openCreateGroup() { openGroupPicker(); }

function openGroupPicker(group = null, initialId = null) {
  const min = group ? 1 : 2;
  const picks = new Set(initialId ? [initialId] : []);
  const name = el('input', { id:'group-name', maxlength:60, placeholder:'例如：周末组队' });
  const filter = el('input', { type:'search', placeholder:'搜索备注、昵称或用户名', 'aria-label':'筛选好友' });
  const chips = el('div', { class:'picked-friends', 'aria-label':'已选好友' });
  const list = el('div', { class:'contact-section group-member-list' });
  const summary = el('p', { class:'hint', role:'status' });
  const status = el('p', { class:'hint', role:'alert', hidden:true });
  const create = el('button', { type:'button', class:'btn primary', text:group ? '确认邀请' : '创建群聊', disabled:true });
  let saving = false, loading = true, excluded = new Set();
  const submitState = () => {
    summary.textContent = loading ? '正在加载…' : `已选 ${picks.size} 人 · 可选 ${min}–19 人`;
    create.disabled = saving || loading || (!group && !name.value.trim()) || picks.size < min;
  };
  const view = openModal({ title:group ? '邀请好友入群' : '发起群聊', modalClass:'group-create-modal', focusClose:isMobile(),
    body:[
      group ? el('strong', { class:'invite-target', text:group.name }) :
        el('label', { class:'field' }, [el('span', { text:'群名称' }), name]),
      el('p', { class:'hint', text:group ? '好友会直接加入，并能查看群内历史消息。' : '这是私密群聊。创建后，选中的好友会直接加入。' }),
      el('div', { class:'friend-search' }, [filter]), chips, status, list,
    ], footer:[summary, create], onClose:() => { repaintFriends = null; },
  });
  const render = () => {
    if (!view.modal.isConnected || loading) return;
    const eligible = friendContacts.filter(c => c.status === 'friend' && !excluded.has(c.user.id)).sort(starredFirst);
    const users = new Map(eligible.map(c => [c.user.id,c.user]));
    const query = filter.value.trim().toLowerCase().replace(/^@/,'');
    const visible = eligible.filter(c => matchesContact(c.user, query));
    const updatePicks = () => {
      chips.replaceChildren();
      for (const id of picks) {
        const user = users.get(id);
        if (!user) { picks.delete(id); continue; }
        const label = localName(user);
        chips.append(el('button', { text:label + ' ×', 'aria-label':'取消选择 ' + label, disabled:saving,
          onclick:() => { picks.delete(id); status.hidden = true; render(); filter.focus(); } }));
      }
      submitState();
    };
    list.replaceChildren(el('h4', { text:`可选好友 · ${visible.length}` }));
    if (!visible.length) {
      list.append(el('p', { class:'contact-empty', text:query ? '没有匹配的好友' :
        group ? '没有可邀请的好友，群内成员已自动排除。' : '好友同意申请后，就会出现在这里。' }));
      if (!eligible.length) list.append(el('button', { class:'btn', type:'button', text:'去加好友', onclick:openFriends }));
    }
    for (const { user } of visible) {
      const checkbox = el('input', { type:'checkbox', value:user.id, disabled:saving, 'aria-label':localName(user) });
      checkbox.checked = picks.has(user.id);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked && picks.size >= 19) {
          checkbox.checked = false;
          status.textContent = '每次最多选 19 位好友。'; status.hidden = false;
        } else {
          checkbox.checked ? picks.add(user.id) : picks.delete(user.id);
          status.hidden = true;
        }
        updatePicks();
      });
      list.append(el('label', { class:'contact-row group-pick' }, [...contactIdentity(user), checkbox]));
    }
    updatePicks();
  };
  repaintFriends = render;
  async function load() {
    loading = true; submitState(); status.hidden = true;
    try {
      const [ok, detail] = await Promise.all([refreshFriends(), group && api.get('/api/rooms/' + group.id + '/members')]);
      if (!ok) throw Error('暂时无法加载好友');
      if (group) excluded = new Set(detail.members.map(m => m.id));
      loading = false; render();
    } catch (e) {
      summary.textContent = '加载失败';
      status.textContent = e.message; status.hidden = false;
      list.replaceChildren(el('button', { class:'btn', text:'重试', onclick:load }));
    }
  }
  void load();
  filter.addEventListener('input', render);
  name.addEventListener('input', submitState);
  create.addEventListener('click', async () => {
    if (create.disabled) return;
    saving = true; status.hidden = true; name.disabled = true; render();
    try {
      const memberIds = [...picks];
      const { room, added } = group
        ? await api.post('/api/groups/' + group.id + '/members', { memberIds })
        : await api.post('/api/groups', { name:name.value.trim(), memberIds });
      if (!view.modal.isConnected) return;
      upsertRoom(room);
      view.close();
      if (!group) openRoom(room.id);
      toast(group ? (added.length ? `已邀请 ${added.length} 位好友入群` : '所选好友已在群内') : '群聊已创建', 'success');
    } catch (e) {
      if (view.modal.isConnected) { status.textContent = e.message; status.hidden = false; }
      if (e.code === 'not_friend') void refreshFriends();
    } finally { saving = false; name.disabled = false; render(); }
  });
}

async function openNewDm() {
  const input = el('input', { placeholder: '搜索用户名或昵称' });
  const results = el('div', { class: 'search-results' });
  const secretToggle = el('input', { type: 'checkbox' });
  const ttlSelect = el('select', { hidden: true }, [
    el('option', { value: '60', text: '1 分钟后消失' }),
    el('option', { value: '3600', text: '1 小时后消失' }),
    el('option', { value: '86400', text: '1 天后消失' }),
    el('option', { value: '604800', text: '7 天后消失' }),
  ]);
  ttlSelect.value = '3600';
  secretToggle.addEventListener('change', () => { ttlSelect.hidden = !secretToggle.checked; });
  const secretRow = el('label', { class: 'row setting-row' }, [
    secretToggle, el('span', { text: '秘密会话（端到端加密，消息自动消失，不可转发 / 导出）' }),
  ]);
  const ttlRow = el('label', { class: 'field', hidden: true }, [el('span', { text: '消失时长' }), ttlSelect]);
  secretToggle.addEventListener('change', () => { ttlRow.hidden = !secretToggle.checked; });
  const { bodyEl } = openModal({
    title: '发起私信',
    body: [
      el('div', { class: 'search-input-wrap' }, [input]),
      secretRow, ttlRow, results,
    ],
  });
  const search = debounce(async () => {
    try {
      const r = await api.get(`/api/users?q=${encodeURIComponent(input.value)}`);
      results.innerHTML = '';
      for (const u of r.users.filter((x) => x.id !== S.me.id)) {
        results.append(el('div', {
          class: 'room-option',
          onclick: async () => {
            try {
              const dm = await api.post(`/api/dm/${u.id}`, {
                secret: secretToggle.checked,
                ttlSeconds: secretToggle.checked ? Number(ttlSelect.value) : undefined,
              });
              upsertRoom(dm.room);
              closeModal();
              openRoom(dm.room.id);
            } catch (e) { toast(e.message, 'error'); }
          },
        }, [avatarEl(u, 'sm'), el('span', { class: 'info' }, [
          el('strong', { text: u.displayName }),
          el('span', { text: `@${u.username} · ${u.presence === 'online' ? '在线' : '离线'}` }),
        ])]));
      }
    } catch (e) { results.innerHTML = ''; results.append(el('p', { class: 'hint', text: e.message })); }
  }, 220);
  input.addEventListener('input', search);
  search();
  setTimeout(() => input.focus(), 40);
}

function openEditHistory(msg) {
  const { bodyEl } = openModal({
    title: '编辑历史',
    wide: true,
    body: [el('p', { class: 'hint', text: '加载中…' })],
  });
  api.get(`/api/messages/${msg.id}/edits`).then((r) => {
    bodyEl.innerHTML = '';
    const currentBox = el('div', { class: 'edit-version current' }, [
      el('div', { class: 'edit-version-head' }, [
        el('strong', { text: '当前版本' }),
        el('span', { text: r.current.editedAt ? fullTime(r.current.editedAt) : fullTime(r.current.createdAt) }),
      ]),
      el('div', { class: 'edit-version-body' }),
    ]);
    const currentBody = currentBox.querySelector('.edit-version-body');
    if (looksEncrypted(r.current.body)) currentBody.textContent = '端到端加密消息，只在原设备解密';
    else currentBody.innerHTML = renderMarkdown(r.current.body, { meName: S.me.username });
    bodyEl.append(currentBox);

    if (!r.history.length) {
      bodyEl.append(el('p', { class: 'hint', text: '这条消息还没有被编辑过。' }));
      return;
    }
    bodyEl.append(el('h4', { text: `历史版本（${r.history.length}）` }));
    for (const item of r.history) {
      const editor = item.editor ? item.editor.displayName || item.editor.username : '未知用户';
      const box = el('div', { class: 'edit-version' }, [
        el('div', { class: 'edit-version-head' }, [
          el('strong', { text: editor }),
          el('span', { text: item.editedAt ? fullTime(item.editedAt) : '' }),
        ]),
        el('div', { class: 'edit-version-body' }),
      ]);
      const body = box.querySelector('.edit-version-body');
      if (looksEncrypted(item.body)) body.textContent = '端到端加密消息，只在原设备解密';
      else body.innerHTML = renderMarkdown(item.body, { meName: S.me.username });
      bodyEl.append(box);
    }
  }).catch((e) => {
    bodyEl.innerHTML = '';
    bodyEl.append(el('p', { class: 'hint', text: e.message }));
  });
}

function openBookmarksModal() {
  const input = el('input', { placeholder: '在收藏里搜索…' });
  const roomSel = el('select', {});
  roomSel.append(el('option', { value: '', text: '全部房间' }));
  for (const r of [...S.rooms, ...S.dms]) {
    const label = r.isDm
      ? `私信：${r.peer ? localName(r.peer) : '（已注销）'}`
      : `# ${r.name}`;
    roomSel.append(el('option', { value: String(r.id), text: label }));
  }
  const results = el('div', { class: 'search-results bookmark-list' }, [
    el('p', { class: 'hint', text: '加载中…' }),
  ]);
  let seq = 0;
  const load = debounce(async () => {
    const mine = ++seq;
    const q = input.value.trim();
    const roomId = roomSel.value;
    try {
      const url = `/api/bookmarks?q=${encodeURIComponent(q)}${roomId ? `&roomId=${encodeURIComponent(roomId)}` : ''}`;
      const r = await api.get(url);
      if (mine !== seq) return;
      results.innerHTML = '';
      if (!r.bookmarks.length) {
        results.append(el('p', { class: 'hint', text: q || roomId ? '没有匹配的收藏消息' : '还没有收藏消息。点消息右下角的星标就能收藏。' }));
        return;
      }
      for (const m of r.bookmarks) {
        const item = el('div', {
          class: 'search-hit bookmark-item',
          role: 'button',
          tabindex: '0',
          title: '跳到这条消息',
          onclick: () => {
            closeModal();
            openRoom(m.roomId, m.id);
          },
        }, [
          el('div', { class: 'meta' }, [
            m.roomName ? el('span', { class: 'room', text: `# ${m.roomName}` }) : null,
            el('span', { text: m.user ? m.user.displayName : '系统' }),
            el('span', { text: fullTime(m.createdAt) }),
            el('button', {
              class: 'mini-btn bookmark-remove',
              text: '取消收藏',
              title: '取消收藏',
              onclick: async (ev) => {
                ev.stopPropagation();
                try {
                  await api.del(`/api/messages/${m.id}/bookmark`);
                  toast('已取消收藏');
                  load();
                } catch (e) { toast(e.message, 'error'); }
              },
            }),
          ]),
          el('p', {
            html: looksEncrypted(m.body)
              ? '端到端加密消息，收藏后仍只在原设备解密'
              : highlight(m.body, q),
          }),
        ]);
        item.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); item.click(); }
        });
        results.append(item);
      }
    } catch (e) {
      if (mine !== seq) return;
      results.innerHTML = '';
      results.append(el('p', { class: 'hint', text: e.message }));
    }
  }, 220);
  S.bookmarkRefresh = load;
  openModal({
    title: '我的收藏',
    wide: true,
    onClose: () => { if (S.bookmarkRefresh === load) S.bookmarkRefresh = null; },
    body: [
      el('div', { style: { display: 'flex', gap: '8px' } }, [
        el('div', { class: 'search-input-wrap', style: { flex: '1' } }, [
          el('svg', { viewBox: '0 0 24 24', html: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>' }),
          input,
        ]),
        roomSel,
      ]),
      results,
    ],
  });
  input.addEventListener('input', load);
  roomSel.addEventListener('change', load);
  load();
  setTimeout(() => input.focus(), 50);
}

let historyListener = null;
function openHistory(initial = {}) {
  const room = S.room;
  if (!room?.joined || room.secretChat) return;
  showHistory({room, members:S.members, me:S.me, name:localName, openModal, initial,
    subscribe:fn=>{ historyListener=fn; },
    jump:id=>{
      if (S.roomId !== room.id) return;
      if (filterActive()) openRoom(room.id,id,false,true);
      else focusMessageNode(id);
    },
    bookmark:async m=>{
      try {
        const path='/api/messages/'+m.id+'/bookmark';
        const {bookmarked}=await (m.bookmarked ? api.del(path) : api.post(path));
        if (S.roomId !== room.id) return;
        updateMessage({id:m.id,bookmarked});
        historyListener?.({type:'bookmark',id:m.id,value:bookmarked});
      } catch(e) { toast(e.message,'error'); }
    },
  });
}

function openSearch(initialScope = 'all') {
  if (!S.me || D.app.hidden) return;
  const actions = [
    ['新建房间', '创建', 'edit', openCreateRoom],
    ['好友', '好友申请和联系人', 'members', openFriends],
    ['发起群聊', '选好友创建私密群聊', 'members', openCreateGroup],
    ['发起私信', '联系人', 'members', openNewDm],
    ['浏览房间', '加入', 'search', openBrowseRooms],
    ...(S.room?.joined && !S.room.secretChat ? [['聊天记录','图片 文件 链接 语音','archive',()=>openHistory()]] : []),
    ['我的收藏', '收藏夹', 'star', openBookmarksModal],
    ['管理文件夹', '会话分组', 'archive', openFolderModal],
    ['个人设置', '资料与主题', 'settings', openSettings],
  ].map(([label, hint, icon, run]) => ({ label, hint, svg: MENU_ICONS[icon], run }));
  showSearch({
    personAvatar:user=>avatarEl(user,'sm'), profile:openProfileModal,
    relationship:id=>id===S.me.id?'我':friendIndex.has(id)?'好友':'查看名片',
    roomId: S.roomId, currentOnly: initialScope === 'room', avatar: roomAvatar, actions, openModal,
    history: S.room?.joined && !S.room.secretChat ? () => openHistory() : null,
    chats: sortRooms(allChats()).map(chat => chat.isDm
      ? {...chat,contactAlias:friendIndex.get(chat.peer?.id)?.alias} : chat),
    go: (id, message) => openRoom(id, message),
  });
}

function openPollModal() {
  const q = el('input', { placeholder: '投票主题' });
  const opts = el('textarea', { rows: '4', placeholder: '每行一个选项（至少 2 个）' });
  const multiple = el('input', { type: 'checkbox' });
  const { close } = openModal({
    title: '发起投票',
    body: [
      el('label', { class: 'field' }, [el('span', { text: '问题' }), q]),
      el('label', { class: 'field' }, [el('span', { text: '选项' }), opts]),
      el('label', { class: 'row' }, [multiple, el('span', { text: '允许多选' })]),
    ],
    footer: [
      el('button', { class: 'btn ghost', text: '取消', onclick: () => closeModal() }),
      el('button', {
        class: 'btn primary', text: '发起',
        onclick: async () => {
          const options = opts.value.split('\n').map((s) => s.trim()).filter(Boolean);
          if (!q.value.trim() || options.length < 2) return toast('请填写问题和至少两个选项', 'error');
          try {
            const r = await api.post(`/api/rooms/${S.roomId}/polls`, {
              question: q.value.trim(), options, multiple: multiple.checked,
            });
            if (!S.byId.has(r.message.id)) appendMessageNode(r.message, true);
            scrollToBottom();
            closeModal();
          } catch (e) { toast(e.message, 'error'); }
        },
      }),
    ],
  });
}


/* --------------------------- 审计日志面板 --------------------------- */

const AUDIT_CATS = [
  ['', '全部分类'], ['auth', '认证'], ['content', '内容'], ['admin', '管理'],
  ['data', '数据'], ['security', '安全'], ['general', '通用'],
];
const AUDIT_LEVELS = [['', '全部级别'], ['info', '提示'], ['warn', '警告'], ['alert', '告警']];
const AUDIT_LEVEL_TEXT = { info: '提示', warn: '警告', alert: '告警' };

async function renderAuditPanel(host) {
  host.append(el('h3', { text: '安全审计' }));
  const catSel = el('select', { class: 'input' }, AUDIT_CATS.map(([v, t]) => el('option', { value: v, text: t })));
  const levelSel = el('select', { class: 'input' }, AUDIT_LEVELS.map(([v, t]) => el('option', { value: v, text: t })));
  const actionInput = el('input', { class: 'input', placeholder: '动作，如 login.fail' });
  const actorInput = el('input', { class: 'input', placeholder: '操作人 ID 或用户名' });
  const qInput = el('input', { class: 'input', placeholder: '对象 / 元数据 / IP 关键词' });
  const rangeSel = el('select', { class: 'input' }, [
    el('option', { value: '', text: '全部时间' }),
    el('option', { value: '1', text: '最近 24 小时' }),
    el('option', { value: '7', text: '最近 7 天' }),
    el('option', { value: '30', text: '最近 30 天' }),
  ]);
  const countEl = el('span', { class: 'hint', text: '' });
  const tableWrap = el('div');
  const moreBtn = el('button', { class: 'btn ghost', text: '加载更多', style: { display: 'none' } });
  let offset = 0;

  const filters = () => {
    const f = { category: catSel.value, level: levelSel.value, action: actionInput.value.trim(), actor: actorInput.value.trim(), q: qInput.value.trim() };
    if (rangeSel.value) f.since = String(Date.now() - Number(rangeSel.value) * 86400000);
    return f;
  };
  const toQuery = (f, extra = {}) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(f)) if (v) p.set(k, v);
    for (const [k, v] of Object.entries(extra)) p.set(k, v);
    return p.toString();
  };

  async function load(reset) {
    if (reset) offset = 0;
    const data = await api.get(`/api/admin/audit?${toQuery(filters(), { limit: 50, offset })}`);
    if (reset) tableWrap.innerHTML = '';
    countEl.textContent = `共 ${data.total} 条${data.total ? `，已显示 ${offset + data.entries.length} 条` : ''}`;
    if (!data.entries.length) {
      if (reset) tableWrap.append(el('p', { class: 'hint', text: '没有符合条件的记录' }));
      moreBtn.style.display = 'none';
      return;
    }
    if (!tableWrap.querySelector('table')) {
      const table = el('table', { class: 'table' });
      table.append(el('thead', {}, [el('tr', {}, [
        el('th', { text: '时间' }), el('th', { text: '级别' }), el('th', { text: '操作' }),
        el('th', { text: '对象' }), el('th', { text: '操作人' }), el('th', { text: '来源' }), el('th', { text: '详情' }),
      ])]));
      table.append(el('tbody', { id: 'audit-tbody' }));
      tableWrap.append(table);
    }
    const tbody = tableWrap.querySelector('#audit-tbody');
    for (const row of data.entries) {
      const meta = row.meta && typeof row.meta === 'object' ? row.meta : {};
      const metaText = Object.keys(meta).length ? JSON.stringify(meta) : '';
      tbody.append(el('tr', { class: row.level === 'alert' ? 'audit-row-alert' : '' }, [
        el('td', { style: { whiteSpace: 'nowrap' }, text: fullTime(row.created_at) }),
        el('td', {}, [el('span', { class: `tag ${row.level === 'warn' ? 'warn' : row.level === 'alert' ? 'alert' : 'info'}`, text: AUDIT_LEVEL_TEXT[row.level] || row.level })]),
        el('td', {}, [el('strong', { text: row.action }), el('div', { class: 'hint', text: row.category })]),
        el('td', { text: row.target || '—' }),
        el('td', { text: row.actor_id ? `#${row.actor_id}` : '系统' }),
        el('td', {}, [el('div', { text: row.ip || '—' }), el('div', { class: 'audit-ua', title: row.ua || '', text: row.ua || '' })]),
        el('td', {}, [el('div', { class: 'audit-meta', title: metaText, text: metaText || '—' })]),
      ]));
    }
    offset += data.entries.length;
    moreBtn.style.display = data.hasMore ? '' : 'none';
  }

  const searchBtn = el('button', {
    class: 'btn primary', text: '查询', onclick: async () => {
      try { await load(true); } catch (e) { toast(e.message, 'error'); }
    },
  });
  const exportBtn = el('button', {
    class: 'btn ghost', text: '导出 CSV', onclick: async () => {
      try {
        const res = await api.get(`/api/admin/audit.csv?${toQuery(filters())}`, { raw: true });
        const blob = await res.blob();
        const a = el('a', { href: URL.createObjectURL(blob), download: `tide-audit-${new Date().toISOString().slice(0, 10)}.csv` });
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
        toast('已开始下载', 'success');
      } catch (e) { toast(e.message, 'error'); }
    },
  });
  moreBtn.addEventListener('click', async () => {
    try { await load(false); } catch (e) { toast(e.message, 'error'); }
  });
  for (const input of [actionInput, actorInput, qInput]) {
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') searchBtn.click(); });
  }

  host.append(el('div', { class: 'audit-tools' }, [
    catSel, levelSel, rangeSel, actionInput, actorInput, qInput, searchBtn, exportBtn,
  ]));
  host.append(el('div', { class: 'admin-tools', style: { justifyContent: 'space-between', marginBottom: '6px' } }, [countEl, moreBtn]));
  host.append(tableWrap);
  try { await load(true); } catch (e) { host.append(el('p', { class: 'hint', text: e.message })); }
}

function renderAdminUsers(host) {
  const search = el('input', { class:'input', type:'search', maxlength:'50', id:'admin-user-search',
    placeholder:'用户名或昵称', 'aria-label':'搜索用户名或昵称' });
  const type = el('select', { class:'input', id:'admin-user-type', 'aria-label':'筛选账号类型' },
    [['all','全部账号'],['admin','管理员'],['member','成员'],['guest','游客'],['bot','机器人'],['banned','封禁中']]
      .map(([value,text]) => el('option', { value, text })));
  const status = el('span', { class:'hint', role:'status', id:'admin-user-status' });
  const searchForm = el('form', { class:'admin-tools admin-users-search' }, [
    search, type, el('button', { type:'submit', class:'btn', text:'搜索' }),
  ]);
  const table = el('table', { class:'table', 'aria-label':'用户管理' });
  const tbody = el('tbody');
  table.append(el('thead', {}, [el('tr', {}, ['用户','状态','注册时间','操作'].map(text => el('th', { text, scope:'col' })))]), tbody);
  const more = el('button', { type:'button', class:'btn sm', text:'加载更多账号', hidden:true, id:'admin-users-more' });
  host.append(el('h3', { text:'用户管理' }), searchForm, status,
    el('div', { class:'admin-users-table', role:'region', 'aria-label':'用户列表', tabindex:'0' }, [table]), more);

  let control = null;
  let cursor = null;
  let timer = null;
  let loaded = 0;
  const submitSearch = () => {
    clearTimeout(timer);
    void loadUsers(true);
  };
  searchForm.addEventListener('submit', event => { event.preventDefault(); submitSearch(); });
  type.addEventListener('change', submitSearch);
  search.addEventListener('input', () => {
    clearTimeout(timer);
    control?.abort();
    more.hidden = true;
    timer = setTimeout(submitSearch, 250);
  });
  more.addEventListener('click', () => void loadUsers(false));

  async function loadUsers(reset) {
    if (!host.isConnected || (!reset && (cursor === null || more.disabled))) return;
    control?.abort();
    const request = new AbortController();
    control = request;
    if (reset) {
      loaded = 0;
      cursor = null;
      tbody.replaceChildren();
      more.hidden = true;
    }
    table.setAttribute('aria-busy','true');
    status.textContent = '正在加载账号…';
    more.disabled = true;
    const params = new URLSearchParams({ q:search.value, type:type.value, limit:'20' });
    if (!reset) params.set('before', cursor);
    try {
      const data = await api.get('/api/admin/users?' + params, { signal:request.signal });
      if (request.signal.aborted || !host.isConnected) return;
      for (const u of data.users) tbody.append(userRow(u));
      loaded += data.users.length;
      cursor = data.nextBefore ?? null;
      status.textContent = loaded ? `已显示 ${loaded} 个账号` : '没有符合条件的账号';
      more.hidden = cursor === null;
    } catch (error) {
      if (!request.signal.aborted && host.isConnected) status.textContent = `加载失败：${error.message}。可再次搜索。`;
    } finally {
      if (control === request && host.isConnected) {
        table.removeAttribute('aria-busy');
        more.disabled = false;
      }
    }
  }

  function userRow(u) {
    const banned = !!(u.bannedUntil && u.bannedUntil > Date.now());
    const label = banned ? '封禁中' : u.isBot ? '机器人' : u.isGuest ? '游客' : u.role === 'admin' ? '管理员' : '成员';
    const actions = el('td', { class:'admin-user-actions' });
    const name = '@' + u.username;
    const accountRef = `${u.displayName}（${name}）`;
    const addAction = (label, ask, path, payload) => actions.append(el('button', {
      class:'mini-btn', type:'button', text:label,
      onclick: async () => {
        const argumentsForRequest = ask();
        if (argumentsForRequest === null) return;
        const buttons = [...actions.querySelectorAll('button')];
        buttons.forEach(button => { button.disabled = true; });
        try {
          await api.post(`/api/admin/users/${u.id}/${path}`, payload?.(argumentsForRequest));
          toast(`${name}：${label}成功`, 'success');
          if (host.isConnected) await loadUsers(true);
        } catch (e) { toast(e.message, 'error'); }
        finally { buttons.forEach(button => { button.disabled = false; }); }
      },
    }));
    if (u.id !== S.me.id && !u.isBot) {
      if (banned) addAction('解封', () => confirm(`确定解封 ${accountRef}？`) ? true : null, 'unban');
      else addAction('封禁 24 小时', () => prompt(`封禁 ${accountRef} 的原因`, '违反社区规范'), 'ban',
        reason => ({ hours:24, reason }));
      if (!u.isGuest && (!banned || u.role === 'admin')) {
        const role = u.role === 'admin' ? 'user' : 'admin';
        const action = role === 'admin' ? '设为管理员' : '取消管理员';
        addAction(action, () => confirm(`确定对 ${accountRef} 执行「${action}」？对方需要重新登录。`) ? true : null, 'role',
          () => ({ role }));
      }
    }
    if (u.totpEnabled) addAction('重置两步验证', () => confirm(`确定重置 ${accountRef} 的两步验证？对方需要重新设置。`) ? true : null, 'totp-reset');
    if (!actions.children.length) actions.textContent = u.id === S.me.id ? '当前账号' : '无可用操作';
    return el('tr', { dataset:{ userId:u.id } }, [
      el('td', {}, [el('strong', { text:u.displayName }), el('div', { class:'admin-user-handle', text:name })]),
      el('td', {}, [el('span', { class:`tag ${u.role === 'admin' && !banned ? 'admin' : ''}`, text:label })]),
      el('td', { text:fullTime(u.createdAt).slice(0,10) }), actions,
    ]);
  }

  void loadUsers(true);
  return () => { clearTimeout(timer); control?.abort(); };
}

async function openAdmin() {
  let stopUsers = () => {};
  const { bodyEl } = openModal({ title: '管理后台', wide: true, body: [el('p', { class: 'hint', text: '加载中…' })],
    onClose: () => stopUsers() });
  try {
    const stats = await api.get('/api/admin/stats');
    if (!bodyEl.isConnected) return;
    bodyEl.replaceChildren();
    const grid = el('div', { class: 'stat-grid' });
    const entries = [
      ['用户', stats.users], ['在线', stats.online], ['房间', stats.rooms],
      ['私信会话', stats.dms], ['消息总数', stats.messages], ['24h 消息', stats.messagesToday],
      ['文件', stats.uploads], ['封禁中', stats.banned],
    ];
    for (const [label, value] of entries) {
      grid.append(el('div', { class: 'stat-card' }, [el('span', { text: label }), el('strong', { text: value })]));
    }
    bodyEl.append(grid);
    stopUsers = renderAdminUsers(bodyEl);

    const broadcastRow = el('div', { class: 'admin-tools' }, [
      el('input', { class: 'input', placeholder: '给全站发一条系统公告…', maxlength: '300', id: 'admin-broadcast-input' }),
      el('button', {
        class: 'btn primary',
        text: '发送公告',
        onclick: async (ev) => {
          const input = ev.target.parentElement.querySelector('input');
          const text = input.value.trim();
          if (!text) return toast('先写点内容');
          try {
            await api.post('/api/admin/broadcast', { body: text });
            input.value = '';
            toast('公告已发送');
          } catch (e) { toast(e.message); }
        },
      }),
    ]);
    bodyEl.append(el('h3', { text: '系统公告' }), broadcastRow);

    await renderAuditPanel(bodyEl);
  } catch (e) {
    bodyEl.innerHTML = '';
    bodyEl.append(el('p', { class: 'hint', text: e.message }));
  }
}

/* ------------------------------- 事件绑定 ------------------------------- */

let appBound = false;
function bindAppEvents() {
  if (appBound) return;
  appBound = true;
  bindNotificationCenter();
  D.connectionRetry.addEventListener('click', () => {
    if (S.socket?.status === 'online') void recoverRoomMessages(S.socket);
    else S.socket?.reconnectNow();
  });

  D.btnRetrySend.addEventListener('click', () => void retryPendingText());
  D.btnDismissSend.addEventListener('click', () => {
    const pending = S.pendingText.get(S.roomId);
    if (!pending || pending.running) return;
    S.pendingText.delete(S.roomId);
    syncSendState();
    toast('已停止重试。再次发送前，请先核对聊天记录。');
  });

  const composer = D.composer;
  composer.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitMessage();
  });

  D.composerInput.addEventListener('input', () => {
    syncSendState();
    onMentionInput();
    if (S.roomId) {
      drafts.edit(S.roomId, D.composerInput.value);
      sendTyping();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) drafts.flush(S.roomId);
  });

  D.composerInput.addEventListener('keydown', (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (onMentionKey(ev)) { ev.preventDefault(); return; }
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.altKey && (ev.ctrlKey || ev.metaKey || !touchComposer())) {
      ev.preventDefault();
      submitMessage();
    }
    if (ev.key === 'ArrowUp' && !D.composerInput.value && S.messages.length) {
      const lastMine = [...S.messages].reverse().find((m) => m.userId === S.me.id && !m.deletedAt);
      if (lastMine) {
        ev.preventDefault();
        D.composerInput.value = lastMine.body;
        D.composerInput.dispatchEvent(new Event('input'));
      }
    }
    if (ev.key === 'Escape') cancelComposerReply();
  });

  $('#btn-cancel-reply')?.addEventListener('click', () => cancelComposerReply({ refocus: true }));

  $('#btn-emoji')?.addEventListener('click', () => openEmojiPanel());
  $('#btn-emoji-compact')?.addEventListener('click', () => openEmojiPanel());

  $('#filter-clear')?.addEventListener('click', () => clearFilter());
  D.filterSave?.addEventListener('click', () => openFilterMenu());

  // 语音：触摸按住说话，桌面点击开始/停止
  const voiceBtn = $('#btn-voice') || D.btnVoice;
  if (voiceBtn) {
    const touch = window.matchMedia && window.matchMedia('(hover: none)').matches;
    if (touch) {
      voiceBtn.addEventListener('pointerdown', (ev) => { ev.preventDefault(); startVoice(); });
      voiceBtn.addEventListener('pointerup', (ev) => { ev.preventDefault(); stopVoice(false); });
      voiceBtn.addEventListener('pointercancel', () => stopVoice(true));
      voiceBtn.addEventListener('pointerleave', () => { if (REC.active) stopVoice(false); });
    } else {
      voiceBtn.addEventListener('click', () => { if (REC.active) stopVoice(false); else startVoice(); });
    }
  }

  $('#upload-cancel')?.addEventListener('click', () => {
    if (S.uploadAbort) S.uploadAbort.abort();
  });
  // 「＋」溢出菜单：语音 / 投票 / 定时，点击外部或 Esc 收起
  const moreBtn = $('#btn-composer-more');
  const extraTools = $('#composer-extra');
  const setTools = open => {
    extraTools.hidden = !open;
    moreBtn.setAttribute('aria-expanded', String(open));
  };
  moreBtn.addEventListener('click', () => setTools(extraTools.hidden));
  document.addEventListener('click', ev => {
    if (!moreBtn.contains(ev.target)) setTools(false);
  });
  document.addEventListener('keydown', ev => {
    if (ev.key === 'Escape' && !extraTools.hidden) { setTools(false); moreBtn.focus(); }
  });
  syncSendState();
  $('#btn-attach')?.addEventListener('click', () => D.fileInput.click());
  D.fileInput.addEventListener('change', () => {
    if (D.fileInput.files.length) uploadFiles([...D.fileInput.files]);
    D.fileInput.value = '';
  });

  // 拖拽上传：整个输入条是高亮落点
  const dropZone = D.composer;
  if (dropZone) {
    const highlight = (on) => dropZone.classList.toggle('dragover', on);
    ['dragenter', 'dragover'].forEach((type) => dropZone.addEventListener(type, (ev) => {
      if ([...(ev.dataTransfer?.types || [])].includes('Files')) { ev.preventDefault(); highlight(true); }
    }));
    ['dragleave', 'dragend'].forEach((type) => dropZone.addEventListener(type, () => highlight(false)));
    dropZone.addEventListener('drop', (ev) => {
      highlight(false);
      const files = [...(ev.dataTransfer?.files || [])];
      if (!files.length) return;
      ev.preventDefault();
      uploadFiles(files);
    });
  }
  // 粘贴截图先在本地预览，保留输入框中的文字
  D.composerInput.addEventListener('paste', (ev) => {
    const files = [...(ev.clipboardData?.files || [])];
    if (!files.length) return;
    ev.preventDefault();
    uploadFiles(files);
  });

  $('#btn-poll')?.addEventListener('click', openPollModal);
  $('#btn-schedule')?.addEventListener('click', openScheduleModal);
  $('#btn-compose').addEventListener('click',openComposeMenu);
  $('#nav-messages').addEventListener('click',()=>isMobile()?selectMobilePrimary('messages'):selectInbox('all'));
  $('#archive-entry').addEventListener('click',()=>selectInbox(S.activeFolder==='archive'?'all':'archive'));
  $('#btn-browse-rooms')?.addEventListener('click',()=>isMobile()?selectMobilePrimary('discover'):openBrowseRooms());
  $('#btn-friends')?.addEventListener('click',()=>isMobile()?selectMobilePrimary('friends'):openFriends());
  $('#btn-settings')?.addEventListener('click',()=>isMobile()?selectMobilePrimary('settings'):openSettings());
  window.matchMedia('(max-width: 760px)').addEventListener?.('change', e=>{
    if (!S.me) return;
    if (!e.matches) resetMobilePrimary();
    else if (!D.app.classList.contains('in-chat') && mobileTabFromHash()) selectMobilePrimary(mobileTabFromHash(), false);
  });
  $('#btn-me')?.addEventListener('click', openSettings);

  (function initSidebarResizer() {
    const resizer = $('#sidebar-resizer');
    if (!resizer) return;
    const saved = Number(localStorage.getItem('tide.sidebar-w'));
    if (saved >= 240 && saved <= 360) {
      document.documentElement.style.setProperty('--sidebar-w', `${saved}px`);
    }
    let dragging = false;
    resizer.addEventListener('pointerdown', (e) => {
      dragging = true;
      resizer.classList.add('dragging');
      resizer.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    resizer.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const w = Math.min(360, Math.max(240, e.clientX - $('.primary-nav').offsetWidth));
      document.documentElement.style.setProperty('--sidebar-w', `${w}px`);
    });
    resizer.addEventListener('pointerup', () => {
      dragging = false;
      resizer.classList.remove('dragging');
      const w = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-w'));
      if (w >= 240 && w <= 360) localStorage.setItem('tide.sidebar-w', String(Math.round(w)));
    });
  })();
  $('#btn-open-search')?.addEventListener('click', () => openSearch());
  $('#btn-room-search')?.addEventListener('click', () => openSearch('room'));
  $('#btn-bookmarks')?.addEventListener('click', openBookmarksModal);
  $('#btn-pins')?.addEventListener('click', openPinsModal);
  $('#btn-threads')?.addEventListener('click', openThreadsModal);
  $('#btn-room-menu')?.addEventListener('click', openRoomMenu);

  $('#room-identity').addEventListener('click', () => {
    if (isFriendGroup(S.room)) openGroupInfo();
    else if (S.room?.isDm && S.room.peer) openProfileModal(S.room.peer);
    else D.app.classList.add('members-open');
  });
  $('#btn-members')?.addEventListener('click', () => {
    D.app.classList.toggle('members-open');
  });
  $$('[data-close-members]').forEach((b) => b.addEventListener('click', () => D.app.classList.remove('members-open')));
  $('#btn-drawer')?.addEventListener('click', () => openModal({
    title: 'Tide', modalClass: 'app-menu',
    body: [
      menuRow('edit', '新建房间', '', openCreateRoom),
      menuRow('search', '浏览房间', '', openBrowseRooms),
      menuRow('members', '好友', '', openFriends),
      menuRow('members', '发起群聊', '', openCreateGroup),
      menuRow('members', '发起私信', '', openNewDm),
      menuRow('star', '我的收藏', '', openBookmarksModal),
      menuRow('archive', '管理文件夹', '', openFolderModal),
      menuRow('settings', '个人设置', '', openSettings),
    ],
  }));
  $('#btn-back')?.addEventListener('click', backToList);
  $$('[data-close-drawer]').forEach((b) => b.addEventListener('click', () => closeDrawer()));

  window.addEventListener('popstate', (e) => {
    const st = e.state;
    if (!st || st.tide === 'list') {
      if (isMobile()) selectMobilePrimary(st?.tab || mobileTabFromHash() || 'messages',false);
      else showList();
      return;
    }
    if (st.tide === 'room') {
      D.app.classList.add('in-chat');
      const id = Number(st.roomId);
      if (id) openRoom(id, null, false);
    }
  });

  D.messages.addEventListener('scroll', throttle(() => {
    const wasAtBottom = S.atBottom;
    S.atBottom = isNearBottom() && !S.around;
    setJump(S.atBottom ? 0 : Number(D.jumpCount.textContent || 0));
    if (!wasAtBottom && S.atBottom) markRead();
  }, 120));

  D.jumpLatest.addEventListener('click', () => {
    if (S.around) openRoomForce(S.roomId);
    else { scrollToBottom(); markRead(); }
  });

  D.avatarInput.addEventListener('change', async () => {
    const file = D.avatarInput.files[0];
    D.avatarInput.value = '';
    if (!file) return;
    try {
      const att = await api.upload(file);
      await api.patch('/api/me', { avatarUrl: att.url });
      S.me.avatarUrl = att.url;
      renderMe();
      toast('头像已更新', 'success');
    } catch (e) { toast(e.message, 'error'); }
  });

  $('#btn-call-audio')?.addEventListener('click', () => startCallFlow('audio'));
  $('#btn-call-video')?.addEventListener('click', () => startCallFlow('video'));
  $('#call-banner-join')?.addEventListener('click', () => {
    if (!S.roomId) return;
    ensureCallManager().joinRoom(S.roomId, { media: 'audio' });
  });
  $('#call-hangup')?.addEventListener('click', () => { if (S.call) S.call.leave('你挂断了通话'); else endCallUI(); });
  $('#call-mute')?.addEventListener('click', (ev) => {
    if (!S.call) return;
    const muted = S.call.toggleMute();
    ev.currentTarget.classList.toggle('off', muted);
    ev.currentTarget.textContent = muted ? '已静音' : '麦克风';
  });
  $('#call-camera')?.addEventListener('click', async (ev) => {
    if (!S.call) return;
    const off = await S.call.toggleCamera();
    ev.currentTarget.classList.toggle('off', off);
    ev.currentTarget.textContent = off ? '摄像头' : '关摄像头';
  });
  $('#call-screen')?.addEventListener('click', async (ev) => {
    if (!S.call) return;
    try {
      const on = await S.call.toggleScreen();
      ev.currentTarget.classList.toggle('off', on);
      ev.currentTarget.textContent = on ? '停止共享' : '共享屏幕';
    } catch (e) { toast(e.message, 'error'); }
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.isComposing) return;
    if (actionSheet) {
      if (ev.key === 'Escape') { ev.preventDefault(); closeActionSheet(); }
      return;
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
      ev.preventDefault();
      openSearch();
    }
    if (ev.key === 'Escape') {
      if (activeModal) closeModal();
      else if (isMobile() && mobilePrimary !== 'messages' && !D.app.classList.contains('in-chat')) selectMobilePrimary('messages');
      else D.app.classList.remove('drawer-open', 'members-open');
    }
  });

  window.addEventListener('focus', () => { if (S.roomId && S.atBottom) markRead(); });

  // Follow the real viewport for the keyboard, but do not treat pinch-zoom as a keyboard resize.
  const vv = window.visualViewport;
  let viewportFrame = null;
  const keyboardInput = node => node === D.composerInput || !!node?.closest('.discussion-modal textarea, #mobile-primary-host :is(input:not([type=checkbox]), textarea)');
  const applyViewport = () => {
    viewportFrame = null;
    syncComposerKeys();
    if (vv && Math.abs(vv.scale - 1) > .02) return;
    const anchor = composerAnchor();
    const root = document.documentElement;
    const h = Math.round(vv?.height ?? window.innerHeight);
    const top = isMobile() ? Math.max(0, Math.round(vv?.offsetTop || 0)) : 0;
    if (h > 0) root.style.setProperty('--vv-h', `${h}px`);
    root.style.setProperty('--vv-top', `${top}px`);
    root.classList.toggle('tide-keyboard', isMobile() && keyboardInput(document.activeElement) &&
      Math.max(root.clientHeight, window.innerHeight) - h > 110);
    if (S.roomId && !D.composer.hidden) {
      syncSendState();
      preserveComposerAnchor(anchor);
    }
  };
  const queueViewport = () => {
    if (viewportFrame === null) viewportFrame = requestAnimationFrame(applyViewport);
  };
  vv?.addEventListener('resize', queueViewport);
  vv?.addEventListener('scroll', queueViewport);
  window.addEventListener('resize', queueViewport);
  for (const event of ['focusin', 'focusout']) {
    document.addEventListener(event, ({ target }) => { if (keyboardInput(target)) queueViewport(); });
  }
  applyViewport();

  window.addEventListener('hashchange', () => {
    const invite = inviteFromHash(location.hash);
    if (invite) return void openInviteLink(invite);
    if (activeModal?.backdrop.classList.contains('invite-join-modal')) closeModal();
    if (!S.me) { $('#auth-invite-hint').hidden = true; return; }
    if (isMobile() && mobileTabFromHash()) return selectMobilePrimary(mobileTabFromHash(), false);
    const handle=handleFromHash(location.hash);
    if(handle) return void openHandle(handle);
    const m = /^#\/room\/(\d+)(?:\?m=(\d+))?/.exec(location.hash);
    if (!m) return;
    const id = Number(m[1]);
    const focus = m[2] ? Number(m[2]) : null;
    if (id !== S.roomId || focus) openRoom(id, focus, false);
  });

  // 粘性滚动
  new MutationObserver(() => { if (S.atBottom) scrollToBottom(); }).observe(D.messages, { childList: true });

  setInterval(() => { if (S.typing.size) renderTyping(); }, 2000);
}

function closeDrawer() {
  D.app.classList.remove('drawer-open', 'members-open');
}

function showList() {
  cancelRoomMedia();
  closeDrawer();
  closeActionSheet();
  D.app.classList.remove('in-chat');
  drafts.flush(S.roomId);
  renderRoomList();
}

function backToList() {
  if (!isMobile()) return;
  if (history.state?.canBack) history.back();
  else {
    history.replaceState({ tide: 'list', tab: mobilePrimary }, '', location.pathname + location.search + mobileTabs[mobilePrimary].hash);
    showList();
  }
}

/* ------------------------------- 通话 ------------------------------- */

function startCallTimer() {
  if (S.callTimer || !S.call?.startedAt) return;
  const render = () => {
    if (!S.call?.startedAt || !D.callTimer) return;
    const sec = Math.floor((Date.now() - S.call.startedAt) / 1000);
    D.callTimer.textContent = `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  };
  render();
  S.callTimer = setInterval(render,1000);
}
function stopCallTimer() {
  if (S.callTimer) { clearInterval(S.callTimer); S.callTimer = null; }
}

function ensureCallManager() {
  if (!S.call) {
    S.call = new CallManager({
      socket: S.socket,
      onUpdate: renderCall,
      onIncoming: showIncomingCall,
      onEnd: reason => { endCallUI(); if (reason && reason !== '你挂断了通话') toast(reason); },
    });
  } else {
    S.call.socket = S.socket;
  }
  return S.call;
}

function bindCallEvents(socket) {
  socket.on('call:invite', msg=>{if(S.socket===socket) ensureCallManager().noteIncoming(msg);});
  socket.on('call:offer', (msg) => {
    if (socket !== S.socket) return;
    const mgr = ensureCallManager();
    mgr.onOffer(msg).catch((e) => toast(e.message || '通话连接失败', 'error'));
  });
  socket.on('call:answer', (msg) => {
    if (S.call) S.call.onAnswer(msg).catch(() => {});
  });
  socket.on('call:ice', (msg) => {
    if (S.call) S.call.onIce(msg).catch(() => {});
  });
  socket.on('call:joined', (msg) => {
    if (S.call) S.call.onJoined(msg).catch((e) => toast(e.message || '加入通话失败', 'error'));
  });
  socket.on('call:state', (msg) => {
    if (S.socket !== socket || !msg?.roomId) return;
    if (msg.participants?.length) S.roomCalls.set(msg.roomId,msg);
    else if (S.roomCalls.get(msg.roomId)?.callId === msg.callId) S.roomCalls.delete(msg.roomId);
    if (msg.roomId === S.roomId) renderCallBanner();
  });
  socket.on('call:left', (msg) => {
    if (S.socket !== socket) return;
    if (S.call?.mode === 'room' && S.call.roomId === msg.roomId && S.call.callId === msg.callId) {
      S.call.onPeerLeft(msg);
    }
  });
  socket.on('call:reject', (msg) => {
    if (S.socket !== socket || !S.call?.matchesDirect(msg)) return;
    toast(msg.reason === 'busy' ? '对方正在通话中' :
      msg.reason === 'unavailable' ? '暂时无法建立通话' : '对方拒绝了通话', 'error');
    S.call.cleanup();
    endCallUI();
  });
  socket.on('call:hangup', msg => {
    if (S.socket === socket) S.call?.onRemoteHangup(msg);
  });
}

function renderCallBanner() {
  if (!D.callBanner) return;
  const inCall = !!(S.call && S.call.active);
  const participants = S.roomCalls.get(S.roomId)?.participants || [];
  if (!participants.length || inCall) {
    D.callBanner.hidden = true;
    return;
  }
  D.callBanner.hidden = false;
  D.callBannerText.textContent = `${participants.length} 人正在房间里通话`;
}

function callTile(user, stream, { screen = false, state = '' } = {}, tile = null) {
  if (!tile) {
    const video = el('video',{autoplay:true,playsinline:true,hidden:true});
    const audio = el('audio',{autoplay:true,hidden:true});
    const avatar = el('div',{class:'call-avatar'});
    const name = el('span',{class:'call-name'});
    const stateBadge = el('span',{class:'call-badge',hidden:true});
    const playback = el('button',{class:'btn call-play',type:'button',text:'点此播放通话声音',hidden:true});
    tile = el('div',{class:'call-tile',dataset:{userId:user.id}},[video,audio,avatar,name,stateBadge,playback]);
  }
  const video = tile.querySelector('video'), audio = tile.querySelector('audio');
  const avatar = tile.querySelector('.call-avatar'), name = tile.querySelector('.call-name');
  const stateBadge = tile.querySelector('.call-badge'), playback = tile.querySelector('.call-play');
  const hasVideo = !!stream?.getVideoTracks().length;
  const target = hasVideo ? video : stream?.getAudioTracks().length ? audio : null;
  video.hidden = !hasVideo;
  avatar.hidden = hasVideo;
  const label = user.displayName || user.username || '用户';
  avatar.textContent = label.slice(0,1);
  avatar.style.background = user.avatarColor || '';
  name.textContent = label;
  stateBadge.textContent = screen ? '屏幕共享' : state === 'ringing' ? '呼叫中' : state && state !== 'connected' ? '连接中' : '';
  stateBadge.hidden = !stateBadge.textContent;
  for (const media of [video,audio]) if (media !== target && media.srcObject) media.srcObject = null;
  if (!target) playback.hidden = true;
  if (target && target.srcObject !== stream) {
    target.srcObject = stream;
    playback.hidden = true;
    const play = () => target.play().then(()=>{
      if (target.srcObject === stream) playback.hidden = true;
    }).catch(()=>{
      if (target.srcObject === stream && tile.isConnected) playback.hidden = false;
    });
    playback.onclick = () => void play();
    void play();
  }
  return tile;
}

function renderCall(snap) {
  if (!snap) return;
  if (snap.phase === 'fallback') {
    // SFU 连不上时明确告诉用户已经回退，不静默降级
    toast(snap.message || 'SFU 连接失败，已回退到点对点模式', 'error');
    return;
  }
  if (snap.phase === 'error') {
    toast(snap.message, 'error');
    endCallUI();
    return;
  }
  if (!snap.active) {
    endCallUI();
    return;
  }
  D.callOverlay.hidden = false;

  // 远端：按 userId 复用 DOM，避免每次刷新重建导致视频闪烁
  const grid = D.callRemotes;
  const seen = new Set();
  for (const p of snap.peers) {
    seen.add(String(p.user.id));
    const tile = grid.querySelector(`.call-tile[data-user-id="${p.user.id}"]`);
    const current = callTile(p.user,p.stream,{screen:p.screen,state:p.state},tile);
    if (!tile) grid.append(current);
  }
  for (const tile of [...grid.children]) {
    if (!seen.has(tile.dataset.userId)) tile.remove();
  }
  if (!snap.peers.length) {
    if (!grid.querySelector('.call-waiting')) {
      grid.append(el('div', { class: 'call-waiting call-tile' }, [
        el('div', { class: 'call-avatar', text: '…' }),
        el('span', { class: 'call-name', text: '等待其他人加入' }),
      ]));
    }
  } else {
    grid.querySelector('.call-waiting')?.remove();
  }

  // 本地画面
  const local = snap.screenStream || snap.localStream;
  const localVideo = !!(local && local.getVideoTracks().length);
  const localMedia = localVideo ? local : null;
  if (D.callLocal.srcObject !== localMedia) {
    D.callLocal.srcObject = localMedia;
    if (localVideo) D.callLocal.play?.().catch(() => {});
  }
  D.callLocal.style.display = localVideo ? '' : 'none';

  const transportTag = snap.transport && snap.transport.id === 'sfu' ? ' · SFU' : '';
  D.callPeer.textContent = (snap.mode === 'room'
    ? (S.room ? S.room.name : '房间通话')
    : (snap.peers[0]?.user.displayName || '通话')) + transportTag;
  startCallTimer();
  if (D.callStats) {
    if (snap.stats && snap.peers.length) {
      const st = snap.stats;
      D.callStats.hidden = false;
      D.callStats.className = `call-stats ${st.quality}`;
      if (D.callStatsText) D.callStatsText.textContent = `RTT ${st.rtt ?? '—'}ms · 丢包 ${st.loss}%`;
    } else {
      D.callStats.hidden = true;
    }
  }

  const connected = snap.peers.filter((p) => p.state === 'connected').length;
  D.callState.textContent = snap.mode === 'room'
    ? `${snap.peers.length} 人 · ${connected} 人已连接${snap.screenOn ? ' · 正在共享屏幕' : ''}`
    : (connected ? '已连接' : snap.peers.some(p=>p.state==='ringing') ? '正在等待对方接听…' : '正在连接…');
}

function showIncomingCall(msg) {
  if (msg.type === 'already_active') return toast('你已经在通话中', 'error');
  if (!msg.from) return;
  D.callOverlay.hidden = false;
  D.callRemotes.innerHTML = '';
  D.callPeer.textContent = msg.from.displayName || '来电';
  D.callState.textContent = msg.media === 'video' ? '邀请你视频通话…' : '邀请你语音通话…';
  const box = D.callIncoming;
  box.hidden = false;
  box.innerHTML = '';
  const accept = el('button', { class: 'call-btn', text: '接听' });
  const reject = el('button', { class: 'call-btn danger', text: '拒绝' });
  accept.addEventListener('click', async () => {
    box.hidden = true;
    try {
      await ensureCallManager().accept(msg);
    } catch (e) {
      toast(e.message || '接听失败', 'error');
      endCallUI();
    }
  });
  reject.addEventListener('click', () => {
    ensureCallManager().rejectInvite('declined');
    box.hidden = true;
    endCallUI();
  });
  box.append(accept, reject);
}

function endCallUI() {
  stopCallTimer();
  if (D.callTimer) D.callTimer.textContent = '00:00';
  D.callOverlay.hidden = true;
  D.callRemotes.innerHTML = '';
  D.callLocal.srcObject = null;
  D.callIncoming.hidden = true;
  D.callIncoming.innerHTML = '';
  for (const id of ['#call-mute', '#call-camera', '#call-screen']) {
    const btn = $(id);
    if (btn) btn.classList.remove('off');
  }
  renderCallBanner();
}

function startCallFlow(media) {
  if (S.socket?.status !== 'online') return toast('实时连接尚未恢复，请稍后再发起通话', 'error');
  if (!S.roomId) return;
  if (!navigator.mediaDevices?.getUserMedia) return toast('当前浏览器不支持通话（需要 HTTPS 或 localhost）', 'error');
  if (S.room?.isDm) {
    const peer = S.room.peer;
    if (peer) return startCallWith(peer, media);
    return toast('没有找到通话对象', 'error');
  }
  // 普通房间：加入房间通话（多人 mesh）
  ensureCallManager().joinRoom(S.roomId, { media });
}

async function startCallWith(peer, media) {
  const socket = S.socket, accountId = S.me?.id;
  if (socket?.status !== 'online') return toast('实时连接尚未恢复，请稍后再发起通话','error');
  if (!navigator.mediaDevices?.getUserMedia) return toast('当前浏览器不支持通话（需要 HTTPS 或 localhost）','error');
  if (S.call?.active || S.call?.mode || S.call?.pendingInvite) return toast('已经在通话中','error');
  const mgr = ensureCallManager();
  try {
    let dm = S.dms.find(entry=>entry.peer?.id === peer.id);
    if (!dm) {
      dm = (await api.post('/api/dm/'+peer.id,{})).room;
      if (S.me?.id !== accountId) return;
      upsertRoom(dm);
    }
    if (S.socket !== socket || socket.status !== 'online' || S.me?.id !== accountId) {
      return toast('实时连接尚未恢复，请稍后再发起通话','error');
    }
    closeDrawer();
    await mgr.callUser(peer,{media,roomId:dm.id});
  } catch(e) { toast(e.message || '无法发起通话','error'); }
}
