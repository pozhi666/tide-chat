'use strict';
/** PostgreSQL 存储后端（PGlite + 同步桥）：验证确实走 PG、方言转换、CRUD、事务、搜索、归档。
   注意：这测的是存储层，不代表整个应用在 PG 上完全跑通（见 README 的现状说明）。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-pg-'));
process.env.STORAGE = 'pg';
process.env.DB_PATH = path.join(TMP, 'app.db');
process.env.UPLOAD_DIR = path.join(TMP, 'up');
process.env.SECRET = 'pg-test-secret';

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}

async function main() {
  console.log('\n\x1b[1mPostgreSQL 存储后端\x1b[0m');
  const db = require('../server/db');
  const repo = require('../server/repo');
  const { seed } = require('../server/schema-seed');

  ok('后端识别为 pg', db.dialect === 'pg' && db.usePg === true);
  ok('能连上并执行查询', db.all('SELECT 1 AS x')[0].x === 1);
  const ver = db.get('SELECT version() AS v');
  ok('底层是真的 PostgreSQL', /PostgreSQL/i.test(ver.v), ver.v);
  const ext = db.all("SELECT extname FROM pg_extension WHERE extname IN ('citext','pg_trgm')").map((r) => r.extname);
  ok('扩展装上了', ext.includes('citext') && ext.includes('pg_trgm'), ext.join(','));

  const seeded = seed();
  ok('种子数据写入成功（含管理员）', !!seeded.admin && seeded.rooms >= 4, JSON.stringify(seeded));

  const now = Date.now();
  const ins = db.run('INSERT INTO users (username, display_name, password_hash, created_at) VALUES (?, ?, ?, ?)',
    'PgAlice', 'PG 甲', 'x', now);
  ok('插入返回自增主键', typeof ins.lastInsertRowid === 'number' && ins.lastInsertRowid > 0, JSON.stringify(ins));
  const back = db.get('SELECT * FROM users WHERE username = ?', 'pgALICE');
  ok('用户名大小写不敏感（CITEXT）', back && back.id === ins.lastInsertRowid, JSON.stringify(back && back.username));
  ok('毫秒时间戳存得下（BIGINT）', back.created_at === now, String(back.created_at));
  ok('隐私列默认 everyone / 开启正在输入', back.presence_visibility === 'everyone' && back.share_typing === 1, JSON.stringify(back));
  db.run('UPDATE users SET presence_visibility = ?, share_typing = ? WHERE id = ?', 'nobody', 0, back.id);
  const upd = db.get('SELECT * FROM users WHERE id = ?', back.id);
  ok('PG 下隐私字段可写回', upd.presence_visibility === 'nobody' && upd.share_typing === 0, `${upd.presence_visibility}/${upd.share_typing}`);

  const ign = db.run('INSERT INTO schema_meta (key, value) VALUES (?, ?)', 'pg_key', 'v1');
  const ign2 = db.run('INSERT OR IGNORE INTO schema_meta (key, value) VALUES (?, ?)', 'pg_key', 'v2');
  ok('INSERT OR IGNORE 不覆盖已有行', db.get('SELECT value FROM schema_meta WHERE key = ?', 'pg_key').value === 'v1', JSON.stringify(ign2));

  db.run('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)', 'pg_key', 'v3');
  ok('INSERT OR REPLACE 变成 upsert', db.get('SELECT value FROM schema_meta WHERE key = ?', 'pg_key').value === 'v3');

  const room = db.get('SELECT * FROM rooms WHERE is_dm = 0 LIMIT 1');
  const msgIns = db.run('INSERT INTO messages (room_id, user_id, body, kind, meta, created_at) VALUES (?,?,?,?,?,?)',
    room.id, back.id, '你好 PostgreSQL 搜索', 'text', '{}', now);
  ok('消息插入成功', msgIns.lastInsertRowid > 0);

  const found = repo.searchMessages('PostgreSQL', back.id, { limit: 5 });
  ok('搜索能命中（pg_trgm + ILIKE 分支）', found.some((m) => m.id === msgIns.lastInsertRowid), `${found.length} 条`);

  const hist = repo.getMessages(room.id, back.id, { limit: 10 });
  ok('历史消息读取正常', hist.messages.some((m) => m.id === msgIns.lastInsertRowid));

  db.run('INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES (?,?,?,?)', msgIns.lastInsertRowid, back.id, '👍', now);
  const agg = db.get('SELECT MAX(user_id = ?) AS mine, COUNT(*) AS n FROM reactions WHERE message_id = ?', back.id, msgIns.lastInsertRowid);
  ok('布尔聚合转换正确（MAX(CASE WHEN ...)）', agg.mine === 1 && agg.n === 1, JSON.stringify(agg));

  const hid = repo.hydrateMessages(db.all('SELECT * FROM messages WHERE id = ?', msgIns.lastInsertRowid), back.id);
  ok('反应水合到消息上', hid[0].reactions.length === 1 && hid[0].reactions[0].emoji === '👍');

  // 1.21.0 媒体相册：PG 路径多附件聚合与顺序
  db.run('INSERT INTO attachments (id, user_id, filename, stored_name, mime, size, created_at) VALUES (?,?,?,?,?,?,?)',
    'pg-att1', back.id, 'a.png', 'a.png', 'image/png', 120, now);
  db.run('INSERT INTO attachments (id, user_id, filename, stored_name, mime, size, created_at) VALUES (?,?,?,?,?,?,?)',
    'pg-att2', back.id, 'b.png', 'b.png', 'image/png', 120, now);
  const album = repo.createMessage({ roomId: room.id, userId: back.id, body: '', kind: 'file', attachmentIds: ['pg-att1', 'pg-att2'] });
  const ah = repo.hydrateMessages(db.all('SELECT * FROM messages WHERE id = ?', album.id), back.id);
  ok('PG 相册一条消息挂两个附件', ah[0].attachments.length === 2, JSON.stringify(ah[0].attachments));
  ok('PG 相册附件顺序保持', ah[0].attachments.map((x) => x.id).join(',') === 'pg-att1,pg-att2');
  ok('PG 遗留 attachment 指向首张', ah[0].attachment && ah[0].attachment.id === 'pg-att1');

  db.tx(() => {
    db.run('INSERT INTO audit_log (action, target, meta, ip, created_at) VALUES (?,?,?,?,?)', 'pg.tx', 't', '{}', '1', now);
  });
  ok('事务提交生效', !!db.get("SELECT id FROM audit_log WHERE action = 'pg.tx'"));
  let rolled = false;
  try {
    db.tx(() => {
      db.run('INSERT INTO audit_log (action, target, meta, ip, created_at) VALUES (?,?,?,?,?)', 'pg.rollback', 't', '{}', '1', now);
      throw new Error('故意失败');
    });
  } catch { rolled = true; }
  ok('事务回滚生效', rolled && !db.get("SELECT id FROM audit_log WHERE action = 'pg.rollback'"));

  const notif = repo.notifications(back.id, {});
  ok('通知中心查询能在 PG 上跑', Array.isArray(notif.items) && typeof notif.counts.total === 'number');

  const archived = db.run('INSERT INTO messages_archive (id, room_id, user_id, body, kind, meta, created_at) VALUES (?,?,?,?,?,?,?)',
    999999, room.id, back.id, '归档里的老消息', 'text', '{}', now - 86400000);
  ok('归档表可写', archived.changes === 1);
  ok('归档表也能被搜索命中', repo.searchMessages('归档里的老消息', back.id, { limit: 5 }).some((m) => m.id === 999999));

  // 字段类型一致性：messages 与 messages_archive 同名类型必须能 UNION
  const diff = db.all(`SELECT c.column_name, MAX(c.data_type) AS t
      FROM information_schema.columns c
     WHERE c.table_name IN ('messages','messages_archive')
     GROUP BY c.column_name HAVING COUNT(DISTINCT c.data_type) > 1`);
  ok('两张消息表列类型一致（UNION 不报错）', diff.length === 0, JSON.stringify(diff));
  const union = db.all('SELECT id FROM (SELECT * FROM messages UNION ALL SELECT * FROM messages_archive) m LIMIT 5');
  ok('UNION ALL 查询可用', Array.isArray(union));

  // 1.19.0 聊天文件夹：PG 路径 CRUD + 规则匹配 + 角标
  const f1 = repo.createFolder(back.id, { name: 'PG 群', rules: { includeTypes: ['group'] } });
  ok('PG 创建文件夹', !!f1 && f1.name === 'PG 群');
  ok('PG 列出文件夹', repo.listFolders(back.id).some((f) => f.id === f1.id));
  const f2 = repo.createFolder(back.id, { name: 'PG 白名单', rules: { includeIds: [room.id], excludeRead: true } });
  const fUpd = repo.updateFolder(back.id, f2.id, { name: 'PG 白名单改' });
  ok('PG 改文件夹名称', fUpd.name === 'PG 白名单改');
  const fReord = repo.reorderFolders(back.id, [f2.id, f1.id]);
  ok('PG 排序持久化', fReord[0].id === f2.id && fReord[1].id === f1.id);
  ok('PG 规则匹配 group', repo.folderMatchesRoom({ id: room.id, isDm: false, unread: 1, muted: false }, f1) === true);
  ok('PG 白名单不命中其它会话', repo.folderMatchesRoom({ id: 999, isDm: false, unread: 1, muted: false }, f2) === false);
  ok('PG 角标汇总', repo.folderUnreadBadge([{ id: room.id, isDm: false, unread: 2, muted: false }], f1) === 2);
  repo.deleteFolder(back.id, f1.id);
  ok('PG 删除文件夹', repo.listFolders(back.id).every((f) => f.id !== f1.id));

  db.close && db.close();

  console.log(`\n${'─'.repeat(48)}`);
  if (failed === 0) console.log(`\x1b[32mPG 存储测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
