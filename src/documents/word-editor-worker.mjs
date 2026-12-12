import { parentPort, workerData } from 'node:worker_threads';
import { posix } from 'node:path';
import { DOMParser } from '@xmldom/xmldom';
import { zipSync } from 'fflate';
import { officeParts } from './office-archive.mjs';
import { hasPriorRunFormattingRevision, trackedWordText, wordRevisionGroup } from './word-revisions.mjs';

const wordNamespaces = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
]);
const relationTypes = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument',
]);
const relNs = 'http://schemas.openxmlformats.org/package/2006/relationships';
const contentNs = 'http://schemas.openxmlformats.org/package/2006/content-types';
const documentType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
const settingsTypes = new Set([...relationTypes].map(type => type.replace(/officeDocument$/, 'settings')));
const relationshipNamespaces = [...relationTypes].map(type => type.slice(0, type.lastIndexOf('/')));
const wordContentType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.';
const word2010 = 'http://schemas.microsoft.com/office/word/2010/wordml';
const word2012 = 'http://schemas.microsoft.com/office/word/2012/wordml';
const commentThreadType = 'http://schemas.microsoft.com/office/2011/relationships/commentsExtended';
const commentMetadataTypes = new Set([
  commentThreadType,
  'http://schemas.microsoft.com/office/2016/09/relationships/commentsIds',
  'http://schemas.microsoft.com/office/2018/08/relationships/commentsExtensible',
]);
const storyParts = new Map([
  ['header', { root: 'hdr' }], ['footer', { root: 'ftr' }],
  ['footnotes', { root: 'footnotes', item: 'footnote', reference: 'footnoteReference' }],
  ['endnotes', { root: 'endnotes', item: 'endnote', reference: 'endnoteReference' }],
  ['comments', { root: 'comments', item: 'comment', reference: 'commentReference' }],
]);
const wordPartLimit = 6 * 1024 * 1024;
const blockTypes = new Set(['tbl', 'tr', 'tc']);
const pageSize = 36;
const maxSegments = 120;
const maxSegment = 4_000;
const maxText = 24_000;
const elementChildren = node => Array.from(node.childNodes).filter(child => child.nodeType === 1);
const escapeText = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function parse(source) {
  const parser = new DOMParser({ normalizeLineEndings: value => value,
    onError: () => { throw new Error('Word 文件包含无效的 XML。'); } });
  return parser.parseFromString(source, 'application/xml').documentElement;
}

function utf8(raw) {
  const bytes = Buffer.from(raw);
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const encoding = /^<\?xml\s+[^?]*?\bencoding\s*=\s*["']([^"']+)["']/i.exec(source)?.[1];
  if (encoding && !/^utf-8$/i.test(encoding)) throw new Error('Word 正文编辑仅支持 UTF-8 XML。');
  return { source, bom: bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) };
}

function relations(parts, owner = '') {
  const name = owner ? posix.join(posix.dirname(owner), '_rels', posix.basename(owner) + '.rels') : '_rels/.rels';
  if (!parts[name]) return [];
  const root = parse(utf8(parts[name]).source);
  if (root.namespaceURI !== relNs || root.localName !== 'Relationships') throw new Error('Word 文件包含无效的组件引用。');
  return elementChildren(root).filter(node => node.namespaceURI === relNs && node.localName === 'Relationship');
}

