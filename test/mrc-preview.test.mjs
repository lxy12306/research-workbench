import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { chromium } from 'playwright-core';
import { createWorkbench } from '../server.mjs';

const browserPath = [process.env.YANLU_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(path => path && existsSync(path));

function field(little) {
  const buffer = Buffer.alloc(1024 + 16 + 2 * 2 * 2 * 4);
  const int = little ? 'writeInt32LE' : 'writeInt32BE';
  const float = little ? 'writeFloatLE' : 'writeFloatBE';
  for (const [offset, value] of [[0, 2], [4, 2], [8, 2], [12, 2], [64, 2], [68, 1], [72, 3], [92, 16], [108, 20141]]) buffer[int](value, offset);
  buffer.write('MAP ', 208, 4, 'ascii');
  buffer.fill(little ? 0x44 : 0x11, 212, 214);
  buffer.fill(0x28, 1024, 1040);
  [0.5, 1, 1.5, 2, 9, 6, 3, 0].forEach((value, index) => buffer[float](value, 1040 + index * 4));
  return buffer;
}

test('MRC previews big- and little-endian slices after the extended header', { timeout: 25_000 }, async t => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-mrc-test-'));
  const app = createWorkbench({ directory, env: {} });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const path = await realpath(directory);
    if (dirname(path) === temp && basename(path).startsWith('yanlu-mrc-test-')) await rm(path, { recursive: true, force: true });
  });
  const origin = await app.listen(0);
  const project = origin + '/api/projects/research';
  const previewBytes = [];
  for (const little of [true, false]) {
    const bytes = field(little);
    const uploaded = await fetch(project + '/files?name=' + (little ? 'little.mrc' : 'big.map'), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes,
    });
    assert.equal(uploaded.status, 201);
    const file = await uploaded.json();
    const location = project + '/files/' + file.id;
    const preview = await fetch(location + '/mrc?plane=1');
    assert.equal(preview.status, 200);
    const page = await preview.text();
    const png = /data:image\/png;base64,([A-Za-z0-9+/=]+)/.exec(page)?.[1];
    previewBytes.push(png);
    const original = await fetch(location).then(response => response.arrayBuffer());
    assert.deepEqual(Buffer.from(original), bytes);
    const metadata = await fetch(location + '/text').then(response => response.json());
    assert.match(metadata.text, /MAPC \/ MAPR \/ MAPS = 2 \/ 1 \/ 3/);
    assert.equal((await fetch(location + '/mrc?plane=2')).status, 400);
  }
  assert.equal(previewBytes[0], previewBytes[1]);
  const image = await loadImage(Buffer.from(previewBytes[0], 'base64'));
  const canvas = createCanvas(2, 2);
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0);
  assert.deepEqual([...context.getImageData(0, 0, 2, 1).data], [255, 255, 255, 255, 170, 170, 170, 255]);
  if (!browserPath) return;
  browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(8500);
  await page.goto(origin);
  await page.getByRole('button', { name: 'big.map', exact: true }).click();
  const view = page.frameLocator('#preview-media');
  await view.getByText('图像层 1 / 2').waitFor();
  await view.getByRole('link', { name: '下一层' }).click();
  await view.getByText('图像层 2 / 2').waitFor();
  assert.equal(await view.getByRole('img', { name: 'MRC 灰度图' }).evaluate(async image => { await image.decode(); return image.naturalWidth; }), 2);
});
