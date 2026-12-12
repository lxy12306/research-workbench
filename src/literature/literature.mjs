import { setTimeout as delay } from 'node:timers/promises';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { arxivIdentifier, doiIdentifier, embaseIdentifier, findPapers, normalizePaper, wosIdentifier } from './records.mjs';
import { FILE_LIMIT, requireText } from '../shared/validation.mjs';

const pmc = 'https://www.ebi.ac.uk/europepmc/webservices/rest/';
const pmcOai = 'https://pmc.ncbi.nlm.nih.gov/api/oai/v1/mh/';
const oaiNamespace = 'http://www.openarchives.org/OAI/2.0/';
const ncbi = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/';
let pmcOaiQueue = Promise.resolve();
let pmcOaiStarted = 0;
const names = {
  crossref: 'Crossref', pubmed: 'PubMed', europepmc: 'Europe PMC', trials: 'ClinicalTrials.gov',
  arxiv: 'arXiv', biorxiv: 'bioRxiv（Europe PMC）', wos: 'Web of Science', embase: 'Embase',
};

function text(value) {
  return String(value ?? '').replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/\s+/g, ' ').trim();
}

function urlWith(base, path, values) {
  const url = new URL(path, base);
  url.search = new URLSearchParams(values);
  return url;
}

async function providerRequest(url, source, signal, fetcher, { headers, redirect, allowNotFound } = {}) {
  let response;
  try {
    response = await fetcher(url, {
      signal: AbortSignal.any([AbortSignal.timeout(18_000), ...(signal ? [signal] : [])]),
      headers: { 'User-Agent': 'YanluResearchWorkbench/1.0 (local desktop)', ...headers }, redirect,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`${source} 暂时不可达。`);
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (allowNotFound && response.status === 404) return null;
    throw Object.assign(new Error(`${source} 返回 HTTP ${response.status}。`), { status: response.status });
  }
  return response;
}

async function europe(query, signal, fetcher, { publisher } = {}) {
  const url = urlWith(pmc, 'search', { query, resultType: 'core', pageSize: '12', format: 'json' });
  const { resultList } = await (await providerRequest(url, publisher ? names.biorxiv : names.europepmc, signal, fetcher)).json();
  const rows = resultList?.result ?? [];
  return (publisher ? rows.filter(row => row.source === 'PPR' && row.bookOrReportDetails?.publisher === publisher) : rows).map(row => ({
    doi: row.doi, pmid: row.pmid || (row.source === 'MED' ? row.id : ''),
    pmcid: row.pmcid || row.fullTextIdList?.fullTextId?.find(id => /^PMC\d+$/i.test(id)),
    title: text(row.title), abstract: text(row.abstractText), year: row.pubYear,
    authors: row.authorList?.author?.map(author => author.fullName || author.collectiveName) ?? [],
    venue: publisher ?? row.journalInfo?.journal?.title ?? '',
  }));
}

function biorxiv(query, signal, fetcher, { start, end }) {
  const doi = doiIdentifier(query);
  const term = doi ? 'DOI:"' + doi.replace(/["\\]/g, '\\$&') + '"' : '(' + query + ')';
  const filters = [term, 'SRC:PPR', 'PUBLISHER:"bioRxiv"'];
  if (start || end) {
    const first = start ? String(start).padStart(4, '0') + '-01-01' : '*';
    const last = end ? String(end).padStart(4, '0') + '-12-31' : '*';
    filters.push('FIRST_PDATE:[' + first + ' TO ' + last + ']');
  }
  return europe(filters.join(' AND '), signal, fetcher, { publisher: 'bioRxiv' });
}

const citationTypes = new Map([
  ['Article', 'article-journal'], ['Review', 'article-journal'], ['Book', 'book'],
  ['Book Chapter', 'chapter'], ['Proceedings Paper', 'paper-conference'],
]);

async function subscriptionJson(url, source, signal, fetcher, headers, allowNotFound = false) {
  const response = await providerRequest(url, source, signal, fetcher, {
    headers: { Accept: 'application/json', ...headers }, redirect: 'error', allowNotFound,
  });
  if (!response) return null;
  const invalid = source + ' 返回了无效的文献数据。';
  if (!response.body) throw new Error(invalid);
  const buffers = [];
  let size = 0;
  for await (const block of response.body) {
    size += block.length;
    if (size > 1_000_000) throw new Error(source + ' 响应超过限制。');
    buffers.push(block);
  }
  let payload;
  try { payload = JSON.parse(Buffer.concat(buffers).toString('utf8')); }
  catch { throw new Error(invalid); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error(invalid);
  return payload;
}

async function webOfScience(query, signal, fetcher, { start, end, wosApiKey }) {
  if (!wosApiKey) throw new Error('部署尚未启用 Web of Science。');
  const doi = doiIdentifier(query);
  const uid = wosIdentifier(query);
  const advanced = /^\(*\s*(?:AI|AU|CS|DO|DOP|DT|FPY|IS|OG|PG|PMID|PY|SO|TI|TS|UT|VL)\s*=/i.test(query);
  let term = advanced ? query : `TS=(${query})`;
  if (doi) term = 'DO=("' + doi.replace(/["\\]/g, '\\$&') + '")';
  if (uid) term = `UT=${uid}`;
  if (start && end) term = `(${term}) AND PY=${start === end ? start : `(${start}-${end})`}`;
  const url = urlWith('https://api.clarivate.com/apis/wos-starter/v1/', 'documents', {
    db: 'WOS', q: term, limit: '12', ...(Boolean(start) !== Boolean(end) && { sortField: start ? 'PY+D' : 'PY+A' }),
  });
  const payload = await subscriptionJson(url, names.wos, signal, fetcher, { 'X-ApiKey': wosApiKey });
  if (payload?.metadata?.total === 0 && payload.hits == null) return [];
  if (!Array.isArray(payload?.hits)) throw new Error('Web of Science 返回了无效的文献数据。');
  return payload.hits.slice(0, 12).flatMap(row => {
    const wosId = wosIdentifier(row?.uid);
    if (!wosId || (uid && wosId !== uid)) return [];
    const foundDoi = doiIdentifier(row.identifiers?.doi);
    if (doi && foundDoi.toLowerCase() !== doi.toLowerCase()) return [];
    const source = row.source ?? {};
    const type = Array.isArray(row.types) ? row.types.find(value => citationTypes.has(value)) : undefined;
    const { begin, end, range } = source.pages ?? {};
    return [{
      wosId, doi: foundDoi, pmid: row.identifiers?.pmid,
      title: text(row.title), year: source.publishYear, venue: text(source.sourceTitle),
      citation: {
        type: citationTypes.get(type), volume: text(source.volume), issue: text(source.issue),
        page: text(range || (begin && end && begin !== end ? begin + '-' + end : begin || end)),
        isbn: text(row.identifiers?.isbn), issn: text(row.identifiers?.issn || row.identifiers?.eissn),
      },
      authors: Array.isArray(row.names?.authors) ? row.names.authors.map(author => text(author?.displayName || author?.wosStandard))
        .filter(Boolean) : [],
    }];
  });
}

async function embase(query, signal, fetcher, { start, end, embaseApiKey, embaseInstToken }) {
  if (!embaseApiKey) throw new Error('部署尚未启用 Embase。');
  const base = 'https://api.elsevier.com/content/embase/article';
  const doi = doiIdentifier(query);
  const recordId = /^(?:embase:\s*L?\d{1,16}|L\d{1,16})$/i.test(query) ? embaseIdentifier(query) : '';
  let url;
  if (doi) {
    const wholeDoi = encodeURIComponent(doi).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
    url = new URL(base + '/doi/' + wholeDoi);
  } else if (recordId) {
    url = new URL(base + (recordId.startsWith('L') ? '/lui/' : '/embase/') + recordId);
  } else {
    const first = start ?? Math.min(1900, end ?? 1900);
    const last = end ?? Math.max(new Date().getUTCFullYear() + 1, start ?? 0);
    const term = start || end ? '(' + query + ') AND [' + first + '-' + last + ']/py' : query;
    url = urlWith(base, '', { query: term, start: '1', count: '12' });
  }
  const headers = { 'X-ELS-APIKey': embaseApiKey, ...(embaseInstToken && { 'X-ELS-Insttoken': embaseInstToken }) };
  const payload = await subscriptionJson(url, names.embase, signal, fetcher, headers, Boolean(doi || recordId));
  if (!payload || (payload.header?.hits === 0 && payload.results == null)) return [];
  if (!Array.isArray(payload.results)) throw new Error('Embase 返回了无效的文献数据。');
  return payload.results.slice(0, 12).flatMap(row => {
    const ids = row?.itemInfo?.itemIdList ?? {};
    const foundDoi = doiIdentifier(ids.doi);
    const lui = embaseIdentifier(ids.lui);
    const accession = embaseIdentifier(ids.embase);
    if ((doi && doi.toLowerCase() !== foundDoi.toLowerCase()) ||
      (recordId && recordId !== lui && recordId !== accession)) return [];
    const head = row?.head ?? {};
    const publication = head.source ?? {};
    const pages = publication.volisspag ?? {};
    const firstPage = text(pages.firstPage);
    const lastPage = text(pages.lastPage);
    const titles = head.citationTitle?.titleText;
    const abstracts = head.abstracts?.abstracts;
    const authors = head.authorList?.authors;
    const types = head.citationInfo?.citationType;
    const type = Array.isArray(types) ? types.find(value => citationTypes.has(value?.content))?.content : undefined;
    const issn = Array.isArray(publication.issn) ? publication.issn.find(value => value?.issNnr)?.issNnr : undefined;
    return [{
      doi: foundDoi, pmid: ids.medl, embaseId: lui, embaseAccession: accession,
      title: Array.isArray(titles) ? titles.map(entry => text(entry?.ttltext)).find(Boolean) : '',
      abstract: Array.isArray(abstracts) ? abstracts.map(part => text(part?.para)).filter(Boolean).join('\n\n') : '',
      authors: Array.isArray(authors) ? authors.map(author => [text(author?.surname), text(author?.initials)].filter(Boolean).join(', ')).filter(Boolean) : [],
      venue: Array.isArray(publication.sourceTitle) ? publication.sourceTitle.map(text).find(Boolean) : '',
      year: publication.publicationYear,
      citation: {
        type: citationTypes.get(type), volume: text(pages.volume), issue: text(pages.issue), issn: text(issn),
        page: text(pages.pages) || (firstPage && lastPage && lastPage !== firstPage ? firstPage + '-' + lastPage : firstPage || lastPage),
      },
    }];
  });
}

async function pubmed(query, signal, fetcher) {
  const search = urlWith(ncbi, 'esearch.fcgi', { db: 'pubmed', retmode: 'json', retmax: '10', term: query });
  const ids = (await (await providerRequest(search, 'PubMed', signal, fetcher)).json()).esearchresult?.idlist ?? [];
  if (!ids.length) return [];
  const summary = urlWith(ncbi, 'esummary.fcgi', { db: 'pubmed', retmode: 'json', id: ids.join(',') });
  const { result } = await (await providerRequest(summary, 'PubMed', signal, fetcher)).json();
  return ids.map(id => {
    const row = result?.[id];
    const identifiers = row?.articleids ?? [];
    return {
      pmid: id, doi: identifiers.find(value => value.idtype === 'doi')?.value,
      pmcid: identifiers.find(value => value.idtype === 'pmc')?.value,
      title: text(row?.title), authors: row?.authors?.map(author => author.name) ?? [],
      year: /^\d{4}/.exec(row?.pubdate ?? '')?.[0], venue: row?.fulljournalname,
    };
  });
}

async function trials(query, signal, fetcher) {
  const url = urlWith('https://clinicaltrials.gov/api/v2/', 'studies', { 'query.term': query, pageSize: '10', format: 'json' });
  const { studies } = await (await providerRequest(url, 'ClinicalTrials.gov', signal, fetcher)).json();
  return (studies ?? []).map(({ protocolSection: row }) => ({
    nctId: row?.identificationModule?.nctId, title: text(row?.identificationModule?.briefTitle),
    year: /^\d{4}/.exec(row?.statusModule?.studyFirstPostDateStruct?.date ?? '')?.[0],
    authors: [row?.sponsorCollaboratorsModule?.leadSponsor?.name].filter(Boolean),
    abstract: text(row?.descriptionModule?.briefSummary), venue: 'ClinicalTrials.gov',
  }));
}

const atom = 'http://www.w3.org/2005/Atom';
const arxivAtom = 'http://arxiv.org/schemas/atom';
const arxivQueue = [];
let readingArxiv = false;
let nextArxiv = 0;

async function drainArxiv() {
  if (readingArxiv) return;
  readingArxiv = true;
  try {
    while (arxivQueue.length) await arxivQueue.shift()();
  } finally { readingArxiv = false; }
}

async function arxiv(query, signal, fetcher, years) {
  signal?.throwIfAborted();
  if (arxivQueue.length + Number(readingArxiv) >= 6) throw new Error('arXiv 查询正在排队，请稍后重试。');
  return new Promise((resolve, reject) => {
    const run = async () => {
      try { resolve(await fetchArxiv(query, signal, fetcher, years)); }
      catch (error) { reject(error); }
      finally { signal?.removeEventListener('abort', cancel); }
    };
    const cancel = () => {
      const position = arxivQueue.indexOf(run);
      if (position >= 0) arxivQueue.splice(position, 1);
      reject(signal.reason);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    arxivQueue.push(run);
    void drainArxiv();
  });
}

async function fetchArxiv(query, signal, fetcher, { start, end }) {
  signal?.throwIfAborted();
  if (nextArxiv > Date.now()) await delay(nextArxiv - Date.now(), undefined, { signal });
  const id = arxivIdentifier(query);
  const terms = Array.from(query.matchAll(/"([^"]*)"|([^"\s]+)/g), match =>
    (match[1] ?? match[2]).trim().replace(/\s+/g, ' ')).filter(Boolean);
  let search = terms.map(term => 'all:"' + term + '"').join(' AND ');
  if (!id && !terms.length) throw new Error('请输入 arXiv 检索词或预印本编号。');
  if (start || end) search += ' AND submittedDate:[' + String(start || 1991).padStart(4, '0') + '01010000 TO ' +
    String(end || new Date().getUTCFullYear()).padStart(4, '0') + '12312359]';
  const url = urlWith('https://export.arxiv.org/api/', 'query', { ...(id ? { id_list: id } : { search_query: search }),
    start: '0', max_results: '12',
  });
  nextArxiv = Date.now() + 3000;
  const response = await providerRequest(url, 'arXiv', signal, fetcher);
  const chunks = [];
  let size = 0;
  for await (const block of response.body) {
    size += block.length;
    if (size > 1_000_000) throw new Error('arXiv 响应超过限制。');
    chunks.push(block);
  }
  const xml = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) throw new Error('arXiv 响应包含无法读取的 XML 声明。');
  const feed = new DOMParser({ onError: () => { throw new Error('arXiv 返回了无效的 Atom 数据。'); } })
    .parseFromString(xml, 'application/xml').documentElement;
  if (feed.namespaceURI !== atom || feed.localName !== 'feed') throw new Error('arXiv 返回了无效的 Atom 数据。');
  const entries = (node, namespace, name) => Array.from(node.childNodes)
    .filter(child => child.namespaceURI === namespace && child.localName === name);
  const field = (node, name, ns = atom) => entries(node, ns, name)[0]?.textContent.trim().replace(/\s+/g, ' ') ?? '';
  return entries(feed, atom, 'entry').slice(0, 12).flatMap(entry => {
    const link = field(entry, 'id');
    if (/^https?:\/\/(?:www\.)?arxiv\.org\/api\/errors\b/i.test(link)) throw new Error('arXiv 未能执行此查询。');
    const arxivId = arxivIdentifier(link);
    if (!arxivId) return [];
    const doi = field(entry, 'doi', arxivAtom).replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '');
    return [{ arxivId, doi: /^10\.\d{4,9}\/\S{1,240}$/i.test(doi) ? doi : '', title: field(entry, 'title'),
      abstract: field(entry, 'summary'), authors: entries(entry, atom, 'author').map(author => field(author, 'name')).filter(Boolean),
      year: field(entry, 'published').slice(0, 4), venue: field(entry, 'journal_ref', arxivAtom) || 'arXiv',
    }];
  });
}

const combinedProviders = { crossref: findPapers, pubmed, europepmc: europe, trials, arxiv };
const providers = { ...combinedProviders, biorxiv, wos: webOfScience, embase };

export async function findLiterature(query, signal, options = {}, fetcher = fetch) {
  const term = requireText(query, '检索词', 250);
  const source = options.source || 'crossref';
  const year = value => {
    if (value && !/^\d{4}$/.test(value)) throw new Error('年份须为四位数。');
    return value ? Number(value) : null;
  };
  const start = year(options.from);
  const end = year(options.to);
  if (start && end && start > end) throw new Error('开始年份须早于或等于结束年份。');
  if (source !== 'all' && !Object.hasOwn(providers, source)) throw new Error('未识别的文献来源。');
  const sources = source === 'all'
    ? (doiIdentifier(term) ? ['crossref'] : arxivIdentifier(term) ? ['arxiv'] : Object.keys(combinedProviders))
    : [source];
  const results = await Promise.allSettled(sources.map(name => providers[name](term, signal, fetcher, {
    start, end, wosApiKey: options.wosApiKey, embaseApiKey: options.embaseApiKey, embaseInstToken: options.embaseInstToken,
  })));
  signal?.throwIfAborted();
  const records = new Map();
  const warnings = [];
  results.forEach((result, index) => {
    const name = sources[index];
    if (result.status !== 'fulfilled') {
      warnings.push(result.reason.message);
      return;
    }
    for (const record of result.value) {
      let paper;
      try {
        paper = normalizePaper({ ...record, title: String(record.title ?? '').slice(0, 500), source: names[name] });
      } catch {
        continue;
      }
      if ((start && paper.year < start) || (end && (!paper.year || paper.year > end))) continue;
      const previous = records.get(paper.id);
      if (!previous) records.set(paper.id, paper);
      else records.set(paper.id, {
        ...previous,
        abstract: previous.abstract || paper.abstract,
        pmid: previous.pmid || paper.pmid,
        pmcid: previous.pmcid || paper.pmcid,
        ...(paper.arxivId && !previous.arxivId && { arxivId: paper.arxivId }),
        source: [...new Set([...previous.source.split(' · '), paper.source])].join(' · '),
      });
    }
  });
  if (warnings.length === sources.length) throw new Error(warnings.join(' '));
  return { papers: [...records.values()].slice(0, 56), warnings };
}

async function fullTextXml(response) {
  let length = 0;
  const buffers = [];
  for await (const block of response.body) {
    length += block.length;
    if (length > FILE_LIMIT) throw new Error('全文超过项目文件大小限制。');
    buffers.push(block);
  }
  return Buffer.concat(buffers).toString('utf8');
}

function pmcOaiFullText(id, signal, fetcher) {
  const identifier = 'oai:pubmedcentral.nih.gov:' + id.slice(3);
  const url = urlWith(pmcOai, '', { verb: 'GetRecord', identifier, metadataPrefix: 'pmc' });
  const request = pmcOaiQueue.then(async () => {
    signal?.throwIfAborted();
    const pause = 350 - (Date.now() - pmcOaiStarted);
    if (pause > 0) await delay(pause, undefined, { signal });
    pmcOaiStarted = Date.now();
    const response = await providerRequest(url, 'PubMed Central 全文', signal, fetcher, { redirect: 'error' });
    const xml = await fullTextXml(response);
    const document = new DOMParser().parseFromString(xml, 'text/xml');
    const record = document.getElementsByTagNameNS(oaiNamespace, 'GetRecord')[0];
    const header = record?.getElementsByTagNameNS(oaiNamespace, 'header')[0];
    const returnedId = header?.getElementsByTagNameNS(oaiNamespace, 'identifier')[0]?.textContent;
    const metadata = record?.getElementsByTagNameNS(oaiNamespace, 'metadata')[0];
    const article = Array.from(metadata?.childNodes ?? []).find(node => node.nodeType === 1);
    if (returnedId !== identifier || article?.localName !== 'article') throw new Error('该记录没有可读取的开放全文。');
    return new XMLSerializer().serializeToString(article);
  });
  pmcOaiQueue = request.catch(() => {});
  return request;
}

export async function downloadOpenText(id, signal, fetcher = fetch) {
  if (typeof id !== 'string' || !/^PMC\d{1,12}$/i.test(id)) throw new Error('开放全文需要有效的 PMCID。');
  const pmcid = id.toUpperCase();
  let response;
  let sourceUrl = 'https://europepmc.org/articles/' + pmcid;
  try {
    response = await providerRequest(new URL(pmcid + '/fullTextXML', pmc), 'Europe PMC 全文', signal, fetcher);
  } catch (error) {
    if (signal?.aborted || (error.status && error.status < 500 && ![404, 429].includes(error.status))) throw error;
    sourceUrl = 'https://pmc.ncbi.nlm.nih.gov/articles/' + pmcid + '/';
  }
  const xml = response ? await fullTextXml(response) : await pmcOaiFullText(pmcid, signal, fetcher);
  const article = /<article(?:\s|>)/i.test(xml);
  const body = /<body(?:\s[^>]*)?>([\s\S]*?)<\/body>/i.exec(xml);
  if (!article || !body) throw new Error('该记录没有可读取的开放全文。');
  const paragraphs = [...body[1].matchAll(/<(title|p)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi)].map(match => text(match[2])).filter(Boolean);
  return {
    xml, text: paragraphs.join('\n\n'),
    sourceUrl,
  };
}
