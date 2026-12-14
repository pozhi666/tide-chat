import { el, fullTime } from './util.js';
import { uploadFile } from './uploader.js';

export function bytesLabel(n) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0, v = n || 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)) + ' ' + units[i];
}

export const isPicture = mime => /^image\//.test(mime) && mime !== 'image/svg+xml';
const svg = path => '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="' + path + '"/></svg>';
const left = 'm15 5-7 7 7 7', right = 'm9 5 7 7-7 7';
const plus = 'M5 12h14M12 5v14';
const button = (label, path, onclick, cls = '') => el('button', {
  type: 'button', class: 'icon-btn ' + cls, title: label, 'aria-label': label, html: svg(path), onclick,
});
const documentIcon = () => el('span', { class: 'file-symbol',
  html: svg('M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 13h8M8 17h5') });

export function previewFiles({ files, destination, limit, albumMax, captionMax, openModal, sendGroup }) {
  const entries = [];
  const controller = new AbortController();
  const { signal } = controller;
  let current = 0, busy = false, sent = 0;
  const heading = el('strong', { text: destination });
  const total = el('span');
  const stage = el('div', { class: 'file-stage' });
  const filename = el('strong');
  const size = el('span');
  const strip = el('div', { class: 'file-strip', role: 'group', 'aria-label': '附件顺序' });
  const picker = el('input', { type: 'file', multiple: true, hidden: true });
  const add = button('继续添加', plus, () => picker.click(), 'file-add');
  const before = button('向前移动', left, () => move(-1));
  const after = button('向后移动', right, () => move(1));
  const remove = button('移除附件', 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7', () => {
    release(entries.splice(current, 1)[0]);
    if (!entries.length) return dialog.close();
    select(Math.min(current, entries.length - 1));
  }, 'file-remove');
  const merge = el('input', { type: 'checkbox', checked: true });
  const option = el('label', { class: 'file-merge' }, [merge, '连续图片合并为相册']);
  const caption = el('textarea', { class: 'file-caption', rows: 2, maxlength: captionMax,
    'aria-label': '附件说明', placeholder: '添加说明（选填）' });
  const error = el('div', { class: 'file-error', role: 'alert', hidden: true });
  const status = el('span', { role: 'status' });
  const progress = el('progress', { max: 1, value: 0, 'aria-label': '上传进度' });
  const meter = el('div', { class: 'file-meter', hidden: true }, [status, progress]);
  const send = el('button', { type: 'button', class: 'btn primary file-send', onclick: submit });
  const cancel = el('button', { type: 'button', class: 'btn ghost', text: '取消', onclick: () => dialog.close() });
  const dialog = openModal({
    title: '发送附件', modalClass: 'attachment-modal',
    body: [
      el('div', { class: 'file-destination' }, ['发送至 ', heading, total]), stage,
      el('div', { class: 'file-row' }, [el('div', { class: 'file-name' }, [filename, size]), before, after, remove]),
      el('div', { class: 'file-tray' }, [strip, add, picker]), option, caption, error,
    ],
    footer: [meter, cancel, send],
    onClose() { controller.abort(); entries.forEach(release); },
  });

  function release(entry) {
    if (entry.url) URL.revokeObjectURL(entry.url);
  }

  function append(files) {
    if (busy || signal.aborted || !files.length) return;
    const start = entries.length;
    for (const file of files) {
      const issue = !file.size ? '文件为空' : file.size > limit ? '超过 ' + bytesLabel(limit) + ' 上限' : '';
      const image = isPicture(file.type);
      const url = image && !issue && URL.createObjectURL ? URL.createObjectURL(file) : null;
      entries.push({ file, url, image, issue });
    }
    select(start);
  }

  function move(step) {
    const target = current + step;
    if (busy || !entries[target]) return;
    [entries[target], entries[current]] = [entries[current], entries[target]];
    select(target, true);
  }

  function select(index, focus = false) {
    current = index;
    const item = entries[index];
    const n = entries.length;
    const problem = entries.findIndex(e => e.issue);
    error.hidden = problem < 0;
    if (problem >= 0) error.textContent = '第 ' + (problem + 1) + ' 个' + entries[problem].issue + '，请移除后再发送。';
    send.disabled = busy || problem >= 0;
    send.textContent = busy ? '发送中' : '发送 (' + n + ')';
    total.textContent = n + ' 个 · ' + bytesLabel(entries.reduce((s, e) => s + e.file.size, 0));
    filename.textContent = filename.title = item.file.name;
    size.textContent = bytesLabel(item.file.size);
    before.hidden = after.hidden = n === 1;
    before.disabled = busy || !index;
    after.disabled = busy || index === n - 1;
    remove.disabled = add.disabled = merge.disabled = caption.disabled = busy;
    option.hidden = albumMax < 2 || !entries.some((e, i) => e.image && entries[i + 1]?.image);
    caption.placeholder = n > 1 ? '为第一条消息添加说明（选填）' : '添加说明（选填）';
    const preview = item.url ? el('img', { src: item.url, alt: item.file.name }) : documentIcon();
    preview.onerror = () => {
      if (preview.isConnected) stage.replaceChildren(documentIcon(), el('span', { text: '无法预览此图片' }));
    };
    stage.replaceChildren(preview);
    if (!item.url) stage.append(el('span', { text: item.file.name }));
    strip.replaceChildren(...entries.map((entry, i) => el('button', {
      type: 'button', class: 'file-tile', disabled: busy, 'aria-pressed': String(i === index),
      'aria-label': (i + 1) + '. ' + entry.file.name, title: entry.file.name, onclick: () => select(i, true),
    }, [entry.url ? el('img', { src: entry.url, alt: '', loading: 'lazy' }) : documentIcon(),
      el('span', { class: 'file-index', text: entry.issue ? '!' : i + 1 })])));
    const tile = strip.children[index];
    if (focus) tile.focus({ preventScroll: true });
    strip.scrollLeft = tile.offsetLeft - (strip.clientWidth - tile.offsetWidth) / 2;
  }

  async function submit() {
    if (busy || send.disabled || signal.aborted) return;
    busy = true;
    select(current);
    meter.hidden = false;
    cancel.textContent = '停止';
    progress.value = 0;
    const count = entries.length;
    try {
      // 先完成全部上传，再按顺序发消息。保留已上传的引用供重试。
      for (let i = 0; i < count; i++) {
        current = i;
        const entry = entries[i];
        if (entry.att) continue;
        entry.att = await uploadFile(entry.file, { signal, onProgress(ratio, info) {
          progress.value = (i + ratio) / count;
          const phase = info.phase === 'hashing' ? '校验' : info.phase === 'merging' ? '合并' : info.resumed ? '续传' : '上传';
          status.textContent = phase + ' ' + (i + 1) + '/' + count + ' · ' + Math.round(progress.value * 100) + '%';
        } });
        if (signal.aborted) return;
      }
      progress.value = 1;
      while (entries.length && !signal.aborted) {
        current = 0;
        let length = 1;
        if (merge.checked && isPicture(entries[0].att.mime)) {
          while (length < albumMax && isPicture(entries[length]?.att?.mime)) length++;
        }
        status.textContent = '正在发送 · 剩余 ' + entries.length + ' 个';
        await sendGroup(entries.slice(0, length).map(e => e.att), caption.value.trim(), !sent, signal);
        if (signal.aborted) return;
        entries.splice(0, length).forEach(release);
        sent += length;
        caption.value = '';
      }
      dialog.close();
    } catch (e) {
      if (signal.aborted) return;
      busy = false;
      meter.hidden = true;
      cancel.textContent = '取消';
      select(current);
      error.hidden = false;
      error.textContent = (sent ? '已发送 ' + sent + ' 个。' : '') + (e.message || '发送失败，请重试');
      error.scrollIntoView?.({ block: 'nearest' });
      send.textContent = '重试 (' + entries.length + ')';
    }
  }

  picker.onchange = () => { append(picker.files); picker.value = ''; };
  dialog.modal.addEventListener('dragover', e => e.preventDefault());
  dialog.modal.addEventListener('drop', e => { e.preventDefault(); append(e.dataTransfer.files); });
  dialog.modal.addEventListener('paste', e => {
    if (e.clipboardData?.files?.length) { e.preventDefault(); append(e.clipboardData.files); }
  });
  dialog.modal.addEventListener('keydown', e => {
    if (!e.isComposing && (e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); submit(); }
  });
  append(files);
  dialog.modal.tabIndex = -1;
  dialog.modal.focus({ preventScroll: true });
}

