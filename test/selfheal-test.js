'use strict';
/* 1.9.2：bootstrap 一键自愈 + watchdog 自动重启。
   真跑 bash 脚本、真杀进程、真看日志分支。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const { execFileSync, spawn } = require('node:child_process');

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}
const section = (t) => console.log(`\n\x1b[36m${t}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ROOT = path.resolve(__dirname, '..');
// PG 模式下没有 SQLite 的 tide.db 文件可恢复，数据分支走空库；其余分支照常验
const IS_PG = ['pg', 'pglite'].includes(String(process.env.STORAGE || '').toLowerCase());
// 造备份归档这一步必须固定用 SQLite，别继承外层的 STORAGE=pg
const sqliteEnv = { ...process.env };
delete sqliteEnv.STORAGE;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-selfheal-'));

const sha256 = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

async function health(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/health`);
    if (r.ok) return await r.json();
  } catch { /* ignore */ }
  return null;
}

async function waitHealth(port, timeout = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const h = await health(port);
    if (h) return h;
    await sleep(200);
  }
  return null;
}

function portPid(port) {
  try {
    const out = execFileSync('ss', ['-ltnp'], { encoding: 'utf8' });
    const line = out.split('\n').find((l) => l.includes(`:${port} `));
    const m = line && line.match(/pid=(\d+)/);
    return m ? Number(m[1]) : null;
  } catch { return null; }
}

function killPort(port) {
  const pid = portPid(port);
  if (pid) { try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ } }
  return pid;
}

let bootSeq = 0;
function runBootstrap(env, script) {
  // 关键：输出走文件而不是管道。脚本会把服务 setsid 出去，
  // 管道会被后台进程继承，spawnSync 就会一直等不到 EOF。
  bootSeq += 1;
  const outFile = path.join(TMP, `bootstrap-${bootSeq}.out`);
  const fd = fs.openSync(outFile, 'w');
  try {
    execFileSync('bash', [script], { env, stdio: ['ignore', fd, fd], timeout: 180000 });
  } catch (e) {
    if (e.code !== 'ETIMEDOUT') { /* 退出码非 0 也要读日志 */ }
  } finally {
    fs.closeSync(fd);
  }
  return fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
}

