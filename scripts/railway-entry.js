'use strict';
// The platform mounts /data after image creation. Grant the app user access before dropping privileges.
const fs = require('node:fs');
const data = '/data', uploads = '/data/uploads';
if (process.getuid?.() === 0) {
  fs.mkdirSync(uploads, { recursive: true });
  for (const dir of [data, uploads]) {
    if (!fs.lstatSync(dir).isDirectory()) throw Error('Expected a real data directory: ' + dir);
    fs.chownSync(dir,1000,1000);
  }
  process.setgroups([]);
  process.setgid(1000);
  process.setuid(1000);
}
if ((process.env.STORAGE || 'sqlite') === 'sqlite') require('./pre-upgrade-backup')(process.env.DB_PATH || '/data/tide.db');
require('../server/index');
