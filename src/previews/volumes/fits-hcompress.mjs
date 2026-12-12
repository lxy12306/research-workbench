// FITS H-COMPRESS uses Richard L. White's two-dimensional H-transform.
// Format reference: https://fits.gsfc.nasa.gov/registry/tilecompression.html
const huffmanSymbols = [1, 2, 4, 8, 3, 5, 10, 12, 15, 6, 7, 9, 11, 13, 0, 14];
const coefficientLimit = 2 ** 45;
const tilePixelLimit = 4 * 1024 * 1024;
const invalid = () => new Error('FITS HCOMPRESS 图块无效或超出预览范围。');

function bitReader(bytes) {
  let position = 25 * 8;
  const read = count => {
    if (position + count > bytes.length * 8) throw invalid();
    const index = Math.floor(position / 8);
    const word = bytes[index] * 256 + (bytes[index + 1] ?? 0);
    const value = (word >>> (16 - (position & 7) - count)) & ((1 << count) - 1);
    position += count;
    return value;
  };
  return { read, align: () => { position = Math.ceil(position / 8) * 8; } };
}

function readSymbol(read) {
  let prefix = read(3);
  if (prefix < 4) return huffmanSymbols[prefix];
  prefix = prefix * 2 + read(1);
  if (prefix < 13) return huffmanSymbols[prefix - 4];
  prefix = prefix * 2 + read(1);
  if (prefix < 31) return huffmanSymbols[prefix - 17];
  return huffmanSymbols[14 + read(1)];
}

function half(value) { return Math.ceil(value / 2); }

function levelSizes(width, height) {
  const dimensions = [[width, height]];
  while (width > 1 || height > 1) {
    width = half(width);
    height = half(height);
    dimensions.unshift([width, height]);
  }
  return dimensions;
}

function readQuadrant(read, values, stride, start, width, height, planes) {
  if (!width || !height || !planes) return;
  const columns = half(width);
  const rows = half(height);
  const levels = levelSizes(columns, rows);
  let parents = new Uint8Array(columns * rows);
  let children = new Uint8Array(parents.length);
  for (let plane = planes - 1; plane >= 0; plane--) {
    const encoding = read(4);
    if (encoding === 0) {
      for (let index = 0; index < parents.length; index++) parents[index] = read(4);
    } else if (encoding === 15) {
      parents[0] = readSymbol(read);
      for (let level = 1; level < levels.length; level++) {
        const [previousWidth] = levels[level - 1];
        const [childWidth, childHeight] = levels[level];
        // The stream stores children from the bottom right to the top left.
        for (let y = childHeight - 1; y >= 0; y--) {
          for (let x = childWidth - 1; x >= 0; x--) {
            const symbol = parents[(y >>> 1) * previousWidth + (x >>> 1)];
            const flag = 8 >>> (2 * (y & 1) + (x & 1));
            children[y * childWidth + x] = (symbol & flag) ? readSymbol(read) : 0;
          }
        }
        [parents, children] = [children, parents];
      }
    } else throw invalid();

    const weight = 2 ** plane;
    for (let y = 0; y < height; y++) {
      const packedRow = (y >>> 1) * columns;
      const offset = start + y * stride;
      const shift = 3 - 2 * (y & 1);
      for (let x = 0; x < width; x++) {
        if (parents[packedRow + (x >>> 1)] & (1 << (shift - (x & 1)))) values[offset + x] += weight;
      }
    }
  }
}

function unshuffle(values, scratch, first, step, count) {
  const split = half(count);
  for (let index = 0; index < count; index++) scratch[index] = values[first + index * step];
  for (let index = 0; index < count; index++) {
    values[first + index * step] = scratch[(index >>> 1) + (index & 1) * split];
  }
}

function roundCoefficient(value, unit) {
  if (unit === 1) return value;
  return Math.floor((value + unit / 2 - Number(value < 0)) / unit) * unit;
}

function adjustSlope(values, center, gap, slope, bound) {
  const value = values[center];
  const previous = values[center - gap];
  const next = values[center + gap];
  const min = Math.min(Math.max(next - value, value - previous), 0) * 4;
  const max = Math.max(Math.min(next - value, value - previous), 0) * 4;
  if (min >= max) return;
  const desired = Math.min(Math.max(next - previous, min), max);
  const change = Math.trunc((desired - values[slope] * 8) / 8);
  values[slope] += Math.min(Math.max(change, -bound), bound);
}

function smoothCoefficients(values, stride, width, height, bound) {
  for (let y = 2; y < height - 2; y += 2) {
    for (let x = 0; x < width; x += 2) {
      const center = y * stride + x;
      adjustSlope(values, center, 2 * stride, center + stride, bound);
    }
  }
  for (let y = 0; y < height; y += 2) {
    for (let x = 2; x < width - 2; x += 2) {
      const center = y * stride + x;
      adjustSlope(values, center, 2, center + 1, bound);
    }
  }
  for (let y = 2; y < height - 2; y += 2) {
    for (let x = 2; x < width - 2; x += 2) {
      const center = y * stride + x;
      const origin = values[center];
      const slopesY = 2 * values[center + stride];
      const slopesX = 2 * values[center + 1];
      const northWest = values[center - 2 * stride - 2];
      const northEast = values[center - 2 * stride + 2];
      const southWest = values[center + 2 * stride - 2];
      const southEast = values[center + 2 * stride + 2];
      const corners = [southEast - origin, origin - southWest, origin - northEast, northWest - origin];
      const slopes = [-slopesY - slopesX, slopesY - slopesX, -slopesY + slopesX, slopesY + slopesX];
      const min = Math.max(...corners.map((corner, index) => Math.min(corner, 0) + slopes[index])) * 16;
      const max = Math.min(...corners.map((corner, index) => Math.max(corner, 0) + slopes[index])) * 16;
      if (min >= max) continue;
      const desired = Math.min(Math.max(southEast + northWest - northEast - southWest, min), max);
      const diagonal = center + stride + 1;
      const change = Math.trunc((desired - values[diagonal] * 64) / 64);
      values[diagonal] += Math.min(Math.max(change, -bound), bound);
    }
  }
}

