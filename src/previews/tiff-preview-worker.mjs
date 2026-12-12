import { parentPort, workerData } from 'node:worker_threads';
import { deflateSync, inflateSync } from 'node:zlib';
import { createCanvas } from '@napi-rs/canvas';
import { addDecoder, fromArrayBuffer, getDecoder } from 'geotiff';

const maxPages = 128;
const maxSide = 1200;
const maxBandBytes = 16 * 1024 * 1024;
const maxJpegBandBytes = 4 * 1024 * 1024;
const maxProbeBytes = 8 * 1024 * 1024;
const positive = value => Number.isSafeInteger(value) && value > 0;
const sourceAt = (index, length, source) => Math.min(source - 1, Math.floor((index + 0.5) * source / length));
const { constructor: DeflateDecoder } = await getDecoder(8, {});
class BoundedDeflate extends DeflateDecoder {
  decodeBlock(buffer) {
    const decoded = inflateSync(new Uint8Array(buffer), { maxOutputLength: maxBandBytes });
    return new Uint8Array(decoded).buffer;
  }
}
addDecoder([8, 32946], async () => BoundedDeflate);

const { constructor: JpegDecoder } = await getDecoder(7, {});
const jpegError = () => new Error('TIFF 的 JPEG 数据、图块尺寸或颜色模式无效，或超出预览范围。');

function checkJpeg(input, layout) {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) throw jpegError();
  let offset = 2;
  let components;
  while (offset + 1 < bytes.length) {
    if (bytes[offset++] !== 0xff) throw jpegError();
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9 && !layout) return;
    if (offset + 2 > bytes.length) throw jpegError();
    const length = bytes.readUInt16BE(offset);
    const start = offset + 2;
    const end = offset + length;
    if (length < 2 || end > bytes.length) throw jpegError();
    if (marker === 0xdb || marker === 0xc4) {
      let cursor = start;
      while (cursor < end) {
        const prefix = bytes[cursor++];
        if ((prefix >> 4) > 1 || (prefix & 15) > 3) throw jpegError();
        if (marker === 0xdb) cursor += prefix < 16 ? 64 : 128;
        else {
          if (cursor + 16 > end) throw jpegError();
          const symbols = bytes.subarray(cursor, cursor + 16).reduce((total, count) => total + count, 0);
          if (symbols > 256) throw jpegError();
          cursor += 16 + symbols;
        }
      }
      if (cursor !== end) throw jpegError();
    } else if (marker === 0xc0 || marker === 0xc1) {
      if (!layout || components || length !== 8 + 3 * layout.samples || bytes[start] !== 8 ||
          bytes[start + 5] !== layout.samples) throw jpegError();
      const height = bytes.readUInt16BE(start + 1);
      const width = bytes.readUInt16BE(start + 3);
      if (!height || !layout.heights.includes(height) || width !== layout.width) throw jpegError();
      components = new Set();
      for (let cursor = start + 6; cursor < end; cursor += 3) {
        const id = bytes[cursor];
        const sampling = bytes[cursor + 1];
        if (components.has(id) || (sampling >> 4) < 1 || (sampling >> 4) > 4 ||
            (sampling & 15) < 1 || (sampling & 15) > 4 || bytes[cursor + 2] > 3) throw jpegError();
        components.add(id);
      }
    } else if (marker === 0xda) {
      if (!components || length !== 6 + 2 * layout.samples || bytes[start] !== layout.samples ||
          bytes[end - 3] !== 0 || bytes[end - 2] !== 63 || bytes[end - 1] !== 0) throw jpegError();
      for (let cursor = start + 1; cursor < end - 3; cursor += 2) {
        if (!components.delete(bytes[cursor]) || (bytes[cursor + 1] >> 4) > 3 || (bytes[cursor + 1] & 15) > 3) throw jpegError();
      }
      let prefix = bytes.indexOf(0xff, end);
      while (prefix >= 0) {
        while (bytes[prefix + 1] === 0xff) prefix++;
        const code = bytes[prefix + 1];
        if (code === 0xd9) return;
        if (code !== 0 && !(code >= 0xd0 && code <= 0xd7)) break;
        prefix = bytes.indexOf(0xff, prefix + 2);
      }
      throw jpegError();
    } else if (marker === 0xdd ? !layout || length !== 4 : !((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe)) {
      throw jpegError();
    }
    offset = end;
  }
  throw jpegError();
}

