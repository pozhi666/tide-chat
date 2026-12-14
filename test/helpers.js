'use strict';
/** 测试用轻量 HTTP / WS 客户端封装 */
// 测试默认关闭备份恢复：否则临时库会被项目 data/backups 里的旧快照覆盖，出现脏用户
process.env.BACKUP_ENABLED = process.env.BACKUP_ENABLED || '0';
const { WebSocket } = require('ws');

class Client {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.token = null;
    this.user = null;
  }

  async request(method, path, body, opts = {}) {
    const headers = {};
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(this.baseUrl + path, { method, headers, body: payload, ...opts });
    if (opts.raw) return res;
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, headers: res.headers, body: data };
  }

  get(p, opts) { return this.request('GET', p, undefined, opts); }
  post(p, b) { return this.request('POST', p, b ?? {}); }
  patch(p, b) { return this.request('PATCH', p, b ?? {}); }
  put(p, b) { return this.request('PUT', p, b ?? {}); }
  del(p) { return this.request('DELETE', p); }

  async register(username, password = 'test1234', displayName) {
    const r = await this.post('/api/auth/register', { username, password, displayName });
    if (r.status !== 201) throw new Error(`register failed ${r.status}: ${JSON.stringify(r.body)}`);
    this.token = r.body.token;
    this.user = r.body.user;
    return r.body;
  }

  async login(username, password = 'test1234') {
    const r = await this.post('/api/auth/login', { username, password });
    if (r.status !== 200) throw new Error(`login failed ${r.status}: ${JSON.stringify(r.body)}`);
    this.token = r.body.token;
    this.user = r.body.user;
    return r.body;
  }

  connectWs() {
    const url = `${this.baseUrl.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(this.token)}`;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const client = { ws, queue: [], waiters: [], closed: false };
      ws.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return; }
        if (process.env.WS_DEBUG) console.log('[ws<-]', url.slice(-12), msg.type, msg.code || '', msg.message || '');
        const waiterIdx = client.waiters.findIndex((w) => w.match(msg));
        if (waiterIdx >= 0) {
          const [w] = client.waiters.splice(waiterIdx, 1);
          clearTimeout(w.timer);
          w.resolve(msg);
        } else {
          client.queue.push(msg);
        }
      });
      ws.on('error', reject);
      ws.on('close', () => { client.closed = true; });
      ws.on('open', () => resolve(client));
      client.send = (type, payload = {}) => ws.send(JSON.stringify({ type, ...payload }));
      client.waitFor = (type, timeout = 3000, predicate = () => true) => {
        const match = (m) => m.type === type && predicate(m);
        const idx = client.queue.findIndex(match);
        if (idx >= 0) return Promise.resolve(client.queue.splice(idx, 1)[0]);
        return new Promise((res, rej) => {
          const waiter = { match, resolve: res };
          waiter.timer = setTimeout(() => {
            const i = client.waiters.indexOf(waiter);
            if (i >= 0) client.waiters.splice(i, 1);
            rej(new Error(`等待 WS 消息超时: ${type}；已收到 ${client.queue.map((m) => m.type).join(',')}`));
          }, timeout);
          client.waiters.push(waiter);
        });
      };
      client.close = () => ws.close();
      client.clear = () => { client.queue.length = 0; };
    });
  }
}

module.exports = { Client };
