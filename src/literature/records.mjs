import { createHash } from 'node:crypto';
import { requireText } from '../shared/validation.mjs';

export function doiIdentifier(value) {
  const input = String(value ?? '').trim();
  const path = /^https?:\/\/(?:dx\.)?doi\.org\/([^?#]+)/i.exec(input)?.[1];
  let doi = input;
  if (path) {
    try { doi = decodeURIComponent(path); }
    catch { return ''; }
  }
  return doi.length <= 250 && /^10\.\d{4,9}\/\S+$/u.test(doi) ? doi : '';
}

export async function findPapers(query, signal, fetcher = fetch) {
  const search = requireText(query, '检索词', 250);
  const doi = doiIdentifier(search);
  const exact = Boolean(doi);
  const url = new URL('https://api.crossref.org/works');
  if (exact) url.pathname += '/' + encodeURIComponent(doi);
  else {
    url.searchParams.set('query.bibliographic', search);
    url.searchParams.set('rows', '12');
    url.searchParams.set('select', 'DOI,title,author,issued,container-title,abstract,type');
  }
  let response;
  try {
    response = await fetcher(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'YanluResearchWorkbench/1.0 (local desktop)' },
      signal: AbortSignal.any([AbortSignal.timeout(18_000), ...(signal ? [signal] : [])]),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error('连接 Crossref 失败，请检查网络后重试。');
  }
  if (exact && response.status === 404) return [];
  if (!response.ok) throw new Error(`Crossref 检索失败（HTTP ${response.status}）。`);
  const { message } = await response.json();
  const records = exact && message ? [message] : message?.items ?? [];
  return records.filter(item => item.DOI && item.title?.[0]).map(item => ({
    doi: item.DOI.toLowerCase().slice(0, 250),
    title: item.title[0].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500),
    authors: (item.author ?? []).slice(0, 20).map(author => [author.given, author.family].filter(Boolean).join(' ')),
    year: item.issued?.['date-parts']?.[0]?.[0] ?? '',
    venue: item['container-title']?.[0]?.slice(0, 200) ?? '',
    abstract: (item.abstract ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 3500),
  }));
}

export function arxivIdentifier(value) {
  const raw = String(value ?? '').trim().replace(/^(?:arxiv:\s*|https?:\/\/(?:www\.|export\.)?arxiv\.org\/abs\/)/i, '');
  return /^(?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]{0,25}\/\d{7})(?:v[1-9]\d{0,7})?$/i.test(raw) ? raw.toLowerCase() : '';
}

export function wosIdentifier(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  return /^WOS:[A-Z0-9]{15}$/i.test(raw) ? raw.toUpperCase() : '';
}

export function embaseIdentifier(value) {
  const raw = String(value ?? '').trim().replace(/^embase:\s*/i, '');
  return /^L?\d{1,16}$/i.test(raw) ? raw.toUpperCase() : '';
}

export function normalizePaper(paper, { catalog = false } = {}) {
  const doiInput = String(paper?.doi ?? '').trim();
  const doi = doiIdentifier(doiInput).toLowerCase();
  const pmid = /^\d{1,12}$/.test(paper?.pmid ?? '') ? String(paper.pmid) : '';
  const pmcid = /^PMC\d{1,12}$/i.test(paper?.pmcid ?? '') ? String(paper.pmcid).toUpperCase() : '';
  const nctId = /^NCT\d{8}$/i.test(paper?.nctId ?? '') ? String(paper.nctId).toUpperCase() : '';
  const arxivId = arxivIdentifier(paper?.arxivId);
  const wosId = wosIdentifier(paper?.wosId);
  const embaseId = embaseIdentifier(paper?.embaseId);
  const embaseAccession = embaseIdentifier(paper?.embaseAccession);
  const embaseRecord = embaseId || embaseAccession;
  if (doiInput && !doi) throw new Error('DOI 格式无效。');
  const id = doi || (pmid && 'pmid:' + pmid) || (pmcid && 'pmc:' + pmcid) || (nctId && 'nct:' + nctId) ||
    (arxivId && 'arxiv:' + arxivId.replace(/v\d+$/, '')) || wosId || (embaseRecord && 'embase:' + embaseRecord);
  if (!id && !catalog) throw new Error('文献须包含可核对的 DOI、PMID、PMCID、NCT、arXiv、Web of Science 或 Embase 编号。');
  const record = {
    id, doi, pmid, pmcid, nctId,
    ...(arxivId && { arxivId }),
    ...(wosId && { wosId }),
    ...(embaseId && { embaseId }),
    ...(embaseAccession && { embaseAccession }),
    source: typeof paper.source === 'string' ? paper.source.slice(0, 80) : '',
    title: requireText(paper.title, '标题', 500),
    authors: Array.isArray(paper.authors) ? paper.authors.filter(x => typeof x === 'string').slice(0, 20).map(x => x.slice(0, 120)) : [],
    venue: String(paper.venue ?? '').slice(0, 200),
    year: /^\d{4}$/.test(paper.year) ? Number(paper.year) : '',
    abstract: String(paper.abstract ?? '').slice(0, 3500),
  };
  if ((wosId || embaseRecord) && paper.citation) {
    const { type } = paper.citation;
    const fields = ['volume', 'issue', 'page', 'isbn', 'issn'];
    record.citation = { type: bibTypes.has(type) ? type : 'misc', container: record.venue };
    for (const field of fields) {
      const value = paper.citation[field];
      if (typeof value === 'string' && value.trim()) record.citation[field] = value.trim().slice(0, 160);
    }
  }
  if (catalog) {
    if (!id) {
      const fields = [record.title, record.year, record.venue, ...record.authors];
      record.id = 'ref:' + createHash('sha256').update(JSON.stringify(fields.map(value =>
        String(value).normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()))).digest('hex');
    }
    if (/^[A-Za-z0-9][A-Za-z0-9_:.+-]{0,119}$/.test(paper.citationKey ?? '')) record.citationKey = paper.citationKey;
    if (typeof paper.url === 'string' && paper.url.length <= 1500) {
      const url = URL.parse(paper.url);
      if (url && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) record.url = url.href;
    }
  }
  return record;
}

