/* 编辑与发送按会话隔离。计时器只引用对应的记录，不读取当前页面的输入框。 */
import { api } from './api.js';

export function createDrafts({ update, warn }) {
  const rooms = new Map();
  function get(id) {
    if (!rooms.has(id)) rooms.set(id, { body: '', revision: 0, dirty: false });
    return rooms.get(id);
  }

  function replace(id, body) {
    const entry = get(id);
    entry.revision++;
    entry.body = body;
    update(id, body);
  }

  async function load(id) {
    const entry = get(id);
    if (entry.dirty || entry.sending || entry.saving) return;
    const revision = entry.revision;
    try {
      const { draft } = await api.get(`/api/rooms/${id}/draft`);
      if (rooms.get(id) === entry && revision === entry.revision) replace(id, draft?.body || '');
    } catch { /* 暂时离线时保留本页副本 */ }
  }

  function receive(id, body) {
    const entry = get(id);
    if (!entry.dirty && !entry.saving && !entry.sending) replace(id, body || '');
  }

  function edit(id, body) {
    const entry = get(id);
    entry.body = body;
    entry.revision++;
    entry.dirty = true;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => flush(id), 800);
  }

  async function flush(id) {
    const entry = rooms.get(id);
    if (!entry || !entry.dirty || entry.sending || entry.saving) return;
    clearTimeout(entry.timer);
    const { revision, body } = entry;
    entry.saving = api.put(`/api/rooms/${id}/draft`, { body });
    try {
      await entry.saving;
      if (entry.revision === revision) entry.dirty = false;
    } catch (err) {
      if (rooms.get(id) === entry && entry.revision === revision) warn(err.message + '，草稿暂留在本页');
    } finally {
      entry.saving = null;
      if (entry.revision !== revision && rooms.get(id) === entry) flush(id);
    }
  }

  // 发送会清除服务端草稿，必须排在同房间未完成的 PUT 之后、下一段输入的 PUT 之前。
  async function send(id, text, post, { unconfirmed } = {}) {
    const entry = get(id);
    if (entry.sending) return;
    clearTimeout(entry.timer);
    entry.sending = true;
    entry.dirty = false;
    replace(id, '');
    const revision = entry.revision;
    try {
      if (entry.saving) await entry.saving.catch(() => {});
      if (rooms.get(id) !== entry) return;
      return await post();
    } catch (err) {
      if (rooms.get(id) === entry) {
        if (unconfirmed?.(err)) {
          // Don't upload an already-possibly-sent message as a new shared draft.
          // Keep newer edits independent; the composer retains the retry envelope.
          if (entry.revision === revision) replace(id, text);
        } else {
          const restored = entry.revision === revision || !entry.body ? text : text + '\n' + entry.body;
          replace(id, restored);
          entry.dirty = true;
        }
      }
      throw err;
    } finally {
      entry.sending = false;
      if (rooms.get(id) === entry && entry.dirty) flush(id);
    }
  }

  function clear() {
    rooms.forEach((entry) => clearTimeout(entry.timer));
    rooms.clear();
  }
  return { load, receive, edit, flush, send, clear, body: id => rooms.get(id)?.body || '',
    sending: id => !!rooms.get(id)?.sending };
}
