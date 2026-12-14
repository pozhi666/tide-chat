'use strict';
/** 通话质量评估与码率自适应（纯函数） */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}

const ROOT = path.resolve(__dirname, '..');
const tmp = path.join(os.tmpdir(), `tide-cq-${process.pid}.cjs`);
const build = spawnSync('npx', ['esbuild', 'public/js/call-quality.js', '--format=cjs', `--outfile=${tmp}`, '--log-level=error'],
  { cwd: ROOT, encoding: 'utf8' });
if (build.status !== 0) {
  console.error('打包 call-quality.js 失败：', build.stderr);
  process.exit(1);
}
const q = require(tmp);
fs.rmSync(tmp, { force: true });

console.log('\n\x1b[1m通话质量与自适应码率\x1b[0m');

ok('理想网络判为良好', q.assessQuality({ rtt: 30, loss: 0, availableKbps: 3000 }) === 'good');
ok('RTT 偏高判为一般', q.assessQuality({ rtt: 200, loss: 0 }) === 'fair');
ok('RTT 过高判为较差', q.assessQuality({ rtt: 350, loss: 0 }) === 'poor');
ok('丢包 5% 判为一般', q.assessQuality({ rtt: 40, loss: 5 }) === 'fair');
ok('丢包 15% 判为较差', q.assessQuality({ rtt: 40, loss: 15 }) === 'poor');
ok('可用带宽不足 200kbps 判为较差', q.assessQuality({ rtt: 20, loss: 0, availableKbps: 150 }) === 'poor');
ok('可用带宽 500kbps 判为一般', q.assessQuality({ rtt: 20, loss: 0, availableKbps: 500 }) === 'fair');
ok('没有 RTT 数据时不会误判为较差', q.assessQuality({ rtt: null, loss: 0, availableKbps: 1000 }) === 'good');
ok('没有可用带宽数据时也不误判', q.assessQuality({ rtt: null, loss: 0, availableKbps: 0 }) === 'good');

ok('弱网把码率压到 60%', q.nextMaxBitrate(1000, { rtt: 400, loss: 12 }) === 600);
ok('弱网有下限，不会压到 0', q.nextMaxBitrate(100, { rtt: 400, loss: 12 }) >= 120);
ok('一般网络压到 85%', q.nextMaxBitrate(1000, { rtt: 200, loss: 0 }) === 850);
ok('良好网络每次最多涨 20%', q.nextMaxBitrate(1000, { rtt: 30, loss: 0, availableKbps: 3000 }) === 1200);
ok('良好网络不会超过 2500 上限', q.nextMaxBitrate(2400, { rtt: 30, loss: 0, availableKbps: 9000 }) === 2500);
ok('码率会被可用带宽压住', q.nextMaxBitrate(1000, { rtt: 30, loss: 0, availableKbps: 500 }) === 400);
ok('初始没有码率时给一个保守起点', q.nextMaxBitrate(0, { rtt: 30, loss: 0, availableKbps: 3000 }) === 900);

ok('带宽极低时建议只留音频', q.shouldDowngradeToAudio({ availableKbps: 80 }) === true);
ok('丢包极重且延迟高时建议只留音频', q.shouldDowngradeToAudio({ loss: 25, rtt: 500 }) === true);
ok('高分辨率 + 窄带时建议降级', q.shouldDowngradeToAudio({ width: 1920, availableKbps: 250 }) === true);
ok('网络正常时不该降级', q.shouldDowngradeToAudio({ width: 1920, availableKbps: 2000, loss: 0, rtt: 20 }) === false);

ok('等级有中文文案', q.qualityLabel('good') === '网络良好' && q.qualityLabel('fair') === '网络一般' && q.qualityLabel('poor') === '网络较差');

console.log(`\n${'─'.repeat(48)}`);
if (failed === 0) console.log(`\x1b[32m通话质量测试全部通过：${passed} 项\x1b[0m`);
else {
  console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
  for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
}
process.exit(failed === 0 ? 0 : 1);
