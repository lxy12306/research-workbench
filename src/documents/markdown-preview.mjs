import MarkdownIt from 'markdown-it';
import { documentJob } from '../shared/document-job.mjs';
import { formulaHtml, markdownMath } from './markdown-math.mjs';

const markdown = new MarkdownIt({ html: false, linkify: false, xhtmlOut: true }).use(markdownMath);
const virtualRoot = 'https://workbench-project.invalid';
const imageFile = /\.(png|jpe?g|webp|svg)$/i;
const maxDiagrams = 6;
const isDiagram = token => token.type === 'fence' && /^mermaid(?:\s|$)/i.test(token.info.trim());
const renderFence = markdown.renderer.rules.fence;
const markdownSource = source => source.replace(/^\ufeff/, '');

markdown.renderer.rules.fence = (tokens, index, options, context, renderer) => {
  if (/^(?:math|latex-math)\s*$/i.test(tokens[index].info.trim())) return formulaHtml(markdown, tokens[index].content.trim(), true);
  if (!isDiagram(tokens[index]) || !context.document || context.nextDiagram >= maxDiagrams) return renderFence(tokens, index, options, context, renderer);
  const src = context.document + '/diagram?block=' + context.nextDiagram++;
  return '<iframe class="markdown-diagram" title="Mermaid 图" sandbox="allow-scripts" loading="lazy" src="' + src + '"></iframe>\n';
};

export function diagramBlock(source, index) {
  if (typeof index !== 'string' || !/^\d$/.test(index) || Number(index) >= maxDiagrams) return undefined;
  return markdown.parse(markdownSource(source), {}).filter(isDiagram)[Number(index)]?.content;
}

markdown.core.ruler.push('heading_ids', ({ tokens, env }) => {
  const used = env.headingIds ?? new Set();
  const nextSuffix = env.headingSuffixes ?? new Map();
  for (const [index, token] of tokens.entries()) {
    if (token.type !== 'heading_open') continue;
    const label = tokens[index + 1].children.map(child => child.content || '').join('');
    const base = label.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '').trim().replace(/\s+/g, '-') || 'section';
    let id = base;
    let suffix = nextSuffix.get(base) ?? 1;
    while (used.has(id)) id = `${base}-${suffix++}`;
    nextSuffix.set(base, suffix);
    used.add(id);
    token.attrSet('id', id);
  }
});

function destination(value, context) {
  if (typeof value !== 'string' || !value) return null;
  let target;
  try { target = new URL(value, context.base); }
  catch { return null; }
  if (target.username || target.password) return null;
  if (target.origin !== virtualRoot) {
    return ['http:', 'https:'].includes(target.protocol) ? { href: target.href, external: true } : null;
  }
  if (value.startsWith('#')) return { href: target.hash || '#' };
  let path;
  try { path = decodeURIComponent(target.pathname.slice(1)); }
  catch { return null; }
  const item = context.files.get(path);
  if (!item) return null;
  const href = context.address + '/files/' + encodeURIComponent(item.id);
  if (imageFile.test(item.name) || /\.pdf$/i.test(item.name)) return { href: href + '/preview', image: imageFile.test(item.name), vector: /\.svg$/i.test(item.name), item };
  if (/\.md$/i.test(item.name)) return { href: href + '/markdown' + target.hash };
  if (/\.mmd$/i.test(item.name)) return { href: href + '/diagram' };
  if (/\.ipynb$/i.test(item.name)) return { href: href + '/notebook' };
  if (/\.doc[xm]$/i.test(item.name)) return { href: href + '/word' };
  if (/\.ppt[xm]$/i.test(item.name)) return { href: href + '/presentation' };
  if (/\.(fits?|fts)$/i.test(item.name)) return { href: href + '/fits' };
  if (/\.(mrcs?|map|ccp4)$/i.test(item.name)) return { href: href + '/mrc' };
  if (/\.(fa|fasta|fna|faa|fq|fastq)$/i.test(item.name)) return { href: href + '/sequence' };
  return { href };
}

markdown.renderer.rules.link_open = (tokens, index, options, context, renderer) => {
  const token = tokens[index];
  const target = destination(token.attrGet('href'), context);
  if (!target || (context.exportImage && !target.external && !target.href.startsWith('#'))) {
    const attribute = token.attrIndex('href');
    if (attribute >= 0) token.attrs.splice(attribute, 1);
  } else {
    token.attrSet('href', target.vector ? target.href.replace(/\/preview$/, '/vector') : target.href);
    if (!target.href.startsWith('#')) {
      token.attrSet('target', '_blank');
      token.attrSet('rel', 'noopener noreferrer');
    }
  }
  return renderer.renderToken(tokens, index, options);
};

markdown.renderer.rules.image = (tokens, index, options, context, renderer) => {
  const token = tokens[index];
  const target = destination(token.attrGet('src'), context);
  const alt = renderer.renderInlineAsText(token.children ?? [], options, context);
  const src = target?.image && (context.exportImage ? context.exportImage(target.item) : target.href);
  if (src) {
    token.attrSet('src', src);
    token.attrSet('alt', alt);
    if (!context.exportImage) token.attrSet('loading', 'lazy');
    return renderer.renderToken(tokens, index, options);
  }
  return markdown.utils.escapeHtml(alt);
};

