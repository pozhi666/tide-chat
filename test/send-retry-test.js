'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { Client } = require('./helpers');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-retry-'));
const port = Number(process.env.RETRY_TEST_PORT || 4290);
const base = 'http://127.0.0.1:' + port;
let server, log = '', passed = 0;
function check(value, label) { assert.ok(value, label); console.log('✓', label); passed++; }

async function start() {
  server = spawn(process.execPath, ['server/index.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, NODE_ENV:'test', HOST:'127.0.0.1', PORT:String(port),
      DATA_DIR:dir, DB_PATH:path.join(dir,'app.db'), UPLOAD_DIR:path.join(dir,'up'),
      SECRET:'local-send-retry-test-secret', BACKUP_ENABLED:'0', TEST_HOOKS:'1', RATE_MESSAGE_LIMIT:'1000',
      STORAGE:process.env.RETRY_TEST_STORAGE || 'sqlite' },
    stdio:['ignore','ignore','pipe'],
  });
  server.stderr.on('data', chunk => { log += chunk; });
  for (let i = 0; i < 150; i++) {
    if (server.exitCode !== null) break;
    try { if ((await fetch(base + '/api/health')).ok) return; } catch {}
    await wait(100);
  }
  throw Error('server failed to start: ' + log);
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  const exited = once(server,'exit');
  server.kill('SIGTERM');
  await exited;
}
const id = () => randomBytes(16).toString('hex');
(async () => {
  try {
    await start();
    const alice = new Client(base), bob = new Client(base), admin = new Client(base);
    await alice.register('send_alice'); await bob.register('send_bob');
    await admin.login('admin','admin123');
    const room = (await alice.post('/api/rooms',{name:'Retry test'})).body.room;
    const route = '/api/rooms/'+room.id;
    await bob.post(route+'/join');
    const ws = await bob.connectWs();
    let original;
    try {
      ws.send('subscribe',{roomId:room.id}); ws.send('ping'); await ws.waitFor('pong');
      const data = {body:'normal text to send once',clientRequestId:id()};
      const requests = await Promise.all(Array.from({length:5},()=>alice.post(route+'/messages',data)));
      const created = requests.find(r=>r.status===201);
      original = { data, message: created?.body.message };
      check(!!original.message && requests.filter(r=>r.status===201).length===1 &&
        requests.filter(r=>r.status===200).every(r=>r.body.deduplicated && r.body.message.id===original.message.id) &&
        requests.filter(r=>r.status===200).length===4,'并发请求只写入一次，其余返回原消息');
      await ws.waitFor('message:new',3000,e=>e.message.id===original.message.id);
      ws.send('ping'); await ws.waitFor('pong');
      check(!ws.queue.some(e=>e.type==='message:new' && e.message.id===original.message.id),'同一消息只广播一次');
      const conflicting = await alice.post(route+'/messages',{...data,body:'different'});
      check(conflicting.status===409 && conflicting.body.error.code==='send_id_conflict','相同标识不能发送不同内容');
      check((await bob.post(route+'/messages',data)).status===201,'发送标识按成员隔离');
      const draftPath = route+'/draft';
      await alice.request('PUT',draftPath,{body:'keep this newer draft'});
      check((await alice.post(route+'/messages',data)).status===200 &&
        (await alice.get(draftPath)).body.draft.body==='keep this newer draft','重复确认不会清掉后来写的草稿');
      const fresh = {body:'retry after the first request never arrived',clientRequestId:id(),preserveDraft:true};
      check((await alice.post(route+'/messages',fresh)).status===201 &&
        (await alice.get(draftPath)).body.draft.body==='keep this newer draft','首次真正送达的重试也可保留新草稿');
      const firstTry = {body:'',clientRequestId:id()};
      check((await alice.post(route+'/messages',firstTry)).status===400 &&
        (await alice.post(route+'/messages',{...firstTry,body:'now valid'})).status===201,'验证失败会回滚占位，不会锁死发送标识');
      check((await alice.post(route+'/messages',{body:'/help',clientRequestId:id()})).status===400,'不把斜杠命令当作可重试文字');
      const removable = {body:'remove once',clientRequestId:id()};
      const r = (await alice.post(route+'/messages',removable)).body.message;
      assert.ok(r);
      await alice.del('/api/messages/'+r.id);
      check((await alice.post(route+'/messages',removable)).status===410,'已删消息不会被重试重新创建');
    } finally { ws.close(); }
    await stop(); await start();
    const onceMore = await alice.post(route+'/messages',original.data);
    check(onceMore.status===200 && onceMore.body.message.id===original.message.id,'重启后重试仍返回原消息');
    await admin.post('/api/_test/backdate',{ids:[original.message.id],atMs:Date.now()-45*86400000});
    const archived = await admin.post('/api/admin/archive/run',{beforeDays:30});
    check(archived.status===200 && archived.body.moved>0,'消息已迁到归档表');
    const archivedRetry = await alice.post(route+'/messages',original.data);
    check(archivedRetry.status===200 && archivedRetry.body.message.id===original.message.id,'归档后重试仍返回原消息');
    console.log(`发送重试测试通过：${passed} 项`);
  } finally { await stop(); fs.rmSync(dir,{recursive:true,force:true}); }
})().catch(e=>{console.error(e); console.error(log.slice(-3000)); process.exitCode=1;});