class BoundedJpeg {
  constructor(parameters) {
    if (parameters.JPEGTables) checkJpeg(parameters.JPEGTables);
    this.parameters = parameters;
  }

  decode(buffer) {
    checkJpeg(new Uint8Array(buffer), this.parameters.layout);
    // Segment-specific tables and restart intervals must not carry over to another segment.
    return new JpegDecoder(this.parameters).decodeBlock(buffer);
  }
}

addDecoder(7, async () => BoundedJpeg, async directory => {
  const tiled = !directory.hasTag('StripOffsets');
  const width = await directory.loadValue(tiled ? 'TileWidth' : 'ImageWidth');
  const height = await directory.loadValue('ImageLength');
  const rows = tiled ? await directory.loadValue('TileLength') : await directory.loadValue('RowsPerStrip');
  const blockHeight = tiled ? rows : Math.min(rows || height, height);
  return {
    predictor: 1,
    JPEGTables: await directory.loadValue('JPEGTables'),
    layout: { width, heights: tiled ? [blockHeight] : [blockHeight, height % blockHeight],
      samples: Number(await directory.loadValue('SamplesPerPixel') || 1) },
  };
});

async function tiffPages(tiff) {
  const pages = [];
  const offsets = new Set();
  let first;
  for (let index = 0; index < maxPages; index++) {
    const image = await tiff.getImage(index);
    first ??= image;
    const flags = image.fileDirectory.getValue('NewSubfileType') ?? 0;
    if (!(flags & 5)) pages.push(image);
    const next = image.fileDirectory.nextIFDByteOffset;
    if (!next) return pages.length ? pages : [first];
    if (offsets.has(next)) throw new Error('TIFF 的页目录存在循环。');
    offsets.add(next);
  }
  throw new Error('TIFF 的页目录超过了 128 项。');
}

function sampleRange(values, noData) {
  const count = values[0].length;
  const stride = Math.max(1, Math.ceil(count * values.length / 160_000));
  const sample = [];
  for (const channel of values) for (let i = 0; i < count; i += stride) {
    const value = channel[i];
    if (Number.isFinite(value) && value !== noData) sample.push(value);
  }
  sample.sort((a, b) => a - b);
  const last = sample.length - 1;
  if (last < 0) return [0, 0];
  return [sample[Math.floor(last * 0.005)], sample[Math.ceil(last * 0.995)]];
}

