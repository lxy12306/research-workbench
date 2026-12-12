import { documentJob } from '../shared/document-job.mjs';

export const presentationFile = /\.ppt[xm]$/i;
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
let pending = 0;

export async function readPresentation(file, { page = 1, mode, limit, signal } = {}) {
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('请输入有效的幻灯片页码。');
  if (pending >= 3) throw new Error('当前有三个 PowerPoint 文件正在读取，请稍后重试。');
  pending++;
  try {
    return await documentJob(new URL('./presentation-worker.mjs', import.meta.url), file.data, { page, mode, limit },
      { timeout: 20_000, memory: 160, signal, label: 'PowerPoint 读取' });
  } finally { pending--; }
}

export function presentationPage(name, slide, error) {
  let body;
  if (error) body = '<p role="status">' + escape(error) + '</p>';
  else {
    const link = (page, label) => '<a href="?page=' + page + '">' + label + '</a>';
    body = '<nav class="fits-navigation" aria-label="幻灯片导航">' + (slide.page > 1 ? link(slide.page - 1, '上一页') : '') +
      '<span>幻灯片 ' + slide.page + ' / ' + slide.pages + '</span>' + (slide.page < slide.pages ? link(slide.page + 1, '下一页') : '') + '</nav>' +
      (slide.title ? '<h1>' + escape(slide.title) + '</h1>' : '') + slide.paragraphs.map(text => '<p>' + escape(text) + '</p>').join('') +
      slide.images.map(image => '<img alt="' + escape(image.alt) + '" src="data:image/' + image.mime + ';base64,' + image.data + '">').join('');
  }
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><title>' + escape(name) +
    '</title><main class="markdown-preview">' + body + '</main></html>';
}
