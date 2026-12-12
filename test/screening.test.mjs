import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { unzipSync } from 'fflate';
import { chromium } from 'playwright-core';
import { parseCsv } from '../src/figures/csv.mjs';
import { createWorkbench } from '../server.mjs';
import { createStore } from '../src/storage/store.mjs';

const executable = [process.env.YANLU_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(path => path && existsSync(path));

test('batch literature screening keeps stages and project ownership separate and exports decisions',
  { timeout: 30_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const directory = await mkdtemp(join(temporary, 'yanlu-screening-test-'));
    let app;
    let origin;
    let browser;
    const start = async () => {
      app = createWorkbench({ directory, env: {} });
      origin = await app.listen(0);
    };
    await start();
    t.after(async () => {
      await browser?.close();
      await app?.close();
      const path = await realpath(directory);
      if (dirname(path) === temporary && basename(path).startsWith('yanlu-screening-test-')) await rm(path, { recursive: true, force: true });
    });
    const project = '/api/projects/research';
    const request = async (path, body, status = 200) => {
      const response = await fetch(origin + path, body === undefined ? undefined : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result;
    };
    const article = await request(project + '/papers', { doi: '10.1234/A', title: 'Control cohort, first stage' }, 201);
    const second = await request(project + '/papers', { pmid: '47', title: '=study record' }, 201);
    if (executable) {
      browser = await chromium.launch({ executablePath: executable, chromiumSandbox: true });
      const page = await browser.newPage();
      await page.goto(origin);
      await page.locator('[data-tab="library"]').click();
      await page.locator('#screening-select').click();
      await page.locator('#screening-reason').fill('符合摘要条件');
      await page.locator('#screening-apply').click();
      await page.getByText(/已纳入 2/).waitFor();
      await page.locator('#screening-stage').selectOption('fulltext');
      await page.getByText(/待筛查 2/).waitFor();
      await browser.close();
      browser = null;
    } else {
      await request(project + '/papers/screen', { ids: [article.id, second.id], decision: 'include', reason: '符合摘要条件' });
    }
    const elsewhere = await request('/api/projects', { name: 'Separate project' }, 201);
    const other = await request('/api/projects/' + elsewhere.id + '/papers', { doi: '10.1234/other', title: 'Other project record' }, 201);
    await request(project + '/papers/screen', { ids: [article.id, other.id], decision: 'exclude' }, 400);
    await request(project + '/papers/screen', {
      ids: [article.id, article.id], stage: 'fulltext', decision: 'exclude', reason: '="No eligible outcome"',
    });
    await request(project + '/papers', { doi: '10.1234/a', title: 'Updated cohort' }, 201);
    await app.close();
    app = null;
    await start();
    const reviews = (await request(project)).screening;
    assert.equal(reviews.length, 3);
    assert.equal(reviews.find(item => item.id === article.id && item.stage === 'abstract').decision, 'include');
    assert.equal(reviews.find(item => item.id === article.id && item.stage === 'fulltext').decision, 'exclude');
    const exported = await fetch(origin + project + '/papers/screen/export?stage=fulltext');
    assert.match(exported.headers.get('content-type'), /text\/csv/);
    const { columns, records } = parseCsv(await exported.text());
    const title = columns.indexOf('title');
    const reason = columns.indexOf('reason');
    assert.ok(records.some(row => row[title] === "'=study record"));
    assert.ok(records.some(row => row[reason] === "'=\"No eligible outcome\""));
    const delivery = await request(project + '/deliveries', {}, 201);
    const raw = await fetch(origin + project + '/files/' + delivery.id).then(response => response.arrayBuffer());
    const archive = unzipSync(new Uint8Array(raw));
    assert.equal(JSON.parse(Buffer.from(archive['screening.json'])).length, 3);
  });

test('model screening is opt-in, checks evidence by stage, and keeps the human decision', { timeout: 22_000 }, async t => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-screening-test-'));
  const calls = [];
  const saved = { id: '10.1234/has-evidence', decision: 'include', reason: '符合任务预定纳入标准' };
  const human = { id: '10.1234/human', decision: 'include', reason: '模型自动纳入' };
  const noText = { id: '10.1234/no-abstract', decision: 'include', reason: '待查' };
  const stages = [
    ['record_screening', { stage: 'abstract', records: [saved] }],
    ['list_library', { paper_ids: [human.id, saved.id, noText.id] }],
    ['record_screening', { stage: 'abstract', records: [human, saved, noText] }],
    ['record_screening', { stage: 'fulltext', records: [saved] }],
    ['read_open_text', { pmcid: 'PMC42' }],
    ['record_screening', { stage: 'fulltext', records: [saved] }],
  ];
  const app = createWorkbench({
    directory, env: { OPENAI_BASE_URL: 'http://127.0.0.1:9999/v1', OPENAI_MODEL: 'fixture', YANLU_MODEL_STREAM: '0' },
    fullText: async () => ({ text: 'Full text confirms the sample and inclusion criteria.', sourceUrl: 'https://europepmc.org/articles/PMC42' }),
    fetcher: async (_url, init) => {
      const request = JSON.parse(init.body);
      const enabled = request.messages.findLast(message => message.role === 'user')?.content === 'Authorized evidence review';
      const replies = request.messages.filter(message => message.role === 'tool');
      const offered = request.tools?.some(tool => tool.function.name === 'record_screening');
      calls.push({ enabled, offered, replies });
      const next = (enabled ? stages : stages.slice(0, 1))[replies.length];
      const message = next ? { tool_calls: [{ id: 'screen-' + replies.length, type: 'function', function: {
        name: next[0], arguments: JSON.stringify(next[1]),
      } }] } : { content: 'Screening reviewed.' };
      return Response.json({ choices: [{ message }] });
    },
  });
  t.after(async () => {
    await app.close();
    const path = await realpath(directory);
    if (dirname(path) === temp && basename(path).startsWith('yanlu-screening-test-')) await rm(path, { recursive: true, force: true });
  });
  const origin = await app.listen(0);
  const base = origin + '/api/projects/research';
  async function send(path, data, status = 200) {
    const response = await fetch(base + path, !data ? undefined : {
      method: 'POST', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' },
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  async function run(prompt, allowScreening) {
    const started = await send('/runs', { prompt, allowScreening }, 202);
    return finish(started.id);
  }
  async function finish(id) {
    for (let n = 0; n < 80; n++) {
      const result = await send('/runs/' + id);
      if (result.status === 'completed') return result;
      assert.ok(['queued', 'running'].includes(result.status), result.error ?? result.status);
      await delay(25);
    }
    assert.fail('Screening task did not finish');
  }
  await send('/papers', { doi: saved.id, pmcid: 'PMC42', title: 'Eligible paper', abstract: 'Matches the selection.' }, 201);
  await send('/papers', { doi: human.id, title: 'Manual review', abstract: 'Evidence' }, 201);
  await send('/papers', { doi: noText.id, title: 'Missing background' }, 201);
  await send('/papers/screen', { ids: [human.id], decision: 'exclude', reason: '人工选择排除' });
  const disabled = await run('Unauthorized request', false);
  assert.ok(disabled.events.some(event => event.detail?.output?.includes('该工具在当前任务中不可用')));
  assert.equal((await send('')).screening.length, 1);
  const result = await run('Authorized evidence review', true);
  assert.equal(result.preferences.allowScreening, true);
  const context = calls.filter(call => call.enabled).at(-1);
  assert.equal(context.offered, true);
  assert.equal(calls[0].offered, false);
  const replies = context.replies.map(reply => JSON.parse(reply.content));
  assert.deepEqual(replies[0].saved, []);
  assert.deepEqual(replies[2].saved, [saved.id]);
  assert.equal(replies[2].skipped.length, 2);
  assert.deepEqual(replies[3].saved, []);
  assert.match(replies[3].skipped[0].reason, /尚未读取/);
  assert.deepEqual(replies[5].saved, [saved.id]);
  const records = (await send('')).screening;
  assert.equal(records.length, 3);
  assert.equal(records.find(record => record.id === human.id).reason, '人工选择排除');
  assert.match(records.find(record => record.id === saved.id && record.stage === 'fulltext').reviewer, /模型筛查/);

  const late = await send('/runs/' + result.id + '/messages', {
    id: 'screening-late-supplement', text: 'A separate review request', handoff: true,
  }, 202);
  assert.equal(late.status, 'forwarded');
  const followup = await finish(late.followup);
  assert.equal(followup.preferences.allowScreening, undefined);
  assert.ok(followup.events.some(event => event.detail?.output?.includes('该工具在当前任务中不可用')));
  assert.equal(calls.at(-1).offered, false);
  assert.deepEqual((await send('')).screening, records);
});

test('model screening requires a complete current abstract even if only its tail changes', { timeout: 15_000 }, async t => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-screening-test-'));
  const id = '10.1234/versioned-screening';
  const prefix = 'The shared introduction describes the methods. '.repeat(16);
  const original = prefix + 'All inclusion criteria were met.';
  const replacement = prefix + 'An exclusion criterion was subsequently confirmed.';
  const shorterRead = { paper_ids: [id] };
  const fullRead = { ...shorterRead, full_abstracts: true };
  const record = (decision, reason) => ({ stage: 'abstract', records: [{ id, decision, reason }] });
  const steps = [
    ['list_library', shorterRead],
    ['record_screening', record('include', 'Premature proposal based on an excerpt')],
    ['list_library', fullRead],
    ['record_screening', record('include', 'Proposal based on the original abstract')],
    ['list_library', fullRead],
    ['record_screening', record('exclude', 'Updated abstract confirms an exclusion criterion')],
  ];
  let project;
  const app = createWorkbench({ directory, env: {
    OPENAI_BASE_URL: 'http://127.0.0.1:9999/v1', OPENAI_MODEL: 'fixture', YANLU_MODEL_STREAM: '0',
  }, fetcher: async (_url, init) => {
    const request = JSON.parse(init.body);
    const step = request.messages.filter(message => message.role === 'tool').length;
    if (step === 3) await send('/papers', { doi: id, title: 'Versioned fixture', abstract: replacement }, 201);
    const action = steps[step];
    const message = action ? { tool_calls: [{ id: 'version-' + step, type: 'function', function: {
      name: action[0], arguments: JSON.stringify(action[1]),
    } }] } : { content: 'Screening reviewed.' };
    return Response.json({ choices: [{ message }] });
  } });
  t.after(async () => {
    await app.close();
    const path = await realpath(directory);
    if (dirname(path) === temp && basename(path).startsWith('yanlu-screening-test-')) await rm(path, { recursive: true, force: true });
  });
  project = await app.listen(0) + '/api/projects/research';
  async function send(path, data, status = 200) {
    const response = await fetch(project + path, data === undefined ? undefined : {
      method: 'POST', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' },
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  await send('/papers', { doi: id, title: 'Versioned fixture', abstract: original }, 201);
  const started = await send('/runs', { prompt: 'Review each returned abstract', allowScreening: true }, 202);
  let task;
  for (let attempt = 0; attempt < 100; attempt++) {
    task = await send('/runs/' + started.id);
    if (task.status !== 'running' && task.status !== 'queued') break;
    await delay(25);
  }
  assert.equal(task.status, 'completed', task.error);
  const replies = task.events.filter(event => event.detail?.output).map(event => JSON.parse(event.detail.output));
  assert.equal(replies[0].papers[0].abstract.length, 600);
  assert.equal(replies[0].papers[0].abstractTruncated, true);
  assert.deepEqual(replies[1].saved, []);
  assert.equal(replies[2].papers[0].abstract, original);
  assert.deepEqual(replies[3].saved, []);
  assert.match(replies[3].skipped[0].reason, /full_abstracts/);
  assert.equal(replies[4].papers[0].abstract, replacement);
  assert.deepEqual(replies[5].saved, [id]);
  const { screening } = await send('');
  assert.deepEqual(screening.map(({ id, decision, reason }) => ({ id, decision, reason })), [
    { id, decision: 'exclude', reason: 'Updated abstract confirms an exclusion criterion' },
  ]);
});

test('reopening clears inherited screening permission from unfinished automatic followups only', async t => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-screening-test-'));
  let store = createStore(directory);
  t.after(async () => {
    store.close();
    const path = await realpath(directory);
    if (dirname(path) === temp && basename(path).startsWith('yanlu-screening-test-')) await rm(path, { recursive: true, force: true });
  });
  const project = 'research';
  const plan = { screeningReviewer: 'historical editor · 模型筛查' };
  const parent = store.startRun(project, 'Authorized parent', 'fixture', { allowScreening: true }, plan, true);
  store.finish(parent, 'completed');
  const preferences = { parent, allowScreening: true };
  const automatic = store.startRun(project, 'Previously forwarded message', 'fixture', preferences, plan, true);
  const manual = store.startRun(project, 'Explicitly authorized followup', 'fixture', preferences, plan, true);
  const message = store.queueResearchMessage(parent, 'historical-handoff', null, 'Previously forwarded message');
  store.linkResearchMessages(parent, [message], automatic);
  const finished = store.startRun(project, 'Finished forwarded message', 'fixture', preferences, plan, true);
  const older = store.queueResearchMessage(parent, 'finished-handoff', null, 'Finished forwarded message');
  store.linkResearchMessages(parent, [older], finished);
  store.finish(finished, 'completed');
  store.close();
  store = createStore(directory);
  store.recover();

  assert.equal(store.researchCheckpoint(automatic).plan.screeningReviewer, undefined);
  assert.equal(store.readRun(project, automatic).preferences.allowScreening, undefined);
  assert.equal(store.researchCheckpoint(manual).plan.screeningReviewer, plan.screeningReviewer);
  for (const id of [parent, manual, finished]) {
    assert.equal(store.readRun(project, id).preferences.allowScreening, true);
  }
});
