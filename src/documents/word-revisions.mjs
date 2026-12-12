const textTag = /<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)(\s*)(\/?)>/y;
const token = /<\!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<\/?[^\s<>/]+(?:[^"'<>]|"[^"]*"|'[^']*')*>/y;
const xml = value => value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const attribute = value => xml(value).replaceAll('"','&quot;');
const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });
const unavailable = () => new Error('无法定位 Word 原文中的修订位置。');
const children = node => Array.from(node.childNodes).filter(child => child.nodeType === 1);

export function hasPriorRunFormattingRevision(run) {
  const ns = run.namespaceURI;
  return children(run).some(node => node.namespaceURI === ns && node.localName === 'rPr' &&
    node.getElementsByTagNameNS(ns, 'rPrChange').length > 0);
}

function elementRanges(source) {
  const lineStarts = [0, ...Array.from(source.matchAll(/\r\n|[\r\n]/g), mark => mark.index + mark[0].length)];
  return function span(node) {
    const start = lineStarts[node.lineNumber - 1] + node.columnNumber - 1;
    textTag.lastIndex = start;
    const open = textTag.exec(source);
    if (!open || open[1] !== node.nodeName) throw unavailable();
    const head = textTag.lastIndex;
    if (open[4]) return { start, head, close: head, end: head, open };
    let depth = 1;
    let cursor = head;
    while (depth) {
      const mark = source.indexOf('<', cursor);
      if (mark < 0) throw unavailable();
      token.lastIndex = mark;
      const part = token.exec(source)?.[0];
      if (!part) throw unavailable();
      cursor = token.lastIndex;
      if (part.startsWith('</')) {
        if (--depth === 0) return { start, head, close: mark, end: cursor, open };
      } else if (!part.startsWith('<!') && !part.startsWith('<?') && !part.endsWith('/>')) depth++;
    }
  };
}

function changedGraphemes(before, after) {
  const old = Array.from(segmenter.segment(before), part => part.segment);
  const next = Array.from(segmenter.segment(after), part => part.segment);
  let start = 0;
  let end = 0;
  while (start < Math.min(old.length, next.length) && old[start] === next[start]) start++;
  const remaining = Math.min(old.length, next.length) - start;
  while (end < remaining && old[old.length - 1 - end] === next[next.length - 1 - end]) end++;
  return {
    prefix: old.slice(0, start).join(''), suffix: old.slice(old.length - end).join(''),
    removed: old.slice(start, old.length - end).join(''), inserted: next.slice(start, next.length - end).join(''),
  };
}

function applyPatches(source, patches) {
  let cursor = 0;
  let output = '';
  for (const patch of patches.sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (patch.start < cursor) throw unavailable();
    output += source.slice(cursor, patch.start) + patch.replacement;
    cursor = patch.end;
  }
  return output + source.slice(cursor);
}

export function trackedWordText(source, document, nodes, updates, { author = '研录', date = new Date().toISOString() } = {}) {
  const ns = document.namespaceURI;
  const used = new Set();
  for (const element of Array.from(document.getElementsByTagNameNS(ns, '*'))) {
    const raw = element.getAttributeNS(ns, 'id')?.trim();
    if (/^[+-]?\d{1,50}$/.test(raw ?? '')) used.add(BigInt(raw).toString());
  }
  let id = 0;
  function revision(kind, wrapped) {
    do { id++; } while (used.has(String(id)));
    return '<revision:' + kind + ' xmlns:revision="' + ns + '" revision:id="' + id + '" revision:author="' + attribute(author) +
      '" revision:date="' + attribute(date) + '">' + wrapped + '</revision:' + kind + '>';
  }
  const runs = new Map();
  for (const [index, replacement] of updates) {
    const leaf = nodes[index - 1];
    if (leaf.textContent === replacement) continue;
    const run = leaf.parentNode;
    if (run.namespaceURI !== ns || run.localName !== 'r' || run.parentNode.namespaceURI !== ns ||
        !['p', 'hyperlink'].includes(run.parentNode.localName)) throw unavailable();
    if (hasPriorRunFormattingRevision(run)) throw new Error('这段文字已有格式修订，请先审阅该修订。');
    if (!runs.has(run)) runs.set(run, new Map());
    runs.get(run).set(leaf, replacement);
  }
  const span = elementRanges(source);
  const patches = [];
  for (const [run, changes] of runs) {
    const region = span(run);
    const properties = children(run).find(node => node.namespaceURI === ns && node.localName === 'rPr');
    const styles = properties ? span(properties) : undefined;
    const style = styles ? source.slice(region.head, styles.end) : '';
    const startRun = source.slice(region.start, region.head);
    const endRun = source.slice(region.close, region.end);
    const clone = contents => startRun + style + contents + endRun;
    const keep = contents => contents.trim() ? clone(contents) : contents;
    let cursor = styles?.end ?? region.head;
    let replacement = '';
    for (const node of children(run).filter(item => changes.has(item))) {
      const location = span(node);
      if (location.start < cursor) throw unavailable();
      const { prefix, suffix, inserted, removed } = changedGraphemes(node.textContent, changes.get(node));
      const prefixName = node.prefix ? node.prefix + ':' : '';
      const encode = (name, text) => {
        if (!text) return '';
        const preserve = /^\s|\s$/u.test(text);
        let attrs = location.open[2];
        if (preserve) {
          const explicit = /\s+xml:space\s*=\s*(?:"[^"]*"|'[^']*')/;
          attrs = explicit.test(attrs) ? attrs.replace(explicit, ' xml:space="preserve"') : attrs + ' xml:space="preserve"';
        }
        return '<' + prefixName + name + attrs + location.open[3] + '>' + xml(text) + '</' + prefixName + name + '>';
      };
      replacement += keep(source.slice(cursor, location.start) + encode('t', prefix));
      if (removed) replacement += revision('del', clone(encode('delText', removed)));
      if (inserted) replacement += revision('ins', clone(encode('t', inserted)));
      replacement += keep(encode('t', suffix));
      cursor = location.end;
    }
    replacement += keep(source.slice(cursor, region.close));
    patches.push({ ...region, replacement });
  }
  if (!patches.length) throw new Error('没有需要保存的文字更改。');
  return applyPatches(source, patches);
}

