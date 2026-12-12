import { documentJob } from '../shared/document-job.mjs';

let pending = 0;

export async function readSpreadsheet(file, { sheet, mode = 'preview', signal } = {}) {
  if (sheet !== undefined && (typeof sheet !== 'string' || sheet.length > 80)) throw new Error('工作表名称无效。');
  if (pending >= 3) throw new Error('当前有三个工作簿正在读取，请稍后重试。');
  pending++;
  try {
    return await documentJob(new URL('./spreadsheet-worker.mjs', import.meta.url), file.data, { sheet, mode, parquet: /\.parquet$/i.test(file.name) },
      { timeout: 18_000, memory: 160, signal, label: '工作簿读取' });
  } finally { pending--; }
}
