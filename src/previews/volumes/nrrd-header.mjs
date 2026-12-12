const headerLimit = 65_536;
const partLimit = 256;
const fileNameLimit = 160;
const fieldAliases = new Map([['datafile', 'data file'], ['lineskip', 'line skip'], ['byteskip', 'byte skip']]);
export const nrrdDataLimit = 48 * 1024 * 1024;

function numberedFiles(format, first, last, step) {
  if (![first, last, step].every(value => Number.isInteger(value) && value >= -2147483648 && value <= 2147483647) ||
      !step || (last - first) * step < 0) throw new Error('NRRD 数据文件编号范围无效。');
  const length = Math.floor(Math.abs((last - first) / step)) + 1;
  if (length > partLimit) throw new Error('NRRD 分离数据文件过多。');
  const conversions = /%%|%(0?)(\d*)[di]/g;
  const numeric = [...format.matchAll(conversions)].filter(match => match[0] !== '%%');
  if (numeric.length !== 1 || format.replace(conversions, '').includes('%') || Number(numeric[0][2]) > fileNameLimit) {
    throw new Error('NRRD 数据文件编号格式暂不可预览。');
  }
  return Array.from({ length }, (_entry, index) => {
    const value = first + index * step;
    return format.replace(conversions, (token, zero, width) => {
      if (token === '%%') return '%';
      if (!zero) return String(value).padStart(Number(width), ' ');
      const sign = value < 0 ? '-' : '';
      return sign + String(Math.abs(value)).padStart(Number(width) - sign.length, '0');
    });
  });
}

function linkedFiles(value, list, shape) {
  if (value === undefined) return [];
  if (!value) throw new Error('NRRD 分离文件名为空。');
  const listing = /^LIST(?:\s+([0-9]+))?$/.exec(value);
  const numbered = value.includes('%') && /^(.+?)\s+([+-]?\d+)\s+([+-]?\d+)\s+([+-]?\d+)(?:\s+([0-9]+))?$/.exec(value);
  if (!listing && !numbered) return [value];
  const names = listing ? list : numberedFiles(numbered[1], Number(numbered[2]), Number(numbered[3]), Number(numbered[4]));
  if (!names.length || names.length > partLimit) throw new Error('NRRD 分离数据文件数无效或过多。');
  const specified = listing ? listing[1] : numbered[5];
  const dimensions = specified === undefined ? shape.length - 1 : Number(specified);
  if (dimensions > shape.length || (specified !== undefined && dimensions < 1)) throw new Error('NRRD 分离数据文件的维度无效。');
  const matches = dimensions === shape.length ? shape.at(-1) % names.length === 0 :
    shape.slice(dimensions).reduce((count, size) => count * BigInt(size), 1n) === BigInt(names.length);
  if (!matches) throw new Error('NRRD 分离数据文件数与维度不符。');
  return names;
}

export function readNrrdHeader(input) {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const window = bytes.subarray(0, headerLimit + 4);
  const separator = /\r?\n\r?\n/.exec(window.toString('latin1'));
  const end = separator?.index ?? bytes.length;
  if (end > headerLimit) throw new Error('NRRD 文件头不完整或过长。');
  const [mark, ...lines] = bytes.toString('utf8', 0, end).split(/\r?\n/);
  if (!/^NRRD(?:000[1-5]|00\.01)$/.test(mark)) throw new Error('无法识别 NRRD 文件头。');
  const fields = new Map();
  let list = [];
  for (const [index, line] of lines.entries()) {
    if (!line || line.startsWith('#') || /^[^:]+:=/.test(line)) continue;
    const record = /^([^:]+):[ \t]*(.*)$/.exec(line);
    if (!record) throw new Error('NRRD 文件头字段无效。');
    const rawKey = record[1].trim().toLowerCase();
    const key = fieldAliases.get(rawKey) ?? rawKey;
    if (fields.has(key)) throw new Error('NRRD 文件头包含重复字段。');
    const value = record[2].trim();
    fields.set(key, value);
    if (key === 'data file' && /^LIST(?:\s+\d+)?$/.test(value)) {
      list = lines.slice(index + 1).map(item => item.trim());
      while (list.at(-1) === '') list.pop();
      if (list.includes('')) throw new Error('NRRD 数据文件清单包含空文件名。');
      break;
    }
  }
  const dimensions = Number(fields.get('dimension'));
  const shape = fields.get('sizes')?.split(/\s+/).map(Number) ?? [];
  if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 16 || shape.length !== dimensions ||
      shape.some(size => !Number.isSafeInteger(size) || size < 1)) throw new Error('NRRD 维度无效。');
  const names = linkedFiles(fields.get('data file'), list, shape);
  if (!separator && !names.length) throw new Error('NRRD 文件头不完整。');
  return { fields, shape, names, offset: end + (separator?.[0].length ?? 0), version: Number(mark.at(-1)) };
}

export function nrrdProjectPaths(folder, names) {
  return names.map(name => {
    const value = name.replaceAll('\\', '/');
    if (value.startsWith('/') || /[:*?"<>|\u0000-\u001f]/u.test(value)) {
      throw new Error('NRRD 数据文件须使用项目内的相对路径。');
    }
    const parts = folder ? folder.split('/') : [];
    for (const part of value.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (!parts.length) throw new Error('NRRD 数据文件路径超出当前项目。');
        parts.pop();
      } else parts.push(part);
    }
    const path = parts.join('/');
    const namePart = value.split('/').at(-1);
    if (!namePart || ['.', '..'].includes(namePart) || !parts.length || parts.length > 11 || path.length > 761 ||
        parts.some(part => part.length > fileNameLimit)) throw new Error('NRRD 数据文件路径无效。');
    return path;
  });
}