const xmlnsNamespace = 'http://www.w3.org/2000/xmlns/';
const xmlNamespace = 'http://www.w3.org/XML/1998/namespace';
const containers = new Set(['tbl', 'tr', 'tc']);
const revisionAttributes = new Set(['id', 'author', 'date']);
const scopedXmlAttributes = new Set(['lang', 'space']);
const formattingOwners = new Map([['rPrChange', 'r'], ['pPrChange', 'p']]);
const tablePropertyOwners = new Map([
  ['tblPrChange', ['tblPr', 'tbl']], ['tblGridChange', ['tblGrid', 'tbl']],
  ['tblPrExChange', ['tblPrEx', 'tr']], ['trPrChange', ['trPr', 'tr']], ['tcPrChange', ['tcPr', 'tc']],
]);
const inlineRevisionElements = new Set(['ins', 'del', 'moveFrom', 'moveTo', 'cellIns', 'cellDel', 'cellMerge']);
const cellRevisionKinds = new Set(['cellIns', 'cellDel', 'cellMerge']);
const tableChildren = new Set(['tblPr', 'tblGrid', 'tr']);
const rowChildren = new Set(['tblPrEx', 'trPr', 'tc']);
const beforeVerticalMerge = new Set(['cnfStyle', 'tcW', 'gridSpan', 'hMerge']);
const protectedRowContent = new Set(['sdt', 'fldChar', 'fldSimple', 'instrText', 'delInstrText',
  'permStart', 'permEnd', 'moveFrom', 'moveTo']);
const carriesScope = item => item.namespaceURI === xmlnsNamespace ||
  (item.namespaceURI === xmlNamespace && scopedXmlAttributes.has(item.localName));

function directWordChild(parent, ns, name) {
  return parent && children(parent).find(child => child.namespaceURI === ns && child.localName === name);
}

function ordinaryBodyContent(node, body, ns) {
  let container = node.parentNode;
  while (container !== body && container?.namespaceURI === ns && containers.has(container.localName)) {
    container = container.parentNode;
  }
  return container === body;
}

function reviewParagraph(paragraph, body, ns) {
  if (paragraph.namespaceURI === ns && paragraph.localName === 'hyperlink') paragraph = paragraph.parentNode;
  return paragraph.namespaceURI === ns && paragraph.localName === 'p' && ordinaryBodyContent(paragraph, body, ns)
    ? paragraph : null;
}

function reviewableRuns(revision, ns) {
  const deleted = revision.localName === 'del';
  const runs = children(revision);
  if (!runs.length) return null;
  const textName = deleted ? 'delText' : 't';
  const text = [];
  for (const run of runs) {
    if (run.namespaceURI !== ns || run.localName !== 'r' || hasPriorRunFormattingRevision(run)) return null;
    const elements = children(run);
    if (elements[0]?.namespaceURI === ns && elements[0]?.localName === 'rPr') elements.shift();
    if (!elements.length || elements.some(leaf => leaf.namespaceURI !== ns || leaf.localName !== textName ||
      Array.from(leaf.childNodes).some(child => child.nodeType !== 3))) return null;
    text.push(...elements);
  }
  return { runs, text };
}

function formattingRevision(node, ns) {
  const properties = node.parentNode;
  const owner = properties.parentNode;
  const [previous, ...extras] = children(node);
  if (properties.namespaceURI !== ns || properties.localName + 'Change' !== node.localName ||
      owner.namespaceURI !== ns || owner.localName !== formattingOwners.get(node.localName) ||
      children(owner)[0] !== properties || !previous || extras.length ||
      previous.namespaceURI !== ns || previous.localName !== properties.localName ||
      [properties, previous].some(element => Array.from(element.attributes).some(item => !carriesScope(item)))) return null;
  for (const item of properties.getElementsByTagNameNS(ns, '*')) {
    if (item !== node && (item.localName.endsWith('Change') || inlineRevisionElements.has(item.localName) ||
        /(?:Move|Ins|Del)(?:From|To)?Range(?:Start|End)$/i.test(item.localName))) return null;
  }
  return { owner, properties, previous };
}

