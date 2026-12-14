'use strict';
/* PostgreSQL 执行线程：PGlite（WASM 版真 PostgreSQL）跑在 worker 里，
   主线程用 SharedArrayBuffer + MessageChannel 做同步等待，这样领域层可以保持同步写法。 */
const { parentPort, workerData } = require('node:worker_threads');

let db = null;
let ready = null;
let failed = null;

function init() {
  if (ready) return ready;
  ready = (async () => {
    try {
      const { PGlite } = require('@electric-sql/pglite');
      // 扩展要显式注册：citext 让用户名大小写不敏感，pg_trgm 支撑子串检索的 GIN 索引
      const extensions = {};
      try { extensions.citext = require('@electric-sql/pglite/contrib/citext').citext; } catch { /* 缺就退化 */ }
      try { extensions.pg_trgm = require('@electric-sql/pglite/contrib/pg_trgm').pg_trgm; } catch { /* 缺就退化 */ }
      db = new PGlite(workerData.dir || 'memory://', { extensions });
      await db.waitReady;
      try { await db.exec('CREATE EXTENSION IF NOT EXISTS citext'); } catch { /* ignore */ }
      try { await db.exec('CREATE EXTENSION IF NOT EXISTS pg_trgm'); } catch { /* 没有就算了，退回全表扫 */ }
      if (workerData.schemaSql) await db.exec(workerData.schemaSql);
      return true;
    } catch (e) {
      failed = e;
      throw e;
    }
  })();
  return ready;
}

async function exec(sql, params, mode) {
  const res = await db.query(sql, params);
  if (mode === 'all') return res.rows || [];
  if (mode === 'get') return (res.rows && res.rows[0]) || undefined;
  return { changes: res.affectedRows || 0, rows: res.rows || [] };
}

let replyPort = null;
let replySignal = null;

parentPort.on('message', async (msg) => {
  if (msg.kind === 'attach') {
    replyPort = msg.port;
    replySignal = msg.signal;
    return;
  }
  const { id, kind, sql, params, mode } = msg;
  const port = replyPort;
  const signal = replySignal;
  const reply = (payload) => {
    port.postMessage({ id, ...payload });
    Atomics.add(signal, 0, 1);
    Atomics.notify(signal, 0);
  };
  try {
    switch (kind) {
      case 'init':
        await init();
        reply({ ok: true });
        break;
      case 'exec':
        reply({ ok: true, result: await exec(sql, params || [], mode) });
        break;
      case 'tx':
        await db.transaction(async (tx2) => {
          const tx = tx2;
          const stmts = msg.stmts;
          for (const st of stmts) {
            const r = await tx.query(st.sql, st.params || []);
            if (st.mode === 'all') st.rows = r.rows || [];
            else if (st.mode === 'get') st.rows = (r.rows && r.rows[0]) || undefined;
            else st.rows = { changes: r.affectedRows || 0 };
          }
        });
        reply({ ok: true, result: true });
        break;
      case 'close':
        await db.close();
        reply({ ok: true });
        break;
      default:
        reply({ ok: false, error: `未知指令 ${kind}` });
    }
  } catch (e) {
    if (failed && kind !== 'init') { /* 已记录 */ }
    reply({ ok: false, error: e.message, code: e.code });
  }
});
