import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { chromium } from 'playwright-core';
import { createWorkbench } from '../server.mjs';

const browserPath = [process.env.YANLU_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(path => path && existsSync(path));

function tiff(pages) {
  const header = Buffer.from([0x49, 0x49, 42, 0, 8, 0, 0, 0]);
  const encoded = [header];
  let offset = header.length;
  for (const [index, { pixels, depth, photo, compression = 1, reduced = false, format = 1 }] of pages.entries()) {
    const strip = compression === 8 ? deflateSync(pixels) : pixels;
    const tags = [[254, 4, Number(reduced)], [256, 4, 2], [257, 4, 2], [258, 3, depth], [259, 3, compression],
      [262, 3, photo], [273, 4, 0], [277, 3, 1], [278, 4, 2], [279, 4, strip.length], [339, 3, format]];
    const block = Buffer.alloc(2 + tags.length * 12 + 4);
    block.writeUInt16LE(tags.length);
    for (const [tagIndex, [code, type, value]] of tags.entries()) {
      const pointer = 2 + tagIndex * 12;
      block.writeUInt16LE(code, pointer);
      block.writeUInt16LE(type, pointer + 2);
      block.writeUInt32LE(1, pointer + 4);
      block.writeUInt32LE(code === 273 ? offset + block.length : value, pointer + 8);
    }
    offset += block.length + strip.length;
    if (index < pages.length - 1) block.writeUInt32LE(offset, block.length - 4);
    encoded.push(block, strip);
  }
  return Buffer.concat(encoded);
}

function jpegStrip(color) {
  const canvas = createCanvas(16, 16);
  const context = canvas.getContext('2d');
  context.fillStyle = color;
  context.fillRect(0, 0, 16, 16);
  const jpeg = canvas.toBuffer('image/jpeg');
  const tables = [jpeg.subarray(0, 2)];
  const strip = [jpeg.subarray(0, 2)];
  let offset = 2;
  while (jpeg[offset + 1] !== 0xda) {
    const end = offset + 2 + jpeg.readUInt16BE(offset + 2);
    const target = jpeg[offset + 1] === 0xdb ? tables : strip;
    target.push(jpeg.subarray(offset, end));
    offset = end;
  }
  tables.push(jpeg.subarray(-2));
  strip.push(jpeg.subarray(offset));
  return { tables: Buffer.concat(tables), strip: Buffer.concat(strip) };
}

function jpegTiff(segments, tables, tiled = false) {
  const sections = [];
  const tags = [
    [256, 4, 16], [257, 4, 16 * segments.length - (tiled ? 4 : 0)], [258, 3, Uint16Array.of(8, 8, 8)], [259, 3, 7],
    [262, 3, 6], [tiled ? 324 : 273, 4, new Uint32Array(segments.length)], [277, 3, 3],
    ...(tiled ? [[322, 4, 16], [323, 4, 16]] : [[278, 4, 16]]),
    [tiled ? 325 : 279, 4, Uint32Array.from(segments, data => data.length)], [284, 3, 1], [347, 7, tables],
  ].sort((a, b) => a[0] - b[0]);
  const header = Buffer.alloc(8 + 2 + 12 * tags.length + 4);
  Buffer.from([73, 73, 42, 0, 8, 0, 0, 0]).copy(header);
  header.writeUInt16LE(tags.length, 8);
  let offset = header.length;
  let segmentOffsets;
  for (const [index, [tag, type, value]] of tags.entries()) {
    const address = index * 12 + 10;
    header.writeUInt16LE(tag, address);
    header.writeUInt16LE(type, address + 2);
    if (typeof value === 'number') {
      header.writeUInt32LE(1, address + 4);
      header.writeUInt32LE(value, address + 8);
    } else {
      const data = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      header.writeUInt32LE(value.length, address + 4);
      header.writeUInt32LE(offset, address + 8);
      sections.push(data);
      offset += data.length;
      if (tag === 273 || tag === 324) segmentOffsets = data;
    }
  }
  for (const [index, segment] of segments.entries()) {
    segmentOffsets.writeUInt32LE(offset, index * 4);
    offset += segment.length;
  }
  return Buffer.concat([header, ...sections, ...segments]);
}

async function pixels(html) {
  const encoded = /data:image\/png;base64,([a-zA-Z0-9+/=]+)/.exec(html)?.[1];
  assert.ok(encoded);
  const image = await loadImage(Buffer.from(encoded, 'base64'));
  const context = createCanvas(2, 2).getContext('2d');
  context.drawImage(image, 0, 0);
  return [...context.getImageData(0, 0, 2, 2).data].filter((_value, index) => index % 4 === 0);
}

test('TIFF previews show real pages, skip intermediary overviews and render scientific sample values', { timeout: 25_000 }, async t => {
  const temporary = await realpath(tmpdir());
  const directory = await mkdtemp(join(temporary, 'yanlu-tiff-test-'));
  const app = createWorkbench({ directory, env: {} });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const target = await realpath(directory);
    if (dirname(target) === temporary && basename(target).startsWith('yanlu-tiff-test-')) await rm(target, { recursive: true, force: true });
  });
  const float = Buffer.alloc(16);
  [-1, 0, 1, 3].forEach((value, index) => float.writeFloatLE(value, index * 4));
  const contents = tiff([
    { pixels: Buffer.from([0, 63, 191, 255]), depth: 8, photo: 0 },
    { pixels: Buffer.from([255, 255, 255, 255]), depth: 8, photo: 1, reduced: true },
    { pixels: float, depth: 32, photo: 1, compression: 8, format: 3 },
  ]);
  const origin = await app.listen(0);
  const files = origin + '/api/projects/research/files';
  const uploaded = await fetch(files + '?name=microscope.TIFF', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: contents,
  });
  assert.equal(uploaded.status, 201);
  const path = files + '/' + (await uploaded.json()).id;
  const original = await fetch(path).then(response => response.arrayBuffer());
  assert.deepEqual(Buffer.from(original), contents);
  const first = await fetch(path + '/tiff');
  assert.equal(first.status, 200);
  assert.match(first.headers.get('content-security-policy'), /sandbox allow-scripts$/);
  const firstPage = await first.text();
  assert.match(firstPage, /第 1 页，共 2 页/);
  assert.deepEqual(await pixels(firstPage), [255, 192, 64, 0]);
  const second = await fetch(path + '/tiff?page=2');
  assert.equal(second.status, 200);
  const secondPage = await second.text();
  assert.match(secondPage, /2 × 2 · 32 位 · 1 通道/);
  assert.deepEqual(await pixels(secondPage), [0, 64, 128, 255]);
  assert.equal((await fetch(path + '/tiff?page=3')).status, 400);

  if (!browserPath) return;
  browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(8500);
  await page.goto(origin);
  await page.getByRole('button', { name: 'microscope.TIFF', exact: true }).click();
  const view = page.frameLocator('#preview-media');
  await view.getByText('第 1 页，共 2 页').waitFor();
  await view.getByRole('link', { name: '下一页' }).click();
  await view.getByText('第 2 页，共 2 页').waitFor();
  const image = view.getByRole('img', { name: 'TIFF 图像' });
  assert.equal(await image.evaluate(async image => { await image.decode(); return image.naturalWidth; }), 2);
  await view.getByRole('combobox', { name: '缩放' }).selectOption('4');
  assert.equal(await image.evaluate(image => image.width), 8);
  await image.hover({ position: { x: 6, y: 6 } });
  await view.getByText('x 1 · y 1 · 3', { exact: true }).waitFor();
});

