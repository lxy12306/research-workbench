import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createWorkbench } from '../server.mjs';
import { readModelStream } from '../src/models/model-stream.mjs';
import { downloadOpenText, findLiterature } from '../src/literature/literature.mjs';

const utf8 = new TextEncoder();
const event = delta => 'data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n';

test('stream parser preserves text and reconstructs split tool arguments', async () => {
  const source = event({ content: '论文' }) + event({ tool_calls: [{
    index: 0, id: 'call1', function: { name: 'search_papers', arguments: '{"q":' },
  }] }) + event({ tool_calls: [{ index: 0, function: { arguments: '"graph"}' } }] }) + 'data: [DONE]\n\n';
  const bytes = utf8.encode(source);
  const stream = new ReadableStream({
    start(writer) {
      for (let i = 0; i < bytes.length; i += 11) writer.enqueue(bytes.subarray(i, i + 11));
      writer.close();
    },
  });
  const result = await readModelStream(stream);
  assert.equal(result.content, '论文');
  assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments), { q: 'graph' });
});

test('open full text falls back to a matching PubMed Central JATS record', async () => {
  const id = 'oai:pubmedcentral.nih.gov:42';
  const seen = [];
  let active = 0;
  const fallback = async (url, request) => {
    seen.push(url.hostname);
    if (url.hostname === 'www.ebi.ac.uk') return new Response(null, { status: 503 });
    assert.equal(url.pathname, '/api/oai/v1/mh/');
    assert.equal(url.searchParams.get('verb'), 'GetRecord');
    assert.equal(url.searchParams.get('metadataPrefix'), 'pmc');
    assert.equal(request.redirect, 'error');
    assert.equal(active++, 0);
    await delay(10);
    active--;
    return new Response(`<OAI-PMH xmlns="http://www.openarchives.org/OAI/2.0/">
      <GetRecord><record><header><identifier>${id}</identifier></header><metadata>
      <article xmlns=""><body><sec><title>Report</title><p>Archived scripts.</p></sec></body></article>
      </metadata></record></GetRecord></OAI-PMH>`);
  };
  const [jats, mismatch] = await Promise.allSettled([
    downloadOpenText('pmc42', undefined, fallback), downloadOpenText('PMC43', undefined, fallback),
  ]);
  assert.equal(jats.status, 'fulfilled');
  assert.equal(jats.value.sourceUrl, 'https://pmc.ncbi.nlm.nih.gov/articles/PMC42/');
  assert.match(jats.value.xml, /^<article\b/);
  assert.equal(jats.value.text, 'Report\n\nArchived scripts.');
  assert.equal(mismatch.status, 'rejected');
  assert.match(mismatch.reason.message, /没有可读取的开放全文/);
  assert.deepEqual(seen, ['www.ebi.ac.uk', 'www.ebi.ac.uk', 'pmc.ncbi.nlm.nih.gov', 'pmc.ncbi.nlm.nih.gov']);
  await assert.rejects(downloadOpenText('PMC42', undefined, async url => {
    assert.equal(url.hostname, 'www.ebi.ac.uk');
    return new Response(null, { status: 403 });
  }), /403/);
  const ending = 'Text beyond 60,000 characters.';
  const long = 'Original body '.padEnd(60_005, 'a') + ending;
  const primary = await downloadOpenText('PMC42', undefined, async url => {
    assert.equal(url.hostname, 'www.ebi.ac.uk');
    return new Response(`<article><body><p>${long}</p></body></article>`);
  });
  assert.equal(primary.text, long);
});

