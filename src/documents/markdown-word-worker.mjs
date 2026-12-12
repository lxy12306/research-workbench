import { parentPort, workerData } from 'node:worker_threads';
import { DOMParser } from '@xmldom/xmldom';
import { AlignmentType, Bookmark, BorderStyle, BuilderElement, Document, ExternalHyperlink, HeadingLevel, ImageRun,
  InternalHyperlink, LevelFormat, Math as WordMath, MathFraction, MathRadical, MathRun, MathSubScript, MathSubSuperScript,
  MathSuperScript, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } from 'docx';

const heading = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6];
const elements = node => Array.from(node.childNodes).filter(child => child.nodeType === 1);
const inlineStyles = {
  strong: { bold: true }, em: { italics: true }, s: { strike: true }, code: { font: 'Consolas' },
};
const blockTags = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'blockquote', 'table', 'pre', 'hr', 'ul', 'ol', 'div']);

const mathElement = (name, children) => new BuilderElement({ name: 'm:' + name, children });
const mathValue = (name, value) => new BuilderElement({ name: 'm:' + name,
  attributes: value === undefined ? undefined : { value: { key: 'm:val', value } },
});

function mathMatrix(node) {
  if (['rowlines', 'columnlines'].some(name => node.hasAttribute(name))) throw new Error('Unsupported matrix rules');
  const rows = elements(node).map(row => {
    const cells = elements(row).filter(cell => !['mtr-glue', 'mml-eqn-num'].includes(cell.getAttribute('class')));
    if (row.localName !== 'mtr' || cells.some(cell => cell.localName !== 'mtd' ||
      cell.hasAttribute('rowspan') || cell.hasAttribute('columnspan'))) throw new Error('Unsupported matrix rows');
    return cells;
  });
  const width = Math.max(0, ...rows.map(row => row.length));
  if (!width || width > 64 || width * rows.length > 4096) throw new Error('Unsupported matrix size');

  const alignment = (node.getAttribute('columnalign') || 'center').trim().split(/\s+/);
  const columns = Array.from({ length: width }, (_, index) => {
    const justify = alignment[Math.min(index, alignment.length - 1)];
    return mathElement('mc', [mathElement('mcPr', [
      mathValue('count', 1), mathValue('mcJc', justify === 'left' || justify === 'right' ? justify : 'center'),
    ])]);
  });
  const properties = mathElement('mPr', [mathValue('plcHide'), mathElement('mcs', columns)]);
  return mathElement('m', [properties, ...rows.map(row => mathElement('mr',
    Array.from({ length: width }, (_, index) =>
      mathElement('e', row[index] ? elements(row[index]).flatMap(mathPieces) : []))))]);
}

function fencedMatrix(children) {
  const fence = node => node?.localName === 'mo' && node.getAttribute('fence') === 'true';
  const opening = fence(children[0]) ? children[0] : undefined;
  const closing = fence(children.at(-1)) ? children.at(-1) : undefined;
  if (!opening && !closing) return null;
  const body = children.slice(opening ? 1 : 0, closing ? -1 : undefined);
  if (body.length !== 1 || body[0].localName !== 'mtable') return null;
  const character = node => node?.textContent.trim().replaceAll('∣', '|').replaceAll('∥', '‖') || undefined;
  return mathElement('d', [mathElement('dPr', [
    mathValue('begChr', character(opening)), mathValue('endChr', character(closing)),
  ]), mathElement('e', [mathMatrix(body[0])])]);
}

