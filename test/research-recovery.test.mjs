import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { createWorkbench } from '../server.mjs';

const project = '/api/projects/research';
const cwd = fileURLToPath(new URL('..', import.meta.url));
const program = `
import { createWorkbench } from './server.mjs';
const port = process.env.RECOVERY_FIXTURE_PROVIDER;
const app = createWorkbench({
  directory: process.env.RECOVERY_FIXTURE_DATA,
  env: {
    OPENAI_BASE_URL: process.env.RECOVERY_FIXTURE_MODEL, OPENAI_API_KEY: process.env.RECOVERY_FIXTURE_KEY,
    OPENAI_MODEL: 'recovery-fixture', YANLU_MODEL_STREAM: '0',
    YANLU_COMPUTE: '1', YANLU_BROWSER: '0', YANLU_EMBEDDED: process.env.RECOVERY_FIXTURE_EMBEDDED,
    YANLU_BROWSER_BIN: process.env.YANLU_BROWSER_BIN,
  },
  computeTransport: (host, args, options) => fetch(port + '/compute', {
    method: 'POST', body: options.input, signal: process.env.RECOVERY_FIXTURE_IGNORE_ABORT === '1' ? undefined : options.signal,
  }).then(response => response.text()),
  fullText: (pmcid, signal) => fetch(port + '/open-text-fixture', {
    method: 'POST', body: JSON.stringify({ pmcid }), signal,
  }).then(response => response.json()),
});
process.on('SIGTERM', () => { void app.close().then(() => process.exit(0)); });
console.log(await app.listen(0));
`;

async function fixture(t, responder, ignoreAbort = false) {
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, 'yanlu-task-recovery-'));
  const provider = createServer(async (req, res) => {
    const buffers = [];
    for await (const chunk of req) buffers.push(chunk);
    responder(req.url, JSON.parse(Buffer.concat(buffers).toString('utf8') || '{}'), res);
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const providerUrl = 'http://127.0.0.1:' + provider.address().port;
  let child;
  const stop = async () => {
    if (!child) return;
    const instance = child;
    child = undefined;
    if (instance.exitCode !== null || instance.signalCode !== null) return;
    const closed = once(instance, 'close');
    instance.kill(process.platform === 'win32' ? undefined : 'SIGKILL');
    await closed;
  };
  t.after(async () => {
    await stop();
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    const target = await realpath(directory);
    if (dirname(target) === root && basename(target).startsWith('yanlu-task-recovery-')) {
      await rm(target, { recursive: true, force: true });
    }
  });
  const start = async (model = providerUrl + '/v1', key = '', enableEmbedded = false) => {
    child = spawn(process.execPath, ['--input-type=module', '--eval', program], {
      cwd, windowsHide: true,
      env: { ...process.env, RECOVERY_FIXTURE_DATA: directory, RECOVERY_FIXTURE_MODEL: model,
        RECOVERY_FIXTURE_PROVIDER: providerUrl, RECOVERY_FIXTURE_KEY: key, RECOVERY_FIXTURE_IGNORE_ABORT: ignoreAbort ? '1' : '0',
        RECOVERY_FIXTURE_EMBEDDED: enableEmbedded ? '1' : '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const origin = await new Promise((resolve, reject) => {
      let output = '';
      let failure = '';
      child.stderr.on('data', chunk => { failure = (failure + chunk).slice(-2000); });
      child.stdout.on('data', chunk => {
        output += chunk;
        const url = /^http:\/\/127\.0\.0\.1:\d+/m.exec(output)?.[0];
        if (url) resolve(url);
      });
      child.once('error', reject);
      child.once('exit', () => reject(new Error(failure || 'Fixture exited unexpectedly')));
    });
    return {
      origin,
      async call(path, input, method = input === undefined ? 'GET' : 'POST', status = 200) {
        const response = await fetch(origin + path, input === undefined ? { method } : {
          method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
        });
        const data = await response.json();
        assert.equal(response.status, status, JSON.stringify(data));
        return data;
      },
    };
  };
  return { start, stop, providerUrl, directory };
}

const chromiumAvailable = [process.env.YANLU_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome']
  .some(path => path && existsSync(path));

test('queued container jobs keep their inputs across restart and never resubmit unconfirmed work',
  { timeout: 30_000 }, async t => {
    const dispatched = [];
    const recovery = await fixture(t, (path, input, response) => {
      assert.equal(path, '/compute');
      dispatched.push(input);
      if (input.source === 'print("queued original")') {
        response.end(JSON.stringify({ status: 0, stdout: 'finished once', stderr: '', assets: [] }));
      }
    });
    let api = await recovery.start();
    const compute = project + '/compute';
    const runs = project + '/runs/';
    const holding = await Promise.all(Array.from({ length: 3 }, (_item, index) =>
      api.call(compute, { host: 'local', source: 'print("held ' + index + '")' }, 'POST', 202)));
    await until(() => dispatched.length, count => count === 3);
    async function upload(content) {
      const response = await fetch(api.origin + project + '/files?name=exact.csv', {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: content,
      });
      assert.equal(response.status, 201);
      return response.json();
    }
    const sample = await upload('datum\n7\n');
    const scheduled = await api.call(compute, { host: 'local', source: 'print("queued original")', files: [sample.id], checkpoints: true }, 'POST', 202);
    const canceled = await api.call(compute, { host: 'local', source: 'print("canceled")' }, 'POST', 202);
    assert.equal((await api.call(runs + scheduled.id)).status, 'queued');
    assert.equal((await api.call(runs + canceled.id)).status, 'queued');
    await api.call(runs + canceled.id + '/stop', {});
    await upload('datum\n700\n');
    assert.equal(dispatched.length, 3);
    await recovery.stop();
    api = await recovery.start();
    await until(() => dispatched.length, count => count === 4);
    assert.equal(dispatched[3].source, 'print("queued original")');
    assert.equal(dispatched[3].checkpoints, true);
    assert.equal(Buffer.from(dispatched[3].files[0].data, 'base64').toString(), 'datum\n7\n');
    const done = await until(() => api.call(runs + scheduled.id), run => run.status === 'completed');
    assert.equal(done.id, scheduled.id);
    assert.match(done.answer, /finished once/);
    assert.equal((await api.call(runs + canceled.id)).status, 'stopped');
    for (const { id } of holding) {
      const run = await api.call(runs + id);
      assert.equal(run.status, 'waiting');
      assert.equal(run.unconfirmedCompute, true);
      assert.equal(run.canSupplement, false);
      await api.call(runs + id + '/resume', { skipUnconfirmed: true }, 'POST', 409);
    }
    assert.equal(dispatched.length, 4);
  });

test('an interrupted offline Python job retries the same run from its submitted input and commits files once',
  { timeout: 34_000, skip: !chromiumAvailable }, async t => {
    const fixtureApp = await fixture(t, (_path, _input, res) => {
      res.writeHead(500);
      res.end('Offline compute does not use a model');
    });
    const first = await fixtureApp.start(undefined, '', true);
    const upload = await fetch(first.origin + project + '/files?name=original.txt', {
      method: 'POST', body: 'submitted content', headers: { 'Content-Type': 'application/octet-stream' },
    });
    assert.equal(upload.status, 201);
    const file = await upload.json();
    const source = "from pathlib import Path\nimport time\ntime.sleep(1.5)\nPath('results/restored.txt').write_text(Path('data/original.txt').read_text())\nprint('completed offline')";
    const { id } = await first.call(project + '/compute', { host: 'embedded', source, files: [file.id] }, 'POST', 202);
    const path = project + '/runs/' + id;
    await until(() => first.call(path), run => run.events.some(event => event.text.startsWith('在隔离环境执行')));
    assert.equal((await first.call(path)).status, 'running');
    await fixtureApp.stop();
    const disabled = await fixtureApp.start();
    assert.equal((await disabled.call(path)).status, 'waiting');
    await disabled.call(path + '/resume', {}, 'POST', 409);
    await disabled.call(project + '/files/' + file.id, { name: 'renamed.txt' }, 'PATCH');
    await fixtureApp.stop();
    const enabled = await fixtureApp.start(undefined, '', true);
    const finished = await until(() => enabled.call(path), run => !['running', 'waiting'].includes(run.status), 350);
    assert.equal(finished.status, 'completed', finished.error);
    assert.match(finished.answer, /completed offline/);
    const executions = finished.events.filter(event => event.text.startsWith('在隔离环境执行')).map(event => event.detail);
    assert.equal(executions.length, 2);
    const sha256 = value => createHash('sha256').update(value).digest('hex');
    for (const execution of executions) {
      assert.equal(execution.runtime.platform, process.platform);
      assert.equal(execution.runtime.node, process.versions.node);
      assert.match(execution.runtime.release, /^\d+\.\d+\.\d+$/);
      assert.equal(execution.compute.type, 'embedded');
      assert.equal(execution.sourceSha256, sha256(source));
      assert.deepEqual(execution.inputVersions, [{ id: file.id, name: 'original.txt', sha256: sha256('submitted content') }]);
    }
    const files = (await enabled.call(project)).files;
    assert.equal(files.filter(item => item.name === 'research-task.py').length, 1);
    const output = files.filter(item => item.name === 'restored.txt');
    assert.equal(output.length, 1);
    const result = await fetch(enabled.origin + project + '/files/' + output[0].id);
    assert.equal(await result.text(), 'submitted content');
  });

test('restarting an interrupted direct image request preserves usage and does not dispatch another provider call',
  { timeout: 20_000 }, async t => {
    const sent = Promise.withResolvers();
    let attempts = 0;
    const fixtureApp = await fixture(t, (url, _input, response) => {
      if (url.endsWith('/images/generations')) {
        attempts++;
        sent.resolve();
        return;
      }
      response.writeHead(404);
      response.end();
    });
    const first = await fixtureApp.start();
    const { id } = await first.call(project + '/images', { model: 'image-fixture', prompt: 'Illustrate the analysis' }, 'POST', 202);
    await sent.promise;
    const path = project + '/runs/' + id;
    assert.equal((await first.call(path)).status, 'running');
    await fixtureApp.stop();
    const next = await fixtureApp.start();
    const interrupted = await next.call(path);
    assert.equal(interrupted.status, 'failed');
    assert.match(interrupted.error, /核对原作业和用量/);
    const usage = await next.call(project + '/usage');
    assert.equal(usage.totals.calls, 1);
    assert.equal(usage.recent[0].run, id);
    assert.equal((await next.call(project)).files.length, 0);
    assert.equal(attempts, 1);
  });

function model(res, message) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message }] }));
}