function rowContentCanBeRemoved(row, ns) {
  const ranges = new Map();
  const references = new Set();
  for (const part of row.getElementsByTagNameNS(ns, '*')) {
    if (protectedRowContent.has(part.localName)) return false;
    const endpoint = /^(bookmark|[A-Za-z]+Range)(Start|End)$/.exec(part.localName);
    if (endpoint || part.localName === 'commentReference') {
      const id = part.getAttributeNS(ns, 'id');
      if (!/^[+-]?\d{1,50}$/.test(id ?? '')) return false;
      if (!endpoint) {
        references.add('commentRange:' + BigInt(id));
        continue;
      }
      const key = endpoint[1] + ':' + BigInt(id);
      const mask = ranges.get(key) ?? 0;
      const bit = endpoint[2] === 'Start' ? 1 : 2;
      if (mask & bit) return false;
      ranges.set(key, mask | bit);
    }
  }
  return [...ranges].every(([key, mask]) => mask === 3 && (!key.startsWith('commentRange:') || references.has(key))) &&
    [...references].every(key => ranges.has(key));
}

function gridExtent(properties, ns, name, defaultValue) {
  const elements = properties ? children(properties).filter(child => child.namespaceURI === ns && child.localName === name) : [];
  if (elements.length > 1) return null;
  const [element] = elements;
  if (!element) return defaultValue;
  const value = element.getAttributeNS(ns, 'val');
  const extent = Number(value);
  return /^\d+$/.test(value ?? '') && Number.isSafeInteger(extent) && extent >= defaultValue ? extent : null;
}

function mergeMode(properties, ns, name) {
  const elements = properties ? children(properties).filter(child => child.namespaceURI === ns && child.localName === name) : [];
  if (elements.length > 1) return null;
  const [node] = elements;
  const mode = node ? node.getAttributeNS(ns, 'val') || 'continue' : '';
  return mode && !['restart', 'continue'].includes(mode) ? null : mode;
}

function cellLayout(row, ns, { omitted, owner, historical, allowHorizontal = false } = {}) {
  const layout = new Map();
  if (!row) return layout;
  const elements = children(row);
  if (elements.some(child => child.namespaceURI !== ns || !rowChildren.has(child.localName))) return null;
  const rowProperties = row === owner ? historical : directWordChild(row, ns, 'trPr');
  let column = gridExtent(rowProperties, ns, 'gridBefore', 0);
  if (column === null) return null;
  for (const cell of elements.filter(element => element.localName === 'tc' && element !== omitted)) {
    if (children(cell).filter(child => child.namespaceURI === ns && child.localName === 'tcPr').length > 1) return null;
    const properties = cell === owner ? historical : directWordChild(cell, ns, 'tcPr');
    const width = gridExtent(properties, ns, 'gridSpan', 1);
    const horizontal = mergeMode(properties, ns, 'hMerge');
    if (width === null || horizontal === null || (!allowHorizontal && horizontal)) return null;
    const end = column + width;
    if (!Number.isSafeInteger(end)) return null;
    const propertiesChildren = properties ? children(properties).filter(child => child.namespaceURI === ns) : [];
    const mode = mergeMode(properties, ns, 'vMerge');
    if (mode === null) return null;
    const node = propertiesChildren.find(child => child.localName === 'vMerge');
    const pending = propertiesChildren.filter(child => cellRevisionKinds.has(child.localName));
    const propertyHistory = propertiesChildren.some(child => child.localName === 'tcPrChange');
    layout.set(column + ':' + end, { cell, properties, node, mode, horizontal, pending, propertyHistory, start: column, end });
    column = end;
  }
  return layout;
}

function verticalMerges(row, ns, removedMarker) {
  const layout = cellLayout(row, ns);
  if (!layout) return null;
  const merges = new Map();
  for (const [column, cell] of layout) {
    if (cell.pending.some(marker => marker !== removedMarker)) return null;
    if (cell.mode) merges.set(column, cell);
  }
  return merges;
}

function removalPlan(row, table, ns, openField, removedMarker) {
  if (openField || !rowContentCanBeRemoved(row, ns)) {
    return { blockedReason: '此行含有受保护内容或跨行范围。' };
  }
  const elements = children(table);
  if (elements.some(child => child.namespaceURI !== ns || !tableChildren.has(child.localName))) {
    return { blockedReason: '此表含有独立于行的修订或范围。' };
  }
  const rows = elements.filter(element => element.localName === 'tr');
  if (rows.length === 1) {
    const wouldDiscardReview = elements.some(element => element !== row &&
      Array.from(element.getElementsByTagNameNS(ns, '*')).some(part =>
        part.localName.endsWith('Change') || inlineRevisionElements.has(part.localName)));
    if (wouldDiscardReview) return { blockedReason: '该表的属性仍有未决修订。' };
    if (table.parentNode.localName === 'tc' && (children(table.parentNode).at(-1)?.localName ?? '') !== 'p') {
      return { blockedReason: '移除这张嵌套表会改变单元格的段落结构。' };
    }
    return { remove: table, promote: [] };
  }
  const index = rows.indexOf(row);
  const after = rows[index + 1];
  if (!after?.getElementsByTagNameNS(ns, 'vMerge').length) return { remove: row, promote: [] };

  const next = verticalMerges(after, ns);
  const current = verticalMerges(row, ns, removedMarker);
  const prior = verticalMerges(rows[index - 1], ns);
  const blocked = { blockedReason: '此行下方的纵向合并无法安全重接。' };
  if (!next || !current || !prior) return blocked;
  const promote = [];
  for (const [columns, cell] of next) {
    if (cell.mode !== 'continue') continue;
    const above = current.get(columns);
    if (!above || (above.mode === 'continue' && !prior.has(columns))) return blocked;
    if (above.mode === 'restart') promote.push(cell.node);
  }
  return { remove: row, promote };
}

