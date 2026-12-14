'use strict';
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');
const dialect = require('./storage/dialect');

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

// 存储后端：默认 SQLite；STORAGE=pg 时走 PostgreSQL（PGlite，WASM 版真 PG，跑在 worker 里）
const STORAGE = (process.env.STORAGE || 'sqlite').toLowerCase();
const usePg = STORAGE === 'pg' || STORAGE === 'pglite';
let db = null;
let pg = null;
if (!usePg) db = new DatabaseSync(config.dbPath);

if (!usePg) db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
`);

if (!usePg) db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT NOT NULL,
  password_hash TEXT,
  is_guest      INTEGER NOT NULL DEFAULT 0,
  is_bot        INTEGER NOT NULL DEFAULT 0,
  role          TEXT NOT NULL DEFAULT 'user',
  avatar_color  TEXT NOT NULL DEFAULT '#4f8cff',
  avatar_url    TEXT,
  bio           TEXT NOT NULL DEFAULT '',
  status_text   TEXT NOT NULL DEFAULT '',
  presence      TEXT NOT NULL DEFAULT 'offline',
  presence_visibility TEXT NOT NULL DEFAULT 'everyone',
  share_typing  INTEGER NOT NULL DEFAULT 1,
  theme         TEXT NOT NULL DEFAULT 'light',
  settings      TEXT NOT NULL DEFAULT '{}',
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL DEFAULT 0,
  banned_until  INTEGER,
  ban_reason    TEXT,
  deleted_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_users_presence ON users(presence);

CREATE TABLE IF NOT EXISTS friendships (
  low_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  high_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  accepted_at INTEGER,
  PRIMARY KEY (low_id, high_id),
  CHECK (low_id < high_id),
  CHECK (requester_id = low_id OR requester_id = high_id)
);
CREATE INDEX IF NOT EXISTS idx_friendships_high ON friendships(high_id);

CREATE TABLE IF NOT EXISTS sessions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  ip         TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS webauthn_credentials (
  id           TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key   TEXT NOT NULL,
  sign_count   INTEGER NOT NULL DEFAULT 0,
  transports   TEXT NOT NULL DEFAULT '[]',
  name         TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_webauthn_user ON webauthn_credentials(user_id);

CREATE TABLE IF NOT EXISTS webauthn_challenges (
  id         TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webauthn_challenge_exp ON webauthn_challenges(expires_at);

CREATE TABLE IF NOT EXISTS rooms (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  slug          TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  topic         TEXT NOT NULL DEFAULT '',
  description   TEXT NOT NULL DEFAULT '',
  category      TEXT NOT NULL DEFAULT 'general',
  is_private    INTEGER NOT NULL DEFAULT 0,
  password_hash TEXT,
  owner_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  is_dm         INTEGER NOT NULL DEFAULT 0,
  is_system     INTEGER NOT NULL DEFAULT 0,
  archived      INTEGER NOT NULL DEFAULT 0,
  max_members   INTEGER NOT NULL DEFAULT 500,
  retention_days INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rooms_dm ON rooms(is_dm);

CREATE TABLE IF NOT EXISTS room_members (
  room_id       INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role          TEXT NOT NULL DEFAULT 'member',
  joined_at     INTEGER NOT NULL,
  last_read_id  INTEGER NOT NULL DEFAULT 0,
  muted_until   INTEGER,
  notify_level  TEXT NOT NULL DEFAULT 'all',
  PRIMARY KEY (room_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_members_user ON room_members(user_id);

CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id     INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  body        TEXT NOT NULL DEFAULT '',
  kind        TEXT NOT NULL DEFAULT 'text',
  reply_to    INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  thread_root INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  attachment_id INTEGER,
  meta        TEXT NOT NULL DEFAULT '{}',
  edited_at   INTEGER,
  deleted_at  INTEGER,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_messages_user ON messages(user_id);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_root);

-- A receipt survives archiving/deletion so a late retry cannot recreate a message.
CREATE TABLE IF NOT EXISTS message_send_receipts (
  room_id      INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id   TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  message_id   INTEGER,
  PRIMARY KEY (room_id, user_id, request_id)
);

CREATE TABLE IF NOT EXISTS attachments (
  id          TEXT PRIMARY KEY,
  message_id  INTEGER,
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  filename    TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  mime        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_message_id ON attachments(message_id);

-- 冷热分离：老消息搬家到只读表，主表保持小
CREATE TABLE IF NOT EXISTS messages_archive (
  id           INTEGER PRIMARY KEY,
  room_id      INTEGER NOT NULL,
  user_id      INTEGER,
  body         TEXT NOT NULL,
  kind         TEXT NOT NULL,
  reply_to     INTEGER,
  thread_root  INTEGER,
  attachment_id TEXT,
  meta         TEXT NOT NULL DEFAULT '{}',
  created_at   INTEGER NOT NULL,
  edited_at    INTEGER,
  deleted_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_msg_archive_room ON messages_archive(room_id, id);
CREATE INDEX IF NOT EXISTS idx_msg_archive_created ON messages_archive(created_at);

CREATE TABLE IF NOT EXISTS reactions_archive (
  message_id INTEGER NOT NULL,
  user_id    INTEGER,
  emoji      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
);

CREATE TABLE IF NOT EXISTS archive_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at  INTEGER NOT NULL,
  finished_at INTEGER,
  moved       INTEGER NOT NULL DEFAULT 0,
  cutoff      INTEGER,
  dry_run     INTEGER NOT NULL DEFAULT 0,
  error       TEXT
);

CREATE TABLE IF NOT EXISTS oauth_accounts (
  provider   TEXT NOT NULL,
  subject    TEXT NOT NULL,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email      TEXT,
  login      TEXT,
  avatar_url TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, subject)
);

CREATE TABLE IF NOT EXISTS uploads (
  id            TEXT PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename      TEXT NOT NULL,
  mime          TEXT NOT NULL DEFAULT '',
  size          INTEGER NOT NULL,
  chunk_size    INTEGER NOT NULL,
  total_chunks  INTEGER NOT NULL,
  sha256        TEXT,
  status        TEXT NOT NULL DEFAULT 'pending',
  attachment_id TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS upload_chunks (
  upload_id TEXT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
  idx       INTEGER NOT NULL,
  size      INTEGER NOT NULL,
  sha256    TEXT NOT NULL,
  PRIMARY KEY (upload_id, idx)
);

CREATE TABLE IF NOT EXISTS reactions (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
);
CREATE INDEX IF NOT EXISTS idx_reactions_msg ON reactions(message_id);

CREATE TABLE IF NOT EXISTS read_receipts (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  read_at    INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id)
);

CREATE TABLE IF NOT EXISTS room_bans (
  room_id    INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  banned_by  INTEGER,
  reason     TEXT NOT NULL DEFAULT '',
  until      INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, user_id)
);

CREATE TABLE IF NOT EXISTS polls (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  question   TEXT NOT NULL,
  options    TEXT NOT NULL,
  multiple   INTEGER NOT NULL DEFAULT 0,
  closed     INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS poll_votes (
  message_id INTEGER NOT NULL REFERENCES polls(message_id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  option_idx INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, option_idx)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id   INTEGER,
  action     TEXT NOT NULL,
  target     TEXT NOT NULL DEFAULT '',
  meta       TEXT NOT NULL DEFAULT '{}',
  ip         TEXT NOT NULL DEFAULT '',
  category   TEXT NOT NULL DEFAULT 'general',
  level      TEXT NOT NULL DEFAULT 'info',
  ua         TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS invites (
  code       TEXT PRIMARY KEY,
  room_id    INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  created_by INTEGER,
  expires_at INTEGER,
  max_uses   INTEGER NOT NULL DEFAULT 0,
  uses       INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pins (
  room_id    INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  pinned_by  INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, message_id)
);

-- 个人收藏：不挂 messages 外键，消息归档搬家后收藏仍然有效
CREATE TABLE IF NOT EXISTS message_bookmarks (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL,
  room_id    INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_bookmarks_user ON message_bookmarks(user_id, created_at DESC);

-- 话题串已读：进入过话题即订阅，last_read_reply_id 之后的串内回复计未读
CREATE TABLE IF NOT EXISTS thread_reads (
  user_id            INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  root_message_id    INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  last_read_reply_id INTEGER NOT NULL DEFAULT 0,
  updated_at         INTEGER NOT NULL,
  PRIMARY KEY (user_id, root_message_id)
);
CREATE INDEX IF NOT EXISTS idx_thread_reads_user ON thread_reads(user_id);

-- 编辑历史：同样不挂 messages 外键，消息归档后版本仍保留
CREATE TABLE IF NOT EXISTS message_edits (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL,
  room_id    INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  editor_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  body       TEXT NOT NULL,
  edited_at  INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edits_message ON message_edits(message_id, id DESC);

CREATE TABLE IF NOT EXISTS stickers (
  id          TEXT PRIMARY KEY,
  pack_id     TEXT NOT NULL,
  name        TEXT NOT NULL,
  url         TEXT NOT NULL,
  attachment_id TEXT,
  uploader_id INTEGER,
  created_at  INTEGER NOT NULL,
  deleted_at  INTEGER
);

CREATE TABLE IF NOT EXISTS filter_views (
  id          TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL,
  room_id     INTEGER,
  name        TEXT NOT NULL,
  filter      TEXT,
  sender_id   INTEGER,
  from_ts     INTEGER,
  to_ts       INTEGER,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_folders (
  id          TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL,
  name        TEXT NOT NULL,
  rules       TEXT NOT NULL,
  position    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_folders_user ON chat_folders(user_id, position);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint    TEXT NOT NULL UNIQUE,
  p256dh      TEXT NOT NULL,
  auth        TEXT NOT NULL,
  mode        TEXT NOT NULL DEFAULT 'mentions',
  ua          TEXT NOT NULL DEFAULT '',
  enabled     INTEGER NOT NULL DEFAULT 1,
  fail_count  INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL DEFAULT 0,
  last_ok_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id, enabled);

-- OAuth 的 state/PKCE 落库：多实例共用同一份数据库时回调才能落到别的实例上
CREATE TABLE IF NOT EXISTS oauth_states (
  state      TEXT PRIMARY KEY,
  provider   TEXT NOT NULL,
  verifier   TEXT NOT NULL DEFAULT '',
  redirect   TEXT NOT NULL DEFAULT '/',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_states_created ON oauth_states(created_at);

-- 两步验证：密钥加密存储；恢复码只存哈希，用一次删一条
CREATE TABLE IF NOT EXISTS user_totp (
  user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_enc TEXT NOT NULL,
  enabled_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS user_totp_recovery (
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, code_hash)
);

-- 登录第二步的短期挑战：只存 token 哈希，5 分钟过期、消费一次即删
CREATE TABLE IF NOT EXISTS login_challenges (
  id         TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  ua         TEXT NOT NULL DEFAULT '',
  ip         TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_login_challenges_exp ON login_challenges(expires_at);
CREATE INDEX IF NOT EXISTS idx_login_challenges_user ON login_challenges(user_id);

-- 跨端草稿：每个账号每个会话一份，不进搜索、不进通知
CREATE TABLE IF NOT EXISTS drafts (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  room_id    INTEGER NOT NULL,
  body       TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, room_id)
);
CREATE INDEX IF NOT EXISTS idx_drafts_user ON drafts(user_id);

-- 定时消息：到点由服务端投递；只支持文本，保留最近状态便于排查
CREATE TABLE IF NOT EXISTS scheduled_messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id    INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body       TEXT NOT NULL,
  reply_to   INTEGER,
  send_at    INTEGER NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending',
  message_id INTEGER,
  error      TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sched_due ON scheduled_messages(status, send_at);
CREATE INDEX IF NOT EXISTS idx_sched_user ON scheduled_messages(user_id, room_id, status);

-- 定时消失（阅后即焚）：expire_at 为唯一真相，进程重启后按时间补扫，不依赖内存定时器
-- 不挂外键级联：消息归档搬到 messages_archive 后 TTL 任务仍然保留
CREATE TABLE IF NOT EXISTS message_ttl (
  message_id INTEGER PRIMARY KEY,
  expire_at  INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_msg_ttl_expire ON message_ttl(expire_at);

CREATE TABLE IF NOT EXISTS call_logs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id      INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  initiator_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  kind         TEXT NOT NULL DEFAULT 'audio',
  started_at   INTEGER NOT NULL,
  ended_at     INTEGER,
  duration     INTEGER NOT NULL DEFAULT 0,
  end_reason   TEXT NOT NULL DEFAULT 'active',
  participants TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_call_logs_room ON call_logs(room_id, started_at DESC);

CREATE TABLE IF NOT EXISTS schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 全文索引：外部内容表 + 触发器保持同步；trigram 分词支持中英文子串匹配
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  body,
  content='messages',
  content_rowid='id',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, body) VALUES (new.id, new.body);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', old.id, old.body);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF body ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', old.id, old.body);
  INSERT INTO messages_fts(rowid, body) VALUES (new.id, new.body);
END;

-- 归档表的全文索引，保证归档后搜索照样命中
CREATE VIRTUAL TABLE IF NOT EXISTS messages_archive_fts USING fts5(
  body,
  content='messages_archive',
  content_rowid='id',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS messages_archive_fts_ai AFTER INSERT ON messages_archive BEGIN
  INSERT INTO messages_archive_fts(rowid, body) VALUES (new.id, new.body);
END;

CREATE TRIGGER IF NOT EXISTS messages_archive_fts_ad AFTER DELETE ON messages_archive BEGIN
  INSERT INTO messages_archive_fts(messages_archive_fts, rowid, body) VALUES ('delete', old.id, old.body);
END;
`);

