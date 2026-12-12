import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { unzipSync } from 'fflate';
import { chromium } from 'playwright-core';
import { createWorkbench } from '../server.mjs';
import { documentText } from '../src/documents/document-text.mjs';

const browserPath = [process.env.YANLU_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(path => path && existsSync(path));
const compactWindowsFonts = process.platform === 'win32' && ['arial.ttf', 'arialbd.ttf', 'simhei.ttf']
  .every(name => existsSync(join(process.env.WINDIR || 'C:/Windows', 'Fonts', name)));

test('the saved figure downloads with pixels, original source, recipe, history, and standalone offline replay',
  { timeout: 25_000 }, async t => {
    const temp = await realpath(tmpdir());
    const directory = await mkdtemp(join(temp, 'yanlu-figure-test-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === temp && basename(path).startsWith('yanlu-figure-test-')) await rm(path, { recursive: true, force: true });
    });
    const origin = await app.listen(0);
    const base = origin + '/api/projects/research';
    const bytes = Buffer.from('批号,产量\nA,12\nB,28\n');
    const uploaded = await fetch(base + '/files?name=data.csv', {
      method: 'POST', body: bytes, headers: { 'Content-Type': 'application/octet-stream' },
    });
    assert.equal(uploaded.status, 201);
    const input = await uploaded.json();
    const chart = { fileId: input.id, kind: 'line', x: '批号', y: '产量', title: '样本产量' };
    const save = async details => {
      const response = await fetch(base + '/charts', {
        method: 'POST', body: JSON.stringify(details), headers: { 'Content-Type': 'application/json' },
      });
      assert.equal(response.status, 201);
      return response.json();
    };
    const v1 = await save(chart);
    const v2 = await save({ ...chart, title: '样本产量 </script>', parent: v1.id, yScale: 'log',
      annotations: [{ x: .2, y: .3, width: .1, height: .15, note: '校对结果' }] });
    const url = base + '/files/' + v2.id + '/bundle';
    let zip;
    if (browserPath) {
      browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
      const page = await browser.newPage({ acceptDownloads: true });
      await page.goto(origin);
      await page.getByRole('button', { name: v2.name, exact: true }).click();
      const [bundle] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: '下载复现包' }).click()]);
      zip = await readFile(await bundle.path());
    } else {
      const response = await fetch(url);
      assert.equal(response.status, 200);
      zip = new Uint8Array(await response.arrayBuffer());
    }
    const entries = unzipSync(zip);
    assert.deepEqual(Buffer.from(entries['source.csv']), bytes);
    assert.equal(Buffer.from(entries['figure.png']).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    const png = Buffer.from(entries['figure.png']);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1440, 820]);
    const pdf = Buffer.from(entries['figure.pdf']);
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    if (compactWindowsFonts) assert.ok(pdf.length < 8 * 1024 * 1024);
    const labels = await documentText({ name: 'figure.pdf', data: pdf });
    assert.match(labels, /校对结果/);
    const chartData = JSON.parse(Buffer.from(entries['chart.json']));
    assert.equal(chartData.yScale, 'log');
    assert.equal(chartData.annotations[0].note, '校对结果');
    const history = JSON.parse(Buffer.from(entries['history.json']));
    assert.deepEqual(history.map(item => item.id), [v2.id, v1.id]);
    const manifest = JSON.parse(Buffer.from(entries['manifest.json']));
    for (const [name, digest] of Object.entries(manifest.files)) {
      assert.equal(createHash('sha256').update(entries[name]).digest('hex'), digest);
    }
    if (browser) {
      const reproduction = join(directory, 'replay.html');
      await writeFile(reproduction, entries['reproduce.html']);
      const context = await browser.newContext({ offline: true });
      const offline = await context.newPage();
      await offline.goto(pathToFileURL(reproduction).href);
      const figure = offline.getByRole('img', { name: chartData.title, exact: true });
      await figure.waitFor();
      assert.equal(await figure.evaluate(canvas => canvas.getContext('2d').getImageData(0, 0, 1, 1).data[3]), 255);
      await context.close();
    }
    assert.equal((await fetch(base + '/files/' + input.id, { method: 'DELETE' })).status, 200);
    const noSource = unzipSync(new Uint8Array(await fetch(url).then(response => response.arrayBuffer())));
    assert.equal(noSource['source.csv'], undefined);
    assert.equal(JSON.parse(Buffer.from(noSource['manifest.json'])).source.archivePath, null);
  });

