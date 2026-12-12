import { parentPort, workerData } from 'node:worker_threads';
import readWorkbook from 'read-excel-file/node';
import { readOfficeArchive } from './office-archive.mjs';

function workbookParts(bytes) {
  let sheets = 0;
  const keep = name => !name.startsWith('xl/externalLinks/') &&
    /^(?:\[Content_Types\]\.xml|_rels\/\.rels|xl\/[A-Za-z0-9_./-]+\.(?:xml|rels))$/.test(name);
  return readOfficeArchive(bytes, keep, (part, contents) => {
    if (!/^xl\/worksheets\/[^/]+\.xml$/i.test(part)) return;
    if (++sheets > 80) throw new Error('工作簿最多支持 80 张工作表。');
    for (const match of contents.matchAll(/<(?:\w+:)?c\b[^>]*?\br\s*=\s*(["'])([A-Z]{1,3})(\d+)\1/gi)) {
      const column = [...match[2].toUpperCase()].reduce((n, letter) => 26 * n + letter.charCodeAt(0) - 64, 0);
      if (column > 128 || Number(match[3]) > 20_000) throw new Error('每张工作表最多支持 20,000 行和 128 列。');
    }
  });
}

function asText(cell) {
  if (cell instanceof Date) return Number.isFinite(cell.valueOf()) ? cell.toISOString() : '';
  if (cell instanceof Uint8Array) return '0x' + Buffer.from(cell).toString('hex');
  if (cell && typeof cell === 'object') return JSON.stringify(cell, (_key, value) => typeof value === 'bigint' ? value.toString() : value);
  return String(cell ?? '');
}

async function readParquet(data, mode) {
  const { parquetMetadataAsync, parquetRead, parquetSchema } = await import('hyparquet');
  const { compressors } = await import('hyparquet-compressors');
  const file = data.buffer;
  const metadata = await parquetMetadataAsync(file);
  const rowCount = Number(metadata.num_rows);
  const names = parquetSchema(metadata).children.map(child => child.element.name);
  if (!Number.isSafeInteger(rowCount) || rowCount < 0 || !names.length) throw new Error('Parquet 表的行数或列定义无效。');
  if (mode === 'csv' && (rowCount > 20_000 || names.length > 128)) throw new Error('保存 CSV 最多支持 20,000 行和 128 列。');
  const columns = mode === 'csv' ? names : names.slice(0, 40);
  const rowEnd = mode === 'csv' ? rowCount : Math.min(rowCount, 80);
  const groups = [];
  let groupedRows = 0n;
  for (const group of metadata.row_groups) {
    if (groupedRows >= BigInt(rowEnd)) break;
    if (group.num_rows <= 0n) continue;
    groups.push(group);
    groupedRows += group.num_rows;
  }
  if (groups.reduce((size, group) => size + group.total_byte_size, 0n) > 96n * 1024n * 1024n) {
    throw new Error('Parquet 数据块展开后超过 96 MB，请切分为较小的行组后重试。');
  }
  let dataRows = [];
  if (rowEnd) await parquetRead({ file, metadata, compressors, columns, rowStart: 0, rowEnd, rowFormat: 'array',
    onComplete(rows) { dataRows = rows; } });
  return { sheet: '数据表', sheets: ['数据表'], rows: dataRows, rowCount, columnCount: names.length, columns };
}

function csvCell(cell) {
  const value = asText(cell);
  const escaped = typeof cell === 'string' && (/^[\s\uFEFF]*[=+@-]/u.test(value) || /^[\t\r\n]/u.test(value)) ? "'" + value : value;
  return '"' + escaped.replaceAll('"', '""') + '"';
}

try {
  const { data, sheet, mode, parquet } = workerData;
  let info;
  let dataRows;
  if (parquet) {
    if (sheet && sheet !== '数据表') throw new Error('找不到所选数据表。');
    ({ rows: dataRows, ...info } = await readParquet(data, mode));
  } else {
    const workbook = await readWorkbook(workbookParts(data));
    if (!workbook.length) throw new Error('工作簿中没有工作表。');
    const selected = sheet ? workbook.find(item => item.sheet === sheet) : workbook[0];
    if (!selected) throw new Error('找不到所选工作表。');
    dataRows = selected.data;
    info = { sheet: selected.sheet, sheets: workbook.map(item => item.sheet), rowCount: dataRows.length,
      columnCount: dataRows.reduce((max, row) => Math.max(max, row.length), 0) };
  }
  if (mode === 'csv') {
    const records = [];
    let bytes = 0;
    for (const row of info.columns ? [info.columns, ...dataRows] : dataRows) {
      const record = row.map(csvCell).join(',');
      bytes += Buffer.byteLength(record) + 2;
      if (bytes > 8 * 1024 * 1024) throw new Error('转换结果超过 8 MB，请拆分工作表。');
      records.push(record);
    }
    parentPort.postMessage({ ...info, csv: records.join('\r\n') });
  } else {
    const rows = dataRows.slice(0, 80).map(row => row.slice(0, 40).map(cell => {
      const value = asText(cell);
      return value.length > 240 ? value.slice(0, 239) + '…' : value;
    }));
    parentPort.postMessage({ ...info, rows });
  }
} catch (error) {
  const chinese = /[\u4e00-\u9fff]/u.test(error.message);
  const label = workerData.parquet ? 'Parquet 数据表' : 'Excel 工作簿';
  parentPort.postMessage({ error: chinese ? error.message : '无法读取该 ' + label + '，请检查文件格式。' });
}