function tool(name, args) {
  return { tool_calls: [{ id: 'tool-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
}

async function until(get, condition, attempts = 150) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await get();
    if (condition(value)) return value;
    await delay(40);
  }
  throw new Error('Timed out waiting for the recovered task.');
}

test('supplements stay on the same task, preserve tool protocol order and survive forced process restart', { timeout: 25_000 }, async t => {
  const calls = [];
  const workbench = await fixture(t, (_path, input, response) => calls.push({ input, response }));
  let api = await workbench.start();
  const run = await api.call(project + '/runs', { prompt: 'Initial question' }, 'POST', 202);
  const address = project + '/runs/' + run.id;
  await until(() => calls.length, count => count === 1);
  assert.equal((await api.call(address)).canSupplement, true);
  const saved = { id: 'keep-message', text: 'Include the sensitivity check.' };
  const canceled = { id: 'omit-message', text: 'Do not send this draft instruction.' };
  assert.equal((await api.call(address + '/messages', saved, 'POST', 202)).status, 'queued');
  assert.equal((await api.call(address + '/messages', saved)).status, 'queued');
  await api.call(address + '/messages', { ...saved, text: 'Conflicting duplicate' }, 'POST', 409);
  await api.call(address + '/messages', canceled, 'POST', 202);
  assert.equal((await api.call(address + '/messages?id=' + canceled.id, undefined, 'DELETE')).status, 'canceled');
  model(calls[0].response, tool('save_draft', { name: 'evidence.md', content: 'Draft evidence' }));
  await until(() => calls.length, count => count === 2);
  const second = calls[1].input.messages;
  assert.deepEqual(second.slice(-3).map(message => message.role), ['assistant', 'tool', 'user']);
  assert.equal(second.at(-1).content, saved.text);
  const before = await api.call(address);
  assert.deepEqual(before.messages.map(message => [message.id, message.status]), [[saved.id, 'adopted'], [canceled.id, 'canceled']]);
  await api.call(address + '/messages?id=' + saved.id, undefined, 'DELETE', 409);
  const pending = { id: 'restart-message', text: 'Also record what remains uncertain.' };
  await api.call(address + '/messages', pending, 'POST', 202);
  await workbench.stop();
  api = await workbench.start();
  assert.equal((await api.call(address)).unconfirmedModel?.role, 'main');
  assert.equal(calls.length, 2);
  await api.call(address + '/resume', { retryUnconfirmedModel: true }, 'POST', 202);
  await until(() => calls.length, count => count === 3);
  const replay = calls[2].input.messages;
  assert.deepEqual(replay, [...second, { role: 'user', content: pending.text }]);
  model(calls[2].response, { content: 'Updated response used both additions.' });
  const completed = await until(() => api.call(address), task => task.status === 'completed');
  assert.equal(completed.answer, 'Updated response used both additions.');
  assert.equal(completed.canSupplement, false);
  assert.deepEqual(completed.messages.map(message => message.status), ['adopted', 'canceled', 'adopted']);
  assert.equal((await api.call(address + '/messages', saved)).status, 'adopted');
  await api.call(address + '/messages', { id: 'after-completion', text: 'too late' }, 'POST', 409);
  const follow = await api.call(project + '/runs', { prompt: 'Continue with the same evidence', parent: run.id }, 'POST', 202);
  await until(() => calls.length, count => count === 4);
  const context = calls[3].input.messages;
  assert.ok(context.some(message => message.content?.includes(pending.text)));
  assert.ok(context.every(message => !message.content?.includes(canceled.text)));
  model(calls[3].response, { content: 'Follow-up completed.' });
  await until(() => api.call(project + '/runs/' + follow.id), task => task.status === 'completed');
});

test('supplements left at successful settlement become one durable and ordered followup', { timeout: 25_000 }, async t => {
  const calls = [];
  const recovery = await fixture(t, (_path, input, response) => {
    calls.push({ input, response });
    if (calls.length <= 9) model(response, tool('save_draft', { name: 'part-' + calls.length + '.md', content: 'evidence' }));
  });
  let api = await recovery.start();
  const runs = project + '/runs';
  const started = await api.call(runs, { prompt: 'Original analysis' }, 'POST', 202);
  const address = runs + '/' + started.id;
  await until(() => calls.length, count => count === 10);
  const first = { id: 'after-step-limit-1', text: 'Disclose the scope restriction.' };
  const second = { id: 'after-step-limit-2', text: 'Summarize the unresolved evidence gaps.' };
  for (const message of [first, second]) await api.call(address + '/messages', message, 'POST', 202);
  model(calls[9].response, { content: 'Original result is ready.' });
  await until(() => calls.length, count => count === 11);
  const saved = await api.call(address);
  assert.equal(saved.status, 'completed');
  assert.equal(saved.answer, 'Original result is ready.');
  assert.deepEqual(saved.messages.map(message => message.status), ['forwarded', 'forwarded']);
  const [forwarded] = saved.messages;
  assert.equal(saved.messages[1].followup, forwarded.followup);
  const continuation = runs + '/' + forwarded.followup;
  assert.equal((await api.call(continuation)).parent, started.id);
  assert.deepEqual(calls[10].input.messages.slice(-3), [
    { role: 'user', content: 'Original analysis' },
    { role: 'assistant', content: 'Original result is ready.' },
    { role: 'user', content: first.text + '\n\n' + second.text },
  ]);
  assert.equal((await api.call(address + '/messages', { ...first, handoff: true })).followup, forwarded.followup);
  await api.call(address + '/messages', { id: 'past-first-handoff', text: 'Send elsewhere', handoff: true }, 'POST', 409);
  await recovery.stop();
  api = await recovery.start();
  assert.equal((await api.call(continuation)).unconfirmedModel?.role, 'main');
  assert.equal(calls.length, 11);
  await api.call(continuation + '/resume', { retryUnconfirmedModel: true }, 'POST', 202);
  await until(() => calls.length, count => count === 12);
  assert.deepEqual(calls[11].input.messages, calls[10].input.messages);
  assert.equal((await api.call(address)).messages[0].followup, forwarded.followup);
  model(calls[11].response, { content: 'The requested followup is complete.' });
  await until(() => api.call(continuation), task => task.status === 'completed');
  assert.equal((await api.call(runs)).length, 2);
});

test('an in-flight supplement may cross successful settlement explicitly, while stopped tasks remain stopped', { timeout: 25_000 }, async t => {
  const calls = [];
  const recovery = await fixture(t, (_path, input, response) => calls.push({ input, response }));
  const api = await recovery.start();
  const runs = project + '/runs';
  const started = await api.call(runs, { prompt: 'Complete before the addition arrives' }, 'POST', 202);
  const address = runs + '/' + started.id;
  await until(() => calls.length, count => count === 1);
  model(calls[0].response, { content: 'Finished.' });
  await until(() => api.call(address), task => task.status === 'completed');
  const late = { id: 'late-addition', text: 'Follow through on the result.' };
  await api.call(address + '/messages', late, 'POST', 409);
  const sent = await api.call(address + '/messages', { ...late, handoff: true }, 'POST', 202);
  assert.equal(sent.status, 'forwarded');
  assert.equal((await api.call(address + '/messages', late)).followup, sent.followup);
  await until(() => calls.length, count => count === 2);
  const answer = runs + '/' + sent.followup;
  assert.equal((await api.call(answer)).parent, started.id);
  await api.call(answer + '/messages', { id: 'queued-at-stop', text: 'Must remain unsent.' }, 'POST', 202);
  await api.call(answer + '/stop', {});
  const stopped = await api.call(answer);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.messages[0].status, 'discarded');
  await api.call(answer + '/messages', { id: 'after-stop', text: 'This must also remain unsent.', handoff: true }, 'POST', 409);
  assert.equal((await api.call(runs)).length, 2);
  assert.equal(calls.length, 2);
});