function contextFor(file, project, files) {
  const index = new Map(files.toReversed().map(item => [[item.folder, item.name].filter(Boolean).join('/'), item]));
  const folder = (file.folder || '').split('/').filter(Boolean).map(encodeURIComponent).join('/');
  const address = '/api/projects/' + encodeURIComponent(project);
  return { files: index, address, base: virtualRoot + '/' + (folder ? folder + '/' : '') };
}

export function notebookMarkdown(file, project, files) {
  const context = { ...contextFor(file, project, files), headingIds: new Set(), headingSuffixes: new Map() };
  return source => markdown.render(source, context);
}

export function renderMarkdown(source, file, project, files, draft = false) {
  const context = contextFor(file, project, files);
  const rendered = markdown.render(markdownSource(source), { ...context, nextDiagram: 0,
    document: draft ? undefined : context.address + '/files/' + encodeURIComponent(file.id) });
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/style.css">' +
    '<title>' + markdown.utils.escapeHtml(file.name) + '</title><main class="markdown-preview">' + rendered + '</main></html>';
}

function plainInline(tokens) {
  return tokens.map(token => {
    if (token.type === 'softbreak' || token.type === 'hardbreak') return '\n';
    if (token.type === 'text' || token.type === 'code_inline' || token.type === 'math_inline') return token.content;
    if (token.type === 'image') return plainInline(token.children ?? []);
    return '';
  }).join('');
}

export function markdownPlainText(source) {
  const lines = [];
  const lists = [];
  let marker = '';
  let row;
  let quote = 0;
  for (const token of markdown.parse(markdownSource(source), {})) {
    if (token.type === 'blockquote_open') quote++;
    else if (token.type === 'blockquote_close') quote--;
    else if (token.type === 'ordered_list_open') lists.push(Number(token.attrGet('start') || 1));
    else if (token.type === 'bullet_list_open') lists.push(null);
    else if (token.type === 'ordered_list_close' || token.type === 'bullet_list_close') {
      lists.pop();
      if (!lists.length) lines.push('');
    } else if (token.type === 'list_item_open') {
      const index = lists.length - 1;
      marker = lists[index] === null ? '• ' : lists[index]++ + '. ';
    } else if (token.type === 'list_item_close') marker = '';
    else if (token.type === 'tr_open') row = [];
    else if (token.type === 'tr_close') {
      lines.push(row.join('\t'));
      row = undefined;
    } else if (token.type === 'table_close' || token.type === 'heading_close' || (token.type === 'paragraph_close' && !lists.length)) {
      lines.push('');
    } else if (token.type === 'inline') {
      const value = plainInline(token.children ?? []);
      if (row) row.push(value.replaceAll('\n', ' '));
      else {
        lines.push('  '.repeat(quote + (marker ? lists.length - 1 : lists.length)) + marker + value);
        marker = '';
      }
    } else if (['fence', 'code_block', 'math_block'].includes(token.type)) lines.push(token.content.trimEnd(), '');
  }
  return lines.join('\n').trimEnd() + '\n';
}

export function renderMarkdownExport(source, file, project, files, exportImage) {
  return markdown.render(markdownSource(source), { ...contextFor(file, project, files), exportImage });
}

export function renderMarkdownPrint(file, rendered) {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; base-uri \'none\'">' +
    '<title>' + markdown.utils.escapeHtml(file.name) + '</title><style>' +
    '@page{size:A4;margin:18mm}body{font:11pt/1.55 system-ui,sans-serif;color:#161b22;overflow-wrap:anywhere}' +
    'h1,h2,h3,h4,h5,h6{line-height:1.25;break-after:avoid}p,li{orphans:3;widows:3}a{color:#204f82}' +
    'img{max-width:100%;max-height:230mm;object-fit:contain}pre,code{font-family:monospace}' +
    'pre{white-space:pre-wrap;background:#f3f5f6;padding:2mm 3mm}table{width:100%;border-collapse:collapse}' +
    'th,td{border:1px solid #b9c0c8;padding:1mm 2mm}th{background:#f3f5f6}tr{break-inside:avoid}' +
    'blockquote{margin-left:0;padding-left:3mm;border-left:1mm solid #b9c0c8}' +
    '.markdown-math-display{text-align:center;padding:2mm 0;break-inside:avoid}' +
    '</style></head><body><main>' + rendered + '</main></body></html>';
}

let wordExports = 0;

export async function exportMarkdownWord(file, rendered, signal) {
  if (wordExports >= 2) throw new Error('当前有两份 Markdown 正在导出 Word，请稍候重试。');
  wordExports++;
  try {
    const result = await documentJob(new URL('./markdown-word-worker.mjs', import.meta.url), Buffer.from(rendered),
      { name: file.name.replace(/\.md$/i, '') }, { timeout: 18_000, memory: 192, signal, label: 'Markdown 导出 Word' });
    return result.data;
  } finally { wordExports--; }
}

export function renderDiagram(source, nonce) {
  const escape = markdown.utils.escapeHtml;
  const script = path => '<script nonce="' + nonce + '" src="' + path + '" defer></script>';
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Mermaid 图</title>' +
    '<style>body{margin:0;padding:.6rem;font:14px system-ui;background:white;color:#1d2530}main{text-align:center}svg{max-width:100%;height:auto}</style>' +
    script('/mermaid.bundle.js') + script('/diagram.js') + '<main aria-label="Mermaid 图"><p role="status" id="diagram-status">正在渲染图…</p>' +
    '<pre hidden id="diagram-source">' + escape(source) + '</pre></main></html>';
}
