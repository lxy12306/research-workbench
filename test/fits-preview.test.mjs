import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { chromium } from 'playwright-core';
import { createWorkbench } from '../server.mjs';
import { readVolume } from '../src/previews/scientific-preview.mjs';
import { compressedFitsImage, inflateFitsPlane } from '../src/previews/volumes/fits-compressed.mjs';

const browserPath = [process.env.YANLU_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(path => path && existsSync(path));

function header(fields) {
  const cards = Object.entries(fields).map(([name, value]) => (name.padEnd(8) + '= ' + String(value).padStart(20)).padEnd(80));
  const value = cards.join('') + 'END'.padEnd(80);
  return Buffer.from(value.padEnd(Math.ceil(value.length / 2880) * 2880));
}

test('FITS preview reads an IMAGE extension and lets the browser select different planes', { timeout: 25_000 }, async t => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-fits-test-'));
  const app = createWorkbench({ directory, env: {} });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const path = await realpath(directory);
    if (dirname(path) === temp && basename(path).startsWith('yanlu-fits-test-')) await rm(path, { recursive: true, force: true });
  });
  const origin = await app.listen(0);
  const project = origin + '/api/projects/research';
  const pixels = Buffer.alloc(2880);
  [0, 10, 20, 30, 40, -32768, 60, 50, 40, 30, 20, 10].forEach((value, index) => pixels.writeInt16BE(value, index * 2));
  const bytes = Buffer.concat([header({ SIMPLE: 'T', BITPIX: 8, NAXIS: 0, EXTEND: 'T' }),
    header({ XTENSION: "'IMAGE   '", BITPIX: 16, NAXIS: 3, NAXIS1: 3, NAXIS2: 2, NAXIS3: 2,
      PCOUNT: 0, GCOUNT: 1, EXTNAME: "'Science'", BSCALE: 2, BZERO: 10, BLANK: -32768 }), pixels]);
  const response = await fetch(project + '/files?name=observation.fits', {
    method: 'POST', body: bytes, headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(response.status, 201);
  const file = await response.json();
  const location = project + '/files/' + file.id;
  const preview = await fetch(location + '/fits');
  assert.equal(preview.status, 200);
  const html = await preview.text();
  assert.match(html, /HDU 1 · Science/);
  const base64 = /data:image\/png;base64,([A-Za-z0-9+/=]+)/.exec(html)?.[1];
  const image = await loadImage(Buffer.from(base64, 'base64'));
  assert.deepEqual([image.width, image.height], [3, 2]);
  const canvas = createCanvas(3, 2);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0);
  assert.deepEqual([...ctx.getImageData(0, 0, 3, 1).data], [191, 191, 191, 255, 255, 255, 255, 255, 0, 0, 0, 0]);
  assert.equal((await fetch(location + '/fits?hdu=1&plane=2')).status, 400);
  const text = await fetch(location + '/text').then(response => response.json());
  assert.match(text.text, /BSCALE/);
  const original = await fetch(location).then(response => response.arrayBuffer());
  assert.deepEqual(Buffer.from(original), bytes);
  if (!browserPath) return;
  browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(8500);
  await page.goto(origin);
  await page.getByRole('button', { name: 'observation.fits', exact: true }).click();
  const view = page.frameLocator('#preview-media');
  await view.getByText('图像层 1 / 2').waitFor();
  await view.getByRole('link', { name: '下一层' }).click();
  await view.getByText('图像层 2 / 2').waitFor();
  assert.equal(await view.getByRole('img', { name: 'FITS 灰度图' }).evaluate(async image => { await image.decode(); return image.naturalWidth; }), 3);
  await view.getByRole('link', { name: 'HDU 0 · PRIMARY' }).click();
  await view.getByText('此数据单元可查看文件头。').waitFor();
});

test('FITS 64-bit values retain distinct grayscale colors under a negative scale', async () => {
  const data = Buffer.alloc(2880);
  data.writeBigInt64BE(9007199254740992n, 0);
  data.writeBigInt64BE(9007199254740993n, 8);
  const bytes = Buffer.concat([header({ SIMPLE: 'T', BITPIX: 64, NAXIS: 2, NAXIS1: 2, NAXIS2: 1, BSCALE: -2, BZERO: 1e30 }), data]);
  const { png } = await readVolume({ name: 'precision.fits', data: bytes });
  const image = await loadImage(Buffer.from(png, 'base64'));
  const canvas = createCanvas(2, 1);
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0);
  assert.deepEqual([...context.getImageData(0, 0, 2, 1).data], [255, 255, 255, 255, 0, 0, 0, 255]);
});

