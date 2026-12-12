import { documentJob } from '../shared/document-job.mjs';

export const sequenceFile = /\.(fa|fasta|fna|faa|fq|fastq)$/i;
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
let active = 0;

export async function readSequences(file, { page = 1, signal } = {}) {
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('序列页码无效。');
  if (active >= 3) throw new Error('当前有三个序列文件正在读取，请稍后重试。');
  active++;
  try {
    return await documentJob(new URL('./sequence-preview-worker.mjs', import.meta.url), file.data, { page, fastq: /\.(fq|fastq)$/i.test(file.name) },
      { timeout: 15_000, memory: 128, signal, label: '序列文本读取' });
  } finally { active--; }
}

export function sequencePage(name, data, error) {
  let body;
  if (error) body = '<p role="status">' + escape(error) + '</p>';
  else {
    const link = (index, label) => '<a href="?page=' + index + '">' + label + '</a>';
    const rows = data.records.map(record => '<tr><td>' + escape(record.id) + '</td><td>' + record.length + '</td><td><code>' +
      escape(record.sample) + (record.length > record.sample.length ? '…' : '') + '</code></td></tr>');
    body = '<p>' + data.format + ' · ' + data.total + ' 条记录 · 长度 ' + data.minimum + ' 至 ' + data.maximum + '</p>' +
      '<nav class="fits-navigation" aria-label="序列翻页">' + (data.page > 1 ? link(data.page - 1, '上一页') : '') +
      '<span>第 ' + data.page + ' / ' + data.pages + ' 页</span>' + (data.page < data.pages ? link(data.page + 1, '下一页') : '') + '</nav>' +
      '<div class="table-wrap"><table><thead><tr><th>标识</th><th>长度</th><th>内容开头</th></tr></thead><tbody>' + rows.join('') + '</tbody></table></div>';
  }
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><title>' + escape(name) +
    '</title><main class="markdown-preview">' + body + '</main></html>';
}
