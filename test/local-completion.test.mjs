import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { unzipSync } from 'fflate';
import { createWorkbench } from '../server.mjs';

const executable = [process.env.YANLU_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(path => path && existsSync(path));
const compiler = process.env.YANLU_TECTONIC || fileURLToPath(new URL(
  process.platform === 'win32' ? '../tools/tectonic.exe' : '../tools/tectonic', import.meta.url));
const project = '/api/projects/research';
const fontDirectory = process.platform === 'win32' ? join(process.env.WINDIR || 'C:/Windows', 'Fonts') :
  ['/usr/share/fonts/truetype/dejavu', '/usr/share/fonts/dejavu'].find(path => existsSync(join(path, 'DejaVuSans.ttf')));
const projectFontFixtures = fontDirectory && (process.platform === 'win32' ? ['simhei.ttf', 'simkai.ttf'] :
  ['DejaVuSans.ttf', 'DejaVuSans-Bold.ttf']).map(name => join(fontDirectory, name));

async function workbench(t, options = {}) {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-completion-test-'));
  const app = createWorkbench({ ...options, directory });
  t.after(async () => {
    await app.close();
    const target = await realpath(directory);
    if (dirname(target) === temp && basename(target).startsWith('yanlu-completion-test-')) {
      await rm(target, { recursive: true, force: true });
    }
  });
  const origin = await app.listen(0);
  const send = async (path, input) => {
    const response = await fetch(origin + path, input === undefined ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    });
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  };
  const finish = async id => {
    for (let index = 0; index < 150; index++) {
      const run = await send(project + '/runs/' + id);
      if (run.status !== 'running') return run;
      await delay(40);
    }
    throw new Error('Run did not finish.');
  };
  return { origin, send, finish };
}

test('delegated researchers run in parallel, can only read evidence, and consume model quota', { timeout: 10_000 }, async t => {
  const call = (name, args) => ({ id: name + '-id', type: 'function', function: { name, arguments: JSON.stringify(args) } });
  const answer = message => Response.json({ choices: [{ message }] });
  const barrier = Promise.withResolvers();
  let arrived = 0;
  const searches = [];
  const { send, finish } = await workbench(t, {
    env: { OPENAI_BASE_URL: 'http://127.0.0.1:9999/v1', OPENAI_MODEL: 'root', YANLU_MODEL_STREAM: '0' },
    search: async q => { searches.push(q); return { papers: [], warnings: [] }; },
    fetcher: async (_url, init) => {
      const payload = JSON.parse(init.body);
      const previous = payload.messages.at(-1);
      if (payload.model === 'root') {
        if (previous.role === 'tool') {
          const assigned = JSON.parse(previous.content);
          assert.deepEqual(assigned.map(item => item.model), ['first-worker', 'second-worker']);
          assert.equal(assigned[0].summary, 'Read the results.');
          assert.match(assigned[1].error, /子智能体/);
          return answer({ content: 'Consolidated independently.' });
        }
        return answer({ tool_calls: [call('delegate_research', { assignments: [{ task: 'Read A' }, { task: 'Read B' }] })] });
      }
      assert.equal(payload.tools.some(tool => tool.function.name === 'save_draft'), false);
      if (previous.role === 'user') {
        if (++arrived === 2) barrier.resolve();
        await barrier.promise;
        if (payload.model === 'first-worker') {
          return answer({ tool_calls: [call('search_papers', { query: 'read-only', save: true })] });
        }
        return answer({ tool_calls: [call('save_draft', { name: 'forbidden.tex', text: 'not permitted' })] });
      }
      if (payload.model === 'second-worker') {
        assert.match(previous.content, /只能调用/);
        return answer({ content: '' });
      }
      return answer({ content: 'Read the results.' });
    },
  });
  const { id } = await send(project + '/runs', { prompt: 'Compare evidence', workers: ['first-worker', 'second-worker'] });
  const run = await finish(id);
  assert.equal(run.status, 'completed', run.error);
  assert.match(run.answer, /Consolidated/);
  assert.deepEqual(searches, ['read-only']);
  assert.equal((await send(project)).files.length, 0);
  assert.equal((await send(project + '/usage')).totals.calls, 6);
});

