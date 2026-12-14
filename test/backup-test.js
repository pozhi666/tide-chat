'use strict';
/* 数据耐久（1.9.1）：启动恢复、定时/退出快照、VACUUM INTO 干净库、发布通道三种模式。
   全部用真进程 + 真 HTTP，不 mock 文件系统。 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m? ${name}${detail ? ` — ${detail}` : ''}`); }
}
const section = (t) => console.log(`\n\x1b[36m${t}\x1b[0m`);

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-backup-'));
const DATA = path.join(TMP, 'data');
const BACKUPS = path.join(DATA, 'backups');
const PUBLISH = path.join(DATA, 'publish');
const ARCHIVE_NAME = '聊天室数据备份.zip';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function baseEnv(extra = {}) {
  // 沙箱里 HTTP_PROXY 指向 MITM：http 通道打的是本机假网关，必须把代理摘干净，
  // 否则整批串跑时 curl 会绕去代理拿 403，被误判成通道坏了。
  const clean = { ...process.env };
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) delete clean[key];
  return {
    ...clean,
    NO_PROXY: '*',
    no_proxy: '*',
    PORT: '3973',
    HOST: '127.0.0.1',
    DATA_DIR: DATA,
    DB_PATH: path.join(DATA, 'tide.db'),
    BACKUP_DIR: BACKUPS,
    BACKUP_PUBLISH_DIR: PUBLISH,
    BACKUP_INTERVAL_MIN: '10',
    BACKUP_BRIDGE: 'dir',
    SECRET: '',
    TEST_HOOKS: '1',
    LOG_FORMAT: 'pretty',
    ...extra,
  };
}

function startServer(env) {
  const child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.log = '';
  child.stdout.on('data', (d) => { child.log += d.toString(); });
  child.stderr.on('data', (d) => { child.log += d.toString(); });
  return child;
}

async function waitHealth(port, timeout = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) return await r.json();
    } catch { /* not up yet */ }
    await sleep(120);
  }
  throw new Error(`health 超时 :${port}`);
}

function stopServer(child, signal = 'SIGTERM') {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve(child && child.exitCode);
    child.once('exit', (code) => resolve(code));
    child.kill(signal);
    setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 8000);
  });
}

async function api(port, method, url, { token, body } = {}) {
  const r = await fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  return { status: r.status, data };
}

function listArchives() {
  try { return fs.readdirSync(BACKUPS).filter((f) => f.endsWith('.zip')); } catch { return []; }
}