function mathPieces(node) {
  const children = elements(node);
  const [base, second, third] = children;
  const tag = node.localName;
  if (tag === 'annotation') return [];
  if (tag === 'mrow') {
    const fenced = fencedMatrix(children);
    if (fenced) return [fenced];
  }
  if (['math', 'semantics', 'mrow', 'mstyle'].includes(tag)) return children.flatMap(mathPieces);
  if (['mi', 'mn', 'mo'].includes(tag)) return [new MathRun(node.textContent)];
  if (tag === 'mtext') return [new MathRun({ text: node.textContent, normalText: true })];
  if (tag === 'mtable') return [mathMatrix(node)];
  if (tag === 'mfrac') return [new MathFraction({ numerator: mathPieces(base), denominator: mathPieces(second),
    ...(node.getAttribute('linethickness') === '0px' && { type: 'noBar' }),
  })];
  if (tag === 'msqrt') return [new MathRadical({ children: children.flatMap(mathPieces) })];
  if (tag === 'mroot') return [new MathRadical({ children: mathPieces(base), degree: mathPieces(second) })];
  if (tag === 'msup') return [new MathSuperScript({ children: mathPieces(base), superScript: mathPieces(second) })];
  if (tag === 'msub') return [new MathSubScript({ children: mathPieces(base), subScript: mathPieces(second) })];
  if (tag === 'msubsup') return [new MathSubSuperScript({ children: mathPieces(base), subScript: mathPieces(second),
    superScript: mathPieces(third) })];
  if (tag === 'mspace') return [new MathRun(' ')];
  throw new Error('Unsupported MathML element');
}

function wordMath(node) {
  const source = node.getElementsByTagName('annotation')[0]?.textContent ?? node.textContent;
  try {
    // The MathML rendering omits explicit TeX tags and per-row spacing adjustments.
    if (/\\tag\*?\s*\{|\\\\\s*\[\s*[+-]?(?:\d|\.\d)/.test(source)) return new TextRun({ text: source, font: 'Consolas' });
    return new WordMath({ children: mathPieces(node) });
  }
  catch {
    return new TextRun({ text: source, font: 'Consolas' });
  }
}

function pictureSize(data, mime) {
  if (mime === 'png' && data.length >= 24) return [data.readUInt32BE(16), data.readUInt32BE(20)];
  if (mime !== 'jpeg') return [];
  let next = 2;
  while (next + 4 < data.length && data[next] === 0xff) {
    const marker = data[++next];
    if (marker === 0xff) continue;
    if (marker === 0xda || marker === 0xd9) break;
    const length = data.readUInt16BE(next + 1);
    if (length < 2 || next + length + 1 > data.length) break;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) && length >= 7) {
      return [data.readUInt16BE(next + 6), data.readUInt16BE(next + 4)];
    }
    next += length + 1;
  }
  return [];
}

function picture(node) {
  const alt = node.getAttribute('alt') || '项目图片';
  const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(node.getAttribute('src') || '');
  if (!match) return new TextRun(alt);
  const [, mime, encoded] = match;
  const data = Buffer.from(encoded, 'base64');
  const [width, height] = pictureSize(data, mime);
  if (!width || !height || width * height > 65_000_000) return new TextRun(alt);
  const scale = Math.min(1, 600 / width, 805 / height);
  return new ImageRun({ data, type: mime === 'jpeg' ? 'jpg' : 'png',
    transformation: { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) },
    altText: { name: alt, description: alt, title: alt } });
}

