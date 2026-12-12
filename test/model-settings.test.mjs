import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createWorkbench } from '../server.mjs';

test('Windows model configuration encrypts an opted-in key and can fetch models after restart',
  { skip: process.platform !== 'win32', timeout: 24_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const directory = await mkdtemp(join(temporary, 'yanlu-models-test-'));
    const token = 'fixture-provider-key-not-a-credential';
    let authenticated = false;
    const provider = createServer((req, res) => {
      authenticated = req.url === '/v1/models' && req.headers.authorization === 'Bearer ' + token;
      res.statusCode = authenticated ? 200 : 401;
      res.setHeader('Content-Type', 'application/json');
      res.end(authenticated ? '{"data":[{"id":"fixture-gpt"},{"id":"fixture-gpt"},{"id":"fixture-vision"}]}' : '{}');
    });
    await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + provider.address().port + '/v1';
    let app;
    let origin;
    async function start(env = {}) {
      app = createWorkbench({ directory, env });
      origin = await app.listen(0);
    }
    async function close() {
      const previous = app;
      app = null;
      await previous?.close();
    }
    t.after(async () => {
      await close();
      await new Promise(resolve => provider.close(resolve));
      const target = await realpath(directory);
      if (dirname(target) === temporary && basename(target).startsWith('yanlu-models-test-')) {
        await rm(target, { recursive: true, force: true });
      }
    });
    await start();
    const save = async input => {
      const response = await fetch(origin + '/api/config', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ base, model: 'fixture-gpt', ...input }),
      });
      assert.ok(response.ok, await response.clone().text());
      return response.json();
    };
    const current = async () => (await fetch(origin + '/api/state').then(response => response.json())).config;
    const secured = await save({ model: '', key: token, rememberKey: true, stream: false, api: 'responses' });
    assert.equal(secured.keyRemembered, true);
    assert.equal(secured.ready, false);
    assert.equal(JSON.stringify(secured).includes(token), false);
    const discovered = await fetch(origin + '/api/config/models').then(response => response.json());
    assert.equal(discovered.models[0], 'fixture-gpt');
    assert.equal((await save({ model: discovered.models[0], rememberKey: true })).ready, true);
    const db = new DatabaseSync(join(directory, 'workbench.sqlite'), { readOnly: true });
    try {
      const { secret } = db.prepare('SELECT secret FROM provider_settings WHERE id = 1').get();
      assert.ok(secret && !secret.includes(token) && !secret.includes(Buffer.from(token).toString('base64')));
    } finally { db.close(); }
    await close();
    await start();
    const restored = await current();
    assert.equal(restored.model, 'fixture-gpt');
    assert.equal(restored.stream, false);
    assert.equal(restored.api, 'responses');
    assert.equal(restored.hasKey, true);
    const catalog = await fetch(origin + '/api/config/models').then(response => response.json());
    assert.equal(authenticated, true);
    assert.deepEqual(catalog.models, ['fixture-gpt', 'fixture-vision']);
    const forget = await save({ rememberKey: false });
    assert.equal(forget.keyRemembered, false);
    assert.equal(forget.hasKey, true);
    await close();
    await start();
    assert.equal((await current()).model, 'fixture-gpt');
    assert.equal((await current()).hasKey, false);
    await close();
    await start({ OPENAI_API_KEY: 'fixture-default-provider-key' });
    assert.equal((await current()).base, base);
    assert.equal((await current()).hasKey, false);
    await close();
    await start({ OPENAI_BASE_URL: base, OPENAI_API_KEY: token, YANLU_MODEL_API: 'chat-completions' });
    assert.equal((await current()).hasKey, true);
    assert.equal((await current()).api, 'chat-completions');
  });

test('older model settings migrate to Chat Completions and reject unknown protocol values', async t => {
  const temporary = await realpath(tmpdir());
  const directory = await mkdtemp(join(temporary, 'yanlu-models-migration-'));
  const db = new DatabaseSync(join(directory, 'workbench.sqlite'));
  const base = 'http://127.0.0.1:54321/v1';
  try {
    db.exec('CREATE TABLE provider_settings (id INTEGER PRIMARY KEY, base TEXT NOT NULL, model TEXT NOT NULL, stream INTEGER NOT NULL, secret TEXT NOT NULL)');
    db.prepare('INSERT INTO provider_settings VALUES (1, ?, ?, 0, ?)').run(base, 'previous-model', '');
  } finally { db.close(); }
  const app = createWorkbench({ directory, env: {} });
  t.after(async () => {
    await app.close();
    const target = await realpath(directory);
    if (dirname(target) === temporary && basename(target).startsWith('yanlu-models-migration-')) {
      await rm(target, { recursive: true, force: true });
    }
  });
  const origin = await app.listen(0);
  const current = async () => (await fetch(origin + '/api/state').then(response => response.json())).config;
  const stored = await current();
  assert.equal(stored.api, 'chat-completions');
  assert.equal(stored.model, 'previous-model');
  assert.equal(stored.base, base);
  assert.equal(stored.stream, false);
  const invalid = await fetch(origin + '/api/config', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ base, model: 'bad', api: 'undefined' }),
  });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await current(), stored);
});
