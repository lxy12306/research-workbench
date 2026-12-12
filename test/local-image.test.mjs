import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { createCanvas } from '@napi-rs/canvas';
import { chromium } from 'playwright-core';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { localImageConfiguration } from '../src/models/images.mjs';
import { createWorkbench } from '../server.mjs';

test('the illustration form defaults to the loopback image model and stores the provider image unchanged', { timeout: 20_000 }, async t => {
  assert.throws(() => localImageConfiguration({ YANLU_LOCAL_IMAGE_BASE_URL: 'https://example.org/v1',
    YANLU_LOCAL_IMAGE_MODEL: 'fixture' }), /回环 HTTP/);
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-local-image-test-'));
  const canvas = createCanvas(32, 32);
  const context = canvas.getContext('2d');
  context.fillStyle = '#2659a8';
  context.fillRect(0, 0, 32, 32);
  const png = canvas.toBuffer('image/png');
  let received;
  const provider = createServer(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    received = { url: req.url, method: req.method, auth: req.headers.authorization,
      body: JSON.parse(Buffer.concat(bytes).toString('utf8')) };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
  }).listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const base = 'http://127.0.0.1:' + provider.address().port + '/v1';
  const app = createWorkbench({ directory, env: { YANLU_LOCAL_IMAGE_BASE_URL: base, YANLU_LOCAL_IMAGE_MODEL: 'fixture-local-model',
    OPENAI_BASE_URL: 'https://example.invalid/v1', OPENAI_API_KEY: 'unused-test-key' } });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    await new Promise(resolve => provider.close(resolve));
    const path = await realpath(directory);
    if (dirname(path) === temp && basename(path).startsWith('yanlu-local-image-test-')) await rm(path, { recursive: true, force: true });
  });
  const origin = await app.listen(0);
  const executablePath = installedChromium(process.env);
  if (!executablePath) return t.skip('Chromium is not installed');
  browser = await chromium.launch({ executablePath, chromiumSandbox: true });
  const page = await browser.newPage();
  await page.goto(origin);
  await page.locator('button[data-tab="images"]').click();
  assert.equal(await page.locator('#image-use-local').isChecked(), true);
  assert.equal(await page.locator('#image-model').isVisible(), false);
  await page.locator('#image-prompt').fill('Draw a test study flow');
  await page.locator('#image-form button[type="submit"]').click();
  await page.locator('#run-answer').waitFor();
  assert.match(await page.locator('#run-answer').textContent(), /\.png/);
  assert.deepEqual(received, { url: '/v1/images/generations', method: 'POST', auth: undefined,
    body: { model: 'fixture-local-model', size: '1024x1024', prompt: 'Draw a test study flow', n: 1 } });
  const data = await fetch(origin + '/api/projects/research').then(response => response.json());
  const saved = data.files.find(item => item.kind === 'image');
  assert.ok(saved?.name.endsWith('.png'));
  const disk = await fetch(origin + '/api/projects/research/files/' + saved.id).then(response => response.arrayBuffer());
  assert.deepEqual(Buffer.from(disk), png);
});
