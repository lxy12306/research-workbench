import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { createWorkbench } from '../server.mjs';

const executablePath = installedChromium(process.env);

test('file download controls keep the selected version when the same name has several revisions',
  { skip: !executablePath, timeout: 20_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const directory = await mkdtemp(join(temporary, 'yanlu-file-drag-test-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === temporary && basename(path).startsWith('yanlu-file-drag-test-')) {
        await rm(path, { recursive: true, force: true });
      }
    });
    const name = '各组结果 (原始).txt';
    const data = 'original data, without any local sync';
    const origin = await app.listen(0);
    const files = origin + '/api/projects/research/files';
    const revisions = [];
    for (const body of [data, 'new revision with the same file name']) {
      const upload = await fetch(files + '?' + new URLSearchParams({ name }), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
      });
      assert.equal(upload.status, 201);
      const { id } = await upload.json();
      revisions.push({ url: files + '/' + id, body });
    }
    browser = await chromium.launch({ executablePath, chromiumSandbox: true });
    const page = await browser.newPage();
    await page.goto(origin);
    const dragDetails = link => link.evaluate(link => {
      const transfer = new DataTransfer();
      link.dispatchEvent(new DragEvent('dragstart', { dataTransfer: transfer, bubbles: true }));
      return { draggable: link.draggable, metadata: transfer.getData('DownloadURL') };
    });
    for (const { url, body } of revisions) {
      const expected = { draggable: true, metadata: 'application/octet-stream:' + name + ':' + url };
      const row = page.locator('.file-row').filter({ has: page.locator('a[href="' + new URL(url).pathname + '"]') });
      const link = row.getByRole('link', { name: '下载 ' + name, exact: true });
      assert.deepEqual(await dragDetails(link), expected);
      await row.getByRole('button', { name, exact: true }).click();
      assert.deepEqual(await dragDetails(page.getByRole('link', { name: '下载原文件' })), expected);
      assert.equal(await fetch(url).then(response => response.text()), body);
      await page.locator('#preview-dialog').getByRole('button', { name: '关闭', exact: true }).click();
    }
  });