test('federated search keeps PubMed-only results and merges duplicate DOI metadata', async () => {
  let europeRequests = 0;
  const fake = async url => {
    if (url.hostname === 'api.crossref.org') return Response.json({
      message: { items: [{ DOI: '10.1234/a', title: ['One'], issued: { 'date-parts': [[2025]] } }] },
    });
    if (url.hostname === 'www.ebi.ac.uk') {
      europeRequests++;
      return Response.json({ resultList: { result: [{ doi: '10.1234/a', title: 'One', pmid: '345', pmcid: 'PMC999',
        abstractText: '<p>Readable abstract.</p>', pubYear: '2025' }] } });
    }
    if (url.pathname.endsWith('esearch.fcgi')) return Response.json({ esearchresult: { idlist: ['345', '123'] } });
    if (url.pathname.endsWith('esummary.fcgi')) return Response.json({ result: {
      345: { title: 'One', articleids: [{ idtype: 'doi', value: '10.1234/a' }], pubdate: '2025 Feb' },
      123: { title: 'Two', articleids: [], pubdate: '2024 Jan' },
    } });
    if (url.hostname === 'export.arxiv.org') return new Response('<feed xmlns="http://www.w3.org/2005/Atom"/>');
    return new Response(null, { status: 503 });
  };
  const result = await findLiterature('graph learning', undefined, { source: 'all' }, fake);
  assert.equal(result.papers.length, 2);
  assert.equal(result.papers[0].abstract, 'Readable abstract.');
  assert.equal(result.papers[0].pmcid, 'PMC999');
  assert.equal(result.papers[1].id, 'pmid:123');
  assert.equal(result.warnings.length, 1);
  assert.equal(europeRequests, 1);
});

test('bioRxiv scopes Europe PMC discovery to its preprints and preserves exact DOI and provenance', async () => {
  const doi = '10.64898/2026.05.21.726723';
  const queries = [];
  const paper = { doi, title: 'A lake survey', source: 'PPR', pubYear: '2026',
    bookOrReportDetails: { publisher: 'bioRxiv' }, authorList: { author: [{ fullName: 'Ada Green' }] },
    abstractText: '<p>Field observations.</p>' };
  const fake = async url => {
    assert.equal(url.origin, 'https://www.ebi.ac.uk');
    const query = url.searchParams.get('query');
    queries.push(query);
    return Response.json({ resultList: { result: query.includes('empty term') ? [] : [
      paper,
      { ...paper, doi: '10.1101/2026.02.03.002', bookOrReportDetails: { publisher: 'medRxiv' } },
      { ...paper, doi: '10.1101/2026.02.03.003', source: 'MED' },
      { ...paper, doi: '10.1101/2023.02.03.004', pubYear: '2023' },
    ] } });
  };
  const keyword = await findLiterature('lake sediments', undefined, { source: 'biorxiv', from: '2025' }, fake);
  assert.deepEqual(keyword.papers.map(row => [row.id, row.venue, row.source, row.authors, row.abstract]), [
    [doi, 'bioRxiv', 'bioRxiv（Europe PMC）', ['Ada Green'], 'Field observations.'],
  ]);
  const exact = await findLiterature('https://doi.org/' + doi, undefined, { source: 'biorxiv', from: '2026', to: '2026' }, fake);
  assert.deepEqual(exact, keyword);
  const empty = await findLiterature('empty term', undefined, { source: 'biorxiv' }, fake);
  assert.deepEqual(empty, { papers: [], warnings: [] });
  assert.deepEqual(queries, [
    '(lake sediments) AND SRC:PPR AND PUBLISHER:"bioRxiv" AND FIRST_PDATE:[2025-01-01 TO *]',
    'DOI:"' + doi + '" AND SRC:PPR AND PUBLISHER:"bioRxiv" AND FIRST_PDATE:[2026-01-01 TO 2026-12-31]',
    '(empty term) AND SRC:PPR AND PUBLISHER:"bioRxiv"',
  ]);
});

