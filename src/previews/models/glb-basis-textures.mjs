import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { compileFunction } from 'node:vm';
import { crc32, deflateSync } from 'node:zlib';
import { rasterSize } from '../../shared/raster-size.mjs';
import { limitWasmMemory } from './wasm-memory-limit.mjs';

const extension = 'KHR_texture_basisu';
const require = createRequire(import.meta.url);
const ktxSignature = Buffer.from('ab4b5458203230bb0d0a1a0a', 'hex');
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const rgba32 = 13;
const invalidTexture = () => new Error('GLB 的 KTX2 纹理布局无效或暂不支持。');

async function basisDecoder() {
  const wrapper = require.resolve('three/addons/libs/basis/basis_transcoder.js');
  const wasmPath = require.resolve('three/addons/libs/basis/basis_transcoder.wasm');
  const [source, wasm] = await Promise.all([readFile(wrapper, 'utf8'), readFile(wasmPath)]);
  // Load the pinned Three.js wrapper without opening new browser resource routes.
  const factory = compileFunction(source + '\nreturn BASIS;', ['require', '__filename', '__dirname'], { filename: wrapper });
  const decoder = await factory(require, wrapper, dirname(wrapper))({ wasmBinary: limitWasmMemory(wasm, 1024) });
  decoder.initializeBasis();
  return decoder;
}

function imageBytes(gltf, image, sourceBuffer, formats) {
  if (typeof image?.uri === 'string') {
    const match = /^data:(image\/[a-z\d]+);base64,([a-z\d+/]+={0,2})$/i.exec(image.uri);
    if (match && image.bufferView === undefined && formats.includes(match[1].toLowerCase())) {
      return { bytes: Buffer.from(match[2], 'base64'), type: match[1].toLowerCase() };
    }
  } else if (formats.includes(image?.mimeType) && Number.isSafeInteger(image.bufferView)) {
    const view = gltf.bufferViews[image.bufferView];
    const offset = view?.byteOffset ?? 0;
    const buffer = gltf.buffers[view?.buffer];
    if (buffer && [offset, view.byteLength, offset + view.byteLength].every(Number.isSafeInteger) &&
        offset >= 0 && view.byteLength > 0 && offset + view.byteLength <= buffer.byteLength) {
      return { bytes: sourceBuffer(view.buffer).subarray(offset, offset + view.byteLength), type: image.mimeType };
    }
  }
  throw invalidTexture();
}

function checkMetadata(bytes, start, end) {
  for (let offset = start; offset < end;) {
    if (offset + 4 > end) throw invalidTexture();
    const length = bytes.readUInt32LE(offset);
    const begin = offset + 4;
    offset = begin + Math.ceil(length / 4) * 4;
    if (!length || offset > end) throw invalidTexture();
    const entry = bytes.subarray(begin, begin + length);
    const separator = entry.indexOf(0);
    if (separator < 1) throw invalidTexture();
    const key = entry.toString('ascii', 0, separator);
    const value = entry.toString('ascii', separator + 1).replace(/\x00+$/, '');
    if ((key === 'KTXorientation' && value !== 'rd') || (key === 'KTXswizzle' && value !== 'rgba')) throw invalidTexture();
  }
}

function inspectTexture(bytes, budget) {
  if (bytes.length < 104 || !bytes.subarray(0, 12).equals(ktxSignature)) throw invalidTexture();
  const [format, type, width, height, depth, layers, faces, declaredLevels, scheme] =
    Array.from({ length: 9 }, (_, index) => bytes.readUInt32LE(12 + index * 4));
  const levels = Math.max(1, declaredLevels);
  if (format !== 0 || type !== 1 || !width || !height || width % 4 || height % 4 || width > 4096 || height > 4096 ||
      depth !== 0 || layers !== 0 || faces !== 1 || levels > 1 + Math.floor(Math.log2(Math.max(width, height))) ||
      ![0, 1, 2].includes(scheme)) throw invalidTexture();
  const size = width * height * 4;
  if (size > budget) throw new Error('GLB 压缩纹理解码后的数据超出预览限制。');
  const indexEnd = 80 + levels * 24;
  if (indexEnd > bytes.length) throw invalidTexture();
  const ranges = [];
  function range(offset, length) {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < indexEnd ||
        length <= 0 || length > bytes.length - offset) throw invalidTexture();
    ranges.push([offset, offset + length]);
  }
  const dfd = bytes.readUInt32LE(48);
  const dfdLength = bytes.readUInt32LE(52);
  range(dfd, dfdLength);
  if (dfdLength < 28 || bytes.readUInt32LE(dfd) !== dfdLength || bytes[dfd + 12] !== (scheme === 1 ? 163 : 166) ||
      (bytes[dfd + 15] & 1)) throw invalidTexture();
  const metadata = bytes.readUInt32LE(56);
  const metadataLength = bytes.readUInt32LE(60);
  if (metadataLength) {
    range(metadata, metadataLength);
    checkMetadata(bytes, metadata, metadata + metadataLength);
  }
  const globalOffset = Number(bytes.readBigUInt64LE(64));
  const globalLength = Number(bytes.readBigUInt64LE(72));
  if (scheme === 1) range(globalOffset, globalLength);
  else if (globalLength || globalOffset) throw invalidTexture();
  for (let level = 0; level < levels; level++) {
    const index = 80 + level * 24;
    const offset = Number(bytes.readBigUInt64LE(index));
    const length = Number(bytes.readBigUInt64LE(index + 8));
    const uncompressed = Number(bytes.readBigUInt64LE(index + 16));
    range(offset, length);
    const blocks = Math.ceil(Math.max(1, width >> level) / 4) * Math.ceil(Math.max(1, height >> level) / 4);
    if (uncompressed !== (scheme === 1 ? 0 : blocks * 16) || (scheme === 0 && length !== uncompressed)) throw invalidTexture();
  }
  ranges.sort((left, right) => left[0] - right[0]);
  if (ranges.some(([start], index) => index > 0 && start < ranges[index - 1][1])) throw invalidTexture();
  return { width, height, size, scheme };
}