test('FITS tables paginate typed cells, exact scaling and rows stored outside the fixed record', { timeout: 25_000 }, async t => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-fits-test-'));
  const app = createWorkbench({ directory, env: {} });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const path = await realpath(directory);
    if (dirname(path) === temp && basename(path).startsWith('yanlu-fits-test-')) await rm(path, { recursive: true, force: true });
  });
  const rowWidth = 58;
  const rowCount = 25;
  const heap = rowWidth * rowCount + 4;
  const binary = Buffer.alloc(2880);
  for (let row = 0; row < rowCount; row++) {
    const start = row * rowWidth;
    binary.writeBigInt64BE(9007199254740993n + BigInt(row), start);
    const name = row === 24 ? 'Last <row>' : row === 2 ? '\0unused' : row === 3 ? 'Visible\0zz' : 'Sample ' + row;
    binary.write(name, start + 8, 10, 'ascii');
    binary.writeInt32BE(2, start + 18);
    binary.writeInt32BE(0, start + 22);
    binary.writeBigInt64BE(row === 1 ? 0n : 2n, start + 26);
    binary.writeBigInt64BE(row === 1 ? -1n : row === 2 ? 12n : 4n, start + 34);
    binary[start + 42] = 0xab;
    binary[start + 43] = 0x80;
    binary[start + 44] = row % 2 === 1 ? 84 : 70;
    binary.writeInt16BE(row === 0 ? -32768 : 100 + row, start + 45);
    for (let n = 0; n < 11; n++) binary[start + 47 + n] = n + row;
  }
  binary.writeInt16BE(34, heap);
  binary.writeInt16BE(-17, heap + 2);
  binary.writeFloatBE(1.5, heap + 4);
  binary.writeFloatBE(-2.25, heap + 8);
  binary.writeFloatBE(Infinity, heap + 12);
  binary.writeFloatBE(NaN, heap + 16);
  const primary = header({ SIMPLE: 'T', BITPIX: 8, NAXIS: 0, EXTEND: 'T' });
  const binaryHeader = header({
    XTENSION: "'BINTABLE'", BITPIX: 8, NAXIS: 2, NAXIS1: rowWidth, NAXIS2: rowCount, PCOUNT: 24, GCOUNT: 1,
    EXTNAME: "'Observations'", THEAP: heap, TFIELDS: 18, TTYPE1: "'Identifier'", TFORM1: "'1K'", TSCAL1: '0.5D0', TZERO1: '0.125',
    TTYPE2: "'Label'", TFORM2: "'10A'", TTYPE3: "'Vector'", TFORM3: "'1PI(2)'", TTYPE4: "'Float heap'", TFORM4: "'1QE(2)'",
    TTYPE5: "'Flags'", TFORM5: "'9X'", TTYPE6: "'Active'", TFORM6: "'1L'", TTYPE7: "'Distance'", TFORM7: "'1I'",
    TNULL7: -32768, TUNIT7: "'km'", ...Object.fromEntries(Array.from({ length: 11 }, (_, index) => ['TFORM' + (index + 8), "'1B'"])),
  });
  const asciiHeader = header({
    XTENSION: "'TABLE'", BITPIX: 8, NAXIS: 2, NAXIS1: 40, NAXIS2: 2, PCOUNT: 0, GCOUNT: 1, EXTNAME: "'Summary'", TFIELDS: 7,
    TTYPE1: "'Name'", TFORM1: "'A8'", TBCOL1: 1, TTYPE2: "'Integer'", TFORM2: "'I6'", TBCOL2: 9, TNULL2: "'N/A'",
    TTYPE3: "'Reading'", TFORM3: "'D10.3'", TBCOL3: 15, TFORM4: "'F6.2'", TBCOL4: 25,
    TFORM5: "'F6.2'", TBCOL5: 31, TFORM6: "'I4'", TBCOL6: 37, TFORM7: "'A8'", TBCOL7: 1, TNULL7: "'Outer'",
  });
  const ascii = Buffer.alloc(2880, 32);
  const asciiRows = ['M<1>'.padEnd(8) + '27'.padStart(6) + '1.25D+02'.padStart(10) + '  1234' + '      ' + '1 23',
    'Outer'.padEnd(8) + 'N/A'.padStart(6) + '-2.0+1'.padStart(10) + '  12-1' + '   .25' + '    '];
  ascii.write(asciiRows.join(''), 0, 'ascii');
  const bytes = Buffer.concat([primary, binaryHeader, binary, asciiHeader, ascii]);
  const origin = await app.listen(0);
  const project = origin + '/api/projects/research/files';
  const uploaded = await fetch(project + '?name=catalog.fits', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes,
  });
  assert.equal(uploaded.status, 201);
  const location = project + '/' + (await uploaded.json()).id;
  const first = await fetch(location + '/fits');
  assert.equal(first.status, 200, await first.clone().text());
  const firstPage = await first.text();
  assert.match(firstPage, /FITS 表格 · 25 行 · 18 列/);
  assert.match(firstPage, /<td>4503599627370496\.625<\/td>/);
  assert.match(firstPage, /<td>\[34, -17\]<\/td><td>\[1\.5, -2\.25\]<\/td><td>101010111<\/td><td>F<\/td><td>缺失<\/td>/);
  assert.match(firstPage, /<td>Sample 1<\/td><td>\[34, -17\]<\/td><td>\[\]<\/td>/);
  assert.match(firstPage, /4503599627370497\.625<\/td><td>缺失<\/td><td>\[34, -17\]<\/td><td>\[Infinity, 缺失\]<\/td>/);
  assert.match(firstPage, /4503599627370498\.125<\/td><td>Visible<\/td>/);
  assert.doesNotMatch(firstPage, /unused|Visible␀zz/);
  assert.match(firstPage, /Distance \(km\)/);
  assert.doesNotMatch(firstPage, /Last &lt;row&gt;/);
  const last = await fetch(location + '/fits?hdu=1&row=24');
  assert.equal(last.status, 200);
  assert.match(await last.text(), /4503599627370508\.625<\/td><td>Last &lt;row&gt;/);
  const moreColumns = await fetch(location + '/fits?hdu=1&row=24&column=12');
  assert.equal(moreColumns.status, 200);
  assert.match(await moreColumns.text(), /<td>29<\/td><td>30<\/td>/);
  const human = await fetch(location + '/fits?hdu=2');
  assert.equal(human.status, 200);
  const humanPage = await human.text();
  assert.match(humanPage, /M&lt;1&gt;<\/td><td>27<\/td><td>125<\/td><td>12\.34<\/td><td>0<\/td><td>123<\/td><td>M&lt;1&gt;<\/td>/);
  assert.match(humanPage, /Outer<\/td><td>缺失<\/td><td>-20<\/td><td>0\.012<\/td><td>0\.25<\/td><td>0<\/td><td>缺失<\/td>/);
  assert.equal((await fetch(location + '/fits?hdu=1&row=25')).status, 400);
  assert.equal((await fetch(location + '/fits?hdu=1&column=18')).status, 400);
  assert.deepEqual(Buffer.from(await fetch(location).then(response => response.arrayBuffer())), bytes);
  const invalid = Buffer.from(bytes);
  invalid.writeInt32BE(50, primary.length + binaryHeader.length + 22);
  await assert.rejects(readVolume({ name: 'outside-heap.fits', data: invalid }), /堆区无效/);
  if (!browserPath) return;
  browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(8500);
  await page.goto(origin);
  await page.getByRole('button', { name: 'catalog.fits', exact: true }).click();
  const view = page.frameLocator('#preview-media');
  await view.getByRole('link', { name: '后一组行' }).click();
  await view.getByRole('cell', { name: 'Last <row>', exact: true }).waitFor();
  await view.getByRole('link', { name: '后一组列' }).click();
  await view.getByRole('cell', { name: '29', exact: true }).waitFor();
  await view.getByRole('link', { name: 'HDU 2 · Summary' }).click();
  const labels = view.getByRole('cell', { name: 'M<1>', exact: true });
  await labels.first().waitFor();
  assert.equal(await labels.count(), 2);
});