test('a project file mention keeps the chosen version across replacement, forced restart and follow-up', { timeout: 25_000 }, async t => {
  const calls = [];
  const recovery = await fixture(t, (_path, input, response) => calls.push({ input, response }));
  const first = await recovery.start();
  async function upload(app, area, text) {
    const response = await fetch(app.origin + area + '/files?name=source.txt&folder=methods', {
      method: 'POST', body: text, headers: { 'Content-Type': 'application/octet-stream' },
    });
    assert.equal(response.status, 201, await response.clone().text());
    return response.json();
  }
  const original = await upload(first, project, 'version expressly chosen');
  const other = await first.call('/api/projects', { name: 'Separate project' }, 'POST', 201);
  const foreign = await upload(first, '/api/projects/' + other.id, 'other project file');
  const runs = project + '/runs';
  await first.call(runs, { prompt: 'Outside the project', attachments: [foreign.id] }, 'POST', 400);
  await first.call(runs, { prompt: 'Too many', attachments: Array(9).fill(original.id) }, 'POST', 400);
  assert.equal(calls.length, 0);
  let run;
  let page;
  if (chromiumAvailable) {
    const browser = await chromium.launch({ executablePath: installedChromium(process.env), chromiumSandbox: true });
    t.after(() => browser.close());
    page = await browser.newPage();
    page.setDefaultTimeout(8500);
    await page.goto(first.origin);
    await page.locator('#prompt').fill('Read the selected evidence @source');
    const menu = page.getByRole('listbox', { name: '研究任务引用' });
    await menu.getByRole('option', { name: '文件 · methods/source.txt' }).click();
    await page.getByRole('button', { name: '移除项目文件 methods/source.txt' }).waitFor();
    await upload(first, project, 'newly uploaded version');
    const submitted = page.waitForResponse(response => response.url().endsWith(runs) && response.request().method() === 'POST');
    await page.getByRole('button', { name: '运行任务' }).click();
    const response = await submitted;
    assert.equal(response.status(), 202);
    run = await response.json();
    await page.locator('#run-attachments').getByRole('button', { name: 'methods/source.txt' }).waitFor();
  } else {
    await upload(first, project, 'newly uploaded version');
    run = await first.call(runs, { prompt: 'Read the selected evidence', attachments: [original.id] }, 'POST', 202);
  }
  const address = runs + '/' + run.id;
  await until(() => calls.length, count => count === 1);
  assert.match(calls[0].input.messages.at(-1).content, new RegExp(original.id));
  assert.doesNotMatch(calls[0].input.messages.at(-1).content, /version expressly chosen|newly uploaded version/);
  await recovery.stop();
  const legacy = new DatabaseSync(join(recovery.directory, 'workbench.sqlite'));
  try {
    legacy.prepare("UPDATE research_checkpoints SET progress = json_remove(progress, '$.tracksModelRequests', '$.modelAttempt') WHERE run = ?")
      .run(run.id);
  } finally { legacy.close(); }
  const restored = await recovery.start();
  assert.equal((await restored.call(address)).unconfirmedModel?.legacy, true);
  assert.equal(calls.length, 1);
  await restored.call(address + '/resume', { retryUnconfirmedModel: true }, 'POST', 202);
  await until(() => calls.length, count => count === 2);
  assert.deepEqual(calls[1].input.messages, calls[0].input.messages);
  assert.deepEqual((await restored.call(address)).preferences.attachments.map(file => file.id), [original.id]);
  model(calls[1].response, tool('read_document', { file_id: original.id }));
  await until(() => calls.length, count => count === 3);
  assert.match(calls[2].input.messages.at(-1).content, /version expressly chosen/);
  assert.doesNotMatch(calls[2].input.messages.at(-1).content, /newly uploaded version/);
  model(calls[2].response, { content: 'I read the version attached to this task.' });
  await until(() => restored.call(address), task => task.status === 'completed');
  if (page) {
    const sessionGate = Promise.withResolvers();
    const projectGate = Promise.withResolvers();
    await page.route(restored.origin + '/api/auth/session', async route => {
      await sessionGate.promise;
      await route.continue();
    }, { times: 1 });
    await page.route(restored.origin + project, async route => {
      await projectGate.promise;
      await route.continue();
    }, { times: 1 });
    const referenceText = 'Compare this result @Read the selected';
    const prompt = page.locator('#prompt');
    const choice = page.getByRole('option', { name: '任务 · Read the selected evidence' });
    try {
      await page.goto(restored.origin, { waitUntil: 'domcontentloaded' });
      await prompt.fill(referenceText);
      assert.equal(await page.locator('#start-task').isDisabled(), true);
      assert.equal(await choice.count(), 0);
      const loadingProject = page.waitForRequest(restored.origin + project);
      sessionGate.resolve();
      await loadingProject;
      assert.equal(await prompt.inputValue(), referenceText);
      assert.equal(await choice.count(), 0);
      projectGate.resolve();
      await choice.click();
    } finally {
      sessionGate.resolve();
      projectGate.resolve();
    }
    await page.getByRole('button', { name: '移除参考任务 Read the selected evidence' }).waitFor();
  }
  await restored.call(runs, { prompt: 'Continue the reading', parent: run.id }, 'POST', 202);
  await until(() => calls.length, count => count === 4);
  assert.match(calls[3].input.messages.at(-3).content, new RegExp(original.id));
  model(calls[3].response, { content: 'Continuation completed.' });
});

