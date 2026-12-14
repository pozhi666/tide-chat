'use strict';
/** 运维能力：结构化日志、Prometheus 指标、深度健康检查、指标鉴权 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { Client } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-ops-'));
const PORT = Number(process.env.OPS_PORT || 3947);
const PORT2 = PORT + 1;
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}
function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on('error', reject);
  });
}
function waitHealth(port) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const req = http.get(`http://127.0.0.1:${port}/api/health`, (res) => { res.resume(); resolve(); });
      req.on('error', () => { if (Date.now() - started > 15000) reject(new Error('启动超时')); else setTimeout(tick, 150); });
    };
    tick();
  });
}
function startServer(port, extraEnv = {}) {
  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1', DB_PATH: path.join(TMP, `o${port}.db`),
      UPLOAD_DIR: path.join(TMP, `up${port}`), SECRET: 'ops-secret', RATE_API_LIMIT: '100000', ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.log = '';
  proc.stdout.on('data', (d) => { proc.log += d; });
  proc.stderr.on('data', (d) => { proc.log += d; });
  return proc;
}
async function stop(proc) {
  await new Promise((resolve) => {
    proc.once('exit', resolve);
    proc.kill('SIGTERM');
    setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
    setTimeout(resolve, 2500);
  });
}

async function main() {
  console.log('\n\x1b[1m运维与可观测性\x1b[0m');
  const proc = startServer(PORT);
  try {
    await waitHealth(PORT);

    const deep = await get(`${BASE}/api/health/deep`);
    const deepBody = JSON.parse(deep.body);
    ok('深度健康检查返回 200', deep.status === 200);
    ok('检查项包含数据库', deepBody.checks.db === 'ok');
    ok('检查项包含上传目录可写', deepBody.checks.uploads === 'ok');
    ok('检查项包含磁盘余量', typeof deepBody.checks.diskFreeMb === 'number' && deepBody.checks.diskFreeMb > 0);

    const m1 = await get(`${BASE}/metrics`);
    ok('指标端点可直接访问', m1.status === 200);
    ok('指标是 Prometheus 文本格式', /# TYPE http_requests_total counter/.test(m1.body), m1.body.slice(0, 80));
    ok('包含进程指标', m1.body.includes('process_uptime_seconds') && m1.body.includes('process_resident_memory_bytes'));

    const alice = new Client(BASE);
    await alice.register('ops_alice', 'pass1234', '运维甲');
    await alice.post('/api/rooms/1/messages', { body: '指标计数测试' });
    await alice.post('/api/rooms/1/messages', { body: '指标计数测试 2' });
    await get(`${BASE}/api/definitely-not-a-route`);

    const m2 = await get(`${BASE}/metrics`);
    const msgCount = Number((/^messages_total (\d+)$/m.exec(m2.body) || [])[1]);
    ok('消息计数随发送增长', msgCount >= 2, `messages_total=${msgCount}`);
    ok('统计了 404 状态码', /http_requests_total\{method="GET",status="404"\} \d+/.test(m2.body));
    ok('记录请求耗时直方图', /http_request_duration_seconds_bucket\{le="0.01"/.test(m2.body));

    const m3 = await get(`${BASE}/metrics`);
    const reqA = Number((/http_requests_total\{method="GET",status="200"\} (\d+)/.exec(m1.body) || [])[1]);
    const reqB = Number((/http_requests_total\{method="GET",status="200"\} (\d+)/.exec(m3.body) || [])[1]);
    ok('请求计数单调递增', reqB > reqA, `${reqA} → ${reqB}`);

    // 结构化日志
    const lines = proc.log.trim().split('\n').filter((l) => l.startsWith('{'));
    ok('日志是单行 JSON', lines.length > 0);
    const parsed = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    ok('日志条目带 ts/level/msg', parsed.every((p) => p.ts && p.level && p.msg));
    const httpLines = parsed.filter((p) => p.msg === 'http');
    ok('记录了 HTTP 访问日志', httpLines.length > 0);
    ok('访问日志带状态码与耗时', httpLines.every((p) => typeof p.status === 'number' && typeof p.ms === 'number'));
    ok('访问日志能带上用户 id', httpLines.some((p) => p.uid === alice.user.id), JSON.stringify(httpLines.slice(-2)));
  } finally {
    await stop(proc);
  }

  // 指标鉴权
  const proc2 = startServer(PORT2, { METRICS_TOKEN: 'secret-metrics' });
  try {
    await waitHealth(PORT2);
    const noToken = await get(`http://127.0.0.1:${PORT2}/metrics`);
    ok('配置令牌后未授权访问被拒', noToken.status === 401);
    const withToken = await get(`http://127.0.0.1:${PORT2}/metrics?token=secret-metrics`);
    ok('带正确令牌可访问', withToken.status === 200 && withToken.body.includes('http_requests_total'));
    const withHeader = await get(`http://127.0.0.1:${PORT2}/metrics`, { 'x-metrics-token': 'secret-metrics' });
    ok('也支持请求头传令牌', withHeader.status === 200);
  } finally {
    await stop(proc2);
    fs.rmSync(TMP, { recursive: true, force: true });
  }

  console.log(`\n${'─'.repeat(48)}`);
  if (failed === 0) console.log(`\x1b[32m运维测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
