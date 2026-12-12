import { parentPort, workerData } from 'node:worker_threads';
import { grayscalePng } from '../scientific-image.mjs';

const formats = new Map([
  [0, { bytes: 1, method: 'getInt8' }], [1, { bytes: 2, method: 'getInt16' }],
  [2, { bytes: 4, method: 'getFloat32' }], [3, { bytes: 4, method: 'getInt16', pair: 2 }],
  [4, { bytes: 8, method: 'getFloat32', pair: 4 }], [6, { bytes: 2, method: 'getUint16' }],
  [12, { bytes: 2, method: 'getFloat16' }],
]);

function mrcInfo(bytes, plane, mode) {
  if (bytes.length < 1024 || bytes.toString('ascii', 208, 212) !== 'MAP ') throw new Error('无法识别 MRC2014 文件头。');
  const stamp = bytes.subarray(212, 214).toString('hex');
  if (!['4444', '4441', '1111'].includes(stamp)) throw new Error('MRC 文件没有受支持的字节序标记。');
  const littleEndian = stamp !== '1111';
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const int = offset => view.getInt32(offset, littleEndian);
  const [width, height, planes] = [int(0), int(4), int(8)];
  const kind = int(12);
  const extended = int(92);
  const layout = [int(64), int(68), int(72)];
  if (width < 1 || height < 1 || planes < 1 || extended < 0) throw new Error('MRC 文件的尺寸或扩展头无效。');
  if (plane >= planes) throw new Error('选择的 MRC 图像层超出范围。');
  const format = formats.get(kind);
  const headerSize = 1024 + extended;
  if (headerSize > bytes.length) throw new Error('MRC 文件的数据偏移无效。');
  if (format && BigInt(width) * BigInt(height) * BigInt(planes) * BigInt(format.bytes) + BigInt(headerSize) > BigInt(bytes.length)) {
    throw new Error('MRC 数据长度不足，文件可能未完整上传。');
  }
  const metadata = [
    'NC / NR / NS = ' + [width, height, planes].join(' / '), 'MODE = ' + kind,
    'MAPC / MAPR / MAPS = ' + layout.join(' / '), 'NSYMBT = ' + extended,
    'MACHST = ' + stamp, 'NVERSION = ' + int(108),
  ];
  const get = index => {
    const offset = headerSize + index * format.bytes;
    const first = view[format.method](offset, littleEndian);
    return format.pair ? Math.hypot(first, view[format.method](offset + format.pair, littleEndian)) : first;
  };
  const png = mode === 'text' || !format ? null : grayscalePng(width, height, index => get(plane * width * height + index));
  return { units: [{ id: 0, name: 'MRC', type: 'MRC', axes: [width, height, planes] }], id: 0, encoding: 'MODE ' + kind,
    cards: metadata, plane, planes: format ? planes : 0, png, complex: Boolean(format?.pair) };
}

try {
  const { data, plane, mode } = workerData;
  parentPort.postMessage(mrcInfo(Buffer.from(data.buffer, data.byteOffset, data.byteLength), plane, mode));
} catch (error) {
  parentPort.postMessage({ error: /[\u4e00-\u9fff]/u.test(error.message) ? error.message : '无法读取 MRC 文件。' });
}
