/* 按账号、房间、话题隔离；只保存在当前标签页，不同步到服务端。 */
const KEY = 'tide.thread-drafts.v1';
const MAX_DRAFTS = 24;
const MAX_LENGTH = 32768;
const KEY_PATTERN = /^\d+\/\d+\/\d+$/;

export function createThreadDrafts(readStorage = () => globalThis.sessionStorage) {
  const items = new Map();
  try {
    const saved = JSON.parse(readStorage()?.getItem(KEY) || '[]');
    if (Array.isArray(saved)) {
      for (const row of saved.slice(-MAX_DRAFTS)) {
        if (Array.isArray(row) && typeof row[0] === 'string' && KEY_PATTERN.test(row[0]) &&
            typeof row[1] === 'string' && row[1].length && row[1].length <= MAX_LENGTH) {
          items.set(row[0], { text: row[1] });
        }
      }
    }
  } catch { /* 禁用存储时仍在本页内记住草稿 */ }

  function persist() {
    try {
      const storage = readStorage();
      if (items.size) storage?.setItem(KEY, JSON.stringify([...items].map(([key, entry]) => [key, entry.text])));
      else storage?.removeItem(KEY);
    } catch { /* 不影响聊天或发送 */ }
  }

  return {
    read(key) { return items.get(key); },
    write(key, text) {
      if (typeof key !== 'string' || !KEY_PATTERN.test(key)) return;
      items.delete(key);
      if (text) {
        items.set(key, { text: text.slice(0, MAX_LENGTH) });
        if (items.size > MAX_DRAFTS) items.delete(items.keys().next().value);
      }
      persist();
    },
    clearIfCurrent(key, sent) {
      if (!sent || items.get(key) !== sent) return false;
      items.delete(key);
      persist();
      return true;
    },
    forgetRoom(accountId, roomId) {
      const prefix = `${accountId}/${roomId}/`;
      let changed = false;
      for (const key of items.keys()) {
        if (key.startsWith(prefix)) { items.delete(key); changed = true; }
      }
      if (changed) persist();
    },
  };
}
