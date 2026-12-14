'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function main() {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/thread-drafts.js'));
  const { createThreadDrafts } = await import('data:text/javascript;base64,' + source.toString('base64'));
  const values = new Map();
  const session = () => ({
    getItem: k => values.get(k), setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k),
  });
  const first = createThreadDrafts(session);
  const key = '1/10/20';
  first.write(key, '两行\n原样保留');
  assert.equal(first.read('2/10/20'), undefined);
  assert.equal(first.read('1/10/21'), undefined);
  assert.equal(first.read('1/11/20'), undefined);
  const reloaded = createThreadDrafts(session);
  assert.equal(reloaded.read(key).text, '两行\n原样保留');
  console.log('✓ 刷新恢复草稿，账号、房间和话题键互不相通');

  const old = reloaded.read(key);
  reloaded.write(key, '新草稿');
  reloaded.write(key, '两行\n原样保留');
  assert.equal(reloaded.clearIfCurrent(key, old), false);
  assert.equal(reloaded.clearIfCurrent(key, reloaded.read(key)), true);
  assert.equal(createThreadDrafts(session).read(key), undefined);
  console.log('✓ 只清除同一版本，重写为相同文字也不会丢');

  reloaded.write(key, '房间一');
  reloaded.write('1/11/20', '房间二');
  reloaded.write('2/10/20', '账号二');
  reloaded.forgetRoom(1, 10);
  const remaining = createThreadDrafts(session);
  assert.equal(remaining.read(key), undefined);
  assert.equal(remaining.read('1/11/20').text, '房间二');
  assert.equal(remaining.read('2/10/20').text, '账号二');
  console.log('✓ 切换到秘密会话时仅清除当前账号的对应房间草稿');

  const withoutStorage = createThreadDrafts(() => { throw Error('存储不可用'); });
  withoutStorage.write(key, '仍可在当前页面找回');
  assert.equal(withoutStorage.read(key).text, '仍可在当前页面找回');
  for (let i=0; i<25; i++) withoutStorage.write(`3/10/${i}`, '测试');
  assert.equal(withoutStorage.read('3/10/0'), undefined);
  assert.equal(withoutStorage.read('3/10/24').text, '测试');
  console.log('✓ 存储不可用时使用页面内存，有上限且不影响发送');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
