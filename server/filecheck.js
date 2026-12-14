'use strict';
/* 文件安全闸门：魔数识别 + 类型白名单 + 危险内容特征扫描。
   不追求杀毒软件那种完整度，但能挡住最常见的几类：
   改扩展名伪装、Office 宏、PDF 脚本/启动动作、可执行文件、HTML/SVG 注入。 */

const SIGNATURES = [
  { mime: 'image/png', test: (b) => b.length > 8 && b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG' },
  { mime: 'image/jpeg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/gif', test: (b) => b.toString('latin1', 0, 6) === 'GIF87a' || b.toString('latin1', 0, 6) === 'GIF89a' },
  { mime: 'image/webp', test: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' },
  { mime: 'application/pdf', test: (b) => b.toString('latin1', 0, 5) === '%PDF-' },
  { mime: 'application/zip', test: (b) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 3 || b[2] === 5 || b[2] === 7) },
  { mime: 'video/mp4', test: (b) => b.length > 12 && b.toString('latin1', 4, 8) === 'ftyp' },
  { mime: 'video/webm', test: (b) => b.length > 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3 },
  { mime: 'audio/ogg', test: (b) => b.toString('latin1', 0, 4) === 'OggS' },
  { mime: 'audio/mpeg', test: (b) => b.toString('latin1', 0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) },
  { mime: 'audio/wav', test: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WAVE' },
  { mime: 'audio/flac', test: (b) => b.toString('latin1', 0, 4) === 'fLaC' },
  { mime: 'application/x-7z', test: (b) => b.length > 6 && b[0] === 0x37 && b[1] === 0x7a && b[2] === 0xbc && b[3] === 0xaf },
  { mime: 'application/x-rar', test: (b) => b.toString('latin1', 0, 4) === 'Rar!' },
  { mime: 'application/gzip', test: (b) => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b },
  { mime: 'application/x-elf', test: (b) => b.toString('latin1', 0, 4) === '\x7fELF' },
  { mime: 'application/x-mach-o', test: (b) => ['\xfe\xed\xfa\xce', '\xcf\xfa\xed\xfe', '\xce\xfa\xed\xfe', '\xfe\xed\xfa\xcf'].includes(b.toString('latin1', 0, 4)) },
  { mime: 'application/x-msdownload', test: (b) => b.toString('latin1', 0, 2) === 'MZ' },
];

const IMAGE_OK = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml']);
const VIDEO_OK = new Set(['video/mp4', 'video/webm', 'video/quicktime']);
const AUDIO_OK = new Set(['audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/flac', 'audio/webm', 'audio/mp4']);
const DOC_OK = new Set([
  'application/pdf',
  'application/zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'text/plain', 'text/markdown', 'text/csv',
]);

const BLOCKED_MIME = new Set([
  'application/x-elf', 'application/x-mach-o', 'application/x-msdownload',
  'text/html', 'application/xhtml+xml', 'application/javascript', 'text/javascript',
]);

/** 识别真实类型（识别不出返回 null） */
function detectMime(buf) {
  if (!buf || !buf.length) return null;
  const hit = SIGNATURES.find((s) => {
    try { return s.test(buf); } catch { return false; }
  });
  if (hit) {
    // zip 家族进一步区分 office
    if (hit.mime === 'application/zip') {
      const head = buf.toString('latin1', 0, Math.min(buf.length, 4096));
      if (head.includes('word/')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      if (head.includes('xl/')) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      if (head.includes('ppt/')) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
      if (head.includes('mimetypeapplication/vnd.oasis.opendocument')) return 'application/vnd.oasis.opendocument.text';
    }
    return hit.mime;
  }
  const text = buf.toString('utf8', 0, Math.min(buf.length, 2048)).trim().toLowerCase();
  if (text.startsWith('<!doctype html') || text.startsWith('<html')) return 'text/html';
  if (text.startsWith('<?xml') && text.includes('<svg')) return 'image/svg+xml';
  if (text.startsWith('<svg')) return 'image/svg+xml';
  // 纯文本兜底：前 2KB 里可打印字符占比够高就算文本
  const sample = buf.subarray(0, Math.min(buf.length, 2048));
  let printable = 0;
  for (const byte of sample) {
    if (byte === 9 || byte === 10 || byte === 13 || (byte >= 32 && byte !== 127)) printable++;
  }
  if (sample.length && printable / sample.length > 0.95) return 'text/plain';
  return null;
}

const THREAT_PATTERNS = [
  { id: 'office_macro', label: 'Office 宏（vbaProject）', test: (s) => /vbaProject\.bin|word\/vbaProject|xl\/vbaProject|ppt\/vbaProject/i.test(s) },
  { id: 'pdf_javascript', label: 'PDF 内嵌 JavaScript', test: (s) => /\/(JavaScript|JS)\b/.test(s) },
  { id: 'pdf_launch', label: 'PDF 启动动作', test: (s) => /\/(Launch|SubmitForm|ImportData)\b/.test(s) },
  { id: 'pdf_embedded', label: 'PDF 内嵌文件', test: (s) => /\/EmbeddedFile\b/.test(s) },
  { id: 'pdf_richmedia', label: 'PDF 富媒体/Flash', test: (s) => /\/(RichMedia|XFA)\b/.test(s) },
  { id: 'html_active', label: 'HTML/脚本内容', test: (s) => /<script[\s>]|javascript:\s*[a-z(]/i.test(s) },
  { id: 'svg_script', label: 'SVG 内嵌脚本', test: (s) => /<script[\s>]|onload\s*=|onerror\s*=/i.test(s) && /<svg/i.test(s) },
  { id: 'office_ole', label: '老式 OLE 复合文档', test: (s) => /^\xD0\xCF\x11\xE0/.test(s) },
];

/** 返回 { ok, detectedMime, threats, reason } */
function inspect(buf, { filename = '', declaredMime = '' } = {}) {
  const threats = [];
  const detected = detectMime(buf);

  if (BLOCKED_MIME.has(detected) && detected !== 'text/html') {
    threats.push('executable_or_binary');
  }
  if (detected === 'text/html') threats.push('html_document');

  const head = buf.toString('latin1', 0, Math.min(buf.length, 65536));
  for (const p of THREAT_PATTERNS) {
    if (p.test(head)) threats.push(p.id);
  }

  // 声明的类型必须和真实类型对得上（图片/音视频尤其严格）
  const declared = String(declaredMime || '').toLowerCase();
  if (detected && declared) {
    if (declared.startsWith('image/') && !IMAGE_OK.has(detected) && detected !== 'application/octet-stream') {
      threats.push('mime_mismatch');
    }
    if (declared.startsWith('video/') && detected !== 'video/mp4' && detected !== 'video/webm' && !declared.includes(detected.split('/')[1])) {
      threats.push('mime_mismatch');
    }
    if (declared.startsWith('audio/') && !AUDIO_OK.has(detected) && detected !== 'application/ogg') {
      threats.push('mime_mismatch');
    }
  }

  const finalMime = detected === 'application/zip' ? (declared || 'application/zip') : (detected || declared || 'application/octet-stream');
  const allowed = IMAGE_OK.has(finalMime) || VIDEO_OK.has(finalMime) || AUDIO_OK.has(finalMime)
    || DOC_OK.has(finalMime) || DOC_OK.has(declared) || finalMime === 'application/octet-stream';

  const unique = [...new Set(threats)];
  return {
    ok: unique.length === 0 && allowed,
    detectedMime: finalMime,
    threats: unique,
    reason: unique.length ? threatReason(unique) : (allowed ? '' : '不支持的文件类型'),
  };
}

function threatReason(threats) {
  const map = {
    executable_or_binary: '可执行文件不允许上传',
    html_document: 'HTML 文件不允许上传（可被用来做钓鱼页面）',
    mime_mismatch: '文件真实类型与声明不符',
    office_macro: 'Office 文件里带宏，已拒绝',
    pdf_javascript: 'PDF 里带 JavaScript，已拒绝',
    pdf_launch: 'PDF 里带启动动作，已拒绝',
    pdf_embedded: 'PDF 里带内嵌文件，已拒绝',
    pdf_richmedia: 'PDF 里带富媒体内容，已拒绝',
    html_active: '内容里包含脚本',
    svg_script: 'SVG 里包含脚本',
    office_ole: '老式 OLE 文档（.doc/.xls）不允许上传，请另存为 docx/xlsx',
  };
  return threats.map((t) => map[t] || t).join('；');
}

module.exports = { inspect, detectMime, THREAT_PATTERNS };
