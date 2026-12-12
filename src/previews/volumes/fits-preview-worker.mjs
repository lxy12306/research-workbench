import { parentPort, workerData } from 'node:worker_threads';
import { grayscalePng } from '../scientific-image.mjs';
import { compressedFitsImage, inflateFitsPlane } from './fits-compressed.mjs';
import { fitsTablePage } from './fits-table.mjs';

const block = 2880;
const readers = new Map([[8, 'getUint8'], [16, 'getInt16'], [32, 'getInt32'], [64, 'getBigInt64'], [-32, 'getFloat32'], [-64, 'getFloat64']]);
const padded = length => Math.ceil(length / block) * block;

function cardValue(value) {
  value = value.trimStart();
  if (value.startsWith("'")) return /^'((?:[^']|'')*)'/.exec(value)?.[1]?.replaceAll("''", "'").trimEnd();
  return value.split('/')[0].trim();
}

function unitsFrom(bytes) {
  const units = [];
  let offset = 0;
  while (offset < bytes.length && units.length < 64) {
    const keywords = new Map();
    const cards = [];
    let end = offset;
    for (; end + 80 <= bytes.length && end - offset < 288_000; end += 80) {
      const card = bytes.toString('ascii', end, end + 80);
      const key = card.slice(0, 8).trim();
      if (cards.length < 120 && key) cards.push(card.trimEnd());
      if (key === 'END') break;
      if (card.slice(8, 10) === '= ') keywords.set(key, cardValue(card.slice(10)));
    }
    if (bytes.toString('ascii', end, end + 8).trim() !== 'END') throw new Error('找不到完整的 FITS 文件头。');
    const extension = keywords.get('XTENSION');
    if (!units.length ? keywords.get('SIMPLE') !== 'T' : !extension) throw new Error('无法识别 FITS 数据单元。');
    const bits = Number(keywords.get('BITPIX'));
    const dimension = Number(keywords.get('NAXIS'));
    if (!readers.has(bits) || !Number.isSafeInteger(dimension) || dimension < 0 || dimension > 18) throw new Error('FITS 数据类型或轴数不受支持。');
    const axes = Array.from({ length: dimension }, (_, i) => Number(keywords.get('NAXIS' + (i + 1))));
    const parameters = Number(keywords.get('PCOUNT') ?? 0);
    const groups = Number(keywords.get('GCOUNT') ?? 1);
    if ([...axes, parameters, groups].some(n => !Number.isSafeInteger(n) || n < 0)) throw new Error('FITS 轴尺寸无效。');
    const randomGroups = keywords.get('GROUPS') === 'T';
    const arraySize = axes.length ? (randomGroups ? axes.slice(1) : axes).reduce((total, axis) => total * BigInt(axis), 1n) : 0n;
    const stride = Math.abs(bits) / 8;
    const bytesNeeded = (arraySize + BigInt(parameters)) * BigInt(groups) * BigInt(stride);
    const start = offset + padded(end + 80 - offset);
    if (BigInt(start) + bytesNeeded > BigInt(bytes.length)) throw new Error('FITS 数据长度不足，文件可能未完整上传。');
    const type = extension || 'PRIMARY';
    const image = ['PRIMARY', 'IMAGE'].includes(type) && !randomGroups && axes.length >= 2 && axes.every(axis => axis > 0);
    const compressed = type === 'BINTABLE' && bits === 8 && groups === 1 ? compressedFitsImage(keywords, axes, Number(bytesNeeded)) : null;
    const table = ['TABLE', 'BINTABLE'].includes(type) && keywords.get('ZIMAGE') !== 'T' && keywords.get('ZTABLE') !== 'T';
    units.push({ id: units.length, name: keywords.get('EXTNAME') ?? type, type, bits: compressed?.bits ?? bits,
      axes: compressed?.axes ?? axes, start, dataLength: Number(bytesNeeded), stride: compressed?.stride ?? stride, cards, image: image || Boolean(compressed),
      keywords, compressed, table });
    offset = start + padded(Number(bytesNeeded));
  }
  if (!units.length) throw new Error('FITS 文件没有数据单元。');
  return units;
}

function drawPlane(bytes, unit, plane) {
  const [width, height] = unit.axes;
  const size = width * height;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const reader = readers.get(unit.bits);
  const keywordNumber = (key, initial) => Number((unit.keywords.get(key) ?? initial).toString().replace(/[dD]/g, 'E'));
  const scale = keywordNumber('BSCALE', 1);
  const zero = keywordNumber('BZERO', 0);
  if (!Number.isFinite(scale) || !Number.isFinite(zero)) throw new Error('FITS 像素比例或零点无效。');
  const blank = unit.bits === 64 && /^[+-]?\d+$/.test(unit.keywords.get('BLANK') ?? '')
    ? BigInt(unit.keywords.get('BLANK')) : keywordNumber('BLANK', NaN);
  const initial = unit.start + plane * size * unit.stride;
  const read = index => view[reader](initial + index * unit.stride);
  let baseline;
  if (unit.bits === 64) for (let index = 0; index < size; index++) {
    const raw = read(index);
    if (raw !== blank && (baseline === undefined || raw < baseline)) baseline = raw;
  }
  const direction = Math.sign(scale);
  const pixel = index => {
    const raw = read(index);
    if ((unit.bits > 0 && raw === blank) || (typeof raw === 'number' && !Number.isFinite(raw))) return NaN;
    // Linear display scaling cancels BZERO and |BSCALE|, while negative BSCALE reverses contrast.
    if (!direction) return 0;
    return (typeof raw === 'bigint' ? Number(raw - baseline) : raw) * direction;
  };
  return grayscalePng(width, height, pixel, true);
}

try {
  const { data, hdu, plane, row, column, mode } = workerData;
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const units = unitsFrom(bytes);
  const preferred = units.find(unit => unit.image) ?? (mode === 'text' ? undefined : units.find(unit => unit.table));
  const selected = hdu === undefined ? preferred ?? units[0] : units[hdu];
  if (!selected) throw new Error('FITS 中没有选中的数据单元。');
  const planes = selected.image ? selected.axes.slice(2).reduce((total, axis) => total * axis, 1) : 0;
  if (plane > 0 && plane >= planes) throw new Error('选择的图像层超出范围。');
  let png = null;
  let table = null;
  if (mode !== 'text' && selected.image) {
    if (selected.compressed) {
      const decoded = inflateFitsPlane(bytes, selected.start, selected.compressed, plane);
      png = drawPlane(decoded, { ...selected, start: 0 }, 0);
    } else png = drawPlane(bytes, selected, plane);
  } else if (mode !== 'text' && selected.table) {
    table = fitsTablePage(bytes, selected, row, column);
  }
  parentPort.postMessage({ units: units.map(({ id, name, type, axes }) => ({ id, name, type, axes })),
    id: selected.id, bits: selected.bits, cards: selected.cards, plane, planes, png, table,
    ...(selected.compressed && { encoding: selected.compressed.algorithm + ' · BITPIX ' + selected.bits }) });
} catch (error) {
  parentPort.postMessage({ error: /[\u4e00-\u9fff]/u.test(error.message) ? error.message : '无法读取 FITS 文件。' });
}