test('JPEG TIFF previews standard abbreviated strips with shared tables and checks segment geometry', async t => {
  const temporary = await realpath(tmpdir());
  const directory = await mkdtemp(join(temporary, 'yanlu-tiff-test-'));
  const app = createWorkbench({ directory, env: {} });
  t.after(async () => {
    await app.close();
    const target = await realpath(directory);
    if (dirname(target) === temporary && basename(target).startsWith('yanlu-tiff-test-')) await rm(target, { recursive: true, force: true });
  });
  const source = (await app.listen(0)) + '/api/projects/research/files';
  const red = jpegStrip('#ff0000');
  const green = jpegStrip('#00ff00');
  assert.deepEqual(red.tables, green.tables);
  async function upload(name, contents) {
    const response = await fetch(source + '?name=' + name, { method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' }, body: contents });
    assert.equal(response.status, 201, await response.clone().text());
    const file = source + '/' + (await response.json()).id;
    assert.deepEqual(Buffer.from(await fetch(file).then(result => result.arrayBuffer())), contents);
    return fetch(file + '/tiff');
  }
  for (const [name, height, tiled] of [['jpeg-strips.tiff', 32, false], ['jpeg-tiles.tiff', 28, true]]) {
    const good = await upload(name, jpegTiff([red.strip, green.strip], red.tables, tiled));
    assert.equal(good.status, 200, await good.clone().text());
    const html = await good.text();
    assert.ok(html.includes('16 × ' + height + ' · 8 位 · 3 通道'));
    const png = await loadImage(Buffer.from(/data:image\/png;base64,([a-zA-Z0-9+/=]+)/.exec(html)[1], 'base64'));
    assert.equal(png.height, height);
    const canvas = createCanvas(16, height);
    const context = canvas.getContext('2d');
    context.drawImage(png, 0, 0);
    const first = context.getImageData(8, 8, 1, 1).data;
    const second = context.getImageData(8, 24, 1, 1).data;
    assert.ok(first[0] > 245 && first[1] < 8 && first[2] < 8);
    assert.ok(second[1] > 245 && second[0] < 8 && second[2] < 8);
  }

  const wrong = Buffer.from(green.strip);
  const jpegFrame = wrong.indexOf(Buffer.from([0xff, 0xc0]));
  assert.ok(jpegFrame > 0);
  wrong.writeUInt16BE(4096, jpegFrame + 7);
  const refused = await upload('jpeg-wrong-geometry.tiff', jpegTiff([red.strip, wrong], red.tables));
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /JPEG 数据、图块尺寸或颜色模式无效/);
});
