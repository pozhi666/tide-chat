/* 极简 REST 客户端：统一注入 token、解析错误、上传进度 */
const TOKEN_KEY = 'tide.token';

export function getToken() { return localStorage.getItem(TOKEN_KEY) || ''; }
export function setToken(t) {
  if (t) localStorage.setItem(TOKEN_KEY, t);
  else localStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

async function request(method, path, body, { raw = false, signal } = {}) {
  const headers = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, { method, headers, body: payload, signal });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new ApiError('网络连接失败，请检查服务器是否在运行', 'network', 0);
  }
  if (raw) return res;
  let data = null;
  const text = await res.text();
  if (text) {
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
  }
  if (!res.ok) {
    const err = data && data.error ? data.error : {};
    if (res.status === 401 && !path.startsWith('/api/auth')) {
      window.dispatchEvent(new CustomEvent('tide:unauthorized'));
    }
    throw new ApiError(err.message || `请求失败（${res.status}）`, err.code || 'error', res.status);
  }
  return data;
}

export const api = {
  get: (p, opts) => request('GET', p, undefined, opts),
  post: (p, b, opts) => request('POST', p, b ?? {}, opts),
  patch: (p, b, opts) => request('PATCH', p, b ?? {}, opts),
  put: (p, b, opts) => request('PUT', p, b ?? {}, opts),
  del: (p, opts) => request('DELETE', p, undefined, opts),
  upload(file, onProgress, signal) {
    return new Promise((resolve, reject) => {
      const cancelled = () => reject(new DOMException('上传已取消', 'AbortError'));
      if (signal?.aborted) return cancelled();
      const xhr = new XMLHttpRequest();
      const abort = () => xhr.abort();
      signal?.addEventListener('abort', abort, { once: true });
      xhr.addEventListener('abort', cancelled);
      xhr.addEventListener('loadend', () => signal?.removeEventListener('abort', abort));
      xhr.open('POST', '/api/upload');
      const token = getToken();
      if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      xhr.upload.addEventListener('progress', (e) => {
        if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total);
      });
      xhr.addEventListener('load', () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(new ApiError(data?.error?.message || '上传失败', data?.error?.code || 'upload_failed', xhr.status));
      });
      xhr.addEventListener('error', () => reject(new ApiError('上传失败，网络异常', 'network', 0)));
      const form = new FormData();
      form.append('file', file, file.name);
      xhr.send(form);
    });
  },
};