function tableRowRevision(node, body, ns, openField) {
  const properties = node.parentNode;
  const row = properties.parentNode;
  const table = row?.parentNode;
  if (properties.namespaceURI !== ns || properties.localName !== 'trPr' ||
      row?.namespaceURI !== ns || row.localName !== 'tr' || table?.namespaceURI !== ns || table.localName !== 'tbl' ||
      !ordinaryBodyContent(table, body, ns) || children(node).length ||
      Array.from(node.childNodes).some(child => child.nodeType === 3 && child.nodeValue.trim()) ||
      children(properties).filter(child => child.namespaceURI === ns && ['ins', 'del'].includes(child.localName)).length !== 1) return null;
  const inserted = node.localName === 'ins';
  return { kind: inserted ? 'rowIns' : 'rowDel', removalAction: inserted ? 'reject' : 'accept',
    ...removalPlan(row, table, ns, openField), text: Array.from(row.getElementsByTagNameNS(ns, 't')) };
}

function cellRevisionLocation(node, body, ns) {
  const properties = node.parentNode;
  const cell = properties.parentNode;
  const row = cell?.parentNode;
  const table = row?.parentNode;
  if (properties.namespaceURI !== ns || properties.localName !== 'tcPr' ||
      cell?.namespaceURI !== ns || cell.localName !== 'tc' || row?.namespaceURI !== ns || row.localName !== 'tr' ||
      table?.namespaceURI !== ns || table.localName !== 'tbl' || !ordinaryBodyContent(table, body, ns) ||
      children(node).length || Array.from(node.childNodes).some(child => child.nodeType === 3 && child.nodeValue.trim()) ||
      children(properties).filter(child => child.namespaceURI === ns && cellRevisionKinds.has(child.localName)).length !== 1) return null;
  return { cell, properties, row, table };
}

function nearbyCellLayouts({ table, row }, ns) {
  const elements = children(table);
  if (elements.some(child => child.namespaceURI !== ns || !tableChildren.has(child.localName))) return null;
  const rows = elements.filter(element => element.localName === 'tr');
  const index = rows.indexOf(row);
  const current = cellLayout(row, ns);
  const prior = cellLayout(rows[index - 1], ns);
  const next = cellLayout(rows[index + 1], ns);
  return current && prior && next ? { current, prior, next } : null;
}

function cellRemovalPlan(location, marker, ns, openField) {
  const { properties, cell, row, table } = location;
  if (openField || !rowContentCanBeRemoved(cell, ns)) return { blockedReason: '此单元格含有受保护内容或跨单元格范围。' };
  if (directWordChild(properties, ns, 'tcPrChange')) return { blockedReason: '此单元格仍有未决属性修订。' };
  const layouts = nearbyCellLayouts(location, ns);
  const remaining = cellLayout(row, ns, { omitted: cell });
  if (!layouts || !remaining) return { blockedReason: '无法确认移除单元格后的表格网格。' };
  if (!remaining.size) {
    const rowProperties = directWordChild(row, ns, 'trPr');
    if (rowProperties && children(rowProperties).some(part => part.namespaceURI === ns &&
       (inlineRevisionElements.has(part.localName) || part.localName.endsWith('Change')))) {
      return { blockedReason: '移除最后一个单元格会丢弃未决行修订。' };
    }
    return removalPlan(row, table, ns, openField, marker);
  }
  const { current, next } = layouts;
  const [removedRange, removed] = [...current].find(([, entry]) => entry.cell === cell);
  const blocked = { blockedReason: '移除会改变其它单元格的纵向合并或未决修订。' };
  for (const [range, entry] of remaining) {
    if (current.get(range)?.cell === entry.cell) continue;
    if (entry.mode === 'continue' || entry.propertyHistory ||
        entry.pending.some(mark => mark.localName === 'cellMerge')) return blocked;
  }
  const promote = [];
  for (const [range, below] of next) {
    if (below.end > removed.start && (below.propertyHistory ||
        below.pending.some(mark => mark.localName === 'cellMerge'))) return blocked;
    if (below.mode !== 'continue') continue;
    const old = current.get(range);
    const replacement = remaining.get(range);
    if (old?.cell === replacement?.cell) continue;
    if (range !== removedRange || !removed.mode || replacement?.mode || below.pending.length || below.propertyHistory) return blocked;
    promote.push(below.node);
  }
  return { remove: cell, promote };
}

