'use strict';
/* 安全审计 2.0：登录失败/封禁/权限拒绝/上传拒绝/限流都落审计，
   管理端可按分类、级别、动作、操作人、关键词、时间筛选，支持分页、CSV 导出与清理。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Client } = require('./helpers');

const PORT = 3993;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-audit-'));

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}
const section = (t) => console.log(`\n\x1b[36m${t}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealth() {
  for (let i = 0; i < 150; i += 1) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return await r.json(); } catch { /* retry */ }
    await sleep(100);
  }
  throw new Error('health 超时');
}

let child = null;

(async () => {
  try {
    child = spawn(process.execPath, ['server/index.js'], {
      cwd: path.resolve(__dirname, '..'),
      env: {
        ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
        DATA_DIR: path.join(TMP, 'data'), DB_PATH: path.join(TMP, 'data', 'a.db'),
        SECRET: 'audit-test-secret-0123456789',
        LOG_FORMAT: 'pretty', LOG_REQUESTS: 'false', BACKUP_ENABLED: '0',
        RATE_UPLOAD_LIMIT: '2', RATE_LOGIN_LIMIT: '1000', RATE_API_LIMIT: '100000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.log = '';
    child.stdout.on('data', (d) => { child.log += d; });
    child.stderr.on('data', (d) => { child.log += d; });
    const health = await waitHealth();

    const admin = new Client(BASE);
    await admin.login('admin', 'admin123');
    const alice = new Client(BASE);
    await alice.register('aliceaudit', 'test1234', '爱丽丝');
    const bob = new Client(BASE);
    await bob.register('bobaudit', 'test1234', '鲍勃');

    section('认证事件');
    const anon = new Client(BASE);
    const wrong = await anon.post('/api/auth/login', { username: 'aliceaudit', password: 'wrong-pass' });
    ok('错误密码仍是 401', wrong.status === 401, String(wrong.status));
    const ghost = await anon.post('/api/auth/login', { username: 'no_such_user', password: 'whatever' });
    ok('不存在的账号也是 401（不泄露账号是否存在）', ghost.status === 401, String(ghost.status));
    const oauthOnly = await anon.post('/api/auth/login', { username: 'oauth_only', password: 'x' });
    ok('无密码账号走统一错误', oauthOnly.status === 401);
    const formulaUser = await anon.post('/api/auth/login', { username: '-2+3', password: 'x' });
    ok('以减号开头的用户名登录也走统一错误', formulaUser.status === 401);

    // 封禁 bob 再登录
    const ban = await admin.post(`/api/admin/users/${bob.user.id}/ban`, { hours: 1, reason: '审计测试' });
    ok('管理员封禁成功', ban.status === 200, String(ban.status));
    const bannedLogin = await anon.post('/api/auth/login', { username: 'bobaudit', password: 'test1234' });
    ok('封禁账号登录被拒', bannedLogin.status === 403 && bannedLogin.body.error?.code === 'banned', `${bannedLogin.status}/${bannedLogin.body.error?.code}`);

    section('权限拒绝与节流');
    const denied = await alice.get('/api/admin/audit');
    ok('普通用户访问管理接口 403', denied.status === 403, String(denied.status));
    await alice.get('/api/admin/audit');
    await alice.get('/api/admin/audit');
    const deniedRows = await admin.get(`/api/admin/audit?action=permission.denied&actor=${alice.user.id}`);
    ok('权限拒绝写入审计', deniedRows.body.entries.length >= 1, String(deniedRows.body.entries.length));
    ok('同一动作 60 秒内只记一次', deniedRows.body.entries.filter((e) => e.target === 'admin').length === 1, JSON.stringify(deniedRows.body.entries.map((e) => e.target)));
    ok('分类是 security、级别是 warn', deniedRows.body.entries[0].category === 'security' && deniedRows.body.entries[0].level === 'warn', `${deniedRows.body.entries[0].category}/${deniedRows.body.entries[0].level}`);
    ok('记录了 UA', typeof deniedRows.body.entries[0].ua === 'string' && deniedRows.body.entries[0].ua.length >= 3);

    section('上传拒绝与限流');
    const badUpload = await alice.post('/api/upload', { nope: true });
    ok('非 multipart 上传被拒', badUpload.status === 400 && badUpload.body.error?.code === 'bad_content_type', `${badUpload.status}/${badUpload.body.error?.code}`);
    const badUpload2 = await alice.post('/api/upload', { nope: true });
    ok('重复拒绝仍返回 400', badUpload2.status === 400);
    const limitedUpload = await alice.post('/api/upload', { nope: true });
    ok('第 3 次上传触发限流 429', limitedUpload.status === 429, String(limitedUpload.status));
    const uploadRows = await admin.get(`/api/admin/audit?action=upload.reject&actor=${alice.user.id}`);
    ok('上传拒绝写入审计且被节流', uploadRows.body.entries.length === 1, String(uploadRows.body.entries.length));
    const rateRows = await admin.get(`/api/admin/audit?action=rate.limited&actor=${alice.user.id}`);
    ok('限流写入审计', rateRows.body.entries.length >= 1 && rateRows.body.entries[0].target === 'upload', JSON.stringify(rateRows.body.entries.map((e) => e.target)));

    section('筛选、分页与统计');
    const all = await admin.get('/api/admin/audit?limit=200');
    ok('审计接口返回总数与分类', all.status === 200 && all.body.total >= 6 && all.body.categories.includes('auth'), `${all.status}/${all.body.total}`);
    const authRows = await admin.get('/api/admin/audit?category=auth&limit=200');
    ok('按分类筛选：全是 auth', authRows.body.entries.length >= 3 && authRows.body.entries.every((e) => e.category === 'auth'), String(authRows.body.entries.length));
    const warnRows = await admin.get('/api/admin/audit?level=warn&limit=200');
    ok('按级别筛选：全是 warn', warnRows.body.entries.length >= 2 && warnRows.body.entries.every((e) => e.level === 'warn'), JSON.stringify(warnRows.body.entries.map((e) => e.level)));
    const alertRows = await admin.get('/api/admin/audit?level=alert&limit=200');
    ok('封禁登录是 alert', alertRows.body.entries.some((e) => e.action === 'login.blocked'), JSON.stringify(alertRows.body.entries.map((e) => e.action)));
    const actionRows = await admin.get('/api/admin/audit?action=login.fail&limit=200');
    ok('按动作模糊匹配', actionRows.body.entries.length >= 2 && actionRows.body.entries.every((e) => e.action === 'login.fail'), String(actionRows.body.entries.length));
    const qRows = await admin.get('/api/admin/audit?q=no_such_user&limit=200');
    ok('按关键词命中目标', qRows.body.entries.some((e) => e.target === 'no_such_user'), JSON.stringify(qRows.body.entries.map((e) => e.target)));
    const sinceRows = await admin.get(`/api/admin/audit?since=${Date.now() - 60000}&limit=200`);
    ok('时间范围能过滤', sinceRows.body.entries.length >= 3, String(sinceRows.body.entries.length));
    const oldRows = await admin.get(`/api/admin/audit?until=${Date.now() - 86400000}&limit=200`);
    ok('未来之外的时间段为空', oldRows.body.entries.length === 0, String(oldRows.body.entries.length));
    const page1 = await admin.get('/api/admin/audit?limit=2');
    const page2 = await admin.get('/api/admin/audit?limit=2&offset=2');
    ok('分页第一页 2 条且还有更多', page1.body.entries.length === 2 && page1.body.hasMore === true, JSON.stringify({ n: page1.body.entries.length, more: page1.body.hasMore }));
    ok('第二页与第一页不重复', page2.body.entries.length >= 1 && page2.body.entries[0].id < page1.body.entries[1].id);
    const badCat = await admin.get('/api/admin/audit?category=nope');
    ok('未知分类报 400', badCat.status === 400 && badCat.body.error?.code === 'bad_category', String(badCat.status));
    const badLevel = await admin.get('/api/admin/audit?level=nope');
    ok('未知级别报 400', badLevel.status === 400 && badLevel.body.error?.code === 'bad_level', String(badLevel.status));

    section('CSV 导出');
    const csv = await admin.get('/api/admin/audit.csv?category=auth', { raw: true });
    const csvBuf = Buffer.from(await csv.arrayBuffer());
    const csvText = csvBuf.toString('utf8');
    ok('导出返回 CSV', csv.status === 200 && /text\/csv/.test(csv.headers.get('content-type')), csv.headers.get('content-type'));
    ok('带下载文件名', /attachment; filename="tide-audit-/.test(csv.headers.get('content-disposition') || ''), csv.headers.get('content-disposition'));
    ok('CSV 有 BOM（Excel 不乱码）', csvBuf[0] === 0xef && csvBuf[1] === 0xbb && csvBuf[2] === 0xbf, csvBuf.subarray(0, 3).toString('hex'));
    ok('表头字段齐全', csvText.includes('id,time,category,level,actor_id,action,target,ip,ua,meta'), csvText.slice(0, 80));
    ok('导出内容包含认证事件', csvText.includes('login.fail') && csvText.includes('login.blocked'), csvText.slice(0, 200));
    ok('CSV 公式注入被转义', csvText.includes(`"'-2+3"`), csvText.split('\n').find((l) => l.includes('-2+3')) || '没找到公式用户名');
    ok('导出只看得到筛选后的分类', !csvText.includes(',content,') && !csvText.includes(',admin,'), 'CSV 里混进了其它分类');
    const exportRow = await admin.get('/api/admin/audit?action=admin.audit.export&limit=5');
    ok('导出动作本身也记审计', exportRow.body.entries.length >= 1, String(exportRow.body.entries.length));
    const noCsv = await alice.get('/api/admin/audit.csv');
    ok('普通用户不能导出', noCsv.status === 403, String(noCsv.status));

    section('清理');
    const beforePurge = await admin.get('/api/admin/audit?limit=1');
    const purge = await admin.post('/api/admin/audit/purge', { beforeDays: 0 });
    ok('清理返回删除条数', purge.status === 200 && purge.body.deleted >= beforePurge.body.total - 1, JSON.stringify(purge.body));
    const afterPurge = await admin.get('/api/admin/audit?limit=50');
    ok('清理后只剩清理动作本身', afterPurge.body.total <= 2 && afterPurge.body.entries.some((e) => e.action === 'admin.audit.purge'), JSON.stringify(afterPurge.body.entries.map((e) => e.action)));
    const badPurge = await alice.post('/api/admin/audit/purge', { beforeDays: 0 });
    ok('普通用户不能清理', badPurge.status === 403, String(badPurge.status));

  } catch (e) {
    failed += 1;
    failures.push({ name: '测试异常', detail: e.stack });
    console.error('\n测试异常：', e.message);
    if (child && child.log) console.error(child.log.slice(-2000));
  } finally {
    if (child) {
      await new Promise((resolve) => {
        child.once('exit', resolve);
        child.kill('SIGTERM');
        setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
        setTimeout(resolve, 2500);
      });
    }
    console.log(`\n${'─'.repeat(48)}`);
    if (failed === 0) console.log(`\x1b[32m安全审计测试全部通过：${passed} 项\x1b[0m`);
    else {
      console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
      for (const f of failures) console.log(`  · ${f.name}\n    ${(f.detail || '').slice(0, 800)}`);
    }
    process.exit(failed === 0 ? 0 : 1);
  }
})();