test('failed project selection restores the displayed project and suppresses its references while loading',
  { skip: !chromiumAvailable, timeout: 20_000 }, async t => {
    const recovery = await fixture(t, (_path, _input, response) => response.writeHead(500).end());
    const api = await recovery.start();
    const other = await api.call('/api/projects', { name: 'A different project' }, 'POST', 201);
    await api.call(project + '/folders', { path: 'research-only' }, 'POST', 201);
    const browser = await chromium.launch({ executablePath: installedChromium(process.env), chromiumSandbox: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const failed = Promise.withResolvers();
    await page.route(api.origin + '/api/projects/' + other.id, async route => {
      await failed.promise;
      await route.fulfill({ status: 503, json: { error: '项目暂时无法打开。' } });
    });
    try {
      await page.goto(api.origin);
      const projects = page.locator('#projects');
      const prompt = page.locator('#prompt');
      const latest = page.getByRole('option', { name: '目录 · research-only', exact: true });
      await projects.locator('option[value="research"]').waitFor({ state: 'attached' });
      await prompt.fill('Review @research-only');
      await latest.waitFor();
      await projects.selectOption(other.id);
      await prompt.fill('Review @research-only');
      assert.equal(await latest.count(), 0);
      assert.equal(await page.locator('#start-task').isDisabled(), true);
      failed.resolve();
      await page.getByText('项目暂时无法打开。', { exact: true }).waitFor();
      assert.equal(await projects.inputValue(), 'research');
      assert.equal(await page.locator('#start-task').isEnabled(), true);
      assert.equal(await prompt.inputValue(), 'Review @research-only');
    } finally { failed.resolve(); }
  });

test('a directory mention lists only current project entries and paginates without skipping a file', { timeout: 25_000 }, async t => {
  const calls = [];
  const recovery = await fixture(t, (_path, input, response) => calls.push({ input, response }));
  const api = await recovery.start();
  const runs = project + '/runs';
  await api.call(project + '/folders', { path: 'evidence/nested' }, 'POST', 201);
  const other = await api.call('/api/projects', { name: 'Other records' }, 'POST', 201);
  await api.call('/api/projects/' + other.id + '/folders', { path: 'not-in-this-project' }, 'POST', 201);
  await api.call(runs, { prompt: 'Try invalid directory', directories: ['not-in-this-project'] }, 'POST', 400);
  await api.call(runs, { prompt: 'Try noncanonical directory', directories: ['evidence/../nested'] }, 'POST', 400);
  assert.equal(calls.length, 0);
  async function upload(name, folder = 'evidence') {
    const response = await fetch(api.origin + project + '/files?' + new URLSearchParams({ name, folder }), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: name,
    });
    assert.equal(response.status, 201);
    return response.json();
  }
  const previous = await upload('same.txt');
  const current = await upload('same.txt');
  const child = await upload('nested-only.txt', 'evidence/nested');
  const discarded = await upload('deleted.txt');
  await api.call(project + '/files/' + discarded.id, undefined, 'DELETE');
  const additional = await Promise.all(Array.from({ length: 35 }, (_, index) => upload('result-' + index + '.txt')));
  let run;
  if (chromiumAvailable) {
    const browser = await chromium.launch({ executablePath: installedChromium(process.env), chromiumSandbox: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(api.origin);
    await page.locator('#prompt').fill('Enumerate the materials @evidence');
    await page.getByRole('option', { name: '目录 · evidence', exact: true }).click();
    await page.getByRole('button', { name: '移除项目目录 evidence' }).waitFor();
    const submitted = page.waitForResponse(response => response.url().endsWith(runs) && response.request().method() === 'POST');
    await page.getByRole('button', { name: '运行任务' }).click();
    const response = await submitted;
    assert.equal(response.status(), 202);
    run = await response.json();
    await page.locator('#run-directories').getByText('evidence', { exact: true }).waitFor();
  } else {
    run = await api.call(runs, { prompt: 'Enumerate the materials', directories: ['evidence'] }, 'POST', 202);
  }
  await until(() => calls.length, count => count === 1);
  assert.match(calls[0].input.messages.at(-1).content, /\["evidence"\]/);
  model(calls[0].response, tool('list_project_directory', { path: 'evidence' }));
  await until(() => calls.length, count => count === 2);
  const first = JSON.parse(calls[1].input.messages.at(-1).content);
  assert.equal(first.nextOffset, 35);
  assert.deepEqual(first.entries[0], { path: 'evidence/nested', type: 'directory' });
  model(calls[1].response, tool('list_project_directory', { path: 'evidence', offset: first.nextOffset }));
  await until(() => calls.length, count => count === 3);
  const second = JSON.parse(calls[2].input.messages.at(-1).content);
  assert.equal(second.nextOffset, null);
  const ids = [...first.entries, ...second.entries].filter(item => item.type === 'file').map(item => item.id);
  assert.deepEqual(ids.toSorted(), [current.id, ...additional.map(file => file.id)].toSorted());
  assert.ok(!ids.includes(previous.id) && !ids.includes(child.id) && !ids.includes(discarded.id));
  model(calls[2].response, { content: 'Directory enumerated.' });
  await until(() => api.call(runs + '/' + run.id), task => task.status === 'completed');
});

test('Chromium can replay saved task events and their original artifacts without running tools again',
  { skip: !chromiumAvailable, timeout: 25_000 }, async t => {
    const calls = [];
    const recovery = await fixture(t, (_path, input, response) => calls.push({ input, response }));
    const api = await recovery.start();
    const runs = project + '/runs';
    const { id } = await api.call(runs, { prompt: 'Build the replay example' }, 'POST', 202);
    await until(() => calls.length, count => count === 1);
    model(calls[0].response, tool('save_draft', { name: 'evidence.md', content: 'historical version' }));
    await until(() => calls.length, count => count === 2);
    model(calls[1].response, { content: 'Final answer to the replay example.' });
    const run = await until(() => api.call(runs + '/' + id), task => task.status === 'completed');
    const startup = run.events.find(event => event.text.startsWith('开始运行')).detail;
    assert.deepEqual([startup.runtime.platform, startup.runtime.architecture, startup.runtime.node],
      [process.platform, process.arch, process.versions.node]);
    assert.equal(startup.model, 'recovery-fixture');
    const result = run.events.find(event => event.detail?.tool === 'save_draft' && event.detail?.output);
    const saved = JSON.parse(result.detail.output);
    const artifactStep = run.events.findIndex(event => event === result || event.detail?.files?.some(file => file.id === saved.id)) + 1;
    assert.ok(artifactStep > 1 && artifactStep < run.events.length);
    const changed = await fetch(api.origin + project + '/files?name=evidence.md', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: 'live version after the task',
    });
    assert.equal(changed.status, 201);
    const browser = await chromium.launch({ executablePath: installedChromium(process.env), chromiumSandbox: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(7000);
    await page.goto(api.origin);
    await page.getByRole('button', { name: /Build the replay example/ }).click();
    await page.getByText('Final answer to the replay example.', { exact: true }).waitFor();
    await page.getByRole('button', { name: '回放记录' }).click();
    const timeline = page.locator('#run-events > li');
    assert.equal(await timeline.count(), 0);
    assert.equal(await page.locator('#run-answer').isHidden(), true);
    await page.getByRole('button', { name: '下一步' }).click();
    assert.equal(await timeline.count(), 1);
    const seek = page.getByRole('slider', { name: '回放步骤' });
    await seek.evaluate((element, value) => {
      element.value = value;
      element.dispatchEvent(new Event('input', { bubbles: true }));
    }, artifactStep);
    const historical = page.getByRole('link', { name: '下载版本 evidence.md' });
    assert.ok((await historical.getAttribute('href')).endsWith(saved.id));
    assert.equal(await fetch(api.origin + project + '/files/' + saved.id).then(response => response.text()), 'historical version');
    await page.getByRole('button', { name: '上一步' }).click();
    assert.equal(await historical.count(), 0);
    await page.getByRole('button', { name: '播放', exact: true }).click();
    await page.getByText('Final answer to the replay example.', { exact: true }).waitFor();
    assert.equal(await timeline.count(), run.events.length);
    await page.getByRole('button', { name: '重新播放' }).click();
    await page.getByRole('button', { name: '暂停' }).click();
    assert.equal(await page.locator('#run-answer').isHidden(), true);
    await page.getByRole('button', { name: '结束回放' }).click();
    assert.equal(await timeline.count(), run.events.length);
    assert.equal(await page.locator('#run-answer').isVisible(), true);
    assert.equal(calls.length, 2);
  });

test('visible SSE text replays in order across a tool call and a forced restart', { timeout: 35_000 }, async t => {
  const calls = [];
  const recovery = await fixture(t, (_path, input, response) => calls.push({ input, response }));
  const first = await recovery.start();
  const { id } = await first.call(project + '/runs', { prompt: 'Trace the streamed answer' }, 'POST', 202);
  const path = project + '/runs/' + id;
  const push = (response, delta) => response.write('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n');
  const frames = run => run.events.filter(event => event.detail?.answerFrame).map(event => event.detail.answerFrame);
  await until(() => calls.length, count => count === 1);
  calls[0].response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  push(calls[0].response, { content: '第一轮输出。' });
  await until(() => first.call(path), run => run.answer === '第一轮输出。' && frames(run).length === 1);
  push(calls[0].response, { tool_calls: [{
    index: 0, id: 'draft-with-streamed-text', function: { name: 'save_draft', arguments: JSON.stringify({ name: 'trace.md', content: 'tool output' }) },
  }] });
  calls[0].response.end('data: [DONE]\n\n');
  await until(() => calls.length, count => count === 2);
  calls[1].response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  push(calls[1].response, { content: '中断前出现的文字。' });
  await until(() => first.call(path), run => run.answer === '中断前出现的文字。' && frames(run).length === 2);
  await recovery.stop();
  const restored = await recovery.start();
  const waiting = await restored.call(path);
  assert.equal(waiting.answer, '中断前出现的文字。');
  assert.equal(waiting.unconfirmedModel?.role, 'main');
  assert.equal(calls.length, 2);
  await restored.call(path + '/resume', {}, 'POST', 409);
  await restored.call(path + '/resume', { retryUnconfirmedModel: true }, 'POST', 202);
  await until(() => calls.length, count => count === 3);
  assert.deepEqual(calls[2].input.messages, calls[1].input.messages);
  calls[2].response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  push(calls[2].response, { content: '恢复：' });
  await until(() => restored.call(path), run => run.answer === '恢复：' && frames(run).length === 3);
  push(calls[2].response, { content: '最终答复。' });
  calls[2].response.end('data: [DONE]\n\n');
  const complete = await until(() => restored.call(path), run => run.status === 'completed');
  assert.deepEqual(frames(complete), [
    { reset: true, delta: '第一轮输出。' }, { reset: true, delta: '中断前出现的文字。' },
    { reset: true, delta: '恢复：' }, { reset: false, delta: '最终答复。' },
  ]);
  assert.equal(complete.answer, '恢复：最终答复。');
  assert.equal((await restored.call(project)).files.filter(file => file.name === 'trace.md').length, 1);
  if (!chromiumAvailable) return;
  const browser = await chromium.launch({ executablePath: installedChromium(process.env), chromiumSandbox: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(restored.origin);
  await page.getByRole('button', { name: /Trace the streamed answer/ }).click();
  await page.getByRole('button', { name: '回放记录' }).click();
  const seek = page.getByRole('slider', { name: '回放步骤' });
  const visible = page.locator('#run-answer');
  const positions = complete.events.flatMap((event, index) => event.detail?.answerFrame ? [index + 1] : []);
  for (const [position, expected] of [
    [positions[1], '中断前出现的文字。'], [positions[2], '恢复：'], [positions[0], '第一轮输出。'], [positions[3], '恢复：最终答复。'],
  ]) {
    await seek.evaluate((element, value) => {
      element.value = value;
      element.dispatchEvent(new Event('input', { bubbles: true }));
    }, position);
    assert.equal(await visible.textContent(), expected);
    assert.equal(await visible.isVisible(), true);
  }
  assert.equal((await restored.call(path)).messages.length, 0);
  assert.equal(calls.length, 3);
});

test('a manual follow-up consumes its original author’s late-supplement window', { timeout: 25_000 }, async t => {
  const calls = [];
  const recovery = await fixture(t, (_path, input, response) => calls.push({ input, response }));
  const api = await recovery.start();
  const runs = project + '/runs';
  const parent = await api.call(runs, { prompt: 'Research before continuing manually' }, 'POST', 202);
  const address = runs + '/' + parent.id;
  await until(() => calls.length, count => count === 1);
  model(calls[0].response, { content: 'Parent answer.' });
  await until(() => api.call(address), task => task.status === 'completed');
  const child = await api.call(runs, { prompt: 'My manual follow-up', parent: parent.id }, 'POST', 202);
  await until(() => calls.length, count => count === 2);
  const late = { id: 'after-manual', text: 'Do not start a second child.', handoff: true };
  await api.call(address + '/messages', late, 'POST', 409);
  model(calls[1].response, { content: 'Manual answer.' });
  await until(() => api.call(runs + '/' + child.id), task => task.status === 'completed');
  await api.call(address + '/messages', late, 'POST', 409);
  assert.deepEqual((await api.call(address)).messages, []);
  assert.equal((await api.call(runs)).length, 2);
});

test('expediting an addition interrupts only the current model request and retains the updated task', { timeout: 24_000 }, async t => {
  const calls = [];
  const recovery = await fixture(t, (_path, input, response) => calls.push({ input, response }));
  const api = await recovery.start();
  const { id } = await api.call(project + '/runs', { prompt: 'Run the analysis', reviewer: 'reviewer' }, 'POST', 202);
  const address = project + '/runs/' + id;
  await until(() => calls.length, count => count === 1);
  model(calls[0].response, { content: 'Initial answer' });
  await until(() => calls.length, count => count === 2);
  assert.equal(calls[1].input.model, 'reviewer');
  const closed = once(calls[1].response, 'close');
  await api.call(address + '/expedite', {}, 'POST', 409);
  const extra = { id: 'urgent-message', text: 'Recompute with the updated inclusion criteria.' };
  await api.call(address + '/messages', extra, 'POST', 202);
  assert.equal((await api.call(address)).canExpedite, true);
  await api.call(address + '/expedite', {}, 'POST', 202);
  await closed;
  await until(() => calls.length, count => count === 3);
  assert.deepEqual(calls[2].input.messages.slice(-2), [
    { role: 'assistant', content: 'Initial answer' }, { role: 'user', content: extra.text },
  ]);
  assert.equal((await api.call(address)).messages[0].status, 'adopted');
  await api.call(address + '/expedite', {}, 'POST', 409);
  model(calls[2].response, { content: 'Updated answer' });
  await until(() => calls.length, count => count === 4);
  assert.equal(calls[3].input.model, 'reviewer');
  assert.match(calls[3].input.messages.at(-1).content, /updated inclusion criteria/);
  model(calls[3].response, { content: 'Updated scope verified' });
  const completed = await until(() => api.call(address), task => task.status === 'completed');
  assert.match(completed.answer, /Updated answer[\s\S]*Updated scope verified/);
  assert.doesNotMatch(completed.answer, /Initial answer/);
  assert.equal(completed.canExpedite, false);
});

test('queued research starts in order, keeps its identity on restart, and never dispatches canceled work',
  { timeout: 25_000 }, async t => {
    const dispatched = [];
    const held = new Map();
    let afterRestart = false;
    const recovery = await fixture(t, (_path, input, response) => {
      const prompt = input.messages.at(-1).content;
      dispatched.push(prompt);
      if (afterRestart) model(response, { content: 'Completed ' + prompt });
      else held.set(prompt, response);
    });
    const first = await recovery.start();
    async function submit(server, prompt) {
      const { id } = await server.call(project + '/runs', { prompt }, 'POST', 202);
      return project + '/runs/' + id;
    }
    await submit(first, 'active A');
    await submit(first, 'active B');
    await submit(first, 'active C');
    await until(() => Promise.resolve(held.size), count => count === 3);
    const oldest = await submit(first, 'queued oldest');
    const canceled = await submit(first, 'queued canceled');
    const newest = await submit(first, 'queued newest');
    const accepted = await first.call(oldest);
    assert.equal(accepted.status, 'queued');
    assert.match(accepted.events[0].text, /已排队/);
    await first.call(oldest + '/resume', {}, 'POST', 409);
    const childPrompt = await first.call(project + '/runs', { prompt: 'Continue an unfinished job', parent: accepted.id }, 'POST', 400);
    assert.match(childPrompt.error, /等待上一个任务结束/);
    const executablePath = installedChromium(process.env);
    if (executablePath) {
      const browser = await chromium.launch({ executablePath, chromiumSandbox: true });
      try {
        const page = await browser.newPage();
        page.setDefaultTimeout(7000);
        await page.goto(first.origin);
        await page.getByRole('button', { name: /queued canceled.*排队中/ }).click();
        const stopped = page.waitForResponse(first.origin + canceled + '/stop');
        await page.getByRole('button', { name: '取消排队' }).click();
        assert.equal((await stopped).status(), 200);
        await page.getByRole('button', { name: /queued canceled.*已停止/ }).waitFor();
      } finally { await browser.close(); }
    } else await first.call(canceled + '/stop', {});
    assert.equal((await first.call(canceled)).status, 'stopped');
    assert.equal(dispatched.length, 3);
    model(held.get('active A'), { content: 'Completed active A' });
    await until(() => Promise.resolve(dispatched.at(-1)), prompt => prompt === 'queued oldest');
    assert.equal((await first.call(oldest)).status, 'running');
    assert.equal((await first.call(newest)).status, 'queued');
    await recovery.stop();
    afterRestart = true;
    const next = await recovery.start();
    const restarted = await until(() => next.call(newest), run => run.status === 'completed');
    assert.equal(restarted.id, newest.split('/').at(-1));
    assert.match(restarted.answer, /Completed queued newest/);
    assert.equal(dispatched.filter(prompt => prompt === 'queued newest').length, 1);
    assert.equal(dispatched.includes('queued canceled'), false);
    assert.equal((await next.call(canceled)).status, 'stopped');
  });

test('an interrupted task resumes the same run from its committed draft and original provider',
  { timeout: 32_000 }, async t => {
    const received = Promise.withResolvers();
    let resume = false;
    let savedCalls = 0;
    const fixtureApp = await fixture(t, (path, request, res) => {
      const output = request.messages.at(-1);
      if (path.endsWith('/chat/completions') && output.role !== 'tool') {
        savedCalls++;
        model(res, tool('save_draft', { name: 'summary.md', content: 'One unique draft.' }));
      } else if (!resume) received.resolve();
      else {
        assert.equal(JSON.parse(output.content).name, 'summary.md');
        model(res, { content: 'Resumed with the previously saved draft.' });
      }
    });
    const first = await fixtureApp.start(undefined, 'temporary-fixture-key');
    const { id } = await first.call(project + '/runs', { prompt: 'Save a draft' }, 'POST', 202);
    await received.promise;
    const before = (await first.call(project)).files;
    assert.equal(before.length, 1);
    const secondWriter = createWorkbench({ directory: fixtureApp.directory, env: {} });
    try {
      await assert.rejects(secondWriter.listen(0), /数据目录已有工作台/);
    } finally { await secondWriter.close(); }
    assert.equal((await first.call(project + '/runs/' + id)).status, 'running');
    await fixtureApp.stop();
    resume = true;
    const next = await fixtureApp.start(fixtureApp.providerUrl + '/another-provider');
    const path = project + '/runs/' + id;
    const waiting = await next.call(path);
    assert.equal(waiting.status, 'waiting');
    assert.equal(waiting.unconfirmedModel?.role, 'main');
    const wrongProvider = await next.call(path + '/resume', { retryUnconfirmedModel: true }, 'POST', 409);
    assert.match(wrongProvider.error, /原任务的模型服务/);
    await next.call('/api/config', { base: fixtureApp.providerUrl + '/v1', model: 'recovery-fixture', stream: false }, 'PUT');
    assert.equal((await next.call(path)).status, 'waiting');
    await next.call(path + '/resume', { retryUnconfirmedModel: true }, 'POST', 409);
    await next.call('/api/config', {
      base: fixtureApp.providerUrl + '/v1', model: 'recovery-fixture', stream: false, key: 'temporary-fixture-key',
    }, 'PUT');
    assert.equal((await next.call(path)).status, 'waiting');
    assert.equal((await next.call(project + '/usage')).totals.calls, 2);
    await next.call(path + '/resume', { retryUnconfirmedModel: true }, 'POST', 202);
    const result = await until(() => next.call(path), run => run.status !== 'running' && run.status !== 'waiting');
    assert.equal(result.status, 'completed');
    assert.equal(result.id, id);
    assert.match(result.answer, /previously saved/);
    assert.ok(result.events.some(event => event.text.includes('恢复任务')));
    assert.equal(savedCalls, 1);
    assert.deepEqual((await next.call(project)).files.map(file => file.id), before.map(file => file.id));
    assert.equal((await next.call(project + '/usage')).totals.calls, 3);
  });

test('Responses preserves streamed function calls and encrypted reasoning across a forced restart',
  { timeout: 30_000 }, async t => {
    const receivedTool = Promise.withResolvers();
    const calls = [];
    const reason = { type: 'reasoning', id: 'rs_Tool', summary: [], encrypted_content: 'encrypted-test-artifact' };
    const draft = { type: 'function_call', id: 'fc_SaveDraft', call_id: 'call_SaveDraft', name: 'save_draft', status: 'completed',
      arguments: JSON.stringify({ name: 'responses-proof.md', content: 'Committed exactly once' }) };
    const rejected = { ...draft, id: 'fc_MustNotRun', call_id: 'call_MustNotRun',
      arguments: JSON.stringify({ name: 'unconfirmed.md', content: 'Must not be written' }) };
    const text = answer => ({ id: 'msg_Browser', type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: answer, annotations: [] }] });
    const usage = { input_tokens: 12, output_tokens: 8, input_tokens_details: { cached_tokens: 3 } };
    const stream = (res, ...events) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const payload = Buffer.from(events.map(event => 'event: ' + event.type + '\r\ndata: ' + JSON.stringify(event) + '\r\n\r\n').join(''));
      for (let offset = 0; offset < payload.length; offset += 29) res.write(payload.subarray(offset, offset + 29));
      res.end();
    };
    let resumed = false;
    let originalToolRequests = 0;
    const recovery = await fixture(t, (path, request, res) => {
      assert.equal(path, '/v1/responses');
      assert.equal(request.store, false);
      assert.deepEqual(request.include, ['reasoning.encrypted_content']);
      assert.equal('messages' in request, false);
      assert.equal('previous_response_id' in request, false);
      calls.push(request);
      const last = request.input.at(-1);
      if (request.model === 'review-fixture') {
        assert.equal('tools' in request, false);
        assert.match(last.content, /Restored conclusion/);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'completed', output: [text('Review applied')], usage }));
      } else if (last.type === 'function_call_output') {
        assert.deepEqual(request.input.slice(-4, -1), [text('读取完成'), reason, draft]);
        assert.equal(last.call_id, draft.call_id);
        assert.equal(JSON.parse(last.output).name, 'responses-proof.md');
        if (!resumed) receivedTool.resolve();
        else stream(res, { type: 'response.completed', response: { status: 'completed', output: [text('Restored conclusion')], usage } });
      } else if (last.content === 'Reject incomplete tool output') {
        stream(res, { type: 'response.output_item.done', item: rejected, output_index: 0 },
          { type: 'response.incomplete', response: { status: 'incomplete', output: [rejected], usage } });
      } else if (last.content === 'Follow the previous Responses task') {
        const [prompt, answer] = request.input.slice(-3, -1);
        assert.deepEqual(prompt, { role: 'user', content: 'Resume a Responses task' });
        assert.equal(answer.role, 'assistant');
        assert.equal(answer.type, 'message');
        assert.match(answer.content, /Restored conclusion/);
        stream(res, { type: 'response.completed', response: { status: 'completed', output: [text('Follow-up completed')], usage } });
      } else {
        originalToolRequests++;
        assert.equal(request.stream, true);
        assert.deepEqual(request.reasoning, { effort: 'high' });
        const tool = request.tools.find(item => item.name === 'save_draft');
        assert.equal(tool.type, 'function');
        assert.equal(tool.strict, false);
        assert.equal('function' in tool, false);
        stream(res, { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: '读取完成' },
          { type: 'response.output_item.done', item: draft, output_index: 2 },
          { type: 'response.completed', response: { status: 'completed', output: [text('读取完成'), reason, draft], usage } });
      }
    });
    const base = recovery.providerUrl + '/v1';
    const first = await recovery.start(base, 'fixture-key');
    const config = { base, model: 'recovery-fixture', stream: true };
    await first.call('/api/config', { ...config, api: 'responses' }, 'PUT');
    const { id } = await first.call(project + '/runs', { prompt: 'Resume a Responses task', effort: 'high', reviewer: 'review-fixture' }, 'POST', 202);
    await receivedTool.promise;
    const before = (await first.call(project)).files;
    assert.deepEqual(before.map(file => file.name), ['responses-proof.md']);
    await first.call('/api/config', { ...config, api: 'chat-completions' }, 'PUT');
    await recovery.stop();
    resumed = true;
    const next = await recovery.start(base, 'fixture-key');
    assert.equal((await next.call(project + '/runs/' + id)).unconfirmedModel?.role, 'main');
    assert.equal(calls.length, 2);
    await next.call(project + '/runs/' + id + '/resume', { retryUnconfirmedModel: true }, 'POST', 202);
    const after = await until(() => next.call(project + '/runs/' + id), run => run.status === 'completed');
    assert.match(after.answer, /Restored conclusion/);
    assert.ok(after.events.some(event => event.detail?.findings === 'Review applied'));
    assert.ok(after.events.some(event => event.detail?.answerFrame?.delta === '读取完成'));
    assert.equal(originalToolRequests, 1);
    assert.deepEqual((await next.call(project)).files.map(file => file.id), before.map(file => file.id));
    assert.equal((await next.call('/api/state')).config.api, 'chat-completions');
    await next.call('/api/config', { ...config, api: 'responses' }, 'PUT');
    const incomplete = await next.call(project + '/runs', { prompt: 'Reject incomplete tool output' }, 'POST', 202);
    const failed = await until(() => next.call(project + '/runs/' + incomplete.id), run => run.status === 'failed');
    assert.match(failed.error, /未完成 Responses/);
    assert.equal((await next.call(project)).files.length, 1);
    const child = await next.call(project + '/runs', { prompt: 'Follow the previous Responses task', parent: id }, 'POST', 202);
    const followed = await until(() => next.call(project + '/runs/' + child.id), run => run.status === 'completed');
    assert.equal(followed.answer, 'Follow-up completed');
    assert.equal(calls.length, 6);
    const recorded = (await next.call(project + '/usage')).recent;
    assert.equal(recorded.filter(row => row.input_tokens === 12 && row.output_tokens === 8 && row.cached_tokens === 3).length, 5);
  });

