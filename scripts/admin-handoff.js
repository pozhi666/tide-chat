'use strict';
// Local operator action for an existing SQLite instance. No HTTP endpoint and no password I/O.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
function usage() {
  console.error('Usage: node scripts/admin-handoff.js --db <existing SQLite path> --username <exact account> [--apply]');
}
function parse(args) {
  const out = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--apply' && !out.apply) out.apply = true;
    else if ((arg === '--db' || arg === '--username') && !out[arg] && args[i+1] && !args[i+1].startsWith('--')) out[arg] = args[++i];
    else throw Error('Unknown, repeated, or incomplete argument: '+arg);
  }
  if (!out['--db'] || !out['--username'] || out['--username'].length > 64) throw Error('Specify the existing DB and exact username.');
  return out;
}
function main() {
  const options = parse(process.argv.slice(2));
  const file = fs.realpathSync(path.resolve(options['--db']));
  if (!fs.statSync(file).isFile()) throw Error('Database path is not a file.');
  const db = new DatabaseSync(file, {readOnly: !options.apply});
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    if (options.apply) db.exec('BEGIN IMMEDIATE');
    try {
      const account = db.prepare(`SELECT id, username, display_name, role, is_guest, is_bot, deleted_at, banned_until
        FROM users WHERE username COLLATE BINARY = ?`).get(options['--username']);
      if (!account || account.deleted_at || account.is_guest || account.is_bot ||
          (account.banned_until && Number(account.banned_until) > Date.now())) {
        throw Error('No eligible account matches that exact username (bots, guests, deleted and banned accounts are excluded).');
      }
      const target = JSON.stringify({id:account.id,username:account.username,displayName:account.display_name,role:account.role});
      if (!options.apply) {
        console.log('Preview only. No database rows changed.\nDatabase: '+file+'\nAccount: '+target);
        return;
      }
      if (account.role !== 'admin') {
        db.prepare('UPDATE users SET role = ? WHERE id = ?').run('admin',account.id);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(account.id);
        db.prepare(`INSERT INTO audit_log (actor_id,action,target,meta,ip,category,level,ua,created_at)
          VALUES (NULL,?,?,?,'','admin','warn','',?)`)
          .run('admin.local_handoff',String(account.id),JSON.stringify({role:'admin',previousRole:account.role}),Date.now());
      }
      db.exec('COMMIT');
      console.log((account.role === 'admin' ? 'Already an administrator: ' : 'Granted administrator access; sign in again with the existing password: ') + target);
    } catch (error) {
      if (options.apply) try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  } finally { db.close(); }
}
try { main(); } catch (error) { usage(); console.error(error.message); process.exitCode = 1; }
