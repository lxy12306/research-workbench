import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createWorkbench } from '../server.mjs';
import { chartSpec, parseCsv, summarizeCsv } from '../src/figures/csv.mjs';
import { endpoint } from '../src/models/endpoint.mjs';
import { findPapers } from '../src/literature/records.mjs';

test('CSV preserves quoted values and skips invalid plot points', () => {
  const table = parseCsv('\uFEFFTime,Score\r\n"Day, 1",0.8\r\n"Day, 2",bad\r\n"Day, 3",0.9\r\n');
  assert.equal(table.records[0][0], 'Day, 1');
  assert.equal(summarizeCsv(table).columns[1].numeric, 2);
  const chart = chartSpec(table, { kind: 'line', x: 'Time', y: 'Score' }, { name: 'test.csv' });
  assert.deepEqual(chart.points, [['Day, 1', 0.8], ['Day, 3', 0.9]]);
  assert.equal(chart.skipped, 1);
  const scatter = chartSpec(parseCsv('x,y\n1,2\n3,4\n'), { kind: 'scatter', x: 'x', y: 'y' }, { name: 'points.csv' });
  assert.deepEqual(scatter.points, [[1, 2], [3, 4]]);
  assert.throws(() => parseCsv('one,two\n1\n'), /列数/);
  assert.throws(() => endpoint('https://user:password@example.com/v1'), /HTTPS/);
});

test('Crossref uses the exact works endpoint for DOI lookups', async () => {
  const fetcher = async url => {
    assert.equal(url.pathname, '/works/10.1000%2Ftest');
    assert.equal(url.search, '');
    return Response.json({ message: { DOI: '10.1000/TEST', title: ['Article'], author: [{ family: 'Smith' }] } });
  };
  for (const term of ['10.1000/test', 'https://doi.org/10.1000%2Ftest?source=workbench#record']) {
    const papers = await findPapers(term, undefined, fetcher);
    assert.equal(papers[0].doi, '10.1000/test');
    assert.deepEqual(papers[0].authors, ['Smith']);
  }
});

