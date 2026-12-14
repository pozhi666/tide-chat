'use strict';
/* 部署产物自检：沙箱里装不了 docker，就把 Dockerfile 与 compose 的静态规则检查一遍，
   再按 Dockerfile 的步骤做一次「模拟构建」——在临时目录里只装生产依赖、用镜像里的环境变量
   启动服务并访问健康检查。这不能替代真实 docker build，但能挡住绝大多数写错路径、
   漏拷文件、依赖装不上的问题。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
let passed = 0;
let failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}

function parseDockerfile(text) {
  const logical = [];
  let buf = '';
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trimEnd();
    if (!line.trim()) continue;
    if (line.trimEnd().endsWith('\\')) { buf += line.trimEnd().slice(0, -1) + ' '; continue; }
    buf += line;
    logical.push(buf.trim());
    buf = '';
  }
  return logical.map((l) => {
    const [instr, ...rest] = l.split(/\s+/);
    return { instr: instr.toUpperCase(), args: rest.join(' ') };
  });
}

async function main() {
  console.log('\n\x1b[1m部署产物静态检查与构建模拟\x1b[0m');
  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');
  const ignore = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8');
  const steps = parseDockerfile(dockerfile);

  const FROM = steps.filter((s) => s.instr === 'FROM');
  ok('Dockerfile 是多阶段构建', FROM.length >= 2, `${FROM.length} 个阶段`);
  ok('基础镜像固定 Node 24', FROM.every((s) => /node:24/.test(s.args)), FROM.map((s) => s.args).join(' | '));
  ok('有 CMD 或 ENTRYPOINT', steps.some((s) => s.instr === 'CMD' || s.instr === 'ENTRYPOINT'));
  ok('以非 root 用户运行', steps.some((s) => /^USER\s+(?!root)/.test(`${s.instr} ${s.args}`)), steps.filter((s) => s.instr === 'USER').map((s) => s.args).join());
  ok('声明了健康检查', steps.some((s) => s.instr === 'HEALTHCHECK'));
  ok('声明了数据卷', steps.some((s) => s.instr === 'VOLUME'));
  ok('暴露 3000 端口', steps.some((s) => s.instr === 'EXPOSE' && s.args.includes('3000')));

  // COPY 的来源路径必须真实存在
  const copySources = steps.filter((s) => s.instr === 'COPY' && !s.args.includes('--from='))
    .map((s) => s.args.split(/\s+/)[0]);
  const missing = copySources.filter((src) => src !== '.' && !fs.existsSync(path.join(ROOT, src.replace(/\*$/, ''))));
  ok('Dockerfile 里 COPY 的路径都存在', missing.length === 0, missing.join(', '));

  ok('.dockerignore 排除了 node_modules 与 data', /node_modules/.test(ignore) && /(^|\n)data(\n|$)/.test(ignore));
  ok('compose 定义了 tide 服务', /services:\s*\n\s*tide:/.test(compose));
  ok('compose 映射了 3000 端口', /"3000:3000"/.test(compose));
  ok('compose 挂了持久卷', /tide-data:\/data/.test(compose) && /tide-data:/.test(compose));
  ok('compose 有健康检查与日志轮转', /healthcheck:/.test(compose) && /max-size/.test(compose));
  ok('compose 的 SECRET 是必填项', /\$\{SECRET:\?/.test(compose));

  // 环境变量名要和 .env.example、config.js 对得上
  const envExample = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
  const composeEnv = [...compose.matchAll(/^\s{6,8}([A-Z][A-Z0-9_]+):/gm)].map((m) => m[1]);
  const unknown = composeEnv.filter((key) => !envExample.includes(`${key}=`) && !['TZ', 'NODE_ENV'].includes(key));
  ok('compose 里的环境变量都在 .env.example 有说明', unknown.length === 0, unknown.join(', '));

  // ---- 模拟构建：按 docker 镜像里的做法，只拷运行时文件、只装生产依赖、用镜像的环境变量启动
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-deploy-'));
  const app = path.join(work, 'app');
  fs.mkdirSync(app, { recursive: true });
  for (const item of ['package.json', 'package-lock.json', 'server', 'public', 'vendor', 'start.sh', 'README.md']) {
    const from = path.join(ROOT, item);
    if (!fs.existsSync(from)) continue;
    fs.cpSync(from, path.join(app, item), { recursive: true });
  }
  const npm = spawnSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: app, encoding: 'utf8', timeout: 180000 });
  const wsPath = path.join(app, 'node_modules/ws');
  if (npm.status !== 0 || !fs.existsSync(path.join(wsPath, 'package.json'))) {
    fs.rmSync(wsPath, { recursive: true, force: true });
    fs.cpSync(path.join(app, 'vendor/ws'), wsPath, { recursive: true });
  }
  const hasWs = fs.existsSync(path.join(wsPath, 'package.json'));
  ok('只装生产依赖能成功（或回落到离线 ws）', hasWs, (npm.stderr || '').slice(-200));
  ok('生产依赖里没有带开发依赖', !fs.existsSync(path.join(app, 'node_modules/jsdom')));

  const dataDir = path.join(work, 'data');
  fs.mkdirSync(path.join(dataDir, 'uploads'), { recursive: true });
  const port = 3961;
  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: app,
    env: { ...process.env, NODE_ENV: 'production', PORT: String(port), HOST: '0.0.0.0', DATA_DIR: dataDir, DB_PATH: path.join(dataDir, 'tide.db'), UPLOAD_DIR: path.join(dataDir, 'uploads') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });

  const health = await new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      const req = http.get(`http://127.0.0.1:${port}/api/health`, (res) => {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      req.on('error', () => { if (Date.now() - started > 15000) resolve({ status: 0, body: '' }); else setTimeout(tick, 150); });
    };
    tick();
  });
  ok('用镜像的环境变量能启动并通过健康检查', health.status === 200 && /"ok":true/.test(health.body), health.body.slice(0, 120));

  const manifest = await new Promise((resolve) => {
    http.get(`http://127.0.0.1:${port}/manifest.webmanifest`, (res) => { res.resume(); resolve(res.statusCode); }).on('error', () => resolve(0));
  });
  ok('静态资源在精简后的目录里也能访问', manifest === 200, String(manifest));

  await new Promise((resolve) => { proc.once('exit', resolve); proc.kill('SIGTERM'); setTimeout(resolve, 2500); });
  fs.rmSync(work, { recursive: true, force: true });
  if (failed) console.log(log.slice(-800));

  console.log(`\n${'─'.repeat(48)}`);
  if (failed === 0) console.log(`\x1b[32m部署检查全部通过：${passed} 项\x1b[0m`);
  else console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
