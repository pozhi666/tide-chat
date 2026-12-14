'use strict';
/* 消息冷热分离：超过阈值的消息搬到只读表 messages_archive，
   归档表保留全文索引，搜索与翻页仍然正确。归档任务可由定时器或管理接口触发。 */
const config = require('./config');
const { all, get, run, tx } = require('./db');
const metrics = require('./metrics');

/** 每个房间自己的保留天数，没单独设就跟着全局走；<=0 表示这个房间不归档 */
function roomCutoffs(now = Date.now()) {
  const rooms = all('SELECT id, name, retention_days FROM rooms');
  const globalDays = config.archive.afterDays;
  const out = [];
  for (const r of rooms) {
    const days = r.retention_days == null ? globalDays : Number(r.retention_days);
    if (!(days > 0)) continue;
    out.push({ roomId: r.id, name: r.name, days, cutoff: now - days * 86400000 });
  }
  return out;
}

function status() {
  const hot = get('SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM messages');
  const cold = get('SELECT COUNT(*) AS n, MAX(created_at) AS newest FROM messages_archive');
  const last = get('SELECT * FROM archive_runs ORDER BY id DESC LIMIT 1');
  const rooms = all(
    `SELECT r.id, r.name, r.retention_days,
            (SELECT COUNT(*) FROM messages m WHERE m.room_id = r.id) AS hot,
            (SELECT COUNT(*) FROM messages_archive a WHERE a.room_id = r.id) AS cold
       FROM rooms r WHERE r.is_dm = 0 ORDER BY r.id`
  ).map((r) => ({
    id: r.id,
    name: r.name,
    retentionDays: r.retention_days == null ? null : Number(r.retention_days),
    effectiveDays: r.retention_days == null ? config.archive.afterDays : Number(r.retention_days),
    hot: r.hot,
    cold: r.cold,
  }));
  return {
    enabled: config.archive.enabled,
    afterDays: config.archive.afterDays,
    intervalMinutes: config.archive.intervalMinutes,
    batchSize: config.archive.batchSize,
    hot: { messages: hot.n, oldestAt: hot.oldest || null },
    archive: { messages: cold.n, newestAt: cold.newest || null },
    rooms,
    lastRun: last ? {
      id: last.id,
      startedAt: last.started_at,
      finishedAt: last.finished_at,
      moved: last.moved,
      cutoff: last.cutoff,
      dryRun: !!last.dry_run,
      error: last.error || null,
    } : null,
  };
}

/**
 * 搬一批（最多 batch 条）到归档表。
 * beforeMs 由调用方算好，保证同一批内部用同一个截止时间。
 */
function moveBatch(cutoff, batch, { dryRun = false, roomId = null } = {}) {
  const rows = roomId
    ? all('SELECT * FROM messages WHERE created_at < ? AND room_id = ? ORDER BY id ASC LIMIT ?', cutoff, roomId, batch)
    : all('SELECT * FROM messages WHERE created_at < ? ORDER BY id ASC LIMIT ?', cutoff, batch);
  if (!rows.length) return 0;
  if (dryRun) return rows.length;

  tx(() => {
    for (const m of rows) {
      run(
        `INSERT OR REPLACE INTO messages_archive
         (id, room_id, user_id, body, kind, reply_to, thread_root, attachment_id, meta, created_at, edited_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        m.id, m.room_id, m.user_id, m.body, m.kind, m.reply_to, m.thread_root, m.attachment_id,
        m.meta || '{}', m.created_at, m.edited_at, m.deleted_at
      );
      // 反应先备份到归档表，再把原记录交给外键级联清理
      const reactions = all('SELECT * FROM reactions WHERE message_id = ?', m.id);
      for (const r of reactions) {
        run('INSERT OR REPLACE INTO reactions_archive (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)',
          r.message_id, r.user_id, r.emoji, r.created_at);
      }
      run('DELETE FROM pins WHERE message_id = ?', m.id);
    }
    run(`DELETE FROM messages WHERE id IN (${rows.map(() => '?').join(',')})`, ...rows.map((m) => m.id));
  });
  return rows.length;
}

/**
 * 跑一次归档。返回 { moved, batches, cutoff, runId }。
 * beforeMs 可显式指定（测试和手工补档用），默认按配置的天数推算。
 */
function runArchive({ beforeMs = null, batch = null, dryRun = false, maxBatches = 50 } = {}) {
  if (!config.archive.enabled && beforeMs == null) {
    return { skipped: true, moved: 0, reason: '归档未启用（ARCHIVE_AFTER_DAYS<=0）' };
  }
  const size = Math.max(1, Math.min(5000, Number(batch) || config.archive.batchSize));
  const started = Date.now();
  // beforeMs 显式给了就当成全局截止时间（测试/补档），否则按房间各自的保留期算
  const scope = beforeMs != null
    ? [{ roomId: null, name: null, days: null, cutoff: Number(beforeMs) }]
    : roomCutoffs(started);
  const cutoff = scope.length ? Math.min(...scope.map((s2) => s2.cutoff)) : Date.now();
  const runRow = run('INSERT INTO archive_runs (started_at, cutoff, dry_run) VALUES (?, ?, ?)', started, cutoff, dryRun ? 1 : 0);
  const runId = Number(runRow.lastInsertRowid);
  let moved = 0;
  let batches = 0;
  try {
    if (dryRun) {
      // 试运行只统计，不搬：按各自截止时间数出候选总数（上限 maxBatches*batch，避免全表扫太久）
      const cap = maxBatches * size;
      let n = 0;
      for (const sc of scope) {
        const one = sc.roomId == null
          ? get('SELECT COUNT(*) AS n FROM messages WHERE created_at < ?', sc.cutoff).n
          : get('SELECT COUNT(*) AS n FROM messages WHERE created_at < ? AND room_id = ?', sc.cutoff, sc.roomId).n;
        n += one;
        if (n >= cap) { n = cap; break; }
      }
      run('UPDATE archive_runs SET finished_at = ?, moved = ? WHERE id = ?', Date.now(), n, runId);
      return { runId, moved: n, batches: 0, cutoff, dryRun: true, rooms: scope.length, durationMs: Date.now() - started };
    }
    const cap = maxBatches * size;
    for (let i = 0; i < maxBatches; i++) {
      if (moved >= cap) break;
      let n = 0;
      for (const sc of scope) {
        const left = size - 0;
        const got = moveBatch(sc.cutoff, left, { roomId: sc.roomId });
        n += got;
      }
      if (!n) break;
      moved += n;
      batches++;
    }
    run('UPDATE archive_runs SET finished_at = ?, moved = ? WHERE id = ?', Date.now(), moved, runId);
    metrics.inc('messages_archived_total', '归档消息总数', {}, moved);
  } catch (e) {
    run('UPDATE archive_runs SET finished_at = ?, moved = ?, error = ? WHERE id = ?', Date.now(), moved, e.message, runId);
    throw e;
  }
  return { runId, moved, batches, cutoff, dryRun, rooms: scope.length, durationMs: Date.now() - started };
}

let timer = null;
function startScheduler(logger = console) {
  if (!config.archive.enabled || timer) return null;
  const intervalMs = Math.max(60_000, config.archive.intervalMinutes * 60_000);
  timer = setInterval(() => {
    try {
      const res = runArchive();
      if (res.moved) logger.info?.(`[archive] 归档 ${res.moved} 条消息`);
    } catch (e) {
      logger.error?.('[archive] 归档失败', e.message);
    }
  }, intervalMs);
  timer.unref?.();
  return timer;
}

function stopScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { status, runArchive, moveBatch, roomCutoffs, startScheduler, stopScheduler };
