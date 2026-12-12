import { gunzipSync } from 'node:zlib';
import { decodeHcompress, hcompressSmooth } from './fits-hcompress.mjs';
import { fitsBinaryColumns } from './fits-table.mjs';

const validBits = new Set([8, 16, 32, 64, -32, -64]);
const riceSelectors = new Map([
  [1, { selectorBits: 3, direct: 7 }], [2, { selectorBits: 4, direct: 15 }],
  [4, { selectorBits: 5, direct: 26 }],
]);
const bytesPerPlane = 32 * 1024 * 1024;
const bytesPerRead = 64 * 1024 * 1024;
const ditherMethods = new Map([['NO_DITHER', 0], ['SUBTRACTIVE_DITHER_1', 1], ['SUBTRACTIVE_DITHER_2', 2]]);
const tileNumberReaders = { B: 'readUInt8', I: 'readInt16BE', J: 'readInt32BE', K: 'readBigInt64BE',
  E: 'readFloatBE', D: 'readDoubleBE' };
const randomCount = 10_000;
const ditheredZero = -2147483646;
const plioMax = 0xffffff;
const product = values => values.reduce((value, factor) => value * factor, 1);
const positive = value => Number.isSafeInteger(value) && value > 0;
const fitsNumber = value => Number(value?.replace(/[dD]/g, 'E'));
let ditherRandoms;

function riceParameters(keywords) {
  const settings = new Map();
  for (const [key, value] of keywords) {
    const position = /^ZNAME(\d+)$/.exec(key);
    if (!position || !['BYTEPIX', 'BLOCKSIZE'].includes(value)) continue;
    const number = Number(keywords.get('ZVAL' + position[1]));
    if (!positive(number) || settings.has(value)) return null;
    settings.set(value, number);
  }
  const sampleBytes = settings.get('BYTEPIX') ?? 4;
  const blockSize = settings.get('BLOCKSIZE') ?? 32;
  const format = riceSelectors.get(sampleBytes);
  return format ? { sampleBytes, blockSize, ...format } : null;
}

function riceBitReader(bytes) {
  let position = 0;
  function bits(count) {
    let value = 0;
    while (count > 0) {
      const octet = bytes[position >>> 3];
      if (octet === undefined) throw new Error('FITS Rice 图块数据提前结束。');
      const available = 8 - (position & 7);
      const take = Math.min(count, available);
      value = (value << take) | ((octet >>> (available - take)) & ((1 << take) - 1));
      position += take;
      count -= take;
    }
    return value >>> 0;
  }
  function quotient(maximum) {
    let zeros = 0;
    while (zeros <= maximum) {
      const octet = bytes[position >>> 3];
      if (octet === undefined) throw new Error('FITS Rice 图块数据提前结束。');
      const available = 8 - (position & 7);
      const remaining = octet & ((1 << available) - 1);
      if (remaining) {
        const leading = available - (32 - Math.clz32(remaining));
        position += leading + 1;
        if (zeros + leading <= maximum) return zeros + leading;
        break;
      }
      position += available;
      zeros += available;
    }
    throw new Error('FITS Rice 图块的像素差值越界。');
  }
  return { bits, quotient };
}

function decodeRice(bytes, pixels, stride, { sampleBytes, blockSize, selectorBits, direct }) {
  const reader = riceBitReader(bytes);
  const width = sampleBytes * 8;
  const mask = 2 ** width - 1;
  const signedLimit = (mask + 1) / 2;
  const output = Buffer.allocUnsafe(pixels * stride);
  let previous = reader.bits(width);
  for (let index = 0; index < pixels;) {
    const mode = reader.bits(selectorBits);
    if (mode > direct) throw new Error('FITS Rice 图块的编码模式无效。');
    const lowBits = mode - 1;
    const factor = 2 ** lowBits;
    const maxQuotient = Math.floor(mask / factor);
    const end = index + Math.min(blockSize, pixels - index);
    for (; index < end; index++) {
      const difference = mode === 0 ? 0 : mode === direct ? reader.bits(width) :
        reader.quotient(maxQuotient) * factor + reader.bits(lowBits);
      const delta = difference & 1 ? -((difference >>> 1) + 1) : difference >>> 1;
      previous = ((previous + delta) & mask) >>> 0;
      if (sampleBytes === stride) output.writeUIntBE(previous, index * stride, stride);
      else {
        const pixel = sampleBytes === 1 || previous < signedLimit ? previous : previous - mask - 1;
        const limit = 2 ** (stride * 8 - 1);
        if ((stride === 1 && (pixel < 0 || pixel > 255)) ||
            (stride > 1 && (pixel < -limit || pixel >= limit))) throw new Error('FITS Rice 图块的像素超过图像声明的类型。');
        if (stride === 1) output[index] = pixel;
        else output.writeIntBE(pixel, index * stride, stride);
      }
    }
  }
  return output;
}

