import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createCanvas } from '@napi-rs/canvas';
import { chromium } from 'playwright-core';
import { createWorkbench } from '../server.mjs';
import { notebookOutputWidget, updateNotebookOutputs } from '../src/notebooks/notebook-preview.mjs';
import { notebookWidgetStateMime, notebookWidgetViewMime } from '../src/notebooks/notebook-widgets.mjs';

const executable = [process.env.YANLU_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(path => path && existsSync(path));

test('Jupyter preview and versioned cell edits preserve stored outputs and unrelated notebook bytes', { timeout: 27_000 }, async t => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-notebook-test-'));
  const app = createWorkbench({ directory, env: {} });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const path = await realpath(directory);
    if (dirname(path) === temp && basename(path).startsWith('yanlu-notebook-test-')) await rm(path, { recursive: true, force: true });
  });
  const origin = await app.listen(0);
  const project = origin + '/api/projects/research';
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==';
  const notebook = { nbformat: 4, nbformat_minor: 5, metadata: { language_info: { name: 'python' }, precise: 'integer-marker' }, cells: [
    { cell_type: 'markdown', source: ['# 离线实验\n', '\n', '使用已有的汇总结果。'] },
    { cell_type: 'code', execution_count: 4, source: "print('run marker')", outputs: [
      { output_type: 'stream', name: 'stdout', text: '已有结果 42\n' },
      { output_type: 'display_data', data: { 'image/png': image, 'text/html': '<script src="https://example.invalid/app.js"></script>' } },
      { output_type: 'error', ename: 'ValueError', evalue: 'record from earlier', traceback: ['\u001b[31mStored failure\u001b[0m'] },
    ] },
  ] };
  const original = '\ufeff' + JSON.stringify(notebook, null, 2).replace('"integer-marker"', '9223372036854775807') + '\n';
  const response = await fetch(project + '/files?name=analysis.ipynb', {
    method: 'POST', body: original, headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(response.status, 201);
  const file = await response.json();
  const preview = await fetch(project + '/files/' + file.id + '/notebook');
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get('content-security-policy'), /default-src 'none'.*sandbox allow-same-origin/);
  assert.doesNotMatch(preview.headers.get('content-security-policy'), /allow-scripts/);
  const html = await preview.text();
  assert.match(html, /数据|已有的汇总结果/);
  assert.doesNotMatch(html, /example\.invalid|<script/);
  const text = await fetch(project + '/files/' + file.id + '/text').then(result => result.json());
  assert.match(text.text, /print\('run marker'\)/);
  assert.match(text.text, /已有结果 42/);
  assert.match(text.text, /Stored failure/);
  assert.doesNotMatch(text.text, /\x1b/);
  const cells = project + '/files/' + file.id + '/cells';
  const index = await fetch(cells).then(result => result.json());
  assert.deepEqual(index.cells, [{ index: 0, type: 'markdown' }, { index: 1, type: 'code' }]);
  assert.equal((await fetch(cells + '?index=2')).status, 400);
  if (!executable) return;
  browser = await chromium.launch({ executablePath: executable, chromiumSandbox: true });
  const page = await browser.newPage();
  const remote = [];
  page.on('request', request => { if (!request.url().startsWith(origin + '/') && !request.url().startsWith('data:')) remote.push(request.url()); });
  await page.goto(origin);
  await page.getByRole('button', { name: 'analysis.ipynb', exact: true }).click();
  const view = page.frameLocator('#preview-media');
  await view.getByRole('heading', { name: '离线实验' }).waitFor();
  await view.getByText('已有结果 42').waitFor();
  const picture = view.getByRole('img', { name: '单元输出图' });
  await picture.evaluate(element => element.scrollIntoView());
  assert.equal(await picture.evaluate(async element => { await element.decode(); return element.naturalWidth; }), 2);
  await page.getByRole('button', { name: '编辑 Notebook 单元' }).click();
  const field = page.getByRole('textbox', { name: '单元源码' });
  assert.match(await field.inputValue(), /# 离线实验/);
  const onCell = page.waitForResponse(cells + '?index=1');
  await page.getByRole('combobox', { name: '单元', exact: true }).selectOption('1');
  await onCell;
  const source = "print('edited result')\n";
  await field.fill(source);
  const put = page.waitForResponse(result => result.url() === cells && result.request().method() === 'POST');
  await page.getByRole('button', { name: '保存单元的新版本' }).click();
  const save = await put;
  assert.equal(save.status(), 201);
  const saved = await save.json();
  assert.equal(saved.previous, file.id);
  const newFile = await fetch(project + '/files/' + saved.id).then(result => result.arrayBuffer());
  assert.deepEqual(Buffer.from(newFile), Buffer.from(original.replace(JSON.stringify(notebook.cells[1].source), JSON.stringify(source))));
  const oldFile = await fetch(project + '/files/' + file.id).then(result => result.arrayBuffer());
  assert.deepEqual(Buffer.from(oldFile), Buffer.from(original));
  await view.getByText(/edited result/).waitFor();
  await view.getByText('已有结果 42').waitFor();
  const result = await fetch(cells, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ index: 0, source: '# conflict' }) });
  assert.equal(result.status, 409);
  assert.deepEqual(remote, []);
});

const code = (source, id) => ({ cell_type: 'code', id, metadata: {}, source, execution_count: null, outputs: [] });
const notebookData = (cells, metadata = { kernelspec: { name: 'python3', language: 'python' } }) =>
  ({ nbformat: 4, nbformat_minor: 5, cells, metadata });

