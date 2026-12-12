import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

export function parseSyncTeX(buffer, source, { folder, referenced } = {}) {
  const raw = gunzipSync(buffer, { maxOutputLength: 24 * 1024 * 1024 }).toString('utf8');
  const preamble = raw.slice(0, raw.indexOf('Content:'));
  const inputs = new Map();
  const traversed = new Map();
  const documents = [];
  const directory = folder ? folder.replaceAll('\\', '/') + '/' : '';
  let budget = 600_000;
  for (const [, tag, name] of preamble.matchAll(/^Input:(\d+):(.+?)\r?$/gm)) {
    const normalized = name.replaceAll('\\', '/').replaceAll('/./', '/').replace(/^\.\//, '');
    const path = directory && normalized.startsWith(directory) ? normalized.slice(directory.length) : normalized;
    if (path === 'manuscript.tex' || (!directory && path.endsWith('/manuscript.tex'))) {
      inputs.set(tag, { document: 0, lines: source.split('\n').length });
      continue;
    }
    if (!traversed.has(path)) {
      const text = referenced?.get(path)?.replace(/\r\n?/g, '\n');
      if (text === undefined || text.length > 65_000 || text.length > budget) continue;
      budget -= text.length;
      documents.push({ path, text });
      traversed.set(path, { document: documents.length, lines: text.split('\n').length });
    }
    inputs.set(tag, traversed.get(path));
  }
  const header = (name, fallback) => Number(new RegExp('^' + name + ':(-?\\d+)\\r?$', 'm').exec(preamble)?.[1] ?? fallback);
  const scale = header('Unit', 1) * header('Magnification', 1000) / 65_781_760;
  if (!inputs.size || scale <= 0 || !Number.isFinite(scale)) return null;
  const offsetX = header('X Offset', 0);
  const offsetY = header('Y Offset', 0);
  const record = /^[hgxk](\d+),(\d+)(?:,\d+)?:(-?\d+),(-?\d+)(?::|\r?$)/;
  const entries = new Map();
  let page = 0;
  for (const line of raw.split('\n')) {
    if (line.startsWith('{')) page = Number.parseInt(line.slice(1), 10) || 0;
    if (line.startsWith('}')) page = 0;
    const match = page && record.exec(line);
    if (!match) continue;
    const input = inputs.get(match[1]);
    const sourceLine = Number(match[2]);
    if (!input || sourceLine < 1 || sourceLine > input.lines) continue;
    const x = Math.round((Number(match[3]) + offsetX) * scale);
    const y = Math.round((Number(match[4]) + offsetY) * scale);
    if (Math.abs(x) > 20_000 || Math.abs(y) > 20_000) continue;
    const key = [input.document, page, sourceLine, y].join(':');
    if (entries.has(key)) {
      const point = entries.get(key);
      point[2] = Math.min(point[2], x);
      point[4] = Math.max(point[4], x);
    } else {
      if (entries.size >= 18_000) return null;
      entries.set(key, [page, sourceLine, x, y, x, input.document]);
    }
  }
  return entries.size ? {
    sourceHash: createHash('sha256').update(source.replace(/\r\n?/g, '\n')).digest('hex'),
    documents,
    points: [...entries.values()],
  } : null;
}