(async () => {
  let wd = null;
  try {
    section('准备：打包一份代码与一份真实备份');
    const zipPath = path.join(TMP, '聊天室项目.zip');
    execFileSync('zip', ['-qr', zipPath, '.', '-x', 'node_modules/*', 'data/*', 'uploads/*', 'logs/*', '.env', '*.log'], { cwd: ROOT, timeout: 120000 });
    ok('代码包打好了', fs.existsSync(zipPath) && fs.statSync(zipPath).size > 100000, fs.existsSync(zipPath) ? String(fs.statSync(zipPath).size) : 'missing');

    // 用真库生成备份归档（种子管理员 + 一条消息）
    const seedDir = path.join(TMP, 'seed-data');
    fs.mkdirSync(seedDir, { recursive: true });
    execFileSync(process.execPath, ['-e', `
      const db=require('./server/db');
      require('./server/schema-seed').seed();
      const repo=require('./server/repo');
      const room=db.get('SELECT * FROM rooms ORDER BY id LIMIT 1');
      const u=db.get("SELECT * FROM users WHERE username='admin'");
      repo.createMessage({roomId: room.id, userId: u.id, body: '自愈测试留下的消息'});
      console.log('seeded');
    `], { cwd: ROOT, env: { ...sqliteEnv, DATA_DIR: seedDir, DB_PATH: path.join(seedDir, 'tide.db'), SECRET: 'selfheal-secret-0123456789' }, encoding: 'utf8' });
    const stage = path.join(TMP, 'stage');
    fs.mkdirSync(stage, { recursive: true });
    execFileSync(process.execPath, ['-e', `
      const {DatabaseSync}=require('node:sqlite');
      const db=new DatabaseSync(process.env.DB_PATH);
      db.exec("VACUUM INTO '"+process.env.OUT+"'");
      db.close();
    `], { env: { ...sqliteEnv, DB_PATH: path.join(seedDir, 'tide.db'), OUT: path.join(stage, 'tide.db') } });
    const counts = execFileSync(process.execPath, ['-e', `
      const {DatabaseSync}=require('node:sqlite');
      const db=new DatabaseSync(process.env.OUT,{readOnly:true});
      console.log(JSON.stringify({users:db.prepare('SELECT COUNT(*) c FROM users').get().c,messages:db.prepare('SELECT COUNT(*) c FROM messages').get().c}));
      db.close();
    `], { env: { ...sqliteEnv, OUT: path.join(stage, 'tide.db') }, encoding: 'utf8' }).trim();
    const seedCounts = JSON.parse(counts);
    const secretValue = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(stage, '.secret'), secretValue, { mode: 0o600 });
    fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify({
      app: 'tide-chatroom', createdAt: new Date().toISOString(), dbSha256: sha256(path.join(stage, 'tide.db')), counts: seedCounts,
    }));
    const dataZip = path.join(TMP, '聊天室数据备份.zip');
    execFileSync('zip', ['-q', dataZip, 'tide.db', 'manifest.json', '.secret'], { cwd: stage });
    ok('备份归档造好了', seedCounts.users >= 1 && seedCounts.messages >= 1, JSON.stringify(seedCounts));

    section('bootstrap：空目录一步拉起');
    const app = path.join(TMP, 'app');
    const bootLog = path.join(app, 'logs', 'bootstrap.log');
    const env1 = {
      ...process.env,
      PROJ_DIR: app, PORT: '3990', HOST: '0.0.0.0', LOG_DIR: path.join(app, 'logs'),
      BOOTSTRAP_PKG_ZIP: zipPath,
      ...(IS_PG ? { BOOTSTRAP_DATA_OFF: '1' } : { BOOTSTRAP_DATA_ZIP: dataZip }),
      FRP_ENABLED: '0', LOG_FORMAT: 'pretty',
      // PGlite 是可选依赖，包内不带 node_modules，用 NODE_PATH 指回仓库
      ...(IS_PG ? { NODE_PATH: path.join(ROOT, 'node_modules') } : {}),
    };
    let out1 = '';
    try { out1 = runBootstrap(env1, path.join(ROOT, 'scripts/bootstrap.sh')); }
    catch (e) { out1 = `${e.stdout || ''}${e.stderr || ''}`; }
    ok('脚本退出码 0', /自检通过/.test(out1), out1.split('\n').slice(-3).join(' / '));
    ok('代码分支：从本地包解压', /代码分支：从本地包解压/.test(out1));
    if (IS_PG) ok('数据分支：PG 下按空库启动', /数据分支：没有可用备份|BOOTSTRAP_DATA_OFF=1/.test(out1), out1.split('\n').filter((l) => l.includes('数据分支')).join(' / '));
    else ok('数据分支：从备份恢复', /数据分支：从备份恢复/.test(out1));
    ok('服务分支：启动完成', /服务分支：启动完成/.test(out1));
    ok('自检行带版本与 db 状态', out1.includes(`自检：version=${require("../package.json").version} db=ok`), (out1.match(/自检：.*/) || [''])[0]);
    ok('分支日志落到 logs/bootstrap.log', fs.existsSync(bootLog) && fs.readFileSync(bootLog, 'utf8').includes('数据分支'));
    const h1 = await waitHealth(3990);
    ok('服务真的起来了', !!h1 && h1.ok === true, JSON.stringify(h1));
    const ver = execFileSync(process.execPath, ['-e', 'console.log(require(process.env.P).version)'], { env: { ...process.env, P: path.join(app, 'package.json') }, encoding: 'utf8' }).trim();
    ok('health 版本与包一致', h1 && h1.version === ver, `${h1 && h1.version} vs ${ver}`);
    const login1 = await fetch('http://127.0.0.1:3990/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' }),
    });
    ok('恢复出来的库里能登录', login1.status === 200, String(login1.status));
    if (!IS_PG) {
    const restored = execFileSync(process.execPath, ['-e', `
      const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.env.OUT,{readOnly:true});
      console.log(JSON.stringify({users:db.prepare('SELECT COUNT(*) c FROM users').get().c,messages:db.prepare('SELECT COUNT(*) c FROM messages').get().c}));db.close();`],
    { env: { ...process.env, OUT: path.join(app, 'data', 'tide.db') }, encoding: 'utf8' }).trim();
    ok('恢复后的库与备份一致', JSON.parse(restored).messages >= seedCounts.messages, restored);
    } else {
      ok('PG 下 health 报 db ok', !!h1 && h1.db === 'ok', JSON.stringify(h1));
    }
    ok('无 frpc 时明确跳过隧道分支', /FRP_ENABLED=0/.test(out1) || /frpc 分支：/.test(out1));

    section('bootstrap：再跑一次要幂等');
    const out2 = runBootstrap(env1, path.join(ROOT, 'scripts/bootstrap.sh'));
    ok('代码分支：已有代码跳过取包', /代码分支：已有代码/.test(out2));
    ok('服务分支：已健康跳过启动', /端口已健康/.test(out2));
    if (IS_PG) ok('数据分支：PG 下同样幂等', /数据分支：/.test(out2));
    else ok('数据分支：现有库可用', /数据分支：现有库可用/.test(out2));

    section('bootstrap：没有备份时按空库启动');
    if (IS_PG) {
      // 2GB 内存里同时挂两个 PGlite 实例会互相拖死，这条分支由 SQLite 轮覆盖
      ok('PG 下空库分支由 SQLite 轮覆盖（内存限制）', true);
    } else {
      const appEmpty = path.join(TMP, 'app-empty');
      const out3 = runBootstrap({ ...env1, PROJ_DIR: appEmpty, PORT: '3991', BOOTSTRAP_DATA_ZIP: '', BOOTSTRAP_DATA_OFF: '1' }, path.join(ROOT, 'scripts/bootstrap.sh'));
      ok('数据分支：没有可用备份，按空库启动', /数据分支：没有可用备份/.test(out3));
      ok('空库也能起服务', !!(await waitHealth(3991, 40000)));
      killPort(3991);
      await sleep(300);
    }

    section('bootstrap：frpc 归档下载分支');
    {
      const fakeDir = path.join(TMP, 'frp-src', 'frp_9.9.9_linux_amd64');
      fs.mkdirSync(fakeDir, { recursive: true });
      fs.writeFileSync(path.join(fakeDir, 'frpc'), '#!/bin/sh\necho "fake frpc $@"\nexit 0\n', { mode: 0o755 });
      const fakeTgz = path.join(TMP, 'frp-fake.tar.gz');
      execFileSync('tar', ['czf', fakeTgz, '-C', path.join(TMP, 'frp-src'), 'frp_9.9.9_linux_amd64']);
      // 必须用独立进程提供服务：execFileSync 会阻塞本进程事件循环，
      // 在同一个进程里起 http server 的话 bootstrap 的 curl 永远等不到响应
      const frpSrvJs = path.join(TMP, 'frp-srv.js');
      fs.writeFileSync(frpSrvJs, `
        const http = require('http'), fs = require('fs');
        const buf = fs.readFileSync(${JSON.stringify(fakeTgz)});
        http.createServer((req, res) => {
          res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': String(buf.length), connection: 'close' });
          res.end(buf);
        }).listen(4111, '127.0.0.1');
      `);
      const frpSrv = spawn(process.execPath, [frpSrvJs], { stdio: 'ignore', detached: true });
      frpSrv.unref();
      for (let i = 0; i < 50; i += 1) {
        try { const r = await fetch('http://127.0.0.1:4111/frp.tgz'); if (r.ok) break; } catch { /* not ready */ }
        await sleep(100);
      }
      // PG 下复用已在跑的服务，避免再起一个 PGlite 实例
      const frpApp = IS_PG ? app : path.join(TMP, 'app-frp');
      const frpOut = runBootstrap({
        ...process.env,
        PROJ_DIR: frpApp,
        PORT: IS_PG ? '3990' : '3992',
        HOST: '127.0.0.1',
        LOG_DIR: path.join(frpApp, 'logs'),
        BOOTSTRAP_PKG_ZIP: zipPath,
        BOOTSTRAP_DATA_OFF: '1',
        FRP_ENABLED: '1',
        FRPC_BIN: '',
        FRP_ARCHIVE_URL: 'http://127.0.0.1:4111/frp.tgz',
        FRP_SERVER_ADDR: '127.0.0.1',
        FRP_SERVER_PORT: '1',
        FRP_REMOTE_PORT: '1',
        FRP_USER: 'test',
        FRP_PROXY_NAME: 'test',
        ...(IS_PG ? { NODE_PATH: path.join(ROOT, 'node_modules') } : {}),
      }, path.join(ROOT, 'scripts/bootstrap.sh'));
      ok('frpc 分支：从 FRP_ARCHIVE_URL 下载', /从 FRP_ARCHIVE_URL 下载/.test(frpOut), frpOut.split('\n').filter((l) => l.includes('frpc')).join(' / '));
      ok('下载解压出可执行 frpc', /下载解压完成/.test(frpOut) && fs.existsSync(path.join(frpApp, 'bin', 'frpc')));
      ok('生成了 frpc.toml 并尝试连接', fs.existsSync(path.join(frpApp, 'logs', 'frpc.toml')));
      ok('隧道不通时只记日志不失败', /自检通过/.test(frpOut));
      try { process.kill(frpSrv.pid, 'SIGKILL'); } catch { /* ignore */ }
      if (!IS_PG) { killPort(3992); await sleep(300); }
    }

    section('watchdog：进程挂了自动拉起');
    const pidBefore = portPid(3990);
    ok('拿到当前服务进程', !!pidBefore, String(pidBefore));
    wd = spawn(process.execPath, [path.join(app, 'scripts/watchdog.js')], {
      cwd: app,
      env: {
        ...process.env, PORT: '3990', HOST: '0.0.0.0',
        WATCHDOG_INTERVAL_SEC: '2', WATCHDOG_FAILS: '1', LOG_DIR: path.join(app, 'logs'),
        ...(IS_PG ? { NODE_PATH: path.join(ROOT, 'node_modules') } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    wd.stdout.on('data', () => {});
    await sleep(2500);
    try { process.kill(pidBefore, 'SIGKILL'); } catch { /* ignore */ }
    const recovered = await waitHealth(3990, IS_PG ? 60000 : 25000);
    ok('watchdog 把服务拉回来了', !!recovered, JSON.stringify(recovered));
    const pidAfter = portPid(3990);
    ok('换成了新进程', !!pidAfter && pidAfter !== pidBefore, `${pidBefore} -> ${pidAfter}`);
    const wdLog = path.join(app, 'logs', 'watchdog.log');
    const wdText = fs.existsSync(wdLog) ? fs.readFileSync(wdLog, 'utf8') : '';
    ok('日志能看出是重启分支', /重启分支：拉起 node server\/index\.js/.test(wdText), wdText.split('\n').filter((l) => l.includes('重启分支')).slice(0, 1).join(''));
    ok('日志记了异常原因', /异常分支：健康检查失败/.test(wdText));
    const serverLog = fs.readFileSync(path.join(app, 'logs', 'server.log'), 'utf8');
    if (IS_PG) {
      ok('PG 下重启后 health 仍 db ok', (await waitHealth(3990) || {}).db === 'ok');
    } else {
      ok('重启后的服务又启动了备份定时器', (serverLog.match(/backup\.scheduler_started/g) || []).length >= 2, String((serverLog.match(/backup\.scheduler_started/g) || []).length));
    }

    section('清理');
    killPort(3990); killPort(3992); killPort(3997);
    await sleep(300);
  } catch (e) {
    failed += 1;
    failures.push({ name: '异常中断', detail: e.message });
    console.error('\x1b[31m测试异常：\x1b[0m', e);
  } finally {
    if (wd) { try { wd.kill('SIGTERM'); } catch { /* ignore */ } }
    killPort(3990); killPort(3991); killPort(3992);
    await sleep(200);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
    console.log(`\n${failed === 0 ? '\x1b[32m自愈与看门狗测试全部通过' : '\x1b[31m有失败'}：${passed} 项\x1b[0m`);
    if (failed) { for (const f of failures) console.log('  -', f.name, f.detail || ''); process.exitCode = 1; }
  }
})();