test('unconfirmed review supports keeping the primary answer or authorizing exactly one retry',
  { timeout: 25_000 }, async t => {
    const requests = [];
    const recovery = await fixture(t, (path, request, response) => {
      assert.equal(path, '/v1/chat/completions');
      requests.push({ request, response });
      if (request.model === 'recovery-fixture') {
        model(response, { content: request.messages.at(-1).content + ' · primary answer' });
      } else {
        assert.equal(request.model, 'review-fixture');
        assert.equal(request.tools, undefined);
      }
    });
    const first = await recovery.start();
    const submit = prompt => first.call(project + '/runs', { prompt, reviewer: 'review-fixture' }, 'POST', 202);
    const kept = await submit('Preserve the first draft');
    const retried = await submit('Review the second draft');
    const route = id => project + '/runs/' + id;
    await until(() => requests.length, count => count === 4);
    await recovery.stop();
    const next = await recovery.start(recovery.providerUrl + '/wrong');
    const waiting = await next.call(route(kept.id));
    assert.deepEqual(waiting.unconfirmedModel, { model: 'review-fixture', role: 'review' });
    assert.equal(waiting.answer, 'Preserve the first draft · primary answer');
    assert.equal((await next.call(route(retried.id))).status, 'waiting');
    assert.equal(requests.length, 4);
    assert.equal((await next.call(project + '/usage')).totals.calls, 4);
    await next.call(route(kept.id) + '/resume', {}, 'POST', 409);
    await next.call(route(kept.id) + '/resume', { keepWithoutReview: true, retryUnconfirmedModel: true }, 'POST', 400);
    await next.call(route(kept.id) + '/resume', { keepWithoutReview: true }, 'POST', 202);
    const keptAnswer = await until(() => next.call(route(kept.id)), run => run.status === 'completed');
    assert.equal(keptAnswer.answer, 'Preserve the first draft · primary answer');
    assert.ok(keptAnswer.events.some(event => event.text.includes('保留主答复')));
    assert.equal(requests.length, 4);
    await next.call('/api/config', { base: recovery.providerUrl + '/v1', model: 'recovery-fixture', stream: false }, 'PUT');
    assert.equal((await next.call(route(retried.id))).status, 'waiting');
    const reissue = () => fetch(next.origin + route(retried.id) + '/resume', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retryUnconfirmedModel: true }),
    });
    const responses = await Promise.all([reissue(), reissue()]);
    assert.deepEqual(responses.map(item => item.status).sort(), [202, 409]);
    for (const response of responses) await response.body?.cancel();
    await until(() => requests.length, count => count === 5);
    assert.equal(requests[4].request.model, 'review-fixture');
    assert.match(requests[4].request.messages.at(-1).content, /Review the second draft · primary answer/);
    model(requests[4].response, { content: 'The resumed review is complete.' });
    const reviewed = await until(() => next.call(route(retried.id)), run => run.status === 'completed');
    assert.equal(reviewed.answer, 'Review the second draft · primary answer\n\n## 独立复核\n\nThe resumed review is complete.');
    assert.equal(requests.length, 5);
    assert.equal((await next.call(project + '/usage')).totals.calls, 5);
  });