function compressedFixture(algorithm, long = false) {
  const [width, height, depth] = [3, 2, 3];
  const pixels = [-500, 100, 560, 900, 1400, -32768, -900, 1100, 540, 400, -30, 0, 4, 250, 500, 25, 180, 950];
  const blocks = [];
  for (let z = 0; z < depth; z += 2) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x += 2) {
        const values = [];
        for (let layer = z; layer < Math.min(depth, z + 2); layer++) {
          for (let sample = x; sample < Math.min(width, x + 2); sample++) values.push(pixels[(layer * height + y) * width + sample]);
        }
        const raw = Buffer.alloc(values.length * 2);
        values.forEach((value, index) => raw.writeInt16BE(value, index * 2));
        const arranged = algorithm === 'GZIP_2' ? Buffer.from([...raw.filter((_, index) => index % 2 === 0),
          ...raw.filter((_, index) => index % 2 === 1)]) : raw;
        blocks.push(gzipSync(arranged));
      }
    }
  }
  const rowWidth = (long ? 16 : 8) + 4;
  const columns = Buffer.alloc(rowWidth * blocks.length + 9);
  let offset = 0;
  blocks.forEach((compressed, index) => {
    const descriptor = index * rowWidth + 4;
    columns.writeInt32BE(index + 1, descriptor - 4);
    if (long) {
      columns.writeBigInt64BE(BigInt(compressed.length), descriptor);
      columns.writeBigInt64BE(BigInt(offset), descriptor + 8);
    } else {
      columns.writeInt32BE(compressed.length, descriptor);
      columns.writeInt32BE(offset, descriptor + 4);
    }
    offset += compressed.length;
  });
  const storage = Buffer.concat([columns, ...blocks]);
  const storagePadded = Buffer.concat([storage, Buffer.alloc(Math.ceil(storage.length / 2880) * 2880 - storage.length)]);
  const packed = Buffer.concat([header({ SIMPLE: 'T', BITPIX: 8, NAXIS: 0, EXTEND: 'T' }),
    header({ XTENSION: "'BINTABLE'", BITPIX: 8, NAXIS: 2, NAXIS1: rowWidth, NAXIS2: blocks.length,
      PCOUNT: storage.length - rowWidth * blocks.length, GCOUNT: 1, THEAP: columns.length, TFIELDS: 2, TTYPE1: "'ROW_ID'", TFORM1: "'1J'",
      TTYPE2: "'COMPRESSED_DATA'", TFORM2: long ? "'1QB(100)'" : "'1PB(100)'", ZIMAGE: 'T', ZCMPTYPE: "'" + algorithm + "'", ZBITPIX: 16,
      ZNAXIS: 3, ZNAXIS1: width, ZNAXIS2: height, ZNAXIS3: depth, ZTILE1: 2, ZTILE2: 1, ZTILE3: 2, BLANK: -32768,
    }), storagePadded]);
  const original = Buffer.alloc(2880);
  pixels.forEach((value, index) => original.writeInt16BE(value, index * 2));
  const unpacked = Buffer.concat([header({ SIMPLE: 'T', BITPIX: 16, NAXIS: 3, NAXIS1: width, NAXIS2: height, NAXIS3: depth, BLANK: -32768 }), original]);
  return { packed, unpacked };
}

