import { parentPort, workerData } from 'node:worker_threads';
import { createCanvas } from '@napi-rs/canvas';
import { parseNpyHeader } from './npy-header.mjs';
import { officeParts } from '../../documents/office-archive.mjs';
import { grayscalePng } from '../scientific-image.mjs';

const magic = Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59]);
const scalarGetters = {
  i1: 'getInt8', i2: 'getInt16', i4: 'getInt32', i8: 'getBigInt64',
  u1: 'getUint8', u2: 'getUint16', u4: 'getUint32', u8: 'getBigUint64',
  f2: 'getFloat16', f4: 'getFloat32', f8: 'getFloat64',
};
const nativeLittleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function scalarDtype(descriptor, view) {
  const match = /^([<>|=])([biufcSaUV])([0-9]+)$/.exec(descriptor);
  if (!match) throw new Error('NPY 的数据类型暂不可预览。');
  const [, endian, type, width] = match;
  const size = Number(width);
  const itemBytes = type === 'U' ? size * 4 : size;
  const graph = !['S', 'a', 'U', 'V'].includes(type);
  if (!Number.isSafeInteger(itemBytes) || itemBytes < (graph ? 1 : 0)) throw new Error('NPY 数据类型长度无效。');
  const little = endian === '=' ? nativeLittleEndian : endian !== '>';
  let value;
  const getter = scalarGetters[type + size];
  if (getter) value = index => view[getter](index, little);
  else if (type === 'b' && size === 1) value = index => Boolean(view.getUint8(index));
  else if (type === 'c' && (size === 8 || size === 16)) {
    const half = size / 2;
    const float = scalarGetters['f' + half];
    value = index => [view[float](index, little), view[float](index + half, little)];
  } else if (type === 'V') {
    value = index => '0x' + Buffer.from(view.buffer, view.byteOffset + index, Math.min(size, 16)).toString('hex') +
      (size > 16 ? '…' : '');
  } else if (!graph) {
    const step = type === 'U' ? 4 : 1;
    const codeAt = step === 4 ? index => view.getUint32(index, little) : index => view.getUint8(index);
    value = index => {
      let end = size;
      while (end > 0 && codeAt(index + (end - 1) * step) === 0) end--;
      const visible = Math.min(256, end);
      let text = '';
      for (let i = 0; i < visible; i++) {
        const code = codeAt(index + i * step);
        text += code === 0 ? '␀' : String.fromCodePoint(code <= 0x10ffff ? code : 0xfffd);
      }
      return end > visible ? text + '…' : text;
    };
  } else throw new Error('NPY 的数据类型暂不可预览。');
  return { itemBytes, graph, value };
}

function dtype(descriptor, view) {
  if (typeof descriptor === 'string') return scalarDtype(descriptor, view);
  const fields = [];
  const names = new Set();
  let itemBytes = 0;
  for (const entry of descriptor) {
    const tuple = entry?.tuple;
    if (!tuple || tuple.length < 2 || tuple.length > 3) throw new Error('NPY 结构化字段描述无效。');
    const [label, format, dimensions] = tuple;
    const name = label?.tuple?.length === 2 ? label.tuple[1] : label;
    if (typeof name !== 'string' || names.has(name) || (typeof format !== 'string' && !Array.isArray(format))) {
      throw new Error('NPY 结构化字段描述无效。');
    }
    const nested = dtype(format, view);
    const shape = dimensions === undefined ? [] : (typeof dimensions === 'number' ? [dimensions] : dimensions?.tuple);
    if (!shape || shape.length > 64 || shape.some(axis => !Number.isSafeInteger(axis) || axis < 0)) {
      throw new Error('NPY 结构化子数组维度无效。');
    }
    const count = shape.reduce((total, axis) => total * BigInt(axis), 1n);
    const size = Number(count * BigInt(nested.itemBytes));
    const start = itemBytes;
    itemBytes += size;
    if (!Number.isSafeInteger(itemBytes)) throw new Error('NPY 结构化记录超出预览范围。');
    if (name === '' && typeof format === 'string' && /^\|V\d+$/.test(format) && !shape.length) continue;
    if (!name) throw new Error('NPY 结构化字段缺少名称。');
    names.add(name);
    fields.push({ name, start, nested, shape, count });
  }
  return { itemBytes, graph: false, value(index, budget = { remaining: 64 }) {
    let text = '{';
    for (const { name, start, nested, shape, count } of fields) {
      if (text.length > 768 || budget.remaining-- <= 0) return text.slice(0, 768) + '…}';
      if (text.length > 1) text += ', ';
      const label = name.length > 160 ? name.slice(0, 160) + '…' : name;
      text += JSON.stringify(label) + ' = ';
      if (!shape.length) {
        text += displayValue(nested.value(index + start, budget));
        continue;
      }
      const limit = Number(count < 8n ? count : 8n);
      const values = Array.from({ length: limit }, (_, item) =>
        displayValue(nested.value(index + start + item * nested.itemBytes, budget)));
      text += '[' + values.join(', ') + (count > 8n ? ', …' : '') + ']';
      if (shape.length > 1) text += ' (' + shape.join(' × ') + ')';
    }
    return (text.length > 768 ? text.slice(0, 768) + '…' : text) + '}';
  } };
}

