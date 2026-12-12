import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { createWorkbench } from '../server.mjs';
import { localCodexConfiguration } from '../src/agent/local-codex.mjs';

const settings = { YANLU_CODEX_BASE_URL: 'http://127.0.0.1:6553/v1/', YANLU_CODEX_BIN: process.execPath,
  YANLU_CODEX_MODEL: 'qwen3-test' };

test('local Codex configuration requires a loopback model and keeps its port in the pinned configuration', () => {
  assert.equal(localCodexConfiguration({}), null);
  assert.equal(localCodexConfiguration(settings).base, 'http://127.0.0.1:6553/v1');
  assert.notEqual(localCodexConfiguration(settings).id,
    localCodexConfiguration({ ...settings, YANLU_CODEX_BASE_URL: 'http://127.0.0.1:6554/v1' }).id);
  for (const url of ['https://api.openai.com/v1', 'http://127.0.0.1:6553/v1?key=test',
    'http://auth@127.0.0.1:6553/v1', 'http://example.test/v1']) {
    assert.throws(() => localCodexConfiguration({ ...settings, YANLU_CODEX_BASE_URL: url }), /回环 HTTP/);
  }
});

test('local Codex uses selected versions, stops, and waits for explicit retry after a restart', { timeout: 20_000 }, async t => {
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, 'yanlu-test-codex-'));
  const started = [];
  let app;
  t.after(async () => {
    await app?.close();
    const path = await realpath(directory);
    if (dirname(path) === root && basename(path).startsWith('yanlu-test-codex-')) await rm(path, { recursive: true, force: true });
  });
  function workbench() {
    return createWorkbench({ env: settings, directory, async localCodexRunner(config, prompt, signal, log) {
      assert.equal(config.model, 'qwen3-test');
      started.push(prompt);
      log('CLI fixture passed a progress item');
      if (prompt.startsWith('interrupt me') && started.filter(text => text.startsWith('interrupt me')).length === 1 ||
          prompt.startsWith('stop me')) {
        await wait(15_000, undefined, { signal });
      }
      return 'Local task result';
    } });
  }
  app = workbench();
  let origin = await app.listen(0);
  const project = '/api/projects/research';
  async function post(path, payload, status = 202) {
    const result = await fetch(origin + path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload) });
    assert.equal(result.status, status, await result.clone().text());
    return result.json();
  }
  async function upload(projectPath, text) {
    const result = await fetch(origin + projectPath + '/files?name=input.txt', { method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' }, body: text });
    assert.equal(result.status, 201);
    return result.json();
  }
  async function getRun(id, status) {
    for (let attempt = 0; attempt < 120; attempt++) {
      const run = await fetch(origin + project + '/runs/' + id).then(result => result.json());
      if (run.status === status) return run;
      if (['completed', 'failed', 'stopped'].includes(run.status)) assert.equal(run.status, status, run.error);
      await wait(20);
    }
    assert.fail('Run did not reach ' + status);
  }
  const state = await fetch(origin + '/api/state').then(result => result.json());
  assert.equal(state.config.ready, false);
  assert.deepEqual(state.localCodex, { model: 'qwen3-test' });
  const other = await post('/api/projects', { name: 'Other project' }, 201);
  const cross = await upload('/api/projects/' + other.id, 'CROSS PROJECT SECRET');
  await post(project + '/runs', { engine: 'codex', prompt: 'should reject cross project', attachments: [cross.id] }, 400);
  const pinned = await upload(project, 'PINNED INPUT');
  await upload(project, 'LATER INPUT');
  const request = { engine: 'codex', attachments: [pinned.id] };
  const task = await post(project + '/runs', { ...request, prompt: 'read selected version' });
  const complete = await getRun(task.id, 'completed');
  assert.equal(complete.answer, 'Local task result');
  assert.equal(complete.preferences.engine, 'codex');
  assert.match(started[0], /PINNED INPUT/);
  assert.doesNotMatch(started[0], /LATER INPUT|CROSS PROJECT SECRET/);
  const interrupted = await post(project + '/runs', { ...request, prompt: 'interrupt me' });
  while (started.length < 2) await wait(10);
  await app.close();
  app = workbench();
  origin = await app.listen(0);
  const pending = await getRun(interrupted.id, 'waiting');
  assert.equal(pending.unconfirmedModel.model, 'qwen3-test');
  await post(project + '/runs/' + interrupted.id + '/resume', {}, 409);
  assert.equal(started.length, 2);
  await post(project + '/runs/' + interrupted.id + '/resume', { retryUnconfirmedModel: true });
  assert.equal((await getRun(interrupted.id, 'completed')).answer, 'Local task result');
  const stopped = await post(project + '/runs', { ...request, prompt: 'stop me' });
  while (started.length < 4) await wait(10);
  await post(project + '/runs/' + stopped.id + '/stop', {}, 200);
  await getRun(stopped.id, 'stopped');
});

test('hosted project editors cannot start or manually retry the administrator’s Codex process', { timeout: 12_000 }, async t => {
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, 'yanlu-test-codex-hosted-'));
  const password = 'isolated-public-test-password';
  const env = { ...settings, YANLU_HOSTED: '1', YANLU_ADMIN_USER: 'owner', YANLU_ADMIN_PASSWORD: password };
  let started = 0, app;
  t.after(async () => {
    await app?.close();
    const path = await realpath(directory);
    if (dirname(path) === root && basename(path).startsWith('yanlu-test-codex-hosted-')) await rm(path, { recursive: true, force: true });
  });
  function workbench() {
    return createWorkbench({ directory, env, async localCodexRunner(config, prompt, signal) {
      if (++started === 1) await wait(12_000, undefined, { signal });
      return 'done';
    } });
  }
  app = workbench();
  let origin = await app.listen(0);
  const request = (path, cookie, input) => fetch(origin + path,
    { method: input ? 'POST' : 'GET', headers: { ...(cookie && { Cookie: cookie }),
      ...(input && { 'Content-Type': 'application/json' }) }, ...(input && { body: JSON.stringify(input) }) });
  async function login(username) {
    const response = await request('/api/auth/login', '', { username, password });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';')[0];
  }
  const owner = await login('owner');
  assert.equal((await request('/api/accounts', owner, { username: 'editor', password })).status, 201);
  assert.equal((await request('/api/projects/research/members', owner, { username: 'editor', role: 'editor' })).status, 201);
  const editor = await login('editor');
  assert.ok(!('localCodex' in await (await request('/api/state', editor)).json()));
  const runs = '/api/projects/research/runs';
  assert.equal((await request(runs, editor, { engine: 'codex', prompt: 'not authorized' })).status, 403);
  const result = await request(runs, owner, { engine: 'codex', prompt: 'resume after closing' });
  assert.equal(result.status, 202);
  const { id } = await result.json();
  while (!started) await wait(10);
  await app.close();
  app = workbench();
  origin = await app.listen(0);
  const resume = runs + '/' + id + '/resume';
  assert.equal((await request(resume, editor, { retryUnconfirmedModel: true })).status, 403);
  assert.equal(started, 1);
  assert.equal((await request(resume, owner, { retryUnconfirmedModel: true })).status, 202);
});