function cellMergePlan(location, desired, ns, openField) {
  const layouts = nearbyCellLayouts(location, ns);
  const blocked = { blockedReason: '无法在保留相邻单元格和其它修订的同时调整纵向合并。' };
  if (!layouts || openField) return blocked;
  const { current, prior, next } = layouts;
  const [range, target] = [...current].find(([, entry]) => entry.cell === location.cell);
  const changes = [];
  if (target.propertyHistory && target.mode !== desired) return blocked;
  if (desired === 'continue') {
    const above = prior.get(range);
    if (!above || above.pending.length || above.propertyHistory) return blocked;
    if (!above.mode) changes.push({ cell: above, mode: 'restart' });
  }
  for (const [belowRange, below] of next) {
    if (below.start >= target.end || below.end <= target.start) continue;
    if (below.pending.some(mark => mark.localName === 'cellMerge') ||
        (below.propertyHistory && target.mode !== desired)) return blocked;
    if (below.mode !== 'continue') continue;
    if (range !== belowRange) return blocked;
    if (desired) continue;
    if (below.pending.length || below.propertyHistory) return blocked;
    changes.push({ cell: below, mode: 'restart' });
  }
  if (target.mode !== desired) changes.push({ cell: target, mode: desired });
  return { changes };
}

function tableCellRevision(node, body, ns, openField) {
  const location = cellRevisionLocation(node, body, ns);
  if (!location) return null;
  const kind = node.localName;
  const text = Array.from(location.cell.getElementsByTagNameNS(ns, 't'));
  if (kind !== 'cellMerge') {
    return { kind, removalAction: kind === 'cellIns' ? 'reject' : 'accept', text, ...cellRemovalPlan(location, node, ns, openField) };
  }
  const revised = node.getAttributeNS(ns, 'vMerge');
  const original = node.getAttributeNS(ns, 'vMergeOrig');
  if ((!revised && !original) || [revised, original].some(value => value && !['cont', 'rest'].includes(value))) return null;
  const property = directWordChild(location.properties, ns, 'vMerge');
  const current = property ? property.getAttributeNS(ns, 'val') || 'continue' : '';
  const mode = value => value === 'cont' ? 'continue' : '';
  return { kind, text, choices: {
    accept: cellMergePlan(location, revised ? mode(revised) : current, ns, openField),
    reject: cellMergePlan(location, mode(original), ns, openField),
  } };
}

function containsOtherRevision(properties, ns, omitted) {
  return children(properties).some(child => child !== omitted &&
    [child, ...child.getElementsByTagNameNS(ns, '*')].some(element => element.namespaceURI === ns &&
      (element.localName.endsWith('Change') || inlineRevisionElements.has(element.localName) ||
        /(?:Start|End)$/.test(element.localName) || protectedRowContent.has(element.localName))));
}

function propertyGeometry(properties, ns) {
  if (properties.localName === 'tblGrid') {
    const columns = children(properties).filter(child => child.namespaceURI === ns && child.localName === 'gridCol');
    return [columns.length];
  }
  if (properties.localName === 'trPr') {
    return ['gridBefore', 'gridAfter'].map(name => gridExtent(properties, ns, name, 0));
  }
  if (properties.localName === 'tcPr') {
    return [gridExtent(properties, ns, 'gridSpan', 1), mergeMode(properties, ns, 'hMerge'), mergeMode(properties, ns, 'vMerge')];
  }
  return [];
}

function sameGeometry(current, prior) {
  return !current.includes(null) && !prior.includes(null) && current.every((value, index) => value === prior[index]);
}

function pendingPropertyGeometry(properties, ns, omitted) {
  return children(properties).some(child => {
    if (child === omitted) return false;
    if (child.namespaceURI !== ns || inlineRevisionElements.has(child.localName)) return true;
    if (child.localName !== properties.localName + 'Change') return false;
    const [previous, ...extra] = children(child);
    if (!previous || extra.length || previous.namespaceURI !== ns || previous.localName !== properties.localName) return true;
    return !sameGeometry(propertyGeometry(properties, ns), propertyGeometry(previous, ns));
  });
}

function rowHasPendingGeometry(row, ns, omitted) {
  const properties = directWordChild(row, ns, 'trPr');
  if (properties && pendingPropertyGeometry(properties, ns, omitted)) return true;
  return children(row).some(cell => {
    if (cell.namespaceURI !== ns || cell.localName !== 'tc') return false;
    const cellProperties = directWordChild(cell, ns, 'tcPr');
    return cellProperties && pendingPropertyGeometry(cellProperties, ns, omitted);
  });
}

