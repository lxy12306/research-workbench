import { parentPort, workerData } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';
import { voxelSlice } from './voxel-slice.mjs';

const dataLimit = 48 * 1024 * 1024;
const types = new Map([
  [2, ['uint8', 1, 'getUint8']], [4, ['int16', 2, 'getInt16']], [8, ['int32', 4, 'getInt32']],
  [16, ['float32', 4, 'getFloat32']], [32, ['complex64', 8, 'getFloat32', 4]], [64, ['float64', 8, 'getFloat64']],
  [128, ['RGB24', 3]], [256, ['int8', 1, 'getInt8']], [512, ['uint16', 2, 'getUint16']],
  [768, ['uint32', 4, 'getUint32']], [1024, ['int64', 8, 'getBigInt64']], [1280, ['uint64', 8, 'getBigUint64']],
  [1792, ['complex128', 16, 'getFloat64', 8]], [2304, ['RGBA32', 4]],
]);
const field = {
  348: { version: 1, magic: 344, minOffset: 352, dimension: 40, dtype: 70, spacing: 76, offset: 108,
    scale: 112, units: 123, qform: 252, sform: 254, affine: 280, realBytes: 4, dimBytes: 2 },
  540: { version: 2, magic: 4, minOffset: 544, dimension: 16, dtype: 12, spacing: 104, offset: 168,
    scale: 176, units: 500, qform: 344, sform: 348, affine: 400, realBytes: 8, dimBytes: 8 },
};

function quaternionAffine([b, c, d, ...origin], spacing, qfac) {
  if (![b, c, d, ...origin, qfac].every(Number.isFinite) || spacing.length < 3 ||
      spacing.some(value => !Number.isFinite(value) || value <= 0)) return null;
  const norm = b * b + c * c + d * d;
  if (norm > 1.00001) return null;
  const a = norm < 0.9999999 ? Math.sqrt(1 - norm) : 0;
  if (!a) {
    const length = Math.sqrt(norm);
    b /= length;
    c /= length;
    d /= length;
  }
  const scale = [spacing[0], spacing[1], spacing[2] * (qfac < 0 ? -1 : 1)];
  const matrix = [
    [a * a + b * b - c * c - d * d, 2 * (b * c - a * d), 2 * (b * d + a * c)],
    [2 * (b * c + a * d), a * a + c * c - b * b - d * d, 2 * (c * d - a * b)],
    [2 * (b * d - a * c), 2 * (c * d + a * b), a * a + d * d - b * b - c * c],
  ];
  return matrix.map((row, axis) => [...row.map((value, index) => value * scale[index]), origin[axis]]);
}

function alignedRas(shape, transform) {
  if (shape.length < 3 || !transform || !transform.flat().every(Number.isFinite)) return null;
  const axes = [];
  const spacing = [];
  const strides = [];
  const sourceStrides = [1, shape[0], shape[0] * shape[1]];
  let offset = 0;
  for (let source = 0; source < 3; source++) {
    const direction = transform.map(row => row[source]);
    const absolute = direction.map(Math.abs);
    const dominant = Math.max(...absolute);
    const world = absolute.indexOf(dominant);
    if (dominant === 0 || axes[world] !== undefined ||
        absolute.some((value, axis) => axis !== world && value > dominant * 0.00001)) return null;
    axes[world] = source;
    spacing[world] = dominant;
    strides[world] = sourceStrides[source] * Math.sign(direction[world]);
    if (strides[world] < 0) offset += (shape[source] - 1) * sourceStrides[source];
  }
  const appreciableSkew = transform.some((row, world) => row.slice(0, 3).reduce((sum, value, source) =>
    source === axes[world] ? sum : sum + Math.abs(value / spacing[world]) * (shape[source] - 1), 0) > 0.01);
  if (appreciableSkew) return null;
  return { shape: [...axes.map(axis => shape[axis]), ...shape.slice(3)], spacing, strides, offset };
}

function inverseSpatial(matrix) {
  const scale = [0, 1, 2].map(column => Math.hypot(...matrix.map(row => row[column])));
  if (scale.some(value => !Number.isFinite(value) || value === 0)) return null;
  const [[a, b, c], [d, e, f], [g, h, i]] = matrix.map(row => row.map((value, column) => value / scale[column]));
  const adjugate = [
    [e * i - f * h, c * h - b * i, b * f - c * e],
    [f * g - d * i, a * i - c * g, c * d - a * f],
    [d * h - e * g, b * g - a * h, a * e - b * d],
  ];
  const determinant = a * adjugate[0][0] + b * adjugate[1][0] + c * adjugate[2][0];
  if (Math.abs(determinant) < 1e-9) return null;
  const inverse = adjugate.map((row, axis) => row.map(value => value / determinant / scale[axis]));
  return inverse.flat().every(Number.isFinite) ? inverse : null;
}

