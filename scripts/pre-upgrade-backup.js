'use strict';
// Keep the latest pre-upgrade SQLite snapshot outside the served upload directory.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { version } = require('../package.json');

module.exports = function snapshotBeforeUpgrade(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath) || !fs.statSync(dbPath).size) return;
  const dir = path.join(path.dirname(dbPath), 'tide-pre-upgrade');
  fs.mkdirSync(dir, { recursive:true, mode:0o700 });
  const target = path.join(dir, 'before-' + version + '.sqlite');
  if (fs.existsSync(target)) return;
  const temp = target + '.tmp';
  fs.rmSync(temp, {force:true});
  const db = new DatabaseSync(dbPath,{readOnly:true});
  try {
    db.prepare('VACUUM INTO ?').run(temp);
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, target);
  } finally { db.close(); }
  console.log('[upgrade] SQLite snapshot ready for ' + version);
};
