'use strict';
/* ==========================================================================
   数据耐久：快照、发布、恢复
   - 启动时若 data 目录为空或库文件缺失，尝试从备份归档恢复（失败就按空库启动，
     绝不因为备份有问题而卡住服务）
   - 运行期间按 BACKUP_INTERVAL_MIN（默认 10 分钟）用 VACUUM INTO 生成干净快照，
     连同 .secret 和 manifest 打成 zip；进程收到 SIGTERM 前再冲一次
   - 发布通道可插拔：dir（默认，落盘到 BACKUP_PUBLISH_DIR）/ http（PUT 到备份网关）/
     cmd（交给外部命令，比如平台的文件工具）/ none（只留本地快照）
   ========================================================================== */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');
const logger = require('./logger');

const usePg = ['pg', 'pglite'].includes(String(process.env.STORAGE || 'sqlite').toLowerCase());
const cfg = config.backup;
const NAME = cfg.archiveName;

const state = {
  startedAt: null,
  timer: null,
  lastRunAt: 0,
  lastOkAt: 0,
  lastError: null,
  lastFile: null,
  lastBytes: 0,
  lastReason: null,
  runs: 0,
  failures: 0,
  restored: null,
  nextRunAt: 0,
};

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const exists = (p) => { try { return fs.statSync(p).size > 0; } catch { return false; } };

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 库里有多少用户/消息，用来在日志和恢复结果里核对 */
function inspectDb(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const check = db.prepare('PRAGMA integrity_check').get();
    const ok = Object.values(check || {})[0] === 'ok';
    const count = (table) => {
      try { return db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c; } catch { return null; }
    };
    return { ok, users: count('users'), messages: count('messages'), rooms: count('rooms') };
  } finally {
    db.close();
  }
}

/* ------------------------------ 快照 ------------------------------ */

