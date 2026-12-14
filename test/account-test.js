'use strict';
/** 账号体系：多设备会话、远程登出、邮箱验证、找回密码、真实 SMTP 投递 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');
const { Client } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-acct-'));
const DB = path.join(TMP, 'a.db');
const PORT = Number(process.env.ACCT_PORT || 3945);
const SMTP_PORT = Number(process.env.ACCT_SMTP_PORT || 3946);
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}

function waitHealth(port) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const req = http.get(`http://127.0.0.1:${port}/api/health`, (res) => { res.resume(); resolve(); });
      req.on('error', () => { if (Date.now() - started > 15000) reject(new Error('服务启动超时')); else setTimeout(tick, 150); });
    };
    tick();
  });
}

/** 极简 SMTP 服务器，只够收下一封信 */
function fakeSmtp() {
  const mails = [];
  const server = net.createServer((socket) => {
    let buf = '';
    let inData = false;
    let message = '';
    let authed = 0;
    socket.write('220 fake.local ESMTP\r\n');
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (inData) {
        const end = buf.indexOf('\r\n.\r\n');
        if (end >= 0) {
          message += buf.slice(0, end);
          mails.push(message);
          buf = buf.slice(end + 5);
          inData = false;
          message = '';
          socket.write('250 OK queued\r\n');
        } else {
          message += buf;
          buf = '';
        }
        return;
      }
      let idx;
      while ((idx = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const cmd = line.toUpperCase();
        if (cmd.startsWith('EHLO') || cmd.startsWith('HELO')) socket.write('250-fake.local\r\n250-AUTH LOGIN\r\n250 OK\r\n');
        else if (cmd.startsWith('AUTH LOGIN')) { authed = 1; socket.write('334 VXNlcm5hbWU6\r\n'); }
        else if (authed === 1) { authed = 2; socket.write('334 UGFzc3dvcmQ6\r\n'); }
        else if (authed === 2) { authed = 3; socket.write('235 2.7.0 Authentication successful\r\n'); }
        else if (cmd.startsWith('MAIL FROM')) socket.write('250 OK\r\n');
        else if (cmd.startsWith('RCPT TO')) socket.write('250 OK\r\n');
        else if (cmd === 'DATA') { inData = true; socket.write('354 End data with <CR><LF>.<CR><LF>\r\n'); }
        else if (cmd === 'QUIT') { socket.write('221 Bye\r\n'); socket.end(); }
        else socket.write('250 OK\r\n');
      }
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(SMTP_PORT, '127.0.0.1', () => resolve({ server, mails })));
}

function decodeMail(raw) {
  const parts = raw.split('\r\n\r\n');
  const body = parts.slice(1).join('\r\n\r\n').replace(/\r\n/g, '');
  try { return Buffer.from(body, 'base64').toString('utf8'); } catch { return raw; }
}

async function main() {
  console.log('\n\x1b[1m账号体系\x1b[0m');
  const smtp = await fakeSmtp();
  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DB_PATH: DB,
      UPLOAD_DIR: path.join(TMP, 'up'), SECRET: 'acct-secret',
      PUBLIC_URL: BASE, SMTP_HOST: '127.0.0.1', SMTP_PORT: String(SMTP_PORT),
      SMTP_USER: 'u', SMTP_PASS: 'p', MAIL_FROM: 'Tide <no-reply@tide.local>',
      RATE_API_LIMIT: '100000', RATE_LOGIN_LIMIT: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });

  try {
    await waitHealth(PORT);

    const alice = new Client(BASE);
    await alice.register('acct_alice', 'pass1234', '账号甲');
    const second = new Client(BASE);
    await second.login('acct_alice', 'pass1234');

    // 多设备会话
    const list = await alice.get('/api/me/sessions');
    ok('能看到两台设备的登录记录', list.status === 200 && list.body.sessions.filter((s) => !s.revoked).length === 2);
    ok('标出当前设备', list.body.sessions.filter((s) => s.current).length === 1);
    ok('会话带设备与 IP 信息', !!list.body.sessions[0].device && !!list.body.sessions[0].ip);

    const other = list.body.sessions.find((s) => !s.current);
    const del = await alice.del(`/api/me/sessions/${other.id}`);
    ok('可以远程登出指定设备', del.status === 200);
    const secondMe = await second.get('/api/me');
    ok('被登出的设备立刻失效', secondMe.status === 401);

    // 第三台设备 + 一键登出其它设备
    const third = new Client(BASE);
    await third.login('acct_alice', 'pass1234');
    const revoke = await alice.post('/api/me/sessions/revoke-others', {});
    ok('一键登出其它设备', revoke.status === 200 && revoke.body.revoked >= 1);
    ok('当前设备仍然可用', (await alice.get('/api/me')).status === 200);

    // 邮箱验证
    const mailBefore = smtp.mails.length;
    const setMail = await alice.post('/api/me/email', { email: 'alice@example.com' });
    ok('提交邮箱后返回已投递', setMail.status === 200 && setMail.body.delivered === 'smtp', JSON.stringify(setMail.body));
    await new Promise((r) => setTimeout(r, 300));
    ok('SMTP 真的收到了验证邮件', smtp.mails.length === mailBefore + 1);
    const verifyBody = decodeMail(smtp.mails[smtp.mails.length - 1]);
    const vToken = /verify-email\?token=([A-Za-z0-9_-]+)/.exec(verifyBody);
    ok('邮件里有验证链接', !!vToken, verifyBody.slice(0, 120));
    if (vToken) {
      const verified = await alice.post('/api/auth/verify-email', { token: vToken[1] });
      ok('验证链接可用', verified.status === 200);
      const me = await alice.get('/api/me');
      ok('验证后标记 emailVerified', me.body.user.emailVerified === true);
    }
    const badVerify = await alice.post('/api/auth/verify-email', { token: 'x'.repeat(30) });
    ok('伪造的验证令牌被拒绝', badVerify.status === 400);

    // 邮箱格式与占用
    ok('非法邮箱被拒绝', (await alice.post('/api/me/email', { email: 'not-an-email' })).status === 400);
    const bob = new Client(BASE);
    await bob.register('acct_bob', 'pass1234', '账号乙');
    ok('邮箱不能被别人占用', (await bob.post('/api/me/email', { email: 'alice@example.com' })).status === 409);

    // 找回密码
    const mailBefore2 = smtp.mails.length;
    const forgot = await alice.post('/api/auth/forgot', { account: 'acct_alice' });
    ok('找回密码请求被接受', forgot.status === 200 && forgot.body.delivered === 'smtp');
    await new Promise((r) => setTimeout(r, 300));
    const resetMail = smtp.mails.length > mailBefore2 ? decodeMail(smtp.mails[smtp.mails.length - 1]) : '';
    const rToken = /reset-password\?token=([A-Za-z0-9_-]+)/.exec(resetMail);
    ok('邮件里有重置链接', !!rToken, resetMail.slice(0, 120));
    ok('不存在的账号也返回成功（防枚举）', (await alice.post('/api/auth/forgot', { account: 'nobody_here' })).status === 200);
    if (rToken) {
      ok('弱密码被拒绝', (await alice.post('/api/auth/reset', { token: rToken[1], password: '123' })).status === 400);
      const reset = await alice.post('/api/auth/reset', { token: rToken[1], password: 'newpass99' });
      ok('重置密码成功', reset.status === 200);
      ok('旧会话被全部登出', (await alice.get('/api/me')).status === 401);
      const fresh = new Client(BASE);
      const relogin = await fresh.login('acct_alice', 'newpass99');
      ok('新密码可以登录', !!relogin.token);
      ok('旧密码不再可用', (await new Client(BASE).post('/api/auth/login', { username: 'acct_alice', password: 'pass1234' })).status === 401);
      ok('令牌不能重复使用', (await fresh.post('/api/auth/reset', { token: rToken[1], password: 'again1234' })).status === 400);
    }
  } finally {
    await new Promise((resolve) => {
      proc.once('exit', resolve);
      proc.kill('SIGTERM');
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
      setTimeout(resolve, 2500);
    });
    await new Promise((r) => smtp.server.close(r));
    fs.rmSync(TMP, { recursive: true, force: true });
    if (failed) console.log(log.slice(-1200));
  }

  console.log(`\n${'─'.repeat(48)}`);
  if (failed === 0) console.log(`\x1b[32m账号测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