test('full-text screening preserves the exact paged snapshot across a forced restart and needs every direct page',
  { timeout: 30_000 }, async t => {
    const pmcid = 'PMC157001';
    const doi = '10.1234/paged-fulltext';
    const original = 'Original beginning '.padEnd(30_000, 'a') + '😀' +
      'Original middle '.padEnd(30_000, 'b') + 'Important evidence beyond the old limit.';
    const version = createHash('sha256').update(original).digest('hex');
    const waiting = Promise.withResolvers();
    const page = (offset, limit = 30_000) => ({ pmcid, offset, limit });
    const recommendation = decision => ({ stage: 'fulltext', records: [{ id: doi, decision, reason: 'Recorded project evidence' }] });
    const batch = (...pages) => ({ tool_calls: pages.map((input, index) => ({
      id: 'read-' + input.offset + '-' + index, type: 'function',
      function: { name: 'read_open_text', arguments: JSON.stringify(input) },
    })) });
    let replacedProvider = false;
    let documentRequests = 0;
    const recovery = await fixture(t, (path, request, res) => {
      if (path === '/open-text-fixture') {
        assert.equal(request.pmcid, pmcid);
        documentRequests++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(replacedProvider
          ? { sourceUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/' + pmcid, text: 'Provider content has changed.' }
          : { sourceUrl: 'https://europepmc.org/articles/' + pmcid, text: original }));
        return;
      }
      assert.equal(path, '/v1/chat/completions');
      const replies = request.messages.filter(item => item.role === 'tool').map(item => JSON.parse(item.content));
      if (request.model === 'reader-fixture') {
        assert.ok(!request.tools.some(item => item.function.name === 'record_screening'));
        if (!replies.length) return model(res, batch(page(30_000, 1)));
        assert.equal(replies[0].text, '😀');
        assert.equal(replies[0].version, version);
        assert.equal(replies[0].nextUnreadOffset, undefined);
        return model(res, { content: 'The delegated reader saw the missing character.' });
      }
      switch (replies.length) {
        case 0: return model(res, batch(page(0)));
        case 1:
          assert.equal(replies[0].text, original.slice(0, 30_000));
          assert.equal(replies[0].nextUnreadOffset, 30_000);
          return model(res, batch(page(0), page(30_002)));
        case 3:
          assert.equal(replies[2].text, original.slice(30_002, 60_002));
          assert.equal(replies[2].nextUnreadOffset, 30_000);
          if (!replacedProvider) { waiting.resolve(); return; }
          return model(res, tool('record_screening', recommendation('include')));
        case 4:
          assert.deepEqual(replies[3].saved, []);
          return model(res, tool('delegate_research', { assignments: [{ task: 'Inspect the missing character.' }] }));
        case 5:
          assert.match(replies[4][0].summary, /missing character/);
          return model(res, tool('record_screening', recommendation('exclude')));
        case 6:
          assert.deepEqual(replies[5].saved, []);
          return model(res, batch(page(60_002), page(30_000, 1)));
        case 8:
          assert.equal(replies[6].text, original.slice(60_002));
          assert.equal(replies[6].nextUnreadOffset, 30_000);
          assert.equal(replies[7].text, '😀');
          assert.equal(replies[7].endOffset, 30_002);
          assert.equal(replies[7].nextUnreadOffset, null);
          assert.ok(replies.filter(item => item.pmcid).every(item => item.version === version));
          return model(res, tool('record_screening', recommendation('include')));
        case 9:
          assert.deepEqual(replies[8].saved, [doi]);
          return model(res, { content: 'The complete snapshot is screened.' });
        default: assert.fail('Unexpected full-text test step');
      }
    });
    const first = await recovery.start();
    await first.call(project + '/papers', { doi, pmcid, title: 'Long open-text fixture' }, 'POST', 201);
    const { id } = await first.call(project + '/runs', {
      prompt: 'Review the complete document.', allowScreening: true, workers: ['reader-fixture'],
    }, 'POST', 202);
    await waiting.promise;
    await recovery.stop();
    const prior = new DatabaseSync(join(recovery.directory, 'workbench.sqlite'));
    try {
      prior.prepare("UPDATE research_checkpoints SET progress = json_set(progress, '$.screeningReads', json_array(?)) WHERE run = ?")
        .run(pmcid, id);
    } finally {
      prior.close();
    }
    replacedProvider = true;
    const next = await recovery.start();
    assert.equal((await next.call(project + '/runs/' + id)).unconfirmedModel?.role, 'main');
    await next.call(project + '/runs/' + id + '/resume', { retryUnconfirmedModel: true }, 'POST', 202);
    const done = await until(() => next.call(project + '/runs/' + id), run => run.status === 'completed');
    assert.equal(done.answer, 'The complete snapshot is screened.');
    assert.equal(documentRequests, 1);
    const replay = done.events.filter(event => event.detail?.tool === 'read_open_text' && event.detail.output)
      .map(event => JSON.parse(event.detail.output));
    assert.equal(replay[0].replayExcerpt, true);
    assert.equal(replay.at(-1).nextUnreadOffset, null);
    const [{ stage, decision }] = (await next.call(project)).screening;
    assert.equal(stage, 'fulltext');
    assert.equal(decision, 'include');
    await recovery.stop();
    const database = new DatabaseSync(join(recovery.directory, 'workbench.sqlite'));
    try {
      assert.equal(database.prepare('SELECT count(*) AS count FROM research_full_texts').get().count, 0);
    } finally {
      database.close();
    }
  });

