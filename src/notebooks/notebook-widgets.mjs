import { applicationUrl } from '../shared/paths.mjs';
import Ajv from 'ajv';
import standalone from 'ajv/dist/standalone/index.js';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

export const notebookWidgetViewMime = 'application/vnd.jupyter.widget-view+json';
export const notebookWidgetStateMime = 'application/vnd.jupyter.widget-state+json';
export const notebookWidgetStateLimit = 900_000;
export const notebookStoredWidgetStateLimit = 3_000_000;
export const notebookWidgetModelId = /^[0-9a-zA-Z_-]{1,80}$/;

const require = createRequire(import.meta.url);
const { v2 } = require('@jupyter-widgets/schema');
const ajv = new Ajv({ allowUnionTypes: true, code: { source: true } });
const validState = ajv.compile(v2.state);
const validView = ajv.compile(v2.view);
const modelModules = new Set(['@jupyter-widgets/base', '@jupyter-widgets/controls', '@jupyter-widgets/output']);
const linkTypes = new Set(['LinkModel', 'DirectionalLinkModel']);
const reservedKeys = new Set(['constructor', 'prototype', '__proto__']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const widgetAssets = new URL('./node_modules/@jupyter-widgets/html-manager/dist/', applicationUrl);
let bundle;

function boundedJson(value, limit = notebookWidgetStateLimit) {
  let items = 0;
  let length = 0;
  function check(item, level = 0) {
    if (++items > Math.ceil(limit / 7.5) || level > 48) return false;
    if (typeof item === 'string') {
      length += item.length;
      return length <= limit;
    }
    if (Array.isArray(item)) return item.every(child => check(child, level + 1));
    if (object(item)) return Object.entries(item).every(([key, child]) =>
      !reservedKeys.has(key) && check(key, level + 1) && check(child, level + 1));
    return item === null || typeof item === 'boolean' || Number.isFinite(item);
  }
  return check(value) && Buffer.byteLength(JSON.stringify(value)) <= limit;
}

export function notebookWidgetView(input) {
  if (!object(input) || !notebookWidgetModelId.test(input.model_id ?? '')) return;
  const view = { model_id: input.model_id, version_major: input.version_major, version_minor: input.version_minor };
  if (validView(view)) return view;
}

export function notebookWidgetState(input, limit = notebookWidgetStateLimit) {
  if (!object(input) || !object(input.state) || !boundedJson(input, limit) || !validState(input) ||
      Object.keys(input.state).some(id => !notebookWidgetModelId.test(id))) return;
  return { version_major: input.version_major, version_minor: input.version_minor, state: input.state };
}

export function notebookWidgetChange(input) {
  if (typeof input.model !== 'string' || !notebookWidgetModelId.test(input.model)) return;
  if (input.event === 'click') return { model: input.model, event: 'click' };
  if (!['value', 'index', 'selected_index'].includes(input.trait) || !boundedJson(input.value, 16_000)) return;
  return { model: input.model, trait: input.trait, value: input.value };
}

export function widgetAcceptsChange(manager, change) {
  const record = manager.state[change.model];
  if (!record || !modelModules.has(record.model_module)) return false;
  return change.event === 'click' ? record.model_name === 'ButtonModel' : Object.hasOwn(record.state, change.trait);
}

function references(value, found) {
  if (typeof value === 'string' && value.startsWith('IPY_MODEL_')) found.add(value.slice(10));
  else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) references(child, found);
  }
  return found;
}

export function notebookWidgetGraph(manager, view) {
  if (!manager || !Object.hasOwn(manager.state, view.model_id)) return;
  const candidates = Object.entries(manager.state);
  const dependencies = new Map(candidates.map(([id, model]) => [id, references(model.state, new Set())]));
  const links = new Map();
  for (const [id, model] of candidates) {
    if (!linkTypes.has(model.model_name)) continue;
    for (const dependent of dependencies.get(id)) {
      if (!links.has(dependent)) links.set(dependent, []);
      links.get(dependent).push(id);
    }
  }
  const models = new Map();
  const pending = new Set([view.model_id]);
  for (const id of pending) {
    const model = Object.hasOwn(manager.state, id) ? manager.state[id] : undefined;
    if (!model || !modelModules.has(model.model_module) || !model.state ||
        ['_model_module', '_view_module'].some(key => model.state[key] != null && !modelModules.has(model.state[key]))) return;
    models.set(id, model);
    for (const dependency of dependencies.get(id)) {
      if (Object.hasOwn(manager.state, dependency)) pending.add(dependency);
    }
    for (const link of links.get(id) ?? []) pending.add(link);
  }
  const graph = { ...manager, state: Object.fromEntries(models) };
  if (boundedJson(graph)) return graph;
}

const escapeJson = value => JSON.stringify(value).replace(/[<>&]/g,
  char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));

export function renderNotebookWidget({ graph, view, image }, nonce) {
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Notebook 控件</title>' +
    '<style>html,body{margin:0}#widget-output{padding:6px}#widget-fallback{width:100%;object-fit:contain}</style>' +
    '<div id="widget-output"><script type="' + notebookWidgetStateMime + '">' + escapeJson(graph) + '</script>' +
    (image ? '<img id="widget-fallback" class="jupyter-widget" alt="单元输出图" src="' + image.url + '">' : '') +
    '<script type="' + notebookWidgetViewMime + '">' + escapeJson(view) + '</script></div>' +
    '<script nonce="' + nonce + '" src="/notebook-widget.js" defer></script>' +
    '<script nonce="' + nonce + '" src="/notebook-widget-assets/embed.js" defer></script></html>';
}

function validationSource(validator) {
  const source = standalone(ajv, validator);
  if (/\brequire\s*\(/.test(source)) throw new Error('Notebook 控件的校验模块需要额外的浏览器依赖。');
  return '(()=>{const module={exports:{}};' + source + ';return module.exports;})()';
}

async function prepareBundle() {
  // The pinned embed bundle compiles two fixed schemas at startup. Precompile them for the sandbox CSP.
  let source = await readFile(new URL('embed.js', widgetAssets), 'utf8');
  const compileSchemas = /(\w+)=__webpack_require__\((\d+)\)\.v2\.state,(\w+)=__webpack_require__\(\2\)\.v2\.view,(\w+)=new\(\w+\(\)\),(\w+)=\4\.compile\(\1\),(\w+)=\4\.compile\(\3\)/g;
  if ([...source.matchAll(compileSchemas)].length !== 1) throw new Error('Notebook 控件渲染器与锁定版本不一致。');
  source = source.replace(compileSchemas, (_match, _state, _module, _view, _ajv, stateCheck, viewCheck) =>
    stateCheck + '=' + validationSource(validState) + ',' + viewCheck + '=' + validationSource(validView));
  const hook = 'const i=n(),r=await i.set_state(t),o=';
  if (source.split(hook).length !== 2) throw new Error('Notebook 控件渲染器缺少模型加载入口。');
  return source.replace(hook, 'const i=n(),r=await i.set_state(t);window.dispatchEvent(new CustomEvent("notebook-models",{detail:r}));const o=');
}

export function notebookWidgetAsset(name) {
  if (name === 'embed.js') return bundle ??= prepareBundle();
  if (/^[0-9a-f]{20}\.(?:eot|svg|ttf|woff2?)$/.test(name)) return readFile(new URL(name, widgetAssets));
}