function snapshot(reason = 'manual') {
  if (usePg) return { ok: false, skipped: 'pg', reason: 'PG 存储下没有 SQLite 文件可快照' };
  if (!exists(config.dbPath)) return { ok: false, error: 'no_db', reason: '库文件不存在' };
  const dir = ensureDir(cfg.dir);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-snap-'));
  const cleanDb = path.join(tmpDir, 'tide.db');
  try {
    // VACUUM INTO 产出的库不带 WAL，也不会把半成品写进去
    const src = new DatabaseSync(config.dbPath);
    try {
      src.exec('PRAGMA busy_timeout = 5000');
      src.exec(`VACUUM INTO '${cleanDb.replace(/'/g, "''")}'`);
    } finally {
      src.close();
    }
    const info = inspectDb(cleanDb);
    if (!info.ok) throw new Error('integrity_check 未通过');
    const secretFile = path.join(config.dataDir, '.secret');
    const manifest = {
      app: 'tide-chatroom',
      version: config.version,
      createdAt: new Date().toISOString(),
      reason,
      dbBytes: fs.statSync(cleanDb).size,
      dbSha256: sha256(cleanDb),
      secret: exists(secretFile) ? { bytes: fs.statSync(secretFile).size, sha256: sha256(secretFile) } : null,
      counts: { users: info.users, messages: info.messages, rooms: info.rooms },
      storage: usePg ? 'pg' : 'sqlite',
    };
    fs.writeFileSync(path.join(tmpDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    if (exists(secretFile)) fs.copyFileSync(secretFile, path.join(tmpDir, '.secret'));
    const base = stamp();
    let name = `tide-${base}.zip`;
    for (let i = 2; fs.existsSync(path.join(dir, name)); i += 1) {
      name = `tide-${base}-${i}.zip`;
    }
    const outFile = path.join(dir, name);
    execFileSync('zip', ['-q', '-j', outFile, 'tide.db', 'manifest.json', ...(exists(secretFile) ? ['.secret'] : [])], {
      cwd: tmpDir, timeout: 60_000,
    });
    // 固定的“最新一份”，方便恢复时按名字找
    const latest = path.join(dir, NAME);
    try { fs.copyFileSync(outFile, latest); } catch { /* ignore */ }
    prune(dir, outFile);
    state.lastRunAt = Date.now();
    state.lastFile = outFile;
    state.lastBytes = fs.statSync(outFile).size;
    state.lastReason = reason;
    state.runs += 1;
    logger.info('backup.snapshot', { reason, file: name, bytes: state.lastBytes, users: info.users, messages: info.messages });
    return { ok: true, file: outFile, latest, bytes: state.lastBytes, sha256: sha256(outFile), manifest };
  } catch (e) {
    state.failures += 1;
    state.lastError = e.message;
    logger.error('backup.snapshot_failed', { reason, error: e.message });
    return { ok: false, error: e.message };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function prune(dir, protect = null) {
  try {
    const keep = Math.max(1, cfg.keep);
    // 按修改时间排序，别按名字：同一秒里的 -2 后缀按字典序会排到最前面，
    // 那样刚写出来的快照会被当成“最旧的一份”删掉，紧接着 stat 就 ENOENT。
    const files = fs.readdirSync(dir)
      .filter((f) => /^tide-\d{8}-\d{6}(-\d+)?\.zip$/.test(f))
      .map((f) => ({ f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => a.mtime - b.mtime)
      .map((x) => x.f);
    while (files.length > keep) {
      const name = files.shift();
      const victim = path.join(dir, name);
      if (protect && path.resolve(victim) === path.resolve(protect)) {
        files.push(name);
        break;
      }
      fs.rmSync(victim, { force: true });
    }
  } catch { /* ignore */ }
}

/* ------------------------------ 发布 ------------------------------ */

function publish(file, { archiveName = NAME } = {}) {
  const target = archiveName;
  try {
    switch (cfg.bridge) {
      case 'none':
        return { ok: true, bridge: 'none', skipped: true, file };
      case 'dir': {
        const dir = ensureDir(cfg.publishDir);
        const dest = path.join(dir, target);
        const tmp = `${dest}.tmp`;
        fs.copyFileSync(file, tmp);
        fs.renameSync(tmp, dest);
        logger.info('backup.published', { bridge: 'dir', dest, bytes: fs.statSync(dest).size });
        return { ok: true, bridge: 'dir', dest, bytes: fs.statSync(dest).size };
      }
      case 'http': {
        if (!cfg.httpUrl) return { ok: false, bridge: 'http', error: 'BACKUP_HTTP_URL 未配置' };
        const local = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(cfg.httpUrl);
        const args = ['-fsS', '--max-time', '60', '-X', 'PUT', '-T', file, cfg.httpUrl];
        if (local) args.push('--noproxy', '*');
        if (cfg.httpToken) args.push('-H', `Authorization: Bearer ${cfg.httpToken}`);
        const env = local ? { ...process.env, NO_PROXY: '*', no_proxy: '*' } : process.env;
        execFileSync('curl', args, { timeout: 90_000, stdio: 'pipe', env });
        logger.info('backup.published', { bridge: 'http', url: cfg.httpUrl });
        return { ok: true, bridge: 'http', url: cfg.httpUrl };
      }
      case 'cmd': {
        if (!cfg.cmd) return { ok: false, bridge: 'cmd', error: 'BACKUP_CMD 未配置' };
        execFileSync('/bin/sh', ['-c', cfg.cmd, 'backup-publish', file, target], { timeout: 120_000, stdio: 'pipe' });
        logger.info('backup.published', { bridge: 'cmd' });
        return { ok: true, bridge: 'cmd' };
      }
      default:
        return { ok: false, bridge: cfg.bridge, error: `未知发布通道 ${cfg.bridge}` };
    }
  } catch (e) {
    state.lastError = `publish: ${e.message}`;
    logger.error('backup.publish_failed', { bridge: cfg.bridge, error: e.message });
    return { ok: false, bridge: cfg.bridge, error: e.message };
  }
}

/** 快照 + 发布，定时器和 SIGTERM 都走这里 */
function run(reason = 'interval', { publishNow = true } = {}) {
  const snap = snapshot(reason);
  if (!snap.ok) return snap;
  const pub = publishNow ? publish(snap.file) : { ok: true, skipped: true };
  if (pub.ok) state.lastOkAt = Date.now();
  else state.lastError = pub.error || 'publish failed';
  return { ...snap, publish: pub };
}

/* ------------------------------ 恢复 ------------------------------ */

function unzipTo(zipFile, dest) {
  execFileSync('unzip', ['-q', '-o', zipFile, '-d', dest], { timeout: 60_000 });
}

function findEntry(root, name) {
  const candidates = [path.join(root, name), path.join(root, 'data', name)];
  for (const c of candidates) if (exists(c)) return c;
  return null;
}

function cleanupDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function verifyArchive(zipFile, { keep = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-check-'));
  try {
    unzipTo(zipFile, tmp);
    const dbFile = findEntry(tmp, 'tide.db');
    if (!dbFile) return { ok: false, error: '归档里没有 tide.db' };
    const manifestFile = findEntry(tmp, 'manifest.json');
    let manifest = null;
    if (manifestFile) {
      try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch { manifest = null; }
    }
    if (manifest && manifest.dbSha256) {
      const actual = sha256(dbFile);
      if (actual !== manifest.dbSha256) return { ok: false, error: 'manifest 里的 db 校验和不匹配' };
    }
    const info = inspectDb(dbFile);
    if (!info.ok) return { ok: false, error: 'integrity_check 未通过' };
    return { ok: true, dir: tmp, dbFile, secretFile: findEntry(tmp, '.secret'), manifest, info };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (!keep) cleanupDir(tmp);
  }
}

function candidates() {
  const list = [];
  if (cfg.restoreFile) list.push(path.resolve(config.root, cfg.restoreFile));
  list.push(path.join(cfg.dir, NAME));
  list.push(path.join(cfg.publishDir, NAME));
  list.push(path.join(config.dataDir, NAME));
  try {
    const dir = cfg.dir;
    const files = fs.readdirSync(dir).filter((f) => /^tide-\d{8}-\d{6}(-\d+)?\.zip$/.test(f)).sort().reverse();
    for (const f of files) list.push(path.join(dir, f));
  } catch { /* ignore */ }
  return [...new Set(list)].filter(exists);
}

function dbNeedsRestore() {
  if (process.env.BACKUP_FORCE_RESTORE === '1') return { needed: true, why: 'forced' };
  if (!exists(config.dbPath)) return { needed: true, why: 'db_missing' };
  try {
    const info = inspectDb(config.dbPath);
    if (!info.ok) return { needed: true, why: 'db_broken' };
    if ((info.users || 0) === 0 && (info.messages || 0) === 0) return { needed: true, why: 'db_empty' };
    return { needed: false, why: 'db_ok' };
  } catch (e) {
    return { needed: true, why: `db_unreadable:${e.message}` };
  }
}

function restoreIfNeeded({ force = false } = {}) {
  if (!cfg.enabled) return { restored: false, reason: 'disabled' };
  if (usePg) return { restored: false, reason: 'pg' };
  if (force) process.env.BACKUP_FORCE_RESTORE = '1';
  const need = dbNeedsRestore();
  if (!need.needed) return { restored: false, reason: 'db_ok' };

  const list = candidates();
  if (!list.length) {
    logger.info('backup.restore_none', { why: need.why });
    return { restored: false, reason: 'no_backup', why: need.why };
  }
  for (const zipFile of list) {
    const check = verifyArchive(zipFile, { keep: true });
    if (!check.ok) {
      logger.warn('backup.restore_reject', { file: path.basename(zipFile), error: check.error });
      continue;
    }
    try {
      ensureDir(path.dirname(config.dbPath));
      for (const suffix of ['-wal', '-shm']) {
        const side = `${config.dbPath}${suffix}`;
        if (fs.existsSync(side)) fs.rmSync(side, { force: true });
      }
      fs.copyFileSync(check.dbFile, config.dbPath);
      if (check.secretFile && !process.env.SECRET) {
        fs.copyFileSync(check.secretFile, path.join(config.dataDir, '.secret'));
      }
      state.restored = {
        at: Date.now(), from: path.basename(zipFile), why: need.why,
        users: check.info.users, messages: check.info.messages,
      };
      logger.info('backup.restored', state.restored);
      const info = check.info;
      cleanupDir(check.dir);
      return { restored: true, from: zipFile, ...info };
    } catch (e) {
      logger.error('backup.restore_failed', { file: path.basename(zipFile), error: e.message });
    } finally {
      if (check && check.dir) cleanupDir(check.dir);
    }
  }
  return { restored: false, reason: 'no_valid_backup', why: need.why };
}

/* ------------------------------ 调度 ------------------------------ */

function start() {
  if (!cfg.enabled || usePg || state.timer) return state;
  const ms = Math.max(10_000, Number(cfg.intervalMinutes || 10) * 60_000);
  state.startedAt = Date.now();
  state.nextRunAt = Date.now() + ms;
  state.timer = setInterval(() => { run('interval'); state.nextRunAt = Date.now() + ms; }, ms);
  state.timer.unref?.();
  logger.info('backup.scheduler_started', {
    intervalMinutes: cfg.intervalMinutes, bridge: cfg.bridge, dir: cfg.dir,
  });
  return state;
}

function stop() {
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
}

/** 进程退出前的最后一次快照 */
function flush(reason = 'shutdown') {
  stop();
  return run(reason);
}

function status() {
  return {
    enabled: cfg.enabled,
    storage: usePg ? 'pg' : 'sqlite',
    intervalMinutes: cfg.intervalMinutes,
    bridge: cfg.bridge,
    dir: cfg.dir,
    publishDir: cfg.publishDir,
    keep: cfg.keep,
    running: !!state.timer,
    nextRunAt: state.nextRunAt,
    startedAt: state.startedAt,
    lastRunAt: state.lastRunAt,
    lastOkAt: state.lastOkAt,
    lastReason: state.lastReason,
    lastFile: state.lastFile ? path.basename(state.lastFile) : null,
    lastBytes: state.lastBytes,
    lastError: state.lastError,
    runs: state.runs,
    failures: state.failures,
    restored: state.restored,
  };
}

module.exports = { snapshot, publish, run, restoreIfNeeded, verifyArchive, dbNeedsRestore, start, stop, flush, status, inspectDb, NAME };
