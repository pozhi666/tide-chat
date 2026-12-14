'use strict';
/* 结构化日志：默认单行 JSON，方便接 Loki/ELK；LOG_FORMAT=pretty 时给人看 */
const config = require('./config');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[String(process.env.LOG_LEVEL || 'info')] || 20;

function emit(level, msg, fields = {}) {
  if (LEVELS[level] < threshold) return;
  const entry = { ts: new Date().toISOString(), level, msg, ...fields };
  if (process.env.LOG_FORMAT === 'pretty') {
    const extra = Object.entries(fields).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ');
    console.log(`${entry.ts} ${level.toUpperCase()} ${msg} ${extra}`.trim());
  } else {
    console.log(JSON.stringify(entry));
  }
}

module.exports = {
  debug: (m, f) => emit('debug', m, f),
  info: (m, f) => emit('info', m, f),
  warn: (m, f) => emit('warn', m, f),
  error: (m, f) => emit('error', m, f),
  request(fields) { if (config.logRequests) emit('info', 'http', fields); },
};