function readArray(data) {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (bytes.length < 10 || !bytes.subarray(0, 6).equals(magic)) throw new Error('无法识别 NumPy NPY 文件头。');
  const major = bytes[6];
  const prefix = major === 1 ? 10 : 12;
  if (![1, 2, 3].includes(major) || bytes[7] !== 0 || bytes.length < prefix) throw new Error('不支持此 NPY 版本。');
  const headerLength = major === 1 ? bytes.readUInt16LE(8) : bytes.readUInt32LE(8);
  const offset = prefix + headerLength;
  if (!headerLength || offset > bytes.length || headerLength > 1024 * 1024) throw new Error('NPY 文件头长度无效。');
  const header = bytes.toString(major === 3 ? 'utf8' : 'latin1', prefix, offset);
  const { descriptor, shape, fortran } = parseNpyHeader(header);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const { itemBytes, graph, value } = dtype(descriptor, view);
  const title = typeof descriptor === 'string' ? descriptor : '结构化记录';
  const count = shape.reduce((total, axis) => total * BigInt(axis), 1n);
  if (count * BigInt(itemBytes) + BigInt(offset) > BigInt(bytes.length)) throw new Error('NPY 数据长度与声明不符。');
  if (count === 0n) return { descriptor: title, shape, fortran, empty: true };
  if (count > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('NPY 的元素数量超出预览范围。');
  const strides = new Array(shape.length);
  const axisOrder = shape.map((_size, index) => index);
  if (!fortran) axisOrder.reverse();
  let stride = 1;
  for (const axis of axisOrder) {
    strides[axis] = stride;
    stride *= shape[axis];
  }
  return { descriptor: title, shape, strides, fortran, graph, value: index => value(offset + index * itemBytes) };
}

function displayValue(value) {
  if (!Array.isArray(value)) return String(value);
  const [real, imaginary] = value;
  return real + (imaginary < 0 || Object.is(imaginary, -0) ? ' − ' : ' + ') + Math.abs(imaginary) + 'i';
}

function seriesPng(width, valueAt) {
  const canvas = createCanvas(760, 210);
  const context = canvas.getContext('2d');
  context.fillStyle = '#f5f8f3';
  context.fillRect(0, 0, canvas.width, canvas.height);
  const count = Math.min(width, 750);
  const samples = Array.from({ length: count }, (_, i) => valueAt(Math.floor(i * width / count))).filter(Number.isFinite);
  if (!samples.length) return null;
  const low = Math.min(...samples);
  const high = Math.max(...samples);
  const span = high / 2 - low / 2;
  context.strokeStyle = '#315f4c';
  context.lineWidth = 2;
  context.beginPath();
  let active = false;
  for (let i = 0; i < count; i++) {
    const value = valueAt(Math.floor(i * width / count));
    if (!Number.isFinite(value)) { active = false; continue; }
    const x = 14 + 732 * i / Math.max(1, count - 1);
    const y = 194 - 178 * (span ? (value / 2 - low / 2) / span : 0.5);
    if (active) context.lineTo(x, y);
    else { context.moveTo(x, y); active = true; }
  }
  context.stroke();
  return canvas.toBuffer('image/png').toString('base64');
}

function viewArray(model, { plane, row, column }) {
  const { descriptor, shape, strides, fortran, empty, graph, value } = model;
  const metadata = { descriptor, shape, fortran, empty };
  if (empty) return metadata;
  const width = shape.at(-1) ?? 1;
  const height = shape.at(-2) ?? 1;
  const leading = shape.slice(0, -2);
  const planes = leading.reduce((total, dim) => total * dim, 1);
  if (plane >= planes || row >= height || column >= width) throw new Error('数组平面或表格位置超出范围。');
  const planeIndices = new Array(leading.length);
  let remaining = plane;
  let origin = 0;
  for (let axis = leading.length - 1; axis >= 0; axis--) {
    const index = remaining % leading[axis];
    planeIndices[axis] = index;
    origin += strides[axis] * index;
    remaining = Math.floor(remaining / leading[axis]);
  }
  const pitchX = strides.at(-1) ?? 0;
  const pitchY = strides.at(-2) ?? 0;
  const sample = (x, y) => value(origin + x * pitchX + y * pitchY);
  const rows = Array.from({ length: Math.min(16, height - row) }, (_, y) =>
    Array.from({ length: Math.min(16, width - column) }, (_, x) => displayValue(sample(column + x, row + y))));
  if (!graph || !shape.length) return { ...metadata, width, height, plane, planes, planeIndices, row, column, rows, png: null };
  const first = sample(0, 0);
  const numeric = index => {
    const point = sample(index % width, Math.floor(index / width));
    if (typeof point === 'bigint') return Number(point - first);
    return Array.isArray(point) ? Math.hypot(...point) : Number(point);
  };
  const png = shape.length === 1 ? seriesPng(width, numeric) : grayscalePng(width, height, numeric);
  return { ...metadata, width, height, plane, planes, planeIndices, row, column, rows, png };
}

function arrayError(error) {
  return /[\u4e00-\u9fff]/u.test(error.message) ? error.message : '无法读取此 NumPy 文件。';
}

function readView(entries, array, indices) {
  let model;
  try { model = readArray(entries[array][1]); }
  catch (error) {
    if (entries.length === 1) throw error;
    return { arrayError: arrayError(error) };
  }
  return viewArray(model, indices);
}

try {
  const { data, archive, array, ...indices } = workerData;
  const entries = archive ? Object.entries(officeParts(data, name => /\.npy$/i.test(name) && !name.startsWith('/') && !name.includes('\\'))) : [['', data]];
  if (!entries.length || entries.length > 128) throw new Error('NPZ 没有可预览的数组，或数组数量超出限制。');
  if (array >= entries.length) throw new Error('选择的数组超出范围。');
  parentPort.postMessage({ ...readView(entries, array, indices), array,
    names: entries.map(([name]) => name.replace(/\.npy$/i, '')) });
} catch (error) {
  parentPort.postMessage({ error: arrayError(error) });
}