test('Web of Science uses deployment authorization and preserves a UID-only record in the bibliography', { timeout: 14_000 }, async () => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-wos-test-'));
  const secret = 'clarivate-test-credential';
  const uid = 'WOS:000000000000789';
  const legacyUid = 'WOS:A1993MM96800012';
  const doi = '10.1234/seasonal-rainfall';
  const providerCalls = [];
  const modelCalls = [];
  const literatureFetcher = async (url, init) => {
    if (url.hostname === 'api.crossref.org') {
      assert.equal(new Headers(init.headers).has('x-apikey'), false);
      return Response.json({ message: { DOI: doi, title: ['Public record'] } });
    }
    assert.equal(url.origin + url.pathname, 'https://api.clarivate.com/apis/wos-starter/v1/documents');
    assert.equal(url.searchParams.get('db'), 'WOS');
    assert.equal(url.searchParams.get('limit'), '12');
    assert.equal(url.searchParams.has('apiKey'), false);
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('x-apikey'), secret);
    const query = url.searchParams.get('q');
    if (query === 'TS=(seasonal rainfall)') assert.equal(url.searchParams.get('sortField'), 'PY+D');
    providerCalls.push(query);
    if (query.includes('unavailable')) return Response.json({ error: secret }, { status: 403 });
    if (query.includes('no results')) return Response.json({ metadata: { total: 0 } });
    return Response.json({ hits: [
      { uid, title: 'Seasonal rainfall', source: { sourceTitle: 'Field Journal', publishYear: 2025 },
        names: { authors: [{ displayName: 'Lin Chen' }, { wosStandard: 'Lee, A' }] } },
      { uid: 'WOS:000000000000123', title: 'Published elsewhere', types: ['Article'],
        source: { publishYear: 2020, sourceTitle: 'Field Journal', volume: '81', issue: '2', pages: { begin: '215', end: '228' } },
        identifiers: { doi: doi.toUpperCase(), issn: '1475-3839' } },
      { uid: legacyUid, title: 'Legacy bibliographic entry', source: { publishYear: 1993, pages: { range: '125' } } },
    ] });
  };
  const model = {
    OPENAI_BASE_URL: 'http://127.0.0.1:9999/v1', OPENAI_MODEL: 'fixture', YANLU_MODEL_STREAM: '0',
  };
  const fetcher = async (_url, init) => {
    const request = JSON.parse(init.body);
    assert.ok(!init.body.includes(secret));
    modelCalls.push(request);
    const message = request.messages.some(item => item.role === 'tool') ? { content: 'Retrieved.' } : {
      tool_calls: [{ id: 'wos-search', type: 'function', function: { name: 'search_papers',
        arguments: '{"query":"WOS:000000000000789","source":"wos","save":true}' } }],
    };
    return Response.json({ choices: [{ message }] });
  };
  let app;
  try {
    app = createWorkbench({ directory, env: model, literatureFetcher, fetcher });
    let address = await app.listen(0);
    assert.deepEqual((await fetch(address + '/api/state').then(r => r.json())).literature, { wos: false, embase: false });
    const unavailable = await fetch(address + '/api/papers?q=rainfall&source=wos&apiKey=ignored');
    assert.equal(unavailable.status, 400);
    assert.deepEqual(providerCalls, []);
    await app.close();

    app = createWorkbench({ directory, env: { ...model, YANLU_WOS_API_KEY: ' ' + secret + ' ' }, literatureFetcher, fetcher });
    address = await app.listen(0);
    const publicState = await fetch(address + '/api/state').then(r => r.text());
    assert.ok(!publicState.includes(secret));
    assert.deepEqual(JSON.parse(publicState).literature, { wos: true, embase: false });
    const queried = await fetch(address + '/api/papers?q=seasonal%20rainfall&source=wos&from=2024&to=2026&details=1').then(r => r.json());
    assert.equal(queried.papers.length, 1);
    assert.equal(queried.papers[0].id, uid);
    assert.equal(queried.papers[0].wosId, uid);
    assert.equal(queried.papers[0].source, 'Web of Science');
    assert.deepEqual(queried.papers[0].authors, ['Lin Chen', 'Lee, A']);
    assert.deepEqual(queried.warnings, []);
    const exact = await fetch(address + '/api/papers?source=wos&q=' + encodeURIComponent('https://doi.org/' + doi)).then(r => r.json());
    assert.deepEqual(exact.map(record => record.id), [doi]);
    const legacy = await fetch(address + '/api/papers?source=wos&q=' + encodeURIComponent(legacyUid.toLowerCase())).then(r => r.json());
    assert.deepEqual(legacy.map(record => record.id), [legacyUid]);
    const fromYear = await fetch(address + '/api/papers?q=seasonal%20rainfall&source=wos&from=2024').then(r => r.json());
    assert.deepEqual(fromYear.map(record => record.id), [uid]);
    const combined = await fetch(address + '/api/papers?source=all&q=' + encodeURIComponent(doi)).then(r => r.json());
    assert.deepEqual(combined.map(record => record.source), ['Crossref']);

    const base = address + '/api/projects/research';
    const savePaper = async paper => {
      const response = await fetch(base + '/papers', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(paper) });
      assert.equal(response.status, 201);
      return response.json();
    };
    await savePaper({ doi, title: 'A previously saved paper', abstract: 'Existing open abstract.', source: 'Europe PMC' });
    const saved = await savePaper(exact[0]);
    assert.equal(saved.abstract, 'Existing open abstract.');
    assert.equal(saved.source, 'Europe PMC · Web of Science');
    assert.deepEqual(saved.citation, { type: 'article-journal', container: 'Field Journal', volume: '81', issue: '2',
      page: '215-228', issn: '1475-3839' });
    const run = await fetch(base + '/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: '{"prompt":"Find and save the Web of Science record"}' }).then(async response => {
      assert.equal(response.status, 202);
      return response.json();
    });
    let result;
    for (let i = 0; i < 60; i++) {
      result = await fetch(base + '/runs/' + run.id).then(r => r.json());
      if (!['queued', 'running', 'waiting'].includes(result.status)) break;
      await delay(25);
    }
    assert.equal(result.status, 'completed', result.error);
    assert.ok(modelCalls[0].tools.find(tool => tool.function.name === 'search_papers').function.parameters.properties.source.enum.includes('wos'));
    const references = await fetch(base + '/papers/bib').then(r => r.text());
    assert.match(references, /https:\/\/www\.webofscience\.com\/wos\/woscc\/full-record\/WOS:000000000000789/);
    assert.match(references, /Seasonal rainfall/);
    assert.doesNotMatch(references, /Legacy bibliographic entry/);
    assert.match(references, /@article\{[^}]*title = \{Published elsewhere\}/);
    assert.match(references, /volume = \{81\}[\s\S]*number = \{2\}[\s\S]*pages = \{215--228\}[\s\S]*issn = \{1475-3839\}/);

    const empty = await fetch(address + '/api/papers?q=no%20results&source=wos').then(r => r.json());
    assert.deepEqual(empty, []);
    const denied = await fetch(address + '/api/papers?q=unavailable&source=wos');
    assert.equal(denied.status, 400);
    const { error } = await denied.json();
    assert.match(error, /Web of Science.*HTTP 403/);
    assert.ok(!error.includes(secret));
    assert.deepEqual(providerCalls, [
      '(TS=(seasonal rainfall)) AND PY=(2024-2026)', 'DO=("' + doi + '")', 'UT=' + legacyUid, 'TS=(seasonal rainfall)',
      'UT=' + uid, 'TS=(no results)', 'TS=(unavailable)',
    ]);
  } finally {
    await app?.close();
    assert.equal(dirname(directory), temp);
    assert.ok(basename(directory).startsWith('yanlu-wos-test-'));
    await rm(directory, { recursive: true, force: true });
  }
});

