'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');

/** 极简 .env 读取：不覆盖已存在的环境变量 */
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}
loadEnv(path.join(ROOT, '.env'));

const bool = (v, d) => (v === undefined ? d : /^(1|true|yes|on)$/i.test(String(v)));
const int = (v, d) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
};

const dataDir = path.resolve(ROOT, process.env.DATA_DIR || 'data');
const uploadDir = path.resolve(ROOT, process.env.UPLOAD_DIR || 'uploads');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(uploadDir, { recursive: true });

// 未配置 SECRET 时生成一个持久化到文件里的随机密钥，避免重启后所有会话失效
function resolveSecret() {
  if (process.env.SECRET && process.env.SECRET.length >= 16) return process.env.SECRET;
  const keyFile = path.join(dataDir, '.secret');
  try {
    if (fs.existsSync(keyFile)) {
      const saved = fs.readFileSync(keyFile, 'utf8').trim();
      if (saved.length >= 32) return saved;
    }
  } catch { /* ignore */ }
  const generated = crypto.randomBytes(32).toString('hex');
  try { fs.writeFileSync(keyFile, generated, { mode: 0o600 }); } catch { /* ignore */ }
  return generated;
}

const config = {
  root: ROOT,
  publicDir: path.join(ROOT, 'public'),
  dataDir,
  uploadDir,
  port: int(process.env.PORT, 3000),
  host: process.env.HOST || '0.0.0.0',
  secret: resolveSecret(),
  dbPath: path.resolve(ROOT, process.env.DB_PATH || path.join('data', 'tide.db')),
  maxUpload: int(process.env.MAX_UPLOAD, 25 * 1024 * 1024),
  allowGuest: bool(process.env.ALLOW_GUEST, true),
  allowRegister: bool(process.env.ALLOW_REGISTER, true),
  sessionTtlMs: int(process.env.SESSION_TTL_HOURS, 24 * 14) * 3600 * 1000,
  maxMessageLength: int(process.env.MAX_MESSAGE_LENGTH, 4000),
  draftMaxLength: int(process.env.DRAFT_MAX_LENGTH, 400),
  // 允许小数分钟，测试里用 0.02 分钟（1.2 秒）就能验窗口边界
  // 语音时长上限，支持小数秒便于测试
  voiceMaxMs: (Number.isFinite(Number(process.env.VOICE_MAX_SEC)) ? Number(process.env.VOICE_MAX_SEC) : 300) * 1000,
  editWindowMs: (Number.isFinite(Number(process.env.EDIT_WINDOW_MIN)) ? Number(process.env.EDIT_WINDOW_MIN) : 30) * 60000,
  retractWindowMs: (Number.isFinite(Number(process.env.RETRACT_WINDOW_MIN)) ? Number(process.env.RETRACT_WINDOW_MIN) : 120) * 60000,
  historyPageSize: int(process.env.HISTORY_PAGE_SIZE, 40),
  albumMaxImages: int(process.env.ALBUM_MAX_IMAGES, 10),
  maxRoomsPerUser: int(process.env.MAX_ROOMS_PER_USER, 50),
  trustProxy: bool(process.env.TRUST_PROXY, false),
  rateLimits: {
    message: { limit: int(process.env.RATE_MESSAGE_LIMIT, 30), windowMs: int(process.env.RATE_MESSAGE_WINDOW, 10000) },
    api: { limit: int(process.env.RATE_API_LIMIT, 1200), windowMs: int(process.env.RATE_API_WINDOW, 60000) },
    login: { limit: int(process.env.RATE_LOGIN_LIMIT, 10), windowMs: 300000 },
    register: { limit: int(process.env.RATE_REGISTER_LIMIT, 8), windowMs: 1800000 },
    search: { limit: int(process.env.RATE_SEARCH_LIMIT, 40), windowMs: 60000 },
    upload: { limit: int(process.env.RATE_UPLOAD_LIMIT, 20), windowMs: 300000 },
    friendRequest: { limit: 15, windowMs: 600000 },
    roomCreate: { limit: int(process.env.RATE_ROOM_LIMIT, 12), windowMs: 600000 },
    pushTest: { limit: int(process.env.RATE_PUSH_TEST_LIMIT, 3), windowMs: 60000 },
    totp: { limit: int(process.env.RATE_TOTP_LIMIT, 10), windowMs: 300000 },
    webauthn: { limit: int(process.env.RATE_WEBAUTHN_LIMIT, 10), windowMs: 300000 },
    scheduled: { limit: int(process.env.RATE_SCHEDULE_LIMIT, 20), windowMs: 600000 },
  },
  bookmarks: {
    maxPerUser: int(process.env.BOOKMARK_MAX_PER_USER, 500),
  },
  edits: {
    maxVersions: int(process.env.EDIT_HISTORY_MAX, 20),
  },
  scheduled: {
    enabled: bool(process.env.SCHEDULE_ENABLED, true),
    minDelayMs: int(process.env.SCHEDULE_MIN_DELAY, 30) * 1000,
    maxDelayMs: Number(process.env.SCHEDULE_MAX_DAYS ?? 30) * 86400000,
    maxPerRoom: int(process.env.SCHEDULE_MAX_PER_ROOM, 20),
    maxPerUser: int(process.env.SCHEDULE_MAX_PER_USER, 100),
    tickMs: Math.max(100, int(process.env.SCHEDULE_TICK_MS, 5000)),
    staleMs: int(process.env.SCHEDULE_STALE_SEC, 300) * 1000,
    retentionMs: int(process.env.SCHEDULE_RETENTION_DAYS, 30) * 86400000,
  },
  totp: {
    enabled: bool(process.env.TOTP_ENABLED, true),
    issuer: process.env.TOTP_ISSUER || 'Tide',
    window: int(process.env.TOTP_WINDOW, 1),
    challengeTtlMs: int(process.env.TOTP_CHALLENGE_TTL, 300) * 1000,
    maxAttempts: int(process.env.TOTP_MAX_ATTEMPTS, 5),
  },
  mail: {
    host: process.env.SMTP_HOST || '',
    port: int(process.env.SMTP_PORT, 587),
    secure: bool(process.env.SMTP_SECURE, false),
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.MAIL_FROM || 'Tide <no-reply@tide.local>',
  },
  logRequests: bool(process.env.LOG_REQUESTS, true),
  logJson: bool(process.env.LOG_FORMAT !== 'pretty', true),
  metricsToken: process.env.METRICS_TOKEN || '',
  publicUrl: process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`,
  archive: {
    enabled: Number(process.env.ARCHIVE_AFTER_DAYS ?? 30) > 0,
    afterDays: Number(process.env.ARCHIVE_AFTER_DAYS ?? 30),
    intervalMinutes: Number(process.env.ARCHIVE_INTERVAL_MIN ?? 60),
    batchSize: Number(process.env.ARCHIVE_BATCH ?? 500),
  },
  backup: {
    enabled: bool(process.env.BACKUP_ENABLED, true),
    // 默认跟着 data 目录走：DB_PATH/DATA_DIR 换到别处时，不会翻到别的库的备份
    dir: path.resolve(ROOT, process.env.BACKUP_DIR || path.join(dataDir, 'backups')),
    publishDir: path.resolve(ROOT, process.env.BACKUP_PUBLISH_DIR || path.join(dataDir, 'publish')),
    intervalMinutes: Number(process.env.BACKUP_INTERVAL_MIN ?? 10),
    keep: int(process.env.BACKUP_KEEP, 3),
    bridge: String(process.env.BACKUP_BRIDGE || 'dir').toLowerCase(),
    httpUrl: process.env.BACKUP_HTTP_URL || '',
    httpToken: process.env.BACKUP_HTTP_TOKEN || '',
    cmd: process.env.BACKUP_CMD || '',
    restoreFile: process.env.BACKUP_RESTORE_FILE || '',
    archiveName: process.env.BACKUP_NAME || '聊天室数据备份.zip',
  },
  oauth: {
    github: {
      clientId: process.env.GITHUB_CLIENT_ID || '',
      clientSecret: process.env.GITHUB_CLIENT_SECRET || '',
      base: process.env.GITHUB_OAUTH_BASE || 'https://github.com',
      apiBase: process.env.GITHUB_API_BASE || 'https://api.github.com',
    },
    oidc: {
      issuer: process.env.OIDC_ISSUER || '',
      clientId: process.env.OIDC_CLIENT_ID || '',
      clientSecret: process.env.OIDC_CLIENT_SECRET || '',
      scope: process.env.OIDC_SCOPE || 'openid email profile',
      name: process.env.OIDC_NAME || '单点登录',
    },
  },
  version: require('../package.json').version,
  rtc: {
    stun: String(process.env.STUN_URLS || 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302')
      .split(',').map((x) => x.trim()).filter(Boolean),
    turnUrl: String(process.env.TURN_URL || '').trim(),
    turnUser: String(process.env.TURN_USER || '').trim(),
    turnPass: String(process.env.TURN_PASS || '').trim(),
    turnSecret: String(process.env.TURN_SECRET || '').trim(),
    turnTtl: int(process.env.TURN_TTL, 3600),
    maxParticipants: int(process.env.CALL_MAX_PARTICIPANTS, 6),
    transport: String(process.env.RTC_TRANSPORT || 'mesh').toLowerCase(),
    sfuUrl: String(process.env.RTC_SFU_URL || '').trim(),
    sfuMaxParticipants: int(process.env.CALL_SFU_MAX_PARTICIPANTS, 50),
    // 对外暴露给浏览器的 SFU 地址（和内部调用地址不同时用）与服务端鉴权 token
    sfuPublicUrl: String(process.env.RTC_SFU_PUBLIC_URL || '').trim(),
    sfuToken: String(process.env.RTC_SFU_TOKEN || '').trim(),
    sfuTimeoutMs: int(process.env.RTC_SFU_TIMEOUT_MS, 4000),
  },
  webauthn: {
    enabled: bool(process.env.WEBAUTHN_ENABLED, true),
    rpName: process.env.WEBAUTHN_RP_NAME || 'Tide',
    rpId: String(process.env.WEBAUTHN_RP_ID || '').trim(),
    origin: String(process.env.WEBAUTHN_ORIGIN || '').trim(),
    challengeTtlMs: int(process.env.WEBAUTHN_CHALLENGE_TTL, 300) * 1000,
    timeoutMs: int(process.env.WEBAUTHN_TIMEOUT, 60000),
    maxCredentials: int(process.env.WEBAUTHN_MAX_CREDENTIALS, 10),
  },
  push: {
    enabled: bool(process.env.PUSH_ENABLED, true),
    subject: process.env.PUSH_SUBJECT || 'mailto:admin@tide.local',
    // 留空则首次启动自动生成并写入 DATA_DIR/push-vapid.json
    publicKey: String(process.env.PUSH_VAPID_PUBLIC_KEY || '').trim(),
    privateKey: String(process.env.PUSH_VAPID_PRIVATE_KEY || '').trim(),
    ttl: int(process.env.PUSH_TTL, 3600),
    timeoutMs: int(process.env.PUSH_TIMEOUT_MS, 5000),
    maxSubsPerUser: int(process.env.PUSH_MAX_SUBSCRIPTIONS, 8),
    // 测试与内网自建推送服务用；公网仍只允许 https
    allowHttp: bool(process.env.PUSH_ALLOW_HTTP, false),
  },
  audit: {
    retentionDays: int(process.env.AUDIT_RETENTION_DAYS, 90),
    maxPageSize: int(process.env.AUDIT_MAX_PAGE_SIZE, 200),
  },
  // 多实例互联：逗号分隔的其它实例地址，例如 http://10.0.0.2:3001,http://10.0.0.3:3001
  peers: String(process.env.PEERS || '').split(',').map((x) => x.trim()).filter(Boolean),
  instanceName: String(process.env.INSTANCE_NAME || '').trim(),
};

// 实例间通信的共享密钥，没单独配置就复用会话密钥
config.internalSecret = String(process.env.INTERNAL_SECRET || '').trim() || config.secret;

// 通行密钥的 RP ID / origin 未单独配置时，从 PUBLIC_URL 推导；origin 去掉路径与末尾斜杠。
try {
  const source = config.webauthn.origin || config.publicUrl;
  const u = new URL(source);
  config.webauthn.origin = u.origin;
  if (!config.webauthn.rpId) config.webauthn.rpId = u.hostname;
} catch {
  config.webauthn.enabled = false;
}

module.exports = config;
