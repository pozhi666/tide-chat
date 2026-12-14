'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { Client } = require('./helpers');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'tide-admin-ops-'));
const root = path.join(__dirname,'..'), dbPath = path.join(tmp,'tide.db');
const port = Number(process.env.ADMIN_OPS_PORT || 4296);
const base = 'http://127.0.0.1:' + port;
const exec = promisify(execFile);
const isPg = process.env.ADMIN_OPS_STORAGE === 'pg';
let server, log = '', passed=0;
function check(cond, label) { assert.ok(cond,label); passed++; console.log('✓',label); }
async function start() {
  server=spawn(process.execPath,['server/index.js'],{
    cwd:root, env:{...process.env, NODE_ENV:'test', HOST:'127.0.0.1', PORT:String(port), PUBLIC_URL:base, DATA_DIR:tmp,
      DB_PATH:dbPath, UPLOAD_DIR:path.join(tmp,'up'), SECRET:'test-admin-ops-secret-2026', STORAGE:isPg?'pg':'sqlite',
      BACKUP_ENABLED:'0', ALLOW_REGISTER:'1', ALLOW_GUEST:'1', RATE_REGISTER_LIMIT:'40',
      RATE_API_LIMIT:'1500', LOG_REQUESTS:'0'},
    stdio:['ignore','pipe','pipe'],
  });
  server.stdout.on('data',d=>{log+=d;}); server.stderr.on('data',d=>{log+=d;});
  for(let i=0;i<120;i++) {
    if(server.exitCode!==null) break;
    try {if((await fetch(base+'/api/health')).ok)return;} catch {}
    await delay(100);
  }
  throw Error('cannot start test server');
}
async function stop() {
  if(!server || server.exitCode!==null) return;
  const end=once(server,'exit');
  server.kill('SIGTERM'); await end;
}
const script = (name,args) => exec(process.execPath,[path.join(root,'scripts',name),...args],{timeout:25000});
(async()=>{
 try {
  await start();
  check(!log.includes('admin123'), '启动日志不输出默认管理员凭据');
  const admin=new Client(base), a=new Client(base), b=new Client(base), guest=new Client(base);
  await admin.login('admin','admin123');
  await a.register('ops_owner','ops-pass-42','操作者 QA');
  await b.register('opsXowner','ops-pass-42','另一个账户');
  const g=await guest.post('/api/auth/guest',{displayName:'访客测试'});
  assert.equal(g.status,201);
  const list=p=>admin.get('/api/admin/users?'+p);
  check((await a.get('/api/admin/users')).status===403,'普通账号不能读用户管理名单');
  const literal=await list('q=ops_owner');
  check(literal.status===200 && literal.body.users.length===1 && literal.body.users[0].id===a.user.id,'用户名搜索将下划线当作普通字符');
  check((await list('q='+encodeURIComponent('操作者'))).body.users[0].id===a.user.id,'昵称搜索命中');
  const first=(await list('limit=2')).body;
  const second=(await list('limit=2&before='+first.nextBefore)).body;
  check(first.users.length===2 && first.nextBefore===first.users[1].id &&
    second.users.every(r=>r.id < first.nextBefore),'按游标连续翻页，无重复账号');
  const guests=(await list('type=guest')).body.users;
  check(guests.length===1 && guests[0].isGuest,'游客类型筛选');
  check((await list('type=unknown')).status===400 && (await list('before=0')).status===400,'拒绝非法筛选与游标');
  const route=id=>'/api/admin/users/'+id+'/role';
  check((await admin.post(route(admin.user.id),{role:'user'})).status===400,'管理员不能取消自己的权限');
  check((await admin.post(route(g.body.user.id),{role:'admin'})).status===400,'游客不能被设为管理员');
  check((await admin.post(route(a.user.id),{role:'bogus'})).status===400,'拒绝未知角色，不默认降权');
  check((await a.post(route(b.user.id),{role:'admin'})).status===403,'普通用户不能改账号角色');
  const ws=await a.connectWs();
  const closed=once(ws.ws,'close');
  const promoted=await admin.post(route(a.user.id),{role:'admin'});
  check(promoted.status===200 && promoted.body.changed && (await closed)[0]===4001 &&
    (await a.get('/api/me')).status===401,'提权撤销旧 HTTP 及 WebSocket 会话');
  await a.login('ops_owner','ops-pass-42');
  check((await a.get('/api/admin/stats')).status===200,'用原密码重新登录后可进入后台');
  const demoted=await admin.post(route(a.user.id),{role:'user'});
  check(demoted.status===200 && (await a.get('/api/me')).status===401,'取消权限也撤销旧会话');
  const countBefore=(await admin.get('/api/admin/stats')).body.users;
  const version=require('../package.json').version;
  const smoke=await script('ops-smoke.js',[base,version]);
  check(smoke.stdout.includes('backend replied to a ping') &&
    (await admin.get('/api/admin/stats')).body.users===countBefore,'只读上线检查覆盖版本与 WebSocket，不增加测试账号');
  await assert.rejects(script('ops-smoke.js',[base,'0.0.1']),/Expected 0.0.1/);
  check(true,'版本不匹配时验收失败');
  if (!isPg) {
    const args=['--db',dbPath,'--username','ops_owner'];
    await assert.rejects(script('admin-handoff.js',['--db',path.join(tmp,'missing.db'),'--username','ops_owner','--apply']));
    check(!fs.existsSync(path.join(tmp,'missing.db')),'交接拒绝错误路径，不创建空库');
    const preview=await script('admin-handoff.js',args);
    check(preview.stdout.includes('Preview only') && (await list('type=admin&q=ops_owner')).body.users.length===0,'预览不修改账号');
    await stop();
    const applied=await script('admin-handoff.js',[...args,'--apply']);
    check(applied.stdout.includes('Granted administrator') && !applied.stdout.includes('ops-pass-42'),'本地交接不输出或重置密码');
    await script('admin-handoff.js',[...args,'--apply']);
    await start();
    await a.login('ops_owner','ops-pass-42');
    check((await a.get('/api/admin/stats')).status===200,'重启后可用原密码成为管理员');
    const logs=await admin.get('/api/admin/audit?action=admin.local_handoff');
    const auditRows=logs.body.items || logs.body.logs || logs.body.entries || [];
    check(auditRows.filter(r=>r.action==='admin.local_handoff'&&r.target===String(a.user.id)).length===1,'交接审计仅记一次');
  }
  console.log(`管理与发布测试通过：${passed} 项`);
 } finally {await stop();fs.rmSync(tmp,{recursive:true,force:true});}
})().catch(error=>{console.error(error);console.error(log.slice(-2500));process.exitCode=1;});
