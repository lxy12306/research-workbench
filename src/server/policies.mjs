import { createHash } from 'node:crypto';
import { meshImports } from '../previews/scientific-preview.mjs';

export const policy = [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' blob:",
  "object-src 'none'", "frame-src 'self'", "worker-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'",
].join('; ');
export const passivePreviewPolicy = "default-src 'none'; style-src 'self'; img-src 'self' data:; frame-ancestors 'self'; sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox";
export const notebookPreviewPolicy = [
  "default-src 'none'", "style-src 'self'", "img-src 'self' data:", "frame-src 'self'", "frame-ancestors 'self'",
  'sandbox allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-downloads',
].join('; ');
export const tiffPreviewPolicy = "default-src 'none'; style-src 'self'; script-src 'self'; img-src data:; frame-ancestors 'self'; sandbox allow-scripts";
const meshImportHash = createHash('sha256').update(meshImports).digest('base64');
export const meshPreviewPolicy = `default-src 'none'; style-src 'self'; script-src 'self' 'sha256-${meshImportHash}'; img-src blob: data:;
  connect-src blob: data:; frame-ancestors 'self'; sandbox allow-scripts`.replace(/\s+/g, ' ');