export function paperLink(paper) {
  if (paper.doi) return 'https://doi.org/' + encodeURIComponent(paper.doi).replaceAll('%2F', '/');
  if (paper.pmid) return 'https://pubmed.ncbi.nlm.nih.gov/' + paper.pmid + '/';
  if (paper.pmcid) return 'https://europepmc.org/articles/' + paper.pmcid;
  if (paper.nctId) return 'https://clinicaltrials.gov/study/' + paper.nctId;
  if (paper.arxivId) return 'https://arxiv.org/abs/' + paper.arxivId;
  const wosId = wosIdentifier(paper.wosId);
  if (wosId) return 'https://www.webofscience.com/wos/woscc/full-record/' + wosId;
  const embaseId = embaseIdentifier(paper.embaseId);
  if (embaseId.startsWith('L')) return 'https://www.embase.com/records?subaction=viewrecord&id=' + embaseId;
  return paper.url || '';
}

function texEscape(value) {
  const escapes = { '\\': '\\textbackslash{}', '{': '\\{', '}': '\\}', '%': '\\%', '$': '\\$', '&': '\\&',
    '#': '\\#', '_': '\\_', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}' };
  return String(value).replace(/[\\{}%$&#_~^]/g, char => escapes[char]).replace(/[\r\n]+/g, ' ');
}

function citationField(value, key) {
  if (key === 'url') {
    const url = URL.parse(value);
    if (url && ['http:', 'https:'].includes(url.protocol)) return url.href.replace(/[{}\\]/g, encodeURIComponent);
  }
  return texEscape(value);
}

const bibTypes = new Map([
  ['article-journal', 'article'], ['article-magazine', 'article'], ['article-newspaper', 'article'],
  ['book', 'book'], ['chapter', 'incollection'], ['paper-conference', 'inproceedings'],
  ['report', 'techreport'], ['manuscript', 'unpublished'],
]);

function publicationFields(paper) {
  if (!paper.citation) return { type: 'misc', fields: [['journal', paper.venue]] };
  const citation = paper.citation;
  const type = citation.type === 'thesis'
    ? (/master/i.test(citation.genre || '') ? 'mastersthesis' : 'phdthesis')
    : bibTypes.get(citation.type) ?? 'misc';
  const container = ['incollection', 'inproceedings'].includes(type) ? 'booktitle' : 'journal';
  const publisher = ({ techreport: 'institution', phdthesis: 'school', mastersthesis: 'school' })[type] ?? 'publisher';
  const pages = citation.page?.replace(/(\d)\s*[-–—]+\s*(?=\d)/g, '$1--');
  return { type, fields: [
    [container, citation.container || (type === 'inproceedings' ? citation.event : '')], [publisher, citation.publisher],
    ['volume', citation.volume], ['number', citation.issue || citation.number], ['pages', pages], ['edition', citation.edition],
    ['address', citation.place], ['series', citation.series], ['isbn', citation.isbn], ['issn', citation.issn],
    ['type', citation.genre], ['abstract', paper.abstract],
  ] };
}

function bibNames(names) {
  return names?.map(name => {
    if (name.literal) return '{' + texEscape(name.literal) + '}';
    const family = [name['non-dropping-particle'], name.family].filter(Boolean).join(' ');
    const given = [name.given, name['dropping-particle']].filter(Boolean).join(' ');
    return texEscape([family, name.suffix, given].filter(Boolean).join(', '));
  }).filter(Boolean).join(' and ') ?? '';
}

export function bibliography(papers) {
  const reserved = new Set(papers.map(paper => paper.citationKey).filter(Boolean));
  const used = new Set();
  return papers.map((paper, index) => {
    const { type, fields: publication } = publicationFields(paper);
    const fields = [
      ['title', paper.title], ...publication,
      ['year', paper.year], ['doi', paper.doi], ['url', paper.url || (paper.doi ? '' : paperLink(paper))],
      ['eprint', paper.arxivId], ['archivePrefix', paper.arxivId && 'arXiv'],
      ['note', !paper.doi && !paper.pmid && !paper.embaseId && paper.embaseAccession && 'Embase ' + paper.embaseAccession],
    ];
    const lines = fields.filter(([, value]) => value).map(([key, value]) => `  ${key} = {${citationField(value, key)}}`);
    const authors = paper.citation?.authors ? bibNames(paper.citation.authors) : texEscape(paper.authors.join(' and '));
    const editors = bibNames(paper.citation?.editors);
    if (authors) lines.push(`  author = {${authors}}`);
    if (editors) lines.push(`  editor = {${editors}}`);
    const base = paper.citationKey || `paper${index + 1}`;
    let label = base;
    for (let suffix = 2; used.has(label) || (reserved.has(label) && label !== paper.citationKey); suffix++) label = `${base}-${suffix}`;
    used.add(label);
    return `@${type}{${label},\n${lines.join(',\n')}\n}`;
  }).join('\n\n') + '\n';
}
