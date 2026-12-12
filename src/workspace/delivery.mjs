import { createHash } from 'node:crypto';
import { zipSync } from 'fflate';
import { bibliography } from '../literature/records.mjs';

const maxBytes = 48 * 1024 * 1024;
const maxEntries = 2000;
const reserved = /^(?:aux|con|nul|prn|com[0-9²³¹]|lpt[0-9²³¹])(?:\.|$)/i;
const portable = value => {
  let name = value.normalize('NFC').replace(/\p{C}/gu, '_').replace(/[. ]+$/u, '');
  if (reserved.test(name) || !name) name = '_' + name;
  if (Buffer.byteLength(name) > 224) {
    const ending = name.match(/\.[a-z0-9]{1,10}$/i)?.[0] || '';
    name = [...name.slice(0, name.length - ending.length)].slice(0, 48).join('') + ending;
  }
  return name;
};

export function buildDelivery({ project, version, folders, files, readFile, papers, tasks, screening = [] }) {
  const entries = Object.create(null);
  const claimed = new Set();
  const paths = new Map([['', 'files']]);
  let bytes = 0;
  let count = 0;
  function add(path, contents) {
    bytes += Buffer.byteLength(contents);
    if (bytes > maxBytes) throw new Error('项目交付包超过 48 MB。');
    if (++count > maxEntries) throw new Error('交付包包含过多文件及目录。');
    entries[path] = Buffer.from(contents);
    return createHash('sha256').update(contents).digest('hex');
  }
  function directory(folder) {
    if (paths.has(folder)) return paths.get(folder);
    const parts = folder.split('/');
    const name = portable(parts.pop());
    const parent = directory(parts.join('/'));
    const proposed = parent + '/' + name;
    let path = proposed;
    for (let suffix = 2; claimed.has(path.toLowerCase()); suffix++) path = proposed + '-' + suffix;
    claimed.add(path.toLowerCase());
    paths.set(folder, path);
    add(path + '/', Buffer.alloc(0));
    return path;
  }
  for (const folder of folders) directory(folder);
  const records = [];
  for (const item of files) {
    const name = portable(item.name);
    const candidate = directory(item.folder) + '/' + name;
    const key = candidate.toLowerCase();
    const path = claimed.has(key) ? 'versions/' + item.id + '/' + name : candidate;
    claimed.add(key);
    const data = readFile(item.id);
    if (!data) throw new Error('导出时项目文件发生变化，请重试。');
    const sha256 = add(path, data);
    records.push({ ...item, archivePath: path, sha256 });
  }
  const taskRecords = tasks.map(task => {
    const archivePath = 'tasks/' + task.id + '.json';
    const sha256 = add(archivePath, JSON.stringify(task, null, 2));
    return { id: task.id, status: task.status, archivePath, sha256 };
  });
  const referenceFiles = [
    { archivePath: 'references.bib', sha256: add('references.bib', bibliography(papers)) },
    { archivePath: 'literature.json', sha256: add('literature.json', JSON.stringify(papers, null, 2)) },
  ];
  if (screening.length) referenceFiles.push({ archivePath: 'screening.json', sha256: add('screening.json', JSON.stringify(screening, null, 2)) });
  add('manifest.json', JSON.stringify({
    format: 'yanlu-project-delivery', schema: 1, version, project: { id: project.id, name: project.name },
    created: new Date().toISOString(), files: records, tasks: taskRecords, references: referenceFiles,
    folders: [...paths].filter(([folder]) => folder).map(([folder, archivePath]) => ({ folder, archivePath })),
  }, null, 2));
  return zipSync(entries, { level: 0 });
}

export class FolderArchiveLimit extends Error {
  constructor() { super('目录过大，无法打包下载。'); }
}

export function buildFolderArchive({ folder, folders, files, readFile }) {
  const prefix = folder + '/';
  const directories = folders.filter(path => path.startsWith(prefix)).map(path => path.slice(prefix.length));
  const latest = new Map();
  for (const file of files) {
    if (file.folder !== folder && !file.folder.startsWith(prefix)) continue;
    const key = JSON.stringify([file.folder, file.name]);
    if (!latest.has(key)) latest.set(key, file);
  }
  const selected = [...latest.values()];
  if (directories.length + selected.length > maxEntries || selected.reduce((sum, file) => sum + file.size, 0) > maxBytes) {
    throw new FolderArchiveLimit();
  }

  const entries = Object.create(null);
  const claimed = new Set();
  const paths = new Map([['', '']]);
  const safeName = value => {
    const name = portable(value.replace(/[\\/:*?"<>|]/g, '_'));
    return name === '__proto__' ? '___proto__' : name;
  };
  function claim(parent, value, isDirectory) {
    if (claimed.size >= maxEntries) throw new FolderArchiveLimit();
    const name = safeName(value);
    const base = parent ? parent + '/' : '';
    const extension = isDirectory ? '' : name.match(/\.[^.]+$/)?.[0] ?? '';
    const stem = name.slice(0, name.length - extension.length);
    let path = base + name;
    for (let index = 2; claimed.has(path.toLowerCase()); index++) path = base + stem + '-' + index + extension;
    claimed.add(path.toLowerCase());
    return path;
  }
  function directory(relative) {
    if (paths.has(relative)) return paths.get(relative);
    const parts = relative.split('/');
    const name = parts.pop();
    const path = claim(directory(parts.join('/')), name, true);
    paths.set(relative, path);
    entries[path + '/'] = new Uint8Array();
    return path;
  }
  for (const path of directories) directory(path);
  let bytes = 0;
  for (const item of selected) {
    const path = claim(directory(item.folder.slice(prefix.length)), item.name, false);
    const data = readFile(item.id);
    if (!data) throw new Error('打包时项目文件发生变化，请重试。');
    bytes += data.byteLength;
    if (bytes > maxBytes) throw new FolderArchiveLimit();
    entries[path] = data;
  }
  return { name: safeName(folder.split('/').at(-1)) + '.zip', data: zipSync(entries, { level: 0 }) };
}
