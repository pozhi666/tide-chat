/* SFU 客户端：RTC_TRANSPORT=sfu 时，浏览器不与其他参与者直连，
   而是和媒体服务器建立一个信令 WebSocket，媒体由服务器转发。
   契约（服务端 server/sfu-client.js 与 docs/sfu.md 是同一份）：
     客户端 → 服务端  {type:'join'|'publish'|'unpublish'|'leave'|'ping'}
     服务端 → 客户端  {type:'joined'|'published'|'unpublished'|'participant:join'|
                             'participant:leave'|'pong'|'error'}
   连接 URL 用 /token 下发的地址，token 走查询串，避免额外一次握手。 */
const DEFAULT_TIMEOUT = 5000;

export class SfuError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'SfuError';
    this.code = code;
  }
}

export class SfuClient {
  constructor({ url, token, room, onEvent = () => {}, WebSocketImpl = globalThis.WebSocket, timeoutMs = DEFAULT_TIMEOUT } = {}) {
    if (!url) throw new SfuError('sfu_no_url', '没有拿到 SFU 地址');
    if (!token) throw new SfuError('sfu_no_token', '没有拿到 SFU 凭证');
    if (typeof WebSocketImpl !== 'function') throw new SfuError('sfu_no_websocket', '当前环境没有 WebSocket');
    this.url = url;
    this.token = token;
    this.room = room || '';
    this.onEvent = onEvent;
    this.WebSocketImpl = WebSocketImpl;
    this.timeoutMs = timeoutMs;
    this.ws = null;
    this._state = 'idle';
    this._waiters = new Map();
    this._seq = 0;
    this.participants = [];
  }

  get state() { return this._state; }

  _emit(event) {
    try { this.onEvent(event); } catch { /* 回调抛错不影响连接 */ }
  }

  _setState(next, detail) {
    if (this._state === next) return;
    this._state = next;
    this._emit({ type: 'state', state: next, ...detail });
  }

  _waitFor(type, timeoutMs = this.timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = ++this._seq;
      const timer = setTimeout(() => {
        this._waiters.delete(id);
        reject(new SfuError('sfu_timeout', `等待 SFU 的 ${type} 超时`));
      }, timeoutMs);
      this._waiters.set(id, { type, resolve: (msg) => { clearTimeout(timer); resolve(msg); } });
    });
  }

  _dispatch(msg) {
    for (const [id, w] of this._waiters) {
      if (w.type === msg.type) {
        this._waiters.delete(id);
        w.resolve(msg);
        return true;
      }
    }
    return false;
  }

  /** 建立信令连接并等 joined */
  async connect() {
    if (this._state === 'connected') return { participants: this.participants, room: this.room };
    this._setState('connecting');
    const sep = this.url.includes('?') ? '&' : '?';
    const wsUrl = `${this.url}${sep}room=${encodeURIComponent(this.room)}&token=${encodeURIComponent(this.token)}`;
    let ws;
    try {
      ws = new this.WebSocketImpl(wsUrl);
    } catch (e) {
      this._setState('failed', { error: e.message });
      throw new SfuError('sfu_connect_failed', e.message);
    }
    this.ws = ws;
    const joined = this._waitFor('joined');
    ws.addEventListener('open', () => { this._emit({ type: 'open' }); });
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (!msg || !msg.type) return;
      if (msg.type === 'error') {
        this._setState('failed', { error: msg.message || msg.code });
        for (const [, w] of this._waiters) w.resolve({ type: 'error', ...msg });
        this._waiters.clear();
        this._emit({ type: 'error', code: msg.code, message: msg.message });
        return;
      }
      if (msg.type === 'participant:join') this.participants.push(msg.participant);
      if (msg.type === 'participant:leave') this.participants = this.participants.filter((p) => p.id !== msg.participant?.id);
      if (!this._dispatch(msg)) this._emit(msg);
    });
    ws.addEventListener('close', () => {
      for (const [, w] of this._waiters) w.resolve({ type: 'error', code: 'sfu_closed', message: 'SFU 连接已关闭' });
      this._waiters.clear();
      if (this._state !== 'failed') this._setState('closed');
      this._emit({ type: 'closed' });
    });
    ws.addEventListener('error', () => {
      this._setState('failed', { error: 'websocket error' });
    });
    const send = () => { try { ws.send(JSON.stringify({ type: 'join', room: this.room, token: this.token })); } catch { /* ignore */ } };
    if (ws.readyState === 1) send();
    else ws.addEventListener('open', send, { once: true });

    const res = await joined.catch((e) => {
      this._setState('failed', { error: e.message });
      try { ws.close(); } catch { /* ignore */ }
      throw e;
    });
    if (res.type === 'error') {
      try { ws.close(); } catch { /* ignore */ }
      throw new SfuError(res.code || 'sfu_join_failed', res.message || 'SFU 拒绝加入');
    }
    this.participants = res.participants || [];
    this._setState('connected', { participants: this.participants });
    return { participants: this.participants, room: this.room };
  }

  /** 发布一路媒体（audio/video/screen） */
  async publish(kind = 'audio') {
    if (this._state !== 'connected') throw new SfuError('sfu_not_connected', '还没连上 SFU');
    const track = ['audio', 'video', 'screen'].includes(kind) ? kind : 'audio';
    const wait = this._waitFor('published');
    this.ws.send(JSON.stringify({ type: 'publish', kind: track }));
    const res = await wait;
    if (res.type === 'error') throw new SfuError(res.code || 'sfu_publish_failed', res.message || '发布失败');
    return { id: res.id, kind: track };
  }

  async unpublish(id) {
    if (this._state !== 'connected') return;
    this.ws.send(JSON.stringify({ type: 'unpublish', id }));
  }

  async leave() {
    if (!this.ws) return;
    try { this.ws.send(JSON.stringify({ type: 'leave' })); } catch { /* ignore */ }
    this.close();
  }

  close() {
    if (!this.ws) return;
    try { this.ws.close(); } catch { /* ignore */ }
    this.ws = null;
    this._waiters.clear();
    if (this._state !== 'failed') this._setState('closed');
  }
}

/** 工厂：便于测试注入假的 WebSocket 实现 */
export function createSfuClient(opts = {}) {
  return new SfuClient(opts);
}
