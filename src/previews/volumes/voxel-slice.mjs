import { createCanvas } from '@napi-rs/canvas';
import { deflateSync } from 'node:zlib';
import { grayscalePng } from '../scientific-image.mjs';

const planes = { xy: [0, 1, 2], xz: [0, 2, 1], yz: [1, 2, 0] };

function colorPng(width, height, voxel, channels) {
  const scale = Math.min(1, 1000 / Math.max(width, height));
  const outputWidth = Math.max(1, Math.floor(width * scale));
  const outputHeight = Math.max(1, Math.floor(height * scale));
  const canvas = createCanvas(outputWidth, outputHeight);
  const context = canvas.getContext('2d');
  const image = context.createImageData(outputWidth, outputHeight);
  for (let y = 0; y < outputHeight; y++) for (let x = 0; x < outputWidth; x++) {
    const source = Math.floor(y * height / outputHeight) * width + Math.floor(x * width / outputWidth);
    const value = voxel(source);
    if (!value) continue;
    const target = (y * outputWidth + x) * 4;
    image.data[target] = value[0];
    image.data[target + 1] = value[1];
    image.data[target + 2] = value[2];
    image.data[target + 3] = channels === 4 ? value[3] : 255;
  }
  context.putImageData(image, 0, 0);
  return canvas.toBuffer('image/png').toString('base64');
}

function voxelIndexer([nx, ny, nz], layout, [x, y, z], slice, frame) {
  const strides = layout?.strides ?? [1, nx, nx * ny];
  if (layout?.sliceIndexer) return layout.sliceIndexer([x, y, z], slice, frame);
  const first = (layout?.offset ?? 0) + frame * nx * ny * nz + slice * strides[z];
  return (column, row) => first + column * strides[x] + row * strides[y];
}

function volumeTexture(lengths, layout, valueAt, frame, spacing, channels, contrastSign) {
  const dimensions = lengths.map(size => Math.min(size, 96));
  const resolution = lengths.map((size, axis) => size / dimensions[axis]);
  const unit = lengths.map((_size, axis) => Number.isFinite(spacing[axis]) && spacing[axis] > 0 ? spacing[axis] : 1);
  const scale = Math.max(...unit);
  const extent = lengths.map((size, axis) => size * (unit[axis] / scale));
  const largest = Math.max(...extent);
  const [width, height, depth] = dimensions;
  const count = width * height * depth;
  const texture = Buffer.alloc(count * (channels ? 4 : 2));
  const intensities = channels ? null : new Float64Array(count);
  let sourceOrigin;
  let low = Infinity;
  let high = -Infinity;
  for (let z = 0, index = 0; z < depth; z++) {
    const source = voxelIndexer(lengths, layout, planes.xy, Math.floor((z + 0.5) * resolution[2]), frame);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++, index++) {
      const sourceIndex = source(Math.floor((x + 0.5) * resolution[0]), Math.floor((y + 0.5) * resolution[1]));
      const value = sourceIndex < 0 ? undefined : valueAt(sourceIndex);
      if (channels) {
        if (value === undefined) continue;
        const address = index * 4;
        texture[address] = value[0];
        texture[address + 1] = value[1];
        texture[address + 2] = value[2];
        texture[address + 3] = channels === 4 ? value[3] : 255;
      } else {
        if (typeof value === 'bigint') sourceOrigin ??= value;
        const intensity = typeof value === 'bigint' ? Number(value - sourceOrigin) * contrastSign : Number(value);
        intensities[index] = intensity;
        if (Number.isFinite(intensity)) {
          low = Math.min(low, intensity);
          high = Math.max(high, intensity);
        }
      }
    }
  }
  if (intensities) {
    const range = high / 2 - low / 2;
    for (let index = 0; index < count; index++) {
      const value = intensities[index];
      if (!Number.isFinite(value)) continue;
      texture[index * 2] = range ? Math.round(255 * (value / 2 - low / 2) / range) : 128;
      texture[index * 2 + 1] = 255;
    }
  }
  return {
    dimensions, extent: extent.map(value => Math.max(0.01, value / largest)), color: Boolean(channels),
    preview: deflateSync(texture, { level: 3 }).toString('base64'),
  };
}

export function voxelSlice({ shape, layout, valueAt, spacing = [], channels = 0, contrastSign = 1, formatValue = String },
  { plane, slice: requestedSlice, frame, volume }) {
  const lengths = [shape[0], shape[1] ?? 1, shape[2] ?? 1];
  const [x, y, z] = planes[plane];
  const width = lengths[x], height = lengths[y], slices = lengths[z];
  const frames = shape.slice(3).reduce((total, size) => total * size, 1);
  const slice = requestedSlice ?? Math.floor(slices / 2);
  if (frame >= frames || slice >= slices) throw new Error('体数据图层或帧索引超出范围。');
  const position = { plane, slice, slices, frame, frames };
  if (volume) {
    if (shape.length < 3) throw new Error('三维预览需要三个空间轴。');
    return { ...position, volume: volumeTexture(lengths, layout, valueAt, frame, spacing, channels, contrastSign) };
  }
  const sourceIndex = voxelIndexer(lengths, layout, [x, y, z], slice, frame);
  const voxel = index => {
    const source = sourceIndex(index % width, Math.floor(index / width));
    return source < 0 ? undefined : valueAt(source);
  };
  let origin;
  const png = channels ? colorPng(width, height, voxel, channels) : grayscalePng(width, height, index => {
    const value = voxel(index);
    if (typeof value !== 'bigint') return value;
    origin ??= value;
    return Number(value - origin) * contrastSign;
  });
  const values = Array.from({ length: Math.min(8, height) }, (_, y) =>
    Array.from({ length: Math.min(8, width) }, (_, x) => {
      const value = voxel(y * width + x);
      if (value === undefined) return '—';
      return channels ? Array.from(value).join(', ') : formatValue(value);
    }));
  return { ...position, png, values };
}
