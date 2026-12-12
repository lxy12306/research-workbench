import { notebookMarkdown } from '../documents/markdown-preview.mjs';
import { parseTree } from 'jsonc-parser';
import { notebookFigure, notebookFigureBudget, notebookFigureMime, notebookRichOutputBudget } from './notebook-figure.mjs';
import { notebookImage, notebookImageBudget, notebookImageTypes } from './notebook-image.mjs';
import { notebookStoredWidgetStateLimit, notebookWidgetGraph, notebookWidgetState, notebookWidgetStateMime,
  notebookWidgetView, notebookWidgetViewMime } from './notebook-widgets.mjs';

const maxCells = 150;
const escape = value => String(value).replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);
const text = raw => typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.filter(part => typeof part === 'string').join('') : '';
const readable = raw => text(raw).replace(/\x1b\[[0-9;]*m/g, '');

function readNotebook(data) {
  let notebook;
  try { notebook = JSON.parse(Buffer.from(data).toString('utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('无法读取 Jupyter Notebook 文件。'); }
  if (notebook?.nbformat !== 4 || !Array.isArray(notebook.cells)) throw new Error('请使用 Jupyter Notebook 4 格式。');
  return notebook;
}

function notebookCell(notebook, index) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= notebook.cells.length) throw new Error('Notebook 单元编号无效。');
  const cell = notebook.cells[index];
  if (!cell || !['code', 'markdown', 'raw'].includes(cell.cell_type)) throw new Error('暂不支持此 Notebook 单元类型。');
  return cell;
}

const property = (node, key, rejectDuplicates = false) => {
  const fields = node?.children?.filter(child => child.type === 'property' && child.children?.[0]?.value === key);
  if (rejectDuplicates && fields?.length > 1) throw new Error('Notebook 元数据包含重复字段。');
  return fields?.length === 1 ? fields[0].children[1] : undefined;
};

function notebookDocument(data) {
  const original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  const bom = original.startsWith('\ufeff') ? '\ufeff' : '';
  const document = original.slice(bom.length);
  const root = parseTree(document);
  return { bom, document, root, cells: property(root, 'cells')?.children };
}

export function notebookCells(data, index) {
  const notebook = readNotebook(data);
  if (index !== undefined) {
    const cell = notebookCell(notebook, index);
    return { index, type: cell.cell_type, source: text(cell.source) };
  }
  return { total: notebook.cells.length, kernel: kernelName(notebook),
    cells: notebook.cells.slice(0, maxCells).flatMap((cell, index) => ['code', 'markdown', 'raw'].includes(cell?.cell_type)
      ? [{ index, type: cell.cell_type }] : []),
  };
}

const kernelName = notebook => typeof notebook.metadata?.kernelspec?.name === 'string'
  ? notebook.metadata.kernelspec.name.toLowerCase() : /^python3?$/i.test(notebook.metadata?.language_info?.name ?? '') ? 'python3' : '';

export function notebookKernel(data) {
  return kernelName(readNotebook(data));
}

export function updateNotebookCell(data, index, source) {
  if (typeof source !== 'string' || Buffer.byteLength(source) > 100_000) throw new Error('Notebook 单元最多支持 100 KB 源文本。');
  const notebook = readNotebook(data);
  const cell = notebookCell(notebook, index);
  const original = text(cell.source);
  const ending = original.includes('\r\n') && !original.replaceAll('\r\n', '').includes('\n');
  const normal = ending ? source.replace(/\r?\n/g, '\r\n') : source;
  const replacement = Array.isArray(cell.source) ? normal.match(/[^\n]*\n|[^\n]+$/g) ?? [] : normal;
  const { bom, document, cells } = notebookDocument(data);
  const node = property(cells?.[index], 'source');
  if (!node || !['array', 'string'].includes(node.type)) throw new Error('Notebook 单元缺少可编辑的源文本。');
  return Buffer.from(bom + document.slice(0, node.offset) + JSON.stringify(replacement) + document.slice(node.offset + node.length));
}

export function notebookProgram(data, kernel = '') {
  const notebook = readNotebook(data);
  const { cells } = notebookDocument(data);
  const language = notebook.metadata?.language_info?.name ?? notebook.metadata?.kernelspec?.language;
  const declaredKernel = notebook.metadata?.kernelspec?.name;
  if (!kernel && (/^python2$/i.test(declaredKernel) || (language !== undefined ? !/^python3?$/i.test(language) :
    declaredKernel !== undefined && !/^python3?$/i.test(declaredKernel)))) throw new Error('请选择适用且已登记的 Jupyter 内核。');
  if (notebook.cells.length > maxCells) throw new Error('每次最多运行 150 个 Notebook 单元。');
  const program = notebook.cells.flatMap((cell, index) => {
    if (cell?.cell_type !== 'code') return [];
    if (!property(cells?.[index], 'execution_count') || !property(cells?.[index], 'outputs') ||
      !property(cells?.[index], 'source') ||
      !(typeof cell.source === 'string' || Array.isArray(cell.source) && cell.source.every(part => typeof part === 'string'))) {
      throw new Error('第 ' + (index + 1) + ' 个代码单元缺少有效的 Jupyter 字段。');
    }
    return [{ index, source: text(cell.source), ...(typeof cell.id === 'string' && { id: cell.id }) }];
  });
  if (!program.some(cell => cell.source.trim())) throw new Error('Notebook 没有可运行的代码。');
  if (Buffer.byteLength(JSON.stringify(program)) > 1_000_000) throw new Error('Notebook 源代码超过 1 MB。');
  return program;
}

function writeProperties(object, entries) {
  const edits = [];
  const additions = [];
  for (const [key, value] of entries) {
    const node = property(object, key, true);
    if (node) edits.push({ offset: node.offset, length: node.length, content: JSON.stringify(value) });
    else additions.push(JSON.stringify(key) + ':' + JSON.stringify(value));
  }
  if (additions.length) edits.push({ offset: object.offset + object.length - 1, length: 0,
    content: (object.children?.length ? ',' : '') + additions.join(',') });
  return edits;
}

function widgetStateEdits(root, document, incoming) {
  const metadata = property(root, 'metadata', true);
  if (metadata?.type !== 'object') return writeProperties(root, [['metadata', { widgets: { [notebookWidgetStateMime]: incoming } }]]);
  const widgets = property(metadata, 'widgets', true);
  if (widgets?.type !== 'object') return writeProperties(metadata, [['widgets', { [notebookWidgetStateMime]: incoming }]]);
  const snapshot = property(widgets, notebookWidgetStateMime, true);
  const state = property(snapshot, 'state', true);
  const major = property(snapshot, 'version_major', true);
  property(snapshot, 'version_minor', true);
  if (state?.type !== 'object' || major?.value !== incoming.version_major) {
    return writeProperties(widgets, [[notebookWidgetStateMime, incoming]]);
  }
  const previous = JSON.parse(document.slice(state.offset, state.offset + state.length));
  if (!notebookWidgetState({ ...incoming, state: { ...previous, ...incoming.state } }, notebookStoredWidgetStateLimit)) {
    throw new Error('合并后的 Notebook 控件快照无效或超过容量上限。');
  }
  return writeProperties(state, Object.entries(incoming.state));
}

export function updateNotebookOutputs(data, program, results, widgets) {
  const { bom, document, root, cells } = notebookDocument(data);
  const byIndex = new Map(results.map(result => [result.index, result]));
  const edits = program.flatMap(({ index }) => {
    const result = byIndex.get(index);
    return writeProperties(cells[index], [['execution_count', result?.count ?? null], ['outputs', result?.outputs ?? []]]);
  });
  if (widgets) edits.push(...widgetStateEdits(root, document, widgets));
  edits.sort((a, b) => a.offset - b.offset);
  let cursor = 0;
  const sections = [bom];
  for (const { offset, length, content } of edits) {
    sections.push(document.slice(cursor, offset), content);
    cursor = offset + length;
  }
  sections.push(document.slice(cursor));
  return Buffer.from(sections.join(''));
}

function outputText(output) {
  if (output?.output_type === 'stream') return readable(output.text);
  if (output?.output_type === 'error') return readable(output.traceback).trim() || [output.ename, output.evalue].filter(Boolean).join(': ');
  return readable(output?.data?.['text/plain']);
}

export function notebookText(data, limit) {
  const notebook = readNotebook(data);
  let result = '';
  for (const [index, cell] of notebook.cells.slice(0, maxCells).entries()) {
    if (!cell || typeof cell !== 'object') continue;
    const source = text(cell.source);
    const output = (Array.isArray(cell.outputs) ? cell.outputs.slice(0, 10) : []).map(outputText).filter(Boolean).join('\n');
    result += `第 ${index + 1} 个单元\n${source}${output ? '\n输出\n' + output : ''}\n\n`;
    if (result.length >= limit) break;
  }
  return result.slice(0, limit);
}

function outputImage(output, remaining, preferredMime) {
  if (remaining <= 0) return;
  for (const mime of notebookImageTypes) {
    if (preferredMime && mime !== preferredMime) continue;
    const base64 = notebookImage(mime, text(output?.data?.[mime]).replace(/\s+/g, ''), remaining);
    if (base64 && base64.length <= remaining) {
      return { url: 'data:' + mime + ';base64,' + base64, bytes: base64.length, type: mime.slice(6) };
    }
  }
}

export function notebookOutputFigure(data, cell, output, fallback) {
  const notebook = readNotebook(data);
  if (!Number.isSafeInteger(cell) || cell < 0 || cell >= maxCells ||
      !Number.isSafeInteger(output) || output < 0 || output >= 44) return;
  const entry = notebook.cells[cell]?.outputs?.[output];
  const figure = notebookFigure(entry?.data?.[notebookFigureMime]);
  if (figure) return { ...figure, image: fallback ? outputImage(entry, notebookImageBudget, 'image/' + fallback) : undefined };
}

export function notebookOutputWidget(data, cell, output, fallback, live) {
  const notebook = readNotebook(data);
  if (!Number.isSafeInteger(cell) || cell < 0 || cell >= maxCells ||
      !Number.isSafeInteger(output) || output < 0 || output >= 44) return;
  const entry = notebook.cells[cell]?.outputs?.[output];
  const view = notebookWidgetView(entry?.data?.[notebookWidgetViewMime]);
  const saved = view && notebookWidgetState(notebook.metadata?.widgets?.[notebookWidgetStateMime], notebookStoredWidgetStateLimit);
  const graph = view && (notebookWidgetGraph(live, view) ?? notebookWidgetGraph(saved, view));
  if (graph) return { graph, view, image: fallback ? outputImage(entry, notebookImageBudget, 'image/' + fallback) : undefined };
}

export function renderNotebook(file, project, files, nonce, runtime) {
  const notebook = readNotebook(file.data);
  const markdown = notebookMarkdown(file, project, files);
  const widgetState = notebookWidgetState(notebook.metadata?.widgets?.[notebookWidgetStateMime], notebookStoredWidgetStateLimit);
  let widgetCount = 0;
  let liveWidgets = false;
  const fileUrl = '/api/projects/' + encodeURIComponent(project) + '/files/' + encodeURIComponent(file.id);
  let characters = 230_000;
  let images = 0;
  let figures = 0;
  let figureBytes = notebookFigureBudget;
  let richBytes = notebookRichOutputBudget;
  const previewText = value => {
    const visible = value.slice(0, Math.min(25_000, characters));
    characters -= visible.length;
    return visible + (visible.length < value.length ? '\n…' : '');
  };
  const cells = [];
  for (const [index, cell] of notebook.cells.slice(0, maxCells).entries()) {
    if (!cell || typeof cell !== 'object') continue;
    if (!characters) break;
    const source = previewText(text(cell.source));
    if (cell.cell_type === 'markdown') {
      cells.push('<section class="notebook-cell">' + markdown(source) + '</section>');
      continue;
    }
    const heading = cell.cell_type === 'code' ? (Number.isSafeInteger(cell.execution_count) ? '代码 [' + cell.execution_count + ']' : '代码') : '原始文本';
    const outputs = Array.isArray(cell.outputs) ? cell.outputs.slice(0, 44) : [];
    const result = [];
    for (const [number, output] of outputs.entries()) {
      const view = widgetCount < 24 ? notebookWidgetView(output?.data?.[notebookWidgetViewMime]) : undefined;
      const liveWidget = view && notebookWidgetGraph(runtime?.state, view);
      const widget = liveWidget ?? (view && notebookWidgetGraph(widgetState, view));
      const figure = !widget && figures < 24 && richBytes > 0
        ? notebookFigure(output?.data?.[notebookFigureMime], Math.min(figureBytes, richBytes)) : undefined;
      const image = outputImage(output, Math.min(notebookImageBudget - images, richBytes - (figure?.bytes ?? 0)));
      if (image) {
        images += image.bytes;
        richBytes -= image.bytes;
      }
      if (widget || figure) {
        const action = widget ? 'widget' : 'figure';
        const path = fileUrl + '/' + action + '?cell=' + index + '&amp;output=' + number + (image ? '&amp;fallback=' + image.type : '');
        if (widget) {
          result.push('<iframe data-notebook-widget' + (liveWidget ? ' data-widget-live' : '') +
            ' loading="lazy" sandbox="allow-scripts" title="Notebook 控件" class="notebook-widget" src="' + path + '"></iframe>');
          widgetCount++;
          liveWidgets ||= Boolean(liveWidget);
        } else {
          result.push('<iframe loading="lazy" sandbox="allow-scripts allow-downloads" title="交互图" class="notebook-figure" src="' + path + '"></iframe>');
          figures++;
          figureBytes -= figure.bytes;
          richBytes -= figure.bytes;
        }
      } else if (image) {
        result.push('<img loading="lazy" alt="单元输出图" src="' + image.url + '">');
      }
      const message = outputText(output);
      if (message) result.push('<pre class="notebook-output">' + escape(previewText(message)) + '</pre>');
    }
    cells.push('<section class="notebook-cell" aria-label="第 ' + (index + 1) + ' 个单元"><p class="quiet">' + heading + '</p><pre><code>' +
      escape(source) + '</code></pre>' + result.join('') + '</section>');
  }
  const beyond = notebook.cells.length > maxCells || characters === 0;
  const controls = liveWidgets ? '<div id="widget-session" data-session="' + escape(runtime.session) +
    '" data-url="' + fileUrl + '/session"><button type="button" id="widget-save">保存控件状态</button>' +
    ' <span id="widget-status" role="status"></span></div>' : '';
  const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><title>' + escape(file.name) +
    '</title><main class="markdown-preview">' + controls + cells.join('') +
    (beyond ? '<p class="quiet">预览已到容量上限。可下载原文件查看所有单元。</p>' : '') + '</main>' +
    (widgetCount ? '<script nonce="' + nonce + '" src="/notebook-widgets.js" defer></script>' : '') + '</html>';
  return { html, hasFigures: figures > 0, hasWidgets: widgetCount > 0, liveWidgets };
}