async function notebookFixture(t, extra = {}, options = {}) {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-notebook-run-'));
  const env = { YANLU_EMBEDDED: '1', YANLU_BROWSER_BIN: executable, ...extra };
  let app = createWorkbench({ ...options, directory, env });
  let origin = await app.listen(0);
  const path = '/api/projects/research';
  t.after(async () => {
    try { await app.close(); }
    finally {
      const item = await realpath(directory);
      if (dirname(item) === temp && basename(item).startsWith('yanlu-notebook-run-')) await rm(item, { recursive: true, force: true });
    }
  });
  const request = (url, options) => fetch(origin + url, options);
  const post = (url, body, cookie) => request(url, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) }, body: JSON.stringify(body) });
  return {
    path, request, post, origin,
    async restart() {
      await app.close();
      app = createWorkbench({ ...options, directory, env });
      origin = await app.listen(0);
    },
    async upload(name, body, cookie) {
      const response = await request(path + '/files?name=' + encodeURIComponent(name), {
        method: 'POST', body, headers: { 'Content-Type': 'application/octet-stream', ...(cookie && { Cookie: cookie }) },
      });
      assert.equal(response.status, 201);
      return response.json();
    },
    async run(file, options = {}, cookie) {
      const response = await post(path + '/files/' + file.id + '/execute', options, cookie);
      assert.equal(response.status, 202, await response.clone().text());
      return (await response.json()).id;
    },
    async until(id, predicate, cookie) {
      for (let round = 0; round < 180; round++) {
        const response = await request(path + '/runs/' + id, { headers: cookie ? { Cookie: cookie } : {} });
        assert.equal(response.status, 200);
        const run = await response.json();
        if (predicate(run)) return run;
        await delay(85);
      }
      assert.fail('Notebook run did not reach its expected state');
    },
  };
}

const terminalRun = run => ['completed', 'failed', 'stopped'].includes(run.status);
const dispatched = run => run.events.some(event => event.text.startsWith('运行所选版本的 Python Notebook'));
const savedFiles = run => run.events.flatMap(event => event.detail?.files ?? []);

const widgetView = modelId => ({ version_major: 2, version_minor: 0, model_id: modelId });
const widgetState = state => ({ version_major: 2, version_minor: 0, state });
const widgetModel = (name, state) => ({
  model_name: name, model_module: '@jupyter-widgets/controls', model_module_version: '2.0.0', state,
});
const widgetOutput = modelId => ({ output_type: 'display_data', metadata: {}, data: { [notebookWidgetViewMime]: widgetView(modelId) } });

test('Notebook widget snapshots keep independent views and reject ambiguous metadata before merging', () => {
  const old = widgetModel('TextModel', { value: 'x'.repeat(480_000) });
  const recent = widgetModel('TextModel', { value: 'y'.repeat(480_000) });
  const original = notebookData([
    { ...code('display(old)', 'preserved'), execution_count: 5, outputs: [widgetOutput('old')] },
    code('display(new)', 'new'),
  ], { precision: 'replace-me', widgets: { [notebookWidgetStateMime]: widgetState({ old }), custom: true } });
  const bytes = Buffer.from('\ufeff' + JSON.stringify(original).replace('"replace-me"', '900719925474099312345'));
  const selected = [{ index: 1 }];
  const output = [{ index: 1, count: 6, outputs: [widgetOutput('new')] }];
  const additions = widgetState({ new: recent });
  const merged = updateNotebookOutputs(bytes, selected, output, additions);
  assert.match(merged.toString(), /"precision":900719925474099312345/);
  assert.equal(notebookOutputWidget(merged, 0, 0).graph.state.old.state.value, old.state.value);
  assert.equal(notebookOutputWidget(merged, 1, 0).graph.state.new.state.value, recent.state.value);
  assert.equal(JSON.parse(merged.toString().slice(1)).metadata.widgets.custom, true);
  for (const [from, to] of [['"state":{"old"', '"state":{},"state":{"old"'],
    ['"version_major":2,"version_minor":0,"state"', '"version_major":2,"version_major":2,"version_minor":0,"state"']]) {
    const conflicting = Buffer.from(bytes.toString().replace(from, to));
    assert.notDeepEqual(conflicting, bytes);
    assert.throws(() => updateNotebookOutputs(conflicting, selected, output, additions), /重复字段/);
  }
});

