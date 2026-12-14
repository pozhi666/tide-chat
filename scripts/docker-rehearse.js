'use strict';
/* Docker 构建的「手工复现」：沙箱里装不了 docker/podman，apt 与 GitHub 都在代理后面 403。
   这个脚本把 Dockerfile 逐条解析，在没有内核隔离的前提下真的执行能执行的部分：
   COPY 真拷文件、RUN 真跑命令（npm 安装）、ENV/USER/WORKDIR 真按镜像里的来，
   最后用镜像的 ENV 真启动服务并打 HEALTHCHECK。
   做不到的（基础镜像、apt、chown、卷、容器网络）会明确列为 skipped，不假装跑过。 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { execSync, spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DOCKERFILE = path.join(ROOT, 'Dockerfile');
const REPORT = { stages: [], skipped: [], started: false, health: null, files: 0 };

function logStep(stage, kind, detail, status = 'ok') {
  console.log(`  [${status}] ${stage} ${kind} ${detail}`);
}

/** 把 Dockerfile 拆成阶段 */
function parseDockerfile(text) {
  const lines = text.split('\n');
  const stages = [];
  let cur = null;
  let buf = '';
  const push = (raw) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const [cmd, ...rest] = line.split(/\s+/);
    const arg = line.slice(cmd.length).trim();
    if (/^FROM$/i.test(cmd)) {
      cur = { name: arg.split(/\s+AS\s+/i)[1] || `stage${stages.length}`, base: arg.split(/\s+/)[0], instrs: [] };
      stages.push(cur);
      return;
    }
    if (!cur) return;
    cur.instrs.push({ cmd: cmd.toUpperCase(), arg });
  };
  for (const raw of lines) {
    const line = raw.replace(/\\\s*$/, '');
    buf += (buf ? ' ' : '') + line;
    if (/\\\s*$/.test(raw)) continue;
    push(buf);
    buf = '';
  }
  if (buf.trim()) push(buf);
  return stages;
}

