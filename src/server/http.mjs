import { passivePreviewPolicy } from './policies.mjs';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export const missing = () => new HttpError(404, '找不到此项目或文件。');
export const json = (res, value, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
};

export function download(res, name, data, type = 'application/octet-stream') {
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))}`,
    'Content-Length': data.length,
  });
  res.end(data);
}

export function previewType(name, data) {
  if (/\.pdf$/i.test(name) && data.subarray(0, 1024).includes('%PDF-')) return 'application/pdf';
  if (/\.png$/i.test(name) && data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (/\.jpe?g$/i.test(name) && data.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (/\.webp$/i.test(name) && data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (/\.svg$/i.test(name)) {
    const start = data.subarray(0, 8192).toString('utf8').replace(/<!--[\s\S]*?-->/g, '').replace(/^\s*<\?xml[^>]*\?>/i, '').trimStart();
    if (/^<svg(?:\s|>)/i.test(start)) return 'image/svg+xml';
  }
}

export function preview(res, file) {
  const data = Buffer.from(file.data);
  const type = previewType(file.name, data);
  if (!type) throw new HttpError(415, '当前文件无法在浏览器内预览。');
  res.writeHead(200, {
    'Content-Type': type, 'Content-Length': data.length, 'Content-Disposition': 'inline',
    'Content-Security-Policy': type === 'image/svg+xml'
      ? "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'; sandbox"
      : "default-src 'none'; frame-ancestors 'self'",
  });
  res.end(data);
}

export async function passivePreview(res, load, page, contentPolicy = passivePreviewPolicy) {
  const controller = new AbortController();
  const disconnect = () => controller.abort();
  res.once('close', disconnect);
  try {
    let status = 200;
    let html;
    try { html = page(await load(controller.signal)); }
    catch (error) {
      if (controller.signal.aborted) return;
      status = 400;
      html = page(null, error.message);
    }
    if (controller.signal.aborted) return;
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': contentPolicy });
    res.end(html);
  } finally { res.off('close', disconnect); }
}

export async function body(req, limit) {
  if (Number(req.headers['content-length']) > limit) throw new HttpError(413, '文件或请求超过大小限制。');
  const blocks = [];
  let size = 0;
  for await (const block of req) {
    size += block.length;
    if (size > limit) throw new HttpError(413, '文件或请求超过大小限制。');
    blocks.push(block);
  }
  return Buffer.concat(blocks);
}

export async function readJson(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, '此操作需要 JSON 请求。');
  try {
    const result = JSON.parse(await body(req, 400_000));
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error();
    return result;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, '请求数据格式无效。');
  }
}