async function render(image) {
  const width = image.getWidth();
  const height = image.getHeight();
  const channels = image.getSamplesPerPixel();
  const depth = image.getBitsPerSample();
  const tileWidth = image.getTileWidth();
  const tileHeight = image.getTileHeight();
  if (![width, height, channels, depth, tileWidth, tileHeight].every(positive) || channels > 16 || depth > 64) {
    throw new Error('TIFF 的尺寸、位深或图块信息无效。');
  }
  const compression = image.fileDirectory.getValue('Compression') ?? 1;
  if (![1, 5, 7, 8, 32946, 32773].includes(compression)) throw new Error('该 TIFF 压缩方式暂不可预览。');
  const photo = image.fileDirectory.getValue('PhotometricInterpretation') ?? 1;
  const gray = photo === 0 || photo === 1;
  if (compression === 7 && (channels !== (gray ? 1 : 3) || ![0, 1, 2, 6].includes(photo) ||
      image.planarConfiguration !== 1 || (image.fileDirectory.getValue('Predictor') ?? 1) !== 1 ||
      Array.from({ length: channels }, (_, index) => image.getBitsPerSample(index) !== 8 || image.getSampleFormat(index) !== 1).some(Boolean))) {
    throw jpegError();
  }
  const bandLimit = compression === 7 ? maxJpegBandBytes : maxBandBytes;
  const stride = Array.from({ length: channels }, (_, channel) => Math.ceil(image.getBitsPerSample(channel) / 8))
    .reduce((total, bytes) => total + bytes, 0);
  const rowBytes = Math.ceil(width / tileWidth) * tileWidth * stride;
  if (!Number.isSafeInteger(rowBytes) || rowBytes * tileHeight > bandLimit) {
    throw new Error('TIFF 的单条带或单行图块超出预览内存限制。');
  }
  const bandHeight = tileHeight * Math.floor(bandLimit / (rowBytes * tileHeight));
  const byteSamples = depth <= 8 && image.getSampleFormat() === 1;
  const useColorConversion = !gray && photo !== 2 && byteSamples;
  const samples = photo === 2 && channels >= 3 ? [0, 1, 2] : [0];
  if (!gray && !useColorConversion && photo !== 2) throw new Error('TIFF 的颜色模式或位深组合暂不可预览。');
  const noData = image.getGDALNoData();
  const bytesPerProbe = useColorConversion ? 1 : samples.reduce((total, channel) =>
    total + image.getArrayForSample(channel, 0).BYTES_PER_ELEMENT, 0);
  const scale = Math.min(1, maxSide / Math.max(width, height), Math.sqrt(maxProbeBytes / (width * height * bytesPerProbe)));
  const outputWidth = Math.max(1, Math.round(width * scale));
  const outputHeight = Math.max(1, Math.round(height * scale));
  const canvas = createCanvas(outputWidth, outputHeight);
  const context = canvas.getContext('2d');
  const pixels = context.createImageData(outputWidth, outputHeight);
  const values = useColorConversion ? [] : samples.map(channel => image.getArrayForSample(channel, outputWidth * outputHeight));
  const columns = Array.from({ length: outputWidth }, (_, x) => sourceAt(x, outputWidth, width));
  for (let start = 0; start < outputHeight;) {
    const firstRow = sourceAt(start, outputHeight, height);
    const bandStart = Math.floor(firstRow / bandHeight) * bandHeight;
    const bandEnd = Math.min(height, bandStart + bandHeight);
    const window = [0, bandStart, width, bandEnd];
    const data = useColorConversion ? await image.readRGB({ window, interleave: true })
      : await image.readRasters({ window, samples });
    for (; start < outputHeight; start++) {
      const row = sourceAt(start, outputHeight, height);
      if (row >= bandEnd) break;
      for (let x = 0; x < outputWidth; x++) {
        const from = (row - bandStart) * width + columns[x];
        const target = start * outputWidth + x;
        if (useColorConversion) {
          for (let channel = 0; channel < 3; channel++) pixels.data[target * 4 + channel] = data[from * 3 + channel];
          pixels.data[target * 4 + 3] = 255;
        } else for (let channel = 0; channel < values.length; channel++) values[channel][target] = data[channel][from];
      }
    }
  }
  if (values.length) {
    const [low, high] = byteSamples ? [0, 2 ** depth - 1] : sampleRange(values, noData);
    const span = high / 2 - low / 2;
    for (let i = 0; i < values[0].length; i++) {
      if (values.some(channel => !Number.isFinite(channel[i]) || channel[i] === noData)) continue;
      for (let channel = 0; channel < 3; channel++) {
        const value = values[values.length === 1 ? 0 : channel][i];
        const display = span ? 255 * (value / 2 - low / 2) / span : 128;
        pixels.data[i * 4 + channel] = photo === 0 ? 255 - display : display;
      }
      pixels.data[i * 4 + 3] = 255;
    }
  }
  context.putImageData(pixels, 0, 0);
  const probe = values.length ? {
    types: values.map(channel => channel.constructor.name).join(' '),
    samples: deflateSync(Buffer.concat(values.map(channel => Buffer.from(channel.buffer, channel.byteOffset, channel.byteLength))))
      .toString('base64'),
  } : null;
  return { width, height, channels, depth, probe, png: canvas.toBuffer('image/png').toString('base64') };
}

try {
  const { data, page } = workerData;
  const pages = await tiffPages(await fromArrayBuffer(data.buffer));
  if (page > pages.length) throw new Error('选择的 TIFF 页码超出范围。');
  parentPort.postMessage({ ...await render(pages[page - 1]), page, pages: pages.length });
} catch (error) {
  parentPort.postMessage({ error: /[\u4e00-\u9fff]/u.test(error.message) ? error.message : '无法读取 TIFF 图像。' });
}
