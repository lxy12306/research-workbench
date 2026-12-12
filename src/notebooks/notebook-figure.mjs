const rejectedKeys = new Set(['__proto__', 'constructor', 'prototype']);
export const notebookFigureMime = 'application/vnd.plotly.v1+json';
export const notebookFigureLimit = 900_000;
export const notebookFigureBudget = 2_000_000;
export const notebookRichOutputBudget = 3_000_000;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const escape = value => String(value).replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

export function notebookFigure(input, limit = notebookFigureLimit) {
  if (!object(input) || !Array.isArray(input.data) || input.data.length > 100 ||
      (input.layout !== undefined && !object(input.layout)) ||
      (input.config !== undefined && !object(input.config)) ||
      (input.frames !== undefined && (!Array.isArray(input.frames) || input.frames.length > 200))) return;
  const figure = { data: input.data, ...(input.layout && { layout: input.layout }),
    ...(input.frames && { frames: input.frames }), ...(input.config && { config: input.config }) };
  if (!figure.data.every(object) || (figure.frames && !figure.frames.every(object))) return;
  let items = 0;
  let chars = 0;
  function valid(value, level = 0) {
    if (++items > 180_000 || level > 45 || chars > limit) return false;
    if (typeof value === 'string') {
      chars += value.length;
      return chars <= limit;
    }
    if (Array.isArray(value)) return value.every(entry => valid(entry, level + 1));
    if (object(value)) return Object.entries(value).every(([key, child]) =>
      !rejectedKeys.has(key) && valid(key, level + 1) && valid(child, level + 1));
    return value === null || typeof value === 'boolean' || Number.isFinite(value);
  }
  if (!valid(figure)) return;
  const encoded = JSON.stringify(figure);
  const bytes = Buffer.byteLength(encoded);
  return bytes <= Math.min(limit, notebookFigureLimit) ? { figure, encoded, bytes } : undefined;
}

export function renderNotebookFigure(figure, nonce) {
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Notebook 交互图</title>' +
    '<style>html,body{margin:0;width:100%;height:100%}#notebook-figure,#figure-fallback{width:100%;height:100%}' +
    '#figure-fallback{position:absolute;inset:0;object-fit:contain;background:white}#figure-error{padding:12px}</style>' +
    '<div id="notebook-figure" aria-label="交互图"></div>' +
    (figure.image ? '<img id="figure-fallback" alt="单元输出图" src="' + figure.image.url + '">' : '') +
    '<p id="figure-error" hidden role="status">无法显示此交互图。</p>' +
    '<template id="figure-data">' + escape(figure.encoded) + '</template>' +
    '<script nonce="' + nonce + '" src="/notebook-plotly.js" defer></script>' +
    '<script nonce="' + nonce + '" src="/notebook-figure.js" defer></script></html>';
}
