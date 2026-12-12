import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { zipSync } from 'fflate';
import { chromium } from 'playwright-core';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { createWorkbench } from '../server.mjs';

function npy(descriptor, shape, data, { fortran = false, version = 1, structured = false } = {}) {
  const prefix = Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, version, 0, 0, 0, ...(version > 1 ? [0, 0] : [])]);
  const tuple = shape.join(', ') + (shape.length === 1 ? ',' : '');
  const fields = "{'descr': " + (structured ? descriptor : "'" + descriptor + "'") +
    ", 'fortran_order': " + (fortran ? 'True' : 'False') + ", 'shape': (" + tuple + "), }";
  const encoding = version === 3 ? 'utf8' : 'latin1';
  const padding = (64 - (prefix.length + Buffer.byteLength(fields, encoding) + 1) % 64) % 64;
  const header = Buffer.from(fields + ' '.repeat(padding) + '\n', encoding);
  if (version === 1) prefix.writeUInt16LE(header.length, 8);
  else prefix.writeUInt32LE(header.length, 8);
  return Buffer.concat([prefix, header, data]);
}

test('NPY and NPZ preview endian, storage order, exact integers, Unicode and higher-dimensional planes',
  { timeout: 32_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const directory = await mkdtemp(join(temporary, 'yanlu-array-test-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === temporary && basename(path).startsWith('yanlu-array-test-')) {
        await rm(path, { recursive: true, force: true });
      }
    });
    const origin = await app.listen(0);
    const project = origin + '/api/projects/research';
    async function upload(name, body) {
      const result = await fetch(project + '/files?' + new URLSearchParams({ name }), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
      });
      assert.equal(result.status, 201);
      return project + '/files/' + (await result.json()).id;
    }
    async function view(path, suffix = '', status = 200) {
      const response = await fetch(path + '/arrays' + suffix);
      assert.equal(response.status, status, await response.clone().text());
      return response.text();
    }
    const matrix = Buffer.alloc(48);
    [1, 4, 2, 5, 3, 6].forEach((value, index) => matrix.writeDoubleBE(value, index * 8));
    const ordered = await upload('fortran.npy', npy('>f8', [2, 3], matrix, { fortran: true, version: 2 }));
    const first = await view(ordered);
    assert.match(first, /列主序/);
    assert.match(first, /<td>1<\/td><td>2<\/td><td>3<\/td>/);
    assert.match(first, /<td>4<\/td><td>5<\/td><td>6<\/td>/);
    const integers = Buffer.alloc(64);
    for (let index = 0; index < 8; index++) integers.writeBigUInt64LE(9223372036854775808n + BigInt(index), index * 8);
    const packed = npy('<u8', [2, 2, 2], integers);
    const cube = await upload('cube.npy', packed);
    const second = await view(cube, '?plane=1');
    assert.match(second, /9223372036854775812/);
    assert.match(second, /9223372036854775815/);
    assert.match(second, /data:image\/png;base64,/);
    await view(cube, '?plane=2', 400);
    await view(cube, '?row=-1', 400);
    assert.deepEqual(Buffer.from(await fetch(cube).then(res => res.arrayBuffer())), packed);
    const chars = Buffer.alloc(16);
    chars.writeUInt32LE('研'.codePointAt(0), 0);
    chars.writeUInt32LE('📚'.codePointAt(0), 8);
    const complex = Buffer.alloc(16);
    complex.writeDoubleLE(3, 0);
    complex.writeDoubleLE(-4, 8);
    const archive = await upload('samples.npz', zipSync({
      '标签<字符串>.npy': npy('<U2', [2], chars, { version: 3 }),
      'scalar.npy': npy('<c16', [], complex),
      'empty.npy': npy('<i4', [0, 2], Buffer.alloc(0)),
      'series.npy': npy('|u1', [32], Buffer.from(Array.from({ length: 32 }, (_, index) => index))),
    }));
    const text = await view(archive);
    assert.match(text, /标签&lt;字符串&gt;/);
    assert.match(text, /<td>研<\/td><td>📚<\/td>/);
    assert.match(await view(archive, '?array=1'), /<td>3 − 4i<\/td>/);
    assert.match(await view(archive, '?array=2'), /空数组/);
    assert.match(await view(archive, '?array=3&column=16'), /<td>16<\/td>.*<td>31<\/td>/s);
    const object = await upload('object.npy', npy('|O8', [1], Buffer.from('pickle is never executed')));
    assert.match(await view(object, '', 400), /数据类型暂不可预览/);
    const mixed = await upload('mixed.npz', zipSync({
      'unavailable.npy': npy('|O8', [1], Buffer.from('pickle is never executed')),
      'readable.npy': npy('|u1', [], Buffer.from([42])),
    }));
    assert.match(await view(mixed), /数据类型暂不可预览/);
    assert.match(await view(mixed), /<a href="\?array=1">readable<\/a>/);
    assert.match(await view(mixed, '?array=1'), /<td>42<\/td>/);
    const corrupted = await upload('short.npy', npy('<f8', [45], Buffer.alloc(8)));
    await view(corrupted, '', 400);

    const descriptor = "[ (('label', '精确'), '>u8'), ('', '|V2'), ('text<safe>', '<U2'), " +
      "('vector', '>i2', (2, 2)), ('nested', [('quoted\\'field', '|b1'), ('weight', '<f8')]), ('opaque', '|V1') ]";
    const records = Buffer.alloc(4 * 36);
    for (let index = 0; index < 4; index++) {
      const offset = index * 36;
      records.writeBigUInt64BE(9007199254740993n + BigInt(index), offset);
      records.fill(255, offset + 8, offset + 10);
      records.writeUInt32LE('研'.codePointAt(0), offset + 10);
      records.writeUInt32LE('📚'.codePointAt(0), offset + 14);
      for (let part = 0; part < 4; part++) records.writeInt16BE(index + part - 2, offset + 18 + part * 2);
      records[offset + 26] = index % 2;
      records.writeDoubleLE((index + 1) / 4, offset + 27);
      records[offset + 35] = index + 0xa0;
    }
    const recordBytes = npy(descriptor, [2, 1, 2], records, { structured: true, version: 3 });
    const recordFile = await upload('structured.npy', recordBytes);
    const structured = await view(recordFile, '?plane=1');
    assert.match(structured, /结构化记录/);
    assert.match(structured, /"精确" = 9007199254740995/);
    assert.match(structured, /"text&lt;safe&gt;" = 研📚/);
    assert.match(structured, /"vector" = \[0, 1, 2, 3\] \(2 × 2\)/);
    assert.match(structured, /"quoted'field" = true, "weight" = 1/);
    assert.match(structured, /"opaque" = 0xa3/);
    assert.doesNotMatch(structured, /data:image\/png;base64,/);
    assert.deepEqual(Buffer.from(await fetch(recordFile).then(res => res.arrayBuffer())), recordBytes);
    const recordArchive = await upload('structured.npz', zipSync({ 'records.npy': recordBytes, 'plain.npy': packed }));
    assert.match(await view(recordArchive), /"精确" = 9007199254740993/);
    assert.match(await view(recordArchive, '?array=1'), /数组灰度图/);
    const recordObject = await upload('structured-object.npy',
      npy("[('nested', [('object', '|O')])]", [1], Buffer.from('pickle is never executed'), { structured: true }));
    assert.match(await view(recordObject, '', 400), /数据类型暂不可预览/);
    const fixedText = Buffer.alloc(40);
    Buffer.from('A\0BYTE').copy(fixedText);
    [...'A\0CJK'].forEach((character, index) => fixedText.writeUInt32BE(character.codePointAt(0), 8 + index * 4));
    const fixedRecord = npy("[((-1, 'bytes'), '|S8'), ((2.5, 'unicode'), '>U8')]", [1], fixedText, { structured: true });
    const fixedFile = await upload('embedded-zero.npy', fixedRecord);
    const fixedArchive = await upload('embedded-zero.npz', zipSync({ 'zeros.npy': fixedRecord }));
    for (const path of [fixedFile, fixedArchive]) {
      assert.match(await view(path), /"bytes" = A␀BYTE, "unicode" = A␀CJK\}/);
    }
    const invalidShape = await upload('invalid-structured-shape.npy',
      npy("[('field', '|u1', (2.0,))]", [1], Buffer.from([7, 8]), { structured: true }));
    assert.match(await view(invalidShape, '', 400), /结构化子数组维度无效/);

    const executablePath = installedChromium(process.env);
    if (!executablePath) return;
    browser = await chromium.launch({ executablePath, chromiumSandbox: true });
    const page = await browser.newPage();
    await page.goto(origin);
    await page.getByRole('button', { name: 'cube.npy', exact: true }).click();
    const preview = page.frameLocator('#preview-media');
    await preview.getByRole('cell', { name: '9223372036854775808' }).waitFor();
    await preview.getByRole('link', { name: '下一层' }).click();
    await preview.getByRole('cell', { name: '9223372036854775815' }).waitFor();
    assert.equal(await preview.getByRole('img', { name: '数组灰度图' }).evaluate(async image => {
      await image.decode();
      return image.naturalWidth;
    }), 2);
    await page.locator('[data-close="preview-dialog"]').click();
    await page.getByRole('button', { name: 'mixed.npz', exact: true }).click();
    await preview.getByRole('link', { name: 'readable' }).click();
    await preview.getByRole('cell', { name: '42' }).waitFor();
    await page.locator('[data-close="preview-dialog"]').click();
    await page.getByRole('button', { name: 'structured.npy', exact: true }).click();
    await preview.getByRole('link', { name: '下一层' }).click();
    await preview.getByRole('cell').filter({ hasText: '"精确" = 9007199254740995' }).waitFor();
  });