function decodePlio(bytes, pixels, stride) {
  const words = bytes.length / 2;
  const invalid = () => new Error('FITS PLIO 图块的行列表无效。');
  if (!Number.isInteger(words) || words < 3) throw invalid();
  const read = index => bytes.readUInt16BE(index * 2);
  const version = bytes.readInt16BE(4);
  const start = version > 0 ? 3 : read(1);
  if (version <= 0 && (version !== -100 || start < 7 || words < start)) throw invalid();
  const end = version > 0 ? version : read(3) + 32768 * read(4);
  if (end < start || end !== words || (version <= 0 && read(3) >= 32768)) throw invalid();
  const output = Buffer.alloc(pixels * stride);
  const pattern = Buffer.alloc(stride);
  const maximum = stride === 1 ? 255 : stride === 2 ? 32767 : plioMax;
  let pixel = 0;
  let high = 1;
  const run = (length, value) => {
    if (length > pixels - pixel || value > maximum) throw invalid();
    if (value !== 0 && length > 0) {
      if (stride === 8) pattern.writeBigInt64BE(BigInt(value));
      else if (stride === 1) pattern[0] = value;
      else pattern.writeIntBE(value, 0, stride);
      output.fill(pattern, pixel * stride, (pixel + length) * stride);
    }
    pixel += length;
  };
  for (let index = start; index < end; index++) {
    const word = read(index);
    if (word > 32767) throw invalid();
    const opcode = word >>> 12;
    const number = word & 4095;
    switch (opcode) {
      case 0: run(number, 0); break;
      case 1:
        if (++index === end) throw invalid();
        high = read(index) * 4096 + number;
        break;
      case 2: high += number; break;
      case 3: high -= number; break;
      case 4: run(number, high); break;
      case 5:
        if (number === 0) throw invalid();
        run(number - 1, 0);
        run(1, high);
        break;
      case 6: high += number; break;
      case 7: high -= number; break;
    }
    if (high < 0 || high > plioMax) throw invalid();
    if (opcode >= 6) run(1, high);
  }
  if (pixel < pixels) run(pixels - pixel, 0);
  return output;
}

function imageNullMask(keywords, field) {
  if (!field) return undefined;
  const name = keywords.get('ZMASKCMP');
  const algorithm = name === 'RICE_ONE' ? 'RICE_1' : name;
  if (!['RICE_1', 'PLIO_1', 'GZIP_1', 'GZIP_2'].includes(algorithm)) return null;
  const base = algorithm === 'PLIO_1' && field.base === 'I' ? 'I' : 'B';
  const column = tileColumn(field, base);
  return column && { algorithm, column, blank: keywords.get('BLANK') };
}

function nullPixel(bits, stride, blank) {
  const pattern = Buffer.alloc(stride);
  if (bits === -32) pattern.writeFloatBE(NaN);
  else if (bits === -64) pattern.writeDoubleBE(NaN);
  else {
    if (!/^[+-]?\d+$/.test(blank ?? '')) throw new Error('FITS 空像素掩码缺少有效的 BLANK 值。');
    const value = BigInt(blank);
    const maximum = bits === 8 ? 255n : (1n << BigInt(bits - 1)) - 1n;
    const minimum = bits === 8 ? 0n : -maximum - 1n;
    if (value < minimum || value > maximum) throw new Error('FITS 空像素掩码的 BLANK 值超出图像类型范围。');
    if (bits === 64) pattern.writeBigInt64BE(value);
    else if (bits === 8) pattern[0] = Number(value);
    else pattern.writeIntBE(Number(value), 0, stride);
  }
  return pattern;
}

