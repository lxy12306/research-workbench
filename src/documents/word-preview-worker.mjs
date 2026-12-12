import mammoth from 'mammoth';
import sanitizeHtml from 'sanitize-html';
import { parentPort, workerData } from 'node:worker_threads';
import { readOfficeArchive } from './office-archive.mjs';

const keep = name => /^(?:\[Content_Types\]\.xml|_rels\/\.rels|word\/[A-Za-z0-9_./-]+\.(?:xml|rels)|word\/media\/[A-Za-z0-9_.-]+\.(?:png|jpe?g))$/i.test(name);
const externalLink = value => /^https?:\/\//i.test(value ?? '');

try {
  const { data, mode, limit } = workerData;
  const input = { buffer: readOfficeArchive(data, keep) };
  if (mode === 'text') {
    const result = await mammoth.extractRawText(input);
    parentPort.postMessage({ text: result.value.slice(0, limit) });
  } else {
    let imageBytes = 0;
    const result = await mammoth.convertToHtml(input, {
      externalFileAccess: false, includeEmbeddedStyleMap: false, idPrefix: 'word-',
      convertImage: mammoth.images.imgElement(async image => {
        const signature = ({ 'image/png': '89504e470d0a1a0a', 'image/jpeg': 'ffd8ff' })[image.contentType];
        if (!signature) return {};
        const bytes = await image.readAsBuffer();
        if (imageBytes + bytes.length > 2_000_000 || !bytes.subarray(0, 8).toString('hex').startsWith(signature)) return {};
        imageBytes += bytes.length;
        return { src: 'data:' + image.contentType + ';base64,' + bytes.toString('base64') };
      }),
    });
    if (result.value.length > 3_500_000) throw new Error('Word 预览超过容量上限，可下载原文件打开。');
    const html = sanitizeHtml(result.value, {
      allowedTags: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'div', 'br', 'hr', 'ol', 'ul', 'li', 'blockquote', 'a', 'img',
        'table', 'tbody', 'thead', 'tr', 'td', 'th', 'strong', 'em', 'b', 'i', 'u', 's', 'sub', 'sup', 'span', 'pre', 'code'],
      allowedAttributes: { '*': ['id'], a: ['href', 'target', 'rel'], img: ['src', 'alt', 'loading'], table: [], td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan'] },
      allowedSchemes: ['https', 'http'], allowedSchemesByTag: { img: ['data'] }, allowProtocolRelative: false,
      transformTags: {
        a: (_tag, attrs) => {
          if (externalLink(attrs.href)) return { tagName: 'a', attribs: { ...attrs, target: '_blank', rel: 'noopener noreferrer' } };
          return { tagName: 'a', attribs: attrs.href?.startsWith('#') ? attrs : attrs.id ? { id: attrs.id } : {} };
        },
        img: (_tag, attrs) => ({ tagName: 'img', attribs: { ...attrs, loading: 'lazy' } }),
      },
      exclusiveFilter: frame => frame.tag === 'img' && !/^data:image\/(?:png|jpeg);base64,/.test(frame.attribs.src ?? ''),
    });
    parentPort.postMessage({ html });
  }
} catch (error) {
  parentPort.postMessage({ error: /[\u4e00-\u9fff]/u.test(error.message) ? error.message : '无法读取此 Word 文档。' });
}
