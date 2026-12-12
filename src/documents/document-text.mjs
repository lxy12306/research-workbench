import { documentJob } from '../shared/document-job.mjs';
import { TEXT_LIMIT } from '../shared/validation.mjs';
import { notebookText } from '../notebooks/notebook-preview.mjs';
import { fitsFile, mrcFile, readVolume } from '../previews/scientific-preview.mjs';
import { presentationFile, readPresentation } from './presentation-preview.mjs';
import { readSpreadsheet } from './spreadsheet-preview.mjs';
import { readWord } from './word-preview.mjs';

export async function documentText(file, signal, limit = TEXT_LIMIT) {
  if (file.name.toLowerCase().endsWith('.pdf')) {
    const { text } = await documentJob(new URL('./pdf-text-worker.mjs', import.meta.url), file.data, { limit },
      { timeout: 18_000, memory: 144, signal, label: 'PDF 文字提取' });
    if (!text) throw new Error('PDF 中没有可提取的文字层，可使用扫描识别。');
    return text;
  }
  if (/\.ipynb$/i.test(file.name)) return notebookText(file.data, limit);
  if (fitsFile.test(file.name) || mrcFile.test(file.name)) return (await readVolume(file, { mode: 'text', signal })).cards.join('\n').slice(0, limit);
  if (presentationFile.test(file.name)) return (await readPresentation(file, { mode: 'text', limit, signal })).text;
  if (/\.doc[xm]$/i.test(file.name)) return (await readWord(file, { mode: 'text', limit, signal })).text;
  if (/\.(xls[xm]|parquet)$/i.test(file.name)) {
    const workbook = await readSpreadsheet(file, { mode: 'preview', signal });
    const header = '工作表 ' + workbook.sheet + ' · ' + workbook.rowCount + ' 行 · ' + workbook.columnCount + ' 列';
    return [header, workbook.columns?.join('\t'), ...workbook.rows.map(row => row.join('\t'))].filter(value => value !== undefined).join('\n').slice(0, limit);
  }
  if (!/\.(txt|md|mmd|tex|typ|sty|cls|bst|csv|bib|json|xml|svg|py)$/i.test(file.name)) throw new Error('此文件类型无法读取为文本。');
  return Buffer.from(file.data).toString('utf8').slice(0, limit);
}