function inflateTile(data, length) {
  try { return gunzipSync(data, { maxOutputLength: length }); }
  catch { throw new Error('FITS 图块无法解压或长度不符。'); }
}

function applyNullMask(data, image, pixels, decoded, shuffled) {
  const { bits, stride, mask } = image;
  let values;
  if (mask.algorithm === 'RICE_1') {
    values = decodeRice(data, pixels, 1, { sampleBytes: 1, blockSize: 32, ...riceSelectors.get(1) });
  } else if (mask.algorithm === 'PLIO_1') values = decodePlio(data, pixels, 1);
  else values = inflateTile(data, pixels);
  if (values.length !== pixels) throw new Error('FITS 空像素掩码长度不符。');
  let pattern;
  for (let index = 0; index < pixels; index++) {
    const value = values[index];
    if (value === 0) continue;
    if (value !== 1) throw new Error('FITS 空像素掩码包含无效标记。');
    pattern ??= nullPixel(bits, stride, mask.blank);
    if (!shuffled) pattern.copy(decoded, index * stride);
    else for (let octet = 0; octet < stride; octet++) decoded[octet * pixels + index] = pattern[octet];
  }
}

function tileNumber(keywords, columns, name, types, alternate) {
  const field = columns.get(name);
  if (!field) {
    const raw = keywords.get(name) ?? keywords.get(alternate);
    return raw === undefined ? undefined : { value: fitsNumber(raw) };
  }
  if (field.repeat !== 1 || !types.includes(field.type)) return null;
  return { offset: field.offset, read: tileNumberReaders[field.type] };
}

function quantizedImage(keywords, columns, bits) {
  const methodName = keywords.get('ZQUANTIZ');
  const scale = tileNumber(keywords, columns, 'ZSCALE', 'ED');
  const zero = tileNumber(keywords, columns, 'ZZERO', 'ED');
  if (scale === undefined && zero === undefined) {
    return bits < 0 && methodName && methodName !== 'NONE' ? null : undefined;
  }
  const method = ditherMethods.get(methodName ?? 'NO_DITHER');
  const seed = fitsNumber(keywords.get('ZDITHER0') ?? '1');
  const blank = tileNumber(keywords, columns, 'ZBLANK', 'BIJK', 'BLANK');
  if (bits > 0 || !scale || !zero || blank === null || method === undefined ||
      (method && (!positive(seed) || seed > randomCount))) return null;
  return { scale, zero, blank, method, seed };
}

function startDither(row, seed) {
  if (!ditherRandoms) {
    ditherRandoms = new Float32Array(randomCount);
    const modulus = 2147483647;
    let state = 1;
    for (let index = 0; index < randomCount; index++) {
      state = (state * 16807) % modulus;
      ditherRandoms[index] = state / modulus;
    }
  }
  let group = (row + seed - 1) % randomCount;
  let index = Math.floor(Math.fround(ditherRandoms[group] * 500));
  return () => {
    const value = ditherRandoms[index++];
    if (index === randomCount) {
      group = (group + 1) % randomCount;
      index = Math.floor(Math.fround(ditherRandoms[group] * 500));
    }
    return value;
  };
}

function restoreFloatTile(tile, pixels, sampleStride, shuffled, image, bytes, start, row) {
  const { quantized, stride } = image;
  const rowStart = start + row * image.rowWidth;
  const read = field => !field?.read ? field?.value : Number(bytes[field.read](rowStart + field.offset));
  const scale = read(quantized.scale);
  const zero = read(quantized.zero);
  const blank = read(quantized.blank);
  if (!Number.isFinite(scale) || !Number.isFinite(zero) ||
      (blank !== undefined && (!Number.isInteger(blank) || blank < -2147483648 || blank > 2147483647))) {
    throw new Error('FITS 图块的浮点量化参数无效。');
  }
  const random = quantized.method ? startDither(row, quantized.seed) : null;
  const output = Buffer.allocUnsafe(pixels * stride);
  const write = stride === 4 ? 'writeFloatBE' : 'writeDoubleBE';
  const signLimit = 2 ** (sampleStride * 8 - 1);
  for (let index = 0; index < pixels; index++) {
    let pixel;
    if (shuffled) {
      pixel = 0;
      for (let octet = 0; octet < sampleStride; octet++) pixel = pixel * 256 + tile[octet * pixels + index];
      if (sampleStride > 1 && pixel >= signLimit) pixel -= signLimit * 2;
    } else {
      pixel = sampleStride === 1 ? tile[index] : tile.readIntBE(index * sampleStride, sampleStride);
    }
    const noise = random?.();
    let value;
    // CFITSIO reserves -2147483646 for exact zeros. ZBLANK takes precedence.
    if (pixel === blank) value = NaN;
    else if (quantized.method === 2 && pixel === ditheredZero) value = 0;
    else value = (noise === undefined ? pixel : pixel - noise + 0.5) * scale + zero;
    output[write](value, index * stride);
  }
  return output;
}

