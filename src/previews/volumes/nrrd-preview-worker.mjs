import { parentPort, workerData } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';
import Bunzip from 'seek-bzip';
import { nrrdDataLimit } from './nrrd-header.mjs';
import { voxelSlice } from './voxel-slice.mjs';

const scalarTypes = [
  ['int8', 1, 'getInt8', ['signed char', 'int8_t', 'char']],
  ['uint8', 1, 'getUint8', ['unsigned char', 'uchar', 'uint8_t']],
  ['int16', 2, 'getInt16', ['short', 'short int', 'signed short', 'signed short int', 'int16_t']],
  ['uint16', 2, 'getUint16', ['unsigned short', 'unsigned short int', 'ushort', 'uint16_t']],
  ['int32', 4, 'getInt32', ['int', 'signed int', 'int32_t']],
  ['uint32', 4, 'getUint32', ['unsigned int', 'uint', 'uint32_t']],
  ['int64', 8, 'getBigInt64', ['longlong', 'long long', 'long long int', 'signed long long', 'signed long long int', 'int64_t']],
  ['uint64', 8, 'getBigUint64', ['ulonglong', 'unsigned long long', 'unsigned long long int', 'uint64_t']],
  ['float32', 4, 'getFloat32', ['float']],
  ['float64', 8, 'getFloat64', ['double']],
];
const types = new Map(scalarTypes.flatMap(type => [type[0], ...type[3]].map(alias => [alias, type])));

function asciiData(data, count, dtype, size, detached) {
  const tokens = data.toString('latin1').trim().split(/\s+/, count + 1);
  if (tokens.length < count || (!detached && tokens.length !== count)) throw new Error('NRRD 文本数据与声明的维度不符。');
  const positions = size === 8 && dtype === 'int64' ? new BigInt64Array(count) :
    size === 8 && dtype === 'uint64' ? new BigUint64Array(count) : new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const token = tokens[i];
    if (dtype.startsWith('float')) {
      const lower = token.toLowerCase();
      const infinity = /^[+-]?inf(?:inity)?$/.test(lower);
      if (!infinity && !/^[+-]?(?:nan|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)$/.test(lower)) {
        throw new Error('NRRD 文本包含无效浮点数。');
      }
      const value = infinity ? (lower.startsWith('-') ? -Infinity : Infinity) : Number(token);
      positions[i] = size === 4 ? Math.fround(value) : value;
    } else {
      if (!/^[+-]?\d+$/.test(token)) throw new Error('NRRD 文本包含无效整数。');
      const unsigned = dtype.startsWith('u');
      const value = BigInt(token);
      const checked = unsigned ? BigInt.asUintN(size * 8, value) : BigInt.asIntN(size * 8, value);
      if (value !== checked) throw new Error('NRRD 文本整数超出声明类型。');
      positions[i] = size === 8 ? value : Number(value);
    }
  }
  return index => positions[index];
}

function binaryData(data, encoding, count, size, getter, endian, detached) {
  if (size > 1 && !['little', 'big'].includes(endian)) throw new Error('NRRD 缺少有效的字节序。');
  let bytes = data;
  if (encoding === 'hex') {
    let digits = data.toString('latin1').replace(/\s+/g, '');
    if (detached) digits = digits.slice(0, count * size * 2);
    if (digits.length % 2 || /[^0-9a-f]/i.test(digits)) throw new Error('NRRD 十六进制数据无效。');
    bytes = Buffer.from(digits, 'hex');
  } else if (encoding !== 'raw') throw new Error('NRRD 数据编码暂不可预览。');
  const length = count * size;
  if (bytes.length < length || (!detached && bytes.length !== length)) throw new Error('NRRD 二进制数据长度与声明不符。');
  const view = new DataView(bytes.buffer, bytes.byteOffset, length);
  return index => view[getter](index * size, endian !== 'big');
}

function bzipData(compressed, needed, limit) {
  const bytes = Buffer.allocUnsafe(Math.min(needed, limit));
  let offset = 0;
  let size = 0;
  const input = {
    read(target, start, length) {
      const copied = compressed.copy(target, start, offset, offset + length);
      offset += copied;
      return copied;
    },
    readByte() {
      if (offset >= compressed.length) throw new Error('Input ended before the bzip2 checksum');
      return compressed[offset++];
    },
  };
  const output = {
    writeByte(value) {
      if (size >= limit) throw new Error('Decoded bzip2 data exceeds the preview limit');
      if (size < bytes.length) bytes[size] = value;
      size++;
    },
  };
  // Read each member through its checksum, including a member ending at EOF.
  do { Bunzip.decode(input, output); } while (offset < compressed.length);
  return { bytes: bytes.subarray(0, size), size };
}

function independentDirections(vectors) {
  const components = vectors[0]?.length ?? 0;
  if (components < 3 || vectors.some(vector => vector?.length !== components)) return false;
  const lengths = vectors.map(vector => Math.hypot(...vector));
  if (lengths.some(length => !Number.isFinite(length) || length === 0)) return false;
  const [x, y, z] = vectors.map((vector, axis) => vector.map(value => value / lengths[axis]));
  const dot = (left, right) => left.reduce((total, value, index) => total + value * right[index], 0);
  const xy = dot(x, y), xz = dot(x, z), yz = dot(y, z);
  return 1 + 2 * xy * xz * yz - xy * xy - xz * xz - yz * yz > 1e-10;
}

