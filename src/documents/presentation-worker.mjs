import { DOMParser } from '@xmldom/xmldom';
import { posix } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { officeParts } from './office-archive.mjs';

const keep = name => /^ppt\/(?:[A-Za-z0-9_./-]+\.(?:xml|rels)|media\/[A-Za-z0-9_.-]+\.(?:png|jpe?g))$/i.test(name);
const nodes = (element, name) => Array.from(element?.getElementsByTagNameNS('*', name) ?? []);
const attribute = (node, name) => Array.from(node?.attributes ?? []).find(attr => attr.localName === name && attr.namespaceURI?.endsWith('/relationships'))?.value;

function xml(parts, name) {
  return parts[name] ? new DOMParser().parseFromString(Buffer.from(parts[name]).toString('utf8'), 'application/xml') : null;
}

function relationships(parts, from, type) {
  const folder = posix.dirname(from);
  const document = xml(parts, posix.join(folder, '_rels', posix.basename(from) + '.rels'));
  return new Map(nodes(document, 'Relationship').filter(item => item.getAttribute('TargetMode') !== 'External' && item.getAttribute('Type')?.endsWith('/' + type))
    .map(item => {
      const target = item.getAttribute('Target') ?? '';
      const path = target.startsWith('/') ? posix.normalize(target).slice(1) : posix.normalize(posix.join(folder, target));
      return [item.getAttribute('Id'), path.startsWith('ppt/') && Object.hasOwn(parts, path) ? path : null];
    }));
}

function slideContent(parts, path, includeImages) {
  const document = xml(parts, path);
  if (!document) return { title: '', paragraphs: [], images: [] };
  const paragraphs = nodes(document, 'p').map(element => nodes(element, 't').map(run => run.textContent).join('').trim()).filter(Boolean).slice(0, 150);
  const titleShape = nodes(document, 'sp').find(shape => nodes(shape, 'ph').some(node => ['title', 'ctrTitle'].includes(node.getAttribute('type'))));
  const title = nodes(titleShape, 't').map(run => run.textContent).join('').trim().slice(0, 250);
  const body = title && paragraphs[0] === title ? paragraphs.slice(1) : paragraphs;
  const images = [];
  if (includeImages) {
    let bytes = 0;
    const links = relationships(parts, path, 'image');
    for (const picture of nodes(document, 'pic').slice(0, 20)) {
      const file = links.get(attribute(nodes(picture, 'blip')[0], 'embed'));
      if (!file) continue;
      const data = Buffer.from(parts[file]);
      const mime = /\.png$/i.test(file) ? 'png' : 'jpeg';
      const signature = mime === 'png' ? '89504e470d0a1a0a' : 'ffd8ff';
      if (!data.subarray(0, 8).toString('hex').startsWith(signature) || bytes + data.length > 2_000_000) continue;
      bytes += data.length;
      const alt = nodes(picture, 'cNvPr')[0]?.getAttribute('descr') || '幻灯片图片';
      images.push({ mime, data: data.toString('base64'), alt: alt.slice(0, 160) });
    }
  }
  return { title, paragraphs: body.map(line => line.slice(0, 3000)), images };
}

try {
  const { data, page, mode, limit } = workerData;
  const parts = officeParts(data, keep);
  const root = 'ppt/presentation.xml';
  const links = relationships(parts, root, 'slide');
  const ordered = nodes(xml(parts, root), 'sldId').map(node => links.get(attribute(node, 'id')));
  if (!ordered.length || ordered.some(path => !path)) throw new Error('找不到完整的 PowerPoint 幻灯片列表。');
  if (mode === 'text') {
    const sections = [];
    let length = 0;
    for (const [index, path] of ordered.entries()) {
      const slide = slideContent(parts, path, false);
      const result = ['幻灯片 ' + (index + 1), slide.title, ...slide.paragraphs].filter(Boolean).join('\n');
      sections.push(result);
      length += result.length + 2;
      if (length >= limit) break;
    }
    parentPort.postMessage({ text: sections.join('\n\n').slice(0, limit) });
  } else {
    if (!ordered[page - 1]) throw new Error('幻灯片页码超出范围。');
    parentPort.postMessage({ ...slideContent(parts, ordered[page - 1], true), page, pages: ordered.length });
  }
} catch (error) {
  parentPort.postMessage({ error: /[\u4e00-\u9fff]/u.test(error.message) ? error.message : '无法读取此 PowerPoint 文件。' });
}