test('lossless tiled FITS renders edge tiles and selected cube planes with P and Q heap descriptors', { timeout: 22_000 }, async () => {
  for (const [algorithm, long] of [['GZIP_1', false], ['GZIP_2', true]]) {
    const { packed, unpacked } = compressedFixture(algorithm, long);
    const file = { name: 'stack.fits', data: packed };
    for (const plane of [0, 1, 2]) {
      const output = await readVolume(file, { plane });
      const original = await readVolume({ ...file, data: unpacked }, { plane });
      assert.equal(output.planes, 3);
      assert.equal(output.id, 1);
      assert.match(output.encoding, new RegExp(algorithm));
      assert.equal(output.png, original.png);
    }
    await assert.rejects(readVolume(file, { plane: 3 }), /超出范围/);
    const corrupted = Buffer.from(packed);
    if (long) corrupted.writeBigInt64BE(65536n, 5760 + 12);
    else corrupted.writeInt32BE(65536, 5760 + 8);
    await assert.rejects(readVolume({ ...file, data: corrupted }, { plane: 0 }), /偏移或长度无效/);
  }
});

function riceFixture(bits, algorithm, coding, pixels, payloads, scales = {}) {
  const dimensions = { NAXIS: 2, NAXIS1: 5, NAXIS2: 3 };
  const blocks = payloads.map(payload => Buffer.from(payload, 'hex'));
  const rowWidth = 8;
  const table = Buffer.alloc(blocks.length * rowWidth + 11);
  let length = 0;
  for (const [index, block] of blocks.entries()) {
    table.writeInt32BE(block.length, index * rowWidth);
    table.writeInt32BE(length, index * rowWidth + 4);
    length += block.length;
  }
  const storage = Buffer.concat([table, ...blocks]);
  const fields = {
    XTENSION: "'BINTABLE'", BITPIX: 8, NAXIS: 2, NAXIS1: rowWidth, NAXIS2: blocks.length,
    PCOUNT: storage.length - blocks.length * rowWidth, GCOUNT: 1, TFIELDS: 1, THEAP: table.length,
    TTYPE1: "'COMPRESSED_DATA'", TFORM1: "'1PB'", ZIMAGE: 'T', ZBITPIX: bits,
    ZCMPTYPE: "'" + algorithm + "'", ZNAXIS: 2, ZNAXIS1: 5, ZNAXIS2: 3, ZTILE1: 3, ZTILE2: 2,
    ...coding, ...scales,
  };
  const padded = buffer => Buffer.concat([buffer, Buffer.alloc(Math.ceil(buffer.length / 2880) * 2880 - buffer.length)]);
  const packed = Buffer.concat([header({ SIMPLE: 'T', BITPIX: 8, NAXIS: 0, EXTEND: 'T' }), header(fields), padded(storage)]);
  const pixelsRaw = Buffer.alloc(pixels.length * (bits / 8));
  pixels.forEach((value, index) => {
    if (bits === 8) pixelsRaw[index] = value;
    else pixelsRaw.writeIntBE(value, index * (bits / 8), bits / 8);
  });
  const plain = Buffer.concat([header({ SIMPLE: 'T', BITPIX: bits, ...dimensions, ...scales }), padded(pixelsRaw)]);
  const keywords = new Map(Object.entries(fields).map(([key, value]) => [key, String(value).replace(/^'|'$/g, '')]));
  return { packed, plain, pixelsRaw, storage, keywords };
}