function mergeLinks(layout, above, aboveLinks) {
  const linked = new Map();
  let left;
  for (const [range, entry] of layout) {
    const vertical = entry.mode === 'continue' ? above?.get(range) : null;
    if (entry.mode === 'continue' && !vertical?.mode) return null;
    if (entry.horizontal === 'continue' && !left?.horizontal) return null;
    const verticalParent = vertical?.cell ?? null;
    const horizontalParent = entry.horizontal === 'continue' ? left.cell : null;
    const verticalRoot = verticalParent ? aboveLinks.get(verticalParent).verticalRoot ?? verticalParent : null;
    const horizontalRoot = horizontalParent ? linked.get(horizontalParent).horizontalRoot ?? horizontalParent : null;
    linked.set(entry.cell, { verticalParent, verticalRoot, horizontalParent, horizontalRoot });
    left = entry;
  }
  return linked;
}

function canRestoreTableGeometry({ table, row, owner, node, properties, previous }, ns) {
  const current = propertyGeometry(properties, ns);
  const prior = propertyGeometry(previous, ns);
  if (current.includes(null) || prior.includes(null)) return false;
  if (sameGeometry(current, prior)) return true;
  const elements = children(table);
  if (elements.some(child => child.namespaceURI !== ns || !tableChildren.has(child.localName))) return false;
  const rows = elements.filter(child => child.localName === 'tr');
  const position = rows.indexOf(row);
  const affected = new Set(position === -1 ? rows : rows.slice(Math.max(0, position - 1), position + 2));
  for (const entry of affected) {
    if (rowHasPendingGeometry(entry, ns, node)) return false;
  }

  const grid = directWordChild(table, ns, 'tblGrid');
  const columnCount = properties.localName === 'tblGrid' ? prior[0] : grid ? propertyGeometry(grid, ns)[0] : 0;
  let currentAbove, restoredAbove, actualLinksAbove, restoredLinksAbove;
  for (const currentRow of rows) {
    const actual = cellLayout(currentRow, ns, { allowHorizontal: true });
    const restored = currentRow === row ? cellLayout(currentRow, ns, { owner, historical: previous, allowHorizontal: true }) : actual;
    if (!actual?.size || !restored?.size) return false;
    if (affected.has(currentRow) && columnCount) {
      const rowProperties = currentRow === owner ? previous : directWordChild(currentRow, ns, 'trPr');
      const after = gridExtent(rowProperties, ns, 'gridAfter', 0);
      const end = [...restored.values()].at(-1).end;
      if (after === null || end + after > columnCount) return false;
    }
    const actualLinks = mergeLinks(actual, currentAbove, actualLinksAbove);
    const restoredLinks = mergeLinks(restored, restoredAbove, restoredLinksAbove);
    if (!actualLinks || !restoredLinks) return false;
    for (const [cell, restoredNeighbors] of restoredLinks) {
      const actualNeighbors = actualLinks.get(cell);
      if (cell !== owner && Object.entries(restoredNeighbors).some(([kind, neighbor]) => neighbor !== actualNeighbors[kind])) return false;
    }
    currentAbove = actual;
    restoredAbove = restored;
    actualLinksAbove = actualLinks;
    restoredLinksAbove = restoredLinks;
  }
  return true;
}

function tablePropertyRevision(node, body, ns) {
  const [propertyKind, ownerKind] = tablePropertyOwners.get(node.localName);
  const properties = node.parentNode;
  const owner = properties.parentNode;
  const row = ownerKind === 'tc' ? owner.parentNode : ownerKind === 'tr' ? owner : null;
  const table = row ? row.parentNode : owner;
  const [previous, ...extras] = children(node);
  if (properties.namespaceURI !== ns || properties.localName !== propertyKind ||
      owner.namespaceURI !== ns || owner.localName !== ownerKind ||
      (row && (row.namespaceURI !== ns || row.localName !== 'tr')) ||
      table.namespaceURI !== ns || table.localName !== 'tbl' || !ordinaryBodyContent(table, body, ns) ||
      children(owner).filter(child => child.namespaceURI === ns && child.localName === propertyKind).length !== 1 ||
      children(properties).filter(child => child.namespaceURI === ns && child.localName === node.localName).length !== 1 ||
      !previous || extras.length || previous.namespaceURI !== ns || previous.localName !== propertyKind) return null;
  const scopeAttributes = [properties, previous].every(element => Array.from(element.attributes).every(carriesScope));
  const supportedChildren = [children(properties), children(previous)].every(elements =>
    elements.every(element => element.namespaceURI === ns && (propertyKind !== 'tblGrid' || element.localName === 'gridCol' || element === node)));
  const revision = { node, properties, previous, owner, row, table };
  let blockedReason;
  if (!scopeAttributes || !supportedChildren || containsOtherRevision(properties, ns, node) || containsOtherRevision(previous, ns)) {
    blockedReason = '还原此属性会影响同一属性块中的其它修订或受保护内容。';
  } else if (!canRestoreTableGeometry(revision, ns)) {
    blockedReason = '还原此属性会改变其它单元格的合并关系或使表格网格不完整。';
  }
  const text = Array.from(owner.getElementsByTagNameNS(ns, 't'));
  return { ...revision, text, blockedReason };
}

