import { parseCsv, summarizeCsv } from '../figures/csv.mjs';

export const desktopCsvLimit = 256 * 1024;
export const desktopCsvKind = 'desktop-csv-summary';

export function desktopCsvInput(data) {
  if (data.byteLength > desktopCsvLimit) throw new Error('桌面 CSV 汇总最多支持 256 KiB 的输入。');
  return new TextDecoder('utf-8', { fatal: true }).decode(data);
}

export function desktopCsvSummary(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > desktopCsvLimit) throw new Error('桌面 CSV 汇总输入无效。');
  const table = parseCsv(text);
  if (table.columns.some(name => name.length > 120)) throw new Error('桌面 CSV 汇总的列名最多支持 120 个字符。');
  const { rowCount, columns } = summarizeCsv(table);
  return { rowCount, columns };
}

export function validateDesktopCsv(result) {
  const rows = result?.rowCount;
  const columns = result?.columns;
  if (!Number.isInteger(rows) || rows < 0 || rows > 20000 || !Array.isArray(columns) || !columns.length || columns.length > 100) {
    throw new Error('桌面设备返回了无效的 CSV 汇总。');
  }
  const names = new Set();
  const clean = columns.map(item => {
    const { name, numeric } = item ?? {};
    if (typeof name !== 'string' || !name.trim() || name.length > 120 || names.has(name) ||
        !Number.isInteger(numeric) || numeric < 0 || numeric > rows) throw new Error('桌面设备返回了无效的 CSV 列。');
    names.add(name);
    if (!numeric) return { name, numeric };
    const { min, max, mean } = item;
    if (![min, max, mean].every(Number.isFinite) || max < min || Math.abs(max) > 1e100 || Math.abs(min) > 1e100 ||
        mean < min - Math.abs(min) * 1e-12 || mean > max + Math.abs(max) * 1e-12) throw new Error('桌面设备返回了无效的 CSV 数值。');
    return { name, numeric, min, max, mean };
  });
  return { rowCount: rows, columns: clean };
}