test('FITS Rice preview recovers integer extrema, partial tiles, unsigned scaling and invalid streams', { timeout: 20_000 }, async () => {
  // Tile payloads generated and decoded independently by Astropy 7.2.0 using CFITSIO.
  const fixtures = [
    riceFixture(8, 'RICE_1', { ZNAME2: "'BYTEPIX'", ZVAL2: 1, ZNAME5: "'BLOCKSIZE'", ZVAL5: 16 },
      [31,31,31,31,0,255,31,31,32,30,3,255,214,118,10],
      ['1fb08407c210', '1fb01d084c', '03b0b822', '76e01ae0'], { BZERO: -128 }),
    riceFixture(16, 'RICE_1', { ZNAME1: "'BYTEPIX'", ZVAL1: 2, ZNAME2: "'BLOCKSIZE'", ZVAL2: 16 },
      [64,64,-1,108,-32768,32767,64,65,66,-10000,0,32767,-32768,-500,1001],
      ['0040f000000000081ffffff7d00020', '006cf0000ff28ff7b4ea30', '0000f0000fffe00020', 'fe0cb8007ba0'],
      { BLANK: -32768, BSCALE: -1 }),
    riceFixture(32, 'RICE_ONE', {},
      [-2147483648,2147483647,0,0,0,1073741824,0,-32769,32768,2147480000,2,-3,-400,4095,65281],
      ['80000000d0000000000000000fffffffec00000003fffffff800080008', '00000000d0000000000000000000080007fff71c00',
        '000000024c02122320', '00000fff840000de04'], { BZERO: 2147483648 }),
  ];
  for (const { packed, plain, pixelsRaw, storage, keywords } of fixtures) {
    const image = compressedFitsImage(keywords, [8, 4], storage.length);
    assert.ok(image);
    assert.deepEqual(inflateFitsPlane(storage, 0, image, 0), pixelsRaw);
    const rendered = await readVolume({ name: 'rice.fits', data: packed });
    const plainPreview = await readVolume({ name: 'reference.fits', data: plain });
    assert.match(rendered.encoding, /^RICE_1/);
    assert.equal(rendered.png, plainPreview.png);
  }
  const damaged = Buffer.from(fixtures[0].packed);
  damaged.writeInt32BE(1, 5760);
  await assert.rejects(readVolume({ name: 'truncated.fits', data: damaged }), /提前结束/);
  const invalid = Buffer.from(fixtures[2].packed);
  invalid[5760 + 32 + 11 + 4] = 0xf8;
  await assert.rejects(readVolume({ name: 'invalid.fits', data: invalid }), /编码模式无效/);
});

test('FITS HCOMPRESS restores a smoothed lossy tile with odd edges and rejects a truncated tile', async () => {
  // Independently encoded and decoded with Astropy 7.2.0 and CFITSIO. The tile uses scale 18 and SMOOTH 1.
  const tile = Buffer.from('3ZkAAAAHAAAADQAAABIAAAAAAAAA2wcCAfbX/e0vduAcFpEAALAq7AANSK4MAAXArDGz8T7raSHQdEqIiAiCDAD5z/B8D4IAAg==', 'base64');
  const expected = Buffer.from('AIsAnQCLAJQAgQBzAHMAagBkAFkATQA2ACQAlACUAJQAnQCKAI4AfABzAGQAWQBWAD8ALQCdAJ0AngCeAJIAigCFAHcAdgBfAFQARgA3AKcApwCmAKYAoACYAJMAhQByAG0AYgBUAD8AsgC7AK0AqACoAKUAlwCEAIUAeQBmAFgARAC7AMQAuwC2ALQAqACcAJsAjgB/AHQAZgBKAMgAvwDIAL8AugCsAKkApACTAIUAdgBnAFA=', 'base64');
  const fields = new Map(Object.entries({ ZIMAGE: 'T', ZCMPTYPE: 'HCOMPRESS_1', ZBITPIX: '16', ZNAXIS: '2',
    ZNAXIS1: '13', ZNAXIS2: '7', ZTILE1: '13', ZTILE2: '7', TFIELDS: '1', TTYPE1: 'COMPRESSED_DATA',
    TFORM1: '1PB', ZNAME1: 'SCALE', ZVAL1: '18', ZNAME2: 'SMOOTH', ZVAL2: '1' }));
  const uncompress = bytes => {
    const descriptor = Buffer.alloc(8);
    descriptor.writeInt32BE(bytes.length);
    const storage = Buffer.concat([descriptor, bytes]);
    const image = compressedFitsImage(fields, [8, 1], storage.length);
    assert.ok(image?.smooth);
    return inflateFitsPlane(storage, 0, image, 0);
  };
  assert.deepEqual(uncompress(tile), expected);
  fields.set('ZVAL2', 'T');
  assert.deepEqual(uncompress(tile), expected);
  assert.throws(() => uncompress(tile.subarray(0, 26)), /HCOMPRESS/);
});