function pngChunk(type, data = Buffer.alloc(0)) {
  const chunk = Buffer.allocUnsafe(data.length + 12);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

function rgbaPng(width, height, image) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = width * 4;
  const rows = Buffer.allocUnsafe(height * (stride + 1));
  const source = Buffer.from(image.buffer, image.byteOffset, image.byteLength);
  for (let row = 0; row < height; row++) {
    const offset = row * (stride + 1);
    rows[offset] = 0;
    source.copy(rows, offset + 1, row * stride, (row + 1) * stride);
  }
  // glTF's material slot defines color interpretation; write the straight RGBA samples verbatim.
  return Buffer.concat([pngSignature, pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(rows)), pngChunk('IEND')]);
}

function transcode(decoder, bytes, { width, height, size, scheme }) {
  const file = new decoder.KTX2File(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  try {
    if (!file.isValid() || file.getWidth() !== width || file.getHeight() !== height ||
        !(scheme === 1 ? file.isETC1S() : file.isUASTC()) || !file.startTranscoding() ||
        file.getImageTranscodedSizeInBytes(0, 0, 0, rgba32) !== size) throw invalidTexture();
    const pixels = new Uint8Array(size);
    if (!file.transcodeImage(pixels, 0, 0, 0, rgba32, 0, -1, -1)) throw invalidTexture();
    return rgbaPng(width, height, pixels);
  } finally {
    file.close();
    file.delete();
  }
}

async function fallbackCost(gltf, image, sourceBuffer, budget) {
  const { bytes, type } = imageBytes(gltf, image, sourceBuffer, ['image/jpeg', 'image/png']);
  const [width, height] = rasterSize(bytes, type);
  const cost = width * height * 4;
  if (!width || !height || width > 4096 || height > 4096 || cost > budget) throw invalidTexture();
  const { loadImage } = await import('@napi-rs/canvas');
  const decoded = await loadImage(bytes);
  if (decoded.width !== width || decoded.height !== height) throw invalidTexture();
  return cost;
}

export async function expandBasisTextures(gltf, sourceBuffer, budget) {
  const { images = [], textures = [] } = gltf;
  const usesBasis = texture => Object.hasOwn(texture?.extensions ?? {}, extension);
  const required = gltf.extensionsRequired?.includes(extension);
  if (!required && !textures.some(usesBasis)) return false;
  if (textures.length > 4096 || images.length > 4096) throw invalidTexture();
  const results = new Map();
  const fallbacks = new Map();
  let decoder;
  for (const texture of textures.filter(usesBasis)) {
    const source = texture.extensions[extension]?.source;
    if (!results.has(source)) {
      try {
        if (!Number.isSafeInteger(source) || !images[source]) throw invalidTexture();
        const { bytes } = imageBytes(gltf, images[source], sourceBuffer, ['image/ktx2']);
        const layout = inspectTexture(bytes, budget);
        decoder ??= await basisDecoder();
        const png = transcode(decoder, bytes, layout);
        if (png.length + layout.size > budget) throw new Error('GLB 压缩纹理解码后的数据超出预览限制。');
        budget -= png.length + layout.size;
        images[source] = { ...images[source], mimeType: 'image/png', uri: 'data:image/png;base64,' + png.toString('base64') };
        delete images[source].bufferView;
        results.set(source, null);
      } catch (error) { results.set(source, error); }
    }
    const error = results.get(source);
    if (error) {
      const fallback = texture.source;
      if (required || fallback === source || !Number.isSafeInteger(fallback) || !images[fallback]) throw error;
      if (!fallbacks.has(fallback)) {
        try {
          budget -= await fallbackCost(gltf, images[fallback], sourceBuffer, budget);
          fallbacks.set(fallback, true);
        } catch { fallbacks.set(fallback, false); }
      }
      if (!fallbacks.get(fallback)) throw error;
    } else texture.source = source;
    delete texture.extensions[extension];
    if (!Object.keys(texture.extensions).length) delete texture.extensions;
  }
  for (const field of ['extensionsUsed', 'extensionsRequired']) {
    if (Array.isArray(gltf[field])) gltf[field] = gltf[field].filter(value => value !== extension);
  }
  return true;
}