test('Embase maps authorized search and retrieval records to saved citations and abstracts', { timeout: 14_000 }, async () => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-embase-test-'));
  const apiKey = 'test-embase-key';
  const institutionToken = 'test-institution-token';
  const doi = '10.1234/(SICI)0000-0000(20201231)1:0<1::SAMPLE>1.0.X;2-A';
  const accession = '20210001234';
  const makeRecord = (identifiers, title, year) => ({
    itemInfo: { itemIdList: identifiers },
    head: {
      citationInfo: { citationType: [{ content: 'Article' }] },
      citationTitle: { titleText: [{ ttltext: title }] },
      authorList: { authors: [{ initials: 'A.', surname: 'Chen' }] },
      abstracts: { abstracts: [{ para: 'First paragraph.' }, { para: '<p>Second paragraph.</p>' }] },
      source: { sourceTitle: ['Example Journal'], publicationYear: year, issn: [{ issNnr: '1234-5678' }],
        volisspag: { volume: '7', issue: '2', firstPage: '21', lastPage: '29' } },
    },
  });
  const rows = [
    makeRecord({ doi, lui: 'L12345', embase: accession }, 'Long-term outcomes', '2021'),
    makeRecord({ lui: 'L67890' }, 'Embase-only record', '2023'),
    makeRecord({ lui: 'L00099' }, 'Earlier publication', '1999'),
  ];
  const calls = [];
  const literatureFetcher = async (url, options) => {
    const prefix = '/content/embase/article';
    assert.equal(url.origin, 'https://api.elsevier.com');
    assert.ok(url.pathname.startsWith(prefix));
    assert.ok(!url.href.includes(apiKey) && !url.href.includes(institutionToken));
    const requestHeaders = new Headers(options.headers);
    assert.equal(requestHeaders.get('x-els-apikey'), apiKey);
    assert.equal(requestHeaders.get('x-els-insttoken'), institutionToken);
    assert.equal(options.redirect, 'error');
    const lookup = decodeURIComponent(url.pathname.slice(prefix.length));
    const query = url.searchParams.get('query');
    calls.push(query || lookup);
    if (query) {
      assert.equal(url.searchParams.get('start'), '1');
      assert.equal(url.searchParams.get('count'), '12');
      if (query === 'unavailable') return Response.json({ error: institutionToken }, { status: 403 });
      if (query === 'no results') return Response.json({ header: { hits: 0 } });
    }
    if (lookup === '/lui/L99999') return new Response(null, { status: 404 });
    return Response.json({ header: { hits: rows.length }, results: rows });
  };
  const modelCalls = [];
  const fetcher = async (_url, init) => {
    assert.ok(!init.body.includes(apiKey) && !init.body.includes(institutionToken));
    const input = JSON.parse(init.body);
    modelCalls.push(input);
    return Response.json({ choices: [{ message: input.messages.some(item => item.role === 'tool') ? { content: 'Saved.' } : {
      tool_calls: [{ id: 'embase-search', type: 'function', function: { name: 'search_papers',
        arguments: '{"query":"L67890","source":"embase","save":true}' } }],
    } }] });
  };
  const env = { OPENAI_BASE_URL: 'http://127.0.0.1:9999/v1', OPENAI_MODEL: 'fixture', YANLU_MODEL_STREAM: '0' };
  let app;
  try {
    app = createWorkbench({ directory, env, fetcher, literatureFetcher });
    let address = await app.listen(0);
    assert.equal((await fetch(address + '/api/state').then(r => r.json())).literature.embase, false);
    const disabled = await fetch(address + '/api/papers?source=embase&q=L12345&apiKey=ignored');
    assert.equal(disabled.status, 400);
    assert.deepEqual(calls, []);
    await app.close();

    app = createWorkbench({ directory, env: { ...env, YANLU_EMBASE_API_KEY: apiKey, YANLU_EMBASE_INST_TOKEN: institutionToken },
      fetcher, literatureFetcher });
    address = await app.listen(0);
    const state = await fetch(address + '/api/state').then(r => r.text());
    assert.ok(!state.includes(apiKey) && !state.includes(institutionToken));
    assert.deepEqual(JSON.parse(state).literature, { wos: false, embase: true });
    const search = (q, params = {}) => fetch(address + '/api/papers?' + new URLSearchParams({ source: 'embase', q, ...params }));
    const results = await search('observational:ti', { from: '2020', to: '2025' }).then(r => r.json());
    assert.deepEqual(results.map(item => item.id), [doi.toLowerCase(), 'embase:L67890']);
    assert.equal(results[0].abstract, 'First paragraph.\n\nSecond paragraph.');
    assert.equal(results[0].embaseAccession, accession);
    const doiUrl = 'https://doi.org/' + encodeURIComponent(doi).replaceAll('%2F', '/') + '?source=workbench#record';
    for (const query of [doi, doiUrl, 'embase:' + accession]) {
      const exact = await search(query).then(r => r.json());
      assert.deepEqual(exact.map(item => item.id), [doi.toLowerCase()]);
    }
    assert.deepEqual(await search('L99999').then(r => r.json()), []);
    assert.deepEqual(await search('no results').then(r => r.json()), []);
    const denied = await search('unavailable');
    assert.equal(denied.status, 400);
    assert.match((await denied.json()).error, /^Embase.*HTTP 403/);

    const project = address + '/api/projects/research';
    const recorded = await fetch(project + '/papers', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(results[0]) });
    assert.equal(recorded.status, 201);
    assert.equal((await recorded.json()).citation.volume, '7');
    const submitted = await fetch(project + '/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Retrieve and save the specific Embase record.' }) });
    assert.equal(submitted.status, 202);
    const { id } = await submitted.json();
    let done;
    for (let i = 0; i < 80; i++) {
      done = await fetch(project + '/runs/' + id).then(r => r.json());
      if (['completed', 'failed', 'stopped'].includes(done.status)) break;
      await delay(25);
    }
    assert.equal(done.status, 'completed', done.error);
    const sources = modelCalls[0].tools.find(tool => tool.function.name === 'search_papers').function.parameters.properties.source.enum;
    assert.ok(sources.includes('embase') && !sources.includes('wos'));
    const bib = await fetch(project + '/papers/bib').then(r => r.text());
    assert.match(bib, /@article/);
    assert.match(bib, /Embase-only record/);
    assert.match(bib, /volume = \{7\}[\s\S]*number = \{2\}[\s\S]*pages = \{21--29\}/);
    assert.match(bib, /url = \{https:\/\/www\.embase\.com\/records\?subaction=viewrecord&id=L67890\}/);
    const { Cite } = await import('@citation-js/core');
    await import('@citation-js/plugin-bibtex');
    const exported = new Cite(bib).data.find(item => item.title === 'Embase-only record');
    assert.equal(exported.URL, 'https://www.embase.com/records?subaction=viewrecord&id=L67890');
    assert.doesNotMatch(bib, /Earlier publication/);
    assert.deepEqual(calls, [
      '(observational:ti) AND [2020-2025]/py', '/doi/' + doi, '/doi/' + doi, '/embase/' + accession,
      '/lui/L99999', 'no results', 'unavailable', '/lui/L67890',
    ]);
  } finally {
    await app?.close();
    assert.equal(dirname(directory), temp);
    assert.ok(basename(directory).startsWith('yanlu-embase-test-'));
    await rm(directory, { recursive: true, force: true });
  }
});