if (usePg) {
  const { createPgBackend } = require('./storage/pg');
  const schemaSql = fs.readFileSync(path.join(__dirname, 'schema.pg.sql'), 'utf8').replace(/^--.*$/gm, '');
  pg = createPgBackend({
    dir: process.env.PG_DIR || `${config.dbPath}.pglite`,
    schemaSql,
    onNotice: (e) => console.warn('[db] PostgreSQL 后端异常：', e.message),
  });
}

/** 常用查询包装：SQLite 同步驱动，或 PG 同步桥 */
function all(sql, ...params) {
  if (usePg) return pg.all(dialect.toPg(sql), params);
  return db.prepare(sql).all(...params);
}
function get(sql, ...params) {
  if (usePg) return pg.get(dialect.toPg(sql), params);
  return db.prepare(sql).get(...params);
}
function run(sql, ...params) {
  if (usePg) return pg.run(dialect.toPg(sql), params);
  return db.prepare(sql).run(...params);
}
function tx(fn) {
  const exec = (s) => (usePg ? pg.exec(s) : db.exec(s));
  exec(usePg ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    const r = fn();
    exec('COMMIT');
    return r;
  } catch (e) {
    try { exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
}

/** 轻量迁移：给已有库补列（SQLite 的 ALTER TABLE 不支持 IF NOT EXISTS） */
function ensureColumn(table, column, ddl) {
  if (usePg) {
    // PG 里时间戳统一用 BIGINT，否则 INTEGER 存不下毫秒时间戳
    const pgDdl = ddl.replace(/\bINTEGER\b/g, 'BIGINT');
    try { pg.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${pgDdl}`); } catch (e) {
      if (!/already exists/i.test(e.message)) throw e;
    }
    return;
  }
  const cols = all(`PRAGMA table_info(${table})`).map((c) => c.name);
  if (!cols.includes(column)) {
    try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`); } catch (e) {
      if (!/duplicate column/i.test(e.message)) throw e;
    }
  }
}

for (const side of ['low', 'high']) {
  ensureColumn('friendships', side + '_alias', side + "_alias TEXT NOT NULL DEFAULT ''");
  ensureColumn('friendships', side + '_star', side + '_star INTEGER NOT NULL DEFAULT 0');
}

for (const key of ['inbox_pin','inbox_hidden','inbox_flag']) {
  ensureColumn('room_members', key, key + ' INTEGER NOT NULL DEFAULT 0');
}
ensureColumn('users', 'pub_key', 'pub_key TEXT');
ensureColumn('users', 'email', 'email TEXT');
ensureColumn('users', 'email_verified_at', 'email_verified_at INTEGER');
ensureColumn('users', 'email_token_hash', 'email_token_hash TEXT');
ensureColumn('users', 'email_token_exp', 'email_token_exp INTEGER');
ensureColumn('users', 'reset_token_hash', 'reset_token_hash TEXT');
ensureColumn('users', 'reset_token_exp', 'reset_token_exp INTEGER');
ensureColumn('sessions', 'last_seen_at', 'last_seen_at INTEGER NOT NULL DEFAULT 0');
ensureColumn('sessions', 'revoked_at', 'revoked_at INTEGER');
ensureColumn('attachments', 'sha256', 'sha256 TEXT');
ensureColumn('attachments', 'thumb_name', 'thumb_name TEXT');
ensureColumn('users', 'key_ver', 'key_ver INTEGER NOT NULL DEFAULT 0');
ensureColumn('users', 'presence_visibility', "presence_visibility TEXT NOT NULL DEFAULT 'everyone'");
ensureColumn('users', 'share_typing', 'share_typing INTEGER NOT NULL DEFAULT 1');
ensureColumn('users', 'quiet_start', 'quiet_start TEXT');
ensureColumn('users', 'quiet_end', 'quiet_end TEXT');
ensureColumn('users', 'quiet_offset', 'quiet_offset INTEGER NOT NULL DEFAULT 0');
ensureColumn('users', 'dnd_until', 'dnd_until INTEGER');
ensureColumn('messages', 'thread_root', 'thread_root INTEGER');
ensureColumn('messages_archive', 'thread_root', 'thread_root INTEGER');
ensureColumn('rooms', 'retention_days', 'retention_days INTEGER');
ensureColumn('rooms', 'kind', "kind TEXT NOT NULL DEFAULT 'room'");
ensureColumn('rooms', 'secret_chat', "secret_chat INTEGER NOT NULL DEFAULT 0");
ensureColumn('rooms', 'ttl_seconds', "ttl_seconds INTEGER NOT NULL DEFAULT 0");
ensureColumn('audit_log', 'category', "category TEXT NOT NULL DEFAULT 'general'");
ensureColumn('audit_log', 'level', "level TEXT NOT NULL DEFAULT 'info'");
ensureColumn('audit_log', 'ua', "ua TEXT NOT NULL DEFAULT ''");
// 索引放在补列之后建：老库第一次启动时列还不存在，先建索引会直接报错
try {
  const exec = usePg ? pg.exec.bind(pg) : db.exec.bind(db);
  exec('CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at)');
  exec('CREATE INDEX IF NOT EXISTS idx_audit_category ON audit_log(category, level, id)');
  exec('CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_root)');
} catch (e) { console.warn('[db] 审计索引创建失败：', e.message); }

/** 首次启动（或索引版本变化）时重建全文索引 */
function ensureFts() {
  if (usePg) {
    // PG 用 pg_trgm 的 GIN 索引，索引由 schema.pg.sql 建好，这里只记版本
    try {
      run('INSERT INTO schema_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        'fts_version', 'pg-v1');
    } catch { /* ignore */ }
    return;
  }
  const version = 'v1';
  let current = null;
  try { current = get('SELECT value FROM schema_meta WHERE key = ?', 'fts_version'); } catch { /* ignore */ }
  if (current && current.value === version) return;
  try {
    db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')");
    db.exec("INSERT INTO messages_archive_fts(messages_archive_fts) VALUES('rebuild')");
    run('INSERT INTO schema_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      'fts_version', version);
  } catch (e) {
    // 极端情况下（比如 SQLite 缺少 trigram 分词）退回 LIKE 搜索，不让启动失败
    console.warn('[db] 全文索引初始化失败，搜索将退回 LIKE：', e.message);
  }
}
ensureFts();

module.exports = { db, all, get, run, tx, usePg, dialect: usePg ? 'pg' : 'sqlite' };
