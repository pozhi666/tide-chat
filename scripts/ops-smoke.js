'use strict';
// Read-only release check. Does not register users, send messages or restart the service.
const { WebSocket } = require('ws');
function parse(args) {
  if (!args.length || args.length > 2) throw Error('Usage: node scripts/ops-smoke.js <origin> [expected-version]');
  const url = new URL(args[0]);
  const loopback = ['127.0.0.1','localhost','[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw Error('Enter a bare HTTPS origin, or an HTTP loopback address. No path, query, or credentials.');
  }
  return {origin:url.origin, expected:args[1] || null};
}
async function load(origin, pathname, parser) {
  const res = await fetch(origin+pathname, { redirect:'error', signal:AbortSignal.timeout(8000) });
  if (!res.ok) throw Error(pathname + ' returned HTTP ' + res.status);
  return parser === 'json' ? res.json() : res.text();
}
function wsProbe(origin) {
  return new Promise((resolve,reject) => {
    const ws = new WebSocket(origin.replace(/^http/,'ws')+'/ws', { handshakeTimeout: 8000 });
    const timer = setTimeout(() => finish(Error('WebSocket ping did not get a pong')), 9000);
    let done = false;
    function finish(error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ws.terminate();
      if (error) reject(error);
      else resolve();
    }
    ws.once('open', () => ws.send(JSON.stringify({type:'ping'})));
    ws.on('message', raw => {
      try { if (JSON.parse(raw).type === 'pong') finish(); } catch {}
    });
    ws.on('error', e => finish(Error('WebSocket: '+e.message)));
    ws.once('close', () => finish(Error('WebSocket closed before pong')));
  });
}
async function main() {
  const { origin, expected } = parse(process.argv.slice(2));
  const health = await load(origin, '/api/health', 'json');
  if (!health.ok || health.db !== 'ok' || typeof health.version !== 'string') throw Error('Database health check failed');
  if (expected && expected !== health.version) throw Error(`Expected ${expected}, got ${health.version}`);
  console.log(`✓ HTTP and database: ${health.version}`);
  const meta = await load(origin, '/api/meta', 'json');
  if (health.version !== meta.version) throw Error('Health and API versions disagree');
  console.log(`✓ API config: registration=${Boolean(meta.allowRegister)}, guest=${Boolean(meta.allowGuest)}`);
  const html = await load(origin, '/', 'text');
  const suffix = '?v='+encodeURIComponent(meta.version);
  if (!html.includes('/css/app.css'+suffix) || !html.includes('/js/app.js'+suffix)) throw Error('HTML and backend versions disagree');
  const [css,js,sw] = await Promise.all([
    load(origin, '/css/app.css'+suffix, 'text'),
    load(origin, '/js/app.js'+suffix, 'text'),
    load(origin, '/sw.js', 'text'),
  ]);
  if (!css.includes('--bg-chat') || !js.includes('connectSocket') || !sw.includes('tide-v'+meta.version)) {
    throw Error('Frontend assets or Service Worker are missing or stale');
  }
  console.log('✓ HTML, CSS, JS and Service Worker match the backend version');
  await wsProbe(origin);
  console.log('✓ WebSocket: backend replied to a ping. No accounts or messages created.');
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