function readNrrd(bytes, { header, partSizes, ...options }) {
  const { fields, shape: fullShape, names, version } = header;
  const type = types.get(fields.get('type')?.toLowerCase().replace(/\s+/g, ' '));
  if (!type) throw new Error('NRRD 数据类型暂不可预览。');
  const [dtype, size, getter] = type;
  const count = fullShape.reduce((total, axis) => total * BigInt(axis), 1n);
  if (count * BigInt(size) > BigInt(nrrdDataLimit)) throw new Error('NRRD 体数据超过预览所支持的大小。');
  const encoding = fields.get('encoding')?.toLowerCase();
  const ascii = ['ascii', 'text', 'txt'].includes(encoding);
  if (ascii && count > 2_000_000n) throw new Error('NRRD 文本体素过多。');
  const endian = fields.get('endian')?.toLowerCase();
  const gzip = encoding === 'gzip' || encoding === 'gz';
  const bzip = encoding === 'bzip2' || encoding === 'bz2';
  const skipLines = Number(fields.get('line skip') ?? 0);
  const skipBytes = Number(fields.get('byte skip') ?? 0);
  if (!Number.isSafeInteger(skipLines) || skipLines < 0 || skipLines > 65_536 ||
      !Number.isSafeInteger(skipBytes) || skipBytes < -1 || skipBytes > nrrdDataLimit || (skipBytes === -1 && encoding !== 'raw')) {
    throw new Error('NRRD 数据跳过字段无效或超出预览范围。');
  }
  const detached = names.length > 0;
  const partCount = Number(count) / partSizes.length;
  let offset = 0;
  let remaining = nrrdDataLimit;
  const readers = partSizes.map(length => {
    const chunk = bytes.subarray(offset, offset + length);
    offset += length;
    if (skipBytes === -1) return binaryData(chunk.subarray(Math.max(0, length - partCount * size)),
      encoding, partCount, size, getter, endian, detached);
    let start = 0;
    for (let line = 0; line < skipLines; line++) {
      const end = chunk.indexOf(10, start);
      if (end < 0) throw new Error('NRRD 数据缺少指定要跳过的行。');
      start = end + 1;
    }
    let data = chunk.subarray(start);
    if (gzip) {
      if (!remaining) throw new Error('NRRD gzip 展开数据超过预览大小。');
      try { data = gunzipSync(data, { maxOutputLength: remaining }); }
      catch { throw new Error('NRRD gzip 数据损坏或展开后超过预览大小。'); }
      remaining -= data.length;
    } else if (bzip) {
      const needed = skipBytes + partCount * size;
      let decoded;
      try { decoded = bzipData(data, needed, detached ? remaining : Math.min(remaining, needed)); }
      catch { throw new Error('NRRD bzip2 数据损坏或展开后超过预览大小。'); }
      data = decoded.bytes;
      remaining -= decoded.size;
    }
    if (skipBytes > data.length) throw new Error('NRRD 数据缺少指定要跳过的字节。');
    data = data.subarray(skipBytes);
    return ascii ? asciiData(data, partCount, dtype, size, detached) :
      binaryData(data, gzip || bzip ? 'raw' : encoding, partCount, size, getter, endian, detached);
  });
  const indexAt = readers.length === 1 ? readers[0] : index => readers[Math.floor(index / partCount)](index % partCount);
  const kinds = fields.get('kinds')?.toLowerCase().split(/\s+/) ?? [];
  const colorAxis = dtype === 'uint8' && fullShape.length > 1 ? fullShape.findIndex((size, axis) =>
    (size === 3 && ['rgb-color', '3-color'].includes(kinds[axis])) ||
    (size === 4 && ['rgba-color', '4-color'].includes(kinds[axis]))) : -1;
  const channels = fullShape[colorAxis] ?? 0;
  const shape = fullShape.filter((_size, axis) => axis !== colorAxis);
  const vectors = fields.get('space directions')?.match(/\([^)]*\)|none/gi)?.map(item =>
    item.startsWith('(') ? item.slice(1, -1).split(',').map(Number) : null);
  const spacing = (vectors?.map(vector => vector ? Math.hypot(...vector) : NaN) ?? fields.get('spacings')?.split(/\s+/).map(Number) ?? [])
    .filter((_spacing, axis) => axis !== colorAxis).slice(0, 3);
  const spatialAxes = fullShape.map((_size, axis) => axis).filter(axis => axis !== colorAxis).slice(0, 3);
  const volumeAvailable = spatialAxes.length === 3 && spatialAxes.every(axis => !kinds[axis] || ['space', 'domain'].includes(kinds[axis])) &&
    (!fields.has('space directions') || (vectors && independentDirections(spatialAxes.map(axis => vectors[axis]))));
  if (options.volume && !volumeAvailable) throw new Error('此 NRRD 文件的前三个体素轴没有有效的三维空间几何。');
  const channelStride = fullShape.slice(0, Math.max(0, colorAxis)).reduce((total, size) => total * size, 1);
  const valueAt = channels ? voxel => {
    const first = Math.floor(voxel / channelStride) * channelStride * channels + voxel % channelStride;
    return Array.from({ length: channels }, (_item, channel) => indexAt(first + channel * channelStride));
  } : indexAt;
  const image = voxelSlice({ shape, valueAt, spacing, channels }, options);
  return { format: 'NRRD', version, dtype: channels ? (channels === 3 ? 'RGB24' : 'RGBA32') : dtype,
    shape, spacing, space: fields.get('space'), encoding, volumeAvailable, little: ascii || size === 1 ? undefined : endian !== 'big', ...image };
}

try {
  const { data, ...options } = workerData;
  parentPort.postMessage(readNrrd(Buffer.from(data.buffer, data.byteOffset, data.byteLength), options));
} catch (error) {
  parentPort.postMessage({ error: /[\u4e00-\u9fff]/u.test(error.message) ? error.message : '无法读取此 NRRD 文件。' });
}
