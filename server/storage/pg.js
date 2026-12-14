'use strict';
/* 同步桥：把 worker 里的 PGlite 包装成同步函数。
   主线程 worker.postMessage 下发，worker 通过 MessageChannel 回传，
   主线程用 receiveMessageOnPort + Atomics.wait 阻塞等待，于是领域层可以保持同步写法。 */
const path = require('node:path');
const { Worker, MessageChannel, receiveMessageOnPort } = require('node:worker_threads');

function createPgBackend({ dir = 'memory://', schemaSql = '', onNotice } = {}) {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(path.join(__dirname, 'pg-worker.js'), {
    workerData: { dir, schemaSql },
  });
  worker.unref();
  worker.on('error', (e) => { if (onNotice) onNotice(e); });
  worker.postMessage({ kind: 'attach', port: port2, signal }, [port2]);

  let seq = 0;
  function rpc(kind, extra = {}) {
    const id = ++seq;
    const before = Atomics.load(signal, 0);
    worker.postMessage({ kind, id, signal, ...extra });
    for (;;) {
      const got = receiveMessageOnPort(port1);
      if (got) {
        const msg = got.message;
        if (msg.id !== id) continue;
        if (!msg.ok) throw Object.assign(new Error(msg.error || 'PG 执行失败'), { pgCode: msg.code });
        return msg.result;
      }
      Atomics.wait(signal, 0, before, 500);
    }
  }

  rpc('init');

  const backend = {
    dialect: 'pg',
    isPg: true,
    all: (sql, params) => rpc('exec', { sql, params: params || [], mode: 'all' }),
    get: (sql, params) => rpc('exec', { sql, params: params || [], mode: 'get' }),
    // 写操作：需要 lastInsertRowid 时由调用方在 SQL 里带 RETURNING，这里把行里的 id 回填
    run: (sql, params) => {
      const res = rpc('exec', { sql, params: params || [], mode: 'run' });
      const row = res && res.rows && res.rows[0];
      return { changes: (res && res.changes) || 0, lastInsertRowid: row && row.id != null ? row.id : 0 };
    },
    exec: (sql) => rpc('exec', { sql, params: [], mode: 'run' }),
    tx: (fn) => {
      // 事务：回调里只收集语句，真正执行交给 worker 的一个事务
      const stmts = [];
      const collector = {
        all: (sql, params) => { const st = { sql, params: params || [], mode: 'all' }; stmts.push(st); return st; },
        get: (sql, params) => { const st = { sql, params: params || [], mode: 'get' }; stmts.push(st); return st; },
        run: (sql, params) => { const st = { sql, params: params || [], mode: 'run' }; stmts.push(st); return { changes: 1 }; },
      };
      const out = fn(collector);
      if (stmts.length) rpc('tx', { stmts });
      return out;
    },
    close: () => rpc('close'),
  };
  return backend;
}

module.exports = { createPgBackend };