function obliqueRas(shape, transform) {
  if (shape.length < 3 || !transform || !transform.flat().every(Number.isFinite)) return null;
  const matrix = transform.map(row => row.slice(0, 3));
  const inverse = inverseSpatial(matrix);
  if (!inverse) return null;
  const sourceShape = shape.slice(0, 3);
  const extent = matrix.map(row => row.reduce((size, value, axis) => size + Math.abs(value) * sourceShape[axis], 0));
  if (extent.some(value => !Number.isFinite(value) || value === 0)) return null;
  // The visible grid spans the transformed voxel edges. Coordinates are relative to the affine translation.
  const minimum = matrix.map(row => row.reduce((start, value, axis) =>
    start + Math.min(-0.5 * value, (sourceShape[axis] - 0.5) * value), 0));
  const spacing = extent.map((length, axis) => Math.max(length / 1024, 1 / Math.hypot(...inverse.map(row => row[axis]))));
  const lengths = extent.map((length, axis) => Math.max(1, Math.min(1024, Math.ceil(length / spacing[axis] - 1e-10))));
  const origin = minimum.map((start, axis) => start + (extent[axis] - (lengths[axis] - 1) * spacing[axis]) / 2);
  const center = inverse.map(row => row.reduce((position, value, axis) => position + value * origin[axis], 0));
  const steps = inverse.map(row => row.map((value, axis) => value * spacing[axis]));
  if (![...center, ...steps.flat()].every(Number.isFinite)) return null;
  const [nx, ny, nz] = sourceShape;
  return {
    shape: [...lengths, ...shape.slice(3)], spacing,
    sliceIndexer([horizontal, vertical, depth], slice, frame) {
      const base = center.map((value, axis) => value + steps[axis][depth] * slice);
      const xSteps = steps.map(row => row[horizontal]);
      const ySteps = steps.map(row => row[vertical]);
      const first = frame * nx * ny * nz;
      return (x, y) => {
        const i = Math.round(base[0] + x * xSteps[0] + y * ySteps[0]);
        const j = Math.round(base[1] + x * xSteps[1] + y * ySteps[1]);
        const k = Math.round(base[2] + x * xSteps[2] + y * ySteps[2]);
        if (!(i >= 0 && i < nx && j >= 0 && j < ny && k >= 0 && k < nz)) return -1;
        return first + i + j * nx + k * nx * ny;
      };
    },
  };
}

function headerOf(bytes) {
  if (bytes.length < 348) throw new Error('NIfTI 文件头不完整。');
  const little = Boolean(field[bytes.readUInt32LE(0)]);
  const headerSize = little ? bytes.readUInt32LE(0) : bytes.readUInt32BE(0);
  const header = field[headerSize];
  if (!header || bytes.length < headerSize) throw new Error('NIfTI 文件头不完整或尺寸无效。');
  const magic = bytes.toString('latin1', header.magic, header.magic + (header.version === 1 ? 4 : 8));
  const suffix = header.version === 1 ? '1\0' : '2\0\r\n\x1a\n';
  const detached = magic === 'ni' + suffix;
  if (!detached && magic !== 'n+' + suffix) {
    throw new Error('当前预览需要有效的 NIfTI-1 或 NIfTI-2 文件头。');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const old = header.version === 1;
  const dim = index => old ? view.getInt16(header.dimension + index * 2, little) :
    Number(view.getBigInt64(header.dimension + index * 8, little));
  const real = offset => old ? view.getFloat32(offset, little) : view.getFloat64(offset, little);
  const codeAt = offset => old ? view.getInt16(offset, little) : view.getInt32(offset, little);
  const dimensions = dim(0);
  if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 7) throw new Error('NIfTI 维度声明无效。');
  const shape = Array.from({ length: dimensions }, (_item, index) => dim(index + 1));
  if (shape.some(size => !Number.isSafeInteger(size) || size < 1)) throw new Error('NIfTI 各轴长度无效。');
  const type = types.get(view.getInt16(header.dtype, little));
  if (!type || type[1] * 8 !== view.getInt16(header.dtype + 2, little)) throw new Error('不支持此 NIfTI 数据类型或位深。');
  const rawOffset = old ? real(header.offset) : Number(view.getBigInt64(header.offset, little));
  const offset = Math.max(detached ? 0 : header.minOffset, rawOffset);
  const voxels = shape.reduce((total, size) => total * BigInt(size), 1n);
  if (!Number.isSafeInteger(offset)) throw new Error('NIfTI 图像数据偏移无效。');
  const spacing = shape.slice(0, 3).map((_item, index) => Math.abs(real(header.spacing + (index + 1) * header.realBytes)));
  const units = (old ? view.getUint8(header.units) : view.getUint32(header.units, little)) & 7;
  const rawSlope = real(header.scale);
  const rawIntercept = real(header.scale + header.realBytes);
  const scaled = Number.isFinite(rawSlope) && rawSlope !== 0;
  const slope = scaled ? rawSlope : 1;
  const intercept = scaled && Number.isFinite(rawIntercept) ? rawIntercept : 0;
  const qform = codeAt(header.qform);
  const sform = codeAt(header.sform);
  const affine = sform > 0 ? Array.from({ length: 3 }, (_row, row) => Array.from({ length: 4 }, (_cell, column) =>
    real(header.affine + (row * 4 + column) * header.realBytes))) : null;
  const quaternionOffset = header.sform + (old ? 2 : 4);
  const qformAffine = qform > 0 ? quaternionAffine(Array.from({ length: 6 }, (_, index) =>
    real(quaternionOffset + index * header.realBytes)), spacing, real(header.spacing)) : null;
  return { version: header.version, little, detached, voxels, type, shape, offset, spacing, units, slope, intercept, qform, sform,
    affine, qformAffine };
}

