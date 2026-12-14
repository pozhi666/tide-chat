'use strict';
// 真实 Chromium + 独立临时 SQLite。CHROME_PATH 指向本地浏览器可执行文件。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { Client } = require('./helpers');

const root = path.resolve(__dirname, '..');
const port = process.env.BROWSER_TEST_PORT || '4217';
const base = 'http://127.0.0.1:' + port;
const chrome = process.env.CHROME_PATH || [
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/local/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find(file => fs.existsSync(file));
const errors = [];
let checks = 0;
function check(ok, name) {
  assert.ok(ok, name);
  checks++;
  console.log('  ✓', name);
}

async function main() {
  if (!chrome) throw Error('请设置 CHROME_PATH 指向 Chrome / Chromium');
  const puppeteer = await import('puppeteer-core');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-browser-'));
  const server = spawn(process.execPath, ['server/index.js'], {
    cwd: root, stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, HOST: '127.0.0.1', PORT: port, DATA_DIR: tmp, STORAGE: 'sqlite',
      DB_PATH: path.join(tmp, 'browser.db'), UPLOAD_DIR: path.join(tmp, 'up'), BACKUP_ENABLED: '0',
      ALBUM_MAX_IMAGES: '2', RATE_MESSAGE_LIMIT: '1000', RATE_API_LIMIT: '10000', LOG_REQUESTS: 'false' },
  });
  let browser;
  try {
    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null) throw Error('测试服务器启动失败');
      if (await fetch(base + '/api/health').then(r => r.ok).catch(() => false)) break;
      await sleep(100);
    }
    const account = new Client(base);
    await account.register('shore', 'tide-test-133', '海风');
    const rooms = (await account.get('/api/me')).body.rooms;
    const id = slug => rooms.find(r => r.slug === slug).id;
    const lobby = id('lobby'), random = id('random'), tech = id('tech');
    const api = rid => '/api/rooms/' + rid;
    for (let i = 1; i <= 85; i++) {
      const r = await account.post(api(tech) + '/messages', { body: '分页检查 ' + i });
      assert.equal(r.status, 201);
    }
    browser = await puppeteer.launch({ headless: true, executablePath: chrome,
      args: [
        ...(process.env.CHROME_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
        '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
      ] });
    const page = await browser.newPage();
    page.on('pageerror', e => errors.push(String(e)));
    page.setDefaultTimeout(7000);
    const width = async n => page.setViewport({ width: n, height: n > 760 ? 900 : 800, deviceScaleFactor: 1 });
    const write = (selector, text) => page.$eval(selector, (node, value) => {
      node.value = value;
      node.dispatchEvent(new Event('input', { bubbles: true }));
    }, text);
    const compose = text => write('#composer-input', text);
    const value = () => page.$eval('#composer-input', node => node.value);
    const roomRow = rid => '#room-list [data-room-id="' + rid + '"]';
    const switchRoom = async rid => {
      await page.click(roomRow(rid));
      await page.waitForFunction(id => document.querySelector('#app').classList.contains('in-chat')
        && location.hash === '#/room/' + id && !document.querySelector('#messages').hasAttribute('aria-busy'), {}, rid);
    };
    const fits = () => page.evaluate(() => {
      const nodes = document.querySelectorAll('.auth-side, .search-modal .modal-body, .composer-box, .topbar, .sidebar, .room-item-main');
      return [...nodes].filter(n => n.offsetWidth > 0).every(n => n.scrollWidth <= n.clientWidth + 1);
    });
    await width(1440);
    await page.goto(base);
    await page.waitForSelector('#server-status[data-state=online]');
    await page.click('#auth-theme');
    check(await page.$eval('html', n => n.dataset.theme === 'dark'), '登录页可切换深色主题');
    await page.click('#auth-theme');
    await page.type('#login-form [name=username]', 'shore');
    await page.type('#login-password', 'tide-test-133');
    await page.click('#login-submit');
    await page.waitForSelector('#messages article.msg');
    check(await fits(), '桌面登录后主界面没有横向溢出');
    await switchRoom(lobby);
    await compose('大厅的草稿');
    await switchRoom(random);
    check(await value() === '', '快速换房清空原输入');
    await compose('闲聊的草稿');
    await switchRoom(lobby);
    check(await value() === '大厅的草稿', '原房间恢复草稿');
    await page.waitForSelector(roomRow(random) + ' .draft-label');
    await sleep(850);
    for (const [rid, expected] of [[lobby, '大厅的草稿'], [random, '闲聊的草稿']]) {
      check((await account.get(api(rid) + '/draft')).body.draft?.body === expected, '独立保存 ' + expected);
    }
    await page.click('#btn-send');
    await page.waitForSelector('#messages .mine');
    check(await value() === '', '发送后清空原房间草稿');
    await switchRoom(tech);
    await page.$eval('#messages', n => { n.scrollTop = 0; });
    await page.waitForSelector('#jump-latest', { visible: true });
    await page.click('.load-more');
    await page.waitForFunction(() => document.querySelectorAll('article.msg').length === 80);
    await page.$eval('#messages', n => { n.scrollTop = 0; });
    await page.waitForSelector('#jump-latest', { visible: true });
    await page.click('.load-more');
    await page.waitForFunction(() => document.querySelectorAll('article.msg').length === 85);
    const texts = await page.$$eval('.msg-text', nodes => nodes.map(n => n.textContent));
    check(texts.every((s,i) => s === '分页检查 ' + (i+1)), '连续翻三页时 85 条消息有序且无重复');
    check(await page.$$eval('.day-divider', nodes => nodes.length === 1), '合并跨页日期');
    check(await page.$$eval('.group-end', nodes => nodes.length === 1), '合并跨页连续气泡');
    await page.click('#jump-latest');
    await page.waitForSelector('#jump-latest', { hidden: true });
    check(await page.$eval('#messages', n => n.scrollHeight - n.scrollTop - n.clientHeight < 3), '回到最新消息');
    await page.click('#btn-room-search');
    check(await page.$eval('.search-toolbar select', n => n.value) === String(tech), '房间搜索范围正确');
    await page.click('.history-entry');
    await page.waitForSelector('.record-more',{visible:true});
    await page.click('.record-more');
    await page.waitForFunction(()=>document.querySelectorAll('.record-item').length===60);
    check(await page.$$eval('.record-item',nodes=>new Set(nodes.map(n=>n.dataset.messageId)).size===60),'记录翻页无重复');
    await write('.record-search input','分页检查 19');
    await page.waitForFunction(()=>document.querySelectorAll('.record-item').length===1);
    await page.click('.record-go');
    await page.waitForSelector('.msg-flash');
    check(await page.$eval('.msg-flash .msg-text',n=>n.textContent==='分页检查 19'),'聊天记录可跳回原消息');
    await page.waitForSelector('.msg-flash',{hidden:true});
    await page.click('#btn-room-search');
    await write('.search-input-wrap input', '分页检查 84');
    await page.waitForSelector('.search-hit mark');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.msg-flash');
    check(await page.$eval('.msg-flash .msg-text', n => n.textContent === '分页检查 84'), 'Enter 定位到命中的消息');
    await page.keyboard.down('Control');
    await page.keyboard.press('k');
    await page.keyboard.up('Control');
    await write('.search-input-wrap input', '大厅');
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>document.querySelector('#room-name')?.textContent==='大厅' &&
      !document.querySelector('#messages').hasAttribute('aria-busy'));
    check(!await page.$('#messages .room-intro'), 'Ctrl+K 切到已有消息的会话，消息顶部不露残余欢迎卡');
    await page.click('#room-name');
    await page.waitForSelector('#app.members-open');
    check(true,'点击标题和头像区域都可以打开资料');
    await page.waitForFunction(()=>{
      const btn=document.querySelector('[data-close-members]'),r=btn.getBoundingClientRect();
      return btn.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    });
    await page.click('[data-close-members]');
    const sample = (await account.post(api(lobby)+'/messages',{body:'好，十点见。'})).body.message;
    await page.waitForSelector('#m'+sample.id+' .msg-body-compact');
    check(await page.$eval('#m'+sample.id,n=>{
      const a=n.querySelector('.msg-text').getBoundingClientRect(),b=n.querySelector('.msg-meta').getBoundingClientRect();
      return a.right<=b.left && Math.abs(a.bottom-b.bottom)<13;
    }),'短文本时间放在同一行，内容与时间不重叠');

    // 首次选择在本地预览。第二张模拟一次上传失败，重试应跳过第一张。
    await page.setBypassServiceWorker(true);
    await page.setRequestInterception(true);
    const pick = async (...names) => (await page.$('#file-input')).uploadFile(...names.map(n => path.join(root, 'public/icons', n)));
    const small = 'icon-192.png', large = 'icon-512.png';
    let uploads = 0, posts = 0;
    const intercept = async request => {
      if (request.method() === 'POST' && request.url() === base + '/api/upload') {
        uploads++;
        if (uploads === 2) return request.respond({ status: 503, contentType: 'application/json',
          body: JSON.stringify({ error: { message: '模拟网络故障' } }) });
      }
      if (request.method() === 'POST' && request.url().endsWith('/messages')) posts++;
      await request.continue();
    };
    page.on('request', intercept);
    await compose('这条草稿要保留');
    await pick(small, large);
    await page.waitForSelector('.file-tile');
    check(uploads === 0 && await page.$$eval('.file-tile', nodes => nodes.length === 2), '确认前只在本地预览');
    await page.click('[aria-label="向后移动"]');
    await write('.file-caption', '分享两个图标');
    await page.click('.file-send');
    await page.waitForSelector('.file-error:not([hidden])');
    check(uploads === 2 && posts === 0 && await page.$eval('.file-caption', n => n.value === '分享两个图标'), '中途失败不发送残缺相册，保留说明');
    await page.click('.file-send');
    await page.waitForSelector('.album-cell');
    await page.waitForSelector('.attachment-modal', { hidden: true });
    check(uploads === 3 && posts === 1, '只重试失败的上传，发送一条相册消息');
    check(await page.$$eval('.album-cell img', nodes => nodes.map(n => n.alt).join(',')) === large + ',' + small, '发送后保留相册顺序');
    check(await value() === '这条草稿要保留', '发送附件不清空输入框');
    await page.click('.album-cell');
    await page.waitForFunction(() => document.querySelector('.lightbox-img')?.naturalWidth === 512);
    const original = await page.$eval('.lightbox-modal a', a => a.href);
    await page.click('[aria-label="放大"]');
    check(await page.$eval('.lightbox-reset', n => n.textContent === '150%'), '查看原图支持缩放');
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => document.querySelector('.lightbox-img')?.naturalWidth === 192);
    check(await page.evaluate((url, name) => {
      const a = document.querySelector('.lightbox-modal a');
      return a.href !== url && a.download === name && a.href === document.querySelector('.lightbox-img').src
        && document.querySelector('#dialog-title').textContent === name && document.querySelector('.lightbox-reset').textContent === '100%';
    }, original, small), '翻页同步文件名、下载链接并复位缩放');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.lightbox-modal', { hidden: true });
    await page.click('#btn-room-search');
    await page.click('.history-entry');
    await page.click('.record-tabs [data-kind=image]');
    await page.waitForSelector('.record-photo');
    check(await page.$$eval('.record-photo img',nodes=>nodes.map(n=>n.alt).join(','))===large+','+small,'图片分类完整保留相册顺序');
    await page.click('.record-photo .record-tile');
    await page.waitForSelector('.lightbox-img');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.record-photo',{visible:true});
    check(!!await page.$('.record-tabs [data-kind=image][aria-pressed=true]'),'退出大图返回原分类');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.records',{hidden:true});
    await page.off("request", intercept);

    // 上传请求悬挂期间，通过浏览器历史记录切换房间。
    let heldUpload, failAt = 0;
    const holdUpload = async request => {
      if (!heldUpload && request.url() === base + '/api/upload') { heldUpload = request; return; }
      if (request.method() === 'POST' && request.url().endsWith('/messages')) {
        posts++;
        if (posts === failAt) return request.respond({ status: 503, contentType: 'application/json',
          body: JSON.stringify({ error: { message: '模拟提交中断' } }) });
      }
      await request.continue();
    };
    page.on('request', holdUpload);
    await pick(small);
    await page.click('.file-send');
    for (let i = 0; !heldUpload && i < 50; i++) await sleep(25);
    check(!!heldUpload, '小文件上传请求已发出');
    await page.evaluate(rid => { location.hash = '#/room/' + rid; }, tech);
    await page.waitForSelector('.attachment-modal', { hidden: true });
    await heldUpload.continue().catch(() => {});
    await sleep(200);
    check(posts === 1 && await page.$eval('#room-name', n => n.textContent.includes('技术')), '换房中止待发送附件，新旧房间均无额外消息');
    await switchRoom(lobby);
    await sleep(200);
    check(await value() === '这条草稿要保留', '切回会话仍保留附件发送前的草稿');
    // 三张连续图片超过测试相册上限，文件隔开的图片保持原始位置。
    const txt = path.join(tmp, 'notes.txt');
    fs.writeFileSync(txt, 'mixed upload');
    const icon = name => path.join(root, 'public/icons', name);
    await (await page.$('#file-input')).uploadFile(icon(small), icon(large), icon(small), txt, icon(large));
    await page.waitForSelector('.file-caption');
    await write('.file-caption', '一次发送，多种文件');
    await page.focus('.file-caption');
    await page.keyboard.down('Control');
    await page.keyboard.press('Enter');
    await page.keyboard.up('Control');
    await page.waitForSelector('.attachment-modal', { hidden: true });
    const recent = async () => (await account.get(api(lobby) + '/messages?limit=20')).body.messages
      .filter(m => m.kind === 'file').sort((a,b) => a.id - b.id);
    const records = (await recent()).slice(1);
    const order = records.map(m => m.attachments.map(a => a.filename).join(','));
    check(JSON.stringify(order) === JSON.stringify([[small, large].join(','), small, 'notes.txt', large]), '超出相册上限自动拆分，混排文件保留顺序');
    check(records[0].body === '一次发送，多种文件' && !records.slice(1).some(m => m.body === records[0].body), 'Ctrl+Enter 发送，说明只跟随第一条消息');
    check(records[0].attachments[0].id !== records[1].attachments[0].id, '重复选择同一图片生成独立附件');
    await pick(large, small);
    await page.click('.file-merge input');
    failAt = posts + 2;
    await write('.file-caption', '只发一次的说明');
    await page.click('.file-send');
    await page.waitForSelector('.file-error:not([hidden])');
    check(await page.$$eval('.file-tile', nodes => nodes.length === 1)
      && await page.$eval('.file-caption', n => n.value === ''), '部分提交成功，重试队列移除已发送文件及其说明');
    await page.click('.file-send');
    await page.waitForSelector('.attachment-modal', { hidden: true });
    check((await recent()).length === 7, '可取消相册合并，逐张发送');

    await page.click('.picture-button');
    await page.waitForFunction(() => document.querySelector('.lightbox-img')?.naturalWidth > 0);
    const pos = await page.$eval('.lightbox-stage', el => {
      const box = el.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
    await page.mouse.click(pos.x, pos.y, { count: 2 });
    check(await page.$eval('.lightbox-reset', n => n.textContent === '200%'), '双击原图放大');
    await page.keyboard.press('0');
    const firstSrc = await page.$eval('.lightbox-img', n => n.src);
    await page.mouse.move(pos.x, pos.y);
    await page.mouse.down();
    await page.mouse.move(pos.x - 100, pos.y, { steps: 4 });
    await page.mouse.up();
    check(await page.$eval('.lightbox-img', n => n.src) !== firstSrc, '复位后水平滑动可切换同房间图片');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.lightbox-modal', { hidden: true });
    page.off('request', holdUpload);

    // 单独模拟一次旧草稿的延迟响应。
    let release, captured;
    const waitCaptured = new Promise(resolve => { captured = resolve; });
    const delayed = new Promise(resolve => { release = resolve; });
    let hold = true;
    page.on('request', async request => {
      if (hold && request.method() === 'GET' && request.url() === base + api(random) + '/draft') {
        hold = false;
        captured();
        await delayed;
        await request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ draft: { body: '旧草稿' } }) });
      } else await request.continue();
    });
    await switchRoom(random);
    await Promise.race([waitCaptured, sleep(1500)]);
    check(!hold, '已拦截草稿回填请求');
    await compose('新草稿');
    release();
    await sleep(180);
    check(await value() === '新草稿', '晚到的草稿响应不覆盖正在编辑的内容');

    for (const n of [390, 360, 320]) {
      await width(n);
      await page.waitForSelector('#btn-back', { visible: true });
      await page.click('#btn-back');
      await page.waitForSelector('#app:not(.in-chat) .sidebar', { visible: true });
      await sleep(200);
      await page.click('#btn-drawer');
      await page.waitForSelector('.app-menu .menu-row');
      await page.click('.app-menu .modal-close');
      await page.click('#btn-open-search');
      await page.click('.search-toggle');
      check(await fits(), n + 'px 移动菜单和搜索筛选布局');
      await page.click('.modal-close');
      await switchRoom(random);
      await sleep(180);
      check(await value() === '新草稿' && await fits(), n + 'px 返回后可重进原会话，保留草稿');
    }
    await pick(small, large);
    await page.waitForSelector('.attachment-modal');
    check(await page.$eval('.attachment-modal .modal-body', n => n.scrollWidth <= n.clientWidth)
      && await page.$eval('.file-send', n => n.getBoundingClientRect().bottom <= innerHeight), '320px 下预览无横向溢出且发送按钮可见');
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.items.add(new File(['abc'], 'supplement.txt', { type: 'text/plain' }));
      document.querySelector('.file-caption').dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData: data }));
    });
    check(await page.$$eval('.file-tile', nodes => nodes.length === 3), '弹窗内粘贴可追加附件');
    await page.click('.attachment-modal .modal-close');
    check(await value() === '新草稿', '窄屏取消预览不影响文字草稿');
    await page.goBack();
    await page.waitForSelector('#app:not(.in-chat)');
    check(true, '浏览器返回键回到列表');
    await page.goForward();
    await page.waitForSelector('#app.in-chat');
    check(true, '浏览器前进键恢复会话');
    const longAuthor = new Client(base);
    await longAuthor.register('wide_author', 'layout-test-138', '很长的昵称'.repeat(7));
    const link = 'https://example.invalid/' + 'wide-path-'.repeat(18);
    const longLine = 'oneVeryLongIdentifier'.repeat(14);
    const ticks = String.fromCharCode(96).repeat(3);
    const message = (await longAuthor.post(api(lobby)+'/messages',
      {body:link+'\n'+ticks+'text\n'+longLine+'\n'+ticks})).body.message;
    const reply = (await account.post(api(lobby)+'/messages', {body:'键盘引用检查',replyTo:message.id})).body.message;
    const mobile = await browser.newPage();
    mobile.setDefaultTimeout(8000);
    mobile.on('pageerror', error => errors.push(String(error)));
    await mobile.setViewport({width:320,height:720,isMobile:true,hasTouch:true,deviceScaleFactor:1});
    await mobile.evaluateOnNewDocument(token => {
      localStorage.setItem('tide.token',token);
      const view = new EventTarget();
      Object.assign(view,{height:720,offsetTop:0,scale:1});
      Object.defineProperty(window,'visualViewport',{configurable:true,value:view});
    }, account.token);
    await mobile.goto(base+'/#/room/'+lobby);
    await mobile.waitForSelector('#m'+reply.id+' button.reply-quote');
    check(await mobile.$eval('#composer-input',n => n.getAttribute('enterkeyhint')==='enter' &&
      n.getBoundingClientRect().width >= 120), '320px 触屏输入区有足够宽度，回车键用于换行');
    check(await mobile.$eval('#btn-emoji',n => getComputedStyle(n).display==='none'), '窄屏表情入口收进更多菜单');
    await mobile.waitForFunction(() => {
      const b=document.querySelector('#btn-composer-more'), r=b.getBoundingClientRect();
      return Math.abs(document.querySelector('.main').getBoundingClientRect().left)<.5 &&
        document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('button')===b;
    });
    await mobile.tap('#btn-composer-more');
    await mobile.waitForSelector('#btn-emoji-compact',{visible:true});
    check(await mobile.$eval('#btn-emoji-compact',n=>n.getBoundingClientRect().height>=44), '窄屏表情入口可触达且保持触控尺寸');
    await mobile.tap('#btn-composer-more');

    const quoteSelector = '#m'+reply.id+' button.reply-quote';
    await mobile.focus(quoteSelector);
    await mobile.keyboard.press('Enter');
    await mobile.waitForFunction(id=>document.activeElement?.id==='m'+id,{},message.id);
    check(true,'键盘打开引用后焦点落在原消息');
    check(await mobile.$eval('#m'+message.id+' pre',
      n => n.tabIndex===0 && n.scrollWidth>n.clientWidth &&
        n.closest('.msg-body').scrollWidth<=n.closest('.msg-body').clientWidth+1), '长代码独立横向滚动，链接和代码不会撑破气泡');
    await mobile.focus('#m'+message.id+' pre');
    await mobile.keyboard.press('ArrowRight');
    await mobile.waitForFunction(id=>document.querySelector('#m'+id+' pre').scrollLeft>0,{},message.id);
    check(true,'键盘可以横向滚动代码块');

    await mobile.$eval('#m'+message.id+' .msg-actions [title="引用回复"]',n=>n.click());
    await mobile.waitForSelector('#reply-preview',{visible:true});
    check(await mobile.$eval('#reply-preview',n => {
      const name=n.querySelector('#reply-name'), excerpt=n.querySelector('#reply-body');
      return name.getBoundingClientRect().bottom <= excerpt.getBoundingClientRect().top+1 &&
        name.clientWidth>0 && excerpt.clientWidth>name.clientWidth/2 &&
        n.querySelector('button').getBoundingClientRect().height>=44;
    }), '长昵称与回复摘要分两行，取消按钮仍有完整触控面积');
    await mobile.tap('#btn-cancel-reply');
    check(await mobile.evaluate(()=>document.querySelector('#reply-preview').hidden &&
      document.activeElement?.id==='composer-input'), '取消回复后焦点回到输入框');

    await mobile.type('#composer-input','mobile line one');
    await mobile.keyboard.press('Enter');
    await mobile.type('#composer-input','mobile line two');
    check(await mobile.$eval('#composer-input',n=>n.value==='mobile line one\nmobile line two'), '触屏回车保留换行，不误发消息');
    await mobile.evaluate(() => {
      Object.assign(window.visualViewport,{height:330,offsetTop:24});
      window.visualViewport.dispatchEvent(new Event('resize'));
      const input=document.querySelector('#composer-input');
      input.value='多行草稿\n'.repeat(65)+'末尾';
      input.dispatchEvent(new Event('input',{bubbles:true}));
    });
    await mobile.waitForFunction(()=>document.documentElement.classList.contains('tide-keyboard') &&
      parseFloat(getComputedStyle(document.querySelector('.main')).top)===24);
    check(await mobile.$eval('#composer-input',n=>n.clientHeight<=106 && n.scrollHeight>n.clientHeight &&
      n.closest('form').getBoundingClientRect().bottom<=354.5), '模拟键盘占位后输入区限高且发送按钮不被盖住');
    await mobile.evaluate(() => {
      Object.assign(window.visualViewport,{height:190,offsetTop:80,scale:1.7});
      window.visualViewport.dispatchEvent(new Event('resize'));
    });
    await sleep(70);
    check(await mobile.$eval('html',n=>n.style.getPropertyValue('--vv-h')==='330px'), '捏合缩放不会被误当成键盘缩小输入区');
    await mobile.evaluate(() => {
      Object.assign(window.visualViewport,{height:720,offsetTop:0,scale:1});
      window.visualViewport.dispatchEvent(new Event('resize'));
      const input=document.querySelector('#composer-input');
      input.value='长'.repeat(3500);
      input.dispatchEvent(new Event('input',{bubbles:true}));
    });
    await mobile.waitForFunction(()=>!document.documentElement.classList.contains('tide-keyboard'));
    check(await mobile.$eval('#composer-hint',n=>n.textContent==='3500 / 4000' &&
      n.getBoundingClientRect().top>=document.querySelector('.composer-box').getBoundingClientRect().bottom &&
      document.querySelector('#composer-input').getBoundingClientRect().width>=120), '字数提示另占一行，不挤占文本输入宽度');
    await mobile.$eval('#composer-input',n=>{ n.value=''; n.dispatchEvent(new Event('input',{bubbles:true})); n.blur(); });
    const actionTarget = '#m'+reply.id+' .msg-text';
    await mobile.$eval(actionTarget,n=>n.scrollIntoView({block:'center'}));
    await sleep(120);
    const xy = await mobile.$eval(actionTarget,n=>{
      const r=n.getBoundingClientRect(), x=Math.floor(r.left+r.width/2), y=Math.floor(r.top+r.height/2);
      return {x,y,hit:document.elementFromPoint(x,y)?.closest('article.msg')?.id,expected:n.closest('article.msg').id};
    });
    assert.equal(xy.hit,xy.expected,'long-press target is unobstructed');
    await mobile.touchscreen.touchStart(xy.x,xy.y);
    await mobile.waitForSelector('.action-sheet:not(.action-popover)',{visible:true});
    await mobile.touchscreen.touchEnd();
    await sleep(90);
    check(await mobile.$eval('.action-sheet',n=>{
      const r=n.getBoundingClientRect();
      const visible=[...n.querySelectorAll('[data-message-action]')].filter(b=>b.getClientRects().length);
      return r.left>=0 && r.right<=innerWidth+1 && r.bottom<=720 &&
        visible.map(b=>b.dataset.messageAction).join(',')==='reply,react,thread,copy' &&
        visible.every(b=>b.getBoundingClientRect().height>=44);
    }), '320px 长按首先显示四项常用操作，触控区足够大且不溢出');
    if (process.env.TIDE_MOBILE_PREVIEW) await mobile.screenshot({path:'/tmp/tide-mobile-actions.png'});
    await mobile.tap('.sheet-more');
    check(await mobile.$eval('.action-sheet',n=>{
      const more=n.querySelector('.sheet-more'), extra=n.querySelector('.sheet-extras');
      return more.getAttribute('aria-expanded')==='true' && !extra.hidden &&
        extra.contains(document.activeElement) &&
        ['bookmark','forward','link','ttl','edit','delete'].every(action=>extra.querySelector('[data-message-action="'+action+'"]')?.getClientRects().length);
    }), '更多操作可展开且保留全部次级入口，焦点移至新展开的操作');
    await mobile.focus('.sheet-more');
    await mobile.keyboard.press('Enter');
    await mobile.keyboard.press('Tab');
    check(await mobile.$eval('.action-sheet',n=>n.querySelector('.sheet-extras').hidden &&
      n.querySelector('.sheet-more').getAttribute('aria-expanded')==='false' &&
      document.activeElement?.dataset.messageAction==='reply'), '收起更多操作后键盘焦点不会进入隐藏区域');
    await mobile.evaluate(() => {
      Object.assign(window.visualViewport,{height:228,offsetTop:28});
      window.visualViewport.dispatchEvent(new Event('resize'));
    });
    await mobile.waitForFunction(()=>document.documentElement.style.getPropertyValue('--vv-h')==='228px');
    check(await mobile.$eval('.action-sheet',n=>{
      const r=n.getBoundingClientRect(), l=n.querySelector('.sheet-list');
      return r.top>=28 && r.bottom<=256 && l.scrollHeight>l.clientHeight;
    }), '键盘压缩可用高度时，菜单在屏内并可独立滚动');
    await mobile.keyboard.press('Escape');
    await mobile.evaluate(() => {
      Object.assign(window.visualViewport,{height:720,offsetTop:0});
      window.visualViewport.dispatchEvent(new Event('resize'));
    });
    await mobile.$eval('#m'+reply.id+' .msg-more-action',n=>n.click());
    await mobile.tap('.action-sheet [data-message-action="reply"]');
    check(await mobile.evaluate(()=>!document.querySelector('.action-sheet') &&
      !document.querySelector('#reply-preview').hidden && document.activeElement?.id==='composer-input'),
    '触屏菜单的引用回复会收起菜单并聚焦输入区');
    await mobile.close();

    const desktop = await browser.newPage();
    desktop.setDefaultTimeout(8000);
    desktop.on('pageerror',error=>errors.push(String(error)));
    await desktop.setViewport({width:1100,height:680,deviceScaleFactor:1});
    await desktop.evaluateOnNewDocument(token=>{localStorage.setItem('tide.token',token)},account.token);
    await desktop.goto(base+'/#/room/'+lobby);
    await desktop.waitForSelector('#m'+reply.id+' .msg-more-action');
    check(await desktop.$eval('#m'+reply.id+' .msg-actions',n=>getComputedStyle(n).opacity==='0'), '未悬停时不显示任何操作按钮');
    const shortIncoming = (await longAuthor.post(api(lobby)+'/messages',{body:'你好'})).body.message;
    await desktop.waitForSelector('#m'+shortIncoming.id+' .msg-more-action');
    for (const [id, mine] of [[shortIncoming.id,false],[reply.id,true]]) {
      const row='#m'+id;
      await desktop.hover(row+' .msg-text');
      try {
        await desktop.waitForFunction(sel=>Number(getComputedStyle(document.querySelector(sel+' .msg-actions')).opacity)>.95,{},row);
      } catch(error) {
        console.error(await desktop.$eval(row,n=>({mouseHover:matchMedia('(hover: hover)').matches,over:n.matches(':hover'),
          opacity:getComputedStyle(n.querySelector('.msg-actions')).opacity})));
        throw error;
      }
      check(await desktop.$eval(row,(n,self)=>{
        const a=n.querySelector('.msg-actions').getBoundingClientRect(), b=n.querySelector('.msg-body').getBoundingClientRect(), r=n.getBoundingClientRect();
        return (self?a.right<=b.left:a.left>=b.right) && a.left>=r.left && a.right<=r.right &&
          a.width<=90 && n.querySelectorAll('.msg-actions button').length===3;
      },mine), mine?'自己消息的操作条在气泡外侧且不过界':'对方消息的操作条在气泡外侧且不过界');
      const button=row+' .msg-more-action';
      await desktop.click(button);
      await desktop.waitForSelector('.action-popover',{visible:true});
      check(await desktop.$eval('.action-popover',n=>{
        const r=n.getBoundingClientRect();
        return r.left>=7 && r.top>=7 && r.right<=innerWidth-7 && r.bottom<=innerHeight-7 &&
          n.contains(document.activeElement) && !!n.querySelector('[data-message-action="link"]');
      }), '桌面更多面板约束在视口内并可用键盘');
      await desktop.keyboard.press('Escape');
      check(await desktop.$eval(button,n=>document.activeElement===n && n.getAttribute('aria-expanded')==='false'), 'Esc 恢复到消息的更多按钮');
    }
    await desktop.setViewport({width:320,height:680,deviceScaleFactor:1});
    await desktop.waitForFunction(id=>document.querySelector('#m'+id+' .msg-quick-action').offsetWidth===0,{},reply.id);
    const narrowButton='#m'+reply.id+' .msg-more-action';
    await desktop.focus(narrowButton);
    check(await desktop.$eval(narrowButton,n=>{
      const r=n.getBoundingClientRect(), row=n.closest('.msg').getBoundingClientRect();
      return r.width===28 && r.left>=row.left && r.right<=row.right;
    }), '320px 鼠标布局只留更多，不挤占气泡');
    await desktop.keyboard.press('Enter');
    await desktop.waitForSelector('.action-sheet:not(.action-popover)',{visible:true});
    check(await desktop.$eval('.action-sheet',n=>{
      const r=n.getBoundingClientRect();
      return r.left>=0 && r.right<=innerWidth && !!n.querySelector('[data-message-action="reply"]');
    }), '窄屏更多使用底部菜单，仍能直接回复');
    await desktop.close();
    const discussion = await browser.newPage();
    discussion.setDefaultTimeout(8000);
    discussion.on('pageerror', error => errors.push(String(error)));
    await discussion.setViewport({width:1100,height:680,deviceScaleFactor:1});
    await discussion.evaluateOnNewDocument(token=>{localStorage.setItem('tide.token',token)},account.token);
    await discussion.goto(base+'/#/room/'+lobby);
    await discussion.waitForSelector('#m'+reply.id+' .reply-quote');

    const start = (await longAuthor.post(api(lobby)+'/messages',{body:'今晚骑车？'})).body.message;
    const quoted = (await account.post(api(lobby)+'/messages',{body:'普通引用，主聊天见',replyTo:start.id})).body.message;
    const rootSel = '#m'+start.id;
    const discussionSel = rootSel+' .discussion-entry';
    await discussion.waitForSelector('#m'+quoted.id+' .reply-quote');
    check(await discussion.$eval('#m'+quoted.id, n=>n.querySelector('.msg-body .reply-quote').textContent.includes('回复') &&
      n.querySelector('.discussion-entry')===null), '普通回复只显示气泡内引用，不把原消息开成话题');
    await discussion.hover(rootSel+' .msg-text');
    await discussion.waitForFunction(sel=>Number(getComputedStyle(document.querySelector(sel+' .msg-actions')).opacity)>.95,{},rootSel);
    await discussion.click(rootSel+' .msg-more-action');
    const openDiscussionAction = '.action-sheet [data-message-action="thread"]';
    await discussion.waitForSelector(openDiscussionAction,{visible:true});
    check(await discussion.$eval(openDiscussionAction,n=>n.textContent==='开启话题讨论'),
      '主聊天操作明确写「开启话题讨论」');
    await discussion.click(openDiscussionAction);
    await discussion.waitForSelector('.discussion-modal .thread-empty',{visible:true});
    check(await discussion.$eval('.modal.discussion-modal',n=>n.querySelector('#dialog-title').textContent==='话题讨论' &&
      n.querySelector('.thread-context-label').textContent==='话题原消息' &&
      n.querySelector('.thread-root').textContent.includes('今晚骑车？') &&
      n.querySelector('label[for=thread-input]').textContent==='发到这个话题'), '讨论窗口区分原消息、讨论区和发送范围');
    await discussion.keyboard.press('Escape');
    await discussion.type('#composer-input','留在主聊天的草稿');
    await discussion.waitForFunction(async room=>{
      const res=await fetch('/api/rooms/'+room+'/draft',{headers:{Authorization:'Bearer '+localStorage.getItem('tide.token')}});
      return (await res.json()).draft?.body==='留在主聊天的草稿';
    },{},lobby);
    // 开启过空话题后，再让另一个账号发一条，实际收到两个 WebSocket 事件。
    const threaded = (await longAuthor.post(api(lobby)+'/messages',{body:'走海边那条路',threadRoot:start.id,replyTo:start.id})).body.message;
    await discussion.waitForSelector(discussionSel+' .discussion-unread',{visible:true});
    check(await discussion.$eval(discussionSel, n=>{
      const msg=n.closest('article'), b=msg.querySelector('.msg-body').getBoundingClientRect(), r=n.getBoundingClientRect();
      return !n.closest('.msg-body') && r.top>=b.bottom && n.textContent.includes('查看讨论 · 1 条') &&
        n.textContent.includes('1 未读');
    }), '话题入口在气泡下方，一次实时发言只计一条，并显示未读');
    check(await discussion.$eval('#m'+threaded.id,n=>!n.querySelector('.reply-quote') &&
      n.querySelector('.discussion-entry').textContent.includes('来自话题讨论')), '串内消息在时间线上标出归属，不再重复显示根引用');
    await discussion.reload();
    await discussion.waitForSelector(discussionSel+' .discussion-unread',{visible:true});
    check(await discussion.$eval(discussionSel+' .discussion-unread',n=>n.textContent==='1 未读'), '重新打开会话时从服务端恢复话题未读');
    await discussion.focus(discussionSel);
    await discussion.keyboard.press('Enter');
    await discussion.waitForSelector('.discussion-modal .thread-list .thread-item');
    await discussion.waitForSelector(discussionSel+' .discussion-unread',{hidden:true});
    check(await discussion.$eval('.modal.discussion-modal .thread-list',n=>n.textContent.includes('走海边那条路') &&
      !n.textContent.includes('普通引用')), '打开讨论即清未读，只显示串内发言');
    await discussion.type('#thread-input','那就沿海骑');
    await discussion.click('.modal.discussion-modal .modal-foot button');
    await discussion.waitForFunction(()=>[...document.querySelectorAll('.discussion-modal .thread-list .thread-item')]
      .filter(n=>n.textContent.includes('那就沿海骑')).length===1);
    check(await discussion.$$eval('.discussion-modal .thread-list .thread-item',ns=>ns.length===2) &&
      (await account.get(api(lobby)+'/draft')).body.draft?.body==='留在主聊天的草稿',
      '讨论发送不重复显示，也不清掉服务端的主聊天草稿');
    await discussion.keyboard.press('Escape');
    check(await discussion.$eval(discussionSel,n=>document.activeElement===n && n.textContent.includes('查看讨论 · 2 条')),
      '关闭讨论后焦点回到入口，实时次数正确');

    const longThreadRoom = random;
    const longRoot = (await account.post(api(longThreadRoom)+'/messages',{body:'长话题历史'})).body.message;
    const historyReplies = [];
    for (let i=1;i<=45;i++) {
      const res = await longAuthor.post(api(longThreadRoom)+'/messages',
        {body:'历史讨论 '+i,threadRoot:longRoot.id,replyTo:longRoot.id});
      assert.equal(res.status,201);
      historyReplies.push(res.body.message);
    }
    const history = await browser.newPage();
    history.setDefaultTimeout(8000);
    history.on('pageerror',error=>errors.push(String(error)));
    await history.setViewport({width:1100,height:680,deviceScaleFactor:1});
    await history.evaluateOnNewDocument(token=>localStorage.setItem('tide.token',token),account.token);
    await history.goto(base+'/#/room/'+longThreadRoom);
    const threadItem = id => '.thread-item[data-thread-message-id="'+id+'"]';
    // 根消息可能早于主时间线的 40 条历史：从同一话题的最新回复进入。
    const latestTimeline = '#m'+historyReplies.at(-1).id+' .discussion-entry';
    await history.waitForSelector(latestTimeline,{visible:true});
    await history.click(latestTimeline);
    await history.waitForSelector(threadItem(historyReplies.at(-1).id));
    const threadList = '.discussion-modal .thread-list';
    check(await history.$eval(threadList,n=>n.children.length===40 &&
      n.firstElementChild.textContent.includes('历史讨论 6') && n.scrollHeight-n.scrollTop-n.clientHeight<3),
      '45 条长话题默认打开最后 40 条并滚到最新');
    const firstShown = threadItem(historyReplies[5].id);
    await history.$eval(threadList,n=>{n.scrollTop=0;});
    const relativeTop = () => history.$eval(firstShown,n=>n.getBoundingClientRect().top-n.parentElement.getBoundingClientRect().top);
    const beforeTop = await relativeTop();
    await history.click('.discussion-modal .thread-history-button:not([hidden])');
    await history.waitForSelector(threadItem(historyReplies[0].id));
    check(Math.abs(await relativeTop()-beforeTop)<3 && await history.$eval(threadList,n=>
      n.children.length===45 && new Set([...n.children].map(x=>x.dataset.threadMessageId)).size===45),
      '向前加载补齐五条且没有重复，保留原阅读位置');
    const newer = (await longAuthor.post(api(longThreadRoom)+'/messages',
      {body:'看旧历史时来了一条',threadRoot:longRoot.id,replyTo:longRoot.id})).body.message;
    await history.waitForSelector(threadItem(newer.id));
    check(Math.abs(await relativeTop()-beforeTop)<3, '查看旧讨论时实时消息不抢滚动位置');
    const jump = '.discussion-modal .thread-history-button:not([hidden])';
    await history.waitForSelector(jump,{visible:true});
    await history.click(jump);
    check(await history.$eval(threadList,n=>n.scrollHeight-n.scrollTop-n.clientHeight<3), '可从旧历史跳回最新讨论');
    await history.close();

    assert.equal((await account.patch('/api/me',{theme:'dark'})).status,200);
    const touch = await browser.newPage();
    touch.setDefaultTimeout(8000);
    touch.on('pageerror',error=>errors.push(String(error)));
    await touch.setViewport({width:320,height:720,isMobile:true,hasTouch:true,deviceScaleFactor:1});
    await touch.evaluateOnNewDocument(token=>{
      localStorage.setItem('tide.token',token);
      const vv = new EventTarget();
      Object.assign(vv,{height:720,offsetTop:0,scale:1});
      Object.defineProperty(window,'visualViewport',{configurable:true,value:vv});
    },account.token);
    await touch.goto(base+'/#/room/'+lobby);
    await touch.waitForSelector(discussionSel,{visible:true});
    check(await touch.$eval(discussionSel,n=>{
      const r=n.getBoundingClientRect();
      return r.height>=44 && r.left>=0 && r.right<=innerWidth &&
        document.documentElement.dataset.theme==='dark';
    }), '320px 深色触屏话题入口不溢出，点击区至少 44px');
    await touch.$eval(discussionSel,n=>n.scrollIntoView({block:'center',behavior:'instant'}));
    await touch.waitForFunction(sel=>{
      const b=document.querySelector(sel), r=b.getBoundingClientRect();
      return Math.abs(document.querySelector('.main').getBoundingClientRect().left)<.5 &&
        document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('button')===b;
    },{},discussionSel);
    await touch.tap(discussionSel);
    await touch.waitForSelector('.modal.discussion-modal #thread-input',{visible:true});
    await touch.waitForFunction(()=>document.activeElement?.matches('.discussion-modal .modal-close'));
    check(await touch.$eval('.modal.discussion-modal',n=>{
      const r=n.getBoundingClientRect(), body=n.querySelector('.modal-body');
      return r.left>=0 && r.right<=innerWidth && body.scrollWidth<=body.clientWidth+1;
    }), '320px 深色话题窗口能打开且没有横向滚动');
    await touch.tap('#thread-input');
    await touch.type('#thread-input','dark mobile draft');
    await touch.keyboard.press('Enter');
    await touch.type('#thread-input','second line');
    await touch.evaluate(() => {
      Object.assign(window.visualViewport,{height:260,offsetTop:24});
      window.visualViewport.dispatchEvent(new Event('resize'));
    });
    await touch.waitForFunction(()=>{
      const modal=document.querySelector('.modal.discussion-modal');
      return document.documentElement.classList.contains('tide-keyboard') && modal &&
        [modal,modal.parentElement].every(n=>n.getAnimations().every(a=>a.playState!=='running'));
    });
    const keyboardLayout = await touch.$eval('.modal.discussion-modal',n=>{
      const r=n.getBoundingClientRect(), input=n.querySelector('#thread-input'), send=n.querySelector('.modal-foot button');
      const button=send.getBoundingClientRect(), ir=input.getBoundingClientRect();
      const body=n.querySelector('.modal-body'), style=getComputedStyle(body);
      return { inViewport:r.top>=23.5 && r.bottom<=284.5,
        visibleSend:button.height>=44 && button.bottom<=284.5 && ir.right<=button.left,
        textRetained:document.activeElement===input && input.value==='dark mobile draft\nsecond line',
        scrollable:style.overflowY==='auto' && body.scrollHeight>=body.clientHeight };
    });
    assert.deepEqual(keyboardLayout,{ inViewport:true,visibleSend:true,textRetained:true,scrollable:true });
    check(true,'深色触屏话题的输入框和发送按钮留在键盘上方，历史可独立滚动且回车只换行');
    if (process.env.TIDE_MOBILE_PREVIEW) await touch.screenshot({path:'/tmp/tide-mobile-discussion.png'});
    await touch.evaluate(() => {
      Object.assign(window.visualViewport,{height:720,offsetTop:0});
      window.visualViewport.dispatchEvent(new Event('resize'));
    });
    await touch.waitForFunction(()=>!document.documentElement.classList.contains('tide-keyboard'));
    check(await touch.$eval('#thread-input',n=>n.value==='dark mobile draft\nsecond line'),
      '收键盘不会清掉话题草稿');
    await touch.$eval('#thread-input',n=>{n.value='';n.dispatchEvent(new Event('input',{bubbles:true}));});
    await touch.close();

    const otherRoot = (await longAuthor.post(api(lobby)+'/messages',{body:'另一个话题'})).body.message;
    await longAuthor.post(api(lobby)+'/messages',{body:'另一个话题的第一条',threadRoot:otherRoot.id,replyTo:otherRoot.id});
    const olderDiscussion = '#m'+otherRoot.id+' .discussion-entry';
    const composeThread = '.modal.discussion-modal #thread-input';
    const sendThread = '.modal.discussion-modal .modal-foot button';
    const startDraft = '先写一半的讨论';
    const newDraft = '发送期间写的新内容';
    async function reopen(sel) {
      await discussion.waitForSelector(sel,{visible:true});
      await discussion.$eval(sel,n=>n.scrollIntoView({behavior:'instant',block:'center'}));
      await discussion.click(sel);
      await discussion.waitForSelector(composeThread,{visible:true});
    }
    async function closeDiscussion() {
      await discussion.keyboard.press('Escape');
      await discussion.waitForSelector(composeThread,{hidden:true});
    }
    const draftValue = ()=>discussion.$eval(composeThread,n=>n.value);
    await reopen(discussionSel);
    await discussion.type(composeThread,startDraft);
    await closeDiscussion();
    await reopen(olderDiscussion);
    check(await draftValue()==='', '一个话题的草稿不会出现在另一个话题');
    await closeDiscussion();
    await reopen(discussionSel);
    check(await draftValue()===startDraft, '关闭再开同一话题能继续写');
    await discussion.reload();
    await reopen(discussionSel);
    check(await draftValue()===startDraft, '刷新同一标签页后仍能恢复话题草稿');
    await discussion.evaluate(()=>{
      const originalFetch=window.fetch.bind(window);
      window.fetch=(url,options)=>{
        if (options?.method==='POST' && /\/api\/rooms\/\d+\/messages$/.test(String(url)) &&
            JSON.parse(options.body).threadRoot) {
          window.fetch=originalFetch;
          return Promise.resolve(new Response(JSON.stringify({error:{code:'test_failure',message:'模拟话题发送失败'}}),
            {status:503,headers:{'Content-Type':'application/json'}}));
        }
        return originalFetch(url,options);
      };
    });
    await discussion.click(sendThread);
    await discussion.waitForFunction(()=>document.body.textContent.includes('模拟话题发送失败'));
    await closeDiscussion();
    await reopen(discussionSel);
    check(await draftValue()===startDraft, '发送失败、关窗重开后仍保留原草稿');
    await discussion.evaluate(()=>{
      const originalFetch=window.fetch.bind(window);
      window.fetch=(url,options)=>{
        if (options?.method==='POST' && /\/api\/rooms\/\d+\/messages$/.test(String(url)) &&
            JSON.parse(options.body).threadRoot) {
          window.fetch=originalFetch;
          return new Promise(resolve=>{window.finishTopicSend=()=>resolve(originalFetch(url,options));});
        }
        return originalFetch(url,options);
      };
    });
    await discussion.click(sendThread);
    await discussion.waitForFunction(()=>typeof window.finishTopicSend==='function');
    await closeDiscussion();
    await reopen(discussionSel);
    check(await discussion.$eval(sendThread,n=>n.disabled && n.textContent==='发送中…'), '重开时保留发送中状态，避免重复提交');
    await discussion.$eval(composeThread,(n,text)=>{n.value=text;n.dispatchEvent(new Event('input',{bubbles:true}));},newDraft);
    await discussion.evaluate(()=>{window.finishTopicSend();});
    await discussion.waitForFunction(sel=>!document.querySelector(sel).disabled,{},sendThread);
    check(await draftValue()===newDraft &&
      (await account.get('/api/messages/'+start.id+'/thread')).body.messages.filter(x=>x.body===startDraft).length===1,
      '收到旧消息确认只算一次，不清空等待时写的新草稿');
    await discussion.click(sendThread);
    await discussion.waitForFunction(sel=>document.querySelector(sel).value==='',{},composeThread);
    await closeDiscussion();
    await reopen(discussionSel);
    check(await draftValue()==='', '确认发送后，再打开不复活已发送草稿');

    const abandoned = '话题关闭前还没发出的文字';
    await discussion.type(composeThread,abandoned);
    await discussion.evaluate(()=>{
      Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
        writeText:async text=>{
          if (window.rejectTopicCopy) throw Error('模拟剪贴板权限拒绝');
          window.lastTopicCopy=text;
        },
      }});
    });
    assert.equal((await longAuthor.del('/api/messages/'+start.id)).status,200);
    const closedTopic = '.modal.discussion-modal .discussion-ended';
    await discussion.waitForSelector(closedTopic,{visible:true});
    const closedEntry = '#m'+threaded.id+' .discussion-entry';
    check(await discussion.$eval('.modal.discussion-modal',n=>
      !n.textContent.includes('今晚骑车？') && n.querySelector('.thread-list').textContent.includes('走海边那条路') &&
      n.querySelector('.discussion-compose').hidden && n.querySelector('.modal-foot').hidden),
      '原消息被撤回时马上移除原文，已加载的讨论仍可读，发送按钮消失');
    await discussion.click(closedTopic+' button');
    check(await discussion.evaluate(()=>window.lastTopicCopy)===abandoned, '原消息撤回后仍可以复制自己的未发送文字');
    await discussion.evaluate(()=>{window.rejectTopicCopy=true;});
    await discussion.click(closedTopic+' button');
    await discussion.waitForSelector('.discussion-copy-fallback',{visible:true});
    check(await discussion.$eval('.discussion-copy-fallback',(n,value)=>n.readOnly && n.value===value &&
      n.selectionEnd===value.length && document.activeElement===n,abandoned), '剪贴板权限拒绝时，仍能手动选中并复制未发送文字');
    await closeDiscussion();
    check(await discussion.$eval(closedEntry,n=>n.disabled && n.textContent.includes('话题原消息已不可用')),
      '时间线原有讨论入口实时变为不可用提示');
    await discussion.reload();
    await discussion.waitForSelector(closedEntry,{visible:true});
    check(await discussion.$eval(closedEntry,n=>n.disabled && n.textContent.includes('话题原消息已不可用')),
      '刷新后仍会识别原消息已不可用');

    const countRoot = (await longAuthor.post(api(lobby)+'/messages',{body:'测试话题计数撤回'})).body.message;
    const replyToCount = async body=>(await longAuthor.post(api(lobby)+'/messages',{
      body,threadRoot:countRoot.id,replyTo:countRoot.id,
    })).body.message;
    const readReply = await replyToCount('已读的回复');
    const rootEntry = '#m'+countRoot.id+' .discussion-entry';
    await Promise.all([discussion.waitForResponse(r=>r.url().endsWith('/api/messages/'+countRoot.id+'/thread/read') && r.ok()),
      reopen(rootEntry)]);
    await closeDiscussion();
    const removedUnread = await replyToCount('即将被撤回的未读回复');
    const keptUnread = await replyToCount('另一条新回复');
    await discussion.waitForFunction(sel=>document.querySelector(sel)?.textContent.includes('2 未读'),{},rootEntry);
    assert.equal((await longAuthor.del('/api/messages/'+removedUnread.id)).status,200);
    await discussion.waitForFunction(sel=>{
      const text=document.querySelector(sel)?.textContent || '';
      return text.includes('查看讨论 · 2 条') && text.includes('1 未读');
    },{},rootEntry);
    check(true,'撤回未读回复后，主时间线实时同步减一条讨论及一条未读');
    await discussion.reload();
    await discussion.waitForSelector(rootEntry+' .discussion-unread',{visible:true});
    check(await discussion.$eval(rootEntry,n=>n.textContent.includes('查看讨论 · 2 条') &&
      n.textContent.includes('1 未读')), '刷新后讨论条数和未读仍一致');
    await reopen(rootEntry);
    check(await discussion.$eval('.discussion-modal .thread-list',n=>n.children.length===2 &&
      !n.textContent.includes('即将被撤回的未读回复')), '打开讨论不再出现已撤回回复');
    await discussion.type(composeThread,'我在写的草稿');
    assert.equal((await longAuthor.del('/api/messages/'+keptUnread.id)).status,200);
    await discussion.waitForFunction(()=>document.querySelectorAll('.discussion-modal .thread-list .thread-item').length===1);
    check(await draftValue()==='我在写的草稿' &&
      await discussion.$eval('.discussion-modal .thread-list',n=>n.textContent.includes('已读的回复')),
      '打开的讨论移除被撤回回复，保留自己的草稿和未撤回回复');
    assert.equal((await longAuthor.del('/api/messages/'+readReply.id)).status,200);
    await discussion.waitForSelector('.discussion-modal .thread-empty',{visible:true});
    await discussion.waitForSelector(rootEntry,{hidden:true});
    check(true,'撤回最后一条时，讨论空态和主时间线入口同步更新');
    await closeDiscussion();

    const syncRoot = (await longAuthor.post(api(lobby)+'/messages',{body:'断线重连讨论'})).body.message;
    async function addSyncReply(body) {
      const r = await longAuthor.post(api(lobby)+'/messages',{body,threadRoot:syncRoot.id,replyTo:syncRoot.id});
      assert.equal(r.status,201);
      return r.body.message;
    }
    const visibleBeforeOffline = await addSyncReply('在线时已看到的旧回复');
    const syncSelector = '#m'+syncRoot.id+' .discussion-entry';
    await reopen(syncSelector);
    const offlineDraft = '断线时留着的草稿';
    await discussion.type(composeThread,offlineDraft);
    await discussion.setOfflineMode(true);
    await discussion.waitForSelector('.discussion-modal .discussion-recovery',{visible:true});
    check(await discussion.$eval(sendThread,n=>n.disabled) && await draftValue()===offlineDraft,
      '断线期间暂不发送讨论，但仍保留已写草稿');
    assert.equal((await longAuthor.del('/api/messages/'+visibleBeforeOffline.id)).status,200);
    const missingReplies = [];
    for (let i=1; i<=42; i++) missingReplies.push(await addSyncReply('离线时的新讨论 '+i));
    await discussion.setOfflineMode(false);
    await discussion.waitForFunction((first,last)=>{
      const n=document.querySelector('.discussion-modal .thread-list');
      return n?.children.length===42 && Number(n.firstElementChild?.dataset.threadMessageId)===first &&
        Number(n.lastElementChild?.dataset.threadMessageId)===last;
    }, {timeout:16000}, missingReplies[0].id, missingReplies.at(-1).id);
    await discussion.waitForSelector('.discussion-modal .discussion-recovery',{hidden:true});
    check(await discussion.$eval('.discussion-modal .thread-list',n=>
      !n.textContent.includes('在线时已看到的旧回复') && new Set([...n.children].map(x=>x.dataset.threadMessageId)).size===42) &&
      await draftValue()===offlineDraft, '重连会移除离线期间撤回的回复，分页补齐 42 条消息，不丢草稿');
    check(await discussion.$eval(syncSelector,n=>n.textContent.includes('查看讨论 · 42 条')),
      '重连校正时间线的讨论计数');
    await discussion.setOfflineMode(true);
    await discussion.waitForSelector('.discussion-modal .discussion-recovery',{visible:true});
    assert.equal((await longAuthor.del('/api/messages/'+syncRoot.id)).status,200);
    await discussion.setOfflineMode(false);
    await discussion.waitForSelector('.discussion-modal .discussion-ended',{visible:true,timeout:16000});
    check(await discussion.$eval('.discussion-modal',n=>n.querySelector('.discussion-compose').hidden &&
      n.querySelector('.discussion-ended button').hidden===false &&
      n.querySelector('#thread-input').value==='断线时留着的草稿'), '重连发现原消息撤回时停用发送，草稿可复制');
    await discussion.close();

    const channel = (await longAuthor.post('/api/rooms',{name:'只读讨论测试',kind:'channel'})).body.room;
    assert.equal((await account.post(api(channel.id)+'/join',{})).status,200);
    const announcement = (await longAuthor.post(api(channel.id)+'/messages',{body:'频道公告'})).body.message;
    const rootWithoutThread = (await longAuthor.post(api(channel.id)+'/messages',{body:'没有讨论的频道公告'})).body.message;
    assert.equal((await longAuthor.post(api(channel.id)+'/messages',{
      body:'房主的讨论',threadRoot:announcement.id,replyTo:announcement.id,
    })).status,201);
    const channelEntry = '#m'+announcement.id+' .discussion-entry';
    const connectChannel = async (width, withTouch=false) => {
      const w = await browser.newPage();
      w.setDefaultTimeout(8000);
      w.on('pageerror',err=>errors.push(String(err)));
      await w.setViewport({width,height:720,isMobile:withTouch,hasTouch:withTouch,deviceScaleFactor:1});
      await w.evaluateOnNewDocument(token=>localStorage.setItem('tide.token',token),account.token);
      await w.goto(base+'/#/room/'+channel.id);
      await w.waitForSelector(channelEntry,{visible:true});
      await w.waitForSelector('#messages:not([aria-busy])');
      return w;
    };
    const subscriber = await connectChannel(1100);
    const noTopicRow = '#m'+rootWithoutThread.id;
    await subscriber.hover(noTopicRow+' .msg-text');
    await subscriber.waitForFunction(sel=>Number(getComputedStyle(document.querySelector(sel+' .msg-actions')).opacity)>.95,{},noTopicRow);
    await subscriber.click(noTopicRow+' .msg-more-action');
    await subscriber.waitForSelector('.action-sheet');
    check(!(await subscriber.$('.action-sheet [data-message-action="thread"]')), '只读订阅者的无讨论消息不显示开启讨论操作');
    await subscriber.keyboard.press('Escape');
    await subscriber.click(channelEntry);
    const ro = '.modal.discussion-modal .discussion-readonly';
    const ti = '#thread-input';
    await subscriber.waitForSelector(ro,{visible:true});
    await subscriber.waitForFunction(()=>document.activeElement?.matches('.discussion-modal .modal-close'));
    check(await subscriber.$eval('.modal.discussion-modal',n=>n.querySelector('.thread-list').textContent.includes('房主的讨论') &&
      n.querySelector('.discussion-compose').hidden && n.querySelector('.modal-foot').hidden),
      '桌面只读频道可读话题，但没有输入框或发送按钮，键盘焦点留在弹窗');
    const channelTouch = await connectChannel(320,true);
    await channelTouch.$eval(channelEntry,n=>n.scrollIntoView({behavior:'instant',block:'center'}));
    const stablePoint = await channelTouch.waitForFunction(async sel=>{
      const n=document.querySelector(sel), pane=document.querySelector('.main');
      if (!n || Math.abs(pane.getBoundingClientRect().left)>.5) return false;
      const point=()=>{const r=n.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};};
      const first=point();
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const second=point();
      return Math.hypot(first.x-second.x,first.y-second.y)<.5 &&
        document.elementFromPoint(second.x,second.y)?.closest('button')===n && second;
    },{},channelEntry);
    const spot = await stablePoint.jsonValue();
    await channelTouch.touchscreen.tap(spot.x,spot.y);
    await channelTouch.waitForSelector(ro,{visible:true});
    check(await channelTouch.$eval('.modal.discussion-modal',n=>n.querySelector('.discussion-compose').hidden &&
      n.querySelector('.discussion-readonly').getBoundingClientRect().right <= innerWidth &&
      n.querySelector('.thread-list').textContent.includes('房主的讨论')), '320px 触屏能阅读只读讨论，不弹输入键盘');
    await channelTouch.close();
    const changeRole = role => longAuthor.post(api(channel.id)+'/members/'+account.user.id+'/role',{role});
    assert.equal((await changeRole('moderator')).status,200);
    await subscriber.waitForSelector(ti,{visible:true});
    await subscriber.type(ti,'升格后发到讨论，降格时保留');
    assert.equal((await changeRole('member')).status,200);
    await subscriber.waitForSelector(ro,{visible:true});
    check(await subscriber.$eval(ti,n=>n.value==='升格后发到讨论，降格时保留' &&
      getComputedStyle(n.closest('.discussion-compose')).display==='none'), '弹窗打开时降级立即隐藏发送，保留未发文字');
    assert.equal((await changeRole('moderator')).status,200);
    await subscriber.waitForSelector(ti,{visible:true});
    await subscriber.click('.modal.discussion-modal .modal-foot button');
    await subscriber.waitForFunction(()=>document.querySelector('.discussion-modal .thread-list').textContent.includes('升格后发到讨论，降格时保留'));
    check(true,'重新获得频道管理员权限后可在同一弹窗发送');
    await subscriber.close();
    const groupPeer = new Client(base);
    await groupPeer.register('group_peer', 'tide-test-1408', '第三位群成员');
    const socialContexts = await Promise.all([0,1,2].map(()=>browser.createBrowserContext()));
    const socialPages = await Promise.all([account,longAuthor,groupPeer].map(async (client, index) => {
      const p = await socialContexts[index].newPage();
      p.setDefaultTimeout(8000);
      p.on('pageerror', e => errors.push(String(e)));
      await p.setViewport(index===1
        ? {width:320,height:720,isMobile:true,hasTouch:true,deviceScaleFactor:1}
        : {width:1180,height:760,deviceScaleFactor:1});
      await p.evaluateOnNewDocument(token => localStorage.setItem('tide.token',token), client.token);
      await p.goto(base + '/#/room/' + lobby);
      await p.waitForSelector('#messages article.msg');
      if (index===1) {
        await p.waitForFunction(()=>Math.abs(document.querySelector('.main').getBoundingClientRect().left)<.5);
        await p.tap('#btn-back');
        await p.waitForSelector('#app:not(.in-chat)');
        await p.waitForFunction(()=>Math.abs(document.querySelector('.sidebar').getBoundingClientRect().left)<.5);
      }
      return p;
    }));
    const [creator, firstPeer, secondPeer] = socialPages;
    if (await creator.$eval('#app', n=>n.classList.contains('in-chat'))) await creator.waitForSelector('#btn-friends');
    await creator.click('#btn-open-search');
    await creator.type('.search-input-wrap input','@wide_author');
    await creator.waitForSelector('.person-result');
    await creator.keyboard.press('Enter');
    await creator.waitForSelector('.member-profile .copy-handle');
    check(await creator.$eval('.copy-handle',e=>e.textContent==='@wide_author'),'全局搜索用户名后可用回车打开陌生人名片');
    await creator.click('.member-profile .modal-close');
    await firstPeer.goto(base+'/#/@group_peer');
    await firstPeer.waitForSelector('.copy-handle');
    check(await firstPeer.$eval('.modal.member-profile',m=>m.scrollWidth<=m.clientWidth &&
      m.querySelector('.copy-handle').textContent==='@group_peer' &&
      m.querySelector('.profile-relation button').textContent==='加好友'),'手机名片链接精确定位账号，可直接加好友');
    await firstPeer.tap('.member-profile .modal-close');
    await creator.click('#btn-friends');
    for (const [username, id] of [['wide_author',longAuthor.user.id],['group_peer',groupPeer.user.id]]) {
      await creator.$eval('.friend-search input',(n,v)=>{n.value=v;n.dispatchEvent(new Event('input',{bubbles:true}));},username);
      await creator.click('.friend-search button');
      const button = `.friends-modal [aria-label="搜索结果"] [data-contact-id="${id}"] .btn.primary`;
      await creator.waitForSelector(button,{visible:true});
      await creator.click(button);
      await creator.waitForSelector(`.friends-modal [aria-label="发出的申请"] [data-contact-id="${id}"][data-contact-status="outgoing"]`);
    }
    check(true,'在好友面板搜索并发起申请，两条待同意状态都可见');
    for (const [p,touching] of [[firstPeer,true],[secondPeer,false]]) {
      await p.waitForSelector('#friend-pending-count:not([hidden])',{visible:true});
      if(touching) await p.tap('#btn-friends'); else await p.click('#btn-friends');
      const incoming=`.friends-modal [aria-label="收到的申请"] [data-contact-id="${account.user.id}"] .btn.primary`;
      await p.waitForSelector(incoming,{visible:true});
      if(touching) await p.tap(incoming); else await p.click(incoming);
      await p.waitForSelector(`.friends-modal [aria-label="我的好友"] [data-contact-id="${account.user.id}"]`);
      if(touching) check(await p.$eval('.modal.friends-modal',n=>{
        const body=n.querySelector('.modal-body'), button=n.querySelector('.contact-actions button');
        return body.scrollWidth<=body.clientWidth+1 && button.getBoundingClientRect().height>=44;
      }),'320px 好友面板不横向溢出，按钮触控区至少 44px');
      await p.keyboard.press('Escape');
    }
    check(await creator.$$eval('.friends-modal [aria-label="我的好友"] .contact-row',n=>n.length===2),
      '两位好友同意后，发起方无需刷新即可看到好友');
    await creator.click('.friends-modal .modal-foot button');
    await creator.waitForSelector('.group-create-modal input[type=checkbox]',{visible:true});
    await creator.type('#group-name','三人私密群');
    const invite = '.group-create-modal input[type=checkbox]';
    const groupCreate = '.group-create-modal .modal-foot button';
    await creator.click(invite);
    check(await creator.$eval(groupCreate,n=>n.disabled),'只选一位好友时不会误建群');
    const boxes = await creator.$$(invite);
    await boxes[1].click();
    await creator.click(groupCreate);
    await creator.waitForFunction(()=>document.querySelector('#room-name')?.textContent==='三人私密群');
    const groupId=await creator.evaluate(()=>Number(location.hash.match(/room\/(\d+)/)[1]));
    const groupRow=`#room-list [data-room-id="${groupId}"]`;
    await Promise.all([firstPeer.waitForSelector(groupRow),secondPeer.waitForSelector(groupRow)]);
    check(await firstPeer.$eval(groupRow,n=>n.querySelector('.channel-tag')?.textContent==='群聊'),
      '选两位好友创建私密群，两端会话列表即时出现群聊');
    await creator.type('#composer-input','群聊连通测试');
    await creator.click('#btn-send');
    await firstPeer.waitForSelector(groupRow+' .badge');
    check(await firstPeer.$$eval('.primary-nav button',buttons=>buttons.filter(b=>b.offsetWidth).map(b=>b.textContent.trim().slice(0,2)).join('/')==='消息/通讯/发现/我的'),
      '手机底栏保留四个主入口');
    const swipeClient=await firstPeer.createCDPSession();
    const {x,y}=await firstPeer.$eval(groupRow,row=>{
      row.scrollIntoView({block:'center'});
      const r=row.getBoundingClientRect();
      return {x:r.right-20,y:r.top+r.height/2};
    });
    for (const [type,dx] of [['touchStart',0],['touchMove',80],['touchEnd',80]]) {
      await swipeClient.send('Input.dispatchTouchEvent',{type,touchPoints:type==='touchEnd'?[]:[{x:x-dx,y}]});
    }
    await firstPeer.waitForSelector('.inbox-actions');
    await firstPeer.click('.inbox-actions .menu-row');
    await firstPeer.waitForSelector(groupRow+'.inbox-pinned');
    check(await firstPeer.$eval(groupRow,row=>!row.previousElementSibling),'触屏左滑可把群聊置顶');
    const manageGroup=async n=>{
      await secondPeer.click(groupRow,{button:'right'});
      const sel='.inbox-actions .menu-row:nth-child('+n+')';
      await secondPeer.waitForSelector(sel);
      await secondPeer.click(sel);
      await secondPeer.waitForSelector('.inbox-actions',{hidden:true});
    };
    await manageGroup(2);
    await secondPeer.waitForSelector('#archive-entry',{visible:true});
    check(!await secondPeer.$(groupRow) && !!await firstPeer.$(groupRow),'右键收起只改变本人列表');
    await secondPeer.reload();
    await secondPeer.waitForSelector('#archive-entry',{visible:true});
    await secondPeer.click('#archive-entry');
    await secondPeer.waitForSelector(groupRow);
    await manageGroup(2);
    await secondPeer.waitForSelector('#archive-entry',{hidden:true});
    check(!!await secondPeer.$(groupRow),'刷新后仍能从已收起找回群聊');
    await firstPeer.bringToFront();
    await firstPeer.waitForSelector(groupRow+" .badge",{visible:true});
    await firstPeer.tap(groupRow);
    await firstPeer.waitForSelector("#app.in-chat");
    await firstPeer.waitForFunction(()=>document.querySelector('#messages')?.textContent.includes('群聊连通测试'));
    check(true,'好友在进入新群前就收到未读提醒，进入后能读到消息');
    await creator.type('#composer-input',base+'/#/@group_peer');
    await creator.click('#btn-send');
    await firstPeer.waitForSelector('.message-card');
    await firstPeer.tap('.message-card');
    await firstPeer.waitForSelector('.copy-handle');
    check(await firstPeer.$eval('.copy-handle',el=>el.textContent==='@group_peer'),'群聊中发送本站链接后可点开对应名片');
    const inviteIssued = await account.post(api(groupId)+'/invites');
    assert.equal(inviteIssued.status,201);
    const groupInvite = inviteIssued.body.code;
    await creator.setViewport({width:320,height:750,hasTouch:true,isMobile:true});
    await creator.bringToFront();
    await creator.goto(base+'/#/room/'+groupId);
    const tapStable = async selector => {
      const handle = await creator.waitForFunction(async sel => {
        const el=document.querySelector(sel);
        if (!el || el.disabled || !el.clientHeight) return false;
        const r=el.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2;
        if (!el.contains(document.elementFromPoint(x,y))) return false;
        await new Promise(requestAnimationFrame);
        const n=el.getBoundingClientRect();
        return Math.abs(n.x-r.x)<.5 && Math.abs(n.y-r.y)<.5 &&
          el.contains(document.elementFromPoint(x,y)) ? {x,y} : false;
      },{}, selector);
      const {x,y}=await handle.jsonValue();
      await handle.dispose();
      await creator.touchscreen.tap(x,y);
    };
    await creator.waitForFunction(()=>document.querySelector('#room-identity')?.title==='群聊资料' &&
      !document.querySelector('#messages').hasAttribute('aria-busy'));
    await tapStable('#app.in-chat #room-name');
    await tapStable('.modal.group-info .group-admin-entry');
    const adminPanel = '.modal.group-admin-modal';
    const adminTarget = adminPanel+' [data-group-admin-for="'+groupPeer.user.id+'"]';
    await creator.waitForSelector(adminTarget,{visible:true});
    check(await creator.$eval(adminPanel,async n=>{
      await Promise.all(n.getAnimations().map(a=>a.finished.catch(()=>{})));
      return n.querySelector('.group-admin-toggle').getBoundingClientRect().height>=44 &&
        n.querySelector('.modal-body').scrollWidth<=n.querySelector('.modal-body').clientWidth+1;
    }),
      '320px 群主可直接打开群管理员面板，按钮与内容不溢出');
    await creator.type(adminPanel+' input[type=search]','group_peer');
    await creator.waitForFunction(sel=>document.querySelectorAll(sel).length===1,{},adminPanel+' .group-admin-toggle');
    await creator.$eval(adminTarget,n=>n.scrollIntoView({block:'center',behavior:'instant'}));
    creator.once('dialog',d=>void d.accept());
    await tapStable(adminTarget);
    await creator.waitForFunction(sel=>document.querySelector(sel)?.textContent==='移除管理员',{},adminTarget);
    await secondPeer.goto(base+'/#/room/'+groupId);
    await secondPeer.waitForFunction(()=>document.querySelector('#room-identity')?.title==='群聊资料' &&
      !document.querySelector('#messages').hasAttribute('aria-busy'));
    await secondPeer.click('#room-identity');
    const peerInvite = '.modal.group-info .group-invite-links .menu-row:not(.group-admin-entry)';
    await secondPeer.waitForSelector(peerInvite,{visible:true});
    check(!await secondPeer.$('.group-admin-entry'),'群管理员可管理链接，但看不到群主任免入口');
    await secondPeer.click(peerInvite);
    await secondPeer.waitForSelector('.modal.invite-manager-modal',{visible:true});
    await creator.bringToFront();
    creator.once('dialog',d=>void d.accept());
    await tapStable(adminTarget);
    await creator.waitForFunction(sel=>document.querySelector(sel)?.textContent==='设为管理员',{},adminTarget);
    await secondPeer.waitForSelector('.modal.invite-manager-modal',{hidden:true});
    check((await groupPeer.get(api(groupId))).body.room.myRole==='member','撤销后对方保留群成员身份，打开的邀请管理实时关闭');
    await tapStable(adminPanel+' .modal-foot button');
    await tapStable('.modal.group-info .group-invite-links .menu-row:not(.group-admin-entry)');
    const managerModal = '.modal.invite-manager-modal';
    const managerRow = managerModal+' .invite-manager-row';
    await creator.waitForSelector(managerRow,{visible:true});
    check(await creator.$eval(managerRow,(row,code)=>row.textContent.includes(code) &&
      row.scrollWidth<=row.clientWidth+1 && row.querySelector('.invite-revoke').getBoundingClientRect().height>=44,groupInvite),
      '320px 群主能找回旧链接，按钮好点、地址不溢出');
    await tapStable(managerModal+' .invite-create');
    await creator.waitForFunction(sel=>document.querySelectorAll(sel).length===2,{},managerRow);
    const revokeableCode = await creator.$eval(managerRow+' .invite-manager-link',n=>n.textContent.split('/').at(-1));
    assert.notEqual(revokeableCode,groupInvite);
    creator.once('dialog',d=>void d.dismiss());
    await tapStable(managerRow+' .invite-revoke');
    await creator.waitForFunction(sel=>!document.querySelector(sel+' .invite-revoke').disabled,{},managerRow);
    check((await account.get('/api/invites/'+revokeableCode)).status===200,'取消停用时原链接继续有效');
    creator.once('dialog',d=>void d.accept());
    await tapStable(managerRow+' .invite-revoke');
    await creator.waitForFunction((sel,code)=>[...document.querySelectorAll(sel)].every(n=>!n.textContent.includes(code)),{},managerRow,revokeableCode);
    check((await account.get('/api/invites/'+revokeableCode)).body.error.code==='revoked','确认停用后立即不能再使用该链接');
    await Promise.all(socialContexts.map(context=>context.close()));
    const demoChannel = (await longAuthor.post('/api/rooms',{name:'街角电台预览',description:'每天一条公告',kind:'channel'})).body.room;
    const promo = (await longAuthor.post(api(demoChannel.id)+'/messages',{body:'周五活动预告'})).body.message;
    await longAuthor.post(api(demoChannel.id)+'/messages',{body:'仅属于这条公告的讨论',threadRoot:promo.id,replyTo:promo.id});
    const discoveryContext = await browser.createBrowserContext();
    const explorer = await discoveryContext.newPage();
    explorer.setDefaultTimeout(8000);
    explorer.on('pageerror',e=>errors.push(String(e)));
    await explorer.setViewport({width:320,height:720,isMobile:true,hasTouch:true,deviceScaleFactor:1});
    await explorer.evaluateOnNewDocument(token=>localStorage.setItem('tide.token',token),account.token);
    await explorer.goto(base+'/#/room/'+lobby);
    await explorer.waitForSelector('#app.in-chat');
    await explorer.waitForFunction(()=>Math.abs(document.querySelector('.main').getBoundingClientRect().left)<.5);
    await explorer.tap('#btn-back');
    await explorer.waitForSelector('#btn-browse-rooms',{visible:true});
    await explorer.waitForFunction(()=>{
      const b=document.querySelector('#btn-browse-rooms'), r=b.getBoundingClientRect();
      return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('button')===b;
    });
    await explorer.focus('#btn-browse-rooms');
    await explorer.keyboard.press('Enter');
    const topPage = '#mobile-primary-host .mobile-primary-page';
    await explorer.waitForSelector(topPage+'.discover-modal',{visible:true});
    check(await explorer.$eval('#btn-browse-rooms',n=>n.getAttribute('aria-current')==='page' &&
      location.hash==='#/discover' && !document.querySelector('#modal-root .modal-backdrop') &&
      n.getBoundingClientRect().bottom <= window.innerHeight),
      '320px 发现是底栏内的一页，不弹窗；当前项和地址统一');
    const switchTab = async (selector, hash) => {
      await explorer.tap(selector);
      await explorer.waitForFunction((btn,path)=>location.hash===path &&
        document.querySelector(btn)?.getAttribute('aria-current')==='page' &&
        document.querySelectorAll('.primary-nav [aria-current=page]').length===1,{},selector,hash);
    };
    const discoverSearch = topPage + ' input[type=search]';
    await explorer.type(discoverSearch,'街角');
    await switchTab('#btn-settings','#/me');
    await explorer.waitForSelector(topPage+' .settings-nav',{visible:true});
    const privacy = topPage+' .settings-nav [data-group=privacy]';
    await explorer.tap(privacy);
    await explorer.waitForSelector(topPage+' .settings-shell--detail [data-group=privacy].settings-pane',{visible:true});
    check(await explorer.$eval('#btn-settings',n=>n.offsetHeight>=44 &&
      document.querySelector('#mobile-primary-host .settings-head-back.show').offsetHeight>=44),
      '我的子页及返回按钮不抢走可用底栏');
    await explorer.tap(topPage+' .settings-head-back.show');
    await switchTab('#btn-friends','#/contacts');
    await explorer.waitForSelector(topPage+'.friends-modal',{visible:true});
    check(await explorer.$eval(topPage,n=>n.querySelector('h3').textContent==='通讯录' &&
      !n.closest('.modal-backdrop') && !n.querySelector('.modal-close')),
      '通讯录全页切换，标题没有对话框的关闭按钮');
    await switchTab('#nav-messages','#/');
    await explorer.waitForSelector('#room-list [data-room-id]',{visible:true});
    await switchTab('#btn-browse-rooms','#/discover');
    check(await explorer.$eval(discoverSearch,n=>n.value==='街角'),'切去其他底栏页再回来，保留发现页搜索');
    await explorer.$eval(discoverSearch,n=>{n.value='';n.dispatchEvent(new Event('input',{bubbles:true}));});
    await explorer.waitForFunction(()=>[...document.querySelectorAll('.discover-list button.room-option')]
      .some(n=>n.textContent.includes('街角电台预览') && n.textContent.includes('预览')));
    const joinedFromDiscover = await explorer.evaluateHandle(()=>[...document.querySelectorAll('.discover-list button.room-option')]
      .find(n=>n.querySelector('strong')?.textContent==='大厅'));
    await joinedFromDiscover.asElement().tap();
    await explorer.waitForFunction(()=>document.querySelector('#app').classList.contains('in-chat') &&
      document.querySelector('#room-name')?.textContent==='大厅' &&
      Math.abs(document.querySelector('.main').getBoundingClientRect().left)<.5);
    await explorer.tap('#btn-back');
    await explorer.waitForFunction(()=>location.hash==='#/discover' &&
      !document.querySelector('#app').classList.contains('in-chat') &&
      Math.abs(document.querySelector('.sidebar').getBoundingClientRect().left)<.5);
    check(await explorer.$eval('#btn-browse-rooms',n=>n.getAttribute('aria-current')==='page'),
      '从发现进入会话后返回同一页面，不跳回消息列表');
    const channelCard = await explorer.evaluateHandle(()=>[...document.querySelectorAll('.discover-list button.room-option')]
      .find(n=>n.textContent.includes('街角电台预览')));
    await channelCard.asElement().tap();
    const preview = '.modal.channel-preview-modal';
    await explorer.waitForSelector(preview+' .channel-preview-post',{visible:true});
    check(await explorer.$eval(preview,n=>{
      const body=n.querySelector('.modal-body'), text=body.textContent;
      return body.scrollWidth<=body.clientWidth+1 && text.includes('周五活动预告') && !text.includes('仅属于这条公告的讨论');
    }), '320px 公开频道预览可读，只预览发布、不混入讨论');
    const findRoom = async () => (await account.get('/api/rooms')).body.rooms.find(r=>r.id===demoChannel.id);
    check(!(await findRoom()).joined,'预览不加入频道，不把频道加入会话');
    await explorer.tap(preview+' .modal-foot .btn.primary');
    await explorer.waitForFunction(()=>document.querySelector('#room-name')?.textContent==='街角电台预览' &&
      document.querySelector('#channel-readonly-bar .channel-notification-button')?.textContent==='通知设置');
    check((await findRoom()).joined,'主动点订阅后才加入，仍不能在只读频道发言');
    check(await explorer.$eval('#composer-input',n=>!!n.closest('[hidden]')),'订阅者的输入框保持隐藏');
    await explorer.waitForFunction(()=>{
      const b=document.querySelector('#channel-readonly-bar .channel-notification-button'), r=b?.getBoundingClientRect();
      return r?.height>=44 && document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('button')===b;
    });
    await explorer.tap('#channel-readonly-bar .channel-notification-button');
    await explorer.waitForFunction(()=>[...document.querySelectorAll('.modal .menu-row')].some(n=>n.offsetHeight && n.textContent.includes('永久静音')));
    const silent = await explorer.evaluateHandle(()=>[...document.querySelectorAll('.modal .menu-row')].find(n=>n.textContent.includes('永久静音')));
    await silent.asElement().tap();
    await explorer.waitForFunction(()=>document.querySelector('.channel-notification-button')?.textContent==='通知已静音');
    check((await findRoom()).muted,'在频道底部直接静音，服务器会保存状态');
    await explorer.tap('#btn-room-menu');
    await explorer.waitForFunction(()=>[...document.querySelectorAll('.modal .menu-row')].some(n=>n.offsetHeight && n.textContent.includes('取消订阅')));
    explorer.once('dialog', d=>void d.accept());
    const stopReading = await explorer.evaluateHandle(()=>[...document.querySelectorAll('.modal .menu-row')].find(n=>n.textContent.includes('取消订阅')));
    await stopReading.asElement().tap();
    await explorer.waitForFunction(()=>document.querySelector('#room-name')?.textContent!=='街角电台预览');
    check(!(await findRoom()).joined,'取消订阅后退出，频道会话不再出现在列表');
    await discoveryContext.close();
    const invited = new Client(base);
    await invited.register('invitee','tide-test-133','入群体验');
    const inviteContext = await browser.createBrowserContext();
    const invitee = await inviteContext.newPage();
    invitee.on('pageerror', e => errors.push(String(e)));
    await invitee.setViewport({width:320,height:750,isMobile:true,hasTouch:true});
    await invitee.goto(base+'/#/join/'+groupInvite);
    await invitee.waitForSelector('#auth-invite-hint',{visible:true});
    check(await invitee.$eval('#auth-invite-hint',n=>n.textContent.includes('确认后才会加入')),'未登录的邀请保留入口并解释何时加入');
    await invitee.type('#login-form [name=username]','invitee');
    await invitee.type('#login-password','tide-test-133');
    await invitee.tap('#login-submit');
    const joinModal = '.modal.invite-join-modal';
    const joinButton = joinModal+' .invite-accept';
    await invitee.waitForSelector(joinButton,{visible:true});
    check(await invitee.$eval(joinModal,n=>n.querySelector('.invite-room-name').textContent==='三人私密群' &&
      n.querySelector('.invite-accept').textContent==='加入群聊' &&
      n.querySelector('.invite-accept').getBoundingClientRect().height>=44 &&
      n.querySelector('.modal-body').scrollWidth<=n.querySelector('.modal-body').clientWidth+1),
      '320px 私密群邀请显示群名，确认按钮不溢出');
    check((await invited.get(api(groupId)+'/messages')).status===403,'预览不会自动加入，也不能读私密消息');
    await invitee.tap(joinModal+' .modal-foot .ghost');
    await invitee.waitForSelector(joinModal,{hidden:true});
    check((await invited.get(api(groupId))).status===403,'关闭邀请不会加入');
    await invitee.goto(base+'/join/'+groupInvite);
    await invitee.waitForSelector(joinButton,{visible:true});
    await invitee.tap(joinButton);
    await invitee.waitForFunction(()=>document.querySelector('#room-name')?.textContent==='三人私密群' &&
      !document.querySelector('#messages').hasAttribute('aria-busy'));
    check((await invited.get(api(groupId))).body.room.joined,'旧链接仍可使用，明确确认后进入群聊');
    await invitee.evaluate(code=>location.hash='#/join/'+code,groupInvite);
    await invitee.waitForSelector(joinButton,{visible:true});
    check(await invitee.$eval(joinButton,n=>n.textContent==='打开会话'),'已入群成员再次打开链接不会被要求重新加入');
    await invitee.evaluate(()=>location.hash='#/join/000000000000');
    await invitee.waitForFunction(sel=>document.querySelector(sel+' [role=status]')?.textContent.includes('链接无效'),{},joinModal);
    check(await invitee.$eval(joinButton,n=>n.hidden),'无效邀请给出提示且不可确认');
    await invitee.evaluate(code=>location.hash='#/join/'+code,revokeableCode);
    await invitee.waitForFunction(sel=>document.querySelector(sel+' [role=status]')?.textContent.includes('链接已停用'),{},joinModal);
    check(await invitee.$eval(joinButton,n=>n.hidden),'收件人打开停用链接会看到明确状态');
    await invitee.keyboard.press('Escape');
    await invitee.goto(base+'/#/room/'+lobby);
    await invitee.waitForFunction(id=>location.hash==='#/room/'+id &&
      document.querySelector('#room-name')?.textContent==='大厅' &&
      !document.querySelector('#messages').hasAttribute('aria-busy'),{},lobby);
    const tapUnreadControl = async selector => {
      const ready = await invitee.waitForFunction(async sel=>{
        const n=document.querySelector(sel), pane=document.querySelector('.main');
        if(!n || n.disabled || Math.abs(pane.getBoundingClientRect().left)>.5) return false;
        const r=n.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
        if(!n.contains(document.elementFromPoint(x,y))) return false;
        await new Promise(requestAnimationFrame);
        const next=n.getBoundingClientRect();
        return Math.abs(next.x-r.x)<.5 && Math.abs(next.y-r.y)<.5 && n.contains(document.elementFromPoint(x,y)) ? {x,y} : false;
      },{timeout:8000},selector);
      const {x,y}=await ready.jsonValue();
      await ready.dispose();
      await invitee.touchscreen.tap(x,y);
    };
    const returnToInbox = async () => {
      const ready = await invitee.waitForFunction(() => {
        const b=document.querySelector('#btn-back'), pane=document.querySelector('.main');
        if (Math.abs(pane.getBoundingClientRect().left) > .5 || !b.offsetHeight) return false;
        const r=b.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2;
        return b.contains(document.elementFromPoint(x,y)) && {x,y};
      },{timeout:8000});
      const {x,y}=await ready.jsonValue();
      await ready.dispose();
      await invitee.touchscreen.tap(x,y);
      await invitee.waitForFunction(()=>!document.querySelector('#app').classList.contains('in-chat') &&
        Math.abs(document.querySelector('.sidebar').getBoundingClientRect().left)<.5,{timeout:8000});
    };
    const sentUnread = [];
    for (let i=1;i<=45;i++) {
      const {status,body} = await account.post(api(groupId)+'/messages',{body:'群聊未读分页 '+i});
      assert.equal(status,201);
      sentUnread.push(body.message.id);
    }
    await invitee.bringToFront();
    await invitee.tap('#btn-back');
    await invitee.waitForFunction(()=>!document.querySelector('#app').classList.contains('in-chat') &&
      Math.abs(document.querySelector('.sidebar').getBoundingClientRect().left)<.5);
    await invitee.waitForSelector(groupRow+' .badge',{visible:true});
    const unreadAsSeen = (await invited.get(api(groupId))).body.room.unread;
    check(unreadAsSeen===45,'切到其他会话后，群聊保留 45 条未读');
    await invitee.waitForFunction(sel=>document.querySelector(sel+' .badge')?.textContent==='45',{},groupRow);
    await invitee.focus(groupRow+' .room-open');
    await invitee.keyboard.down('Shift');
    await invitee.keyboard.press('F10');
    await invitee.keyboard.up('Shift');
    await invitee.waitForSelector('.inbox-actions .menu-row',{visible:true});
    const fromUnread = await invitee.evaluateHandle(()=>[...document.querySelectorAll('.inbox-actions .menu-row')]
      .find(n=>n.textContent==='从第一条未读开始'));
    await fromUnread.asElement().tap();
    await invitee.waitForSelector('#unread-resume-bar .unread-next',{visible:true});
    check(await invitee.$eval('.unread-resume-divider',(n,id)=>n.nextElementSibling?.dataset.id===String(id),sentUnread[0]),
      '320px 会话菜单仍可从第一条未读进入，不跳过前面的积压消息');
    check(!(await invitee.$('#m'+sentUnread[40])) && (await invited.get(api(groupId))).body.room.unread===45,
      '显示首批但不把没读到的内容标为已读');
    const liveUnread = await account.post(api(groupId)+'/messages',{body:'补看过程中刚到的一条'});
    await tapUnreadControl('#unread-resume-bar .unread-next');
    await invitee.waitForSelector('#m'+liveUnread.body.message.id);
    const displayedUnread = await invitee.$$eval('#messages article.msg',nodes=>nodes.map(n=>Number(n.dataset.id)));
    check(displayedUnread.join(',')===[...sentUnread,liveUnread.body.message.id].join(','),
      '加载下一批能接上实时到达的消息，无跳号或重复');
    await tapUnreadControl('#unread-resume-bar .unread-finish');
    await invitee.waitForSelector('#unread-resume-bar',{hidden:true});
    await invitee.waitForSelector('#composer-input',{visible:true});
    for(let i=0;i<50 && (await invited.get(api(groupId))).body.room.unread;i++) await sleep(40);
    check((await invited.get(api(groupId))).body.room.unread===0,'主动回到最新后才清除未读并恢复输入框');
    await invitee.goto(base+'/#/room/'+lobby);
    await invitee.waitForFunction(()=>document.querySelector('#room-name')?.textContent==='大厅' &&
      !document.querySelector('#messages').hasAttribute('aria-busy'));
    const later = (await account.post(api(groupId)+'/messages',{body:'通过角标接着看'})).body.message;
    await returnToInbox();
    const unreadControl = groupRow+' button.room-unread-entry';
    const rowControl = groupRow+' button.room-open';
    await invitee.waitForSelector(unreadControl,{visible:true});
    check(await invitee.$eval(unreadControl,n=>n.getBoundingClientRect().height>=44 &&
      n.getBoundingClientRect().width>=44 && n.getAttribute('aria-label').includes('从第一条未读开始') &&
      n.previousElementSibling?.classList.contains('room-open')),
      '320px 角标是独立的 44px 触控按钮，不是嵌套链接');
    await invitee.tap(unreadControl);
    await invitee.waitForSelector('.unread-resume-divider',{visible:true});
    check(await invitee.$eval('.unread-resume-divider',(node,id)=>node.nextElementSibling?.dataset.id===String(id),later.id),
      '手机一点未读角标就从第一条进入');
    await returnToInbox();
    await invitee.focus(rowControl);
    await invitee.keyboard.press('Tab');
    check(await invitee.$eval(unreadControl,n=>n===document.activeElement),'键盘在会话和未读按钮之间按顺序切换');
    await invitee.keyboard.press('Enter');
    await invitee.waitForSelector('.unread-resume-divider',{visible:true});
    await returnToInbox();
    await invitee.focus(rowControl);
    await invitee.keyboard.press('Enter');
    await invitee.waitForFunction(()=>document.querySelector('#app').classList.contains('in-chat') &&
      !document.querySelector('#unread-resume-bar') && !document.querySelector('#messages').hasAttribute('aria-busy'));
    check(await invitee.$eval('#composer-input',n=>!!n.offsetHeight),'打开会话主体仍走常规聊天，不触发补看');
    await invitee.goto(base+'/#/room/'+lobby);
    await invitee.waitForFunction(()=>document.querySelector('#room-name')?.textContent==='大厅' &&
      !document.querySelector('#messages').hasAttribute('aria-busy'));
    let firstAuto;
    for (let i=1;i<=45;i++) {
      const next = await account.post(api(groupId)+'/messages',{body:'自动补看 '+i});
      assert.equal(next.status,201);
      if(!firstAuto) firstAuto = next.body.message.id;
    }
    await returnToInbox();
    await invitee.waitForSelector(unreadControl,{visible:true});
    await invitee.tap(rowControl);
    await invitee.waitForSelector('.unread-resume-divider',{visible:true});
    check(await invitee.$eval('.unread-resume-divider',(n,id)=>n.nextElementSibling?.dataset.id===String(id),firstAuto) &&
      (await invited.get(api(groupId))).body.room.unread===45,
      '正常点会话也从超出一页的第一条未读开始，45 条没有被当作已读');
    await inviteContext.close();
    check(errors.length === 0, '浏览器无脚本异常 ' + errors.join(', '));
    console.log('浏览器检查通过 ' + checks + ' 项');
  } finally {
    await browser?.close();
    if (server.exitCode === null) {
      const exit = new Promise(resolve => server.once('exit', resolve));
      server.kill();
      await exit;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