function relatedPart(parts, relation, owner = '') {
  const address = relation?.getAttribute('Target');
  const mode = relation?.getAttribute('TargetMode');
  if (!address || (mode && mode !== 'Internal') || /[:?#\\]/.test(address)) {
    throw new Error('Word 文件包含无效的组件引用。');
  }
  const target = address.startsWith('/') ? posix.normalize(address.slice(1)) : posix.join(posix.dirname(owner), address);
  const name = target !== '..' && !target.startsWith('../') &&
    Object.keys(parts).find(part => part.toLowerCase() === target.toLowerCase());
  if (!name) throw new Error('Word 文件缺少所引用的组件。');
  return name;
}

function contentType(manifest, path) {
  const declarations = elementChildren(manifest).filter(node => node.namespaceURI === contentNs);
  const overrides = declarations.filter(node => node.localName === 'Override' &&
    node.getAttribute('PartName')?.toLowerCase() === '/' + path.toLowerCase());
  if (overrides.length) return overrides.length === 1 ? overrides[0].getAttribute('ContentType') : null;
  const extension = posix.extname(path).slice(1).toLowerCase();
  const defaults = declarations.filter(node => node.localName === 'Default' &&
    node.getAttribute('Extension')?.toLowerCase() === extension);
  return defaults.length === 1 ? defaults[0].getAttribute('ContentType') : null;
}

function wordPart(parts) {
  const names = Object.keys(parts);
  const rootLinks = relations(parts);
  if (names.some(name => /(?:^|\/)(?:_xmlsignatures\/|vbaProject\.bin$)/i.test(name)) ||
      rootLinks.some(node => node.getAttribute('Type')?.startsWith(relNs + '/digital-signature/'))) {
    throw new Error('带数字签名或宏的 Word 文件可预览和下载。');
  }
  if (!parts['[Content_Types].xml']) throw new Error('Word 文件缺少文档清单。');
  const matches = rootLinks.filter(node => relationTypes.has(node.getAttribute('Type')));
  if (matches.length !== 1) throw new Error('Word 文件的正文引用无效。');
  const path = relatedPart(parts, matches[0]);
  const manifest = parse(utf8(parts['[Content_Types].xml']).source);
  if (manifest.namespaceURI !== contentNs || manifest.localName !== 'Types' || contentType(manifest, path) !== documentType) {
    throw new Error('请选择普通的 DOCX 文档。');
  }
  return { path, manifest };
}

function sectionLinks(body, ns) {
  const sections = body.getElementsByTagNameNS(ns, 'sectPr');
  const links = [];
  for (const section of sections) {
    const parent = section.parentNode;
    if (parent !== body && !(parent.namespaceURI === ns && parent.localName === 'pPr' &&
      parent.parentNode.namespaceURI === ns && parent.parentNode.localName === 'p')) continue;
    for (const node of elementChildren(section)) {
      if (node.namespaceURI !== ns || !['headerReference', 'footerReference'].includes(node.localName)) continue;
      const ids = relationshipNamespaces.map(uri => node.getAttributeNS(uri, 'id')).filter(Boolean);
      links.push({ kind: node.localName === 'headerReference' ? 'header' : 'footer', id: ids.length === 1 ? ids[0] : null });
    }
  }
  return links;
}

function annotationId(node, ns) {
  const id = node.getAttributeNS(ns, 'id');
  return /^[+-]?\d{1,50}$/.test(id ?? '') ? BigInt(id).toString() : null;
}

function activeAnnotationIds(stories, ns, name) {
  const ids = new Set();
  for (const { root } of stories) {
    for (const reference of root.getElementsByTagNameNS(ns, name)) {
      const id = annotationId(reference, ns);
      if (id !== null) ids.add(id);
    }
  }
  return ids;
}

const paragraphId = (node, ns, name) => {
  const value = node?.getAttributeNS(ns, name);
  return /^[\da-f]{8}$/i.test(value ?? '') ? value.toUpperCase() : null;
};

function includeCommentReplies(parts, manifest, owner, links, anchors, referenced) {
  if (!links.length) return;
  if (links.length !== 1) throw new Error('Word 批注线程关系不明确。');
  const path = relatedPart(parts, links[0], owner);
  if (contentType(manifest, path) !== wordContentType + 'commentsExtended+xml' ||
      parts[path].length > wordPartLimit) throw new Error('Word 批注线程组件无效。');
  const data = parse(utf8(parts[path]).source);
  if (data.namespaceURI !== word2012 || data.localName !== 'commentsEx') throw new Error('Word 批注线程组件无效。');
  const replies = new Map();
  for (const entry of elementChildren(data)) {
    if (entry.namespaceURI !== word2012 || entry.localName !== 'commentEx') continue;
    const id = anchors.get(paragraphId(entry, word2012, 'paraId'));
    if (!id) continue;
    const parent = entry.hasAttributeNS(word2012, 'paraIdParent')
      ? anchors.get(paragraphId(entry, word2012, 'paraIdParent')) ?? false : null;
    replies.set(id, replies.has(id) ? false : parent);
  }
  const directlyReferenced = new Set(referenced);
  const connected = new Map();
  for (const reply of replies.keys()) {
    const ancestry = new Set();
    let id = reply;
    let valid = false;
    while (!ancestry.has(id)) {
      if (connected.has(id)) {
        valid = connected.get(id);
        break;
      }
      ancestry.add(id);
      const parent = replies.get(id);
      if (!parent) {
        valid = parent !== false && directlyReferenced.has(id);
        break;
      }
      id = parent;
    }
    for (const member of ancestry) connected.set(member, valid);
    if (valid) referenced.add(reply);
  }
}

function wordStories(parts, manifest, main) {
  const { path, root: body } = main;
  const ns = body.namespaceURI;
  const links = relations(parts, path);
  const stories = [main];
  const skipped = new Set();
  const seen = new Set([path]);
  const byId = new Map();
  for (const link of links) {
    const id = link.getAttribute('Id');
    if (id) byId.set(id, byId.has(id) ? null : link);
  }
  const kindMatches = (link, kind) => relationshipNamespaces.some(uri => link.getAttribute('Type') === uri + '/' + kind);
  const readPart = (link, kind) => {
    try {
      const target = relatedPart(parts, link, path);
      if (seen.has(target)) return null;
      if (contentType(manifest, target) !== wordContentType + kind + '+xml' ||
          parts[target].length > wordPartLimit) throw new Error('无效的 Word 组件。');
      const { source, bom } = utf8(parts[target]);
      const root = parse(source);
      if (root.namespaceURI !== ns || root.localName !== storyParts.get(kind).root) throw new Error('无效的 Word 组件。');
      seen.add(target);
      return { path: target, source, bom, root };
    } catch {
      skipped.add(kind);
      return null;
    }
  };
  const partNumbers = { header: 0, footer: 0 };
  const reviewedLinks = new Set();
  for (const { id, kind } of sectionLinks(body, ns)) {
    const link = byId.get(id);
    if (!link || !kindMatches(link, kind)) {
      skipped.add(kind);
      continue;
    }
    if (reviewedLinks.has(link)) continue;
    reviewedLinks.add(link);
    const part = readPart(link, kind);
    if (part) stories.push({ ...part, location: { kind, number: ++partNumbers[kind] } });
  }
  for (const kind of ['footnotes', 'endnotes', 'comments']) {
    const { item, reference } = storyParts.get(kind);
    const referenced = activeAnnotationIds(stories, ns, reference);
    if (!referenced.size) continue;
    const matches = links.filter(link => kindMatches(link, kind));
    if (matches.length !== 1) {
      skipped.add(kind);
      continue;
    }
    const part = readPart(matches[0], kind);
    if (!part) continue;
    const hasCommentMetadata = kind === 'comments' && links.some(link => commentMetadataTypes.has(link.getAttribute('Type')));
    const items = new Map();
    for (const entry of elementChildren(part.root)) {
      if (entry.namespaceURI !== ns || entry.localName !== item) continue;
      const type = entry.getAttributeNS(ns, 'type');
      if (kind !== 'comments' && type && type !== 'normal') continue;
      const id = annotationId(entry, ns);
      if (id === null || (kind !== 'comments' && !referenced.has(id))) continue;
      items.set(id, items.has(id) ? null : entry);
    }
    const protectedParagraphs = new Map();
    if (hasCommentMetadata) {
      const anchors = new Map();
      for (const [id, root] of items) {
        if (!root) continue;
        const paragraph = Array.from(root.getElementsByTagNameNS(ns, 'p')).at(-1);
        const anchor = paragraphId(paragraph, word2010, 'paraId');
        if (!anchor) continue;
        protectedParagraphs.set(id, paragraph);
        anchors.set(anchor, anchors.has(anchor) ? null : id);
      }
      try {
        includeCommentReplies(parts, manifest, path,
          links.filter(link => link.getAttribute('Type') === commentThreadType), anchors, referenced);
      } catch { skipped.add(kind); }
    }
    if ([...referenced].some(id => !items.get(id))) skipped.add(kind);
    for (const [id, root] of items) {
      if (root && referenced.has(id)) {
        stories.push({ ...part, root, location: { kind, id }, protectedParagraph: protectedParagraphs.get(id) });
      }
    }
  }
  return { stories, skippedStories: [...skipped] };
}

function reviewStories(parts, manifest, main, { page, index, decision }) {
  const { stories, skippedStories } = wordStories(parts, manifest, main);
  if (decision !== undefined) {
    if (!Number.isSafeInteger(index) || index < 1 || !['accept', 'reject'].includes(decision)) {
      throw new Error('请选择有效的 Word 修订。');
    }
    let remaining = index;
    for (const story of stories) {
      const group = wordRevisionGroup(story.root, story.protectedParagraph);
      if (remaining > group.count) {
        remaining -= group.count;
        continue;
      }
      const edited = group.resolve(story.source, remaining, decision);
      parts[story.path] = Buffer.from((story.bom ? '\ufeff' : '') + edited);
      return { data: zipSync(parts, { level: 6 }) };
    }
    throw new Error('此 Word 修订无法安全处理。');
  }
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('Word 修订页超出范围。');
  const start = (page - 1) * pageSize;
  const end = start + pageSize;
  const revisions = [];
  let total = 0;
  for (const story of stories) {
    const group = wordRevisionGroup(story.root, story.protectedParagraph);
    const limit = total + group.count;
    if (limit > start && total < end) {
      const items = group.summaries(Math.max(0, start - total), Math.min(group.count, end - total), total);
      revisions.push(...items.map(item => story.location ? { ...item, location: story.location } : item));
    }
    total = limit;
  }
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (page > pages) throw new Error('Word 修订页超出范围。');
  return { page, pages, total, revisions, ...(skippedStories.length && { skippedStories }) };
}

function checkWordProtection(parts, path) {
  const links = relations(parts, path).filter(node => settingsTypes.has(node.getAttribute('Type')));
  if (!links.length) return false;
  if (links.length !== 1) throw new Error('Word 文件的文档设置无效。');
  const settings = parse(utf8(parts[relatedPart(parts, links[0], path)]).source);
  const ns = settings.namespaceURI;
  if (!wordNamespaces.has(ns) || settings.localName !== 'settings') throw new Error('Word 文件的文档设置无效。');
  const enabled = new Set(['1', 'true', 'on']);
  let tracking = false;
  for (const item of elementChildren(settings).filter(node => node.namespaceURI === ns)) {
    if ((item.localName === 'documentProtection' && enabled.has(item.getAttributeNS(ns, 'enforcement'))) ||
        (item.localName === 'writeProtection' && ['hash', 'hashValue', 'password'].some(name => item.hasAttributeNS(ns, name)))) {
      throw new Error('Word 文件已启用编辑保护。');
    }
    if (item.localName === 'trackRevisions' && (!item.hasAttributeNS(ns, 'val') || enabled.has(item.getAttributeNS(ns, 'val')))) {
      tracking = true;
    }
  }
  return tracking;
}

function editableParagraphs(body, ns, tracking) {
  const paragraphs = [];
  const stack = elementChildren(body).reverse();
  let fieldDepth = 0;
  let index = 0;
  while (stack.length) {
    const block = stack.pop();
    if (block.namespaceURI !== ns) continue;
    if (blockTypes.has(block.localName)) {
      stack.push(...elementChildren(block).reverse());
      continue;
    }
    if (block.localName !== 'p') continue;
    index++;
    let field = fieldDepth > 0;
    const text = [];
    const inline = elementChildren(block).reverse();
    while (inline.length) {
      const child = inline.pop();
      if (child.namespaceURI !== ns) continue;
      if (child.localName === 'hyperlink') {
        inline.push(...elementChildren(child).reverse());
        continue;
      }
      if (child.localName !== 'r') continue;
      const formattingRevision = tracking && hasPriorRunFormattingRevision(child);
      for (const node of elementChildren(child)) {
        if (node.namespaceURI !== ns) continue;
        if (node.localName === 'fldChar') {
          field = true;
          const mark = node.getAttributeNS(ns, 'fldCharType');
          if (mark === 'begin') fieldDepth++;
          else if (mark === 'end') fieldDepth = Math.max(0, fieldDepth - 1);
        } else if (node.localName === 'instrText') field = true;
        else if (!formattingRevision && node.localName === 't' && Array.from(node.childNodes).every(part => part.nodeType === 3)) text.push(node);
      }
    }
    if (!field && text.length && text.length <= maxSegments &&
        text.every(node => node.textContent.length <= maxSegment && !/[\r\n\t]/.test(node.textContent)) &&
        text.reduce((total, node) => total + node.textContent.length, 0) <= maxText) {
      paragraphs.push({ index, text });
    }
  }
  return paragraphs;
}

function textChanges(source, nodes, updates) {
  const lines = [0, ...Array.from(source.matchAll(/\r\n|[\r\n]/g), item => item.index + item[0].length)];
  const openTag = /<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)(\s*)(\/?)>/y;
  const closeTag = /<\/([^\s>]+)\s*>/y;
  const attribute = /\s+([^\s=/>]+)\s*=\s*(?:"[^"]*"|'[^']*')/g;
  const patches = [];
  for (const [index, replacement] of updates) {
    const node = nodes[index - 1];
    if (replacement === node.textContent) continue;
    const start = lines[node.lineNumber - 1] + node.columnNumber - 1;
    openTag.lastIndex = start;
    const head = openTag.exec(source);
    if (!head || head[1] !== node.nodeName) throw new Error('无法定位 Word 原文中的文字。');
    const content = openTag.lastIndex;
    closeTag.lastIndex = source.indexOf('<', content);
    const closing = head[4] ? null : closeTag.exec(source);
    if (!head[4] && closing?.[1] !== node.nodeName) throw new Error('无法定位 Word 原文中的文字。');
    let attrs = head[2];
    if (/^ | $/.test(replacement)) {
      const hasSpace = Array.from(attrs.matchAll(attribute)).find(item => item[1] === 'xml:space');
      attrs = hasSpace ? attrs.slice(0, hasSpace.index) + ' xml:space="preserve"' +
        attrs.slice(hasSpace.index + hasSpace[0].length) : attrs + ' xml:space="preserve"';
    }
    patches.push({ start, end: closing ? closeTag.lastIndex : content,
      value: '<' + head[1] + attrs + head[3] + '>' + escapeText(replacement) + (closing?.[0] ?? '</' + head[1] + '>') });
  }
  if (!patches.length) throw new Error('没有需要保存的文字更改。');
  patches.sort((left, right) => left.start - right.start);
  const result = [];
  let previous = 0;
  for (const patch of patches) {
    if (patch.start < previous) throw new Error('无法定位 Word 原文中的文字。');
    result.push(source.slice(previous, patch.start), patch.value);
    previous = patch.end;
  }
  result.push(source.slice(previous));
  return result.join('');
}