test('live Notebook widget callbacks are bound to a file version and replay without repeating the kernel request',
  { timeout: 15_000 }, async t => {
    const container = '4'.repeat(64);
    let interactions = 0;
    const fixture = await notebookFixture(t, {
      YANLU_EMBEDDED: '0', YANLU_COMPUTE: '1', YANLU_JUPYTER_KERNELS: '["python3"]',
    }, {
      computeTransport: async (_host, [command], options) => {
        if (command === 'info') return 'test-widget-engine';
        if (command === 'ps' || command === 'run' || command === 'rm') return container;
        assert.equal(command, 'exec');
        const input = JSON.parse(options.input);
        if (input.action === 'widget') {
          interactions++;
          assert.deepEqual(input, { action: 'widget', operation: input.operation, model: 'slider', trait: 'value', value: input.value });
          return JSON.stringify({ operation: input.operation, widgets: widgetState({
            slider: widgetModel('IntSliderModel', { value: input.value }),
            result: widgetModel('LabelModel', { value: String(input.value ** 2) }),
          }) });
        }
        return JSON.stringify({ operation: input.operation, rows: [{
          index: input.index, count: 1, truncated: false, outputs: [widgetOutput('slider'), widgetOutput('result')],
        }], widgets: widgetState({
          slider: widgetModel('IntSliderModel', { value: 3 }), result: widgetModel('LabelModel', { value: '9' }),
        }) });
      },
    });
    const { path, upload, post, request } = fixture;
    const bytes = Buffer.from(JSON.stringify(notebookData([code('display(slider, result)', 'widgets')])));
    const file = await upload('widget-runtime.ipynb', bytes);
    const address = id => path + '/files/' + id;
    const sessionAt = id => address(id) + '/session';
    const open = await post(sessionAt(file.id), { action: 'open', host: 'local', kernel: 'python3' });
    assert.equal(open.status, 201);
    const { id: session } = await open.json();
    const executed = await post(sessionAt(file.id), { action: 'execute', session, operation: randomUUID(), index: 0 });
    assert.equal(executed.status, 200, await executed.clone().text());
    const { file: first } = await executed.json();
    assert.match(await request(address(first.id) + '/notebook').then(response => response.text()), /data-widget-live/);
    const change = { action: 'widget', session, operation: randomUUID(), model: 'slider', trait: 'value', value: 4 };
    assert.equal((await post(sessionAt(file.id), change)).status, 409);
    assert.equal((await post(sessionAt(first.id), { ...change, session: randomUUID() })).status, 409);
    assert.equal((await post(sessionAt(first.id), { ...change, trait: 'min' })).status, 400);
    const changed = await post(sessionAt(first.id), change);
    assert.equal(changed.status, 200);
    const response = await changed.json();
    assert.equal(response.widgets.state.result.state.value, '16');
    assert.deepEqual(await post(sessionAt(first.id), change).then(answer => answer.json()), response);
    assert.equal((await post(sessionAt(first.id), { ...change, value: 6 })).status, 409);
    assert.equal(interactions, 1);
    for (let value = 5; value <= 17; value++) {
      assert.equal((await post(sessionAt(first.id), { ...change, operation: randomUUID(), value })).status, 200);
    }
    assert.equal((await post(sessionAt(first.id), change)).status, 409);
    assert.equal(interactions, 14);
    const saved = await post(sessionAt(first.id), { action: 'savewidgets', session });
    assert.equal(saved.status, 200);
    const updated = await saved.json();
    assert.equal(updated.previous, first.id);
    const view = async id => (await request(address(id)).then(reply => reply.json())).metadata.widgets[notebookWidgetStateMime];
    assert.equal((await view(first.id)).state.result.state.value, '9');
    assert.equal((await view(updated.id)).state.result.state.value, '289');
    assert.equal((await post(sessionAt(first.id), { action: 'savewidgets', session })).status, 409);
    assert.deepEqual(Buffer.from(await (await request(address(file.id))).arrayBuffer()), bytes);
  });