function reviewableRevisions(body) {
  const ns = body.namespaceURI;
  const result = [];
  const fieldParagraphs = new WeakMap();
  let fieldDepth = 0;
  for (const node of body.getElementsByTagNameNS(ns, '*')) {
    if (node.localName === 'fldChar') {
      const type = node.getAttributeNS(ns, 'fldCharType');
      if (type === 'begin') fieldDepth++;
      if (type === 'end') fieldDepth = Math.max(0, fieldDepth - 1);
      continue;
    }
    const isFormatting = formattingOwners.has(node.localName);
    const isTableProperty = tablePropertyOwners.has(node.localName);
    const isTextOrRow = ['ins', 'del'].includes(node.localName);
    const isCell = cellRevisionKinds.has(node.localName);
    if (!isFormatting && !isTableProperty && !isTextOrRow && !isCell) continue;
    const attributes = Array.from(node.attributes);
    const scopes = attributes.filter(carriesScope);
    if (attributes.some(item => !carriesScope(item) && (item.namespaceURI !== ns ||
      (!revisionAttributes.has(item.localName) &&
        !(node.localName === 'cellMerge' && ['vMerge', 'vMergeOrig'].includes(item.localName)))))) continue;
    if (isCell) {
      const cell = tableCellRevision(node, body, ns, fieldDepth);
      if (cell) result.push({ node, ...cell });
      continue;
    }
    const row = isTextOrRow && tableRowRevision(node, body, ns, fieldDepth);
    if (row) {
      result.push({ node, ...row });
      continue;
    }
    if (fieldDepth) continue;
    if (isTableProperty) {
      const formatting = tablePropertyRevision(node, body, ns);
      if (formatting) result.push({ ...formatting, scopes });
      continue;
    }
    const formatting = isFormatting ? formattingRevision(node, ns) : null;
    if (isFormatting && !formatting) continue;
    const context = node.localName === 'pPrChange' ? formatting.owner : (formatting?.owner ?? node).parentNode;
    const paragraph = reviewParagraph(context, body, ns);
    if (!paragraph) continue;
    if (!fieldParagraphs.has(paragraph)) {
      fieldParagraphs.set(paragraph, paragraph.getElementsByTagNameNS(ns, 'instrText').length > 0 ||
        paragraph.getElementsByTagNameNS(ns, 'fldChar').length > 0);
    }
    if (fieldParagraphs.get(paragraph)) continue;
    const content = formatting ? { ...formatting, text: Array.from(formatting.owner.getElementsByTagNameNS(ns, 't')) } :
      reviewableRuns(node, ns);
    if (content) result.push({ node, scopes, ...content });
  }
  return result;
}

export function wordRevisionGroup(root, protectedParagraph) {
  const ns = root.namespaceURI;
  const revisions = reviewableRevisions(root);
  if (protectedParagraph) {
    const ancestors = new Set();
    for (let current = protectedParagraph; current && current !== root; current = current.parentNode) ancestors.add(current);
    for (const revision of revisions) {
      if (!revision.blockedReason && ancestors.has(revision.remove)) {
        revision.blockedReason = '此操作会移除批注线程所引用的段落。';
      }
    }
  }
  return {
    count: revisions.length,
    summaries(start, end, preceding = 0) {
      return revisions.slice(start, end).map(({ node, text, kind, removalAction, blockedReason, choices }, offset) => ({
        index: preceding + start + offset + 1, kind: kind ?? node.localName, author: (node.getAttributeNS(ns, 'author') ?? '').slice(0, 100),
        date: (node.getAttributeNS(ns, 'date') ?? '').slice(0, 48), excerpt: text.map(leaf => leaf.textContent).join('').slice(0, 240),
        ...(blockedReason && { blockedAction: removalAction ?? 'reject', blockedReason }),
        ...(choices && Object.values(choices).some(choice => choice.blockedReason) && {
          blockedActions: Object.keys(choices).filter(key => choices[key].blockedReason),
          blockedReason: Object.values(choices).find(choice => choice.blockedReason).blockedReason,
        }),
      }));
    },
    resolve(source, index, action) {
      if (!Number.isSafeInteger(index) || index < 1 || !['accept', 'reject'].includes(action)) throw new Error('请选择有效的 Word 修订。');
      const selected = revisions[index - 1];
      if (!selected) throw new Error('此 Word 修订无法安全处理。');
      return resolveRevision(source, selected, action);
    },
  };
}

export function listWordRevisions(body, page, pageSize = 36) {
  const group = wordRevisionGroup(body);
  const pages = Math.max(1, Math.ceil(group.count / pageSize));
  if (!Number.isSafeInteger(page) || page < 1 || page > pages) throw new Error('Word 修订页超出范围。');
  const start = (page - 1) * pageSize;
  return { page, pages, total: group.count, revisions: group.summaries(start, start + pageSize) };
}