test('independent review can recalculate from attached CSV versions without other file contents', { timeout: 10_000 }, async t => {
  const draftStarted = Promise.withResolvers();
  const releaseDraft = Promise.withResolvers();
  let independentRequest;
  const { origin, send, finish } = await workbench(t, {
    env: { OPENAI_BASE_URL: 'http://127.0.0.1:9999/v1', OPENAI_MODEL: 'root', YANLU_MODEL_STREAM: '0' },
    fetcher: async (_url, init) => {
      const request = JSON.parse(init.body);
      if (request.model === 'root') {
        draftStarted.resolve();
        await releaseDraft.promise;
        return Response.json({ choices: [{ message: { content: 'Candidate mean: 95' } }] });
      }
      independentRequest = request;
      return Response.json({ choices: [{ message: { content: 'The original three rows have a mean of 12.' } }] });
    },
  });
  async function upload(name, contents) {
    const response = await fetch(origin + project + '/files?' + new URLSearchParams({ name }), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: contents,
    });
    assert.equal(response.status, 201);
    return response.json();
  }
  const selected = 'Value\n10\n12\n14\n';
  const original = await upload('values.csv', selected);
  const edgeName = 'budget-boundary.csv';
  const edgePrefix = 'array-budget-marker';
  const used = Buffer.byteLength(JSON.stringify({ id: original.id, name: original.name, text: selected }));
  const edgeMetadata = Buffer.byteLength(JSON.stringify({ id: original.id, name: edgeName, text: edgePrefix }));
  const edge = await upload(edgeName, edgePrefix + 'X'.repeat(12_000 - used - edgeMetadata));
  const oversized = await upload('oversized.csv', 'large-private-content\n'.repeat(850));
  const notes = await upload('notes.md', 'Note contents outside the selected CSV.');
  await upload('unselected.csv', 'unselected-private-content\n');
  const { id } = await send(project + '/runs', {
    prompt: 'Check the calculation', reviewer: 'independent', attachments: [original.id, edge.id, oversized.id, notes.id],
  });
  try {
    await draftStarted.promise;
    await upload('values.csv', 'Value\nreplacement-only-value\n900\n1000\n');
  } finally {
    releaseDraft.resolve();
  }
  const result = await finish(id);
  assert.equal(result.status, 'completed', result.error);
  assert.match(result.answer, /mean of 12/);
  assert.equal(independentRequest.model, 'independent');
  assert.equal(independentRequest.tools, undefined);
  const context = independentRequest.messages.at(-1).content;
  const section = context.split('用于复核的提交版本 CSV（每项包含对应附件的全部内容）\n')[1].split('\n\n待复核答复')[0];
  assert.deepEqual(JSON.parse(section), [{ id: original.id, name: 'values.csv', text: selected }]);
  assert.doesNotMatch(context, /array-budget-marker|large-private-content|Note contents outside|unselected-private-content|replacement-only-value/);
});

test('ZIP deliveries preserve project versions, Unicode files and optional task evidence', async t => {
  const { origin, send, finish } = await workbench(t, {
    env: { OPENAI_BASE_URL: 'http://127.0.0.1:9999/v1', OPENAI_MODEL: 'fixture' },
    fetcher: async () => Response.json({ choices: [{ message: { content: 'Model report.' } }] }),
  });
  const upload = async (name, body) => {
    const response = await fetch(origin + project + '/files?' + new URLSearchParams({ folder: '析出数据', name }), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
    });
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  };
  const older = await upload('结果.csv', 'score\n3\n');
  const newer = await upload('结果.csv', 'score\n5\n');
  await send(project + '/folders', { path: '析出数据/空目录' });
  const { id } = await send(project + '/runs', { prompt: 'Report dataset results' });
  assert.equal((await finish(id)).status, 'completed');
  const first = await send(project + '/deliveries', { withTasks: true });
  const second = await send(project + '/deliveries', {});
  assert.deepEqual([first.version, second.version], [1, 2]);
  const downloaded = await fetch(origin + project + '/files/' + first.id);
  assert.equal(downloaded.headers.get('content-type'), 'application/zip');
  const data = unzipSync(new Uint8Array(await downloaded.arrayBuffer()));
  const decoded = bytes => Buffer.from(bytes).toString('utf8');
  const manifest = JSON.parse(decoded(data['manifest.json']));
  assert.equal(manifest.version, 1);
  const text = id => decoded(data[manifest.files.find(file => file.id === id).archivePath]);
  assert.equal(text(older.id), 'score\n3\n');
  assert.equal(text(newer.id), 'score\n5\n');
  assert.equal(manifest.files.find(file => file.id === newer.id).archivePath, 'files/析出数据/结果.csv');
  assert.equal(manifest.files.find(file => file.id === older.id).sha256, createHash('sha256').update(text(older.id)).digest('hex'));
  assert.equal(JSON.parse(decoded(data['tasks/' + id + '.json'])).answer, 'Model report.');
  assert.ok(Object.hasOwn(data, 'files/析出数据/空目录/'));
  for (const { archivePath, sha256 } of [...manifest.tasks, ...manifest.references]) {
    assert.equal(createHash('sha256').update(data[archivePath]).digest('hex'), sha256);
  }
  const versionTwo = unzipSync(new Uint8Array(await fetch(origin + project + '/files/' + second.id).then(response => response.arrayBuffer())));
  assert.equal(Object.keys(versionTwo).some(path => path.endsWith('.zip') || path.startsWith('tasks/')), false);
});

