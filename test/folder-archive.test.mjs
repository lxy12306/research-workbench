import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { unzipSync } from 'fflate';
import { chromium } from 'playwright-core';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { createWorkbench } from '../server.mjs';
import { buildFolderArchive, FolderArchiveLimit } from '../src/workspace/delivery.mjs';

const executablePath = installedChromium(process.env);
const digest = contents => createHash('sha256').update(contents).digest('hex');

test('directory ZIP accepts 2,000 entries and rejects the next entry before reading project bytes', () => {
  const folders = Array.from({ length: 2_000 }, (_, index) => '样本/目录-' + index);
  const readFile = () => { throw new Error('An oversized ZIP must be refused before reading any file bytes.'); };
  const accepted = buildFolderArchive({ folder: '样本', folders, files: [], readFile });
  assert.equal(Object.keys(unzipSync(accepted.data)).length, 2_000);
  assert.throws(() => buildFolderArchive({ folder: '样本', folders,
    files: [{ id: 'x', folder: '样本', name: '额外.txt', size: 1 }], readFile,
  }), FolderArchiveLimit);
});

test('Chromium downloads one project folder ZIP with current files and reports oversized folders',
  { skip: !executablePath, timeout: 80_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const directory = await mkdtemp(join(temporary, 'yanlu-folder-archive-'));
    const password = 'archive-test-password';
    const app = createWorkbench({ directory, env: { YANLU_HOSTED: '1', YANLU_ADMIN_USER: 'archiveowner', YANLU_ADMIN_PASSWORD: password } });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const target = await realpath(directory);
      if (dirname(target) === temporary && basename(target).startsWith('yanlu-folder-archive-')) {
        await rm(target, { recursive: true, force: true });
      }
    });
    const origin = await app.listen(0);
    const project = '/api/projects/research';
    async function json(path, value, cookie, status) {
      const response = await fetch(origin + path, { method: 'POST', headers: {
        'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }),
      }, body: JSON.stringify(value) });
      assert.equal(response.status, status, await response.clone().text());
      return response;
    }
    const login = async username => (await json('/api/auth/login', { username, password }, '', 200))
      .headers.get('set-cookie').split(';')[0];
    const owner = await login('archiveowner');
    await json('/api/accounts', { username: 'archiveviewer', password }, owner, 201);
    const viewer = await login('archiveviewer');
    const folder = '样本甲';
    const inner = folder + '/子目录';
    const contents = Buffer.from('name,value\n样本甲,42\n');
    async function upload(path, name, data) {
      const response = await fetch(origin + project + '/files?' + new URLSearchParams({ name, folder: path }), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Cookie: owner }, body: data,
      });
      assert.equal(response.status, 201, await response.clone().text());
      return response.json();
    }
    await json(project + '/folders', { path: folder + '/空目录' }, owner, 201);
    await upload(inner, '数据.csv', Buffer.from('previous version'));
    await upload(inner, '数据.csv', contents);
    await upload(folder + '备份/子目录', '数据.csv', Buffer.from('adjacent directory content'));
    const trashed = await upload(inner, '已删除.txt', Buffer.from('this must not appear'));
    assert.equal((await fetch(origin + project + '/files/' + trashed.id, { method: 'DELETE', headers: { Cookie: owner } })).status, 200);
    const url = path => origin + project + '/folders/archive?' + new URLSearchParams({ path });
    assert.equal((await fetch(url(folder))).status, 401);
    assert.equal((await fetch(url(folder), { headers: { Cookie: viewer } })).status, 404);
    await json(project + '/members', { username: 'archiveviewer', role: 'viewer' }, owner, 201);
    assert.equal((await fetch(url('../' + folder), { headers: { Cookie: viewer } })).status, 400);

    browser = await chromium.launch({ executablePath, chromiumSandbox: true });
    const context = await browser.newContext({ acceptDownloads: true });
    const equals = viewer.indexOf('=');
    await context.addCookies([{ name: viewer.slice(0, equals), value: viewer.slice(equals + 1), url: origin }]);
    const page = await context.newPage();
    await page.goto(origin);
    await page.getByRole('button', { name: '管理文件与回收站', exact: true }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: '下载 样本甲 ZIP', exact: true }).click(),
    ]);
    assert.equal(download.suggestedFilename(), '样本甲.zip');
    const file = await download.path();
    const entries = unzipSync(await readFile(file));
    assert.deepEqual(Object.keys(entries).sort(), ['子目录/', '子目录/数据.csv', '空目录/'].sort());
    assert.equal(digest(entries['子目录/数据.csv']), digest(contents));

    if (process.platform === 'win32') {
      const source = String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive=[IO.Compression.ZipFile]::OpenRead($env:YANLU_ARCHIVE_FIXTURE)
try {
 $entry=@($archive.Entries | Where-Object { $_.FullName.EndsWith('.csv') })
 if ($entry.Count -ne 1 -or $archive.Entries.Count -ne 3) { throw 'Unexpected ZIP member list' }
 $reader=$entry[0].Open()
 $hash=[Security.Cryptography.SHA256]::Create()
 try { [BitConverter]::ToString($hash.ComputeHash($reader)).Replace('-','').ToLowerInvariant() }
 finally { $reader.Dispose(); $hash.Dispose() }
} finally { $archive.Dispose() }
`;
      const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const result = await promisify(execFile)(powershell,
        ['-NoProfile', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')], {
          env: { ...process.env, YANLU_ARCHIVE_FIXTURE: file }, windowsHide: true, timeout: 10_000,
        });
      assert.equal(result.stdout.trim(), digest(contents));
    }

    const large = Buffer.alloc(10 * 1024 * 1024, 7);
    for (let index = 0; index < 5; index++) await upload('超限目录', '分块-' + index + '.txt', large);
    await page.reload();
    await page.getByRole('button', { name: '管理文件与回收站', exact: true }).click();
    const [tooLarge] = await Promise.all([
      page.waitForResponse(url('超限目录')),
      page.getByRole('button', { name: '下载 超限目录 ZIP', exact: true }).click(),
    ]);
    assert.equal(tooLarge.status(), 413);
    await page.locator('#folder-download-error').getByText('目录过大，无法打包下载。', { exact: true }).waitFor();
  });