function resolveFormatting(source, span, selected, action) {
  const { node, properties, previous, scopes } = selected;
  const region = span(node);
  if (action === 'accept') return source.slice(0, region.start) + source.slice(region.end);
  if (selected.blockedReason) throw new Error(selected.blockedReason);

  const current = span(properties);
  const prior = span(previous);
  const inherited = new Map();
  for (const scope of [...Array.from(properties.attributes).filter(carriesScope), ...scopes]) {
    if (!previous.hasAttributeNS(scope.namespaceURI, scope.localName)) inherited.set(scope.nodeName, scope.value);
  }
  const declarations = [...inherited].map(([name, value]) => ' ' + name + '="' + attribute(value) + '"').join('');
  const closing = prior.head - (prior.open[4] ? 2 : 1);
  const replacement = source.slice(prior.start, closing) + declarations + source.slice(closing, prior.end);
  return source.slice(0, current.start) + replacement + source.slice(current.end);
}

function mergePrefix(node) {
  const ns = node.namespaceURI;
  const known = node.prefix || node.lookupPrefix(ns);
  if (known && node.lookupNamespaceURI(known) === ns) return { prefix: known, declaration: '' };
  let prefix;
  let suffix = 0;
  do { prefix = 'rowMerge' + ++suffix; } while (node.lookupNamespaceURI(prefix) || node.hasAttributeNS(xmlnsNamespace, prefix));
  return { prefix, declaration: ' xmlns:' + prefix + '="' + ns + '"' };
}

function verticalMergePatch(node, span, mode) {
  const { start, head, open } = span(node);
  const ns = node.namespaceURI;
  const value = node.getAttributeNodeNS(ns, 'val');
  let attributes = open[2];
  if (value) {
    const match = [...attributes.matchAll(/\s+([^\s=]+)\s*=\s*(?:"[^"]*"|'[^']*')/g)].find(part => part[1] === value.nodeName);
    if (!match) throw unavailable();
    attributes = attributes.slice(0, match.index) + ' ' + value.nodeName + '="' + mode + '"' +
      attributes.slice(match.index + match[0].length);
  } else {
    const { prefix, declaration } = mergePrefix(node);
    attributes += declaration + ' ' + prefix + ':val="' + mode + '"';
  }
  return { start, end: head, replacement: '<' + node.nodeName + attributes + open[3] + open[4] + '>' };
}

function cellModePatch(span, { cell, properties, node }, mode) {
  if (node) return mode ? verticalMergePatch(node, span, mode) : { ...span(node), replacement: '' };
  const { prefix, declaration } = mergePrefix(properties ?? cell);
  const markup = '<' + prefix + ':vMerge' + declaration + ' ' + prefix + ':val="' + mode + '"/>';
  if (!properties) {
    const name = (cell.prefix ? cell.prefix + ':' : '') + 'tcPr';
    const position = span(cell).head;
    return { start: position, end: position, replacement: '<' + name + '>' + markup + '</' + name + '>' };
  }
  const { head, close, open } = span(properties);
  if (open[4]) {
    return { start: head - 2, end: head, replacement: '>' + markup + '</' + properties.nodeName + '>' };
  }
  const next = children(properties).find(child => child.namespaceURI !== cell.namespaceURI ||
    !beforeVerticalMerge.has(child.localName));
  const position = next ? span(next).start : close;
  return { start: position, end: position, replacement: markup };
}

export function resolveWordRevision(source, body, index, action) {
  return wordRevisionGroup(body).resolve(source, index, action);
}

function resolveRevision(source, selected, action) {
  const { node, runs, scopes } = selected;
  const span = elementRanges(source);
  if (selected.choices) {
    const choice = selected.choices[action];
    if (choice.blockedReason) throw new Error(choice.blockedReason);
    return applyPatches(source, [{ ...span(node), replacement: '' },
      ...choice.changes.map(change => cellModePatch(span, change.cell, change.mode))]);
  }
  if (selected.kind) {
    const remove = action === selected.removalAction;
    if (remove && selected.blockedReason) throw new Error(selected.blockedReason);
    const target = span(remove ? selected.remove : node);
    const patches = [{ ...target, replacement: '' }];
    if (remove) patches.push(...selected.promote.map(merge => verticalMergePatch(merge, span, 'restart')));
    return applyPatches(source, patches);
  }
  if (selected.previous) return resolveFormatting(source, span, selected, action);
  const location = span(node);
  const inserted = node.localName === 'ins';
  let replacement = '';
  if (inserted === (action === 'accept')) {
    let cursor = location.head;
    for (const run of runs) {
      const range = span(run);
      const inherited = scopes.filter(item => !run.hasAttributeNS(item.namespaceURI, item.localName))
        .map(item => ' ' + item.nodeName + '="' + attribute(item.value) + '"').join('');
      replacement += source.slice(cursor, range.head - 1) + inherited + '>';
      cursor = range.head;
      if (inserted) continue;
      for (const leaf of children(run).filter(item => item.localName === 'delText')) {
        const bounds = span(leaf);
        const name = (leaf.prefix ? leaf.prefix + ':' : '') + 't';
        replacement += source.slice(cursor, bounds.start) + '<' + name + bounds.open[2] + bounds.open[3] + '>' +
          source.slice(bounds.head, bounds.close) + '</' + name + '>';
        cursor = bounds.end;
      }
    }
    replacement += source.slice(cursor, location.close);
  }
  return source.slice(0, location.start) + replacement + source.slice(location.end);
}