test('directory binding syncs both ways across a reload and preserves concurrent changes',
  { skip: !executable, timeout: 24_000 }, async t => {
    const { origin, send } = await workbench(t);
    const upload = async (name, data, expected) => {
      const query = new URLSearchParams({ name, ...(expected !== undefined && { expected }) });
      return fetch(origin + project + '/files?' + query, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: data,
      });
    };
    const remote = await upload('server.csv', 'value\n1\n');
    assert.ok(remote.ok);
    const browser = await chromium.launch({ executablePath: executable, chromiumSandbox: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.addInitScript(() => {
      window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('fixture', { create: true });
    });
    await page.goto(origin);
    const write = async (name, text) => page.evaluate(async ({ name, text }) => {
      const root = await window.showDirectoryPicker();
      const file = await root.getFileHandle(name, { create: true });
      const output = await file.createWritable();
      await output.write(text);
      await output.close();
    }, { name, text });
    const read = name => page.evaluate(async name => {
      const root = await window.showDirectoryPicker();
      return (await (await root.getFileHandle(name)).getFile()).text();
    }, name);
    const sync = page.locator('#sync-directory');
    const report = page.locator('#sync-report');
    const open = () => page.locator('#manage-files').click();
    await write('local.csv', 'value\n2\n');
    await open();
    await page.locator('#bind-directory').click();
    await sync.click();
    await report.getByText('已同步到项目 1 个，到本机 1 个。').waitFor();
    assert.equal(await read('server.csv'), 'value\n1\n');
    const local = (await send(project)).files.find(file => file.name === 'local.csv');
    assert.equal((await send(project + '/files/' + local.id + '/text')).text, 'value\n2\n');
    await page.reload();
    await open();
    await sync.waitFor();
    await write('local.csv', 'value\n4\n');
    assert.ok((await upload('server.csv', 'value\n5\n')).ok);
    await sync.click();
    await report.getByText('已同步到项目 1 个，到本机 1 个。').waitFor();
    assert.equal(await read('server.csv'), 'value\n5\n');
    const updated = (await send(project)).files.find(file => file.name === 'local.csv');
    assert.equal((await send(project + '/files/' + updated.id + '/text')).text, 'value\n4\n');
    const stale = await upload('local.csv', 'value\n10\n', local.id);
    assert.equal(stale.status, 409);
    await write('local.csv', 'value\n7\n');
    assert.ok((await upload('local.csv', 'value\n8\n')).ok);
    await sync.click();
    await report.getByText(/需处理 1 个文件/).waitFor();
    assert.equal(await read('local.csv'), 'value\n7\n');
    const last = (await send(project)).files.find(file => file.name === 'local.csv');
    assert.equal((await send(project + '/files/' + last.id + '/text')).text, 'value\n8\n');
    assert.ok((await upload('raced.csv', 'value\n10\n')).ok);
    await page.evaluate(() => {
      const original = FileSystemDirectoryHandle.prototype.getFileHandle;
      FileSystemDirectoryHandle.prototype.getFileHandle = async function (name, options) {
        const result = await original.call(this, name, options);
        if (name === 'raced.csv' && options?.create) {
          const competingWrite = await result.createWritable();
          await competingWrite.write('value\n99\n');
          await competingWrite.close();
        }
        return result;
      };
    });
    await sync.click();
    await report.getByText(/需处理 2 个文件/).waitFor();
    assert.equal(await read('raced.csv'), 'value\n99\n');
  });

test('embedded Python runs real input and output, blocks outbound web access, and can be stopped',
  { skip: !executable, timeout: 30_000 }, async t => {
    let received = false;
    const network = createServer((_req, res) => { received = true; res.end('network reached'); });
    await new Promise(resolve => network.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => network.close(resolve)));
    const { origin, send, finish } = await workbench(t, { env: { YANLU_BROWSER_BIN: executable } });
    assert.equal((await send('/api/hosts/embedded')).ready, true);
    const uploaded = await fetch(origin + project + '/files?name=scores.csv', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: 'score\n2\n4\n',
    }).then(response => response.json());
    const source = [
      'from pathlib import Path', 'import csv, statistics', 'from js import fetch',
      "rows = list(csv.DictReader(Path('data/scores.csv').open()))",
      "mean = statistics.mean(int(row['score']) for row in rows)",
      'try:', "    await fetch('http://127.0.0.1:" + network.address().port + "/')",
      'except Exception:', "    print('network blocked')", 'else:', "    raise RuntimeError('unexpected network access')",
      "Path('results/mean.txt').write_text(str(mean))",
    ].join('\n');
    const { id } = await send(project + '/compute', { host: 'embedded', source, files: [uploaded.id] });
    const run = await finish(id);
    assert.equal(run.status, 'completed', run.error);
    assert.match(run.answer, /network blocked/);
    assert.equal(received, false);
    const data = (await send(project)).files.find(file => file.name === 'mean.txt');
    assert.equal((await send(project + '/files/' + data.id + '/text')).text, '3');
    const loop = await send(project + '/compute', { host: 'embedded', source: 'while True:\n    pass' });
    await delay(850);
    await send(project + '/runs/' + loop.id + '/stop', {});
    assert.equal((await finish(loop.id)).status, 'stopped');
  });

