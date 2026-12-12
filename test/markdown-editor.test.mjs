import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { createWorkbench } from '../server.mjs';

const browserPath = installedChromium(process.env);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==', 'base64');

test('Markdown editor previews unsaved content and preserves versions on concurrent writes', { timeout: 28_000, skip: !browserPath }, async t => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-markdown-editor-'));
  const app = createWorkbench({ directory, env: {} });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const path = await realpath(directory);
    if (dirname(path) === temp && basename(path).startsWith('yanlu-markdown-editor-')) await rm(path, { recursive: true, force: true });
  });
  const origin = await app.listen(0);
  const project = origin + '/api/projects/research';
  async function upload(name, body, expected) {
    const query = new URLSearchParams({ name, folder: 'Drafts' });
    if (expected) query.set('expected', expected);
    const response = await fetch(project + '/files?' + query, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
    });
    assert.equal(response.status, 201);
    return response.json();
  }
  await upload('plot.png', png);
  const originalBytes = '\ufeff# 文稿\r\n\r\n初稿\r\n';
  const original = await upload('稿件.md', originalBytes);
  browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(9000);
  await page.goto(origin);
  await page.getByRole('button', { name: 'Drafts/稿件.md', exact: true }).click();
  await page.getByRole('button', { name: '编辑 Markdown' }).click();
  const field = page.getByRole('textbox', { name: 'Markdown 源稿' });
  assert.equal(await field.inputValue(), '# 文稿\n\n初稿\n');
  const edited = '# 预览\n\n记录\n\n![截图](plot.png)\n\n<script>alert("inert")</script>\n';
  await field.fill(edited);
  await field.evaluate(element => {
    const start = element.value.indexOf('记录');
    element.setSelectionRange(start, start + 2);
  });
  await page.getByRole('button', { name: '粗体' }).click();
  const preview = page.frameLocator('#markdown-editor-preview');
  await preview.getByRole('heading', { name: '预览' }).waitFor();
  assert.equal(await preview.locator('strong').textContent(), '记录');
  const image = preview.getByRole('img', { name: '截图' });
  assert.equal(await image.evaluate(async element => { await element.decode(); return element.naturalWidth; }), 2);
  assert.equal(await preview.locator('script').count(), 0);
  assert.deepEqual(Buffer.from(await fetch(project + '/files/' + original.id).then(response => response.arrayBuffer())), Buffer.from(originalBytes));
  const waitForSave = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).searchParams.has('expected'));
  await page.getByRole('button', { name: '保存新版本' }).click();
  const savedResponse = await waitForSave;
  assert.equal(savedResponse.status(), 201);
  const saved = await savedResponse.json();
  assert.equal(saved.previous, original.id);
  assert.equal(saved.folder, 'Drafts');
  const stored = Buffer.from(await fetch(project + '/files/' + saved.id).then(response => response.arrayBuffer()));
  assert.deepEqual(stored, Buffer.from('\ufeff' + edited.replace('记录', '**记录**').replaceAll('\n', '\r\n')));
  await page.frameLocator('#preview-media').getByRole('heading', { name: '预览' }).waitFor();
  await page.getByRole('button', { name: '编辑 Markdown' }).click();
  await field.fill('# 尚未保存');
  const concurrent = await upload('稿件.md', '# 另一客户端', saved.id);
  const waitForConflict = page.waitForResponse(response => response.status() === 409);
  await page.getByRole('button', { name: '保存新版本' }).click();
  await waitForConflict;
  await page.locator('#markdown-editor-status').getByText('项目文件已更新，请重新同步。').waitFor();
  assert.equal(await field.inputValue(), '# 尚未保存');
  assert.equal(await fetch(project + '/files/' + concurrent.id).then(response => response.text()), '# 另一客户端');
});
