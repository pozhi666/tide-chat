import { api } from './api.js';
import { el, escapeHtml, fullTime } from './util.js';
import { looksEncrypted } from './crypto.js';

export function highlight(text, q) {
  const body = String(text || '');
  const needle = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!needle) return escapeHtml(body.slice(0, 300));
  const pattern = new RegExp(needle, 'ig');
  const start = Math.max(0, body.search(pattern) - 32);
  const excerpt = body.slice(start, start + 220);
  // 先按原文分段，再分别转义，防止匹配到 HTML 实体内部。
  let last = 0;
  let html = start ? '…' : '';
  for (const match of excerpt.matchAll(pattern)) {
    html += escapeHtml(excerpt.slice(last, match.index)) + '<mark>' + escapeHtml(match[0]) + '</mark>';
    last = match.index + match[0].length;
  }
  return html + escapeHtml(excerpt.slice(last)) + (start + excerpt.length < body.length ? '…' : '');
}

const chatName = c => c.isDm ? c.contactAlias || c.peer?.displayName || '私信' : c.name;
const option = ([value, text]) => el('option', { value, text });
const icon = path => el('span', { class: 'search-icon', html: `<svg viewBox="0 0 24 24" aria-hidden="true">${path}</svg>` });

export function showSearch({ roomId, currentOnly, chats, actions, avatar, openModal, go, history, personAvatar, profile, relationship }) {
  const input = el('input', { type: 'search', maxlength: 100, autocomplete: 'off', 'aria-label': '搜索关键词',
    role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'search-options', 'aria-autocomplete': 'list' });
  const scope = el('select', { 'aria-label': '搜索范围' }, [
    option(['all', '全部']),
    option(['people','用户']),
    roomId ? option([roomId, '仅当前房间']) : null,
    option(['bookmarks', '我的收藏']),
  ]);
  if (currentOnly && roomId) scope.value = String(roomId);
  const results = el('div', { class: 'search-results', role: 'listbox', id: 'search-options', 'aria-label': '搜索结果' });
  const feedback = el('p', { class: 'search-status', role: 'status' });
  const kind = el('select', { 'aria-label': '消息类型' }, [
    ['', '全部类型'], ['text', '文本'], ['image', '图片'], ['album', '相册'], ['file', '文件'], ['link', '链接'],
  ].map(option));
  const author = el('input', { type: 'text', placeholder: '作者昵称 / 用户名', 'aria-label': '作者' });
  const from = el('input', { type: 'date', 'aria-label': '开始日期' });
  const to = el('input', { type: 'date', 'aria-label': '结束日期' });
  const mine = el('input', { type: 'checkbox' });
  const filters = el('div', { class: 'search-filters', hidden: true, id: 'search-filter-panel' }, [
    el('div', { class: 'search-filter-row' }, [
      kind, author,
      el('label', { class: 'search-date' }, ['从', from]),
      el('label', { class: 'search-date' }, ['到', to]),
      el('label', { class: 'row' }, [mine, '只看我参与的']),
      el('button', { class: 'mini-btn', text: '清空筛选', onclick: () => {
        kind.value = author.value = from.value = to.value = '';
        mine.checked = false;
        run();
      } }),
    ]),
  ]);
  const toggle = el('button', { class: 'btn ghost search-toggle', type: 'button',
    'aria-controls': filters.id, 'aria-expanded': 'false', onclick: () => {
      filters.hidden = !filters.hidden;
      toggle.setAttribute('aria-expanded', String(!filters.hidden));
    } });
  const keyboard = el('div', { class: 'search-keys' }, [
    el('kbd', { text: '↑ ↓' }), '选择', el('kbd', { text: 'Enter' }), '打开', el('kbd', { text: 'Esc' }), '关闭',
  ]);
  let timer, controller, selected = -1;
  let items = [];
  const cancel = () => {
    clearTimeout(timer);
    controller?.abort();
  };
  const { close, modal } = openModal({
    title: '搜索', wide: true, modalClass: 'search-modal', onClose: cancel,
    body: [
      el('div', { class: 'search-toolbar' }, [
        el('div', { class: 'search-input-wrap' }, [
          icon('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'), input,
        ]), scope, toggle,
      ]), filters, results, feedback, keyboard,
    ],
  });
  if (history && currentOnly) {
    modal.querySelector('.modal-head h3').after(el('button', {
      type:'button', class:'history-entry', text:'浏览聊天记录', onclick:()=>{close();history();},
    }));
  }
  const heading = text => results.append(el('div', { class: 'search-group-title', role: 'presentation', text }));
  function add(className, children, activate, dismiss = true) {
    const index = items.length;
    const button = el('button', {
      type: 'button', class: className, role: 'option', id: 'result-' + index, tabindex: '-1',
      'aria-selected': 'false', onclick: () => { if (dismiss) close(); activate(); },
    }, children);
    items.push(button);
    results.append(button);
  }
  function select(index, scroll = false) {
    items[selected]?.setAttribute('aria-selected', 'false');
    selected = index;
    const item = items[index];
    if (!item) return input.removeAttribute('aria-activedescendant');
    item.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', item.id);
    if (scroll) item.scrollIntoView({ block: 'nearest' });
  }
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || !items.length) return;
    if (e.key === 'Enter' && selected >= 0) {
      e.preventDefault();
      items[selected].click();
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      select((selected + (e.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length, true);
    }
  });

  function renderLocal(q) {
    const match = s => (s || '').toLowerCase().includes(q.toLowerCase());
    const matches = chats.filter(c => match(chatName(c)) || (c.isDm && (match(c.peer?.username) || match(c.peer?.displayName))));
    const quick = actions.filter(a => match(a.label) || match(a.hint));
    if (matches.length) heading(q ? '会话' : '快速切换会话');
    for (const c of matches.slice(0, q ? 12 : 5)) {
      const desc = c.isDm ? '私信' : (c.kind === 'channel' ? '频道' : '房间');
      add('quick-switch-item', [
        avatar(c), el('strong', { html: highlight(chatName(c), q) }),
        el('small', { text: c.id === roomId ? '当前会话' : desc }),
      ], () => go(c.id));
    }
    if (quick.length) heading('快捷操作');
    for (const a of quick) add('quick-switch-item search-action', [
      icon(a.svg), el('strong', { html: highlight(a.label, q) }), el('small', { text: a.hint }),
    ], a.run);
  }
  async function people(q, signal, only) {
    const query = q.replace(/^@/, '').trim();
    if (!query) return;
    try {
      const {users} = await api.get('/api/directory?q=' + encodeURIComponent(query), {signal});
      if (signal.aborted || !modal.isConnected) return;
      const rows = only ? users : users.slice(0, 4);
      if (rows.length) heading('用户 · ' + rows.length);
      for (const user of rows) {
        add('quick-switch-item person-result', [
          personAvatar(user),
          el('span',{class:'person-result-name'},[
            el('strong',{html:highlight(user.displayName,query)}),
            el('span',{html:'@' + highlight(user.username,query)}),
          ]),
          el('small',{text:relationship(user.id)}),
        ], () => profile(user));
      }
      if (!only && users.length > rows.length) add('quick-switch-item more-people',
        [el('strong',{text:'查看更多用户 ›'})], () => { scope.value="people"; run(); input.focus(); }, false);
      if (selected < 0 && items.length) select(0);
      if (only) feedback.textContent = rows.length ? '' : '没有找到用户，请检查昵称或用户名';
    } catch (e) {
      if (!signal.aborted) feedback.textContent = '暂时无法查找用户，请稍后重试';
    }
  }
  async function remote(q, params, signal, directory) {
    const bookmarks = scope.value === 'bookmarks';
    const path = bookmarks ? '/api/bookmarks' : scope.value === 'all' ? '/api/search' : `/api/rooms/${scope.value}/search`;
    try {
      const [response] = await Promise.all([api.get(path + '?' + params, { signal }), directory]);
      if (signal.aborted || !modal.isConnected) return;
      const hits = bookmarks ? response.bookmarks : response.messages;
      feedback.textContent = hits.length || items.length ? '' : '没有匹配的' + (bookmarks ? '收藏' : '消息');
      if (!hits.length) return;
      heading((bookmarks ? '收藏' : '消息') + ' · ' + hits.length);
      for (const m of hits) {
        const room = chats.find(c => c.id === m.roomId);
        add('search-hit', [
          el('div', { class: 'meta' }, [
            el('span', { class: 'room', text: room ? chatName(room) : m.roomName || '私信' }),
            el('span', { text: m.user?.displayName || '系统' }),
            el('time', { text: fullTime(m.createdAt) }),
          ]),
          el('p', { html: looksEncrypted(m.body) ? '加密消息' : highlight(m.body, q) || '附件' }),
        ], () => go(m.roomId, m.id));
      }
      if (selected < 0) select(0);
    } catch (e) {
      if (!signal.aborted) feedback.textContent = e.message;
    }
  }
  function run() {
    cancel();
    select(-1);
    results.replaceChildren();
    results.scrollTop = 0;
    items = [];
    const q = input.value.trim();
    const bookmarks = scope.value === 'bookmarks';
    const all = scope.value === 'all';
    const count = [author.value.trim(), kind.value, from.value, to.value, mine.checked].filter(Boolean).length;
    toggle.textContent = count ? `筛选 (${count})` : '筛选';
    const only = scope.value === 'people';
    toggle.hidden = bookmarks || only;
    if (bookmarks || only) { filters.hidden = true; toggle.setAttribute('aria-expanded', 'false'); }
    input.placeholder = only ? '昵称或 @用户名' : bookmarks ? '在收藏里搜索…' : all && !count ? '搜索用户、会话和消息…' : '搜索消息内容…';
    if (all && !count && !q.startsWith('@')) renderLocal(q);
    if (items.length) select(0);
    feedback.textContent = '';
    if (only && (!q || q==='@')) {
      feedback.textContent='输入昵称或 @用户名查找用户';
      return;
    }
    if (!q && !bookmarks) {
      if (!items.length) feedback.textContent = '输入关键词查找消息';
      return;
    }
    if (!only && !bookmarks && from.value && to.value && from.value > to.value) {
      feedback.textContent = '开始日期不能晚于结束日期';
      return;
    }
    const params = new URLSearchParams({ q });
    if (!bookmarks) {
      if (author.value.trim()) params.set('author', author.value.trim());
      if (kind.value) params.set('kind', kind.value);
      if (from.value) params.set('from', new Date(from.value + 'T00:00:00').getTime());
      if (to.value) params.set('to', new Date(to.value + 'T23:59:59.999').getTime());
      if (mine.checked) params.set('mineOnly', '1');
    }
    feedback.textContent = '搜索中…';
    controller = new AbortController();
    const { signal } = controller;
    timer = setTimeout(async () => {
      const directory = only || (all && !count && q && q!=='@') ? people(q,signal,only) : null;
      if (!only && !signal.aborted) await remote(q,params,signal,directory);
    }, 230);
  }

  for (const node of [scope, kind, mine, from, to]) node.addEventListener('change', run);
  for (const node of [author, input]) {
    node.addEventListener('input', e => e.isComposing ? cancel() : run());
    node.addEventListener('compositionend', run);
  }
  run();
  input.focus();
}