test('the interactive Python console keeps variables by project and can reset', { skip: !executable, timeout: 32_000 }, async t => {
  const { send, origin } = await workbench(t, { env: { YANLU_BROWSER_BIN: executable } });
  const consolePath = project + '/console';
  const execute = (source, save = false, path = consolePath) => send(path, { source, save });
  const upload = await fetch(origin + project + '/files?folder=input&name=trial.csv', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: 'score\n2\n6\n',
  });
  assert.ok(upload.ok);
  const browser = await chromium.launch({ executablePath: executable, chromiumSandbox: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(origin);
  await page.locator('[data-tab="compute"]').click();
  await page.locator('#console-files').getByLabel('input/trial.csv').check();
  const code = page.locator('#console-code');
  const run = page.locator('#python-console button[type=submit]');
  await code.fill("import csv, statistics\nwith open('data/trial.csv') as stream:\n    trial_mean = statistics.mean(int(row['score']) for row in csv.DictReader(stream))");
  await run.click();
  await page.waitForFunction(() => !document.querySelector('#console-code').value);
  const next = await execute("from pathlib import Path\nPath('results/console.txt').write_text(str(trial_mean))\ntrial_mean + 1", true);
  assert.equal(next.stdout.trim(), '5');
  assert.deepEqual(next.outputs, ['console.txt']);
  assert.equal((await send(project + '/files/' + next.files[0].id + '/text')).text, '4');
  const unrelated = await send('/api/projects', { name: 'Other research' });
  assert.match((await execute('trial_mean', false, '/api/projects/' + unrelated.id + '/console')).stderr, /NameError/);
  const reset = await fetch(origin + consolePath, { method: 'DELETE' });
  assert.equal(reset.status, 200);
  assert.match((await execute('trial_mean')).stderr, /NameError/);
});

test('two self-hosted editors in a shared project have separate Python variables',
  { skip: !executable, timeout: 26_000 }, async t => {
    const password = 'fixture-only-credential';
    const { origin } = await workbench(t, { env: {
      YANLU_HOSTED: '1', YANLU_EMBEDDED: '1', YANLU_BROWSER_BIN: executable, YANLU_ADMIN_USER: 'controller', YANLU_ADMIN_PASSWORD: password,
    } });
    const post = async (url, input, cookie) => fetch(origin + url, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) }, body: JSON.stringify(input),
    });
    const login = async username => {
      const response = await post('/api/auth/login', { username, password });
      assert.ok(response.ok);
      return response.headers.get('set-cookie').split(';')[0];
    };
    const owner = await login('controller');
    assert.ok((await post('/api/accounts', { username: 'participant', password }, owner)).ok);
    assert.ok((await post(project + '/members', { username: 'participant', role: 'editor' }, owner)).ok);
    const participant = await login('participant');
    const execute = async (cookie, source) => {
      const response = await post(project + '/console', { source }, cookie);
      assert.ok(response.ok, await response.clone().text());
      return response.json();
    };
    assert.equal((await execute(owner, 'sample_count = 42')).status, 0);
    assert.match((await execute(participant, 'sample_count')).stderr, /NameError/);
    assert.equal((await execute(owner, 'sample_count')).stdout.trim(), '42');
  });