test('delegation resumes saved siblings and pending reads without redispatching an unconfirmed model request',
  { timeout: 30_000 }, async t => {
    const firstWorker = 'completed-sibling';
    const secondWorker = 'unconfirmed-sibling';
    const thirdWorker = 'evidence-sibling';
    const sent = new Map();
    const pendingModel = Promise.withResolvers();
    const pendingRead = Promise.withResolvers();
    let resumed = false;
    let reads = 0;
    let delivered = 0;
    const recovery = await fixture(t, (path, request, res) => {
      if (path === '/open-text-fixture') {
        assert.equal(request.pmcid, 'PMC158001');
        reads++;
        if (!resumed) { pendingRead.resolve(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sourceUrl: 'https://europepmc.org/articles/PMC158001', text: 'Recovered read-only evidence.' }));
        return;
      }
      assert.equal(path, '/v1/chat/completions');
      const count = (sent.get(request.model) ?? 0) + 1;
      sent.set(request.model, count);
      const previous = request.messages.at(-1);
      if (request.model === firstWorker) {
        assert.equal(count, 1);
        assert.ok(!resumed);
        return model(res, { content: 'Completed sibling evidence.' });
      }
      if (request.model === secondWorker) {
        assert.equal(count, 1);
        assert.ok(!resumed);
        pendingModel.resolve();
        return;
      }
      if (request.model === thirdWorker) {
        if (count === 1) {
          assert.ok(!resumed);
          return model(res, tool('read_open_text', { pmcid: 'PMC158001' }));
        }
        assert.equal(count, 2);
        assert.ok(resumed);
        assert.equal(previous.role, 'tool');
        assert.equal(JSON.parse(previous.content).text, 'Recovered read-only evidence.');
        return model(res, { content: 'Resumed sibling evidence.' });
      }
      assert.equal(request.model, 'recovery-fixture');
      if (count === 1) {
        return model(res, tool('delegate_research', {
          assignments: [{ task: 'Complete independently.' }, { task: 'Wait for the slow model.' }, { task: 'Read the source.' }],
        }));
      }
      if (count === 2) {
        assert.ok(resumed);
        assert.equal(previous.role, 'tool');
        const children = JSON.parse(previous.content);
        assert.deepEqual(children.map(child => child.model), [firstWorker, secondWorker, thirdWorker]);
        assert.equal(children[0].summary, 'Completed sibling evidence.');
        assert.match(children[1].error, /结果未确认/);
        assert.equal(children[2].summary, 'Resumed sibling evidence.');
        delivered++;
        return model(res, tool('delegate_research', { assignments: [{ task: 'Check the remaining slots.' }] }));
      }
      assert.equal(count, 3);
      assert.match(JSON.parse(previous.content).error, /可委派 0 个子任务/);
      return model(res, { content: 'The restored delegation is complete.' });
    });
    const first = await recovery.start();
    const { id } = await first.call(project + '/runs', {
      prompt: 'Delegate three independent tasks.', workers: [firstWorker, secondWorker, thirdWorker],
    }, 'POST', 202);
    const route = project + '/runs/' + id;
    await Promise.all([pendingModel.promise, pendingRead.promise,
      until(() => first.call(route), entry => entry.events.some(event => event.detail?.summary === 'Completed sibling evidence.'))]);
    await recovery.stop();
    resumed = true;
    const next = await recovery.start();
    const done = await until(() => next.call(route), entry => entry.status === 'completed');
    assert.equal(done.answer, 'The restored delegation is complete.');
    assert.equal(done.events.filter(event => event.detail?.summary === 'Completed sibling evidence.').length, 1);
    assert.equal(done.events.filter(event => event.detail?.model === secondWorker && /结果未确认/.test(event.detail?.error ?? '')).length, 1);
    assert.equal(delivered, 1);
    assert.equal(reads, 2);
    assert.equal(sent.get(firstWorker), 1);
    assert.equal(sent.get(secondWorker), 1);
    assert.equal(sent.get(thirdWorker), 2);
  });

