import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { createWorkbench } from '../server.mjs';

const executablePath = installedChromium(process.env);

test('Chromium remembers a selected download folder, protects collisions across tabs and restores browser downloads',
  { skip: !executablePath, timeout: 55_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const directory = await mkdtemp(join(temporary, 'yanlu-download-folder-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === temporary && basename(path).startsWith('yanlu-download-folder-')) await rm(path, { recursive: true, force: true });
    });
    const origin = await app.listen(0);
    const file = '实验结果 (原始).txt';
    const bytes = Buffer.from('sample bytes\x00data');
    const uploaded = await fetch(origin + '/api/projects/research/files?' + new URLSearchParams({ name: file }), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes,
    });
    assert.equal(uploaded.status, 201);
    browser = await chromium.launch({ executablePath, chromiumSandbox: true });
    const context = await browser.newContext({ acceptDownloads: true });
    context.setDefaultTimeout(12_000);
    await context.addInitScript(() => {
      window.showDirectoryPicker = async () => {
        const root = await navigator.storage.getDirectory();
        return root.getDirectoryHandle('测试下载', { create: true });
      };
    });
    const page = await context.newPage();
    await page.goto(origin);
    const second = await context.newPage();
    await second.goto(origin);
    await page.evaluate(async name => {
      const root = await navigator.storage.getDirectory();
      const target = await root.getDirectoryHandle('测试下载', { create: true });
      const retained = await target.getFileHandle(name, { create: true });
      const writer = await retained.createWritable();
      await writer.write('already existed');
      await writer.close();
    }, file);
    await page.getByRole('button', { name: '下载位置', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '下载位置', exact: true });
    await dialog.getByRole('button', { name: '选择保存目录' }).click();
    await dialog.getByText('测试下载', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await second.getByRole('button', { name: '下载位置', exact: true }).click();
    const secondDialog = second.getByRole('dialog', { name: '下载位置', exact: true });
    await secondDialog.getByText('测试下载', { exact: true }).waitFor();
    await secondDialog.getByRole('button', { name: '关闭', exact: true }).click();
    await page.reload();
    const prepare = async browserPage => {
      await browserPage.getByRole('button', { name: file, exact: true }).click();
      return browserPage.getByRole('link', { name: '下载原文件', exact: true });
    };
    const [firstDownload, secondDownload] = await Promise.all([prepare(page), prepare(second)]);
    await Promise.all([firstDownload.click(), secondDownload.click()]);
    const duplicate = index => `实验结果 (原始) (${index}).txt`;
    const saved = Object.fromEntries([[file, 'already existed'], [duplicate(2), bytes.toString()], [duplicate(3), bytes.toString()]]);
    const verifyFiles = async expected => page.waitForFunction(async files => {
      const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('测试下载');
      const matched = await Promise.all(Object.entries(files).map(async ([name, wanted]) => {
        try {
          const handle = await folder.getFileHandle(name);
          return wanted !== null && await (await handle.getFile()).text() === wanted;
        }
        catch (error) {
          if (error.name === 'NotFoundError') return wanted === null;
          throw error;
        }
      }));
      return matched.every(Boolean);
    }, expected, { timeout: 12_000 });
    await verifyFiles(saved);
    await page.evaluate(() => {
      const original = FileSystemWritableFileStream.prototype.write;
      FileSystemWritableFileStream.prototype.write = function () {
        FileSystemWritableFileStream.prototype.write = original;
        throw new DOMException('模拟保存空间不足', 'QuotaExceededError');
      };
    });
    await firstDownload.click();
    await page.getByText('模拟保存空间不足', { exact: true }).waitFor();
    await verifyFiles({ ...saved, [duplicate(4)]: '' });
    await second.waitForFunction(async name => {
      const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('测试下载');
      const handle = await folder.getFileHandle(name);
      let output;
      try { output = await handle.createWritable({ mode: 'exclusive' }); }
      catch (error) {
        if (error.name === 'NoModificationAllowedError') return false;
        throw error;
      }
      await output.write('written by another editor');
      await output.close();
      return true;
    }, duplicate(4), { timeout: 12_000 });
    saved[duplicate(4)] = 'written by another editor';
    await firstDownload.click();
    await page.getByText(`已保存 ${duplicate(5)}`, { exact: true }).waitFor();
    saved[duplicate(5)] = bytes.toString();
    await verifyFiles({ ...saved, [duplicate(6)]: null });
    await page.locator('#preview-dialog').getByRole('button', { name: '关闭', exact: true }).click();
    await page.getByRole('button', { name: '下载位置', exact: true }).click();
    await dialog.getByRole('button', { name: '使用浏览器默认位置' }).click();
    await dialog.getByText('浏览器默认下载位置').waitFor();
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    const [otherDownload] = await Promise.all([second.waitForEvent('download'), second.getByRole('link', { name: '下载原文件' }).click()]);
    assert.deepEqual(await readFile(await otherDownload.path()), bytes);
    const usual = await prepare(page);
    const [browserDownload] = await Promise.all([page.waitForEvent('download'), usual.click()]);
    assert.equal(browserDownload.suggestedFilename(), file);
    assert.deepEqual(await readFile(await browserDownload.path()), bytes);
    await verifyFiles({ ...saved, [duplicate(6)]: null });
  });