function zipNames(file) {
  return execFileSync('unzip', ['-Z1', file], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
}

(async () => {
  let child = null;
  try {
    section('启动与快照');
    child = startServer(baseEnv());
    const health = await waitHealth(3973);
    ok('服务正常启动', health.ok === true && !!health.version, JSON.stringify(health));
    ok('启动时没有备份也不会卡住', !!health.ok);

    const login = await api(3973, 'POST', '/api/auth/login', { body: { username: 'admin', password: 'admin123' } });
    ok('管理员登录成功', login.status === 200, `status=${login.status}`);
    const token = login.data && (login.data.token || login.data.accessToken);
    ok('拿到会话 token', !!token);

    const rooms = await api(3973, 'GET', '/api/rooms', { token });
    const roomId = rooms.data.rooms[0].id;
    const sent = await api(3973, 'POST', `/api/rooms/${roomId}/messages`, { token, body: { body: '备份测试消息 ' + Date.now() } });
    ok('写入一条消息', sent.status === 201 || sent.status === 200, `status=${sent.status}`);

    const run1 = await api(3973, 'POST', '/api/admin/backup/run', { token, body: {} });
    ok('手动触发快照返回 200', run1.status === 200, `status=${run1.status}`);
    const st1 = run1.data.status || {};
    ok('快照文件已生成', listArchives().length >= 1, listArchives().join(','));
    ok('发布通道 dir 落盘到发布目录', fs.existsSync(path.join(PUBLISH, ARCHIVE_NAME)), PUBLISH);
    ok('状态里记录了运行次数', st1.runs >= 1, String(st1.runs));
    ok('状态里记录了字节数', st1.lastBytes > 0, String(st1.lastBytes));

    const archive = path.join(PUBLISH, ARCHIVE_NAME);
    const names = zipNames(archive);
    ok('归档里有 tide.db 与 manifest', names.includes('tide.db') && names.includes('manifest.json'), names.join(','));
    ok('归档里带 .secret', names.includes('.secret'), names.join(','));
    const manifest = JSON.parse(execFileSync('unzip', ['-p', archive, 'manifest.json'], { encoding: 'utf8' }));
    ok('manifest 记录用户与消息数', manifest.counts.users >= 1 && manifest.counts.messages >= 1, JSON.stringify(manifest.counts));
    ok('manifest 带 db 校验和', /^[0-9a-f]{64}$/.test(manifest.dbSha256 || ''));

    // VACUUM INTO 的产物不该带 -wal，且能独立打开
    const tmpUnzip = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-unzip-'));
    execFileSync('unzip', ['-q', '-o', archive, '-d', tmpUnzip]);
    const dbFile = path.join(tmpUnzip, 'tide.db');
    ok('快照库没有 -wal 伴生文件', !fs.existsSync(`${dbFile}-wal`));
    const { DatabaseSync } = require('node:sqlite');
    const probe = new DatabaseSync(dbFile, { readOnly: true });
    const msgCount = probe.prepare('SELECT COUNT(*) AS c FROM messages').get().c;
    const integrity = Object.values(probe.prepare('PRAGMA integrity_check').get())[0];
    probe.close();
    ok('快照库 integrity_check 通过', integrity === 'ok', String(integrity));
    ok('快照库里的消息数是真实值', msgCount >= 1, String(msgCount));
    fs.rmSync(tmpUnzip, { recursive: true, force: true });

    section('SIGTERM 前冲一次');
    const before = listArchives().length;
    const exitCode = await stopServer(child, 'SIGTERM');
    child = null;
    ok('进程正常退出', exitCode === 0, String(exitCode));
    await sleep(200);
    ok('退出前多打了一份快照', listArchives().length > before, `${before} -> ${listArchives().length}`);

    section('恢复：库被删掉后重启');
    const secretBefore = fs.readFileSync(path.join(DATA, '.secret'), 'utf8').trim();
    fs.rmSync(path.join(DATA, 'tide.db'), { force: true });
    for (const suffix of ['-wal', '-shm']) fs.rmSync(path.join(DATA, `tide.db${suffix}`), { force: true });
    // 密钥也一起删掉，才能验证 .secret 是从归档里恢复的
    fs.rmSync(path.join(DATA, '.secret'), { force: true });
    child = startServer(baseEnv());
    const h2 = await waitHealth(3973);
    ok('删库后仍能启动', h2.ok === true);
    ok('服务日志里报告了恢复', /已从 .* 恢复/.test(child.log), child.log.split('\n').find((l) => l.includes('恢复')) || '(无)');
    ok('库文件被恢复回来', fs.existsSync(path.join(DATA, 'tide.db')));
    const secretAfter = fs.readFileSync(path.join(DATA, '.secret'), 'utf8').trim();
    ok('.secret 一起恢复且内容一致', secretAfter === secretBefore);

    const relog = await api(3973, 'POST', '/api/auth/login', { body: { username: 'admin', password: 'admin123' } });
    ok('恢复后老账号还能登录', relog.status === 200, `status=${relog.status}`);
    const token2 = relog.data && relog.data.token;
    const hist = await api(3973, 'GET', `/api/rooms/${roomId}/messages?limit=50`, { token: token2 });
    const bodies = (hist.data.messages || []).map((m) => m.body).join('\n');
    ok('恢复后消息还在', /备份测试消息/.test(bodies));
    await stopServer(child, 'SIGTERM');
    child = null;

    section('恢复容错：备份损坏');
    fs.rmSync(path.join(DATA, 'tide.db'), { force: true });
    for (const f of listArchives()) fs.rmSync(path.join(BACKUPS, f), { force: true });
    fs.rmSync(path.join(PUBLISH, ARCHIVE_NAME), { force: true });
    const junkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-junk-'));
    fs.writeFileSync(path.join(junkDir, 'readme.txt'), 'not a backup');
    execFileSync('zip', ['-q', path.join(BACKUPS, ARCHIVE_NAME), 'readme.txt'], { cwd: junkDir });
    fs.rmSync(junkDir, { recursive: true, force: true });

    child = startServer(baseEnv());
    const h3 = await waitHealth(3973);
    ok('备份损坏也照常启动', h3.ok === true);
    ok('没有把坏归档当成库恢复', /归档里没有 tide\.db/.test(child.log), child.log.split('\n').find((l) => l.includes('restore')) || '(无拒绝日志)');
    const freshLogin = await api(3973, 'POST', '/api/auth/login', { body: { username: 'admin', password: 'admin123' } });
    ok('坏归档下按空库启动（管理员来自种子）', freshLogin.status === 200, `status=${freshLogin.status}`);
    await stopServer(child, 'SIGTERM');
    child = null;

    section('发布通道：cmd 与 none');
    const cmdOut = path.join(TMP, 'cmd-out.zip');
    child = startServer(baseEnv({
      BACKUP_BRIDGE: 'cmd',
      BACKUP_CMD: `cp "$1" "${cmdOut}"`,
      PORT: '3974',
    }));
    await waitHealth(3974);
    const login2 = await api(3974, 'POST', '/api/auth/login', { body: { username: 'admin', password: 'admin123' } });
    const t2 = login2.data.token;
    const runCmd = await api(3974, 'POST', '/api/admin/backup/run', { token: t2, body: {} });
    ok('cmd 通道跑通', runCmd.status === 200 && runCmd.data.publish.bridge === 'cmd', JSON.stringify(runCmd.data.publish));
    ok('cmd 收到快照文件', fs.existsSync(cmdOut) && fs.statSync(cmdOut).size > 0);
    await stopServer(child, 'SIGTERM');
    child = null;

    child = startServer(baseEnv({ BACKUP_BRIDGE: 'none', PORT: '3975' }));
    await waitHealth(3975);
    const login3 = await api(3975, 'POST', '/api/auth/login', { body: { username: 'admin', password: 'admin123' } });
    const t3 = login3.data.token;
    const runNone = await api(3975, 'POST', '/api/admin/backup/run', { token: t3, body: {} });
    ok('none 通道跳过发布但快照照做', runNone.status === 200 && runNone.data.publish.skipped === true, JSON.stringify(runNone.data.publish));
    await stopServer(child, 'SIGTERM');
    child = null;

    section('发布通道：http（本地假网关）');
    let received = null;
    const gateway = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        received = { method: req.method, url: req.url, bytes: Buffer.concat(chunks).length, auth: req.headers.authorization };
        res.writeHead(200); res.end('ok');
      });
    });
    await new Promise((r) => gateway.listen(3976, '127.0.0.1', r));
    child = startServer(baseEnv({
      BACKUP_BRIDGE: 'http',
      BACKUP_HTTP_URL: 'http://127.0.0.1:3976/backup',
      BACKUP_HTTP_TOKEN: 'test-token',
      PORT: '3977',
    }));
    await waitHealth(3977);
    const login4 = await api(3977, 'POST', '/api/auth/login', { body: { username: 'admin', password: 'admin123' } });
    const t4 = login4.data.token;
    const runHttp = await api(3977, 'POST', '/api/admin/backup/run', { token: t4, body: {} });
    ok('http 通道返回成功', runHttp.status === 200 && runHttp.data.publish.bridge === 'http', `${runHttp.status} ${JSON.stringify(runHttp.data)}`);
    ok('假网关收到 PUT 与文件体', !!received && received.method === 'PUT' && received.bytes > 1000, JSON.stringify(received));
    ok('假网关收到 Bearer token', !!received && received.auth === 'Bearer test-token');
    await stopServer(child, 'SIGTERM');
    child = null;
    await new Promise((r) => gateway.close(r));

    section('定时器');
    child = startServer(baseEnv({ PORT: '3978' }));
    await waitHealth(3978);
    const login5 = await api(3978, 'POST', '/api/auth/login', { body: { username: 'admin', password: 'admin123' } });
    const st = await api(3978, 'GET', '/api/admin/backup/status', { token: login5.data.token });
    ok('状态里调度器在跑', st.data.running === true, JSON.stringify(st.data.running));
    ok('下次运行时间已排好', st.data.nextRunAt > Date.now(), String(st.data.nextRunAt - Date.now()));
    ok('状态里带着间隔与通道', st.data.intervalMinutes === 10 && st.data.bridge === 'dir', JSON.stringify({ i: st.data.intervalMinutes, b: st.data.bridge }));
    ok('非管理员拿不到备份状态', (await api(3978, 'GET', '/api/admin/backup/status')).status === 401);
    await stopServer(child, 'SIGTERM');
    child = null;

    section('结果');
    console.log(`\n${failed === 0 ? '\x1b[32m数据耐久测试全部通过' : '\x1b[31m有失败'}：${passed} 项\x1b[0m`);
    if (failed) { for (const f of failures) console.log('  -', f.name, f.detail || ''); process.exitCode = 1; }
  } catch (e) {
    console.error('\x1b[31m测试异常中断：\x1b[0m', e);
    process.exitCode = 1;
  } finally {
    if (child) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  }
})();
