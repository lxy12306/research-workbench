import { createCanvas } from '@napi-rs/canvas';

export function grayscalePng(width, height, valueAt, flipY = false) {
  let low = Infinity;
  let high = -Infinity;
  for (let i = 0; i < width * height; i++) {
    const value = valueAt(i);
    if (!Number.isFinite(value)) continue;
    if (value < low) low = value;
    if (value > high) high = value;
  }
  const factor = Math.min(1, 1000 / Math.max(width, height));
  const w = Math.max(1, Math.floor(width * factor));
  const h = Math.max(1, Math.floor(height * factor));
  const canvas = createCanvas(w, h);
  const context = canvas.getContext('2d');
  const colors = context.createImageData(w, h);
  const range = high / 2 - low / 2;
  for (let y = 0; y < h; y++) {
    const row = Math.floor(y * height / h);
    const base = (flipY ? height - 1 - row : row) * width;
    for (let x = 0; x < w; x++) {
      const value = valueAt(base + Math.floor(x * width / w));
      if (!Number.isFinite(value)) continue;
      const gray = range ? Math.round(255 * (value / 2 - low / 2) / range) : 128;
      const target = 4 * (y * w + x);
      colors.data[target] = gray;
      colors.data[target + 1] = gray;
      colors.data[target + 2] = gray;
      colors.data[target + 3] = 255;
    }
  }
  context.putImageData(colors, 0, 0);
  return canvas.toBuffer('image/png').toString('base64');
}