test('FITS quantized floats restore dithered pixels, preserve blanks and read raw gzip fallback tiles', { timeout: 20_000 }, async () => {
  // Primary tiles and restored bytes from an independent Astropy 7.2.0 round trip.
  const cases = [
    { algorithm: 'RICE_1', bits: -32, method: 'SUBTRACTIVE_DITHER_2',
      payloads: ['800000024405f60dc1947ec900', '800000ef4404146440dd1b8e10'],
      zeros: [1342177260.4250002, 1342177131.824997],
      reference: ['000000003f898b527fc00000bffb532642ca264300000000c14cd045',
        '3fc19956400389cd40ad49ad41019d0bc30d520b40f4054ec27b9150'] },
    { algorithm: 'GZIP_2', bits: -64, method: 'SUBTRACTIVE_DITHER_1',
      payloads: ['1f8b080063a31b6b02ff636068606060f8cf0006304a5894817f8bf07f00b60f08431c000000',
        '1f8b080063a31b6b02ff63606060f8cf000608eaf19357effebfad0100d29be2971c000000'],
      zeros: [-11.875, -140.625],
      reference: ['bfd1ca44d00000003ff4649d620000007ff8000000000000c0031b98cf0000004059299527740000bf85f22f00000000c02933a23e000000',
        '3ff8fffadef400004000d7a1b20000004015dc699f00000040204d3b61600000c061a8a7c4ac0000401eb3ddba400000c04f6bc379470000'] },
    { algorithm: 'GZIP_1', bits: -32, method: 'NO_DITHER',
      payloads: ['1f8b080063a31b6b02ff63606010666060106d6000030120de02c4c2ff810000cbc9c8181c000000',
        '1f8b080063a31b6b02ff63606078ccc0c0f004885f02f1bbff4000a4df02712d00a008add61c000000'],
      zeros: [-11.875, -140.625],
      reference: ['000000003fa000007fc00000bff0000042c9400000000000c1480000',
        '3fa000003ff0000040a0000041020000c30d400040f00000c27a0000'] },
  ];
  for (const { algorithm, bits, method, payloads, zeros, reference } of cases) {
    const stride = Math.abs(bits) / 8;
    const fallback = Buffer.alloc(7 * stride);
    const write = stride === 4 ? 'writeFloatBE' : 'writeDoubleBE';
    [1.25, -0, NaN, 5, -1.5, 10, 4.25].forEach((value, index) => fallback[write](value, index * stride));
    const blocks = [Buffer.from(payloads[0], 'hex'), gzipSync(fallback), Buffer.from(payloads[1], 'hex')];
    const rows = Buffer.alloc(3 * 36);
    let offset = 0;
    blocks.forEach((block, index) => {
      const row = index * 36;
      const descriptor = row + (index === 1 ? 8 : 0);
      rows.writeInt32BE(block.length, descriptor);
      rows.writeInt32BE(offset, descriptor + 4);
      if (index !== 1) {
        rows.writeDoubleBE(0.625, row + 16);
        rows.writeDoubleBE(zeros[index / 2], row + 24);
      }
      rows.writeInt32BE(-2147483648, row + 32);
      offset += block.length;
    });
    const storage = Buffer.concat([rows, ...blocks]);
    const layout = { XTENSION: "'BINTABLE'", BITPIX: 8, NAXIS: 2, NAXIS1: 36, NAXIS2: 3,
      PCOUNT: storage.length - rows.length, GCOUNT: 1, TFIELDS: 5,
      TTYPE1: "'COMPRESSED_DATA'", TFORM1: "'1PB'", TTYPE2: "'GZIP_COMPRESSED_DATA'", TFORM2: "'1PB'",
      TTYPE3: "'ZSCALE'", TFORM3: "'1D'", TTYPE4: "'ZZERO'", TFORM4: "'1D'", TTYPE5: "'ZBLANK'", TFORM5: "'1J'",
      ZIMAGE: 'T', ZBITPIX: bits, ZCMPTYPE: "'" + algorithm + "'", ZNAXIS: 2, ZNAXIS1: 7, ZNAXIS2: 3,
      ZTILE1: 7, ZTILE2: 1, ZQUANTIZ: "'" + method + "'", ZDITHER0: 9999,
    };
    const words = new Map(Object.entries(layout).map(([key, value]) => [key, String(value).replace(/^'|'$/g, '')]));
    const image = compressedFitsImage(words, [36, 3], storage.length);
    assert.ok(image);
    const expected = Buffer.concat([Buffer.from(reference[0], 'hex'), fallback, Buffer.from(reference[1], 'hex')]);
    assert.deepEqual(inflateFitsPlane(storage, 0, image, 0), expected);
    const packed = Buffer.concat([header({ SIMPLE: 'T', BITPIX: 8, NAXIS: 0, EXTEND: 'T' }), header(layout),
      storage, Buffer.alloc(2880 - storage.length)]);
    const plain = Buffer.concat([header({ SIMPLE: 'T', BITPIX: bits, NAXIS: 2, NAXIS1: 7, NAXIS2: 3 }),
      expected, Buffer.alloc(2880 - expected.length)]);
    assert.equal((await readVolume({ name: 'quantized.fits', data: packed })).png,
      (await readVolume({ name: 'reference.fits', data: plain })).png);
  }
});

