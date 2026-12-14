/* WebSocket 客户端：单连接、网络状态、退避重连与心跳。 */
export class Socket {
  constructor(token) {
    this.token = token;
    this.ws = null;
    this.handlers = new Map();
    this.retry = 0;
    this.closedByUser = false;
    this.heartbeat = null;
    this.connectTimer = null;
    this.retryTimer = null;
    this.lastPong = 0;
    this.status = 'idle';
    this.onOffline = () => {
      if (this.closedByUser) return;
      this.clearRetry();
      this.dropConnection();
      this.setStatus('offline');
    };
    this.onOnline = () => {
      if (!this.closedByUser && this.status !== 'online') {
        this.clearRetry();
        this.connect();
      }
    };
    this.onPageHide = event => { if (!event.persisted) this.close(); };
    window.addEventListener('pagehide', this.onPageHide);
    window.addEventListener('offline', this.onOffline);
    window.addEventListener('online', this.onOnline);
  }

  on(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type).add(fn);
    return () => this.handlers.get(type).delete(fn);
  }

  emit(type, payload) {
    const set = this.handlers.get(type);
    if (set) for (const fn of set) { try { fn(payload); } catch (e) { console.error(e); } }
    const any = this.handlers.get('*');
    if (any) for (const fn of any) { try { fn({ type, ...payload }); } catch (e) { console.error(e); } }
  }

  setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.emit('status', { status });
  }

  connect() {
    if (this.closedByUser || this.ws) return;
    this.clearRetry();
    if (navigator.onLine === false) { this.setStatus('offline'); return; }
    this.setStatus(this.retry ? 'reconnecting' : 'connecting');
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const url = `${proto}://${location.host}/ws?token=${encodeURIComponent(this.token)}`;
    let ws;
    try { ws = new WebSocket(url); } catch { this.scheduleReconnect(); return; }
    this.ws = ws;
    this.connectTimer = setTimeout(() => this.connectionLost(ws), 12000);

    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      let data;
      try { data = JSON.parse(ev.data); } catch { return; }
      if (!data || typeof data.type !== 'string') return;
      if (data.type === 'pong') { this.lastPong = Date.now(); return; }
      if (data.type === 'ready') {
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
        this.retry = 0;
        this.lastPong = Date.now();
        this.startHeartbeat();
        this.emit('ready', data);
        if (this.ws === ws) this.setStatus('online');
        return;
      }
      this.emit(data.type, data);
    });

    ws.addEventListener('close', (ev) => {
      if (this.ws !== ws) return;
      if (ev.code === 4001 || ev.code === 4003) {
        this.close();
        this.emit('session-ended', { code: ev.code });
        return;
      }
      this.connectionLost(ws);
    });
    ws.addEventListener('error', () => this.connectionLost(ws));
  }

  connectionLost(ws) {
    if (this.ws !== ws) return;
    this.dropConnection();
    this.scheduleReconnect();
  }

  dropConnection() {
    const ws = this.ws;
    this.ws = null;
    clearTimeout(this.connectTimer);
    clearInterval(this.heartbeat);
    this.connectTimer = this.heartbeat = null;
    if (ws) { try { ws.close(); } catch { /* ignore */ } }
  }

  startHeartbeat() {
    clearInterval(this.heartbeat);
    this.heartbeat = setInterval(() => {
      if (!this.ws) return;
      if (Date.now() - this.lastPong > 45000 || !this.rawSend({ type: 'ping' })) {
        this.connectionLost(this.ws);
      }
    }, 20000);
  }

  clearRetry() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  scheduleReconnect() {
    if (this.closedByUser || this.retryTimer !== null) return;
    if (navigator.onLine === false) { this.setStatus('offline'); return; }
    this.setStatus('reconnecting');
    const delay = Math.min(15000, (600 + Math.random() * 220) * Math.pow(1.7, this.retry++));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  reconnectNow() {
    if (this.closedByUser || this.status === 'online' || navigator.onLine === false) return;
    this.clearRetry();
    this.dropConnection();
    this.connect();
  }

  rawSend(obj) {
    if (this.ws?.readyState !== 1) return false;
    try { this.ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  send(type, payload = {}) {
    // 瞬时事件（正在输入、已读、通话信令）不排队，避免恢复后重放过期操作。
    return this.status === 'online' && this.rawSend({ type, ...payload });
  }

  close() {
    this.closedByUser = true;
    this.clearRetry();
    this.dropConnection();
    window.removeEventListener('pagehide', this.onPageHide);
    window.removeEventListener('offline', this.onOffline);
    window.removeEventListener('online', this.onOnline);
    this.setStatus('closed');
  }
}
