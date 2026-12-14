'use strict';
/* 邮件发送：配了 SMTP 就走 SMTP（自己实现的最小客户端，不引额外依赖），
   没配就退化为「写入 outbox 表 + 打印到控制台」，开发环境点日志里的链接即可。 */
const net = require('node:net');
const tls = require('node:tls');
const config = require('./config');
const { run, all } = require('./db');

/** 记录所有外发邮件，方便排查与在无 SMTP 时取链接 */
function ensureOutbox() {
  run(`CREATE TABLE IF NOT EXISTS mail_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    to_addr TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    error TEXT,
    created_at INTEGER NOT NULL
  )`);
}
ensureOutbox();

function record(to, subject, body, status = 'queued', error = null) {
  run('INSERT INTO mail_outbox (to_addr, subject, body, status, error, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    to, subject, body, status, error, Date.now());
}

function smtpSend({ host, port, user, pass, from, secure, to, subject, body }) {
  return new Promise((resolve, reject) => {
    const socket = secure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    let buffer = '';
    let step = 0;
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      try { socket.write('QUIT\r\n'); } catch { /* ignore */ }
      socket.end();
      if (err) reject(err); else resolve(true);
    };
    socket.setTimeout(8000, () => finish(new Error('SMTP 超时')));
    socket.on('error', finish);

    const send = (line) => socket.write(line + '\r\n');
    const message = [
      `From: ${from}`,
      `To: ${to}`,
      'Subject: =?UTF-8?B?' + Buffer.from(subject, 'utf8').toString('base64') + '?=',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(body, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n'),
    ].join('\r\n');

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\r\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        const code = Number(line.slice(0, 3));
        if (!code) continue;
        if (step === 0 && code === 220) { send(`EHLO tide`); step = 1; continue; }
        if (step === 1) {
          if (code === 250) {
            if (user && pass) { send('AUTH LOGIN'); step = 2; }
            else { send(`MAIL FROM:<${from}>`); step = 5; }
          } else if (code >= 400) finish(new Error(`EHLO 失败: ${line}`));
          continue;
        }
        if (step === 2 && code === 334) { send(Buffer.from(user).toString('base64')); step = 3; continue; }
        if (step === 3 && code === 334) { send(Buffer.from(pass).toString('base64')); step = 4; continue; }
        if (step === 4) {
          if (code === 235) { send(`MAIL FROM:<${from}>`); step = 5; }
          else finish(new Error(`认证失败: ${line}`));
          continue;
        }
        if (step === 5 && code === 250) { send(`RCPT TO:<${to}>`); step = 6; continue; }
        if (step === 6 && (code === 250 || code === 251)) { send('DATA'); step = 7; continue; }
        if (step === 7 && code === 354) { socket.write(message + '\r\n.\r\n'); step = 8; continue; }
        if (step === 8 && code === 250) { finish(null); continue; }
        if (code >= 500) finish(new Error(`SMTP 错误: ${line}`));
      }
    });
  });
}

/**
 * 发信。返回 { delivered: 'smtp' | 'outbox' }。
 * 注意：没有配置 SMTP 时不会真的投递，只写 outbox 并打印到控制台。
 */
async function sendMail(to, subject, body) {
  const cfg = config.mail;
  if (cfg.host) {
    try {
      await smtpSend({ ...cfg, to, subject, body });
      record(to, subject, body, 'sent');
      return { delivered: 'smtp' };
    } catch (e) {
      record(to, subject, body, 'failed', e.message);
      console.error('[mailer] SMTP 发送失败:', e.message);
      return { delivered: 'failed', error: e.message };
    }
  }
  record(to, subject, body, 'outbox');
  console.log(`[mailer] 未配置 SMTP，邮件正文：to=${to} subject=${subject}\n${body}`);
  return { delivered: 'outbox' };
}

function recentMails(limit = 20) {
  return all('SELECT id, to_addr, subject, status, created_at FROM mail_outbox ORDER BY id DESC LIMIT ?', limit);
}

module.exports = { sendMail, recentMails, smtpSend };