test('FITS PLIO restores pixel masks and counts the heap descriptor in 16-bit words', { timeout: 20_000 }, async () => {
  // Astropy 7.2.0 fixture with absolute and relative value changes, runs and stepped values.
  const mask = [0, 0, 1, 1, 5, 5, 0, 7, 8, 7, 0, 0, 0, 16777215, 0, 16777215, 1, 1, 1];
  const primary = Buffer.from('00000007ff9c0016000000000000000240022004400220025002600170011fff0fff50045002100100004003', 'hex');
  const priorHeader = Buffer.from([0, 0, 0, 0, 0, primary.length / 2 - 4]);
  const legacy = Buffer.concat([priorHeader, primary.subarray(14)]);
  const read = (tile, width, long) => {
    const rowWidth = long ? 16 : 8;
    const row = Buffer.alloc(rowWidth + 6);
    if (long) row.writeBigInt64BE(BigInt(tile.length / 2));
    else row.writeInt32BE(tile.length / 2);
    const fields = { XTENSION: "'BINTABLE'", BITPIX: 8, NAXIS: 2, NAXIS1: rowWidth, NAXIS2: 1,
      PCOUNT: tile.length + 6, GCOUNT: 1, THEAP: row.length, TFIELDS: 1,
      TTYPE1: "'COMPRESSED_DATA'", TFORM1: long ? "'1QI'" : "'1PI'", ZIMAGE: 'T',
      ZCMPTYPE: "'PLIO_1'", ZBITPIX: 32, ZNAXIS: 2, ZNAXIS1: width, ZNAXIS2: 1,
    };
    const words = new Map(Object.entries(fields).map(([key, value]) => [key, String(value).replace(/^'|'$/g, '')]));
    const bytes = Buffer.concat([row, tile]);
    const image = compressedFitsImage(words, [rowWidth, 1], bytes.length);
    assert.ok(image);
    const raw = inflateFitsPlane(bytes, 0, image, 0);
    return { fields, bytes, raw };
  };
  const expected = Buffer.alloc(2880);
  mask.forEach((value, index) => expected.writeInt32BE(value, 4 * index));
  for (const [tile, long] of [[primary, false], [legacy, true]]) {
    const { fields, bytes, raw } = read(tile, mask.length, long);
    assert.deepEqual(raw, expected.subarray(0, 4 * mask.length));
    const packed = Buffer.concat([header({ SIMPLE: 'T', BITPIX: 8, NAXIS: 0, EXTEND: 'T' }), header(fields),
      bytes, Buffer.alloc(2880 - bytes.length)]);
    const plain = Buffer.concat([header({ SIMPLE: 'T', BITPIX: 32, NAXIS: 2, NAXIS1: mask.length, NAXIS2: 1 }), expected]);
    const preview = await readVolume({ name: 'mask.fits', data: packed });
    assert.match(preview.encoding, /^PLIO_1/);
    assert.equal(preview.png, (await readVolume({ name: 'plain.fits', data: plain })).png);
  }
  const extendedCount = 33_000;
  const extended = Buffer.alloc((extendedCount + 7) * 2);
  primary.copy(extended, 0, 0, 14);
  extended.writeUInt16BE(extendedCount + 7 - 32768, 6);
  extended.writeUInt16BE(1, 8);
  extended.fill(Buffer.from([0x40, 0x01]), 14);
  const { raw } = read(extended, extendedCount, true);
  assert.deepEqual(raw, Buffer.alloc(extendedCount * 4, Buffer.from([0, 0, 0, 1])));
});