test('an unconfirmed external tool pauses and manual recovery skips it without dispatching again',
  { timeout: 32_000 }, async t => {
    const dispatched = Promise.withResolvers();
    let executions = 0;
    let receivedModel = 0;
    const recovery = await fixture(t, (path, request, res) => {
      if (path === '/compute') {
        executions++;
        dispatched.resolve();
        return;
      }
      receivedModel++;
      const output = request.messages.at(-1);
      if (output.role !== 'tool') model(res, tool('run_python', { source: 'print(19)', files: [] }));
      else {
        assert.equal(JSON.parse(output.content).interrupted, true);
        assert.equal(request.tools.some(tool => tool.function.name === 'run_python'), false);
        model(res, { content: 'The unconfirmed job was skipped.' });
      }
    });
    const first = await recovery.start();
    const { id } = await first.call(project + '/runs', { prompt: 'Run a computation', computeHost: 'local' }, 'POST', 202);
    await dispatched.promise;
    await recovery.stop();
    const next = await recovery.start();
    const path = project + '/runs/' + id;
    const waiting = await next.call(path);
    assert.equal(waiting.status, 'waiting');
    assert.equal(waiting.unconfirmedTool, 'run_python');
    assert.equal(receivedModel, 1);
    await next.call(path + '/resume', {}, 'POST', 409);
    await next.call(path + '/resume', { skipUnconfirmed: true }, 'POST', 202);
    const result = await until(() => next.call(path), run => run.status === 'completed');
    assert.match(result.answer, /job was skipped/);
    assert.equal(executions, 1);
    assert.equal((await next.call(project)).files.filter(file => file.name === 'research-task.py').length, 1);
  });

test('a user stop survives a process exit before an external job can acknowledge cancellation',
  { timeout: 32_000 }, async t => {
    const dispatched = Promise.withResolvers();
    let requests = 0;
    const recovery = await fixture(t, (path, request, res) => {
      requests++;
      if (path === '/compute') { dispatched.resolve(); return; }
      model(res, tool('run_python', { source: 'print(20)', files: [] }));
    }, true);
    const first = await recovery.start();
    const { id } = await first.call(project + '/runs', { prompt: 'Stop this calculation', computeHost: 'local' }, 'POST', 202);
    await dispatched.promise;
    const path = project + '/runs/' + id;
    await first.call(path + '/stop', {});
    assert.equal((await first.call(path)).status, 'stopped');
    await recovery.stop();
    const next = await recovery.start();
    const stopped = await next.call(path);
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.unconfirmedTool, null);
    await next.call(path + '/resume', { skipUnconfirmed: true }, 'POST', 409);
    assert.equal(requests, 2);
  });
