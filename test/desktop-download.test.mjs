import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { startDesktopDownload } from '../src/desktop/desktop-download-transfer.mjs';
import { createDesktopDownloads, desktopDownloadLimit, DownloadFolderChanged } from '../src/desktop/desktop-downloads.mjs';
import { createWorkbench } from '../server.mjs';

test('desktop downloads keep real files, versions and directory identity on Windows',
  { skip: process.platform !== 'win32', timeout: 60_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const root = await mkdtemp(join(temporary, 'yanlu-desktop-download-test-'));
    const directory = join(root, 'app-data');
    const trayPreference = join(root, 'profile', 'tray-preference.json');
    const first = join(root, '第一目录 测试');
    const second = join(root, '第二目录 测试');
    await Promise.all([mkdir(first), mkdir(second)]);
    let app;
    let browser;
    let origin;
    let nextChoice = null;
    let pickerTitle;
    async function open() {
      app = createWorkbench({ directory, env: {}, trayPreference, workspacePicker: async (_signal, _initial, title) => {
        pickerTitle = title;
        return nextChoice;
      } });
      origin = await app.listen(0);
      return (await fetch(origin + '/api/state').then(response => response.json())).desktopDownload;
    }
    t.after(async () => {
      await browser?.close();
      await app?.close();
      const actual = await realpath(root);
      if (dirname(actual) === temporary && basename(actual).startsWith('yanlu-desktop-download-test-')) await rm(actual, { recursive: true, force: true });
    });
    let settings = await open();
    const tokenHeader = token => ({ 'X-Yanlu-Download-Token': token });
    const update = (action, token = settings.token) => fetch(origin + '/api/desktop/download-directory', {
      method: 'PUT', headers: { ...tokenHeader(token), Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    const downloadHeaders = (id, token = settings.token) => ({ ...tokenHeader(token), Origin: origin,
      'Content-Type': 'application/octet-stream', 'X-Yanlu-Download-Folder': id });
    const save = (name, bytes, headers) => fetch(origin + '/api/desktop/download?' + new URLSearchParams({ name }), {
      method: 'POST', headers, body: bytes,
    });
    assert.equal(settings.id, null);
    assert.equal((await update('pick', 'untrusted')).status, 403);
    const denied = await save('forbidden.txt', 'bad', { ...downloadHeaders('missing'), Origin: 'http://127.0.0.1:1' });
    assert.equal(denied.status, 403);

    const name = '选定版本 (原始).txt';
    const bytes = [Buffer.from('前一个版本\x00'), Buffer.from('后一个版本\x00')];
    await writeFile(join(first, name), 'original disk file');
    const files = origin + '/api/projects/research/files';
    const ids = [];
    for (const data of bytes) {
      const response = await fetch(files + '?' + new URLSearchParams({ name }), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: data,
      });
      assert.equal(response.status, 201);
      ids.push((await response.json()).id);
    }
    nextChoice = first;
    const executablePath = installedChromium(process.env);
    let page;
    let other;
    const link = (tab, id) => tab.locator('[data-project-download][href="/api/projects/research/files/' + id + '"]').first();
    async function openDialog(tab) {
      await tab.getByRole('button', { name: '下载位置', exact: true }).click();
      return tab.getByRole('dialog', { name: '下载位置' });
    }
    if (executablePath) {
      browser = await chromium.launch({ executablePath, chromiumSandbox: true });
      const context = await browser.newContext({ acceptDownloads: true });
      await context.addInitScript(() => { window.showDirectoryPicker = undefined; });
      page = await context.newPage();
      other = await context.newPage();
      await Promise.all([page.goto(origin), other.goto(origin)]);
      const dialog = await openDialog(page);
      const directoryRoute = '**/api/desktop/download-directory';
      let holdReply;
      const olderRead = new Promise(resolve => { holdReply = resolve; });
      const holdRead = async route => {
        if (route.request().method() !== 'GET') return route.continue();
        const response = await route.fetch();
        holdReply(() => route.fulfill({ response }));
      };
      await page.route(directoryRoute, holdRead);
      await other.evaluate(() => {
        const channel = new BroadcastChannel('yanlu-downloads');
        channel.postMessage('local');
        channel.close();
      });
      const resumeOlderRead = await olderRead;
      await dialog.getByRole('button', { name: '选择保存目录' }).click();
      await dialog.getByText(basename(first), { exact: true }).waitFor();
      await page.evaluate(() => {
        window.replayedDownloadStatus = new Promise(resolve => {
          const status = document.getElementById('download-folder-status');
          const observer = new MutationObserver(() => {
            observer.disconnect();
            resolve(status.textContent);
          });
          observer.observe(status, { childList: true });
        });
      });
      await resumeOlderRead();
      assert.equal(await page.evaluate(() => window.replayedDownloadStatus), basename(first));
      await page.unroute(directoryRoute, holdRead);
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();
      const otherDialog = await openDialog(other);
      await otherDialog.getByText(basename(first), { exact: true }).waitFor();
      await otherDialog.getByRole('button', { name: '关闭', exact: true }).click();
      await Promise.all([page, other].map(async (tab, index) => {
        const receipt = tab.waitForResponse(response => new URL(response.url()).pathname === '/api/desktop/download');
        await link(tab, ids[index]).click();
        const response = await receipt;
        assert.equal(response.status(), 201, await response.text());
      }));
      settings = (await fetch(origin + '/api/state').then(response => response.json())).desktopDownload;
    } else {
      const selection = await update('pick');
      assert.equal(selection.status, 200, await selection.clone().text());
      settings = { ...settings, ...await selection.json() };
      await Promise.all(bytes.map(async data => {
        const response = await save(name, data, downloadHeaders(settings.id));
        assert.equal(response.status, 201, await response.text());
      }));
    }
    assert.equal(pickerTitle, '选择本机下载目录');
    assert.equal(await readFile(join(first, name), 'utf8'), 'original disk file');
    const original = name.slice(0, -4);
    const copies = [2, 3].map(index => original + ' (' + index + ').txt');
    const results = await Promise.all(copies.map(async file => (await readFile(join(first, file))).toString('hex')));
    assert.deepEqual(results.toSorted(), bytes.map(data => data.toString('hex')).toSorted());
    assert.deepEqual((await readdir(first)).toSorted(), [name, ...copies].toSorted());
    assert.match(await readFile(join(first, copies[0]) + ':Zone.Identifier', 'utf8'), /ZoneId=3/);
    assert.equal((await save('../outside.txt', 'bad', downloadHeaders(settings.id))).status, 400);

    nextChoice = null;
    const canceled = await update('pick');
    assert.deepEqual(await canceled.json(), { name: basename(first), id: settings.id, canceled: true });
    const partial = request(origin + '/api/desktop/download?name=pending.txt', {
      method: 'POST', headers: { ...downloadHeaders(settings.id), 'Content-Length': 3 },
    });
    const result = new Promise((resolve, reject) => {
      partial.once('error', reject);
      partial.once('response', response => { response.resume(); resolve(response.statusCode); });
    });
    partial.write('a');
    nextChoice = second;
    const changed = await update('pick');
    assert.equal(changed.status, 200, await changed.clone().text());
    const selected = await changed.json();
    partial.end('bc');
    assert.equal(await result, 409);
    assert.deepEqual(await readdir(second), []);

    const previousToken = settings.token;
    const recordedId = selected.id;
    await app.close();
    settings = await open();
    assert.notEqual(settings.token, previousToken);
    assert.equal(settings.id, recordedId);
    assert.equal((await save('old-token.txt', 'bad', downloadHeaders(settings.id, previousToken))).status, 403);
    const saved = await save('重开后下载.txt', bytes[0], downloadHeaders(settings.id));
    assert.equal(saved.status, 201, await saved.clone().text());
    assert.deepEqual(await readFile(join(second, (await saved.json()).name)), bytes[0]);
    await rename(second, join(root, '原第二目录'));
    await mkdir(second);
    assert.equal((await save('replaced.txt', 'bad', downloadHeaders(settings.id))).status, 409);
    assert.deepEqual(await readdir(second), []);

    if (page) {
      await page.goto(origin);
      const dialog = await openDialog(page);
      await dialog.getByRole('button', { name: '使用浏览器默认位置' }).click();
      await dialog.getByText('浏览器默认下载位置', { exact: true }).waitFor();
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();
      const [download] = await Promise.all([page.waitForEvent('download'), link(page, ids[0]).click()]);
      assert.deepEqual(await readFile(await download.path()), bytes[0]);
    } else assert.equal((await update('reset')).status, 200);
    assert.deepEqual(await readdir(second), []);
    await app.close();
    settings = await open();
    assert.equal(settings.id, null);

    const deep = join(root, ...Array.from({ length: 4 }, (_, index) => 'layer-' + index + '-' + 'x'.repeat(58)));
    assert.ok(deep.length > 260);
    await mkdir(deep, { recursive: true });
    await writeFile(join(deep, name), 'original at a long pathname');
    nextChoice = deep;
    const deepChoice = await update('pick');
    assert.equal(deepChoice.status, 200, await deepChoice.clone().text());
    const deepResult = await save(name, bytes[0], downloadHeaders((await deepChoice.json()).id));
    assert.equal(deepResult.status, 201, await deepResult.clone().text());
    assert.deepEqual(await deepResult.json(), { name: copies[0] });
    assert.equal(await readFile(join(deep, name), 'utf8'), 'original at a long pathname');
    assert.deepEqual(await readFile(join(deep, copies[0])), bytes[0]);
    assert.match(await readFile(join(deep, copies[0]) + ':Zone.Identifier', 'utf8'), /ZoneId=3/);
  });

test('the native download keeps the selected directory pinned while accepting binary input',
  { skip: process.platform !== 'win32', timeout: 60_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const root = await mkdtemp(join(temporary, 'yanlu-desktop-transfer-test-'));
    const parent = join(root, '临时父目录');
    const folder = join(parent, '所选目录');
    await mkdir(folder, { recursive: true });
    const info = await stat(folder, { bigint: true });
    const selected = { folder, identity: info.dev + ':' + info.ino };
    const name = '实机二进制.bin';
    const bytes = Buffer.alloc(desktopDownloadLimit).fill(Buffer.from([0, 255, 130, 13, 10, 42]));
    const executions = [];
    t.after(async () => {
      for (const execution of executions) execution.child.stdin.destroy();
      await Promise.allSettled(executions);
      const actual = await realpath(root);
      if (dirname(actual) === temporary && basename(actual).startsWith('yanlu-desktop-transfer-test-')) {
        await rm(actual, { recursive: true, force: true });
      }
    });

    function start(filename, size) {
      const execution = startDesktopDownload(selected, filename, size);
      execution.child.stdin.on('error', () => {});
      execution.catch(() => {});
      executions.push(execution);
      return execution;
    }

    const waitForStaging = async () => {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const stage = (await readdir(folder)).find(file => /^\.yanlu-download-.*\.tmp$/.test(file));
        if (stage) return stage;
        await delay(25);
      }
      throw new Error('The native helper did not create its staging file');
    };
    const stageFor = execution => Promise.race([waitForStaging(), execution.then(() => {
      throw new Error('The native helper exited before it received the expected payload');
    })]);
    async function diskDigest(path) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      return hash.digest('hex');
    }
    const expectedDigest = createHash('sha256').update(bytes).digest('hex');
    const transfer = start(name, bytes.length);
    transfer.child.stdin.write(bytes.subarray(0, 256));
    await stageFor(transfer);
    const renameDenied = { code: /^(?:EPERM|EBUSY|EACCES)$/ };
    await assert.rejects(rename(folder, join(parent, '未选目录')), renameDenied);
    await assert.rejects(rename(parent, join(root, '移动父目录')), renameDenied);

    transfer.child.stdin.end(bytes.subarray(256));
    assert.equal((await transfer).stdout.trimEnd(), name);
    const file = join(folder, name);
    assert.equal(await diskDigest(file), expectedDigest);
    assert.match(await readFile(file + ':Zone.Identifier', 'utf8'), /ZoneId=3/);

    const incomplete = start('不完整.bin', 8);
    incomplete.child.stdin.end(Buffer.from([1, 2]));
    await assert.rejects(incomplete, { code: 1 });
    assert.deepEqual(await readdir(folder), [name]);

    const interrupted = start(name, 4);
    interrupted.child.stdin.write(Buffer.from([0, 255]));
    const interruptedStage = await stageFor(interrupted);
    await assert.rejects(rename(join(folder, interruptedStage), join(folder, '移动暂存.bin')), renameDenied);
    assert.equal(interrupted.child.kill(), true);
    await assert.rejects(interrupted);
    assert.deepEqual(await readdir(folder), [name]);
    assert.equal(await diskDigest(file), expectedDigest);
    assert.match(await readFile(file + ':Zone.Identifier', 'utf8'), /ZoneId=3/);

    const downloads = createDesktopDownloads(join(root, 'download-preference.json'));
    const signal = new AbortController().signal;
    const { id } = await downloads.choose(folder, signal);
    const lastName = '重置前的下载.bin';
    const lastPayload = Buffer.from([9, 0, 255]);
    const last = downloads.save(id, lastName, lastPayload, signal);
    const reset = downloads.reset().then(async () => {
      assert.deepEqual(await readFile(join(folder, lastName)), lastPayload);
      assert.equal(await downloads.current(), null);
    });
    assert.equal((await Promise.all([last, reset]))[0], lastName);
    await assert.rejects(downloads.save(id, '新请求.bin', lastPayload, signal), DownloadFolderChanged);

    const relocated = join(root, '移动父目录');
    await rename(parent, relocated);
    await mkdir(folder, { recursive: true });
    const stale = start('不可保存.bin', 1);
    stale.child.stdin.end(Buffer.from([0]));
    await assert.rejects(stale, { code: 4 });
    assert.deepEqual(await readdir(folder), []);
    assert.deepEqual((await readdir(join(relocated, basename(folder)))).toSorted(), [name, lastName].toSorted());
  });