test('project isolation, literature, charts, and GPT workflow persist locally', { timeout: 12_000 }, async () => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-test-'));
  const paper = {
    doi: '10.1000/test', title: 'Fixture article', authors: ['Researcher'], venue: 'Fixture journal',
    year: 2026, abstract: 'Test fixture.',
  };
  const calls = [];
  let finishCompilation;
  const compileReady = new Promise(resolve => { finishCompilation = resolve; });
  const fixture = (name, args, index) => ({
    id: 'call_' + index, type: 'function', function: { name, arguments: JSON.stringify(args) },
  });
  let csvId;
  const fetcher = async (url, request) => {
    assert.equal(url, 'http://127.0.0.1:9999/v1/chat/completions');
    assert.equal(request.headers.Authorization, 'Bearer fixture-key');
    const input = JSON.parse(request.body);
    assert.equal(input.model, 'fixture-model');
    calls.push(input);
    if (input.messages[1].content === 'stop-test') {
      await delay(3000, undefined, { signal: request.signal });
    }
    if (input.messages.some(message => message.role === 'tool')) {
      const toolResults = input.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
      assert.equal(toolResults[0][0].doi, paper.doi);
      assert.equal(toolResults[1].columns[1].mean, 3);
      assert.equal(toolResults[2].kind, 'chart');
      assert.equal(toolResults[3].kind, 'draft');
      return Response.json({ choices: [{ message: { role: 'assistant', content: 'Verified research summary.' } }] });
    }
    return Response.json({ choices: [{ message: {
      role: 'assistant', content: null, tool_calls: [
        fixture('search_papers', { query: 'fixture' }, 1),
        fixture('analyze_csv', { file_id: csvId }, 2),
        fixture('create_chart', { file_id: csvId, kind: 'bar', x: 'Label', y: 'Value', title: 'Fixture chart' }, 3),
        fixture('save_draft', { name: 'analysis.tex', content: '\\documentclass{article}\n\\begin{document}Fixture\\end{document}' }, 4),
      ],
    } }] });
  };
  let app = createWorkbench({
    directory, env: { YANLU_TECTONIC: process.execPath }, fetcher, search: async () => [paper],
    typeset: async (_compiler, source, references) => {
      assert.match(source, /Fixture/);
      assert.match(references, /10\.1000\/test/);
      await compileReady;
      return Buffer.from('%PDF-1.4 fixture');
    },
  });
  try {
    let address = await app.listen(0);
    const request = async (path, options) => {
      const response = await fetch(address + path, options);
      return { response, data: await response.json() };
    };
    const send = (path, data, method = 'POST') => request(path, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });
    assert.equal((await fetch(address + '/')).status, 200);
    assert.equal((await request('/api/state', { headers: { Origin: 'https://elsewhere.example' } })).response.status, 403);
    assert.equal((await send('/api/projects/research/runs', { prompt: 'fixture' })).response.status, 409);
    const { data: project } = await send('/api/projects', { name: 'Independent project' });
    const projectUrl = '/api/projects/' + project.id;
    const { data: file } = await request(projectUrl + '/files?name=fixture.csv', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: 'Label,Value\nA,2\nB,4\n',
    });
    csvId = file.id;
    assert.equal((await request('/api/projects/research/files/' + csvId + '/csv')).response.status, 404);
    assert.equal((await request(projectUrl + '/files/' + csvId + '/csv')).data.rowCount, 2);
    const { data: chart } = await send(projectUrl + '/charts', { fileId: csvId, kind: 'line', x: 'Label', y: 'Value' });
    assert.deepEqual(chart.chart.points, [['A', 2], ['B', 4]]);
    assert.equal((await request('/api/papers?q=fixture')).data[0].title, paper.title);
    await send(projectUrl + '/papers', paper);
    assert.match(await (await fetch(address + projectUrl + '/papers/bib')).text(), /10\.1000\/test/);
    const { data: config } = await send('/api/config', {
      base: 'http://127.0.0.1:9999/v1', model: 'fixture-model', key: 'fixture-key',
    }, 'PUT');
    assert.equal(config.ready, true);
    assert.equal('key' in config, false);
    const { data: run } = await send(projectUrl + '/runs', { prompt: 'fixture research' });
    async function waitForRun(id) {
      for (let attempt = 0; attempt < 100; attempt++) {
        const { data } = await request(projectUrl + '/runs/' + id);
        if (data.status !== 'running') return data;
        await delay(20);
      }
      throw new Error('Task did not settle');
    }
    const finished = await waitForRun(run.id);
    assert.equal(finished.status, 'completed', finished.error);
    assert.equal(finished.answer, 'Verified research summary.');
    assert.ok(finished.events.length >= 6);
    assert.equal(calls.length, 2);
    const { data: delivered } = await request(projectUrl);
    const draft = delivered.files.find(file => file.name === 'analysis.tex');
    const tex = await fetch(address + projectUrl + '/files/' + draft.id);
    assert.equal(tex.headers.get('content-disposition').includes('analysis.tex'), true);
    assert.match(await tex.text(), /Fixture/);
    const { data: stoppedRun } = await send(projectUrl + '/runs', { prompt: 'stop-test' });
    await send(projectUrl + '/runs/' + stoppedRun.id + '/stop', {});
    assert.equal((await waitForRun(stoppedRun.id)).status, 'stopped');
    const { response: queued, data: job } = await send(projectUrl + '/drafts/compile', { name: 'fixture.tex', text: 'Fixture' });
    assert.equal(queued.status, 202);
    assert.equal((await request('/api/projects/research/compilations/' + job.id)).response.status, 404);
    assert.equal((await send(projectUrl + '/drafts/compile', { name: 'busy.tex', text: 'Fixture' })).response.status, 409);
    finishCompilation();
    let compilation;
    for (let attempt = 0; attempt < 100; attempt++) {
      compilation = (await request(projectUrl + '/compilations/' + job.id)).data;
      if (compilation.status !== 'running') break;
      await delay(20);
    }
    assert.equal(compilation.status, 'completed', compilation.error);
    const compiled = await fetch(address + projectUrl + '/files/' + compilation.file.id);
    assert.match(await compiled.text(), /^%PDF/);
    await app.close();
    app = createWorkbench({ directory, env: {} });
    address = await app.listen(0);
    const { data: restored } = await request(projectUrl);
    assert.equal(restored.files.length, 5);
    assert.equal(restored.papers[0].doi, paper.doi);
    assert.equal((await request(projectUrl + '/runs/' + run.id)).data.status, 'completed');
  } finally {
    finishCompilation();
    await app.close();
    const target = await realpath(directory);
    if (dirname(target) === temp && basename(target).startsWith('yanlu-test-')) {
      await rm(target, { recursive: true, force: true });
    }
  }
});
