import { nrrdProjectPaths } from '../volumes/nrrd-header.mjs';
import { rasterSize } from '../../shared/raster-size.mjs';

const singleTextureLimit = 2 * 1024 * 1024;
const textureBudget = 4 * 1024 * 1024;
const dimensionLimit = 4096;
const rasterTypes = ['image/png', 'image/jpeg', 'image/webp'];

export function meshTextureOrigins(setting = '') {
  const origins = new Set();
  for (const entry of setting.split(',').map(value => value.trim()).filter(Boolean)) {
    const url = URL.parse(entry);
    if (!url || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
        (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
      throw new Error('YANLU_MESH_TEXTURE_ORIGINS 须使用 HTTPS 来源，本机可使用 HTTP。');
    }
    origins.add(url.origin);
  }
  return origins;
}

function textureSource(reference, folder, origins) {
  const uri = reference.trim();
  if (/^https?:\/\//i.test(uri)) {
    const url = URL.parse(uri);
    return url && !url.username && !url.password && !url.hash && origins?.has(url.origin) ? { url } : null;
  }
  if (!uri || /[?#]/.test(uri)) return null;
  try {
    const [path] = nrrdProjectPaths(folder, [decodeURIComponent(uri)]);
    return /\.(?:png|jpe?g|webp)$/i.test(path) ? { path } : null;
  } catch {
    return null;
  }
}

async function fetchTexture(url, limit, signal) {
  let reader;
  let size = 0;
  try {
    const response = await fetch(url, { redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', signal,
      headers: { accept: rasterTypes.join(', ') } });
    reader = response.body?.getReader();
    if (!reader || !response.ok || Number(response.headers.get('content-length')) > limit) return { size };
    const blocks = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { size, bytes: Buffer.concat(blocks, size) };
      size += value.byteLength;
      if (size > limit) return { size };
      blocks.push(value);
    }
  } catch {
    return { size };
  } finally {
    await reader?.cancel().catch(() => {});
  }
}

export async function colladaTextures(file, references, { readFiles, origins, external, signal } = {}) {
  const sources = new Map();
  for (const reference of references) {
    const source = textureSource(reference, file.folder, origins);
    if (source) sources.set(reference, source);
  }
  const hasExternal = [...sources.values()].some(source => source.url);
  const timeout = external && hasExternal ? AbortSignal.timeout(5_000) : null;
  const remoteSignal = timeout && signal ? AbortSignal.any([signal, timeout]) : timeout;
  const readLocal = readFiles?.(new Set([...sources.values()].flatMap(source => source.path ? [source.path] : [])));
  const downloads = new Map();
  const painted = new Set();
  const textures = [];
  let transferred = 0;
  let remaining = textureBudget;
  let pixels = dimensionLimit ** 2;
  for (const [reference, source] of sources) {
    if (!remaining) break;
    let item;
    if (source.path) item = readLocal?.(source.path, Math.min(singleTextureLimit, remaining));
    else if (source.url && remoteSignal) {
      const address = source.url.href;
      if (!downloads.has(address) && !remoteSignal.aborted && transferred < textureBudget) {
        const limit = Math.min(singleTextureLimit, remaining, textureBudget - transferred);
        const { bytes, size } = await fetchTexture(source.url, limit, remoteSignal);
        downloads.set(address, bytes && { bytes });
        transferred += size;
      }
      item = downloads.get(address);
    }
    if (!item || item.bytes.length > Math.min(singleTextureLimit, remaining)) continue;
    const type = item.type ?? rasterTypes.find(kind => rasterSize(item.bytes, kind).length);
    const [width, height] = rasterSize(item.bytes, type);
    const key = source.path ?? source.url.href;
    const cost = painted.has(key) ? 0 : width * height;
    if (!width || !height || Math.max(width, height) > dimensionLimit || cost > pixels) continue;
    textures.push([reference, 'data:' + type + ';base64,' + item.bytes.toString('base64')]);
    painted.add(key);
    remaining -= item.bytes.length;
    pixels -= cost;
  }
  return { textures, hasExternal };
}