function wordText(data, { page, index, changes, author, review, decision }) {
  const parts = officeParts(data, () => true, undefined, { complete: true });
  const { path, manifest } = wordPart(parts);
  const tracking = checkWordProtection(parts, path);
  if (parts[path].length > wordPartLimit) throw new Error('Word 正文展开后超过 6 MB。');
  const { source, bom } = utf8(parts[path]);
  const document = parse(source);
  const ns = document.namespaceURI;
  const body = elementChildren(document).find(node => node.namespaceURI === ns && node.localName === 'body');
  if (!wordNamespaces.has(ns) || document.localName !== 'document' || !body) throw new Error('Word 文件缺少可编辑的正文。');
  if (review) return reviewStories(parts, manifest, { path, root: body, source, bom }, { page, index, decision });
  const paragraphs = editableParagraphs(body, ns, tracking);
  if (index === undefined && changes === undefined) {
    const pages = Math.max(1, Math.ceil(paragraphs.length / pageSize));
    if (!Number.isSafeInteger(page) || page < 1 || page > pages) throw new Error('Word 正文页超出范围。');
    return { page, pages, paragraphs: paragraphs.slice((page - 1) * pageSize, page * pageSize).map(item => ({
      index: item.index, excerpt: item.text.map(node => node.textContent).join('').trim().slice(0, 90),
    })) };
  }
  const paragraph = Number.isSafeInteger(index) && index > 0 ? paragraphs.find(item => item.index === index) : null;
  if (!paragraph) throw new Error('请选择可编辑的 Word 正文段落。');
  if (changes === undefined) return { index, trackRevisions: tracking, segments: paragraph.text.map(node => node.textContent) };
  if (!Array.isArray(changes) || !changes.length || changes.length > paragraph.text.length) throw new Error('请选择要修改的正文片段。');
  const updates = new Map();
  for (const { segment, text } of changes) {
    if (!Number.isSafeInteger(segment) || segment < 1 || segment > paragraph.text.length || updates.has(segment) ||
        typeof text !== 'string' || text.length > maxSegment || !text.isWellFormed() || /[\x00-\x1f\ufffe\uffff]/u.test(text)) {
      throw new Error('Word 正文片段无效或超过 4000 字。');
    }
    updates.set(segment, text);
  }
  if (paragraph.text.reduce((total, node, offset) => total + (updates.get(offset + 1) ?? node.textContent).length, 0) > maxText) {
    throw new Error('Word 正文段落超过 24000 字。');
  }
  const edited = tracking ? trackedWordText(source, document, paragraph.text, updates, { author })
    : textChanges(source, paragraph.text, updates);
  parts[path] = Buffer.from((bom ? '\ufeff' : '') + edited);
  return { data: zipSync(parts, { level: 6 }) };
}

try {
  const { data, ...options } = workerData;
  parentPort.postMessage(wordText(data, options));
} catch (error) {
  parentPort.postMessage({ error: /[\u4e00-\u9fff]/u.test(error.message) ? error.message : '无法编辑此 Word 文档。' });
}