function inverseTransform(values, width, height, smoothing) {
  const levels = levelSizes(width, height);
  values[0] = roundCoefficient(values[0], 2 ** levels.length);
  const scratch = new Float64Array(Math.max(width, height));
  for (let level = 1; level < levels.length; level++) {
    const [columns, rows] = levels[level];
    const last = level === levels.length - 1;
    const unit = 2 ** (levels.length - level - 1);
    const divisor = last ? 4 : 2;
    for (let y = 0; y < rows; y++) unshuffle(values, scratch, y * width, 1, columns);
    for (let x = 0; x < columns; x++) unshuffle(values, scratch, x, width, rows);
    if (smoothing) smoothCoefficients(values, width, columns, rows, smoothing);
    for (let y = 0; y < rows; y += 2) {
      const hasLower = y + 1 < rows;
      for (let x = 0; x < columns; x += 2) {
        const index = y * width + x;
        const hasRight = x + 1 < columns;
        let average = values[index];
        if (hasLower && hasRight) {
          let vertical = roundCoefficient(values[index + width], unit * 2);
          let horizontal = roundCoefficient(values[index + 1], unit * 2);
          const diagonal = roundCoefficient(values[index + width + 1], unit);
          const carry = (Math.floor(diagonal / unit) & 1) * unit;
          vertical += vertical < 0 ? carry : -carry;
          horizontal += horizontal < 0 ? carry : -carry;
          const parity = Math.floor(diagonal / (unit * 2)) ^ Math.floor(vertical / (unit * 2)) ^
            Math.floor(horizontal / (unit * 2));
          const delta = (parity & 1) * unit * 2;
          average += average < 0 && !carry ? delta : carry - delta;
          values[index] = Math.floor((average - vertical - horizontal + diagonal) / divisor);
          values[index + 1] = Math.floor((average - vertical + horizontal - diagonal) / divisor);
          values[index + width] = Math.floor((average + vertical - horizontal - diagonal) / divisor);
          values[index + width + 1] = Math.floor((average + vertical + horizontal + diagonal) / divisor);
        } else if (hasLower || hasRight) {
          const neighbor = index + (hasLower ? width : 1);
          const detail = roundCoefficient(values[neighbor], unit * 2);
          const carry = (Math.floor(detail / (unit * 2)) & 1) * unit * 2;
          average += average < 0 ? carry : -carry;
          values[index] = Math.floor((average - detail) / divisor);
          values[neighbor] = Math.floor((average + detail) / divisor);
        } else values[index] = Math.floor(average / divisor);
      }
    }
  }
}

export function hcompressSmooth(keywords) {
  for (const [name, value] of keywords) {
    const parameter = /^ZNAME(\d+)$/.exec(name);
    if (parameter && value === 'SMOOTH') {
      const setting = keywords.get('ZVAL' + parameter[1]);
      if (setting === '1' || setting === 'T') return true;
      return setting === '0' || setting === 'F' ? false : null;
    }
  }
  return false;
}

export function decodeHcompress(bytes, width, height, stride, smooth) {
  const pixels = width * height;
  if (![1, 2, 4].includes(stride) || width < 1 || height < 1 || bytes.length < 26 ||
      bytes.readUInt16BE(0) !== 0xdd99 || bytes.readInt32BE(2) !== height ||
      bytes.readInt32BE(6) !== width || pixels > tilePixelLimit || pixels < 2) throw invalid();
  const factor = Math.max(1, bytes.readInt32BE(10));
  const sum = Number(bytes.readBigInt64BE(14));
  const planes = bytes.subarray(22, 25);
  const limit = smooth ? coefficientLimit / 4 : coefficientLimit;
  if (planes.some(count => count > 45) || Math.abs(sum) * factor >= limit) throw invalid();
  const values = new Float64Array(pixels);
  const { read, align } = bitReader(bytes);
  const left = half(width);
  const top = half(height);
  readQuadrant(read, values, width, 0, left, top, planes[0]);
  readQuadrant(read, values, width, left, width - left, top, planes[1]);
  readQuadrant(read, values, width, top * width, left, height - top, planes[1]);
  readQuadrant(read, values, width, top * width + left, width - left, height - top, planes[2]);
  if (read(4) !== 0) throw invalid();
  align();
  for (let index = 0; index < pixels; index++) {
    if (!values[index]) continue;
    const magnitude = values[index] * factor;
    if (magnitude >= limit) throw invalid();
    values[index] = read(1) ? -magnitude : magnitude;
  }
  values[0] = sum * factor;
  inverseTransform(values, width, height, smooth ? Math.floor(factor / 2) : 0);
  const sampleMin = stride === 1 ? 0 : -(2 ** (8 * stride - 1));
  const sampleMax = stride === 1 ? 255 : 2 ** (8 * stride - 1) - 1;
  const output = Buffer.allocUnsafe(pixels * stride);
  for (let index = 0; index < pixels; index++) {
    const value = values[index];
    if (factor === 1 && (value < sampleMin || value > sampleMax)) throw invalid();
    // Lossy inversion can overshoot. Pack to the declared pixel width, as CFITSIO does.
    if (stride === 1) output[index] = value & 255;
    else if (stride === 2) output.writeInt16BE(value << 16 >> 16, stride * index);
    else output.writeInt32BE(value | 0, stride * index);
  }
  return output;
}