test('real Tectonic and Chromium jump between a two-page PDF and its exact source',
  { skip: !executable || !existsSync(compiler), timeout: 35_000 }, async t => {
    const { origin, send } = await workbench(t, { env: { YANLU_TECTONIC: compiler } });
    const browser = await chromium.launch({ executablePath: executable, headless: true, chromiumSandbox: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(origin);
    await page.locator('[data-tab="latex"]').click();
    const source = ['', '\\documentclass{article}', '\\begin{document}', 'First page text',
      '\\newpage', 'Second page statement', '\\end{document}'].join('\n');
    await page.locator('#latex-text').fill(source);
    await page.locator('#compile-tex').click();
    await page.locator('#latex-synced').waitFor();
    const canvas = page.locator('#latex-canvas');
    await page.waitForFunction(() => document.querySelector('#latex-canvas').dataset.page === '1');
    await page.locator('#latex-text').evaluate((textarea, position) => textarea.setSelectionRange(position, position), source.indexOf('Second'));
    await page.locator('#latex-jump').click();
    await page.waitForFunction(() => document.querySelector('#latex-canvas').dataset.page === '2');
    await page.waitForFunction(() => document.querySelector('#latex-canvas').dataset.line === '6');
    assert.equal(await page.locator('#latex-page').textContent(), '2 / 2');
    const pdf = (await send(project)).files.find(file => file.kind === 'pdf');
    const extracted = await send(project + '/files/' + pdf.id + '/text');
    assert.match(extracted.text, /First page text/);
    assert.match(extracted.text, /Second page statement/);
    const mapping = await send(project + '/files/' + pdf.id + '/sync');
    assert.ok(mapping.points.some(point => point[0] === 2 && point[1] === 6));
    const box = await canvas.boundingBox();
    await page.mouse.click(box.x + box.width * 0.25, box.y + box.height * 0.17);
    await page.waitForFunction(() => {
      const textarea = document.querySelector('#latex-text');
      return textarea.value.slice(textarea.selectionStart, textarea.selectionEnd) === 'Second page statement';
    });
    await page.locator('#latex-text').fill(source + '\n% edited');
    await page.locator('#latex-jump').click();
    await page.getByText('源码已改动，请重新编译后定位。').waitFor();
    await page.reload();
    await page.getByRole('button', { name: 'manuscript.pdf', exact: true }).click();
    await page.locator('#latex-synced').waitFor();
    assert.equal(await page.locator('#latex-text').inputValue(), source);
    await page.locator('#latex-text').evaluate((textarea, position) => textarea.setSelectionRange(position, position), source.indexOf('Second'));
    await page.locator('#latex-jump').click();
    await page.waitForFunction(() => document.querySelector('#latex-canvas').dataset.line === '6');
  });

test('a real LaTeX build uses the manuscript folder and explicit paths for figures',
  { skip: !existsSync(compiler), timeout: 24_000 }, async t => {
    const { origin, send } = await workbench(t, { env: { YANLU_TECTONIC: compiler } });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==', 'base64');
    const upload = async (folder, body) => {
      const response = await fetch(origin + project + '/files?name=plot.png&folder=' + encodeURIComponent(folder), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
      });
      assert.ok(response.ok);
    };
    await upload('manuscripts/draft/figures', png);
    await upload('figures', 'invalid figure at the root');
    const text = ['\\documentclass{article}', '\\usepackage{graphicx}', '\\begin{document}',
      '\\includegraphics{figures/plot.png}', '\\end{document}'].join('\n');
    const { id } = await send(project + '/drafts/compile', { name: 'paper.tex', folder: 'manuscripts/draft', text });
    for (let index = 0; index < 100; index++) {
      const job = await send(project + '/compilations/' + id);
      if (job.status !== 'running') {
        assert.equal(job.status, 'completed', job.error);
        assert.equal(job.file.folder, 'manuscripts/draft');
        const file = await fetch(origin + project + '/files/' + job.file.id + '/preview');
        assert.equal(file.headers.get('content-type'), 'application/pdf');
        return;
      }
      await delay(100);
    }
    assert.fail('Compilation did not finish');
  });

test('Tectonic compiles nested project sources, a custom style and a local bibliography',
  { skip: !existsSync(compiler), timeout: 32_000 }, async t => {
    const { origin, send } = await workbench(t, { env: { YANLU_TECTONIC: compiler } });
    const sourceFiles = [
      ['chapters', 'methods.tex', '\\input{./sections/summary}'],
      ['sections', 'summary.tex', '\\LocalStatement{} \\cite{fixture}.\n\\includegraphics{plot}'],
      ['', 'draftstyle.sty', '\\ProvidesPackage{draftstyle}\n\\newcommand{\\LocalStatement}{Nested methodology}'],
      ['bibliography', 'study.bib', '@book{fixture,title={Local Evidence Handbook},author={Example, Ada},publisher={Local Press},year={2024}}'],
      ['figures', 'plot.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==', 'base64')],
    ];
    for (const [sub, name, body] of sourceFiles) {
      const folder = ['draft', sub].filter(Boolean).join('/');
      const upload = await fetch(origin + project + '/files?' + new URLSearchParams({ name, folder }), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
      });
      assert.ok(upload.ok, await upload.clone().text());
    }
    const text = ['\\documentclass{article}', '\\usepackage{draftstyle,graphicx}', '\\graphicspath{{figures/}}', '\\begin{document}',
      '\\input{chapters/methods}', '\\bibliographystyle{plain}', '\\bibliography{bibliography/study}', '\\end{document}'].join('\n');
    const { id } = await send(project + '/drafts/compile', { name: 'draft.tex', folder: 'draft', text });
    for (let i = 0; i < 180; i++) {
      const result = await send(project + '/compilations/' + id);
      if (result.status !== 'running') {
        assert.equal(result.status, 'completed', result.error);
        const document = await send(project + '/files/' + result.file.id + '/text');
        assert.match(document.text, /Nested methodology/);
        assert.match(document.text, /Local Evidence Handbook/);
        const mapping = await send(project + '/files/' + result.file.id + '/sync');
        const sourceIndex = mapping.documents.findIndex(item => item.path === 'sections/summary.tex') + 1;
        assert.ok(sourceIndex > 0);
        const point = mapping.points.find(item => item[5] === sourceIndex && item[1] === 1);
        assert.ok(point, 'compiled paragraph is mapped to the nested source');
        if (executable) {
          const browser = await chromium.launch({ executablePath: executable, chromiumSandbox: true });
          t.after(() => browser.close());
          const page = await browser.newPage();
          await page.goto(origin);
          await page.getByRole('button', { name: 'draft/draft.pdf', exact: true }).click();
          const source = page.locator('#latex-source-select');
          await source.selectOption(String(sourceIndex));
          await page.locator('#latex-source-snapshot').evaluate(area => area.setSelectionRange(0, 0));
          await page.locator('#latex-jump').click();
          await page.waitForFunction(() => document.querySelector('#latex-canvas').dataset.document === 'sections/summary.tex');
          const canvas = page.locator('#latex-canvas');
          const box = await canvas.boundingBox();
          const size = await canvas.evaluate(canvas => ({ width: canvas.width / 1.25, height: canvas.height / 1.25 }));
          await source.selectOption('0');
          const center = (point[2] + point[4]) / 2;
          await page.mouse.click(box.x + center / size.width * box.width, box.y + point[3] / size.height * box.height);
          await page.waitForFunction(expected => Number(document.querySelector('#latex-source-select').value) === expected, sourceIndex);
          const exact = await page.locator('#latex-source-snapshot').evaluate(area => area.value.slice(area.selectionStart, area.selectionEnd));
          assert.match(exact, /LocalStatement/);
          assert.equal(await page.locator('#latex-text').inputValue(), text);
        }
        return;
      }
      await delay(120);
    }
    assert.fail('Multi-file Tectonic compilation did not finish');
  });