test('arXiv accepts legacy and modern IDs and merges published DOI metadata without losing the preprint version', async () => {
  const { bibliography, normalizePaper, paperLink } = await import('../src/literature/records.mjs');
  const confirmations = [];
  const feed = (...items) => '\ufeff<feed xmlns="http://www.w3.org/2005/Atom" xmlns:source="http://arxiv.org/schemas/atom">' +
    items.join('') + '</feed>';
  const entry = (id, title, published, doi = '') => `<entry><id>http://arxiv.org/abs/${id}</id><title>${title}</title>` +
    `<published>${published}T10:00:00Z</published><updated>2026-11-20T10:00:00Z</updated>` +
    '<summary>Review A &lt; B &gt; C</summary><author><name>Author One</name></author><author><name>Author Two</name></author>' +
    (doi ? `<source:doi>${doi}</source:doi>` : '') + '</entry>';
  const fake = async url => {
    if (url.hostname === 'export.arxiv.org') {
      confirmations.push(new URL(url));
      if (url.searchParams.has('id_list')) return new Response(feed(entry('hep-th/9901001v3', 'Legacy title', '1999-01-01')));
      return new Response(feed(entry('2501.12345v2', 'Published example', '2025-01-02', 'https://doi.org/10.3456/abc'),
        entry('2501.12346v1', 'Preprint example', '2025-01-03'), entry('2001.00002v5', 'Wrong year', '2020-01-03')));
    }
    if (url.hostname === 'api.crossref.org') return Response.json({
      message: { items: [{ DOI: '10.3456/ABC', title: ['Published example'], issued: { 'date-parts': [[2025]] } }] },
    });
    return new Response(null, { status: 503 });
  };
  const combined = await findLiterature('matrix "spectral sampling" example', undefined, { source: 'all', from: '2025', to: '2025' }, fake);
  assert.equal(confirmations[0].pathname, '/api/query');
  assert.equal(confirmations[0].searchParams.get('search_query'),
    'all:"matrix" AND all:"spectral sampling" AND all:"example" AND submittedDate:[202501010000 TO 202512312359]');
  assert.equal(combined.papers.length, 2);
  assert.deepEqual(combined.papers.map(paper => [paper.id, paper.arxivId, paper.source]), [
    ['10.3456/abc', '2501.12345v2', 'Crossref · arXiv'],
    ['arxiv:2501.12346', '2501.12346v1', 'arXiv'],
  ]);
  assert.equal(combined.papers[1].abstract, 'Review A < B > C');
  assert.equal(paperLink(combined.papers[1]), 'https://arxiv.org/abs/2501.12346v1');
  assert.match(bibliography(combined.papers), /eprint = \{2501\.12346v1\}/);
  assert.equal(normalizePaper({ ...combined.papers[1], arxivId: '2501.12346v2' }).id, combined.papers[1].id);
  const legacy = await findLiterature('arXiv:hep-th/9901001v3', undefined, { source: 'all' }, fake);
  assert.equal(confirmations[1].searchParams.get('id_list'), 'hep-th/9901001v3');
  assert.deepEqual(legacy.warnings, []);
  assert.equal(legacy.papers[0].year, 1999);
  assert.equal(paperLink(legacy.papers[0]), 'https://arxiv.org/abs/hep-th/9901001v3');

  const sending = Promise.withResolvers();
  const held = Promise.withResolvers();
  let sent = 0;
  const lagging = async () => {
    sent++;
    sending.resolve();
    return held.promise;
  };
  const active = findLiterature('a held request', undefined, { source: 'arxiv' }, lagging);
  try {
    await sending.promise;
    const controller = new AbortController();
    const pending = findLiterature('cancel this pending request', controller.signal, { source: 'arxiv' }, lagging);
    controller.abort();
    const outcome = await Promise.race([pending.then(() => 'finished', error => error.name), delay(650, 'not canceled')]);
    assert.equal(outcome, 'AbortError');
    assert.equal(sent, 1);
  } finally {
    held.resolve(new Response(feed()));
    await active;
  }
});