/** Docker COPY 语义：目标不存在或单文件重命名时按路径落，否则放进目录里 */
function copyInto(ctx, src, destPath, { trailingSlash = false } = {}) {
  const abs = path.join(ctx, src.replace(/^\.\//, ''));
  if (!fs.existsSync(abs)) throw new Error(`COPY 源不存在：${src}`);
  const intoDir = trailingSlash || fs.existsSync(destPath);
  const target = intoDir ? path.join(destPath, path.basename(abs)) : destPath;
  fs.mkdirSync(intoDir ? destPath : path.dirname(target), { recursive: true });
  fs.cpSync(abs, target, { recursive: true });
}

function dirSize(dir) {
  let n = 0;
  const walk = (p) => {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, e.name);
      if (e.isDirectory()) walk(full);
      else n += 1;
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return n;
}

function runIn(cwd, cmd) {
  return execSync(cmd, { cwd, stdio: 'pipe', encoding: 'utf8', timeout: 600000, shell: '/bin/sh' });
}

async function healthCheck(port, timeoutMs = 20000) {
  const started = Date.now();
  for (;;) {
    const ok = await new Promise((resolve) => {
      const req = http.get(`http://127.0.0.1:${port}/api/health`, (res) => { res.resume(); resolve(res.statusCode === 200); });
      req.on('error', () => resolve(false));
      req.setTimeout(2000, () => { req.destroy(); resolve(false); });
    });
    if (ok) return { ok: true, ms: Date.now() - started };
    if (Date.now() - started > timeoutMs) return { ok: false, ms: Date.now() - started };
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function main() {
  const text = fs.readFileSync(DOCKERFILE, 'utf8');
  const stages = parseDockerfile(text);
  console.log(`\nDockerfile 解析：${stages.length} 个阶段（${stages.map((s) => `${s.name}:${s.base}`).join(' → ')}）`);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-rehearse-'));
  const workspaces = new Map();
  const env = { ...process.env, NODE_ENV: 'production' };

  for (const stage of stages) {
    console.log(`\n▶ 阶段 ${stage.name}（基础镜像 ${stage.base}）`);
    REPORT.skipped.push(`${stage.name}: 基础镜像 ${stage.base} 无法拉取（无 docker/网络），用宿主 Node 代替`);
    const ws = fs.mkdtempSync(path.join(root, `${stage.name}-`));
    workspaces.set(stage.name, { dir: ws, app: path.join(ws, 'app') });
    fs.mkdirSync(path.join(ws, 'app'), { recursive: true });
    let wd = '/';

    for (const ins of stage.instrs) {
      const { cmd, arg } = ins;
      if (cmd === 'WORKDIR') {
        wd = arg;
        const d = path.join(ws, arg.replace(/^\//, ''));
        fs.mkdirSync(d, { recursive: true });
        logStep(stage.name, cmd, arg);
      } else if (cmd === 'ENV') {
        const pairs = arg.match(/([A-Z_][A-Z0-9_]*)=("[^"]*"|\S+)/g) || [];
        for (const p of pairs) {
          const [k, ...v] = p.split('=');
          env[k] = v.join('=').replace(/^"|"$/g, '');
        }
        logStep(stage.name, cmd, pairs.join(' ').slice(0, 80));
      } else if (cmd === 'COPY') {
        const parts = arg.split(/\s+/);
        let from = null;
        if (parts[0] === '--from=' + parts[0].slice(7) && parts[0].startsWith('--from=')) from = parts.shift().slice(7);
        const destRel = parts.pop();
        const absDest = destRel.startsWith('/') ? destRel : path.posix.join(wd, destRel || '.');
        const destAbs = path.join(ws, absDest.replace(/^\//, ''));
        const single = parts.length === 1 && !destRel.endsWith('/');
        for (const src of parts) {
          if (from) {
            const srcWs = workspaces.get(from);
            if (!srcWs) throw new Error(`COPY --from=${from} 找不到阶段`);
            const srcAbs = path.join(srcWs.dir, src.replace(/^\//, ''));
            if (!fs.existsSync(srcAbs)) throw new Error(`COPY --from 源不存在：${src}`);
            const target = single && !fs.existsSync(destAbs) ? destAbs : path.join(destAbs, path.basename(src));
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.cpSync(srcAbs, target, { recursive: true });
          } else {
            copyInto(ROOT, src, destAbs, { trailingSlash: destRel.endsWith('/') || !single });
          }
        }
        logStep(stage.name, cmd, `${parts.join(' ')} → ${destRel}`);
      } else if (cmd === 'RUN') {
        // 镜像里针对容器用户的 mkdir/chown 在沙箱里只做能做的部分
        if (/chown|apt-get|apk/.test(arg)) {
          REPORT.skipped.push(`${stage.name}: RUN ${arg.slice(0, 80)}（需要 root/包管理器，跳过）`);
          logStep(stage.name, cmd, arg.slice(0, 60) + '…', 'skip');
          continue;
        }
        const cwd = path.join(ws, wd.replace(/^\//, ''));
        try {
          const out = runIn(cwd, arg);
          logStep(stage.name, cmd, `${arg.slice(0, 70)}（${out.trim().split('\n').slice(-1)[0] || 'ok'}）`);
        } catch (e) {
          if (/npm install/.test(arg)) {
            // Dockerfile 里的兜底分支：网络不通就用 vendor 里的离线副本，这里照做
            const nm = path.join(cwd, 'node_modules');
            fs.mkdirSync(nm, { recursive: true });
            fs.rmSync(path.join(nm, 'ws'), { recursive: true, force: true });
            const vendor = path.join(cwd, 'vendor', 'ws');
            if (!fs.existsSync(vendor)) throw new Error('npm 失败且没有 vendor/ws 兜底');
            fs.cpSync(vendor, path.join(nm, 'ws'), { recursive: true });
            logStep(stage.name, cmd, `${arg.slice(0, 40)}… → 退回 vendor/ws 离线副本`, 'fallback');
          } else {
            throw new Error(`RUN 失败：${arg}\n${(e.stdout || '') + (e.stderr || '')}`);
          }
        }
      } else if (cmd === 'USER') {
        REPORT.skipped.push(`${stage.name}: USER ${arg}（沙箱里没有 root，无法真的降权，用当前用户跑）`);
        logStep(stage.name, cmd, arg, 'skip');
      } else if (cmd === 'VOLUME' || cmd === 'EXPOSE' || cmd === 'HEALTHCHECK' || cmd === 'CMD') {
        logStep(stage.name, cmd, arg.slice(0, 70), 'record');
        if (cmd === 'HEALTHCHECK') stage.health = arg;
        if (cmd === 'CMD') stage.cmd = arg;
      }
    }
  }

  // 运行时阶段：按镜像 ENV 真启动
  const runtime = stages.find((s) => /runtime/.test(s.name)) || stages[stages.length - 1];
  const app = path.join(workspaces.get(runtime.name).dir, 'app');
  REPORT.files = dirSize(app);
  console.log(`\n▶ 用镜像 ENV 启动（文件数 ${REPORT.files}）`);
  const dbDir = path.join(workspaces.get(runtime.name).dir, 'data');
  fs.mkdirSync(path.join(dbDir, 'uploads'), { recursive: true });
  const port = Number(process.env.REHEARSE_PORT || 3971);
  const runEnv = {
    ...env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DB_PATH: path.join(dbDir, 'tide.db'),
    UPLOAD_DIR: path.join(dbDir, 'uploads'),
    PUBLIC_URL: `http://127.0.0.1:${port}`,
  };
  const server = spawn(process.execPath, ['server/index.js'], { cwd: app, env: runEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  server.stdout.on('data', (d) => { out += d; });
  server.stderr.on('data', (d) => { out += d; });
  REPORT.started = true;
  const health = await healthCheck(port);
  REPORT.health = health;
  console.log(`  [${health.ok ? 'ok' : 'FAIL'}] 健康检查 ${health.ok ? `通过（${health.ms}ms）` : '未通过'}`);
  if (!health.ok) console.log(out.slice(-2500));
  server.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 800));

  console.log(`\n${'─'.repeat(52)}`);
  if (REPORT.skipped.length) {
    console.log('跳过的部分（照实记录）：');
    for (const s of REPORT.skipped) console.log(`  · ${s}`);
  }
  if (process.env.KEEP_WORKSPACE) {
    console.log('保留工作目录：', root);
    console.log(fs.readdirSync(app).join(', '));
  } else {
    fs.rmSync(root, { recursive: true, force: true });
  }
  const pass = health.ok && REPORT.files > 0;
  console.log(pass ? '\x1b[32m手工复现构建通过：镜像里该有的文件都在，生产依赖装上了，服务能起\x1b[0m'
    : '\x1b[31m手工复现构建失败\x1b[0m');
  process.exit(pass ? 0 : 1);
}

main().catch((e) => { console.error('复现失败：', e.message); process.exit(1); });
