import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { gzipSync, inflateSync } from 'node:zlib';
import { chromium } from 'playwright-core';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { createWorkbench } from '../server.mjs';

function nrrd(fields, payload, newline = '\n') {
  const header = ['NRRD0005', '# inline data', 'subject:=case', ...fields, '', ''].join(newline);
  return Buffer.concat([Buffer.from(header), Buffer.from(payload)]);
}

test('NRRD previews embedded and linked data with exact values and voxel navigation', { timeout: 40_000 }, async t => {
  const temporary = await realpath(tmpdir());
  const directory = await mkdtemp(join(temporary, 'yanlu-nrrd-test-'));
  const app = createWorkbench({ directory, env: {} });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const path = await realpath(directory);
    if (dirname(path) === temporary && basename(path).startsWith('yanlu-nrrd-test-')) await rm(path, { recursive: true, force: true });
  });
  const origin = await app.listen(0);
  const files = origin + '/api/projects/research/files';
  async function upload(name, data, folder = '', location = files) {
    const response = await fetch(location + '?' + new URLSearchParams({ name, folder }), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: data,
    });
    assert.equal(response.status, 201, await response.clone().text());
    const path = location + '/' + (await response.json()).id;
    assert.deepEqual(Buffer.from(await fetch(path).then(res => res.arrayBuffer())), data);
    return path;
  }
  async function view(path, query = '', status = 200) {
    const result = await fetch(path + '/nrrd' + query);
    assert.equal(result.status, status, await result.clone().text());
    return result.text();
  }

  const rawBytes = Buffer.alloc(16 * 2);
  for (let index = 0; index < 16; index++) rawBytes.writeInt16BE(index - 7, index * 2);
  const rawFields = ['type: short', 'dimension: 4', 'sizes: 2 2 2 2', 'encoding: raw', 'endian: big',
    'space: left-posterior-superior', 'space directions: (1,0,0) (0,2,0) (0,0,3) none'];
  const raw = await upload('scan.NRRD', nrrd(rawFields, rawBytes, '\r\n'));
  const section = await view(raw, '?plane=yz&slice=1&frame=1');
  assert.match(section, /NRRD-5 · 2 × 2 × 2 × 2 · int16/);
  assert.match(section, /体素间距 1 × 2 × 3/);
  assert.match(section, /坐标空间 left-posterior-superior/);
  assert.match(section, /字节序 大端/);
  assert.match(section, /<td>2<\/td><td>4<\/td>/);
  assert.match(section, /<td>6<\/td><td>8<\/td>/);
  assert.match(section, /data:image\/png;base64,/);
  const render = await view(raw, '?view=volume&frame=1');
  const volume = JSON.parse(/<template id="volume-data">([^<]+)<\/template>/.exec(render)[1]);
  assert.deepEqual(volume.dimensions, [2, 2, 2]);
  assert.deepEqual(volume.extent, [1 / 3, 2 / 3, 1]);
  assert.equal(volume.color, false);
  assert.deepEqual([...inflateSync(Buffer.from(volume.preview, 'base64'))],
    [0, 255, 36, 255, 73, 255, 109, 255, 146, 255, 182, 255, 219, 255, 255, 255]);
  for (const direction of ['(1,1,0)', '(0,0,0)']) {
    const invalid = await upload('degenerate-' + direction + '.nrrd',
      nrrd([...rawFields.slice(0, -1), 'space directions: (1,0,0) (0,2,0) ' + direction + ' none'], rawBytes));
    assert.doesNotMatch(await view(invalid), /三维体视图/);
    assert.match(await view(invalid, '?view=volume', 400), /没有有效的三维空间几何/);
  }

  const exactBytes = Buffer.alloc(32);
  for (let index = 0; index < 4; index++) exactBytes.writeBigUInt64LE(9007199254740992n + BigInt(index), index * 8);
  const exact = await upload('exact.nrrd', nrrd(['type: uint64_t', 'dimension: 2', 'sizes: 2 2', 'encoding: gz',
    'endian: little'], gzipSync(exactBytes)));
  const big = await view(exact);
  assert.match(big, /字节序 小端/);
  assert.match(big, /<td>9007199254740992<\/td><td>9007199254740993<\/td>/);
  assert.match(big, /<td>9007199254740994<\/td><td>9007199254740995<\/td>/);

  // These payloads were compressed with Python's standard bz2 module.
  const bzipBytes = Buffer.from('QlpoOTFBWSZTWUhhlIYAABNQAH+AQAAgADEGTECREehoDAVX78zZiTGwlJcLuSKcKEgkMMpDAA==', 'base64');
  const bzipFields = ['type: uint64_t', 'dimension: 3', 'sizes: 2 2 2', 'encoding: bzip2', 'endian: big'];
  const bzip = await upload('compressed.nrrd', nrrd(bzipFields, bzipBytes));
  const bzipSlice = await view(bzip, '?slice=1');
  assert.match(bzipSlice, /字节序 大端/);
  assert.match(bzipSlice, /<td>9007199254740996<\/td><td>9007199254740997<\/td>/);
  assert.match(bzipSlice, /<td>9007199254740998<\/td><td>9007199254740999<\/td>/);
  const bzipVolume = JSON.parse(/<template id="volume-data">([^<]+)<\/template>/.exec(await view(bzip, '?view=volume'))[1]);
  assert.deepEqual(bzipVolume.dimensions, [2, 2, 2]);
  assert.deepEqual([...inflateSync(Buffer.from(bzipVolume.preview, 'base64'))],
    [0, 255, 36, 255, 73, 255, 109, 255, 146, 255, 182, 255, 219, 255, 255, 255]);
  const truncated = await upload('truncated-bzip.nrrd', nrrd(bzipFields, bzipBytes.subarray(0, -1)));
  assert.match(await view(truncated, '', 400), /bzip2 数据损坏/);
  const oversized = await upload('oversized-bzip.nrrd', nrrd(['type: uint8', 'dimension: 1', 'sizes: 1', 'encoding: bz2'],
    Buffer.from('QlpoOTFBWSZTWddx6esAAIDAAMAAAAggADCAKRoBpAOLuSKcKEhruPT1gA==', 'base64')));
  assert.match(await view(oversized, '', 400), /展开后超过预览大小/);

  const rgb = await upload('rgb.nrrd', nrrd(['type: uchar', 'dimension: 3', 'sizes: 3 2 1', 'encoding: hex',
    'kinds: RGB-color domain domain', 'spacings: nan 0.25 0.5'], 'ff0000\n 0000ff'));
  const color = await view(rgb);
  assert.match(color, /RGB24/);
  assert.match(color, /体素间距 0\.25 × 0\.5/);
  assert.match(color, /<td>255, 0, 0<\/td><td>0, 0, 255<\/td>/);
  const rgba = await upload('planar-color.nrrd', nrrd(['type: uint8', 'dimension: 4', 'sizes: 2 4 1 2', 'encoding: raw',
    'kinds: domain RGBA-color domain time', 'spacings: 0.5 nan 1 2'],
  Buffer.from([255, 0, 0, 255, 0, 0, 255, 128, 0, 0, 0, 255, 255, 255, 128, 255])));
  const planar = await view(rgba, '?slice=1');
  assert.match(planar, /2 × 1 × 2 · RGBA32/);
  assert.match(planar, /体素间距 0\.5 × 1 × 2/);
  assert.match(planar, /<td>0, 0, 255, 128<\/td><td>0, 255, 255, 255<\/td>/);
  assert.doesNotMatch(planar, /三维体视图/);
  await view(rgba, '?view=volume', 400);
  const ascii = await upload('text.nrrd', nrrd(['type: double', 'dimension: 1', 'sizes: 4', 'encoding: text',
    'space: <script>test</script>'], '-.25 1.2e3 -inf NaN\n'));
  const text = await view(ascii);
  assert.match(text, /<td>-0\.25<\/td><td>1200<\/td><td>-Infinity<\/td><td>NaN<\/td>/);
  assert.match(text, /&lt;script&gt;test&lt;\/script&gt;/);
  await view(raw, '?plane=invalid', 400);
  await view(raw, '?frame=2', 400);
  await view(raw, '?plane=xz&slice=2', 400);
  const detached = await upload('detached.nrrd', nrrd([...rawFields, 'data file: data.raw'], ''));
  assert.match(await view(detached, '', 400), /缺少 NRRD 数据文件 data\.raw/);
  const short = await upload('short.nrrd', nrrd(rawFields, rawBytes.subarray(0, -1)));
  assert.match(await view(short, '', 400), /数据长度/);
  const overflow = await upload('out-of-range.nrrd', nrrd(['type: uint8_t', 'dimension: 1', 'sizes: 1', 'encoding: ascii'], '256'));
  assert.match(await view(overflow, '', 400), /整数超出/);

  const singleData = Buffer.concat([Buffer.from('scanner note\r\nxy'), rawBytes, Buffer.from('trailing bytes')]);
  await upload('体 积.raw', singleData, '病历/体素');
  const single = await upload('体积.nhdr', Buffer.from(['NRRD0005', ...rawFields, 'lineskip: 1', 'byteskip: 2',
    'datafile: ../体素/体 积.raw'].join('\r\n')), '病历/头文件');
  assert.match(await view(single, '?plane=yz&slice=1&frame=1'), /<td>2<\/td><td>4<\/td>/);

  const numberedHeader = ['NRRD0005', 'type: uint8', 'dimension: 3', 'sizes: 2 1 2', 'encoding: gz', 'line skip: 1',
    'byte skip: 2', 'data file: 切片/片-%03d.gz 2 -1 -3', ''].join('\n');
  const positive = (prefix, values) => Buffer.concat([Buffer.from(prefix + '\n'), gzipSync(Buffer.from([0, 0, ...values, 255]))]);
  await upload('片-002.gz', positive('prefix', [3, 5]), '切片');
  await upload('片--01.gz', positive('prefix', [30, 50]), '切片');
  const numbered = await upload('编号.nhdr', Buffer.from(numberedHeader));
  assert.match(await view(numbered, '?slice=1'), /<td>30<\/td><td>50<\/td>/);

  await upload('piece-%-' + '0'.repeat(103) + '2.raw', Buffer.from([1, 2]), 'numbered');
  await upload('piece-%--' + '0'.repeat(102) + '1.raw', Buffer.from([8, 9]), 'numbered');
  const wideNumbered = await upload('wide-numbered.nhdr', Buffer.from([
    'NRRD0005', 'type: uint8', 'dimension: 3', 'sizes: 2 1 2', 'encoding: raw',
    'data file: numbered/piece-%%-%0104d.raw 2 -1 -3', '',
  ].join('\n')));
  assert.match(await view(wideNumbered, '?slice=0'), /<td>1<\/td><td>2<\/td>/);
  assert.match(await view(wideNumbered, '?slice=1'), /<td>8<\/td><td>9<\/td>/);

  const bzipSlab = bytes => Buffer.concat([Buffer.from('prefix\n'), Buffer.from(bytes, 'base64')]);
  await upload('part-01.bz2', bzipSlab('QlpoOTFBWSZTWV3VFjwAAABAAEoAIAAhmBmEzC7kinChILuqLHhCWmg5MUFZJlNZBMHiSAAAAIAAgAGgACEAgrF3JFOFCQBMHiSA'), 'compressed');
  await upload('part-02.bz2', bzipSlab('QlpoOTFBWSZTWXxDT80AAABoAMAAAAEQAAAGIAAhg0GaDRUOLuSKcKEg+Iafmg=='), 'compressed');
  const bzipLinked = await upload('compressed-parts.nhdr', Buffer.from([
    'NRRD0005', 'type: uint8', 'dimension: 3', 'sizes: 2 1 2', 'encoding: bz2', 'line skip: 1',
    'byte skip: 2', 'data file: compressed/part-%02d.bz2 1 2 1', '',
  ].join('\n')));
  assert.match(await view(bzipLinked, '?slice=0'), /<td>3<\/td><td>5<\/td>/);
  assert.match(await view(bzipLinked, '?slice=1'), /<td>30<\/td><td>50<\/td>/);

  await upload('part A.bin', Buffer.concat([Buffer.from('extra'), Buffer.from([15, 16, 17, 18])]));
  await upload('part B.bin', Buffer.concat([Buffer.from('different length'), Buffer.from([21, 22, 23, 24])]));
  const listFields = ['NRRD0005', 'type: uchar', 'dimension: 3', 'sizes: 2 1 4', 'encoding: raw',
    'line skip: 10', 'byte skip: -1', 'data file: LIST 3'];
  const list = await upload('slabs.nhdr', Buffer.from([...listFields, 'part A.bin', 'part B.bin'].join('\n')));
  assert.match(await view(list, '?slice=3'), /<td>23<\/td><td>24<\/td>/);

  const mismatch = await upload('invalid-list.nhdr', Buffer.from([...listFields, 'part A.bin', 'part B.bin', 'part B.bin'].join('\n')));
  assert.match(await view(mismatch, '', 400), /文件数与维度不符/);
  const outside = await upload('outside.nhdr', Buffer.from(['NRRD0005', ...rawFields, 'data file: ../other.raw'].join('\n')));
  assert.match(await view(outside, '', 400), /路径超出当前项目/);
  const absolute = await upload('absolute.nhdr', Buffer.from(['NRRD0005', ...rawFields, 'data file: C:\\private\\image.raw'].join('\n')));
  assert.match(await view(absolute, '', 400), /项目内的相对路径/);
  const foreign = await fetch(origin + '/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Other Project' }), });
  assert.equal(foreign.status, 201);
  await upload('data.raw', rawBytes, '', origin + '/api/projects/' + (await foreign.json()).id + '/files');
  assert.match(await view(detached, '', 400), /缺少 NRRD 数据文件 data\.raw/);

  const executablePath = installedChromium(process.env);
  if (!executablePath) return;
  browser = await chromium.launch({ executablePath, chromiumSandbox: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(9_000);
  await page.goto(origin);
  await page.getByRole('button', { name: 'scan.NRRD', exact: true }).click();
  const preview = page.frameLocator('#preview-media');
  await preview.getByRole('link', { name: 'YZ' }).click();
  await preview.getByRole('navigation', { name: '体素切面' }).locator('strong').getByText('YZ', { exact: true }).waitFor();
  await preview.getByRole('link', { name: '下一帧' }).click();
  await preview.getByText('数据帧 2 / 2').waitFor();
  await preview.getByText('切片左上角数值').click();
  await preview.getByRole('cell', { name: '8', exact: true }).waitFor();
  assert.deepEqual(await preview.getByRole('img', { name: 'NRRD 数据切片' }).evaluate(async image => {
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    return [...context.getImageData(0, 0, 2, 2).data].filter((_value, index) => index % 4 === 0);
  }), [0, 85, 170, 255]);
  const previousFrame = await page.locator('#preview-media').elementHandle();
  await page.locator('#preview-dialog').getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('button', { name: '编号.nhdr', exact: true }).click();
  await preview.getByText('NRRD-5 · 2 × 1 × 2 · uint8', { exact: true }).waitFor();
  assert.equal(await previousFrame.evaluate(frame => frame.isConnected), false);
  await preview.getByRole('link', { name: '上一层' }).click();
  await preview.getByText('图层 1 / 2', { exact: true }).waitFor();
  await preview.getByRole('link', { name: '下一层' }).click();
  await preview.getByText('图层 2 / 2', { exact: true }).waitFor();
  await preview.getByText('切片左上角数值').click();
  assert.deepEqual(await preview.locator('tbody td').allTextContents(), ['30', '50']);
});