test('a forest plot carries its intervals, log axis, reference and annotation through versioned offline export',
  { timeout: 32_000 }, async t => {
    const root = await realpath(tmpdir());
    const directory = await mkdtemp(join(root, 'yanlu-forest-test-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const target = await realpath(directory);
      if (dirname(target) === root && basename(target).startsWith('yanlu-forest-test-')) await rm(target, { recursive: true, force: true });
    });
    const origin = await app.listen(0);
    const base = origin + '/api/projects/research';
    const rows = Array.from({ length: 16 }, (_item, index) =>
      ['Field Group ' + (index + 1), 1.75, 0.5 + index / 32, 2.5 + index / 16].join(','));
    const csv = Buffer.from('Group,Effect,Low,High\n' + [...rows, 'Unordered,2,3,1', 'Nonpositive,1,0,2'].join('\n') + '\n');
    const upload = await fetch(base + '/files?name=intervals.csv', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: csv,
    });
    assert.equal(upload.status, 201);
    const { id: fileId } = await upload.json();
    const input = { fileId, kind: 'forest', title: 'Field Estimates', x: 'Group', y: 'Effect', lower: 'Low', upper: 'High', yScale: 'log' };
    const post = async (payload, status) => {
      const response = await fetch(base + '/charts', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      assert.equal(response.status, status, await response.clone().text());
      return response.json();
    };
    await post({ ...input, lower: 'High' }, 400);
    await post({ ...input, reference: 0 }, 400);
    let saved;
    let page;
    if (browserPath) {
      browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
      page = await browser.newPage({ acceptDownloads: true });
      await page.goto(origin);
      await page.locator('[data-tab="charts"]').click();
      await page.locator('#csv-file').selectOption(fileId);
      await page.locator('#chart-kind').selectOption('forest');
      await page.locator('#chart-y').selectOption('Effect');
      await page.locator('#chart-lower').selectOption('Low');
      await page.locator('#chart-upper').selectOption('High');
      await page.locator('#chart-title').fill(input.title);
      await page.locator('#chart-scale').selectOption('log');
      const pending = page.waitForResponse(reply => reply.url() === base + '/charts' && reply.status() === 201);
      await page.locator('#create-chart').click();
      saved = await (await pending).json();
      const view = page.getByRole('img', { name: input.title, exact: true });
      await view.waitFor();
      assert.equal(await view.getAttribute('height'), '1056');
      await page.locator('#chart-edit').click();
      await page.locator('#chart-note').waitFor({ state: 'visible' });
      assert.equal(await page.locator('#chart-lower').inputValue(), 'Low');
      assert.equal(await page.locator('#chart-upper').inputValue(), 'High');
      assert.equal(await page.locator('#chart-reference').inputValue(), '1');
    } else saved = await post(input, 201);
    assert.equal(saved.chart.points.length, 16);
    assert.deepEqual(saved.chart.points[0], ['Field Group 1', 1.75, 0.5, 2.5]);
    assert.equal(saved.chart.reference, 1);
    assert.equal(saved.chart.skipped, 2);
    const revised = await post({ ...input, parent: saved.id, reference: 1.2,
      annotations: [{ x: .4, y: .2, width: .1, height: .12, note: 'Field check' }] }, 201);
    const bundle = await fetch(base + '/files/' + revised.id + '/bundle');
    assert.equal(bundle.status, 200);
    const files = unzipSync(new Uint8Array(await bundle.arrayBuffer()));
    const stored = JSON.parse(Buffer.from(files['chart.json']));
    assert.equal(stored.reference, 1.2);
    assert.equal((await fetch(base + '/files/' + saved.id + '/chart').then(reply => reply.json())).reference, 1);
    assert.deepEqual(JSON.parse(Buffer.from(files['history.json'])).map(item => item.id), [revised.id, saved.id]);
    assert.deepEqual(Buffer.from(files['source.csv']), csv);
    const png = Buffer.from(files['figure.png']);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1440, 1056]);
    assert.equal(JSON.parse(Buffer.from(files['manifest.json'])).pdf.heightPoints, 528);
    if (compactWindowsFonts) assert.ok(files['figure.pdf'].length < 8 * 1024 * 1024);
    const labels = await documentText({ name: 'figure.pdf', data: Buffer.from(files['figure.pdf']) });
    assert.match(labels, /Field Group 16/);
    assert.match(labels, /Field check/);
    assert.match(labels, /1\.75/);
    if (browser) {
      const replay = join(directory, 'forest.html');
      await writeFile(replay, files['reproduce.html']);
      const context = await browser.newContext({ offline: true });
      const offline = await context.newPage();
      await offline.goto(pathToFileURL(replay).href);
      const figure = offline.getByRole('img', { name: input.title, exact: true });
      await figure.waitFor();
      const pixels = await figure.evaluate(canvas => {
        const rgba = canvas.getContext('2d').getImageData(300, 150, 800, 740).data;
        let marks = 0;
        for (let i = 0; i < rgba.length; i += 4) if (rgba[i + 1] > rgba[i] + 55 && rgba[i + 1] > rgba[i + 2] + 22) marks++;
        return marks;
      });
      assert.ok(pixels > 100);
      await context.close();
    }
  });

