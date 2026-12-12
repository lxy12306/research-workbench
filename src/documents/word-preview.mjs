import { documentJob } from '../shared/document-job.mjs';

let pending = 0;
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function wordPage(name, html) {
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/style.css">' +
    '<title>' + escape(name) + '</title><main class="markdown-preview">' + html + '</main></html>';
}

export function wordError(name, message) {
  return wordPage(name, '<p role="status">' + escape(message) + '</p>');
}

export async function readWord(file, { mode, limit, signal } = {}) {
  if (pending >= 3) throw new Error('当前有三个 Word 文档正在读取，请稍后重试。');
  pending++;
  try {
    return await documentJob(new URL('./word-preview-worker.mjs', import.meta.url), file.data, { mode, limit },
      { timeout: 20_000, memory: 160, signal, label: 'Word 文档读取' });
  } finally { pending--; }
}

export async function editWordText(file, { page, index, changes, author, review, decision, signal } = {}) {
  if (pending >= 3) throw new Error('当前有三个 Word 文档正在读取，请稍后重试。');
  pending++;
  try {
    return await documentJob(new URL('./word-editor-worker.mjs', import.meta.url), file.data, { page, index, changes, author, review, decision },
      { timeout: 20_000, memory: 160, signal, label: 'Word 正文读取' });
  } finally { pending--; }
}
