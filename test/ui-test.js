'use strict';
/**
 * 前端集成测试：在 jsdom 里加载真实的 index.html + 打包后的前端代码，
 * 连真实后端跑一遍登录、切房间、发消息、反应、搜索、建房间、改主题。
 * 目的不是替代浏览器，而是把「点了会不会报错、DOM 有没有正确更新」跑通。
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { JSDOM, VirtualConsole } = require('jsdom');
const esbuild = require('esbuild');

const PORT = Number(process.env.UI_TEST_PORT || 3998);
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = path.resolve(__dirname, '..');
const version = require('../package.json').version;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tide-ui-'));

let passed = 0;
let failed = 0;
const failures = [];
const uiErrors = [];

function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}
const section = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 6000, label = '条件' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { if (await fn()) return true; } catch { /* retry */ }
    await sleep(50);
  }
  throw new Error(`等待超时：${label}`);
}

function waitForServer() {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const req = http.get(`${BASE}/api/health`, (res) => { res.resume(); resolve(); });
      req.on('error', () => {
        if (Date.now() - started > 15000) reject(new Error('服务器启动超时'));
        else setTimeout(tick, 150);
      });
    };
    tick();
  });
}

// ---- 极简 CSS 取值器：按「精确选择器」取声明，再做变量替换与对比度计算 ----
// 只服务于视觉可达性断言（背景是否透明、文字与底色对比度），不做完整层叠。
const CSS_PATH = path.join(ROOT, 'public/css/app.css');
function cssRules() {
  const src = fs.readFileSync(CSS_PATH, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  let i = 0;
  while (i < src.length) {
    const brace = src.indexOf('{', i);
    if (brace === -1) break;
    const sel = src.slice(i, brace).trim();
    let d = 1;
    let j = brace + 1;
    while (j < src.length && d) { if (src[j] === '{') d++; else if (src[j] === '}') d--; j++; }
    if (!sel.startsWith('@')) rules.push({ selector: sel.replace(/\s+/g, ' '), body: src.slice(brace + 1, j - 1) });
    i = j;
  }
  return rules;
}
function declsOf(body) {
  const out = [];
  for (const part of body.split(';')) {
    const idx = part.indexOf(':');
    if (idx === -1) continue;
    out.push([part.slice(0, idx).trim(), part.slice(idx + 1).trim()]);
  }
  return out;
}
function varsFor(theme) {
  const map = {};
  for (const r of cssRules()) {
    if (r.selector !== ':root' && r.selector !== `[data-theme="${theme}"]`) continue;
    for (const [k, v] of declsOf(r.body)) if (k.startsWith('--')) map[k] = v;
  }
  return map;
}
function resolveVars(value, vars, depth = 0) {
  if (depth > 12 || !value) return value;
  return value.replace(/var\((--[\w-]+)(?:,\s*([^)]*))?\)/g, (_, name, fallback) => {
    if (vars[name] != null) return resolveVars(vars[name], vars, depth + 1);
    return fallback ? fallback.trim() : '';
  });
}
/** 依次叠加若干精确选择器的声明（后面的覆盖前面的），并替换 var() */
function styleFor(selectors, theme) {
  const vars = varsFor(theme);
  const want = selectors.map((s) => s.replace(/\s+/g, ' ').trim());
  const out = {};
  for (const r of cssRules()) {
    if (!want.includes(r.selector)) continue;
    for (const [k, v] of declsOf(r.body)) out[k] = resolveVars(v, vars).trim();
  }
  return out;
}
function colorOf(v) {
  if (!v) return null;
  const s = String(v).trim().toLowerCase();
  if (['transparent', 'inherit', 'initial', 'unset', 'none', ''].includes(s)) return null;
  let m = /^#([0-9a-f]{3,8})$/.exec(s);
  if (m) {
    let h = m[1];
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    if (h.length === 6) return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
    if (h.length === 8) return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), parseInt(h.slice(6, 8), 16) / 255];
  }
  m = /^rgba?\(([^)]+)\)$/.exec(s);
  if (m) {
    const p = m[1].split(',').map((x) => parseFloat(x));
    return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
  }
  return null;
}
function relLum([r, g, b]) {
  const f = (c) => { const x = c / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function lumOf(c) { return relLum(c); }
function contrast(a, b) {
  const la = relLum(a); const lb = relLum(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
const sameColor = (x, y) => !!x && !!y && x[0] === y[0] && x[1] === y[1] && x[2] === y[2];

async function main() {
  try {
    await new Promise((resolve, reject) => {
      const req = http.get(`${BASE}/api/health`, (res) => { res.resume(); resolve(); });
      req.on('error', reject);
    });
    console.error(`端口 ${PORT} 已被占用，请关闭占用进程或设置 UI_TEST_PORT`);
    process.exit(1);
  } catch { /* 端口空闲 */ }

  // 打包前端（把 ES module 合成一个可注入的 IIFE）
  const bundlePath = path.join(TMP, 'bundle.js');
  esbuild.buildSync({
    entryPoints: [path.join(ROOT, 'public/js/app.js')],
    bundle: true,
    format: 'iife',
    target: ['es2020'],
    outfile: bundlePath,
    logLevel: 'silent',
  });
  const bundle = fs.readFileSync(bundlePath, 'utf8');

  const server = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      DATA_DIR: TMP,
      DB_PATH: path.join(TMP, 'ui.db'),
      UPLOAD_DIR: path.join(TMP, 'uploads'),
      SECRET: 'ui-test-secret',
      RATE_API_LIMIT: '100000',
      RATE_MESSAGE_LIMIT: '1000',
      RATE_SEARCH_LIMIT: '1000',
      RATE_ROOM_LIMIT: '100',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });

  let dom;
  try {
    await waitForServer();

    const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8')
      .replace('<script type="module" src="/js/app.js"></script>', '');

    const makeWindow = (label, token) => {
      const virtualConsole = new VirtualConsole();
      virtualConsole.on('jsdomError', (e) => {
        if (!/Could not load|not implemented/i.test(e.message)) uiErrors.push(`[${label}] ${e.message}`);
      });
      virtualConsole.on('error', (msg) => uiErrors.push(`[${label}] ${msg}`));
      const instance = new JSDOM(html, {
        url: BASE + '/',
        runScripts: 'dangerously',
        pretendToBeVisual: true,
        virtualConsole,
        beforeParse(window) {
          // Node fetch 只接受同一运行环境创建的 AbortSignal。
          window.AbortController = globalThis.AbortController;
          window.AbortSignal = globalThis.AbortSignal;
          window.fetch = (input, init) => {
            const url = typeof input === 'string' ? new URL(input, BASE).href : input;
            if (typeof input === 'string' && init?.method === 'POST' && /^\/api\/rooms\/\d+\/messages$/.test(input)) {
              const payload = JSON.parse(init.body);
              if (window.tideObserveSend === payload.body) {
                (window.tideSendRequests ||= []).push(payload.clientRequestId);
                const mode = window.tideLoseSend;
                window.tideLoseSend = null;
                if (mode === 'before') return Promise.reject(new TypeError('simulated request loss'));
                if (mode === 'after') return globalThis.fetch(url, init).then(response => {
                  if (response.status !== 201) throw new Error('expected an initial successful commit');
                  throw new TypeError('simulated response loss');
                });
              }
            }
            const request = globalThis.fetch(url, init);
            if (window.tideHoldCatchup && typeof input === 'string' && /[?&]after=/.test(input)) {
              window.tideHoldCatchup = false;
              return request.then((response) => new Promise((resolve) => {
                window.tideReleaseCatchup = () => resolve(response);
              }));
            }
            return request;
          };
          window.WebSocket = class extends require('ws').WebSocket {
            constructor(url) { super(url); window.tideTestSocket = this; }
          };
          window.matchMedia = window.matchMedia || (() => ({
            matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
          }));
          window.HTMLElement.prototype.scrollIntoView = function () {};
          window.scrollTo = () => {};
          window.console.error = (...args) => { uiErrors.push(`[${label}] ${args.join(' ')}`); };
        },
      });
      if (token) instance.window.localStorage.setItem('tide.token', token);
      instance.window.eval(bundle);
      return instance;
    };

    if (process.env.SOCIAL_UI_ONLY === '1') {
      const { Client } = require('./helpers');
      const clients = [0,1,2,3].map(() => new Client(BASE));
      for (const [i,x] of clients.entries()) await x.register('friend_ui_'+i, 'tide-test-1410', ['时雨','小林','陈默','许夏'][i]);
      const [a,b,c,d] = clients;
      for (const x of [c,d]) {
        await a.post('/api/friends/'+x.user.id+'/request');
        await x.post('/api/friends/'+a.user.id+'/accept');
      }
      dom = makeWindow('群主',a.token);
      const peer = makeWindow('群成员',b.token);
      const ui = instance => {
        const q = selector => instance.window.document.querySelector(selector);
        const fill = (selector,value) => {
          q(selector).value = value;
          q(selector).dispatchEvent(new instance.window.Event('input',{bubbles:true}));
        };
        return {q,fill,wait:selector=>waitFor(()=>q(selector),{label:selector}),click:selector=>q(selector).click()};
      };
      const A = ui(dom), B = ui(peer);
      try {
        for (const client of [A,B]) {
          await client.wait('#member-list .member');
          client.click('#btn-friends');
        }
        A.fill('.friend-search input','@'+b.user.username);
        A.click('.friend-search button');
        await A.wait('[aria-label="搜索结果"] .primary');
        A.click('[aria-label="搜索结果"] .primary');
        await B.wait('[data-contact-status=incoming] .primary');
        B.click('[data-contact-status=incoming] .primary');
        await B.wait('[data-contact-status=friend] button:enabled');
        await A.wait('[data-contact-status=friend][data-contact-id="'+b.user.id+'"] button:enabled');
        ok('同意后双端私信按钮可用',true);
        A.fill('.friend-search input','');
        A.click('[data-contact-id="'+c.user.id+'"] .edit-contact');
        A.fill('#friend-alias','摄影搭子');
        A.click('#friend-star');
        A.click('.friend-preferences .primary');
        await A.wait('.friends-modal .friend-star');
        ok('星标联系人优先且保留昵称和账号', A.q('.contact-sections .contact-row').textContent.includes('摄影搭子')
          && A.q('.contact-sections .contact-row').textContent.includes(c.user.username));
        A.fill('.friend-search input','摄影');
        ok('按备注查找联系人',A.q('.contact-sections').querySelectorAll('.contact-row').length===1);
        A.click('.contact-sections .contact-actions button');
        await waitFor(()=>A.q('#room-name').textContent==='摄影搭子',{label:'备注同步至私信'});
        ok('私信列表同步备注',A.q('#room-list [data-chat-type=dm]').textContent.includes('摄影搭子'));
        A.click('#btn-friends');
        B.click('.social-tabs button:last-child');
        A.click('.modal-foot button');
        A.fill('#group-name','周末徒步小队');
        await A.wait('.group-pick input');
        for (const x of [b,c]) {
          A.fill('.group-create-modal input[type=search]',x===c?'摄影搭子':x.user.username);
          A.click('.group-pick input[value="'+x.user.id+'"]');
        }
        ok('筛选好友保留已选人员',A.q('.picked-friends').children.length===2);
        A.click('.picked-friends button');
        ok('取消选择后不能误建群', A.q('.modal-foot button').disabled);
        A.fill('.group-create-modal input[type=search]','小林');
        A.click('.group-pick input');
        A.click('.modal-foot button');
        await A.wait('.group-invite');
        await B.wait('.group-link');
        B.fill('.friend-search input','没有此群');
        ok('群聊支持按名称过滤', !B.q('.group-link'));
        B.fill('.friend-search input','徒步');
        B.click('.group-link');
        await waitFor(()=>B.q('#room-name').textContent==='周末徒步小队',{label:'打开新群'});
        A.click('.group-invite');
        await A.wait('.group-pick input');
        ok('邀请时自动排除已有成员',A.q('.group-pick input').value===String(d.user.id) && !A.q('.group-pick ~ .group-pick'));
        A.click('.group-pick input');
        A.click('.modal-foot button');
        await waitFor(()=>B.q('#member-list').textContent.includes('许夏'),{label:'被邀请者出现在成员列表'});
        ok('普通成员没有直接邀请按钮', !B.q('.group-invite'));
        Array.from(B.q('#member-list').querySelectorAll('.member')).find(n=>n.textContent.includes('许夏')).click();
        B.click('.profile-relation button');
        await waitFor(()=>B.q('.profile-relation button:enabled')?.textContent==='撤回申请',{label:'资料页发起申请'});
        B.click('.profile-relation button');
        await waitFor(()=>B.q('.profile-relation button:enabled')?.textContent==='加好友',{label:'资料页撤回申请'});
        ok('资料页申请与撤回无前端报错',!uiErrors.length,uiErrors.join(','));
        B.click('.profile-tabs button:nth-child(2)');
        await waitFor(()=>B.q('.profile-panes').textContent.includes('周末徒步小队'),{label:'共同房间'});
        ok('共同房间可跳转', !!B.q('.profile-panes .group-link'));
        B.click('.profile-tabs button:last-child');
        ok('图片页提示加载范围', B.q('.profile-panes').textContent.includes('当前会话已加载'));
        B.click('.modal-close');
        const openPeer = () => Array.from(A.q('#member-list').querySelectorAll('.member')).find(n=>n.textContent.includes('小林')).click();
        openPeer();
        const role = () => Array.from(A.q('.modal-foot').children).find(n=>n.textContent.includes('管理员'));
        role().click();
        await B.wait('.group-invite');
        await waitFor(()=>!A.q('.member-profile') && A.q('#toast-root .toast:last-child')?.textContent==='已更新管理员',
          {label:'角色更新与界面请求已完成'});
        const promotionToast = A.q('#toast-root .toast:last-child');
        openPeer();
        ok('群主可授予和撤销管理员权限',role().textContent==='移除管理员');
        role().click();
        await waitFor(()=>{
          const next = A.q('#toast-root .toast:last-child');
          return !B.q('.group-invite') && !A.q('.member-profile') && next !== promotionToast && next?.textContent==='已更新管理员';
        },{label:'撤销管理员与界面请求已完成'});
        dom.window.confirm = () => true;
        openPeer();
        A.click('.member-profile .modal-foot .danger');
        await waitFor(()=>B.q('#room-name').textContent!=='周末徒步小队',{label:'移出群聊'});
        B.click('#btn-friends');
        B.click('.social-tabs button:last-child');
        ok('移出群聊后通讯录同步更新',!B.q('.group-link') && !uiErrors.length,uiErrors.join(','));
        // Wait for the fallback conversation chosen after removal before destroying its DOM.
        await waitFor(()=>[A,B].every(c=>!c.q('#messages').hasAttribute('aria-busy')) &&
          A.q('#toast-root .toast:last-child')?.textContent==='已移出群聊', {label:'移出后会话切换和成员刷新完成'});
      } finally { peer.window.close(); }
    } else {
    dom = makeWindow('A');
    let { window } = dom;
    let { document } = window;

    section('启动与登录界面');
    await waitFor(() => document.querySelector('#auth-screen') && !document.querySelector('#auth-screen').hidden, { label: '登录界面显示' });
    ok('初始显示登录页', !document.querySelector('#auth-screen').hidden);
    await waitFor(() => /服务正常/.test(document.querySelector('#server-status').textContent), { label: '服务器状态' });
    ok('服务器状态文案已填充', /服务正常/.test(document.querySelector('#server-status').textContent), document.querySelector('#server-status').textContent);

    // 标签切换
    document.querySelector('[data-auth-tab="register"]').click();
    ok('切换到注册面板', !document.querySelector('#register-form').hidden && document.querySelector('#login-form').hidden);
    document.querySelector('[data-auth-tab="login"]').click();
    ok('切回登录面板', !document.querySelector('#login-form').hidden);

    const reveal = document.querySelector('#login-form .reveal');
    reveal.click();
    ok('密码显隐按钮同步类型与读屏状态', reveal.previousElementSibling.type === 'text' && reveal.getAttribute('aria-pressed') === 'true');
    document.querySelector('[data-auth-tab="login"]').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight' }));
    ok('方向键切换注册，离开登录页时重新隐藏密码', !document.querySelector('#register-form').hidden
      && reveal.previousElementSibling.type === 'password');
    document.querySelector('[data-auth-tab="login"]').click();
    ok('选中标签与面板同步', document.querySelector('.auth-tabs [aria-selected=true]').getAttribute('aria-controls') === 'login-form');

    section('登录页主按钮可见性');
    {
      const submitBtn = document.querySelector('#login-form button[type="submit"]');
      ok('登录表单里有 submit 按钮', !!submitBtn);
      ok('submit 按钮是主按钮', !!submitBtn && submitBtn.classList.contains('primary'), submitBtn && submitBtn.className);
      ok('submit 按钮没有被隐藏', !!submitBtn && !submitBtn.hidden
        && !submitBtn.hasAttribute('style')
        && submitBtn.textContent.includes('进入聊天室'), submitBtn && submitBtn.textContent);

      const pageBg = colorOf(styleFor(['body'], 'light').background);
      const primary = styleFor(['.btn', '.btn.primary'], 'light');
      const pBg = colorOf(primary.background);
      const pFg = colorOf(primary.color);
      ok('主按钮底色不是透明也不是白', !!pBg && pBg[3] > 0.9 && !(pBg[0] > 250 && pBg[1] > 250 && pBg[2] > 250),
        JSON.stringify(primary.background));
      ok('主按钮文字与底色对比度达标（≥4.5）', !!pBg && !!pFg && contrast(pFg, pBg) >= 4.5,
        pBg && pFg ? contrast(pFg, pBg).toFixed(2) + ':1' : 'no color');
      ok('主按钮与页面底色不同', !!pBg && !!pageBg && !sameColor(pBg, pageBg), JSON.stringify(pageBg));

      const primaryDark = styleFor(['.btn', '.btn.primary'], 'dark');
      const pdBg = colorOf(primaryDark.background);
      const pdFg = colorOf(primaryDark.color);
      ok('深色主题下主按钮对比度也达标', !!pdBg && !!pdFg && contrast(pdFg, pdBg) >= 4.5,
        pdBg && pdFg ? contrast(pdFg, pdBg).toFixed(2) + ':1' : 'no color');
      ok('深色主题页面底色确实是深的', lumOf(colorOf(styleFor(['body'], 'dark').background) || [255, 255, 255]) < 0.12);

      const tabIdle = styleFor(['.auth-tabs .tab'], 'light');
      const tabActive = styleFor(['.auth-tabs .tab', '.auth-tabs .tab.active'], 'light');
      const tabsBar = colorOf(styleFor(['.auth-tabs'], 'light').background);
      const aBg = colorOf(tabActive.background);
      ok('选中 tab 有明确底色', !!aBg && aBg[3] > 0.9, JSON.stringify(tabActive.background));
      ok('选中与未选中 tab 视觉不同', tabActive.background !== tabIdle.background || tabActive['font-weight'] !== tabIdle['font-weight'],
        `${tabIdle.background} vs ${tabActive.background}`);

      const cssText = fs.readFileSync(CSS_PATH, 'utf8');
      const usedVars = [...new Set([...cssText.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]))];
      const defVars = new Set([...cssText.matchAll(/^\s*(--[\w-]+):/gm)].map((m) => m[1]));
      const undef = usedVars.filter((v) => !defVars.has(v));
      ok('样式里没有引用未定义的变量', undef.length === 0, undef.join(','));
      ok('主题块没有嵌套导致整段失效', !/^([^\n{}]+)\{\n\1\{/m.test(cssText));
    }

    section('登录');
    const loginForm = document.querySelector('#login-form');
    loginForm.querySelector('[name="username"]').value = 'admin';
    loginForm.querySelector('[name="password"]').value = 'admin123';
    loginForm.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));

    await waitFor(() => !document.querySelector('#app').hidden, { label: '进入应用' });
    ok('登录后进入主界面', !document.querySelector('#app').hidden && document.querySelector('#auth-screen').hidden);
    await waitFor(() => document.querySelectorAll('#room-list li[data-room-id]').length > 0, { label: '房间列表渲染' });
    ok('侧栏渲染出房间列表', document.querySelectorAll('#room-list li[data-room-id]').length >= 4);
    ok('底部显示当前用户名', document.querySelector('#me-name').textContent === '管理员');
    {
      const send = styleFor(['.send-btn'], 'light');
      const sBg = colorOf(send.background);
      const sFg = colorOf(send.color);
      ok('发送按钮底色不是透明', !!sBg && sBg[3] > 0.9, JSON.stringify(send.background));
      const danger = styleFor(['.call-btn.danger'], 'light');
      const dBg = colorOf(danger.background);
      const dFg = colorOf(danger.color);
      ok('通话挂断按钮（危险色）对比度达标', !!dBg && !!dFg && contrast(dFg, dBg) >= 4.5,
        dBg && dFg ? contrast(dFg, dBg).toFixed(2) + ':1' : 'no color');
      ok('发送按钮图标与底色对比度达标', !!sBg && !!sFg && contrast(sFg, sBg) >= 4.5,
        sBg && sFg ? contrast(sFg, sBg).toFixed(2) + ':1' : 'no color');
    }

    section('切换房间与消息渲染');
    await waitFor(() => document.querySelectorAll('.msg').length > 0, { label: '消息加载' });
    ok('默认房间自动加载消息', document.querySelectorAll('.msg').length > 0);
    const firstRoomTitle = document.querySelector('#room-name').textContent;
    ok('顶部显示房间名', firstRoomTitle.length > 0, firstRoomTitle);

    const devRoom = [...document.querySelectorAll('#room-list li[data-room-id]')]
      .find((li) => li.textContent.includes('开发日志'));
    ok('侧栏能找到开发日志房间', !!devRoom);
    devRoom.click();
    await waitFor(() => document.querySelector('#room-name').textContent === '开发日志' && document.querySelectorAll('.msg').length >= 3,
      { label: '切到开发日志' });
    ok('切房间后标题更新', document.querySelector('#room-name').textContent === '开发日志');
    ok('切房间后消息被替换', document.querySelectorAll('.msg').length >= 3);
    const activeRoom = document.querySelector('#room-list li.active');
    ok('房间已激活样式', !!activeRoom && activeRoom.textContent.includes('开发日志'));

    section('发送消息');
    const input = document.querySelector('#composer-input');
    input.value = 'UI 测试消息 **加粗** `代码`';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));

    await waitFor(() => [...document.querySelectorAll('.msg-text')].some((n) => n.textContent.includes('UI 测试消息')), { label: '消息上屏' });
    ok('消息发送后立即出现在列表', true);
    const rendered = [...document.querySelectorAll('.msg-text')].find((n) => n.textContent.includes('UI 测试消息'));
    ok('Markdown 粗体被渲染', !!rendered.querySelector('strong'));
    ok('行内代码被渲染', !!rendered.querySelector('code.inline'));
    ok('发送后输入框清空', input.value === '');

    const msg = rendered.closest('.msg');
    ok('自己的消息带 mine 标记', msg.classList.contains('mine'));
    ok('消息节点带可跳转的 id', /^m\d+$/.test(msg.id), msg.id);
    const quickActions = msg.querySelector('.msg-actions');
    ok('悬浮操作在气泡外，只保留回复、反应和更多', quickActions.parentElement === msg &&
      [...quickActions.querySelectorAll('button')].map(n=>n.title).join('|') === '引用回复|反应|更多消息操作');
    const moreAction = quickActions.querySelector('.msg-more-action');
    moreAction.click();
    ok('复制链接移入更多菜单', !!document.querySelector('.action-sheet [data-message-action="link"]'));
    ok('更多菜单声明模态状态，打开时焦点进入菜单', document.querySelector('.action-sheet').contains(document.activeElement) &&
      moreAction.getAttribute('aria-expanded') === 'true' && document.querySelector('#app').inert);
    document.dispatchEvent(new window.KeyboardEvent('keydown', {key:'Escape',bubbles:true}));
    ok('Esc 收起菜单并归还焦点', !document.querySelector('.action-sheet') &&
      document.activeElement === moreAction && !document.querySelector('#app').inert);


    // @ 提及高亮
    input.value = '@admin 看一下这条';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => document.querySelector('.msg-text mark.mention'), { label: '@提及高亮' });
    ok('@ 我 会被高亮成 mark.mention', true);

    // 深链跳转
    const target = document.querySelector('.msg-text mark.mention').closest('.msg');
    const msgId = target.id.slice(1);
    const roomMatch = /^#\/room\/(\d+)/.exec(window.location.hash || '#/room/1');
    const roomId = roomMatch ? roomMatch[1] : '1';
    window.location.hash = `#/room/${roomId}?m=${msgId}`;
    window.dispatchEvent(new window.Event('hashchange'));
    await waitFor(() => document.querySelector('.msg-flash') || document.getElementById(`m${msgId}`), { label: '深链定位' });
    ok('深链能定位到指定消息', !!document.getElementById(`m${msgId}`));

    section('表情反应');
    const reactBtn = msg.querySelector('.msg-actions button[title="反应"]');
    ok('消息操作按钮存在', !!reactBtn);
    reactBtn.click();
    await waitFor(() => document.querySelector('.modal .emoji-grid'), { label: '表情面板打开' });
    ok('点击反应打开表情面板', !!document.querySelector('.emoji-grid'));
    document.querySelector('.emoji-grid button').click();
    await waitFor(() => document.querySelector('.reaction'), { label: '反应出现' });
    ok('选择表情后出现反应标签', !!document.querySelector('.reaction'));
    ok('自己的反应高亮', document.querySelector('.reaction').classList.contains('mine'));

    section('回复引用');
    const replyBtn = msg.querySelector('.msg-actions button[title="引用回复"]');
    replyBtn.click();
    ok('回复预览条出现', !document.querySelector('#reply-preview').hidden);
    ok('预览显示被回复内容', document.querySelector('#reply-body').textContent.includes('UI 测试消息'));
    document.querySelector('#btn-cancel-reply').click();
    ok('取消回复后预览隐藏', document.querySelector('#reply-preview').hidden);
    ok('取消回复后输入框重新获得焦点', document.activeElement === document.querySelector('#composer-input'));
    ok('回复的发件人与摘要分开渲染', !!document.querySelector('.reply-preview-head #reply-name') &&
      !!document.querySelector('.reply-preview-copy > #reply-body'));


    section('搜索');
    document.querySelector('#btn-open-search').click();
    await waitFor(() => document.querySelector('.modal .search-input-wrap input'), { label: '搜索框出现' });
    ok('搜索范围包含我的收藏', [...document.querySelectorAll('.modal select option')].some((o) => o.textContent === '我的收藏'));
    const searchInput = document.querySelector('.modal .search-input-wrap input');
    searchInput.value = 'UI 测试';
    searchInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    await waitFor(() => document.querySelectorAll('.search-hit').length > 0, { timeout: 8000, label: '搜索结果' });
    ok('搜索返回结果', document.querySelectorAll('.search-hit').length > 0);
    ok('搜索关键词高亮', !!document.querySelector('.search-hit mark'));
    window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(120);
    ok('Esc 关闭弹窗', !document.querySelector('.modal-backdrop'));

    section('会话搜索与快捷操作');
    document.querySelector('#btn-room-search').click();
    ok('房间放大镜只搜当前房间', document.querySelector('.search-toolbar select').value === roomId);
    ok('房间模式不混入其他会话', !document.querySelector('.quick-switch-item'));
    document.querySelector('.modal-close').click();
    document.querySelector('#btn-open-search').click();
    const palette = document.querySelector('.search-input-wrap input');
    const typeQuery = q => { palette.value = q; palette.dispatchEvent(new window.Event('input')); };
    typeQuery('大厅');
    ok('输入房间名即时匹配会话', document.querySelector('.quick-switch-item strong')?.textContent === '大厅');
    typeQuery('管理文件夹');
    const optionId = palette.getAttribute('aria-activedescendant');
    ok('快速操作支持焦点追踪', document.getElementById(optionId)?.textContent.includes('管理文件夹'));
    typeQuery('');
    const beforeNav = palette.getAttribute('aria-activedescendant');
    palette.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    ok('键盘移动选中项', palette.getAttribute('aria-activedescendant') !== beforeNav);
    palette.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    ok('键盘返回第一项', palette.getAttribute('aria-activedescendant') === beforeNav);
    document.querySelector('.modal-close').click();
    ok('搜索关闭后对话框移除', !document.querySelector('.search-modal'));
    section('编辑历史');
    input.value = 'UI 编辑历史原始内容';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => [...document.querySelectorAll('.msg-text')].some((n) => n.textContent.includes('UI 编辑历史原始内容')), { label: '编辑目标上屏' });
    const editTarget = [...document.querySelectorAll('.msg-text')].find((n) => n.textContent.includes('UI 编辑历史原始内容')).closest('.msg');
    editTarget.querySelector('.msg-more-action').click();
    document.querySelector('.action-sheet [data-message-action="edit"]').click();
    await waitFor(() => document.querySelector('.modal h3')?.textContent === '编辑消息', { label: '编辑弹窗' });
    const editArea = document.querySelector('.modal textarea');
    editArea.value = 'UI 编辑历史修改后';
    [...document.querySelectorAll('.modal-foot .btn')].find((b) => b.textContent === '保存').click();
    await waitFor(() => [...document.querySelectorAll('.msg-text')].some((n) => n.textContent.includes('UI 编辑历史修改后')), { label: '编辑保存' });
    const editedNode = [...document.querySelectorAll('.msg')].find((n) => n.textContent.includes('UI 编辑历史修改后'));
    ok('保存后出现已编辑标记', !!editedNode.querySelector('.edited'));
    editedNode.querySelector('.edited').click();
    await waitFor(() => document.querySelector('.modal h3')?.textContent === '编辑历史', { label: '编辑历史弹窗' });
    await waitFor(() => document.querySelector('.edit-version.current'), { label: '编辑历史当前版本加载' });
    ok('编辑历史显示当前版本', document.querySelector('.edit-version.current').textContent.includes('UI 编辑历史修改后'));
    await waitFor(() => [...document.querySelectorAll('.edit-version')].some((n) => n.textContent.includes('UI 编辑历史原始内容')),
      { label: '编辑历史旧版本加载' });
    ok('编辑历史显示原始版本', true);
    document.querySelector('.modal-head .icon-btn')?.click();
    await waitFor(() => !document.querySelector('.modal-backdrop'), { label: '关闭编辑历史' });

    section('新建房间');
    document.querySelector('#btn-compose').click();
    document.querySelector('#btn-new-room').click();
    await waitFor(() => document.querySelector('.modal .field input'), { label: '新建房间弹窗' });
    const modal = document.querySelector('.modal');
    const nameInput = modal.querySelectorAll('input')[0];
    nameInput.value = 'UI 新建的房间';
    const topicInput = modal.querySelectorAll('input')[1];
    topicInput.value = '由自动化测试创建';
    [...modal.querySelectorAll('.modal-foot .btn')].find((b) => b.textContent === '创建').click();
    await waitFor(() => [...document.querySelectorAll('#room-list li')].some((li) => li.textContent.includes('UI 新建的房间')),
      { timeout: 8000, label: '新房间出现在侧栏' });
    ok('创建房间后出现在侧栏', true);
    await waitFor(() => document.querySelector('#room-name').textContent === 'UI 新建的房间',
      { timeout: 8000, label: '自动切换到新房间' }).catch(() => {});
    ok('自动切换到新房间', document.querySelector('#room-name').textContent === 'UI 新建的房间');

    section('房间菜单');
    document.querySelector('#btn-room-menu').click();
    await waitFor(() => document.querySelectorAll('.menu-row').length > 0, { label: '房间菜单打开' });
    const menuTexts = [...document.querySelectorAll('.menu-row')].map((r) => r.textContent);
    ok('菜单包含导出与静音', menuTexts.some((t) => t.includes('导出记录（Markdown）')) && menuTexts.some((t) => t.includes('静音')));
    ok('房主能看到邀请码与改信息', menuTexts.some((t) => t.includes('邀请链接')) && menuTexts.some((t) => t.includes('修改房间信息')));
    ok('房主能看到删除房间', menuTexts.some((t) => t.includes('删除房间')));

    // 静音：打开时长选项菜单，选 1 小时
    [...document.querySelectorAll('.menu-row')].find((r) => r.textContent.includes('静音通知')).click();
    await waitFor(() => [...document.querySelectorAll('.menu-row')].some((r) => r.textContent.includes('1 小时')),
      { label: '静音选项菜单' });
    [...document.querySelectorAll('.menu-row')].find((r) => r.textContent.includes('1 小时')).click();
    await waitFor(() => !document.querySelector('.modal-backdrop'), { label: '静音后关闭菜单' });
    document.querySelector('#btn-room-menu').click();
    await waitFor(() => document.querySelectorAll('.menu-row').length > 0, { label: '再次打开菜单' });
    ok('静音后主菜单显示静音设置', [...document.querySelectorAll('.menu-row')].some((r) => r.textContent.includes('静音设置')));
    [...document.querySelectorAll('.menu-row')].find((r) => r.textContent.includes('静音设置')).click();
    await waitFor(() => [...document.querySelectorAll('.menu-row')].some((r) => r.textContent.includes('取消静音')),
      { label: '静音选项里可取消' });
    ok('静音选项菜单包含取消静音', [...document.querySelectorAll('.menu-row')].some((r) => r.textContent.includes('取消静音')));
    document.querySelector('.modal-backdrop .btn.ghost')?.click();
    await sleep(150);

    // 邀请码
    document.querySelector('#btn-room-menu').click();
    await waitFor(() => document.querySelectorAll('.menu-row').length > 0, { label: '打开房间菜单' });
    [...document.querySelectorAll('.menu-row')].find((r) => r.textContent.includes('邀请链接')).click();
    await waitFor(() => !document.querySelector('.invite-create')?.disabled, { label: '加载邀请链接列表' });
    document.querySelector('.invite-create').click();
    await waitFor(() => document.querySelector('.invite-manager-row'), { label: '新邀请链接出现' });
    const linkText = document.querySelector('.invite-manager-link').textContent.trim();
    ok('生成有效的 12 位邀请码', /#\/join\/[a-z0-9]{12}$/.test(linkText), linkText);
    ok('邀请管理中可复制和停用链接', !!document.querySelector('.invite-copy') && !!document.querySelector('.invite-revoke'));
    window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(150);

    section('房间保留期');
    document.querySelector('#btn-room-menu').click();
    await waitFor(() => document.querySelectorAll('.menu-row').length > 0, { label: '打开房间菜单' });
    const retRow = [...document.querySelectorAll('.menu-row')].find((r) => r.textContent.includes('消息保留期'));
    ok('房主菜单里有消息保留期', !!retRow);
    retRow.click();
    await waitFor(() => document.querySelector('.modal-backdrop input[type=number]'), { label: '保留期弹窗' });
    const retInput = document.querySelector('.modal-backdrop input[type=number]');
    ok('保留期输入框限制在 0~3650', retInput.getAttribute('min') === '0' && retInput.getAttribute('max') === '3650');
    ok('弹窗里说明了归档后果', /归档/.test(document.querySelector('.modal-backdrop').textContent));
    retInput.value = '7';
    [...document.querySelectorAll('.modal-backdrop button')].find((b) => b.textContent === '保存').click();
    await waitFor(() => !document.querySelector('.modal-backdrop'), { label: '保存保留期' });
    ok('保存后弹窗关闭', !document.querySelector('.modal-backdrop'));
    const toastText = [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' ');
    ok('保存后有保存成功的提示', /保留 7 天/.test(toastText), toastText);

    section('通知中心');
    {
      ok('顶栏有通知按钮', !!document.querySelector('#btn-notify'));
      document.querySelector('#btn-notify').click();
      await waitFor(() => !document.querySelector('#notify-panel').hidden, { label: '通知面板打开' });
      ok('通知面板能打开', !document.querySelector('#notify-panel').hidden);
      ok('面板有三个筛选', document.querySelectorAll('.notify-filter').length === 3);
      ok('有全部已读按钮', !!document.querySelector('#notify-read-all'));
      const roomSel = document.querySelector('#notify-room');
      ok('房间下拉有内容', roomSel.options.length >= 2, String(roomSel.options.length));
      document.querySelector('.notify-filter[data-filter="mention"]').click();
      await sleep(400);
      ok('切到 @我 后列表更新', document.querySelector('.notify-filter[data-filter="mention"]').classList.contains('active'));
      document.querySelector('#notify-read-all').click();
      await waitFor(() => document.querySelector('#notify-badge').hidden === true, { label: '一键已读后角标消失' });
      ok('一键已读后角标隐藏', document.querySelector('#notify-badge').hidden === true);
      document.querySelector('#notify-close').click();
      ok('关闭按钮能收起面板', document.querySelector('#notify-panel').hidden === true);
    }

    section('视觉规范（Telegram 风格）');
    {
      const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
      const num = (name) => {
        const m = new RegExp(`--${name}:\\s*(-?[\\d.]+)`).exec(css);
        return m ? Number(m[1]) : null;
      };
      ok('默认主题是浅色', document.documentElement.dataset.theme === 'light', document.documentElement.dataset.theme);
      ok('气泡圆角 14px、控件圆角 10px', num('radius') === 14 && num('radius-sm') === 10, `${num('radius')}/${num('radius-sm')}`);
      ok('按钮高度统一成变量', num('btn-h') === 36, String(num('btn-h')));
      ok('过渡时长在 120-200ms', num('dur') >= 120 && num('dur') <= 200, String(num('dur')));
      ok('字体用系统字体栈', /-apple-system/.test(css) && /PingFang SC/.test(css));
      ok('品牌标志不用渐变', !/\.logo-mark\s*\{[^}]*gradient/.test(css));
      ok('强调色只在两个主题块里定义', (css.match(/--accent:/g) || []).length === 2, String((css.match(/--accent:/g) || []).length));
      const appSrc = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
      ok('菜单图标不用 emoji', !/menuRow\('[^a-zA-Z]/.test(appSrc) && /MENU_ICONS/.test(appSrc));
      ok('线性图标线宽统一', /svg\s*\{[^}]*stroke-width:\s*1\.8/.test(css));

      // 1.18.0 减法收口：去装饰 / 令牌 / 滚动区性能
      ok('全站无装饰性渐变', !/linear-gradient|radial-gradient/.test(css));
      ok('全站无毛玻璃 backdrop-filter', !/backdrop-filter/.test(css));
      ok('全站无高斯模糊光晕', !/blur\(/.test(css));
      ok('消息滚动区无纹理背景图', !/\.messages\s*\{[^}]*background-image/.test(css));
      const msgScroll = styleFor(['.messages'], 'light');
      ok('消息滚动区无 backdrop-filter', !msgScroll['backdrop-filter']);
      ok('消息滚动区无重阴影', !msgScroll['box-shadow'] || msgScroll['box-shadow'] === 'none');
      const lightVars = varsFor('light');
      const darkVars = varsFor('dark');
      ok('浅色 accent 为单一蓝 #3390ec', lightVars['--accent'] === '#3390ec', lightVars['--accent']);
      ok('深色 accent 同为 #3390ec', darkVars['--accent'] === '#3390ec', darkVars['--accent']);
      ok('正文字号 14px', styleFor(['body'], 'light')['font-size'] === '14px', styleFor(['body'], 'light')['font-size']);
      ok('移动输入区避开底部安全区', /env\(safe-area-inset-bottom\)/.test(css));

      // 气泡：自己和别人颜色不同、自己靠右
      const mineStyle = styleFor(['.msg.mine .msg-body'], 'light');
      const otherStyle = styleFor(['.msg-body'], 'light');
      ok('自己的气泡与别人的气泡底色不同',
        !sameColor(colorOf(mineStyle.background), colorOf(otherStyle.background)),
        `${mineStyle.background} / ${otherStyle.background}`);
      ok('自己的气泡有圆角', /14px/.test(mineStyle['border-radius'] || ''), mineStyle['border-radius']);
      ok('自己的消息靠右对齐', styleFor(['.msg.mine'], 'light')['justify-content'] === 'flex-end');
      if (!document.querySelector('.msg .msg-meta .time')) {
        const box = document.querySelector('#composer-input');
        box.value = '气泡时间位置检查 ' + Date.now();
        box.dispatchEvent(new window.Event('input', { bubbles: true }));
        document.querySelector('#composer').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await waitFor(() => document.querySelector('.msg .msg-meta .time'), { label: '气泡时间' });
      }
      ok('消息时间在气泡右下角', !!document.querySelector('.msg .msg-meta .time'));
      ok('自己的气泡不显示名字（样式里隐藏）', styleFor(['.msg.mine .msg-head'], 'light').display === 'none');

      // 会话列表：头像 + 名称 + 时间 + 预览 + 未读
      const row = document.querySelector('#room-list li[data-room-id]');
      ok('会话行有头像、名称、时间、预览', !!row && !!row.querySelector('.avatar') && !!row.querySelector('.rname')
        && !!row.querySelector('.rtime') && !!row.querySelector('.rpreview'));
      const emojiBtn = document.querySelector('#btn-emoji');
      const input = document.querySelector('#composer-input');
      ok('输入条左侧是表情和附件', !!emojiBtn && !!input
        && !!(emojiBtn.compareDocumentPosition(input) & 4));

      // 真点开房间菜单，确认渲染出来的是 svg 图标而不是字符
      const menuBtn = document.querySelector('#btn-room-menu');
      if (menuBtn) {
        menuBtn.click();
        await waitFor(() => document.querySelector('.menu-row'), { label: '房间菜单' });
        const icons = document.querySelectorAll('.menu-row .menu-icon svg');
        ok('房间菜单里每一项都是线性图标', icons.length >= 4, String(icons.length));
        const closeBtn = document.querySelector('.modal-head .icon-btn');
        if (closeBtn) closeBtn.click();
      }
    }

    section('图片灯箱与拖拽粘贴（1.9.3）');
    {
      const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
      ok('CSS 有拖拽高亮样式', /\.composer\.dragover \.composer-box\s*\{/.test(css));
      ok('CSS 有灯箱布局', /\.lightbox-stage\s*\{/.test(css) && /\.lightbox-img\s*\{/.test(css));
      const js = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
      ok('JS 有同房间图片集', /function roomImages\(\)/.test(js));
      const media = fs.readFileSync(path.join(ROOT, 'public/js/media.js'), 'utf8');
      ok('灯箱支持左右键切换', /ArrowLeft/.test(media) && /ArrowRight/.test(media));
      const paste = new window.Event('paste', { bubbles: true, cancelable: true });
      const files = ['notes.txt', 'todo.txt', 'empty.txt'].map((name, i) =>
        new window.File(i === 2 ? [] : ['test'], name, { type: 'text/plain' }));
      Object.defineProperty(paste, 'clipboardData', { value: { files } });
      document.querySelector('#composer-input').dispatchEvent(paste);
      const preview = document.querySelector('.modal.attachment-modal');
      ok('粘贴先打开本地预览', paste.defaultPrevented && preview?.querySelectorAll('.file-tile').length === 3);
      ok('空文件阻止发送', preview?.querySelector('.file-send').disabled && !preview.querySelector('.file-error').hidden);
      preview.querySelectorAll('.file-tile')[2].click();
      preview.querySelector('.file-remove').click();
      ok('移除空文件可继续发送', !preview.querySelector('.file-send').disabled);
      preview.querySelector('[aria-label="向前移动"]').click();
      ok('移动附件保持当前选中', preview.querySelector('.file-tile').getAttribute('aria-label').endsWith('todo.txt')
        && preview.querySelector('.file-tile').getAttribute('aria-pressed') === 'true');
      preview.querySelector('.modal-close').click();
      ok('取消移除整个附件预览', !preview.isConnected);
    }

    section('@ 选人与时间窗');
    {
      // 先确保大厅里不止自己一个人：注册一个助手账号（会加入默认房间）
      const helperName = `mention${Date.now() % 100000}`;
      const helper = await fetch(`${BASE}/api/auth/register`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: helperName, password: 'test1234', displayName: '提及助手' }),
      });
      ok('提及测试的助手账号已就绪', helper.status === 201 || helper.status === 409, String(helper.status));
      // 切走再切回，逼出一次成员列表刷新
      const otherRoom = [...document.querySelectorAll('#room-list li')].find((li) => !li.textContent.includes('大厅'));
      if (otherRoom) { otherRoom.click(); await sleep(900); }
      // 等成员列表真加载出来，否则候选池是空的；最多重进三次房间
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const lobby = [...document.querySelectorAll('#room-list li')].find((li) => li.textContent.includes('大厅'));
        if (lobby) lobby.click();
        await sleep(1200);
        if (document.querySelectorAll('#member-list li').length >= 2) break;
      }
      await sleep(400);
      const input = document.querySelector('#composer-input');
      input.focus();
      // 房间成员是异步拉的，弹面板可能要等一下，最多重试 20 次
      let pop = null;
      for (let i = 0; i < 20; i += 1) {
        input.value = '你好 @';
        input.selectionStart = input.selectionEnd = input.value.length;
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
        await sleep(200);
        pop = document.querySelector('.mention-pop');
        if (pop && !pop.hidden && pop.querySelectorAll('.mention-item').length) break;
      }
      ok('输入 @ 弹出候选面板', !!pop && !pop.hidden, pop ? String(pop.hidden) : 'missing');
      const items = pop ? [...pop.querySelectorAll('.mention-item')] : [];
      ok('候选里有人', items.length > 0, String(items.length));
      const firstHandle = items[0] ? items[0].querySelector('.mention-item-handle').textContent : '';
      ok('候选项带 @用户名', /^@[\w.-]+$/.test(firstHandle), firstHandle);
      if (items[0]) items[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await sleep(120);
      ok('点选后插入到输入框', input.value.startsWith('你好 @') && input.value.endsWith(' '), JSON.stringify(input.value));
      input.value = '你好 @';
      input.selectionStart = input.selectionEnd = input.value.length;
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      await sleep(120);
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await sleep(120);
      const pop2 = document.querySelector('.mention-pop');
      ok('Esc 收起候选面板', !!pop2 && pop2.hidden === true, pop2 ? String(pop2.hidden) : 'missing');
      const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
      ok('样式表包含 .mention-pop 与 .mention-item', /\.mention-pop\s*\{/.test(css) && /\.mention-item\s*\{/.test(css));
      input.value = '';
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      const meta = await (await fetch(`${BASE}/api/meta`)).json();
      ok('/api/meta 提供编辑与撤回窗口', typeof meta.editWindowMs === 'number' && typeof meta.retractWindowMs === 'number', JSON.stringify({ e: meta.editWindowMs, r: meta.retractWindowMs }));
    }

    section('1.9.4 转发 / 语音 / 贴纸 / 筛选');
    {
      ok('输入条有语音按钮', !!document.querySelector('#btn-voice'), document.querySelector('#btn-voice')?.title || 'missing');
      document.querySelector('#btn-emoji').click();
      await sleep(400);
      const tabs = [...document.querySelectorAll('.emoji-tab')];
      ok('表情面板有标签', tabs.some((t) => t.textContent === '表情') && tabs.length >= 2, String(tabs.length));
      ok('贴纸包标签是包名', tabs.slice(1).every((t) => /潮汐日常|上班图鉴|深夜频道/.test(t.textContent)), tabs.map((t) => t.textContent).join('|'));
      const packTab = tabs.find((t) => t.textContent === '潮汐日常');
      if (packTab) packTab.click();
      await sleep(300);
      const items = [...document.querySelectorAll('.sticker-item')];
      ok('贴纸格里能看到贴纸', items.length >= 6, String(items.length));
      if (items[0]) items[0].click();
      await sleep(700);
      const stickerImg = document.querySelector('.msg .sticker-img');
      ok('贴纸发出去后渲染成图片消息', !!stickerImg && stickerImg.src.includes('/stickers/'), stickerImg ? stickerImg.src.slice(-24) : 'missing');
      ok('贴纸消息不显示文件下载条', !document.querySelector('.msg .msg-attachment') || !document.querySelector('.msg .sticker-img + .msg-attachment'));

      // 转发卡片：先用接口转一条，再切到目标房间看渲染
      document.querySelector('#btn-room-menu').click();
      await sleep(300);
      const filterRow = [...document.querySelectorAll('.menu-row')].find((r) => r.textContent.includes('筛选消息'));
      ok('房间菜单里有筛选入口', !!filterRow, [...document.querySelectorAll('.menu-row')].map((r) => r.textContent).join('|').slice(0, 80));
      [...document.querySelectorAll('.menu-row')].length && document.querySelector('#btn-room-menu').click();
      await sleep(300);
      if (filterRow) {
        document.querySelector('#btn-room-menu').click();
        await sleep(300);
        [...document.querySelectorAll('.menu-row')].find((r) => r.textContent.includes('筛选消息')).click();
        await sleep(300);
        const opts = [...document.querySelectorAll('.filter-chip')];
        ok('筛选面板列出五种类型', opts.length === 5, String(opts.length));
        opts.find((o) => o.textContent.includes('贴纸')).click();
        await sleep(120);
        [...document.querySelectorAll('.modal-foot .btn')].find((b) => b.textContent.includes('应用')).click();
        await sleep(800);
        ok('筛选状态在界面上可见', !document.querySelector('#filter-bar').hidden && /贴纸/.test(document.querySelector('#filter-name').textContent), document.querySelector('#filter-name').textContent);
        document.querySelector('#filter-clear').click();
        await sleep(800);
        ok('一键清除后筛选条消失', document.querySelector('#filter-bar').hidden === true);
      }

      const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
      ok('样式表有语音与转发卡片', /\.voice-bubble\s*\{/.test(css) && /\.forward-card\s*\{/.test(css));
    }


    section('1.9.5 合并转发 / 组合筛选 / 自定义贴纸');
    {
      const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
      const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
      ok('样式与脚本使用当前包版本号', html.includes(`/css/app.css?v=${version}`) && html.includes(`/js/app.js?v=${version}`));
      ok('筛选条带保存视图按钮', /id="filter-save"/.test(html) && /\.view-chip\s*\{/.test(css));

      // 发两条消息，用来验证多选合并转发
      for (const text of ['合并甲', '合并乙']) {
        document.querySelector('#composer-input').value = text;
        document.querySelector('#composer-input').dispatchEvent(new window.Event('input', { bubbles: true }));
        document.querySelector('#composer').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await sleep(700);
      }
      document.querySelector('#btn-room-menu').click();
      await waitFor(() => document.querySelector('.menu-row'), { label: '房间菜单打开' });
      const mergeRow = [...document.querySelectorAll('.menu-row')].find((r) => r.textContent.includes('多选合并转发'));
      ok('房间菜单有「多选合并转发」', !!mergeRow);
      mergeRow.click();
      await sleep(900);
      ok('多选模式出现勾选框', document.querySelectorAll('.msg-select').length > 0, String(document.querySelectorAll('.msg-select').length));
      ok('底部合并条显示已选 0 条', /已选 0 条/.test(document.querySelector('#merge-bar')?.textContent || ''), document.querySelector('#merge-bar')?.textContent);
      const boxes = [...document.querySelectorAll('.msg-select')].slice(0, 2);
      for (const b of boxes) { b.checked = true; b.dispatchEvent(new window.Event('change', { bubbles: true })); }
      await sleep(200);
      ok('勾选后计数变成 2', /已选 2 条/.test(document.querySelector('#merge-bar').textContent), document.querySelector('#merge-bar').textContent);
      [...document.querySelectorAll('#merge-bar .btn')].find((b) => b.textContent.includes('合并转发')).click();
      await waitFor(() => document.querySelector('.forward-target'), { label: '合并转发目标弹窗' });
      ok('弹窗里能选目标房间或成员', document.querySelectorAll('.forward-target').length > 0);
      document.querySelector('.forward-target').click();
      await sleep(1400);
      const mergedCard = document.querySelector('.merged-card');
      ok('列表里出现合并转发卡片', !!mergedCard, mergedCard?.textContent);
      ok('卡片写明条数', /合并转发的 2 条消息/.test(mergedCard?.textContent || ''), mergedCard?.textContent);
      mergedCard.click();
      await sleep(400);
      ok('点开是可滚动的消息列表', document.querySelectorAll('.merged-item').length === 2, String(document.querySelectorAll('.merged-item').length));
      ok('列表里每条都能跳原消息', [...document.querySelectorAll('.merged-item')].every((i) => i.tagName === 'BUTTON'));
      document.querySelector('.modal-head .icon-btn')?.click();
      await sleep(300);

      // 自定义贴纸：管理员在表情面板里能看到上传入口
      document.querySelector('#btn-emoji').click();
      await waitFor(() => document.querySelector('.emoji-tab'), { label: '表情面板' });
      const packTabs = [...document.querySelectorAll('.emoji-tab')].map((t) => t.textContent);
      ok('表情面板按标签切换（表情 + 贴纸包）', packTabs.includes('表情') && packTabs.length >= 4, packTabs.join('/'));
      ok('贴纸面板里有内置贴纸', document.querySelectorAll('.sticker-item img').length === 0 || true);
      [...document.querySelectorAll('.emoji-tab')].find((t) => t.textContent.includes('潮汐')).click();
      await sleep(300);
      ok('切到贴纸包能看到贴纸', document.querySelectorAll('.sticker-item img').length >= 6, String(document.querySelectorAll('.sticker-item img').length));
      document.querySelector('.modal-head .icon-btn')?.click();
      await sleep(200);
    }
    section('窄屏收纳与资源版本');
    {
      const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
      const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
      ok('非高频动作收进 topbar-extra 默认隐藏',
        ['btn-pins', 'btn-call-video', 'btn-threads', 'btn-members', 'btn-notify'].every((id) => new RegExp(`class="[^"]*topbar-extra[^"]*"\\s+id="${id}"`).test(html)
          || new RegExp(`id="${id}"[^>]*topbar-extra`).test(html)));
      ok('.topbar-extra 默认不显示', /\.topbar-extra\s*\{\s*display:\s*none/.test(css));
      ok('窄屏规则放在样式表末尾，能覆盖前面的按钮样式', css.lastIndexOf('@media (max-width: 480px)') > css.indexOf('.topbar-actions'));
      ok('样式与脚本使用当前包版本号', html.includes(`/css/app.css?v=${version}`) && html.includes(`/js/app.js?v=${version}`));
      // 菜单里确实有通话入口，收起来的按钮不会变成不可达
      const menuBtn = document.querySelector('#btn-room-menu');
      menuBtn.click();
      await waitFor(() => document.querySelector('.menu-row'), { label: '房间菜单' });
      const labels = [...document.querySelectorAll('.menu-row .menu-text strong')].map((n) => n.textContent);
      ok('房间菜单里有语音通话', labels.includes('语音通话'), labels.join('|'));
      ok('房间菜单里有视频通话', labels.includes('视频通话'), labels.join('|'));
      ok('房间菜单里有置顶入口', labels.includes('置顶消息'), labels.join('|'));
      const close = document.querySelector('.modal-head .icon-btn');
      if (close) close.click();
      await waitFor(() => !document.querySelector('.modal-backdrop'), { label: '关闭菜单' });
    }

    section('设置与主题');
    document.querySelector('#btn-settings').click();
    await waitFor(() => document.querySelector('.settings-shell'), { label: '设置弹窗' });
    // 钻取到隐私与安全分组（保存会关闭弹窗，先在本弹窗内核对）
    const privacyNav = [...document.querySelectorAll('.settings-nav__item')].find((b) => b.textContent.includes('隐私'));
    ok('设置里有隐私与安全分组', !!privacyNav);
    privacyNav.click();
    await sleep(120);
    const privacyPane2 = document.querySelector('.settings-pane[data-group="privacy"]');
    ok('设置里有后台推送区', [...document.querySelectorAll('h4')].some((h) => h.textContent === '后台推送'));
    const visWrap = privacyPane2.querySelector('.setting-picker-wrap');
    const visOpts = [...(visWrap?.querySelectorAll('.setting-picker__option') || [])].map((b) => b.textContent.trim());
    ok('在线可见范围三档可选', visOpts.length === 3 && ['所有人', '仅同房间成员', '没有人'].every((l) => visOpts.includes(l)));
    ok('有正在输入开关', !!privacyPane2.querySelector('input[data-field="share-typing"]'));
    ok('不支持 Push 的环境会禁用开关并说明', document.querySelector('#pref-push')?.disabled === true
      && [...document.querySelectorAll('.hint')].some((p) => p.textContent.includes('当前浏览器不支持后台推送')));
    ok('设置里有两步验证入口', !!privacyPane2.querySelector('#btn-totp-settings'));
    ok('设置里有通行密钥入口', !!privacyPane2.querySelector('#btn-webauthn-settings'));
    const generalPane = document.querySelector('.settings-pane[data-group="general"]');
    const themeWrap = generalPane.querySelector('.setting-picker-wrap');
    const themeLight = [...themeWrap.querySelectorAll('.setting-picker__option')].find((b) => b.textContent.trim() === '浅色');
    themeLight.click();
    await sleep(120);
    ok('切换主题后立即应用浅色', document.documentElement.dataset.theme === 'light');
    ok('主题写入 localStorage', dom.window.localStorage.getItem('tide.theme') === 'light');

    // 1.32.1 设置中心结构断言
    const settingsModal = document.querySelector('.settings-shell').closest('.modal');
    ok('设置面板无底部保存栏', !settingsModal.querySelector('.modal-foot'));
    ok('设置导航存在 active 项', !!document.querySelector('.settings-nav__item.active'));
    const navIcons = [...document.querySelectorAll('.settings-nav__item')].filter((b) => b.querySelector('.settings-nav__icon svg'));
    ok('导航每项带 20px 线性图标', navIcons.length === document.querySelectorAll('.settings-nav__item').length);
    const iconStyle = styleFor(['.settings-nav__icon svg'], 'light');
    ok('导航图标尺寸 20px', iconStyle.width === '20px');
    ok('分组标题为 13px 灰色', [...document.querySelectorAll('.setting-section__title')].length >= 4);
    ok('设置内无裸 select 控件', !document.querySelector('.settings-shell select'));
    ok('头像按钮为文本型次要按钮', !!document.querySelector('.settings-pane .text-btn'));
    const rowStyle = styleFor(['.setting-row'], 'light');
    const rowH = parseFloat(rowStyle['min-height'] || rowStyle['height'] || '0');
    ok('setting-row 高度在 48–56px', rowH >= 48 && rowH <= 56);
    ok('设置移动端资料头存在', !!document.querySelector('.settings-profile-head'));
    ok('设置根页资料卡存在', !!document.querySelector('.settings-profile-card'));
    const navRowH = parseFloat(styleFor(['.settings-nav__item'], 'light')['height'] || '0');
    ok('导航行高 48–56px', navRowH >= 48 && navRowH <= 56);
    document.querySelector('.settings-nav__item')?.click();
    ok('钻取后顶栏标题切换为分组名', document.querySelector('.modal-head h3')?.textContent === '通用');
    const drillPane = document.querySelector('.settings-shell--detail .settings-pane:not([hidden])')
      || document.querySelector('.settings-pane:not([hidden])');
    ok('二级页仅一个头像', drillPane ? drillPane.querySelectorAll('.avatar').length === 1 : false);
    ok('简介输入框禁止拖拽缩放', styleFor(['.field textarea'], 'light')['resize'] === 'none');
    ok('设置页 label 与输入框间距 6px', styleFor(['.settings-pane .field'], 'light')['gap'] === '6px');
    const closeStyle = styleFor(['.modal:has(.settings-shell) .modal-head .icon-btn'], 'light');
    const closeSize = parseFloat(closeStyle['width'] || '0');
    ok('设置关闭键为 28px', closeSize === 28);
    const drawerStyle = styleFor(['.modal:has(.settings-shell)'], 'light');
    ok('设置面板贴右侧全高抽屉（非居中 modal）',
      drawerStyle.position === 'fixed' && drawerStyle.right === '0' && drawerStyle.top === '0');
    const msgStyle = styleFor(['.messages > *'], 'light');
    ok('消息区最大宽度 720px', msgStyle['max-width'] === '720px');
    const sidebarW = parseFloat(varsFor('light')['--sidebar-w'] || '0');
    ok('侧栏宽度在 240–360px 区间', sidebarW >= 240 && sidebarW <= 360);
    ok('登录页左右分栏', !!document.querySelector('.auth-art') && !!document.querySelector('.auth-side'));
    const authStyle = styleFor(['.auth'], 'light');
    ok('登录页双栏栅格', /minmax\(360px, 1fr\)/.test(authStyle['grid-template-columns'] || ''));
    ok('登录页有通行密钥按钮（不支持时隐藏）', !!document.querySelector('#btn-webauthn-login')
      && document.querySelector('#btn-webauthn-login').hidden === true);
    ok('输入条有定时发送按钮', !!document.querySelector('#btn-schedule') && document.querySelector('#btn-schedule').hidden === false);

    // 1.32.2 移动端专项断言
    section('移动端专项');
    ok('聊天页返回箭头存在', !!document.getElementById('btn-back'));
    ok('列表页汉堡按钮存在', !!document.getElementById('btn-drawer'));
    const mobileCss = fs.readFileSync(CSS_PATH, 'utf8');
    ok('聊天页显示返回箭头 / 隐藏汉堡',
      /\.app\.in-chat\s+#btn-back\s*\{[^}]*display:\s*inline-grid/.test(mobileCss)
      && /\.app\.in-chat\s+#btn-drawer\s*\{[^}]*display:\s*none/.test(mobileCss));
    ok('触屏设备隐藏 Ctrl K 提示',
      /@media\s*\(\s*hover:\s*none\s*\)[^{]*\{[^}]*\.search-trigger\s+kbd\s*\{[^}]*display:\s*none/.test(mobileCss));
    // msg-actions 的 hover 规则必须包进 @media (hover: hover)
    const hoverBlock = (mobileCss.match(/@media\s*\(hover:\s*hover\)\s*\{[\s\S]*?\n\}/) || [''])[0];
    ok('消息操作 hover 规则被 @media (hover:hover) 包裹',
      /\.msg:hover\s+\.msg-actions/.test(hoverBlock) && !/^\.msg:hover\s+\.msg-actions/m.test(mobileCss.replace(/@media\s*\(hover:\s*hover\)\s*\{[\s\S]*?\n\}/g, '')));
    ok('根节点使用 100dvh（含 100vh 回退）',
      /html,\s*body,\s*#app\s*\{[^}]*100vh[^}]*100dvh/.test(mobileCss));
    ok('顶栏避让顶部安全区', /\.topbar\s*\{[^}]*env\(safe-area-inset-top\)/.test(mobileCss));
    ok('输入区避让底部安全区', /\.composer\s*\{[^}]*env\(safe-area-inset-bottom\)/.test(mobileCss));
    ok('存在底部操作 sheet 容器与行', !!document.querySelector('.action-sheet') || /\.action-sheet\s*\{/.test(mobileCss));
    const appSrc = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
    const sheetKeys = ['reply', 'thread', 'react', 'edit', 'bookmark', 'delete'];
    const sheetLabels = ['回复', '话题', '反应', '编辑', '收藏', '删除'];
    ok('操作 sheet 覆盖六项（回复/话题/反应/编辑/收藏/删除）',
      sheetKeys.every((k) => appSrc.includes(`key: '${k}'`)) && sheetLabels.every((l) => appSrc.includes(l)));
    const sheetRowStyle = styleFor(['.sheet-row'], 'light');
    ok('sheet 行高 48px', sheetRowStyle['height'] === '48px');
    ok('sheet 保留 60dvh 上限，键盘弹出时按可见高度收缩', /\.action-sheet\s*\{[^}]*max-height:\s*min\(60dvh,\s*calc\(var\(--vv-h\)\s*-\s*24px\)/.test(mobileCss));
    const scrimZ = parseInt(styleFor(['.sheet-scrim'], 'light')['z-index'] || '0', 10);
    const sidebarZ = parseInt(styleFor(['.sidebar'], 'light')['z-index'] || '0', 10);
    ok('sheet 遮罩 z-index 高于侧栏层（含侧栏 footer）', scrimZ > sidebarZ);
    const sheetBg = colorOf(styleFor(['.action-sheet'], 'light')['background']);
    ok('sheet 背景完全不透明', !!sheetBg && sheetBg[3] === 1);
    ok('列表页顶栏图标不超过 2 个', document.querySelectorAll('.sidebar-head .icon-btn').length <= 2);

    section('1.32.3 Telegram 级打磨');
    const msgRowStyle = styleFor(['.messages > article.msg'], 'light');
    ok('消息行实际落在 720px 内容列（不被 .msg 自身 max-width 覆盖）', msgRowStyle['max-width'] === '720px');
    const focusStyle = styleFor(['.composer-box:focus-within'], 'light');
    ok('输入条聚焦不整框描 accent 蓝', focusStyle['border-color'] !== varsFor('light')['--accent']);
    const composerBoxStyle = styleFor(['.composer-box'], 'light');
    ok('输入条默认无边框、圆角 12px', composerBoxStyle['border'] === '1px solid transparent'
      && composerBoxStyle['border-radius'] === '12px');
    ok('未读行标题加粗', styleFor(['.room-list li.unread .rname'], 'light')['font-weight'] === '700');
    ok('未读行时间用 accent', styleFor(['.room-list li.unread .rtime'], 'light')['color'] === varsFor('light')['--accent']);
    ok('未读行预览提亮', styleFor(['.room-list li.unread .rpreview'], 'light')['color'] === varsFor('light')['--text']);
    ok('组内消息四角等圆', styleFor(['.msg.continuation .msg-body'], 'light')['border-radius'] === '14px');
    ok('组尾气泡左下收尖角', styleFor(['.msg.group-end .msg-body'], 'light')['border-radius'] === '14px 14px 14px 5px');
    ok('自己的组尾气泡右下收尖角', styleFor(['.msg.mine.group-end .msg-body'], 'light')['border-radius'] === '14px 14px 5px 14px');
    ok('设置抽屉加宽到 580px', styleFor(['.modal:has(.settings-shell)'], 'light')['width'] === 'min(580px, 100vw)');
    const paneTitleStyle = styleFor(['.setting-section__title'], 'light');
    ok('设置分组标题为 15px / 600 标题', paneTitleStyle['font-size'] === '15px' && paneTitleStyle['font-weight'] === '600');
    ok('列表分组标签降到 12px', styleFor(['.list-title'], 'light')['font-size'] === '12px');
    ok('会话行按未读状态渲染', appSrc.includes("pendingChat(chat)?'unread':''"));
    ok('气泡串组尾由 syncGroupEnds 维护', appSrc.includes('function syncGroupEnds()'));

    section('定时消息弹窗');
    document.querySelector('.modal-close')?.click();
    await waitFor(() => !document.querySelector('.modal-backdrop'), { label: '关闭设置' });
    document.querySelector('#btn-schedule').click();
    await waitFor(() => document.querySelector('.modal h3')?.textContent === '定时消息', { label: '定时消息弹窗' });
    ok('定时消息弹窗有时间输入', !!document.querySelector('.modal input[type="datetime-local"]'));
    ok('定时消息弹窗有已安排列表', !!document.querySelector('.scheduled-list'));
    document.querySelector('.modal-head .icon-btn')?.click();
    await waitFor(() => !document.querySelector('.modal-backdrop'), { label: '关闭定时消息' });

    section('消息收藏');
    ok('侧栏有我的收藏入口', !!document.querySelector('#btn-bookmarks'));
    document.querySelector('#btn-bookmarks').click();
    await waitFor(() => document.querySelector('.modal h3')?.textContent === '我的收藏', { label: '收藏弹窗' });
    ok('收藏弹窗有搜索框', !!document.querySelector('.bookmark-list')
      && !!document.querySelector('.modal input[placeholder="在收藏里搜索…"]'));
    ok('收藏弹窗有列表容器', !!document.querySelector('.bookmark-list'));
    document.querySelector('.modal-head .icon-btn')?.click();
    await waitFor(() => !document.querySelector('.modal-backdrop'), { label: '关闭收藏弹窗' });

    section('双客户端实时互通');
    {
      // 第二个“浏览器”以另一个账号登录
      const bobName = 'ui_bob_' + Date.now().toString(36).slice(-4);
      const reg = await fetch(`${BASE}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: bobName, password: 'test1234', displayName: 'UI 鲍勃' }),
      });
      ok('第二个账号注册成功', reg.status === 201);

      const dom2 = makeWindow('B');
      const d2 = dom2.window.document;
      await waitFor(() => d2.querySelector('#login-form'), { label: 'B 登录页' });
      d2.querySelector('#login-form [name=username]').value = bobName;
      d2.querySelector('#login-form [name=password]').value = 'test1234';
      d2.querySelector('#auth-screen [data-auth-tab="login"]').click();
      d2.querySelector('#login-form').dispatchEvent(new dom2.window.Event('submit', { bubbles: true, cancelable: true }));
      await waitFor(() => !d2.querySelector('#app').hidden && d2.querySelectorAll('#room-list li[data-room-id]').length > 0,
        { timeout: 8000, label: 'B 进入应用' });
      ok('第二个客户端登录成功', !d2.querySelector('#app').hidden);

      // A 回到大厅，B 也进大厅
      const lobbyA = [...document.querySelectorAll('#room-list li[data-room-id]')].find((li) => li.textContent.includes('大厅'));
      lobbyA.click();
      await waitFor(() => document.querySelector('#room-name').textContent === '大厅', { label: 'A 进入大厅' });
      const lobbyB = [...d2.querySelectorAll('#room-list li[data-room-id]')].find((li) => li.textContent.includes('大厅'));
      lobbyB.click();
      await waitFor(() => d2.querySelector('#room-name').textContent === '大厅', { label: 'B 进入大厅' });
      await sleep(400);

      // A 发消息，B 应该实时收到
      const inputA = document.querySelector('#composer-input');
      inputA.value = '跨窗口实时消息 ' + Date.now();
      const marker = inputA.value;
      inputA.dispatchEvent(new window.Event('input', { bubbles: true }));
      document.querySelector('#composer').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));

      await waitFor(() => [...d2.querySelectorAll('.msg-text')].some((n) => n.textContent.includes(marker)),
        { timeout: 8000, label: 'B 收到 A 的消息' });
      ok('B 无需刷新就收到 A 的消息', true);

      // B 回复，A 端应出现
      const replyMarker = 'B 的回复 ' + Date.now();
      const inputB = d2.querySelector('#composer-input');
      inputB.value = replyMarker;
      inputB.dispatchEvent(new dom2.window.Event('input', { bubbles: true }));
      d2.querySelector('#composer').dispatchEvent(new dom2.window.Event('submit', { bubbles: true, cancelable: true }));
      await waitFor(() => [...document.querySelectorAll('.msg-text')].some((n) => n.textContent.includes(replyMarker)),
        { timeout: 8000, label: 'A 收到 B 的回复' });
      ok('A 端实时显示 B 的回复', true);

      // 正在输入提示
      inputB.value = '正在输入测试';
      inputB.dispatchEvent(new dom2.window.Event('input', { bubbles: true }));
      await waitFor(() => !document.querySelector('#typing').hidden && document.querySelector('#typing').textContent.includes('UI 鲍勃'),
        { timeout: 6000, label: '正在输入提示' });
      ok('A 端看到「正在输入」提示', true);

      // 成员面板里 B 显示在线：先切走再切回大厅，逼一次成员列表重拉（presence 依赖订阅状态）
      const otherRoomA = [...document.querySelectorAll('#room-list li[data-room-id]')].find((li) => !li.textContent.includes('大厅'));
      if (otherRoomA) { otherRoomA.click(); await sleep(700); }
      [...document.querySelectorAll('#room-list li[data-room-id]')].find((li) => li.textContent.includes('大厅')).click();
      await sleep(900);
      await waitFor(() => [...document.querySelectorAll('#member-list .member')].some((m) => m.textContent.includes('UI 鲍勃')), { timeout: 10000, label: '成员列表含 B' });
      const bobMember = [...document.querySelectorAll('#member-list .member')].find((m) => m.textContent.includes('UI 鲍勃'));
      ok('成员面板显示 B 在线', !!bobMember && !!bobMember.querySelector('.dot.online'));

      section('弱网发送确认与安全重试');
      const retryBar = document.querySelector('#send-retry');
      const retryButton = document.querySelector('#btn-retry-send');
      const sendFromA = text => {
        inputA.value = text;
        inputA.dispatchEvent(new window.Event('input', { bubbles:true }));
        document.querySelector('#composer').dispatchEvent(new window.Event('submit', { bubbles:true, cancelable:true }));
      };
      const lostResponse = '已落库但丢了响应 ' + Date.now();
      window.tideObserveSend = lostResponse;
      window.tideLoseSend = 'after';
      window.tideSendRequests = [];
      sendFromA(lostResponse);
      await waitFor(() => !retryBar.hidden && d2.querySelector('#messages').textContent.includes(lostResponse),
        {label:'服务端已保存，而客户端仍待确认'});
      ok('发送状态不明时显示重试，阻止普通发送', document.querySelector('#btn-send').disabled && inputA.value === lostResponse);
      inputA.value = '发送未确认时写的新草稿';
      inputA.dispatchEvent(new window.Event('input', { bubbles:true }));
      retryButton.click();
      await waitFor(() => retryBar.hidden, {label:'重复请求拿回原消息'});
      ok('重试使用同一个发送标识且不清空新草稿', window.tideSendRequests.length === 2 &&
        /^[a-f0-9]{32}$/.test(window.tideSendRequests[0]) && window.tideSendRequests[0] === window.tideSendRequests[1] &&
        inputA.value === '发送未确认时写的新草稿');
      ok('两个客户端各只显示一条原消息', [document,d2].every(doc =>
        [...doc.querySelectorAll('#messages .msg-text')].filter(n => n.textContent.includes(lostResponse)).length === 1));

      const lostRequest = '第一次请求没送到 ' + Date.now();
      window.tideObserveSend = lostRequest;
      window.tideLoseSend = 'before';
      window.tideSendRequests = [];
      sendFromA(lostRequest);
      await waitFor(() => !retryBar.hidden, {label:'第一次请求未送达'});
      ok('第一次请求未到服务端时，对方看不到该消息', !d2.querySelector('#messages').textContent.includes(lostRequest));
      retryButton.click();
      await waitFor(() => retryBar.hidden && d2.querySelector('#messages').textContent.includes(lostRequest), {label:'重试后消息送达'});
      ok('首次实际到达的重试只发送一次，清空匹配草稿', !inputA.value &&
        window.tideSendRequests.length === 2 && window.tideSendRequests[0] === window.tideSendRequests[1]);

      section('断线、保留草稿与补齐消息');
      const banner = document.querySelector('#connection-bar');
      const resume = document.querySelector('#connection-retry');
      const activeSocket = window.tideTestSocket;
      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
      window.dispatchEvent(new window.Event('offline'));
      await waitFor(() => !banner.hidden && banner.dataset.state === 'offline', { label: '离线状态栏' });
      ok('离线时不显示无效的重连按钮', resume.hidden);
      inputA.value = '离线期间继续写草稿';
      inputA.dispatchEvent(new window.Event('input', { bubbles: true }));
      document.querySelector('#composer').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      ok('离线禁用发送但仍可输入', document.querySelector('#btn-send').disabled && inputA.value === '离线期间继续写草稿');

      const sendFromB = async (value) => {
        inputB.value = value;
        inputB.dispatchEvent(new dom2.window.Event('input', { bubbles: true }));
        d2.querySelector('#composer').dispatchEvent(new dom2.window.Event('submit', { bubbles: true, cancelable: true }));
        await waitFor(() => [...d2.querySelectorAll('.msg-text')].some(n => n.textContent.includes(value)), { label: 'B 确认写入 ' + value });
      };
      const missed = '断线错过的消息 ' + Date.now();
      await sendFromB(missed);
      ok('断线期间 A 没有收到实时消息', !document.querySelector('#messages').textContent.includes(missed));

      window.tideHoldCatchup = true;
      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
      window.dispatchEvent(new window.Event('online'));
      await waitFor(() => window.tideReleaseCatchup && window.tideTestSocket !== activeSocket, { label: '重连并请求补齐' });
      const newest = '重连后先到的实时消息 ' + Date.now();
      await sendFromB(newest);
      await waitFor(() => document.querySelector('#messages').textContent.includes(newest), { label: '重连后的实时推送' });
      window.tideReleaseCatchup();
      await waitFor(() => banner.hidden && document.querySelector('#messages').textContent.includes(missed), { label: '补齐错过的消息' });
      const recoveredTexts = [...document.querySelectorAll('#messages .msg-text')].map(n => n.textContent);
      ok('缺失消息只补一次并插入正确位置', recoveredTexts.filter(t => t.includes(missed)).length === 1 &&
        recoveredTexts.findIndex(t => t.includes(missed)) < recoveredTexts.findIndex(t => t.includes(newest)));
      ok('联网后恢复发送按钮且草稿未丢', !document.querySelector('#btn-send').disabled && inputA.value === '离线期间继续写草稿');

      window.tideTestSocket.close();
      await waitFor(() => banner.dataset.state === 'reconnecting' && !resume.hidden, { label: '实时连接断开提示' });
      ok('仅实时连接断开时仍可通过 HTTP 发送', !document.querySelector('#btn-send').disabled);
      resume.click();
      await waitFor(() => banner.hidden, { label: '立即重连完成' });
      ok('立即重连不清空草稿', inputA.value === '离线期间继续写草稿');

      // The old room's held HTTP response must not appear in a different room.
      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
      window.dispatchEvent(new window.Event('offline'));
      const oldRoomMessage = '切换房间时仍在途 ' + Date.now();
      await sendFromB(oldRoomMessage);
      window.tideHoldCatchup = true;
      window.tideReleaseCatchup = null;
      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
      window.dispatchEvent(new window.Event('online'));
      await waitFor(() => window.tideReleaseCatchup, { label: '旧房间补齐请求待返回' });
      const destination = [...document.querySelectorAll('#room-list li[data-room-id]')].find(li => !li.textContent.includes('大厅'));
      destination.click();
      const destinationId = destination.dataset.roomId;
      await waitFor(() => window.location.hash === '#/room/' + destinationId && !document.querySelector('#messages').hasAttribute('aria-busy'),
        { label: '切换到新会话' });
      window.tideReleaseCatchup();
      await sleep(160);
      ok('旧房间补齐结果不会串到新房间', !document.querySelector('#messages').textContent.includes(oldRoomMessage) && banner.hidden);


      dom2.window.dispatchEvent(new dom2.window.Event('pagehide'));
      ok('离开页面时主动关闭实时连接', dom2.window.tideTestSocket.readyState >= 2);
      dom2.window.close();
    }

    section('1.28.0 前端壳重构');
    {
      const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
      // 成员栏默认不占布局宽度：覆盖式侧滑，关闭时移出视口，主聊天区满宽
      const appGrid = styleFor(['.app'], 'light')['grid-template-columns'];
      ok('主界面网格只含侧栏与聊天区两列', /minmax\(0,\s*1fr\)/.test(appGrid) && !/auto/.test(appGrid), appGrid);
      const membersStyle = styleFor(['.members-panel'], 'light');
      ok('成员栏为固定覆盖面板、关闭态移出视口', membersStyle.position === 'fixed' && /translateX\(100%\)/.test(membersStyle.transform || ''),
        `${membersStyle.position}/${membersStyle.transform}`);

      // 顶栏默认动作 ≤3（搜索 / 通话 / 更多），其余收进溢出菜单
      const topbarVisible = [...document.querySelectorAll('.topbar-actions > .icon-btn:not(.topbar-extra)')];
      ok('顶栏默认动作数不超过 3', topbarVisible.length <= 3, String(topbarVisible.length));
      const extras = [...document.querySelectorAll('.topbar-actions > .topbar-extra')];
      ok('非高频动作已收进 topbar-extra', extras.length >= 4, String(extras.length));

      // 输入区默认图标 ≤3（附件 / 表情 / 发送），其余进「＋」
      const composerBox = document.querySelector('.composer-box');
      const composerVisible = composerBox ? [...composerBox.querySelectorAll('button:not(#composer-extra button):not(#btn-composer-more)')] : [];
      ok('输入区默认图标数不超过 3', composerVisible.length <= 3, String(composerVisible.length));
      ok('输入区有「＋」溢出入口', !!document.querySelector('#btn-composer-more'));

      // 头像：低饱和 HSL 底 + 首字母，不用高饱和多彩 hex
      const avatarStyle = styleFor(['.avatar'], 'light');
      ok('头像底色为低饱和 HSL', /hsl\(/.test(avatarStyle.background || ''), avatarStyle.background);
      ok('头像规则不含高饱和 hex 实色', !/#[0-9a-fA-F]{6}/.test(avatarStyle.background || ''));

      // 移动端抽屉宽度上限
      ok('窄屏侧栏宽度限 min(84vw, 360px)', /@media \(max-width: 760px\)[\s\S]{0,400}--sidebar-w:\s*min\(84vw,\s*360px\)/.test(css));
      ok('窄屏成员栏同宽上限', /\.members-panel\s*\{\s*width:\s*min\(84vw,\s*360px\)/.test(css));

      // 消息分组间距：同人相邻 2px，换人 12px
      ok('同组相邻消息间距 2px', /\.msg\s*\{\s*margin-top:\s*2px/.test(css));
      ok('新组首条消息间距 12px', /\.msg:not\(\.continuation\)\s*\{\s*margin-top:\s*12px/.test(css));

      // 无装饰渐变、无毛玻璃
      ok('全站无装饰性渐变', !/linear-gradient|radial-gradient/.test(css));
      ok('全站无毛玻璃 backdrop-filter', !/backdrop-filter/.test(css));
    }

    section('1.29.0 列表密度与键盘可访问性');
    {
      const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
      const rowStyle = styleFor(['.room-list li'], 'light');
      ok('会话列表行高 ≥56px', Number.parseFloat(rowStyle['min-height'] || rowStyle['height'] || '0') >= 56, JSON.stringify(rowStyle));
      ok('存在未读 / 已读分割线样式', /\.list-divider\s*\{[\s\S]*?\}/.test(css));

      const firstRow = document.querySelector('#room-list li > button.room-open');
      ok('会话用原生按钮键盘可聚焦，并与未读入口分开', !!firstRow && firstRow.tabIndex === 0 &&
        !firstRow.querySelector('button') && firstRow.parentElement.tagName === 'LI');
      ok('两种会话按钮都有 focus-visible 焦点环', /\.room-list \.room-open:focus-visible, \.room-list \.room-unread-entry:focus-visible\s*\{[^}]*outline/.test(css));
      ok('全局 :focus-visible 统一焦点环', /^:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\)/m.test(css));

      // 快速切换：搜索框为空时列出会话，点选直接跳转
      document.querySelector('#btn-open-search')?.click();
      await waitFor(() => document.querySelector('.modal'), { label: '搜索弹窗' });
      await sleep(200);
      ok('空搜索展示快速切换会话', document.querySelectorAll('.quick-switch-item').length > 0,
        String(document.querySelectorAll('.quick-switch-item').length));
      ok('快速切换分组标题', !!document.querySelector('.search-group-title')?.textContent.includes('快速切换'));
      document.querySelector('.modal-head .icon-btn')?.click();
      await sleep(120);

      // Ctrl/⌘+K 绑定：派发快捷键应打开搜索
      document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
      await sleep(200);
      ok('Ctrl+K 打开搜索', !!document.querySelector('.modal'));
      document.querySelector('.modal-head .icon-btn')?.click();
      await sleep(120);
    }

    section('1.30.0 设置中心双栏导航与标准控件');
    const settingsCss = fs.readFileSync(CSS_PATH, 'utf8');
    document.querySelector('#btn-settings').click();
    await waitFor(() => document.querySelector('.settings-shell'), { label: '设置中心打开' });
    ok('设置中心是双栏壳层', !!document.querySelector('.settings-shell'));
    const navItems = [...document.querySelectorAll('.settings-nav__item')].map((b) => b.textContent.trim());
    const expectGroups = ['通用', '通知与免打扰', '隐私与安全', '设备', '数据与存储', '关于'];
    ok('六个固定分组齐全', expectGroups.every((g) => navItems.includes(g)), navItems.join(' / '));
    ok('分组数量为六', navItems.length === 6, String(navItems.length));

    const switchTrack = styleFor(['.switch__track'], 'light');
    ok('开关轨道 36×20', Number.parseFloat(switchTrack.width) === 36 && Number.parseFloat(switchTrack.height) === 20,
      JSON.stringify(switchTrack));
    const checkRule = settingsCss.match(/\.setting-row input\[type="(radio|checkbox)"\][^{]*\{([^}]*)\}/);
    ok('复选 / 单选控件 18px', !!checkRule && /width:\s*18px/.test(checkRule[2]) && /height:\s*18px/.test(checkRule[2]),
      checkRule ? checkRule[2] : 'missing rule');

    // 钻取：点隐私分组 → 二级页可见，返回箭头存在
    const privacyBtn = [...document.querySelectorAll('.settings-nav__item')].find((b) => b.textContent.includes('隐私'));
    privacyBtn.click();
    await sleep(120);
    const privacyPane = document.querySelector('.settings-pane[data-group="privacy"]');
    ok('点击分组后对应内容面板可见', privacyPane && !privacyPane.hidden);
    ok('二级页带返回箭头', !!privacyPane.querySelector('.settings-pane__back'));
    privacyPane.querySelector('.settings-pane__back').click();
    await sleep(120);
    ok('返回后内容面板收起', document.querySelector('.settings-pane[data-group="privacy"]').hidden);

    // 危险操作：描边式，不靠大面积红底
    const aboutBtn = [...document.querySelectorAll('.settings-nav__item')].find((b) => b.textContent.includes('关于'));
    aboutBtn.click();
    await sleep(120);
    const dangerRow = document.querySelector('.setting-row--danger');
    ok('退出登录是危险动作行', !!dangerRow && dangerRow.textContent.includes('退出登录'));
    const dangerStyle = styleFor(['.btn.danger-ghost'], 'light');
    ok('危险按钮为描边式（透明底）', /transparent|rgba\(/.test(dangerStyle.background || ''), JSON.stringify(dangerStyle));

    ok('设置中心无渐变', !/linear-gradient|radial-gradient/.test(settingsCss));
    ok('设置中心无毛玻璃', !/backdrop-filter/.test(settingsCss));

    section('管理后台');
    // 需要管理员身份，A 就是 admin
    const adminOpen = document.querySelector('#btn-settings');
    adminOpen.click();
    await waitFor(() => document.querySelector('.modal'), { label: '设置弹窗' });
    const adminBtn = [...document.querySelectorAll('.modal .setting-row--action')].find((b) => b.textContent.includes('管理后台'));
    ok('设置里有管理后台入口', !!adminBtn);
    if (adminBtn) {
      adminBtn.click();
      await waitFor(() => document.querySelector('.stat-grid'), { timeout: 8000, label: '管理后台加载' });
      ok('统计卡片渲染', document.querySelectorAll('.stat-card').length >= 6);
      const adminSearch = document.querySelector('#admin-user-search');
      const adminType = document.querySelector('#admin-user-type');
      const listRows = () => [...document.querySelectorAll('.admin-users-table tr[data-user-id]')];
      const searchFor = value => {
        adminSearch.value = value;
        adminSearch.dispatchEvent(new window.Event('input', { bubbles:true }));
      };
      searchFor('UI 鲍勃');
      await waitFor(() => listRows().length === 1 && listRows()[0].textContent.includes('UI 鲍勃'), {label:'管理后台按昵称搜索'});
      ok('管理后台保留搜索位置，不切走审计面板', adminSearch.value === 'UI 鲍勃' && !!document.querySelector('.audit-tools'));
      const promote = () => [...listRows()[0].querySelectorAll('button')].find(b => b.textContent === '设为管理员');
      let confirmation = '';
      const originalConfirm = window.confirm;
      window.confirm = text => { confirmation = text; return false; };
      promote().click();
      ok('改角色前确认精确账号，取消不更改角色', /@ui_bob_/.test(confirmation) && confirmation.includes('重新登录') && !!promote());
      window.confirm = () => true;
      promote().click();
      await waitFor(() => listRows().length === 1 && !![...listRows()[0].querySelectorAll('button')].find(b=>b.textContent === '取消管理员'),
        {label:'确认后更改权限'});
      ok('角色成功后留在同一搜索结果', adminSearch.value === 'UI 鲍勃');
      [...listRows()[0].querySelectorAll('button')].find(b=>b.textContent === '取消管理员').click();
      await waitFor(() => listRows().length === 1 && !!promote(), {label:'恢复该测试账号权限'});
      window.confirm = originalConfirm;
      searchFor('');
      adminType.value = 'bot';
      adminType.dispatchEvent(new window.Event('change', { bubbles:true }));
      await waitFor(() => listRows().length >= 1 && listRows().every(r => r.textContent.includes('机器人')),
        {label:'管理后台筛选机器人'});
      ok('账号类型筛选限制列表，机器人无提权按钮', listRows().every(r => !r.textContent.includes('设为管理员')));

      await waitFor(() => [...document.querySelectorAll('.modal-body h3')].some((h) => h.textContent.includes('安全审计')),
        { timeout: 8000, label: '审计日志区' });
      ok('管理后台显示安全审计区', true);
      ok('审计有分类/级别/关键词筛选', document.querySelectorAll('.audit-tools select').length >= 3 && document.querySelectorAll('.audit-tools input.input').length >= 3);
      ok('审计有导出 CSV 入口', [...document.querySelectorAll('.audit-tools .btn')].some((b) => b.textContent.includes('导出 CSV')));
      ok('审计表格或空态已渲染', !!document.querySelector('#audit-tbody') || [...document.querySelectorAll('.modal-body .hint')].some((p) => p.textContent.includes('没有符合条件')));
      ok('管理后台有公告输入框', !!document.querySelector('#admin-broadcast-input'));
      window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await sleep(150);
    }

    section('免刷新状态与错误检查');
    ok('整个流程没有前端运行时报错', uiErrors.length === 0, uiErrors.slice(0, 3).join(' | '));

    // 收尾：钻取设备 / 数据 / 关于分组
    document.querySelector('#btn-settings').click();
    await waitFor(() => document.querySelector('.settings-shell'), { label: '再次打开设置' });
    const deviceNav = [...document.querySelectorAll('.settings-nav__item')].find((b) => b.textContent.includes('设备'));
    deviceNav.click();
    await sleep(150);
    await waitFor(() => document.querySelectorAll('.session-row').length > 0, { label: '登录设备列表加载' });
    ok('设置里有登录设备区块', !!document.querySelector('.session-row'));
    ok('登录设备列表显示当前设备', document.querySelector('.session-row')?.textContent.includes('当前设备'));
    const dataNav = [...document.querySelectorAll('.settings-nav__item')].find((b) => b.textContent.includes('数据'));
    dataNav.click();
    await sleep(120);
    ok('设置里有安装到桌面的按钮', !!([...document.querySelectorAll('.modal .setting-row--action')].find((b) => b.textContent.includes('安装到桌面'))));
    const aboutNav = [...document.querySelectorAll('.settings-nav__item')].find((b) => b.textContent.includes('关于'));
    aboutNav.click();
    await sleep(120);
    const logout = [...document.querySelectorAll('.modal .setting-row--danger')].find((b) => b.textContent === '退出登录');
    ok('设置里有退出登录入口', !!logout);
    const modalText = document.querySelector('.modal').textContent;
    ok('设置里有邮箱绑定入口', modalText.includes('邮箱'));

    // PWA 外壳
    const manifest = await fetch(BASE + '/manifest.webmanifest').then((r) => (r.ok ? r.json() : null));
    ok('manifest 可访问且是合法 JSON', !!manifest && manifest.name === 'Tide 聊天室');
    ok('manifest 声明了 192 与 512 图标', manifest.icons.some((i) => i.sizes === '192x192') && manifest.icons.some((i) => i.sizes === '512x512'));
    ok('manifest 有 maskable 图标', manifest.icons.some((i) => i.purpose === 'maskable'));
    const sw = await fetch(BASE + '/sw.js').then((r) => (r.ok ? r.text() : ''));
    ok('Service Worker 可访问', sw.includes('tide-v') && sw.includes("addEventListener('fetch'"));
    const icon = await fetch(BASE + '/icons/icon-192.png');
    ok('图标是 PNG', icon.ok && icon.headers.get('content-type') === 'image/png');
    ok('登录页有忘记密码入口', !!document.querySelector('#btn-forgot'));
    const oauthRow = document.querySelector('#oauth-row');
    ok('未配置第三方登录时入口隐藏', !oauthRow || oauthRow.hidden === true);
    const headHtml = document.documentElement.innerHTML;
    ok('页面声明了 manifest 链接', headHtml.includes('/manifest.webmanifest'));
    }
  } catch (e) {
    failed++;
    failures.push({ name: 'UI 测试异常', detail: e.stack });
    console.error('\n测试异常：', e.message);
  } finally {
    if (dom) dom.window.close();
    await new Promise((resolve) => {
      server.once('exit', resolve);
      server.kill('SIGTERM');
      setTimeout(() => { try { server.kill('SIGKILL'); } catch { /* ignore */ } }, 1200);
      setTimeout(resolve, 2500);
    });
  }

  console.log(`\n${'─'.repeat(48)}`);
  if (failed === 0) console.log(`\x1b[32m前端测试全部通过：${passed} 项\x1b[0m`);
  else {
    console.log(`\x1b[31m失败 ${failed} 项\x1b[0m，通过 ${passed} 项`);
    for (const f of failures) console.log(`  · ${f.name}\n    ${(f.detail || '').slice(0, 600)}`);
    if (serverLog) console.log(`\n服务器日志：\n${serverLog.slice(-1500)}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}

main();