export function compressedFitsImage(keywords, tableAxes, dataLength) {
  if (keywords.get('ZIMAGE') !== 'T') return null;
  const compression = keywords.get('ZCMPTYPE');
  const algorithm = compression === 'RICE_ONE' ? 'RICE_1' : compression;
  if (!['GZIP_1', 'GZIP_2', 'RICE_1', 'PLIO_1', 'HCOMPRESS_1'].includes(algorithm)) return null;
  const bits = Number(keywords.get('ZBITPIX'));
  const dimension = Number(keywords.get('ZNAXIS'));
  if (!validBits.has(bits) || !positive(dimension) || dimension < 2 || dimension > 18 || tableAxes.length !== 2) return null;
  const axes = Array.from({ length: dimension }, (_, i) => Number(keywords.get('ZNAXIS' + (i + 1))));
  const tile = Array.from({ length: dimension }, (_, i) => Number(keywords.get('ZTILE' + (i + 1)) ?? (i === 0 ? axes[0] : 1)));
  if (![...axes, ...tile].every(positive) || !positive(product(axes.slice(2)))) return null;
  const stride = Math.abs(bits) / 8;
  const counts = axes.map((axis, index) => Math.ceil(axis / tile[index]));
  const [rowWidth, rows] = tableAxes;
  if (product(counts) !== rows || !positive(rowWidth)) return null;
  const fields = fitsBinaryColumns(keywords, rowWidth);
  if (!fields) return null;
  const columns = new Map(fields.filter(field => field.name).map(field => [field.name.toUpperCase(), field]));
  const plio = algorithm === 'PLIO_1';
  const mask = imageNullMask(keywords, columns.get('NULL_PIXEL_MASK'));
  if ((plio && bits < 0) || mask === null) return null;
  const data = tileColumn(columns.get('COMPRESSED_DATA'), plio ? 'I' : 'B');
  if (!data) return null;
  const quantized = quantizedImage(keywords, columns, bits);
  if (quantized === null) return null;
  const smooth = algorithm === 'HCOMPRESS_1' ? hcompressSmooth(keywords) : false;
  if (smooth === null || (algorithm === 'HCOMPRESS_1' && (bits === 64 || tile.slice(2).some(size => size !== 1)))) return null;
  const rice = algorithm === 'RICE_1' && (quantized || (bits > 0 && bits <= 32)) ? riceParameters(keywords) : null;
  if (algorithm === 'RICE_1' && !rice) return null;
  const tableSize = rowWidth * rows;
  const heap = Number(keywords.get('THEAP') ?? tableSize);
  if (!Number.isSafeInteger(heap) || heap < tableSize || heap > dataLength) return null;
  return { bits, axes, tile, stride, counts, rowWidth, heap, dataLength, algorithm, rice, quantized,
    smooth, mask, data, fallback: tileColumn(columns.get('GZIP_COMPRESSED_DATA'), 'B') };
}

function tileColumn(field, base) {
  if (field?.repeat !== 1 || !field.variable || field.base !== base) return null;
  return { offset: field.offset, long: field.type === 'Q', elementBytes: base === 'I' ? 2 : 1 };
}

