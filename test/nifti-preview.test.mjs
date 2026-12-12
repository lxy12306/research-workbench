import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { gzipSync, inflateSync } from 'node:zlib';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { chromium } from 'playwright-core';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { createWorkbench } from '../server.mjs';

function niftiOne() {
  const bytes = Buffer.alloc(352 + 24 * 2);
  bytes.writeInt32LE(348, 0);
  [4, 2, 3, 2, 2, 1, 1, 1].forEach((value, index) => bytes.writeInt16LE(value, 40 + index * 2));
  bytes.writeInt16LE(4, 70);
  bytes.writeInt16LE(16, 72);
  [1, 1.25, 1.5, 2, 1].forEach((value, index) => bytes.writeFloatLE(value, 76 + index * 4));
  bytes.writeFloatLE(352, 108);
  bytes.writeFloatLE(2, 112);
  bytes.writeFloatLE(-1, 116);
  bytes[123] = 2;
  bytes.write('n+1\0', 344);
  for (let index = 0; index < 24; index++) bytes.writeInt16LE(index, 352 + index * 2);
  return bytes;
}

function niftiTwo() {
  const bytes = Buffer.alloc(544 + 8 * 8);
  bytes.writeInt32BE(540, 0);
  bytes.write('n+2\0\r\n\x1a\n', 4);
  bytes.writeInt16BE(1280, 12);
  bytes.writeInt16BE(64, 14);
  [3n, 2n, 2n, 2n, 1n, 1n, 1n, 1n].forEach((value, index) => bytes.writeBigInt64BE(value, 16 + index * 8));
  bytes.writeBigInt64BE(544n, 168);
  bytes.writeDoubleBE(1, 176);
  bytes.writeInt32BE(2, 348);
  [2, 0, 0, 10, 0, 2, 0, 12, 0, 0, 2, 14].forEach((value, index) => bytes.writeDoubleBE(value, 400 + index * 8));
  for (let index = 0; index < 8; index++) bytes.writeBigUInt64BE(9007199254740992n + BigInt(index), 544 + index * 8);
  return bytes;
}

