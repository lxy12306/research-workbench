import { rasterSize } from '../shared/raster-size.mjs';

export const notebookImageTypes = ['image/png', 'image/jpeg'];
export const notebookImageBudget = 2_000_000;
export const notebookImageLimit = 1_200_000;
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');

export function notebookImage(mime, payload, limit = notebookImageBudget) {
  if (!notebookImageTypes.includes(mime) || typeof payload !== 'string' || !payload.length ||
    payload.length > limit || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return null;
  const bytes = Buffer.from(payload, 'base64');
  const canonical = bytes.toString('base64');
  if (payload !== canonical && payload !== canonical.replace(/=+$/, '')) return null;
  const [width, height] = rasterSize(bytes, mime);
  if (!(width > 0 && height > 0 && width <= 4096 && height <= 4096 && width * height <= 12_000_000)) return null;
  if (mime === 'image/png' && !bytes.subarray(-12).equals(pngEnd)) return null;
  if (mime === 'image/jpeg' && (bytes.at(-2) !== 255 || bytes.at(-1) !== 217)) return null;
  return canonical;
}
