const binaryWidths = { L: 1, B: 1, A: 1, I: 2, J: 4, K: 8, E: 4, D: 8, C: 8, M: 16, P: 8, Q: 16 };
const numericReaders = { B: 'getUint8', I: 'getInt16', J: 'getInt32', K: 'getBigInt64', E: 'getFloat32', D: 'getFloat64' };
const asciiNumeric = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eEdD]([+-]?\d+))?$/;
const missing = '缺失';
const rowsPerPage = 24;
const columnsPerPage = 12;
const invalidLayout = () => new Error('FITS 表格的字段格式、行宽或堆区无效。');

export function fitsBinaryColumns(keywords, rowWidth) {
  const count = Number(keywords.get('TFIELDS'));
  if (!Number.isSafeInteger(count) || count < 0 || count > 999) return null;
  const columns = [];
  let offset = 0;
  for (let index = 1; index <= count; index++) {
    const form = /^(\d*)([LXBAIJKEDCMPQ])([LXBAIJKEDCM])?(?:\((\d*)\))?$/.exec(keywords.get('TFORM' + index) ?? '');
    if (!form) return null;
    const repeat = Number(form[1] || 1);
    const type = form[2];
    const variable = type === 'P' || type === 'Q';
    if (!Number.isSafeInteger(repeat) || variable !== Boolean(form[3]) || (variable ? repeat > 1 : form[4] !== undefined)) return null;
    const width = type === 'X' ? Math.ceil(repeat / 8) : repeat * binaryWidths[type];
    if (!Number.isSafeInteger(width) || offset + width > rowWidth) return null;
    columns.push({ index, name: keywords.get('TTYPE' + index)?.trim(), offset, width, repeat, type,
      variable, base: form[3] });
    offset += width;
  }
  return offset === rowWidth ? columns : null;
}

function asciiColumns(keywords, rowWidth) {
  const count = Number(keywords.get('TFIELDS'));
  if (!Number.isSafeInteger(count) || count < 0 || count > 999) return null;
  const columns = [];
  for (let index = 1; index <= count; index++) {
    const form = /^([AIFED])(\d+)(?:\.(\d+))?$/.exec(keywords.get('TFORM' + index) ?? '');
    if (!form) return null;
    const offset = Number(keywords.get('TBCOL' + index)) - 1;
    const width = Number(form[2]);
    const type = form[1];
    const numeric = type !== 'A';
    const precision = Number(form[3] ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(width) || width < 1 ||
        offset + width > rowWidth || (numeric && width > 1024) || !Number.isSafeInteger(precision) || precision > width ||
        (['A', 'I'].includes(type) === (form[3] !== undefined))) return null;
    columns.push({ index, name: keywords.get('TTYPE' + index)?.trim(), offset, width, type, precision });
  }
  return columns;
}

function decimal(value) {
  const match = asciiNumeric.exec(value);
  if (!match || !(match[2] || match[3])) throw invalidLayout();
  const exponent = Number(match[4] ?? 0) - (match[3]?.length ?? 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 360 || !Number.isFinite(Number(value.replace(/[dD]/, 'e')))) {
    throw invalidLayout();
  }
  return { significand: BigInt(match[1] + (match[2] || '0') + (match[3] ?? '')), exponent };
}

function integerFormatter(scale, zero) {
  const multiply = decimal(scale);
  const add = decimal(zero);
  const places = Math.max(0, -multiply.exponent, -add.exponent);
  const factor = multiply.significand * 10n ** BigInt(multiply.exponent + places);
  const shift = add.significand * 10n ** BigInt(add.exponent + places);
  return value => {
    const total = BigInt(value) * factor + shift;
    if (!places) return total.toString();
    const digits = (total < 0n ? -total : total).toString().padStart(places + 1, '0');
    const fractional = digits.slice(-places).replace(/0+$/, '');
    return (total < 0n ? '-' : '') + digits.slice(0, -places) + (fractional ? '.' + fractional : '');
  };
}

function calibration(keywords, index, type) {
  const scale = keywords.get('TSCAL' + index) ?? '1';
  const zero = keywords.get('TZERO' + index) ?? '0';
  const nullValue = keywords.get('TNULL' + index);
  if (['B', 'I', 'J', 'K'].includes(type)) {
    const render = integerFormatter(scale, zero);
    if (nullValue !== undefined && !/^[+-]?\d+$/.test(nullValue)) throw invalidLayout();
    const blank = nullValue === undefined ? undefined : BigInt(nullValue);
    return value => blank === BigInt(value) ? missing : render(value);
  }
  const multiply = Number(scale.replace(/[dD]/, 'e'));
  const add = Number(zero.replace(/[dD]/, 'e'));
  if (!Number.isFinite(multiply) || !Number.isFinite(add)) throw invalidLayout();
  return (value, real = true) => {
    const physical = multiply === 1 && (!real || add === 0) ? value : value * multiply + (real ? add : 0);
    return Number.isNaN(physical) ? missing : Object.is(physical, -0) ? '-0' : String(physical);
  };
}

function textField(bytes, offset, count) {
  const shown = Math.min(count, 240);
  const text = bytes.toString('latin1', offset, offset + shown);
  return (shown < count ? text + '…' : text.replace(/[\x00 ]+$/, '')).replaceAll('\0', '␀');
}