test('Tectonic embeds explicit project fonts and resolves inherited variant names from a subdocument',
  { skip: !existsSync(compiler) || !projectFontFixtures?.every(existsSync), timeout: 28_000 }, async t => {
    const { origin, send } = await workbench(t, { env: { YANLU_TECTONIC: compiler } });
    const upload = async (name, folder, body, destination = project) => {
      const response = await fetch(origin + destination + '/files?' + new URLSearchParams({ name, folder }), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
      });
      assert.equal(response.status, 201, await response.clone().text());
    };
    const fonts = await Promise.all(projectFontFixtures.map(path => readFile(path)));
    await upload('Paper-Regular.ttf', 'draft/fonts', fonts[0]);
    await upload('Paper-Bold.ttf', 'draft/fonts', fonts[1]);
    const preamble = '\\setmainfont{Paper}[Path={fonts/},Extension=.ttf,UprightFont=*-Regular,BoldFont=*-Bold]';
    await upload('project-style.tex', 'draft/layout', preamble);
    const lines = process.platform === 'win32' ? ['研录中文样本 Alpha', '字体版本可复现 Beta'] : ['Regular fixture Alpha', 'Bold fixture Beta'];
    const text = ['\\documentclass{article}', '\\usepackage{fontspec}', '\\input{layout/project-style}', '\\begin{document}',
      '\\noindent ' + lines[0], '\\par\\textbf{' + lines[1] + '}', '\\end{document}'].join('\n');
    const compile = async (name, text) => {
      const { id } = await send(project + '/drafts/compile', { name, folder: 'draft', text });
      for (let i = 0; i < 180; i++) {
        const job = await send(project + '/compilations/' + id);
        if (job.status !== 'running') return job;
        await delay(100);
      }
      assert.fail('Project font compilation did not finish');
    };
    const job = await compile('paper.tex', text);
    assert.equal(job.status, 'completed', job.error);
    const location = project + '/files/' + job.file.id;
    const output = await send(location + '/text');
    for (const line of lines) assert.ok(output.text.includes(line), output.text);
    const mapping = await send(location + '/sync');
    assert.ok(mapping.documents.some(item => item.path === 'layout/project-style.tex' && item.text === preamble));
    const data = new Uint8Array(await fetch(origin + location).then(response => response.arrayBuffer()));
    const { getDocument, OPS } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const loading = getDocument({ data, disableFontFace: true, fontExtraProperties: true });
    try {
      const document = await loading.promise;
      const page = await document.getPage(1);
      const commands = await page.getOperatorList();
      const names = new Set(commands.fnArray.flatMap((op, index) => op === OPS.setFont ? [commands.argsArray[index][0]] : []));
      const embedded = [...names].map(name => page.commonObjs.get(name)).filter(font => !font.missingFile);
      const variants = process.platform === 'win32' ? [/SimHei/i, /KaiTi/i] : [/DejaVuSans$/i, /DejaVuSans-Bold$/i];
      for (const variant of variants) assert.ok(embedded.some(font => variant.test(font.name)));
    } finally { await loading.destroy(); }
    const other = await send('/api/projects', { name: 'Separate Font Project' });
    await upload('SeparateProjectOnly.ttf', 'draft/fonts', fonts[0], '/api/projects/' + other.id);
    const sameReferences = text.replace('\\input{layout/project-style}',
      '\\setmainfont[Path=fonts/,BoldFont=SeparateProjectOnly.ttf]{SeparateProjectOnly.ttf}');
    const missing = await compile('outside.tex', sameReferences);
    assert.equal(missing.status, 'failed');
    assert.equal(missing.file, undefined);
    await upload('SeparateProjectOnly.ttf', 'draft/fonts', fonts[0]);
    const available = await compile('outside.tex', sameReferences);
    assert.equal(available.status, 'completed', available.error);
  });