function wordDocument(root, name) {
  const numbering = [];
  const anchors = new Map(Array.from(root.getElementsByTagName('*')).filter(node => node.hasAttribute('id'))
    .map((node, index) => [node.getAttribute('id'), 'section_' + (index + 1)]));

  function inline(nodes, style = {}) {
    return Array.from(nodes).flatMap(node => {
      if (node.nodeType === 3) return new TextRun({ ...style, text: node.data.replace(/\r?\n/g, ' ') });
      if (node.nodeType !== 1) return [];
      const tag = node.localName;
      if (tag === 'img') return picture(node);
      if (tag === 'math') return wordMath(node);
      if (tag === 'br') return new TextRun({ break: 1 });
      if (tag === 'a') {
        const href = node.getAttribute('href') || '';
        let anchor;
        if (href.startsWith('#')) {
          try { anchor = anchors.get(decodeURIComponent(href.slice(1)).normalize('NFC')); }
          catch { /* malformed anchor */ }
        }
        if (anchor || /^https?:\/\//i.test(href)) {
          const children = inline(node.childNodes, { ...style, style: 'Hyperlink' });
          return anchor ? new InternalHyperlink({ anchor, children }) : new ExternalHyperlink({ link: href, children });
        }
      }
      return inline(node.childNodes, inlineStyles[tag] ? { ...style, ...inlineStyles[tag] } : style);
    });
  }

  function table(node) {
    const rows = elements(node).flatMap(section => elements(section).map(row => new TableRow({
      tableHeader: section.localName === 'thead', cantSplit: true,
      children: elements(row).map(cell => new TableCell({ children: [new Paragraph({
        children: inline(cell.childNodes, cell.localName === 'th' ? { bold: true } : {}),
        spacing: { before: 65, after: 65 },
      })] })),
    })));
    return new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE },
      margins: { left: 90, right: 90 }, borders: { insideHorizontal: { style: BorderStyle.SINGLE, color: 'BBC6CE', size: 4 } } });
  }

  function blocks(parent, depth = 0, item) {
    const output = [];
    let pending = [];
    function paragraph(options) {
      if (!item?.numbering) return new Paragraph({ indent: { left: depth * 360 }, ...options });
      const { numbering } = item;
      item.numbering = null;
      return new Paragraph({ spacing: { after: 65 }, ...options, numbering });
    }
    function flush() {
      if (pending.some(node => node.nodeType === 1 || (node.nodeType === 3 && node.data.trim()))) {
        output.push(paragraph({ children: inline(pending) }));
      }
      pending = [];
    }
    for (const node of Array.from(parent.childNodes)) {
      const tag = node.localName;
      if (node.nodeType !== 1 || !blockTags.has(tag)) {
        pending.push(node);
        continue;
      }
      flush();
      if (/^h[1-6]$/.test(tag)) {
        const children = inline(node.childNodes);
        const id = anchors.get(node.getAttribute('id'));
        output.push(paragraph({ heading: heading[Number(tag[1]) - 1], keepNext: true,
          children: id ? [new Bookmark({ id, children })] : children }));
      } else if (tag === 'p') output.push(paragraph({ children: inline(node.childNodes) }));
      else if (tag === 'div') output.push(paragraph({ alignment: AlignmentType.CENTER, children: inline(node.childNodes) }));
      else if (tag === 'blockquote') output.push(...blocks(node, depth + 1, item));
      else if (tag === 'pre') {
        for (const text of node.textContent.trimEnd().split('\n')) {
          output.push(paragraph({ spacing: { after: 0 }, children: [new TextRun({ text, font: 'Consolas', size: 19 })] }));
        }
      } else if (tag === 'hr') {
        output.push(paragraph({ border: { bottom: { style: BorderStyle.SINGLE, color: 'BBC6CE', size: 4 } } }));
      } else {
        if (item?.numbering) output.push(paragraph({}));
        if (tag === 'table') output.push(table(node));
        else output.push(...list(node, depth));
      }
    }
    flush();
    return output;
  }

  function list(node, depth) {
    const ordered = node.localName === 'ol';
    const reference = 'list_' + (numbering.length + 1);
    const start = Number(node.getAttribute('start') || 1);
    const left = (depth + 1) * 360;
    numbering.push({ reference, levels: [{ level: 0, alignment: AlignmentType.LEFT,
      format: ordered ? LevelFormat.DECIMAL : LevelFormat.BULLET, start, text: ordered ? '%1.' : '•',
      style: { paragraph: { indent: { left, hanging: 235 } } },
    }] });
    return elements(node).flatMap(node => {
      const children = blocks(node, depth + 1, { numbering: { reference, level: 0 } });
      return children.length ? children : new Paragraph({ numbering: { reference, level: 0 } });
    });
  }

  const content = blocks(root);
  return new Document({ title: name, numbering: { config: numbering },
    styles: { default: { document: { run: { font: { ascii: 'Calibri', hAnsi: 'Calibri', eastAsia: 'Microsoft YaHei' }, size: 22 },
      paragraph: { spacing: { after: 140 } } } } },
    sections: [{ children: content.length ? content : [new Paragraph('')] }] });
}

try {
  const { data, name } = workerData;
  const html = Buffer.from(data).toString('utf8').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '');
  const document = new DOMParser().parseFromString('<main>' + html + '</main>', 'application/xml');
  const output = await Packer.toBuffer(wordDocument(document.documentElement, name));
  if (output.length > 24 * 1024 * 1024) throw new Error('生成的 Word 文档超过 24 MB。');
  parentPort.postMessage({ data: new Uint8Array(output) });
} catch {
  parentPort.postMessage({ error: '无法从该 Markdown 生成 Word 文档。' });
}