test('Chromium chart handoff pins CSV and parent versions and carries unsaved boxes through the assistant',
  { timeout: 35_000, skip: !browserPath }, async t => {
    const temp = await realpath(tmpdir());
    const directory = await mkdtemp(join(temp, 'yanlu-figure-handoff-'));
    const modelCalls = [];
    let original;
    let substitute;
    let chart;
    const tool = (name, args, id) => Response.json({ choices: [{ message: {
      tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    } }] });
    const app = createWorkbench({ directory, env: { OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
      OPENAI_MODEL: 'chart-revision-test', YANLU_MODEL_STREAM: '0',
    }, fetcher: async (_url, request) => {
      modelCalls.push(JSON.parse(request.body));
      const specification = { kind: 'line', x: '批次', y: '结果', title: '调整后' };
      if (modelCalls.length === 1) return tool('read_chart', { file_id: chart.id }, 'read-figure');
      if (modelCalls.length === 2) return tool('create_chart', { ...specification, file_id: substitute.id, parent: chart.id }, 'wrong-source');
      if (modelCalls.length === 3) return tool('create_chart', { ...specification, file_id: original.id }, 'revise-figure');
      if (modelCalls.length === 5) return tool('create_chart', { ...specification, title: '另一个数据版本',
        file_id: substitute.id,
      }, 'new-figure');
      return Response.json({ choices: [{ message: { content: '图表已修订。' } }] });
    } });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === temp && basename(path).startsWith('yanlu-figure-handoff-')) await rm(path, { recursive: true, force: true });
    });
    const origin = await app.listen(0);
    const project = origin + '/api/projects/research';
    async function upload(content) {
      const res = await fetch(project + '/files?name=study.csv', {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: content,
      });
      assert.equal(res.status, 201);
      return res.json();
    }
    async function post(path, input, status) {
      const res = await fetch(project + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
      });
      assert.equal(res.status, status, await res.clone().text());
      return res.json();
    }
    original = await upload('批次,结果\nA,8\nB,13\n');
    chart = await post('/charts', { fileId: original.id, title: '原始科研图', x: '批次', y: '结果', kind: 'line' }, 201);
    await post('/runs', { prompt: 'invalid', chartRevision: { fileId: chart.id,
      annotations: [{ x: .8, y: .2, width: .4, height: .3, note: '超出画布' }],
    } }, 400);
    assert.equal(modelCalls.length, 0);
    browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
    const page = await browser.newPage();
    await page.goto(origin);
    await page.getByRole('button', { name: chart.name, exact: true }).click();
    await page.getByRole('button', { name: '画框标注' }).click();
    await page.getByRole('button', { name: '结束标注' }).waitFor();
    const canvas = page.locator('#plot');
    await canvas.scrollIntoViewIfNeeded();
    const bounds = await canvas.boundingBox();
    page.once('dialog', dialog => dialog.accept('保留此处的观测值'));
    await page.mouse.move(bounds.x + bounds.width * .2, bounds.y + bounds.height * .3);
    await page.mouse.down();
    await page.mouse.move(bounds.x + bounds.width * .45, bounds.y + bounds.height * .55);
    await page.mouse.up();
    await page.getByText('保留此处的观测值', { exact: false }).waitFor();
    await page.getByRole('button', { name: '交给助手修订' }).click();
    await page.locator('#task-attachments').getByRole('button', { name: /原始科研图/ }).waitFor();
    substitute = await upload('批次,结果\nA,800\nB,1300\n');
    const queued = page.waitForResponse(res => res.url() === project + '/runs' && res.request().method() === 'POST');
    await page.getByRole('button', { name: '运行任务' }).click();
    const started = await queued;
    const startedBody = await started.text();
    assert.equal(started.status(), 202, startedBody);
    const runPath = project + '/runs/' + JSON.parse(startedBody).id;
    let run;
    for (let attempt = 0; attempt < 100; attempt++) {
      run = await fetch(runPath).then(res => res.json());
      if (['completed', 'failed', 'stopped'].includes(run.status)) break;
      await pause(40);
    }
    assert.equal(run.status, 'completed', JSON.stringify(run.events));
    const { annotations, fileId, sourceId } = run.preferences.chartRevision;
    assert.equal(fileId, chart.id);
    assert.equal(sourceId, original.id);
    assert.equal(annotations.length, 1);
    assert.equal(annotations[0].note, '保留此处的观测值');
    for (const [name, expected] of Object.entries({ x: .2, y: .3, width: .25, height: .25 })) {
      assert.ok(Math.abs(annotations[0][name] - expected) < .01, name);
    }
    const originalContext = modelCalls[0].messages.at(-1).content;
    assert.ok(originalContext.includes(JSON.stringify(annotations)));
    assert.ok(originalContext.includes(`create_chart，file_id 填 CSV 版本 ${original.id}，parent 填图表版本 ${chart.id}`));
    const inspected = JSON.parse(modelCalls[1].messages.find(item => item.tool_call_id === 'read-figure').content);
    assert.deepEqual(inspected.requested_annotations, annotations);
    const mismatch = modelCalls[2].messages.find(item => item.tool_call_id === 'wrong-source').content;
    assert.match(mismatch, /提交时选定/);
    assert.ok(mismatch.includes(`file_id 设置为 ${original.id}，parent 设置为 ${chart.id}`));
    const output = run.events.flatMap(item => item.detail?.files ?? []).find(file => file.kind === 'chart');
    assert.ok(output);
    const chartUrl = project + '/files/' + output.id;
    const revised = await fetch(chartUrl + '/chart').then(res => res.json());
    assert.deepEqual(revised.points, [['A', 8], ['B', 13]]);
    assert.deepEqual(revised.annotations, annotations);
    const archive = unzipSync(new Uint8Array(await fetch(chartUrl + '/bundle').then(res => res.arrayBuffer())));
    assert.equal(Buffer.from(archive['source.csv']).toString(), '批次,结果\nA,8\nB,13\n');
    assert.deepEqual(JSON.parse(Buffer.from(archive['history.json'])).map(item => item.id), [output.id, chart.id]);

    const handoff = await post('/runs/' + run.id + '/messages', { id: 'late-chart-request', handoff: true,
      text: '请使用新数据另外生成一张图。' }, 202);
    assert.equal(handoff.status, 'forwarded');
    let followup;
    for (let attempt = 0; attempt < 100; attempt++) {
      followup = await fetch(project + '/runs/' + handoff.followup).then(res => res.json());
      if (['completed', 'failed', 'stopped'].includes(followup.status)) break;
      await pause(40);
    }
    assert.equal(followup.status, 'completed', JSON.stringify(followup.events));
    assert.equal(followup.preferences.chartRevision, undefined);
    const additional = followup.events.flatMap(item => item.detail?.files ?? []).find(file => file.kind === 'chart');
    assert.ok(additional);
    const other = await fetch(project + '/files/' + additional.id + '/chart').then(res => res.json());
    assert.deepEqual(other.points, [['A', 800], ['B', 1300]]);
  });