function compressedTile(bytes, start, index, image, column) {
  if (!column) return null;
  const descriptor = start + index * image.rowWidth + column.offset;
  const count = column.long ? Number(bytes.readBigInt64BE(descriptor)) : bytes.readInt32BE(descriptor);
  const length = count * column.elementBytes;
  const offset = column.long ? Number(bytes.readBigInt64BE(descriptor + 8)) : bytes.readInt32BE(descriptor + 4);
  if (!length) return null;
  if (!positive(length) || !Number.isSafeInteger(offset) || offset < 0 || offset + length > image.dataLength - image.heap) {
    throw new Error('FITS 压缩图块的偏移或长度无效。');
  }
  return bytes.subarray(start + image.heap + offset, start + image.heap + offset + length);
}

export function inflateFitsPlane(bytes, start, image, plane) {
  const { axes, tile, counts, stride, algorithm } = image;
  const [width, height] = axes;
  if (width * height * stride > bytesPerPlane || counts[0] * counts[1] > 50_000) throw new Error('FITS 图像层超过预览容量。');
  const output = Buffer.alloc(width * height * stride);
  const higher = axes.slice(2).map(length => {
    const coordinate = plane % length;
    plane = Math.floor(plane / length);
    return coordinate;
  });
  const tileHigher = higher.map((coordinate, index) => Math.floor(coordinate / tile[index + 2]));
  const countsHigher = counts.slice(2);
  const tileIndex = tileHigher.reduceRight((row, coordinate, index) => row * countsHigher[index] + coordinate, 0);
  const outerTileSizes = tileHigher.map((coordinate, index) => Math.min(tile[index + 2], axes[index + 2] - coordinate * tile[index + 2]));
  const layerInTile = higher.reduceRight((layer, coordinate, index) => layer * outerTileSizes[index] + coordinate % tile[index + 2], 0);
  let expanded = 0;
  for (let y = 0; y < counts[1]; y++) {
    for (let x = 0; x < counts[0]; x++) {
      const tileWidth = Math.min(tile[0], width - x * tile[0]);
      const tileHeight = Math.min(tile[1], height - y * tile[1]);
      const row = (tileIndex * counts[1] + y) * counts[0] + x;
      const primary = compressedTile(bytes, start, row, image, image.data);
      const data = primary ?? compressedTile(bytes, start, row, image, image.fallback);
      if (!data) throw new Error('FITS 缺少压缩图块。');
      const mask = compressedTile(bytes, start, row, image, image.mask?.column);
      const pixels = tileWidth * tileHeight * product(outerTileSizes);
      const expected = pixels * stride;
      const quantized = primary && image.quantized;
      const encodedStride = quantized ? 4 : stride;
      expanded += expected + (mask ? pixels : 0);
      if (expanded > bytesPerRead) throw new Error('FITS 图像层的解压数据超过容量。');
      let decoded;
      if (primary && image.rice) decoded = decodeRice(data, pixels, encodedStride, image.rice);
      else if (primary && algorithm === 'PLIO_1') decoded = decodePlio(data, pixels, stride);
      else if (primary && algorithm === 'HCOMPRESS_1') decoded = decodeHcompress(data, tileWidth, tileHeight, encodedStride, image.smooth);
      else decoded = inflateTile(data, pixels * encodedStride);
      const sampleStride = decoded.length / pixels;
      let shuffled = primary && algorithm === 'GZIP_2' && sampleStride > 1;
      if (quantized && [1, 2, 4].includes(sampleStride)) {
        decoded = restoreFloatTile(decoded, pixels, sampleStride, shuffled, image, bytes, start, row);
        shuffled = false;
      }
      if (decoded.length !== expected) throw new Error('FITS 图块解压长度不符。');
      if (mask) applyNullMask(mask, image, pixels, decoded, shuffled);
      for (let line = 0; line < tileHeight; line++) {
        const from = (layerInTile * tileHeight + line) * tileWidth;
        const to = ((y * tile[1] + line) * width + x * tile[0]) * stride;
        if (!shuffled) decoded.copy(output, to, from * stride, (from + tileWidth) * stride);
        else for (let pixel = 0; pixel < tileWidth; pixel++) {
          for (let index = 0; index < stride; index++) output[to + pixel * stride + index] = decoded[index * pixels + from + pixel];
        }
      }
    }
  }
  return output;
}