export function viewImages(images, index, openModal) {
  const stage = el('div', { class: 'lightbox-stage' });
  const counter = el('span', { class: 'lightbox-counter', 'aria-live': 'polite' });
  const info = el('div', { class: 'lightbox-meta' });
  const download = el('a', { class: 'btn', text: '下载原图' });
  const prev = button('上一张', left, () => go(-1), 'lightbox-prev');
  const next = button('下一张', right, () => go(1), 'lightbox-next');
  const less = button('缩小', 'M5 12h14', () => zoom(scale - 0.5));
  const more = button('放大', plus, () => zoom(scale + 0.5));
  const reset = el('button', { type: 'button', class: 'lightbox-reset', title: '恢复大小', onclick: () => zoom(1) });
  const hint = el('span', { class: 'lightbox-hint', role: 'status' });
  let img, scale, x, y, touch;
  prev.hidden = next.hidden = images.length === 1;
  const { modal } = openModal({
    title: '查看图片', wide: true, modalClass: 'lightbox-modal',
    body: [el('div', { class: 'lightbox' }, [stage, prev, next, hint]), info],
    footer: [counter, less, reset, more, download],
    onClose: () => document.removeEventListener('keydown', onKey),
  });
  function zoom(value) {
    scale = Math.min(4, Math.max(1, value));
    const dx = Math.max(0, (img.offsetWidth * scale - stage.clientWidth) / 2);
    const dy = Math.max(0, (img.offsetHeight * scale - stage.clientHeight) / 2);
    x = Math.max(-dx, Math.min(x, dx));
    y = Math.max(-dy, Math.min(y, dy));
    img.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + scale + ')';
    stage.classList.toggle('zoomed', scale > 1);
    reset.textContent = Math.round(scale * 100) + '%';
    less.disabled = scale === 1;
    more.disabled = scale === 4;
  }
  function go(step) {
    index = (index + step + images.length) % images.length;
    const cur = images[index];
    modal.querySelector('h3').textContent = download.download = cur.filename || '图片';
    download.href = cur.url;
    counter.textContent = (index + 1) + ' / ' + images.length;
    const msg = cur.owner;
    info.textContent = [msg?.user?.displayName || msg?.user?.username, msg?.createdAt && fullTime(msg.createdAt)].filter(Boolean).join(' · ');
    hint.textContent = '加载中…';
    const picture = el('img', { class: 'lightbox-img', alt: cur.filename, draggable: 'false' });
    picture.onload = () => { if (img === picture) hint.textContent = ''; };
    picture.onerror = () => {
      if (img !== picture) return;
      picture.hidden = true;
      hint.textContent = '图片加载失败，可尝试下载原图';
    };
    img = picture;
    stage.replaceChildren(img);
    img.src = cur.url;
    touch = null;
    x = y = 0;
    zoom(1);
  }
  function onKey(e) {
    if (e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
    if (e.key === 'ArrowLeft') go(-1);
    else if (e.key === 'ArrowRight') go(1);
    else if (e.key === '+' || e.key === '=') zoom(scale + 0.5);
    else if (e.key === '-') zoom(scale - 0.5);
    else if (e.key === '0') zoom(1);
    else return;
    e.preventDefault();
  }
  stage.ondblclick = () => zoom(scale > 1 ? 1 : 2);
  stage.onpointerdown = e => {
    if (!e.isPrimary || e.button !== 0) return;
    stage.setPointerCapture(e.pointerId);
    touch = { id: e.pointerId, x: e.clientX, y: e.clientY, startX: x, startY: y };
  };
  stage.onpointermove = e => {
    if (touch?.id !== e.pointerId || scale === 1) return;
    x = touch.startX + e.clientX - touch.x;
    y = touch.startY + e.clientY - touch.y;
    zoom(scale);
  };
  stage.onpointerup = e => {
    if (touch?.id !== e.pointerId) return;
    const dx = e.clientX - touch.x;
    if (scale === 1 && images.length > 1 && Math.abs(dx) > Math.max(45, Math.abs(e.clientY - touch.y))) go(dx < 0 ? 1 : -1);
    touch = null;
  };
  stage.onpointercancel = () => { touch = null; };
  document.addEventListener('keydown', onKey);
  go(0);
}