test('Notebook Plotly output saves both MIME types and supports isolated zoom, export and raster fallback', { timeout: 30_000 }, async t => {
  const fixture = await notebookFixture(t);
  const { origin, path, request, upload, run, until } = fixture;
  const mime = 'application/vnd.plotly.v1+json';
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==';
  const figure = {
    data: [{ type: 'scatter', mode: 'lines+markers', x: [0, 1, 2, 3, 4], y: [1, 3, 2, 4, 5] }],
    layout: { title: { text: 'Titration curve' } },
    frames: [{ name: 'comparison', data: [{ y: [2, 6, 4, 8, 10] }] }],
    config: { toImageButtonOptions: { format: 'png', filename: 'titration' } },
  };
  const bundle = { [mime]: figure, 'image/png': image, 'text/html': '<script>window.notebookScriptRan=true</script>' };
  const source = 'import json\n' +
    'display(json.loads(' + JSON.stringify(JSON.stringify(bundle)) + '), raw=True)\n';
  const savedCell = { ...code(source, 'interactive'), execution_count: 1, outputs: [
    { output_type: 'display_data', data: bundle, metadata: {} },
    { output_type: 'display_data', data: { [mime]: { data: {} }, 'image/png': image }, metadata: {} },
  ] };
  const original = Buffer.from(JSON.stringify(notebookData([savedCell])));
  const file = await upload('titration.ipynb', original);
  const address = path + '/files/' + file.id;
  const preview = await request(address + '/notebook');
  assert.match(preview.headers.get('content-security-policy'), /default-src 'none'.*frame-src 'self'/);
  const html = await preview.text();
  assert.doesNotMatch(html, /<script\b/);
  assert.match(html, /&lt;script&gt;window\.notebookScriptRan/);
  assert.match(html, /fallback=png/);
  assert.match(html, /<img[^>]*src="data:image\/png/);
  assert.equal((await request(address + '/figure?cell=0&output=1')).status, 404);
  const figurePage = await request(address + '/figure?cell=0&output=0&fallback=png');
  const figurePolicy = figurePage.headers.get('content-security-policy');
  assert.match(figurePolicy, /script-src 'nonce-[^']+'.*connect-src 'none'/);
  assert.doesNotMatch(figurePolicy, /allow-same-origin|unsafe-eval/);
  assert.match(await figurePage.text(), /id="figure-fallback"/);

  const done = await until(await run(file), terminalRun);
  assert.equal(done.status, 'completed', done.error);
  const [saved] = savedFiles(done);
  assert.equal(saved.previous, file.id);
  const version = await (await request(path + '/files/' + saved.id)).json();
  assert.deepEqual(version.cells[0].outputs[0].data, { [mime]: figure, 'image/png': image });
  assert.deepEqual(Buffer.from(await (await request(address)).arrayBuffer()), original);
  if (!executable) return;

  const browser = await chromium.launch({ executablePath: executable, chromiumSandbox: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const external = [];
  await page.route('**/*', route => {
    const url = route.request().url();
    if (url.startsWith(origin + '/') || /^(?:data|blob):/.test(url)) return route.continue();
    external.push(url);
    return route.abort();
  });
  await page.goto(origin);
  const button = page.locator('#files .file-row').filter({ has: page.locator('a[href="' + path + '/files/' + saved.id + '"]') })
    .getByRole('button', { name: 'titration.ipynb', exact: true });
  await button.click();
  const previewFrame = page.frameLocator('#preview-media');
  const chart = previewFrame.frameLocator('iframe[title="交互图"]');
  await previewFrame.locator('iframe[title="交互图"]').scrollIntoViewIfNeeded();
  await chart.locator('.gtitle').filter({ hasText: 'Titration curve' }).waitFor();
  const graph = chart.locator('#notebook-figure');
  const before = await graph.evaluate(element => ({
    range: [...element._fullLayout.xaxis.range],
    frames: element._transitionData._frames.map(frame => frame.name),
    isolated: (() => { try { void window.parent.document; return false; } catch (error) { return error.name === 'SecurityError'; } })(),
  }));
  assert.deepEqual(before.frames, ['comparison']);
  assert.equal(before.isolated, true);
  const axes = await chart.locator('.nsewdrag').boundingBox();
  assert.ok(axes);
  await page.mouse.move(axes.x + axes.width * 0.21, axes.y + axes.height * 0.28);
  await page.mouse.down();
  await page.mouse.move(axes.x + axes.width * 0.74, axes.y + axes.height * 0.73, { steps: 12 });
  await page.mouse.up();
  const after = await graph.evaluate(element => [...element._fullLayout.xaxis.range]);
  assert.ok(after[1] - after[0] < (before.range[1] - before.range[0]) * 0.8, JSON.stringify({ before, after }));
  assert.equal(await chart.locator('#figure-fallback').isVisible(), false);

  const exportButton = chart.locator('.modebar-btn[data-title="Download plot as a PNG"]');
  await exportButton.hover();
  const download = page.waitForEvent('download', { timeout: 6_000 });
  await exportButton.click();
  const chartFile = await download;
  assert.equal(chartFile.suggestedFilename(), 'titration.png');
  assert.equal(await chartFile.failure(), null);

  await page.locator('[data-close="preview-dialog"]').click();
  await page.route('**/notebook-plotly.js', route => route.abort());
  await button.click();
  await previewFrame.locator('iframe[title="交互图"]').scrollIntoViewIfNeeded();
  const fallback = chart.getByRole('img', { name: '单元输出图' });
  await fallback.waitFor();
  assert.equal(await fallback.evaluate(async img => { await img.decode(); return img.naturalWidth; }), 2);
  assert.deepEqual(external, []);
});

test('Jupyter execution only dispatches a kernel registered for the selected persistent host',
  { timeout: 11_000 }, async t => {
    const jobs = [];
    const fixture = await notebookFixture(t, { YANLU_EMBEDDED: '0' }, {
      computeTransport: async (host, args, options) => {
        jobs.push({ host, args, request: JSON.parse(options.input) });
        return JSON.stringify({ status: 0, stdout: '', stderr: '', assets: [{
          name: '.yanlu-notebook-outputs.json',
          data: Buffer.from(JSON.stringify([{ index: 0, count: 1, truncated: false,
            outputs: [{ output_type: 'stream', name: 'stdout', text: 'executed through kernel\n' }] }])).toString('base64'),
        }] });
      },
    });
    const { path, request, post, upload, run, until } = fixture;
    const rejected = await post('/api/hosts', { alias: 'kernel-host', notebookKernels: ['bash; echo unexpected'] });
    assert.equal(rejected.status, 400);
    const registration = await post('/api/hosts', { alias: 'kernel-host', image: 'laboratory/notebooks:1', notebookKernels: ['bash', 'python3'] });
    assert.equal(registration.status, 201);
    const host = await registration.json();
    await fixture.restart();
    assert.deepEqual((await request('/api/hosts').then(response => response.json())).find(item => item.id === host.id).notebookKernels,
      ['bash', 'python3']);
    const file = await upload('research-bash.ipynb', JSON.stringify(notebookData([
      code('printf "bash-specific %s" "${BASH_VERSION}"', 'bash'),
    ], { kernelspec: { name: 'bash', display_name: 'Bash', language: 'bash' } })));
    const address = path + '/files/' + file.id;
    const cells = await request(address + '/cells').then(response => response.json());
    assert.equal(cells.kernel, 'bash');
    assert.equal((await post(address + '/execute', { host: host.id, kernel: 'unregistered' })).status, 400);
    assert.equal((await post(address + '/execute', { host: host.id, kernel: '' })).status, 400);
    assert.equal(jobs.length, 0);
    const done = await until(await run(file, { host: host.id }), terminalRun);
    assert.equal(done.status, 'completed', done.error);
    assert.equal(jobs.length, 1);
    assert.ok(jobs[0].args.includes('--network=none'));
    assert.ok(!jobs[0].args.includes('bash'));
    assert.equal(jobs[0].host.image, 'laboratory/notebooks:1');
    assert.match(jobs[0].request.source, /from nbclient import NotebookClient/);
    const program = JSON.parse(Buffer.from(jobs[0].request.files[0].data, 'base64'));
    assert.equal(program.kernel, 'bash');
    assert.equal(program.program.length, 1);
    assert.equal(savedFiles(done)[0].previous, file.id);
    assert.ok(done.events.some(event => event.detail?.kernel === 'bash'));
  });

test('stopping a durable Jupyter Notebook removes the original container before confirming cancellation',
  { timeout: 11_000 }, async t => {
    const started = Promise.withResolvers();
    const containerId = 'a'.repeat(64);
    let containerPresent = false;
    let removals = 0;
    const fixture = await notebookFixture(t, {
      YANLU_EMBEDDED: '0', YANLU_COMPUTE: '1', YANLU_COMPUTE_RECOVERY: '1', YANLU_JUPYTER_KERNELS: '["python3"]',
    }, {
      computeTransport: async (_host, [command, ...args], options) => {
        if (command === 'info') return 'notebook-container-engine';
        if (command === 'ps') return containerPresent ? containerId : '';
        if (command === 'create') {
          assert.equal(containerPresent, false);
          containerPresent = true;
          return containerId;
        }
        if (command === 'start') {
          assert.equal(args.at(-1), containerId);
          started.resolve();
          return delay(45_000, '', { signal: options.signal });
        }
        if (command === 'rm') {
          assert.deepEqual(args, ['-f', containerId]);
          assert.equal(containerPresent, true);
          containerPresent = false;
          removals++;
          return containerId;
        }
        assert.fail('Unexpected Docker command ' + command);
      },
    });
    const { path, request, post, upload, run, until } = fixture;
    const file = await upload('cancel-jupyter.ipynb', JSON.stringify(notebookData([code('42', 'cell')])));
    const id = await run(file, { host: 'local', kernel: 'python3' });
    await started.promise;
    assert.equal(containerPresent, true);
    const canceled = await post(path + '/runs/' + id + '/stop', {});
    assert.equal(canceled.status, 200);
    assert.deepEqual(await canceled.json(), { ok: true, pending: false });
    assert.equal(containerPresent, false);
    assert.equal(removals, 1);
    assert.equal((await until(id, terminalRun)).status, 'stopped');
    assert.deepEqual((await request(path).then(response => response.json())).files.map(file => file.id), [file.id]);
  });

test('interactive Notebook serializes one kernel, replays the same operation, and invalidates state on version conflict',
  { timeout: 14_000 }, async t => {
    const container = 'b'.repeat(64);
    let present = false;
    let exchanges = 0;
    let removals = 0;
    const held = Promise.withResolvers();
    const delivered = Promise.withResolvers();
    const fixture = await notebookFixture(t, {
      YANLU_EMBEDDED: '0', YANLU_COMPUTE: '1', YANLU_JUPYTER_KERNELS: '["python3"]',
    }, {
      computeTransport: async (_host, [command, ...args], options) => {
        if (command === 'info') return 'interactive-notebook-engine';
        if (command === 'ps') {
          assert.ok(args.some(arg => arg.startsWith('name=^/yanlu-kernel-')));
          return present ? container : '';
        }
        if (command === 'run') {
          present = true;
          assert.ok(args.includes('--network=none'));
          return container;
        }
        if (command === 'rm') {
          assert.deepEqual(args, ['-f', container]);
          present = false;
          removals++;
          return container;
        }
        assert.equal(command, 'exec');
        const cell = JSON.parse(options.input);
        exchanges++;
        if (exchanges === 2) {
          delivered.resolve();
          await Promise.race([held.promise, delay(13_000, undefined, { signal: options.signal })]);
        }
        return JSON.stringify({ operation: cell.operation, rows: [{ index: cell.index, count: exchanges, truncated: false,
          outputs: [{ output_type: 'execute_result', execution_count: exchanges, data: { 'text/plain': '42' }, metadata: {} }],
        }] });
      },
    });
    t.after(() => held.resolve());
    const { path, post, request, upload } = fixture;
    const existing = { ...code('40', 'retained'), execution_count: 7, outputs: [{ output_type: 'stream', name: 'stdout', text: 'keep' }] };
    const original = await upload('interactive.ipynb', JSON.stringify(notebookData([
      code('x = 42', 'variables'), existing,
    ])));
    const open = await post(path + '/files/' + original.id + '/session', { action: 'open', host: 'local', kernel: 'python3' });
    assert.equal(open.status, 201);
    const session = await open.json();
    const first = { action: 'execute', session: session.id, index: 0, operation: randomUUID() };
    const result = await post(path + '/files/' + original.id + '/session', first).then(response => response.json());
    const replay = await post(path + '/files/' + original.id + '/session', first).then(response => response.json());
    assert.equal(result.file.previous, original.id);
    assert.equal(result.file.id, replay.file.id);
    const saved = await request(path + '/files/' + result.file.id).then(response => response.json());
    assert.deepEqual(saved.cells[1], existing);
    assert.equal(exchanges, 1);

    const address = path + '/files/' + result.file.id;
    const pending = post(address + '/session', { ...first, index: 1, operation: randomUUID() });
    await delivered.promise;
    assert.equal((await post(address + '/session', { ...first, operation: randomUUID() })).status, 409);
    const edited = await post(address + '/cells', { index: 1, source: 'print("edited concurrently")' });
    assert.equal(edited.status, 201);
    const newer = await edited.json();
    held.resolve();
    const failed = await pending;
    assert.equal(failed.status, 409);
    assert.match((await failed.json()).error, /未覆盖项目文件/);
    assert.equal(removals, 1);
    assert.equal(present, false);
    const newerAddress = path + '/files/' + newer.id + '/session';
    assert.equal(await request(newerAddress).then(response => response.json()), null);
    assert.equal((await post(newerAddress, { ...first, operation: randomUUID() })).status, 409);
    assert.deepEqual((await request(path).then(response => response.json())).files.map(file => file.id),
      [newer.id, result.file.id, original.id]);
  });

test('interactive Notebook scopes kernels by editor and discards results after permission revocation',
  { timeout: 15_000 }, async t => {
    const password = 'interactive-notebook-fixture-password';
    const container = 'd'.repeat(64);
    const held = Promise.withResolvers();
    const delivered = Promise.withResolvers();
    let active = false;
    let removes = 0;
    const { path, post, request, upload } = await notebookFixture(t, {
      YANLU_EMBEDDED: '0', YANLU_HOSTED: '1', YANLU_ADMIN_USER: 'controller', YANLU_ADMIN_PASSWORD: password,
      YANLU_COMPUTE: '1', YANLU_JUPYTER_KERNELS: '["python3"]',
    }, {
      computeTransport: async (_host, [command, ...args], options) => {
        if (command === 'info') return 'fixture-kernel-engine';
        if (command === 'ps') return active ? container : '';
        if (command === 'run') { active = true; return container; }
        if (command === 'rm') {
          assert.equal(args.at(-1), container);
          active = false;
          removes++;
          return container;
        }
        assert.equal(command, 'exec');
        const body = JSON.parse(options.input);
        delivered.resolve();
        await Promise.race([held.promise, delay(13_000, undefined, { signal: options.signal })]);
        return JSON.stringify({ operation: body.operation, rows: [
          { index: 0, count: 1, outputs: [], truncated: false },
        ] });
      },
    });
    t.after(() => held.resolve());
    async function login(username) {
      const response = await post('/api/auth/login', { username, password });
      assert.ok(response.ok);
      return response.headers.get('set-cookie').split(';')[0];
    }
    const owner = await login('controller');
    assert.ok((await post('/api/accounts', { username: 'participant', password }, owner)).ok);
    assert.ok((await post(path + '/members', { username: 'participant', role: 'editor' }, owner)).ok);
    const member = await login('participant');
    const file = await upload('shared.ipynb', JSON.stringify(notebookData([code('x = 42', 'source')])), owner);
    const address = path + '/files/' + file.id + '/session';
    const init = { action: 'open', host: 'local', kernel: 'python3' };
    const mine = await post(address, init, owner).then(response => response.json());
    const theirs = await post(address, init, member).then(response => response.json());
    assert.notEqual(mine.id, theirs.id);
    const run = { action: 'execute', session: mine.id, index: 0, operation: randomUUID() };
    assert.equal((await post(address, run, member)).status, 409);
    const pending = post(address, { ...run, session: theirs.id }, member);
    await delivered.promise;
    assert.ok((await post(path + '/members', { username: 'participant', role: 'viewer' }, owner)).ok);
    held.resolve();
    assert.equal((await pending).status, 403);
    assert.equal(removes, 1);
    assert.equal((await request(address, { headers: { Cookie: owner } }).then(response => response.json())).id, mine.id);
    assert.deepEqual((await request(path, { headers: { Cookie: owner } }).then(response => response.json())).files.map(file => file.id), [file.id]);
  });

test('Workbench runs a Python Notebook in Chromium and saves a new downloadable Jupyter version',
  { skip: !executable, timeout: 32_000 }, async t => {
    const fixture = await notebookFixture(t);
    const { origin, path, request, post, upload, until } = fixture;
    const notes = notebookData([
      { cell_type: 'markdown', id: 'heading', metadata: {}, source: '# 晶体实验' },
      code(['from __future__ import annotations\n', 'from pathlib import Path\n',
        'sample_base = int(Path("data/measurements.csv").read_text())\n', 'print("sample", sample_base)'], 'reading'),
      code('import sys\nprint("calculation", file=sys.stderr)\n' +
        'def marked(value: NotDefined):\n    return value + 2\n' +
        'Path("results/summary.txt").write_text(str(marked(sample_base)))\nmarked(sample_base)', 'result'),
      { cell_type: 'raw', metadata: {}, id: 'stamp', source: ['Raw bytes'] },
    ], { language_info: { name: 'python' }, precise: 'large-number' });
    const original = '\ufeff' + JSON.stringify(notes, null, 2).replace('"large-number"', '9223372036854775807').replaceAll('\n', '\r\n') + '\r\n';
    const file = await upload('trial.ipynb', original);
    await upload('measurements.csv', '40');
    const browser = await chromium.launch({ executablePath: executable, chromiumSandbox: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(origin);
    await page.getByRole('button', { name: 'trial.ipynb', exact: true }).click();
    await page.getByRole('button', { name: '运行 Python Notebook', exact: true }).click();
    await page.getByRole('checkbox', { name: 'measurements.csv' }).check();
    const submitted = page.waitForResponse(response => response.url() === origin + path + '/files/' + file.id + '/execute');
    await page.getByRole('button', { name: '运行全部代码单元' }).click();
    const accepted = await submitted;
    assert.equal(accepted.status(), 202);
    const run = await until((await accepted.json()).id, terminalRun);
    assert.equal(run.status, 'completed', run.error);
    const [saved, summary] = savedFiles(run);
    assert.equal(saved.previous, file.id);
    assert.equal(summary.name, 'summary.txt');
    assert.match(summary.folder, /^Notebook 成果\//);
    assert.equal(await request(path + '/files/' + summary.id).then(response => response.text()), '42');
    await page.getByRole('link', { name: '下载版本 trial.ipynb' }).waitFor();
    const bytes = url => request(path + '/files/' + url).then(async response => Buffer.from(await response.arrayBuffer()));
    const data = await bytes(saved.id);
    const decoded = data.toString();
    const sources = JSON.parse(decoded.slice(1)).cells;
    assert.deepEqual(sources[0], notes.cells[0]);
    assert.deepEqual(sources[3], notes.cells[3]);
    assert.deepEqual(sources[1], { ...notes.cells[1], execution_count: 1,
      outputs: [{ output_type: 'stream', name: 'stdout', text: 'sample 40\n' }] });
    assert.deepEqual(sources[2].outputs, [
      { output_type: 'stream', name: 'stderr', text: 'calculation\n' },
      { output_type: 'execute_result', execution_count: 2, data: { 'text/plain': '42' }, metadata: {} },
    ]);
    assert.match(decoded, /^\ufeff\{\r\n/);
    assert.match(decoded, /"precise": 9223372036854775807/);
    assert.equal((await post(path + '/files/' + file.id + '/execute', {})).status, 409);
    assert.deepEqual(await bytes(file.id), Buffer.from(original));
    await fixture.restart();
    assert.deepEqual(await bytes(saved.id), data);
    const html = await request(path + '/files/' + saved.id + '/notebook').then(response => response.text());
    assert.match(html, /代码 \[2\]/);
    assert.match(html, /<pre class="notebook-output">42<\/pre>/);
  });

test('A Python cell failure preserves its output and cancels the remainder of that Notebook',
  { skip: !executable, timeout: 25_000 }, async t => {
    const { path, request, run, until, upload } = await notebookFixture(t);
    const previous = { execution_count: 8, outputs: [{ output_type: 'stream', name: 'stdout', text: 'old results' }] };
    const file = await upload('errors.ipynb', JSON.stringify(notebookData([
      code('isolated_value = 20', 'setup'),
      { ...code(' ', 'blank'), ...previous },
      code('print(isolated_value)\nraise ValueError("intentional")', 'failure'),
      { ...code('raise AssertionError("unreachable")', 'remaining'), ...previous },
    ])));
    const failed = await until(await run(file), terminalRun);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /第 3 个 Notebook 单元.*ValueError.*intentional/);
    const [saved] = savedFiles(failed);
    const cells = (await request(path + '/files/' + saved.id).then(response => response.json())).cells;
    assert.deepEqual(cells.map(cell => cell.execution_count), [1, null, 2, null]);
    assert.deepEqual(cells[2].outputs[0], { output_type: 'stream', name: 'stdout', text: '20\n' });
    assert.equal(cells[2].outputs[1].output_type, 'error');
    assert.match(cells[2].outputs[1].traceback.join(''), /Notebook cell 3.*ValueError: intentional/s);
    assert.deepEqual(cells[1].outputs, []);
    assert.deepEqual(cells[3].outputs, []);
    const fresh = await upload('fresh.ipynb', JSON.stringify(notebookData([code('"isolated_value" in globals()', 'new')])));
    const next = await until(await run(fresh), terminalRun);
    const [independent] = savedFiles(next);
    assert.equal(next.status, 'completed', next.error);
    const after = await request(path + '/files/' + independent.id).then(response => response.json());
    assert.equal(after.cells[0].outputs[0].data['text/plain'], 'False');
  });

test('Notebook suppresses semicolon echo and records a visible marker whenever outputs are cut',
  { skip: !executable, timeout: 24_000 }, async t => {
    const { path, request, run, until, upload } = await notebookFixture(t);
    const file = await upload('output-limit.ipynb', JSON.stringify(notebookData([
      code('4 + 5; # deliberately quiet\n', 'quiet'),
      code('print("z" * 180001)', 'large'),
      code('5 + 7', 'after'),
    ])));
    const result = await until(await run(file), terminalRun);
    assert.equal(result.status, 'completed', result.error);
    assert.match(result.answer, /2 个单元的输出已截断/);
    assert.deepEqual(result.events.find(event => event.detail?.cells)?.detail.cells, [2, 3]);
    const [saved] = savedFiles(result);
    const { cells } = await request(path + '/files/' + saved.id).then(response => response.json());
    assert.deepEqual(cells[0].outputs, []);
    assert.equal(cells[1].outputs[0].text.length, 180_000);
    for (const index of [1, 2]) assert.match(cells[index].outputs.at(-1).text, /部分内容已省略/);
  });

test('Notebook stores ordered PNG and JPEG display outputs and rejects mismatched raster content',
  { skip: !executable, timeout: 28_000 }, async t => {
    const { origin, path, request, run, until, upload } = await notebookFixture(t);
    const canvas = createCanvas(3, 2);
    const context = canvas.getContext('2d');
    context.fillStyle = '#ec1020';
    context.fillRect(0, 0, 3, 2);
    const png = canvas.toBuffer('image/png').toString('base64');
    context.fillStyle = '#083ce0';
    context.fillRect(0, 0, 3, 2);
    const jpeg = canvas.toBuffer('image/jpeg').toString('base64');
    const source = [
      'import base64',
      'from pathlib import Path',
      'class Picture:',
      '    def _repr_png_(self):',
      '        return base64.b64decode("' + png + '"), {"width": 3, "height": 2}',
      'class Snapshot:',
      '    def _repr_mimebundle_(self, include=None, exclude=None):',
      '        assert "image/jpeg" in include',
      '        return {"image/jpeg": "' + jpeg + '", "text/plain": "saved snapshot", "text/html": "<script>alert(7)</script>"}',
      'print("before")',
      'display(Picture());',
      'print("after")',
      'Snapshot()',
    ].join('\n');
    const body = JSON.stringify(notebookData([
      code(source, 'figures'),
      code('display({"image/png": "' + jpeg + '", "text/plain": "JPEG labeled PNG"}, raw=True)\n' +
        'display({"image/jpeg": "' + png + '", "text/html": "<script>never()</script>"}, raw=True)\n' +
        'display({"image/png": "A" * 1200004, "text/plain": "oversized"}, raw=True)\nraise ValueError("after the figure")', 'failed'),
    ]));
    const file = await upload('raster-outputs.ipynb', body);
    const result = await until(await run(file), terminalRun);
    assert.equal(result.status, 'failed');
    assert.match(result.error, /ValueError.*after the figure/);
    const [saved] = savedFiles(result);
    const url = path + '/files/' + saved.id;
    const { cells } = await request(url).then(response => response.json());
    assert.equal(await request(path + '/files/' + file.id).then(response => response.text()), body);
    assert.deepEqual(cells[0].outputs.map(output => output.output_type), ['stream', 'display_data', 'stream', 'execute_result']);
    assert.equal(cells[0].outputs[0].text, 'before\n');
    assert.equal(cells[0].outputs[1].data['image/png'], png);
    assert.deepEqual(cells[0].outputs[1].metadata['image/png'], { width: 3, height: 2 });
    assert.equal(cells[0].outputs[2].text, 'after\n');
    assert.deepEqual(cells[0].outputs[3], { output_type: 'execute_result', execution_count: 1,
      data: { 'image/jpeg': jpeg, 'text/plain': 'saved snapshot' }, metadata: {} });
    assert.deepEqual(cells[1].outputs.slice(0, 2).map(output => output.data), [
      { 'text/plain': 'JPEG labeled PNG' }, { 'text/plain': 'oversized' },
    ]);
    assert.match(cells[1].outputs[2].text, /部分内容已省略/);
    assert.match(cells[1].outputs[3].text, /图片格式异常/);
    assert.equal(cells[1].outputs[4].output_type, 'error');
    assert.deepEqual(result.events.find(event => event.text === '部分 Notebook 图片输出已省略。').detail.cells, [2]);
    const browser = await chromium.launch({ executablePath: executable, chromiumSandbox: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const prompts = [];
    page.on('dialog', dialog => { prompts.push(dialog.message()); void dialog.dismiss(); });
    await page.goto(origin + url + '/notebook');
    const images = await page.getByRole('img', { name: '单元输出图' }).evaluateAll(nodes =>
      Promise.all(nodes.map(async image => { await image.decode(); return { width: image.naturalWidth, kind: image.src.slice(5, 15) }; })));
    assert.deepEqual(images, [{ width: 3, kind: 'image/png;' }, { width: 3, kind: 'image/jpeg' }]);
    assert.deepEqual(prompts, []);
  });

test('Notebook jobs respect viewer permissions, cancellation, concurrent edits and permission revocation',
  { skip: !executable, timeout: 40_000 }, async t => {
    const password = 'notebook-fixture-password';
    const { path, request, post, run, until, upload } = await notebookFixture(t, {
      YANLU_HOSTED: '1', YANLU_ADMIN_USER: 'controller', YANLU_ADMIN_PASSWORD: password,
    });
    async function login(username) {
      const response = await post('/api/auth/login', { username, password });
      assert.ok(response.ok);
      return response.headers.get('set-cookie').split(';')[0];
    }
    const owner = await login('controller');
    assert.ok((await post('/api/accounts', { username: 'participant', password }, owner)).ok);
    const participant = await login('participant');
    async function setRole(role) {
      assert.ok((await post(path + '/members', { username: 'participant', role }, owner)).ok);
    }
    await setRole('viewer');
    const body = JSON.stringify(notebookData([
      code('from time import monotonic\nstart = monotonic()\nwhile monotonic() - start < 2.0:\n    pass\n"done"', 'slow'),
    ]));
    const file = await upload('concurrent.ipynb', body, owner);
    const address = path + '/files/' + file.id;
    assert.equal((await request(address + '/notebook', { headers: { Cookie: participant } })).status, 200);
    assert.equal((await post(address + '/execute', {}, participant)).status, 403);
    await setRole('editor');
    const revoked = await run(file, {}, participant);
    await until(revoked, dispatched, owner);
    await setRole('viewer');
    const unauthorized = await until(revoked, terminalRun, owner);
    assert.equal(unauthorized.status, 'failed');
    assert.match(unauthorized.error, /失去项目编辑权限/);
    assert.deepEqual(savedFiles(unauthorized), []);

    const cancelled = await run(file, {}, owner);
    await until(cancelled, dispatched, owner);
    assert.ok((await post(path + '/runs/' + cancelled + '/stop', {}, owner)).ok);
    assert.equal((await until(cancelled, terminalRun, owner)).status, 'stopped');
    const overlapping = await run(file, {}, owner);
    await until(overlapping, dispatched, owner);
    const edit = await post(address + '/cells', { index: 0, source: 'print("concurrent replacement")' }, owner);
    assert.equal(edit.status, 201);
    const newer = await edit.json();
    const stale = await until(overlapping, terminalRun, owner);
    assert.equal(stale.status, 'failed');
    assert.match(stale.error, /未覆盖项目文件/);
    assert.deepEqual(savedFiles(stale), []);
    const old = await request(address, { headers: { Cookie: owner } }).then(response => response.text());
    assert.equal(old, body);
    const project = await request(path, { headers: { Cookie: owner } }).then(response => response.json());
    assert.deepEqual(project.files.map(item => item.id), [newer.id, file.id]);
  });