function binaryFraction(value) {
  if (!value) return { numerator: 0n, exponent: 0 };
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const encodedExponent = Number((bits >> 52n) & 0x7ffn);
  let numerator = bits & ((1n << 52n) - 1n);
  if (encodedExponent) numerator += 1n << 52n;
  let exponent = (encodedExponent || 1) - 1075;
  while (!(numerator & 1n)) {
    numerator >>= 1n;
    exponent++;
  }
  return { numerator: bits >> 63n ? -numerator : numerator, exponent };
}

function exactIntegerScale(slope, intercept) {
  const multiply = binaryFraction(slope);
  const add = binaryFraction(intercept);
  const exponent = Math.min(0, multiply.exponent, add.exponent);
  const places = -exponent;
  const factor = multiply.numerator << BigInt(multiply.exponent - exponent);
  const shift = add.numerator << BigInt(add.exponent - exponent);
  const decimal = 5n ** BigInt(places);
  return value => {
    const scaled = value * factor + shift;
    if (!places) return String(scaled);
    const digits = ((scaled < 0n ? -scaled : scaled) * decimal).toString().padStart(places + 1, '0');
    const fraction = digits.slice(-places).replace(/0+$/, '');
    return (scaled < 0n ? '-' : '') + digits.slice(0, -places) + (fraction ? '.' + fraction : '');
  };
}

function uncompress(bytes, limit) {
  if (limit < 1) throw new Error('NIfTI gzip 展开后超过预览大小。');
  try { return gunzipSync(bytes, { maxOutputLength: limit }); }
  catch { throw new Error('NIfTI gzip 数据损坏或展开后超过预览大小。'); }
}

function show(headerBytes, pairedImage, { compressedImage, requirePair, pairingError, plane, slice, frame, orientation, volume }) {
  const { version, little, detached, voxels, type, shape, offset, spacing, units, slope, intercept, qform, sform,
    affine, qformAffine } = headerOf(headerBytes);
  if (requirePair && !detached) throw new Error('同名 NIfTI 文件头未声明分离图像。');
  if (detached && !pairedImage) throw new Error(pairingError ?? '项目的同一目录中缺少同名 NIfTI 图像文件。');
  const imageLimit = dataLimit - headerBytes.length;
  const bytes = detached ? (compressedImage ? uncompress(pairedImage, imageLimit) : pairedImage) : headerBytes;
  if ((detached && bytes.length > imageLimit) || BigInt(offset) + voxels * BigInt(type[1]) > BigInt(bytes.length)) {
    throw new Error('NIfTI 图像数据长度与文件头不符或超出预览大小。');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const [dtype, size, getter, complexOffset] = type;
  const formatInteger = getter?.startsWith('getBig') ? exactIntegerScale(slope, intercept) : null;
  const scale = value => value * slope + intercept;
  const valueAt = index => {
    const address = offset + index * size;
    if (!getter) return bytes.subarray(address, address + size);
    const raw = view[getter](address, little);
    if (formatInteger) return raw;
    return complexOffset ? Math.hypot(scale(raw), scale(view[getter](address + complexOffset, little))) : scale(raw);
  };
  const transform = affine ?? qformAffine;
  const ras = alignedRas(shape, transform) ?? obliqueRas(shape, transform);
  if (orientation === 'ras' && !ras) throw new Error('此 NIfTI 文件没有可用于 RAS+ 的有效空间变换。');
  const layout = orientation === 'ras' ? ras : null;
  const imageShape = layout?.shape ?? shape;
  const imageSpacing = layout?.spacing ?? spacing;
  const image = voxelSlice({ shape: imageShape, layout, valueAt, spacing: imageSpacing, channels: getter ? 0 : size,
    contrastSign: Math.sign(slope), formatValue: formatInteger ?? String }, { plane, slice, frame, volume });
  return { version, dtype, shape: imageShape, little, spacing: imageSpacing, units, qform, sform, affine, qformAffine,
    orientation, rasSource: ras && (affine ? 'sform' : 'qform'), resampled: Boolean(layout?.sliceIndexer), ...image,
    complex: Boolean(complexOffset) };
}

try {
  const { data, headerLength, ...options } = workerData;
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  let header = bytes.subarray(0, headerLength ?? bytes.length);
  const image = headerLength === undefined ? undefined : bytes.subarray(headerLength);
  if (header[0] === 0x1f && header[1] === 0x8b) header = uncompress(header, dataLimit);
  parentPort.postMessage(show(header, image, options));
} catch (error) {
  parentPort.postMessage({ error: /[\u4e00-\u9fff]/u.test(error.message) ? error.message : '无法读取此 NIfTI 文件。' });
}