test('FITS optional null masks apply only to their own tile and restore raw integer or NaN pixels', { timeout: 20_000 }, async () => {
  const flags = Buffer.from([0, 1, 0, 1, 0, 0, 1, 0]);
  const pictures = [
    ['GZIP_1', 'PB', gzipSync(flags), 64],
    ['RICE_1', 'QB', Buffer.from('00329650', 'hex'), -64],
    ['PLIO_1', 'QI', Buffer.from('00000007ff9c000b0000000000005002500250030001', 'hex'), 64],
  ];
  const raw = Buffer.alloc(16 * 8);
  for (const [maskAlgorithm, format, payload, bits] of pictures) {
    const blank = maskAlgorithm === 'PLIO_1' ? '+9223372036854775807' : '-9223372036854775808';
    for (let index = 0; index < 16; index++) {
      if (bits === 64) raw.writeBigInt64BE(9223372036854775780n + BigInt(index), index * 8);
      else raw.writeDoubleBE((index + 25) / 7, index * 8);
    }
    const expected = Buffer.from(raw);
    for (const index of [1, 3, 6]) {
      if (bits === 64) expected.writeBigInt64BE(BigInt(blank), index * 8);
      else expected.writeDoubleBE(NaN, index * 8);
    }
    const tiles = [0, 64].map(start => {
      const normal = raw.subarray(start, start + 64);
      const shuffled = Array.from({ length: 8 }, (_, octet) => normal.filter((_, index) => index % 8 === octet));
      return gzipSync(Buffer.concat(shuffled));
    });
    const maskWide = format.startsWith('Q');
    const rowWidth = maskWide ? 24 : 16;
    const rows = Buffer.alloc(rowWidth * 2);
    rows.writeInt32BE(tiles[0].length);
    rows.writeInt32BE(tiles[1].length, rowWidth);
    rows.writeInt32BE(tiles[0].length, rowWidth + 4);
    const maskCount = format.endsWith('I') ? payload.length / 2 : payload.length;
    const maskStart = tiles[0].length + tiles[1].length;
    if (maskWide) {
      rows.writeBigInt64BE(BigInt(maskCount), 8);
      rows.writeBigInt64BE(BigInt(maskStart), 16);
    } else {
      rows.writeInt32BE(maskCount, 8);
      rows.writeInt32BE(maskStart, 12);
    }
    const storage = Buffer.concat([rows, ...tiles, payload]);
    const fields = { XTENSION: "'BINTABLE'", BITPIX: 8, NAXIS: 2, NAXIS1: rowWidth, NAXIS2: 2,
      PCOUNT: storage.length - rows.length, GCOUNT: 1, TFIELDS: 2,
      TTYPE1: "'COMPRESSED_DATA'", TFORM1: "'1PB'", TTYPE2: "'NULL_PIXEL_MASK'", TFORM2: "'1" + format + "'",
      ZMASKCMP: "'" + maskAlgorithm + "'", ZIMAGE: 'T', ZCMPTYPE: "'GZIP_2'", ZBITPIX: bits,
      ZNAXIS: 2, ZNAXIS1: 4, ZNAXIS2: 4, ZTILE1: 4, ZTILE2: 2, ...(bits > 0 && { BLANK: blank }),
    };
    const words = new Map(Object.entries(fields).map(([key, value]) => [key, String(value).replace(/^'|'$/g, '')]));
    const image = compressedFitsImage(words, [rowWidth, 2], storage.length);
    assert.ok(image);
    assert.deepEqual(inflateFitsPlane(storage, 0, image, 0), expected);
    const packed = Buffer.concat([header({ SIMPLE: 'T', BITPIX: 8, NAXIS: 0, EXTEND: 'T' }), header(fields),
      storage, Buffer.alloc(2880 - storage.length)]);
    const plain = Buffer.concat([header({ SIMPLE: 'T', BITPIX: bits, NAXIS: 2, NAXIS1: 4, NAXIS2: 4,
      ...(bits > 0 && { BLANK: blank }) }), expected, Buffer.alloc(2880 - expected.length)]);
    const masked = await readVolume({ name: 'null-mask.fits', data: packed });
    assert.match(masked.encoding, /^GZIP_2/);
    assert.equal(masked.png, (await readVolume({ name: 'raw.fits', data: plain })).png);
    const preview = createCanvas(4, 4).getContext('2d');
    preview.drawImage(await loadImage(Buffer.from(masked.png, 'base64')), 0, 0);
    const pixels = preview.getImageData(0, 0, 4, 4).data;
    for (let index = 0; index < 16; index++) {
      const displayed = (3 - Math.floor(index / 4)) * 4 + (index % 4);
      assert.equal(pixels[displayed * 4 + 3], [1, 3, 6].includes(index) ? 0 : 255);
    }
  }
});