test('NIfTI-1 and NIfTI-2 show exact scaled or 64-bit samples from inline and paired images',
  { timeout: 50_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const directory = await mkdtemp(join(temporary, 'yanlu-nifti-test-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === temporary && basename(path).startsWith('yanlu-nifti-test-')) await rm(path, { recursive: true, force: true });
    });
    const origin = await app.listen(0);
    const files = origin + '/api/projects/research/files';
    async function upload(name, data, folder = '') {
      const response = await fetch(files + '?' + new URLSearchParams({ name, folder }), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: data,
      });
      assert.equal(response.status, 201);
      const path = files + '/' + (await response.json()).id;
      assert.deepEqual(Buffer.from(await fetch(path).then(res => res.arrayBuffer())), data);
      return path;
    }
    async function view(path, query = '', status = 200) {
      const result = await fetch(path + '/nifti' + query);
      assert.equal(result.status, status, await result.clone().text());
      return result.text();
    }
    const scaled = await upload('volume.nii', niftiOne());
    const page = await view(scaled, '?plane=xz&slice=1&frame=1');
    assert.match(page, /NIfTI-1 · 2 × 3 × 2 × 2 · int16/);
    assert.match(page, /体素间距 1.25 × 1.5 × 2 mm/);
    assert.match(page, /<td>27<\/td><td>29<\/td>/);
    assert.match(page, /<td>39<\/td><td>41<\/td>/);
    assert.match(page, /data:image\/png;base64,/);
    await view(scaled, '?orientation=ras', 400);

    const qformBytes = niftiOne();
    qformBytes.writeInt16LE(1, 252);
    qformBytes.writeFloatLE(-1, 76);
    qformBytes.writeFloatLE(Math.SQRT1_2, 264);
    [12, -7, 3].forEach((value, index) => qformBytes.writeFloatLE(value, 268 + index * 4));
    const qformVolume = await upload('scanner-space.nii', qformBytes);
    const qformView = await view(qformVolume, '?orientation=ras&plane=xy&slice=0');
    assert.match(qformView, /NIfTI-1 · 3 × 2 × 2 × 2 · int16/);
    assert.match(qformView, /体素间距 1\.5 × 1\.25 × 2 mm/);
    assert.match(qformView, /解剖坐标变换 qform/);
    assert.match(qformView, /<td>19<\/td><td>15<\/td><td>11<\/td>/);
    assert.match(qformView, /<td>21<\/td><td>17<\/td><td>13<\/td>/);

    const sformBytes = Buffer.from(qformBytes);
    sformBytes.writeInt16LE(2, 254);
    [0, 0, 2, 10, -1.25, 0, 0, 20, 0, 1.5, 0, 30]
      .forEach((value, index) => sformBytes.writeFloatLE(value, 280 + index * 4));
    const sformVolume = await upload('aligned-space.nii', sformBytes);
    const sformView = await view(sformVolume, '?orientation=ras&plane=xz&slice=0&frame=1');
    assert.match(sformView, /NIfTI-1 · 2 × 2 × 3 × 2 · int16/);
    assert.match(sformView, /解剖坐标变换 sform/);
    assert.match(sformView, /体素间距 2 × 1\.25 × 1\.5 mm/);
    assert.match(sformView, /<td>25<\/td><td>37<\/td>/);
    assert.match(sformView, /<td>33<\/td><td>45<\/td>/);
    const oblique = Buffer.from(sformBytes);
    [1, 0.5, 0, 10, 0, 1, 0, 20, 0, 0, 2, 30]
      .forEach((value, index) => oblique.writeFloatLE(value, 280 + index * 4));
    const obliqueVolume = await upload('oblique-space.nii', oblique);
    const reoriented = await view(obliqueVolume, '?orientation=ras&plane=xy&slice=0&frame=1');
    assert.match(reoriented, /NIfTI-1 · 4 × 4 × 2 × 2 · int16/);
    assert.match(reoriented, /最近邻重采样/);
    assert.match(reoriented, /<td>23<\/td><td>25<\/td><td>—<\/td><td>—<\/td>/);
    assert.match(reoriented, /<td>—<\/td><td>—<\/td><td>31<\/td><td>33<\/td>/);
    const png = await loadImage(Buffer.from(/data:image\/png;base64,([^"]+)/.exec(reoriented)[1], 'base64'));
    const canvas = createCanvas(png.width, png.height);
    const context = canvas.getContext('2d');
    context.drawImage(png, 0, 0);
    assert.equal(context.getImageData(0, 0, 1, 1).data[3], 255);
    assert.equal(context.getImageData(2, 0, 1, 1).data[3], 0);
    const singular = Buffer.from(oblique);
    singular.writeFloatLE(0, 280 + 10 * 4);
    const singularVolume = await upload('singular-space.nii', singular);
    assert.doesNotMatch(await view(singularVolume), /显示坐标系/);
    assert.match(await view(singularVolume, '?orientation=ras', 400), /没有可用于 RAS\+ 的有效空间变换/);
    await view(sformVolume, '?orientation=unknown', 400);

    const exact = await upload('precise.nii.gz', gzipSync(niftiTwo()));
    const big = await view(exact, '?plane=yz&slice=1');
    assert.match(big, /NIfTI-2/);
    assert.match(big, /大端/);
    assert.match(big, /2 0 0 10/);
    assert.match(big, /<td>9007199254740993<\/td><td>9007199254740995<\/td>/);
    assert.match(big, /<td>9007199254740997<\/td><td>9007199254740999<\/td>/);
    assert.match(await view(exact, '?orientation=ras&plane=yz&slice=1'), /<td>9007199254740997<\/td><td>9007199254740999<\/td>/);
  const integerScale = niftiTwo();
  integerScale.writeDoubleBE(2, 176);
  const doubled = await upload('scaled-integers.nii.gz', gzipSync(integerScale));
  assert.match(await view(doubled, '?slice=0'), /<td>18014398509481984<\/td><td>18014398509481986<\/td>/);
  const fractionalScale = niftiTwo();
  fractionalScale.writeDoubleBE(0.5, 176);
  fractionalScale.writeDoubleBE(0.25, 184);
  const fractional = await upload('fractional.nii.gz', gzipSync(fractionalScale));
  assert.match(await view(fractional, '?slice=0'), /<td>4503599627370496.25<\/td><td>4503599627370496.75<\/td>/);
  const rgbHeader = niftiOne().subarray(0, 352);
  [3, 2, 1, 1].forEach((value, index) => rgbHeader.writeInt16LE(value, 40 + index * 2));
  rgbHeader.writeInt16LE(128, 70);
  rgbHeader.writeInt16LE(24, 72);
  const rgb = await upload('colours.nii', Buffer.concat([rgbHeader, Buffer.from([255, 0, 0, 0, 0, 255])]));
  const colorPlane = await view(rgb);
  assert.match(colorPlane, /RGB24/);
  assert.match(colorPlane, /<td>255, 0, 0<\/td><td>0, 0, 255<\/td>/);
    const texture = html => JSON.parse(/<template id="volume-data">([^<]+)<\/template>/.exec(html)[1]);
    const colorTexture = texture(await view(rgb, '?view=volume'));
    assert.deepEqual(colorTexture.dimensions, [2, 1, 1]);
    assert.equal(colorTexture.color, true);
    assert.deepEqual([...inflateSync(Buffer.from(colorTexture.preview, 'base64'))],
      [255, 0, 0, 255, 0, 0, 255, 255]);
    const axisTexture = texture(await view(qformVolume, '?view=volume&orientation=ras&frame=1'));
    assert.deepEqual(axisTexture.dimensions, [3, 2, 2]);
    assert.equal(axisTexture.color, false);
    assert.equal(axisTexture.extent[0], 1);
    assert.equal(inflateSync(Buffer.from(axisTexture.preview, 'base64')).byteLength, 24);
    const skewTexture = texture(await view(obliqueVolume, '?view=volume&orientation=ras&frame=1'));
    assert.ok(inflateSync(Buffer.from(skewTexture.preview, 'base64')).some((value, index) => index % 2 && value === 0));
    await view(rgb, '?view=unknown', 400);
    await view(exact, '?plane=yz&slice=2', 400);
    await view(exact, '?plane=invalid', 400);
    await view(scaled, '?frame=2', 400);
    const truncated = await upload('bad.nii.gz', gzipSync(niftiTwo().subarray(0, -8)));
    await view(truncated, '', 400);

    const one = niftiOne();
    const oneHeader = one.subarray(0, 348);
    oneHeader.write('ni1\0', 344);
    oneHeader.writeFloatLE(16, 108);
    const padding = Buffer.alloc(16);
    padding.set([0x1f, 0x8b]);
    await upload('配对.img.gz', gzipSync(Buffer.alloc(64)), '病例');
    const oneImage = await upload('配对.IMG', Buffer.concat([padding, one.subarray(352)]), '病例');
    const onePair = await upload('配对.hdr', oneHeader, '病例');
    assert.match(await view(onePair, '?plane=xz&slice=1&frame=1'), /<td>27<\/td><td>29<\/td>/);
    assert.match(await view(oneImage, '?plane=xz&slice=1&frame=1'), /<td>39<\/td><td>41<\/td>/);

    const caseHeader = await upload('CASE.HDR', oneHeader);
    const caseImage = await upload('case.img', Buffer.concat([padding, one.subarray(352)]));
    assert.match(await view(caseHeader, '?plane=xz&slice=1&frame=1'), /<td>27<\/td><td>29<\/td>/);
    assert.match(await view(caseImage, '?plane=xz&slice=1&frame=1'), /<td>39<\/td><td>41<\/td>/);
    await upload('Case.img.gz', gzipSync(Buffer.alloc(64)));
    assert.match(await view(caseHeader, '', 400), /多个同名 NIfTI 配对文件/);
    await upload('CASE.IMG', Buffer.concat([padding, one.subarray(352)]));
    assert.match(await view(caseHeader, '?plane=xz&slice=1&frame=1'), /<td>27<\/td><td>29<\/td>/);

    const two = niftiTwo();
    const twoHeader = two.subarray(0, 540);
    twoHeader.write('ni2\0\r\n\x1a\n', 4);
    twoHeader.writeBigInt64BE(0n, 168);
    const twoPair = await upload('gzip-pair.hdr.gz', gzipSync(twoHeader));
    const twoImage = await upload('gzip-pair.img.gz', gzipSync(two.subarray(544)));
    assert.match(await view(twoPair, '?plane=yz&slice=1'), /<td>9007199254740997<\/td><td>9007199254740999<\/td>/);
    assert.match(await view(twoImage, '?slice=0'), /<td>9007199254740992<\/td><td>9007199254740993<\/td>/);

    const wrongFolder = await upload('gzip-pair.hdr.gz', gzipSync(twoHeader), 'other');
    assert.match(await view(wrongFolder, '', 400), /同一目录中缺少同名 NIfTI 图像/);
    const orphan = await upload('orphan.img', two.subarray(544));
    assert.match(await view(orphan, '', 400), /同一目录中缺少同名 NIfTI 文件头/);
    const inline = await upload('inline.hdr', niftiOne());
    const unrelatedImage = await upload('inline.img', one.subarray(352));
    assert.match(await view(inline, '?plane=xz&slice=1&frame=1'), /<td>27<\/td><td>29<\/td>/);
    assert.match(await view(unrelatedImage, '', 400), /未声明分离图像/);
    const badSignature = niftiTwo();
    badSignature[9] = 0;
    assert.match(await view(await upload('signature.nii', badSignature), '', 400), /NIfTI-2 文件头/);

    const executablePath = installedChromium(process.env);
    if (!executablePath) return;
    browser = await chromium.launch({ executablePath, chromiumSandbox: true });
    const browserPage = await browser.newPage();
    browserPage.setDefaultTimeout(9_000);
    await browserPage.goto(origin);
    await browserPage.getByRole('button', { name: 'volume.nii', exact: true }).click();
    const preview = browserPage.frameLocator('#preview-media');
    await preview.getByRole('link', { name: 'XZ' }).click();
    await preview.getByRole('navigation', { name: '体素切面' }).locator('strong').getByText('XZ', { exact: true }).waitFor();
    await preview.getByRole('link', { name: '下一帧' }).click();
    await preview.getByText('数据帧 2 / 2').waitFor();
    await preview.getByText('切片左上角数值').click();
    await preview.getByRole('cell', { name: '39', exact: true }).waitFor();
    assert.equal(await preview.getByRole('img', { name: 'NIfTI 数据切片' }).evaluate(async image => {
      await image.decode();
      return image.naturalHeight;
    }), 2);
    await browserPage.locator('#preview-dialog').getByRole('button', { name: '关闭', exact: true }).click();
    await browserPage.getByRole('button', { name: 'gzip-pair.img.gz', exact: true }).click();
    await preview.getByText('NIfTI-2 · 2 × 2 × 2 · uint64', { exact: true }).waitFor();
    await preview.getByText('切片左上角数值').click();
    await preview.getByRole('cell', { name: '9007199254740999', exact: true }).waitFor();
    await browserPage.locator('#preview-dialog').getByRole('button', { name: '关闭', exact: true }).click();
    await browserPage.getByRole('button', { name: 'scanner-space.nii', exact: true }).click();
    await preview.getByRole('link', { name: '解剖坐标 RAS+' }).click();
    await preview.getByRole('link', { name: '冠状面' }).click();
    await preview.getByText('从左到右 L → R，从上到下 I → S').waitFor();
    await preview.getByRole('link', { name: '下一帧' }).click();
    await preview.getByText('数据帧 2 / 2').waitFor();
    await preview.getByRole('link', { name: '体素坐标' }).click();
    await preview.getByRole('navigation', { name: '体素切面' }).locator('strong').getByText('XZ', { exact: true }).waitFor();
    await preview.getByText('数据帧 2 / 2').waitFor();
    await preview.getByRole('link', { name: '三维体视图' }).click();
    await preview.locator('#volume-status').waitFor({ state: 'hidden' });
    const viewport = preview.locator('#volume-stage canvas');
    async function hasBrightVoxel(bytes) {
      const rendered = await loadImage(bytes);
      const sampled = createCanvas(rendered.width, rendered.height).getContext('2d');
      sampled.drawImage(rendered, 0, 0);
      const pixels = sampled.getImageData(10, 10, rendered.width - 20, rendered.height - 20).data;
      return pixels.some((value, index) => index % 4 === 0 && value > 120);
    }
    const projected = await viewport.screenshot();
    assert.ok(await hasBrightVoxel(projected));
    await viewport.press('ArrowLeft');
    await preview.getByLabel('渲染', { exact: true }).selectOption('1');
    const transparent = await viewport.screenshot();
    assert.notDeepEqual(transparent, projected);
    await preview.getByRole('button', { name: '重置视角' }).click();
    await preview.getByLabel('渲染', { exact: true }).selectOption('0');
    await preview.getByLabel('裁剪方向', { exact: true }).selectOption('0');
    const cut = preview.getByLabel('裁剪位置', { exact: true });
    await cut.press('End');
    assert.equal(await cut.inputValue(), '1');
    const painted = () => viewport.evaluate(() => new Promise(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    await painted();
    assert.equal(await hasBrightVoxel(await viewport.screenshot()), false);
    await preview.getByLabel('反向裁剪').check();
    await painted();
    assert.equal(await hasBrightVoxel(await viewport.screenshot()), true);
    await preview.getByRole('link', { name: '切片', exact: true }).click();
    await preview.getByText('数据帧 2 / 2').waitFor();
    await preview.getByRole('navigation', { name: '体素切面' }).locator('strong').getByText('XZ', { exact: true }).waitFor();
  });