test('tasks retain follow-up context, skills, and replay events across project tools', { timeout: 12_000 }, async () => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-local-test-'));
  const calls = [];
  const app = createWorkbench({
    directory,
    env: { OPENAI_BASE_URL: 'http://127.0.0.1:9999/v1', OPENAI_MODEL: 'fixture' },
    fullText: async () => ({ xml: '<article><body><p>Open text.</p></body></article>', text: 'Open text.', sourceUrl: 'https://europepmc.org/articles/PMC22' }),
    fetcher: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (body.model === 'reviewer') return Response.json({ choices: [{ message: { content: 'Independently checked.' } }] });
      if (_url.endsWith('/images/generations')) return Response.json({
        data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1sAAAAASUVORK5CYII=' }],
        usage: { input_tokens: 10, output_tokens: 20 },
      });
      return new Response(event({ content: 'Verified research answer.' }) +
        'data: {"usage":{"prompt_tokens":15,"completion_tokens":7}}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } });
    },
  });
  try {
    const origin = await app.listen(0);
    const base = '/api/projects/research';
    const get = async path => (await fetch(origin + path)).json();
    const send = async (path, input, method = 'POST') => {
      const response = await fetch(origin + path, {
        method, body: JSON.stringify(input), headers: { 'Content-Type': 'application/json' },
      });
      assert.ok(response.ok, await response.clone().text());
      return response.json();
    };
    const finish = async id => {
      for (let i = 0; i < 60; i++) {
        const run = await get(base + '/runs/' + id);
        if (run.status !== 'running') {
          assert.equal(run.status, 'completed', run.error);
          return run;
        }
        await delay(35);
      }
      throw new Error('Task did not finish');
    };
    const skill = await send(base + '/skills', { name: 'Reference review', instructions: 'Verify every source.' });
    const first = await send(base + '/runs', { prompt: 'Collect primary papers', skills: [skill.id], effort: 'low', reviewer: 'reviewer' });
    const firstResult = await finish(first.id);
    assert.match(firstResult.answer, /Independently checked/);
    assert.deepEqual(firstResult.events[0].detail.skills, ['Reference review']);
    await send(base + '/runs/' + first.id, { title: 'Source review', pinned: true }, 'PATCH');
    const next = await send(base + '/runs', { prompt: 'Continue searching', parent: first.id });
    const nextResult = await finish(next.id);
    assert.equal(nextResult.parent, first.id);
    assert.match(calls[0].messages[1].content, /Verify every source/);
    assert.equal(calls[0].reasoning_effort, 'low');
    assert.equal(calls[1].model, 'reviewer');
    assert.ok(calls[2].messages.some(message => message.role === 'assistant' && message.content.includes('Verified research answer')));
    const found = await get(base + '/runs?q=Source');
    assert.equal(found[0].title, 'Source review');
    assert.equal(found[0].pinned, 1);
    await send(base + '/runs/' + first.id, { archived: true }, 'PATCH');
    assert.equal((await get(base + '/runs?archived=1'))[0].id, first.id);
    const article = await send(base + '/papers/fulltext', { pmcid: 'PMC22' });
    assert.equal(article.name, 'PMC22.xml');
    await send(base + '/files/' + article.id, { name: 'OpenText.xml' }, 'PATCH');
    const copy = await send(base + '/files/' + article.id + '/copy', { name: 'Copy.xml' });
    assert.notEqual(copy.id, article.id);
    await send(base + '/files/' + article.id, {}, 'DELETE');
    assert.equal((await get(base + '/trash'))[0].name, 'OpenText.xml');
    await send(base + '/files/' + article.id + '/restore', {});
    assert.equal((await get(base + '/trash')).length, 0);
    assert.match((await get(base + '/files/' + article.id + '/text')).text, /Open text/);
    const upload = await fetch(origin + base + '/files?name=stats.csv', {
      method: 'POST', body: 'Label,Score\nA,2\nB,4\n', headers: { 'Content-Type': 'application/octet-stream' },
    }).then(response => response.json());
    const options = { fileId: upload.id, kind: 'line', x: 'Label', y: 'Score', title: 'Stats' };
    const chart = await send(base + '/charts', options);
    const revision = await send(base + '/charts', {
      ...options, parent: chart.id, yScale: 'log',
      annotations: [{ x: .1, y: .2, width: .15, height: .1, note: 'Check data label' }],
    });
    assert.equal(revision.version, 2);
    assert.equal(revision.chart.yScale, 'log');
    assert.deepEqual((await get(base + '/files/' + revision.id + '/history')).map(item => item.id), [revision.id, chart.id]);
    const image = await send(base + '/images', { prompt: 'Research process conceptual diagram', model: 'fixture-image' });
    await finish(image.id);
    const project = await get(base);
    const png = project.files.find(file => file.kind === 'image');
    const preview = await fetch(origin + base + '/files/' + png.id + '/preview');
    assert.equal(preview.headers.get('content-type'), 'image/png');
    const usage = await get(base + '/usage');
    assert.equal(usage.totals.calls, 4);
    assert.equal(usage.totals.reported, 3);
    assert.equal(usage.totals.input, 40);
    await send(base + '/usage', { limit: 4 }, 'PUT');
    const blocked = await send(base + '/runs', { prompt: 'Over quota' });
    let blockedRun;
    for (let i = 0; i < 40; i++) {
      blockedRun = await get(base + '/runs/' + blocked.id);
      if (blockedRun.status !== 'running') break;
      await delay(20);
    }
    assert.equal(blockedRun.status, 'failed');
    assert.match(blockedRun.error, /额度/);
    assert.equal(calls.length, 4);
  } finally {
    await app.close();
    const target = await realpath(directory);
    if (dirname(target) === temp && basename(target).startsWith('yanlu-local-test-')) {
      await rm(target, { recursive: true, force: true });
    }
  }
});
