'use strict';
/** 端到端加密单元测试：在不碰浏览器的环境下验证密钥派生与加解密 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}

function makeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
  };
}

async function loadModule(storage) {
  globalThis.localStorage = storage;
  const src = fs.readFileSync(path.resolve(__dirname, '../public/js/crypto.js'), 'utf8');
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tide-crypto-')), 'crypto.mjs');
  fs.writeFileSync(tmp, src);
  return import(pathToFileURL(tmp).href);
}

async function main() {
  console.log('\n\x1b[1m端到端加密\x1b[0m');
  if (!globalThis.crypto || !globalThis.crypto.subtle) {
    console.log('  跳过：当前 Node 没有 WebCrypto');
    process.exit(0);
  }

  const storageA = makeStorage();
  const A = await loadModule(storageA);
  ok('WebCrypto 可用', A.supported());
  const idA = await A.ensureIdentity();
  ok('能生成本机身份', !!(idA && idA.pub && idA.priv));
  ok('指纹可读', /\w{4}/.test(A.fingerprint()), A.fingerprint());

  // 第二台“设备”（另一个 storage）
  const storageB = makeStorage();
  const B = await loadModule(storageB);
  const idB = await B.ensureIdentity();
  ok('第二个身份生成成功', !!(idB && idB.pub));

  // A 用自己的身份 + B 的公钥加密（模块每次调用都会读当时注入的 localStorage，切换即可）
  const text = '这条只有我们俩能看懂 🔒 with unicode ✓';
  globalThis.localStorage = storageA;
  const cipher = await A.encryptFor(idB.pub, text);
  ok('密文带 e2e 前缀', A.looksEncrypted(cipher), cipher.slice(0, 24));
  ok('密文不含明文', !cipher.includes('只有我们俩'));

  // B 用同样的方式解密（ECDH 对称，双方的共享密钥相同）
  globalThis.localStorage = storageB;
  const plain = await B.decryptFrom(idA.pub, cipher);
  ok('对方能解出原文', plain === text, plain);

  // 第三方拿到密文也解不开
  const storageC = makeStorage();
  globalThis.localStorage = storageC;
  const C = await loadModule(storageC);
  await C.ensureIdentity();
  let thirdFailed = false;
  try {
    const wrong = await C.decryptFrom(idA.pub, cipher);
    thirdFailed = wrong !== text;
  } catch { thirdFailed = true; }
  ok('第三方无法解密', thirdFailed);

  // 密钥导出/导入
  globalThis.localStorage = storageA;
  const dump = A.exportIdentity();
  ok('能导出密钥备份', typeof dump === 'string' && dump.includes('"priv"'));
  const storageD = makeStorage();
  const D = await loadModule(storageD);
  await D.importIdentity(dump);
  globalThis.localStorage = storageD;
  const cipher2 = await D.encryptFor(idB.pub, '备份恢复后仍可加密');
  globalThis.localStorage = storageB;
  const back = await B.decryptFrom(idA.pub, cipher2);
  ok('导入备份后派生的密钥一致', back === '备份恢复后仍可加密');

  // 明文不该被误当成密文
  ok('普通文本不会被当成密文', !A.looksEncrypted('hello'));

  console.log(`\n${'─'.repeat(48)}`);
  if (failed === 0) console.log(`\x1b[32m加密测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail || ''}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
