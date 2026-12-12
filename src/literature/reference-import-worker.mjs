import { parentPort, workerData } from 'node:worker_threads';
import { plugins } from '@citation-js/core';
import '@citation-js/plugin-bibtex';
import '@citation-js/plugin-ris';
import { normalizePaper } from './records.mjs';

const citationFields = {
  volume: 'volume', issue: 'issue', number: 'number', page: 'page', publisher: 'publisher', 'publisher-place': 'place',
  'collection-title': 'series', ISBN: 'isbn', ISSN: 'issn', edition: 'edition', genre: 'genre',
  'event-title': 'event',
};

function citationNames(names) {
  return (names ?? []).slice(0, 20).map(name => {
    const parts = ['given', 'family', 'suffix', 'literal', 'dropping-particle', 'non-dropping-particle'];
    return Object.fromEntries(parts.filter(part => typeof name[part] === 'string' && name[part])
      .map(part => [part, name[part].slice(0, 120)]));
  });
}

function readRis(source) {
  const records = [];
  let record;
  let tag;
  for (const line of source.split('\n')) {
    if (!line.trim()) continue;
    const field = /^\s*([A-Z][A-Z0-9])[ \t]+-[ \t]?(.*)$/.exec(line);
    if (field?.[1] === 'TY' && !record && field[2].trim()) {
      record = { TY: field[2].trim() };
      tag = null;
    } else if (field?.[1] === 'ER' && record && !field[2].trim()) {
      records.push(record);
      record = null;
      if (records.length > 500) break;
    } else if (record && field && !['TY', 'ER'].includes(field[1])) {
      tag = field[1];
      if (!Object.hasOwn(record, tag)) record[tag] = field[2].trim();
      else if (Array.isArray(record[tag])) record[tag].push(field[2].trim());
      else record[tag] = [record[tag], field[2].trim()];
    } else if (record && !field && tag && /^[ \t]/.test(line)) {
      if (Array.isArray(record[tag])) record[tag][record[tag].length - 1] += ' ' + line.trim();
      else record[tag] += ' ' + line.trim();
    } else throw new Error('RIS record structure');
  }
  if (record) throw new Error('RIS record missing ER');
  return records;
}

function readRecord(entry, format) {
  const doi = String(entry.DOI || '').trim().replace(/^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i, '');
  const authors = (entry.author ?? entry.editor ?? []).map(name => name.literal || [name.given, name.family].filter(Boolean).join(' '));
  const paper = normalizePaper({
    title: typeof entry.title === 'string' ? entry.title.trim().slice(0, 500) : '',
    doi, pmid: entry.PMID, pmcid: entry.PMCID, url: entry.URL, authors,
    venue: entry['container-title'] ?? entry.publisher, year: entry.issued?.['date-parts']?.[0]?.[0],
    abstract: entry.abstract, source: format === 'bib' ? 'BibTeX' : 'RIS',
    citationKey: format === 'bib' ? (entry['citation-key'] ?? entry.id) : undefined,
  }, { catalog: true });
  const fields = Object.entries(citationFields).map(([csl, key]) => [key, entry[csl]])
    .filter(([, value]) => typeof value === 'string' || typeof value === 'number');
  paper.citation = Object.fromEntries(fields.map(([key, value]) => [key, String(value).trim().slice(0, 450)]));
  paper.citation.type = typeof entry.type === 'string' ? entry.type.slice(0, 50) : '';
  paper.citation.container = typeof entry['container-title'] === 'string' ? entry['container-title'].slice(0, 200) : '';
  paper.citation.authors = citationNames(entry.author);
  paper.citation.editors = citationNames(entry.editor);
  return paper;
}

try {
  const { data, format } = workerData;
  const source = new TextDecoder('utf-8', { fatal: true }).decode(data).replace(/\r\n?/g, '\n');
  const entries = format === 'bib'
    ? plugins.input.chain(source, { generateGraph: false, forceType: '@biblatex/text' })
    : plugins.input.chain(readRis(source), { generateGraph: false });
  if (!entries.length || entries.length > 500) throw new Error('文件须包含 1 至 500 条文献记录。');
  const records = [];
  const rejected = [];
  for (const [index, entry] of entries.entries()) {
    try { records.push(readRecord(entry, format)); }
    catch (error) { rejected.push({ row: index + 1, reason: error.message }); }
  }
  parentPort.postMessage({ records, rejected });
} catch (error) {
  const message = error.message === '文件须包含 1 至 500 条文献记录。' ? error.message : '无法解析文献文件。请检查格式和 UTF-8 编码。';
  parentPort.postMessage({ error: message });
}