function binaryValue(bytes, view, type, start, repeat, render) {
  if (type === 'A') {
    const terminator = bytes.subarray(start, start + Math.min(240, repeat)).indexOf(0);
    if (terminator === 0) return missing;
    return textField(bytes, start, terminator > 0 ? terminator : repeat);
  }
  if (repeat === 0) return '[]';
  if (type === 'X') {
    const length = Math.min(96, repeat);
    let bits = '';
    for (let bit = 0; bit < length; bit++) bits += String((bytes[start + (bit >> 3)] >> (7 - bit % 8)) & 1);
    return bits + (length < repeat ? '…' : '');
  }
  const size = binaryWidths[type];
  const length = Math.min(8, repeat);
  const values = Array.from({ length }, (_, index) => {
    const offset = start + index * size;
    if (type === 'L') return bytes[offset] === 84 ? 'T' : bytes[offset] === 70 ? 'F' : missing;
    if (type === 'C' || type === 'M') {
      const read = type === 'C' ? 'getFloat32' : 'getFloat64';
      const real = render(view[read](offset));
      const imaginary = render(view[read](offset + size / 2), false);
      return real === missing || imaginary === missing ? missing : '(' + real + ', ' + imaginary + ')';
    }
    return render(view[numericReaders[type]](offset));
  });
  return repeat === 1 ? values[0] : '[' + values.join(', ') + (length < repeat ? ', …' : '') + ']';
}

function asciiReal(value, precision) {
  const normalized = value.replace(/^([+-]?[\d.]+)([+-]\d+)$/, '$1e$2');
  const parts = asciiNumeric.exec(normalized);
  if (!parts || !(parts[2] || parts[3])) return NaN;
  if (parts[3] !== undefined) return Number(normalized.replace(/[dD]/, 'e'));
  return Number(parts[1] + parts[2] + 'e' + (Number(parts[4] ?? 0) - precision));
}

export function fitsTablePage(bytes, unit, row, column) {
  const { axes, keywords, start, dataLength, type } = unit;
  const [width, count] = axes;
  const binary = type === 'BINTABLE';
  if (unit.bits !== 8 || axes.length !== 2 || Number(keywords.get('GCOUNT')) !== 1) throw invalidLayout();
  const allColumns = binary ? fitsBinaryColumns(keywords, width) : asciiColumns(keywords, width);
  if (!allColumns) throw invalidLayout();
  if (count ? row >= count : row !== 0) throw new Error('FITS 表格行位置超出范围。');
  if (allColumns.length ? column >= allColumns.length : column !== 0) throw new Error('FITS 表格列位置超出范围。');
  const tableBytes = width * count;
  const heap = Number(keywords.get('THEAP') ?? tableBytes);
  if (!Number.isSafeInteger(heap) || heap < tableBytes || heap > dataLength || (!binary && dataLength !== tableBytes)) throw invalidLayout();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const columns = allColumns.slice(column, column + columnsPerPage).map(field => {
    const unitName = keywords.get('TUNIT' + field.index);
    const base = field.base ?? field.type;
    const nullValue = keywords.get('TNULL' + field.index);
    const decode = binary ? calibration(keywords, field.index, base) :
      field.type === 'I' ? integerFormatter(keywords.get('TSCAL' + field.index) ?? '1', keywords.get('TZERO' + field.index) ?? '0') :
        calibration(keywords, field.index, base);
    return { name: field.name || '列 ' + field.index, unit: unitName,
      read(position) {
        const offset = position + field.offset;
        if (!binary) {
          if (field.type === 'A') {
            if (nullValue !== undefined && bytes.toString('latin1', offset, offset + field.width).trimEnd() === nullValue) return missing;
            return textField(bytes, offset, field.width);
          }
          const literal = bytes.toString('latin1', offset, offset + field.width).trim();
          if (literal === nullValue?.trim()) return missing;
          if (!literal) return decode(0);
          const text = literal.replaceAll(' ', '');
          if (field.type === 'I') return /^[+-]?\d+$/.test(text) ? decode(text) : missing;
          return decode(asciiReal(text, field.precision));
        }
        if (!field.variable || !field.repeat) return binaryValue(bytes, view, field.type, offset, field.repeat, decode);
        const long = field.type === 'Q';
        const length = long ? view.getBigInt64(offset) : BigInt(view.getInt32(offset));
        if (length === 0n) return binaryValue(bytes, view, base, 0, 0, decode);
        const relative = long ? view.getBigInt64(offset + 8) : BigInt(view.getInt32(offset + 4));
        const extent = base === 'X' ? (length + 7n) / 8n : length * BigInt(binaryWidths[base]);
        if (length < 0n || relative < 0n || relative + extent > BigInt(dataLength - heap)) throw invalidLayout();
        return binaryValue(bytes, view, base, start + heap + Number(relative), Number(length), decode);
      } };
  });
  const rows = Array.from({ length: Math.min(rowsPerPage, count - row) }, (_, index) => {
    const position = start + (row + index) * width;
    return columns.map(field => field.read(position));
  });
  return { columns: columns.map(({ name, unit }) => ({ name, unit })), rows, row, column, rowCount: count, columnCount: allColumns.length,
    rowsPerPage, columnsPerPage };
}
