import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { createWorkbench } from '../server.mjs';

const browserPath = [process.env.YANLU_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(path => path && existsSync(path));

test('copying a project file into a different folder creates a separate version family without overwriting',
  { timeout: 40_000 }, async t => {
    const temp = await realpath(tmpdir());
    const directory = await mkdtemp(join(temp, 'yanlu-file-copy-test-'));
    const password = 'local-copy-fixture-passphrase';
    const app = createWorkbench({ directory, env: { YANLU_HOSTED: '1', YANLU_ADMIN_USER: 'owner', YANLU_ADMIN_PASSWORD: password } });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === temp && basename(path).startsWith('yanlu-file-copy-test-')) {
        await rm(path, { recursive: true, force: true });
      }
    });
    const origin = await app.listen(0);
    const project = '/api/projects/research';
    async function login(username) {
      const response = await fetch(origin + '/api/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }),
      });
      assert.equal(response.status, 200);
      return response.headers.get('Set-Cookie').split(';')[0];
    }
    const owner = await login('owner');
    function post(path, data, cookie = owner) {
      return fetch(origin + path, {
        method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
      });
    }
    async function verify(response, status) {
      assert.equal(response.status, status, await response.clone().text());
      return response.json();
    }
    async function download(id) {
      const response = await fetch(origin + project + '/files/' + id, { headers: { Cookie: owner } });
      assert.equal(response.status, 200);
      return response.text();
    }
    for (const path of ['原始', '分析']) await verify(await post(project + '/folders', { path }), 201);
    const saveCsv = (folder, text) => fetch(origin + project + '/files?' + new URLSearchParams({ name: '测量.csv', folder }), {
      method: 'POST', headers: { Cookie: owner, 'Content-Type': 'application/octet-stream' }, body: text,
    });
    await verify(await saveCsv('原始', 'observation\n0\n'), 201);
    const source = await verify(await saveCsv('原始', 'observation\n42\n'), 201);
    const url = project + '/files/' + source.id + '/copy';
    const copy = (folder, name, cookie) => post(url, { folder, name, createOnly: true }, cookie);
    let duplicate;
    if (browserPath) {
      browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
      const page = await browser.newPage();
      await page.goto(origin);
      await page.locator('#login-user').fill('owner');
      await page.locator('#login-password').fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await page.locator('#manage-files').click();
      const row = page.locator('#files-manager-list .manage-row').filter({ hasText: '原始/测量.csv' }).first();
      const copyButton = row.getByRole('button', { name: '复制', exact: true });
      const dialog = page.getByRole('dialog', { name: '复制项目文件' });
      const submit = dialog.getByRole('button', { name: '复制文件', exact: true });
      await copyButton.click();
      await dialog.getByLabel('目标目录').selectOption('分析');
      assert.equal(await dialog.getByLabel('副本名称').inputValue(), source.name);
      const [saved] = await Promise.all([page.waitForResponse(response =>
        response.url() === origin + url && response.request().method() === 'POST'), submit.click()]);
      assert.equal(saved.status(), 201);
      duplicate = await saved.json();
      await dialog.waitFor({ state: 'hidden' });
      await page.locator('#files-manager-list').getByText('分析/测量.csv', { exact: true }).waitFor();
      await copyButton.click();
      await dialog.getByLabel('目标目录').selectOption('分析');
      await submit.click();
      await dialog.getByRole('alert').getByText(/已?有同名文件/).waitFor();
    } else {
      duplicate = await verify(await copy('分析'), 201);
    }
    assert.notEqual(duplicate.id, source.id);
    assert.equal(duplicate.folder, '分析');
    assert.equal(duplicate.name, source.name);
    assert.equal(Object.hasOwn(duplicate, 'previous'), false);
    assert.equal(await download(duplicate.id), await download(source.id));
    assert.equal((await copy('分析')).status, 409);
    assert.equal((await copy('目录已删除')).status, 404);
    const simultaneous = await Promise.all([copy('分析', '并发.csv'), copy('分析', '并发.csv')]);
    assert.deepEqual(simultaneous.map(response => response.status).sort(), [201, 409]);
    const latest = await verify(await saveCsv('分析', 'observation\n43\n'), 201);
    assert.equal(latest.previous, duplicate.id);
    assert.equal(await download(source.id), 'observation\n42\n');
    assert.equal(await download(latest.id), 'observation\n43\n');

    await verify(await post('/api/accounts', { username: 'readonly', password }), 201);
    await verify(await post(project + '/members', { username: 'readonly', role: 'viewer' }), 201);
    const viewer = await login('readonly');
    assert.equal((await copy('分析', '禁用复制.csv', viewer)).status, 403);
    const response = await fetch(origin + project, { headers: { Cookie: owner } });
    const { files } = await verify(response, 200);
    assert.equal(files.some(file => file.name === '禁用复制.csv'), false);
    assert.equal(files.find(file => file.id === source.id).folder, '原始');
  });

test('copying a project folder preserves nested files and empty folders, including to the project root',
  { timeout: 40_000 }, async t => {
    const temp = await realpath(tmpdir());
    const directory = await mkdtemp(join(temp, 'yanlu-folder-copy-test-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === temp && basename(path).startsWith('yanlu-folder-copy-test-')) {
        await rm(path, { recursive: true, force: true });
      }
    });
    const origin = await app.listen(0);
    const project = '/api/projects/research';
    function post(path, input) {
      return fetch(origin + project + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
      });
    }
    async function requireStatus(response, status) {
      assert.equal(response.status, status, await response.clone().text());
      return response.json();
    }
    async function upload(folder, name, data) {
      const params = new URLSearchParams({ folder, name });
      return requireStatus(await fetch(origin + project + '/files?' + params, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: data,
      }), 201);
    }
    const from = '实验/原始';
    for (const path of [from + '/空目录', '分析', '已有目标']) await requireStatus(await post('/folders', { path }), 201);
    const prior = await upload(from, '测量.csv', 'result\n1\n');
    const latest = await upload(from, '测量.csv', 'result\n2\n');
    const binary = Buffer.from([0, 23, 13, 255]);
    await upload(from + '/深层', '附件.bin', binary);
    const trash = await upload(from + '/深层', '已删除.txt', 'trash');
    assert.equal((await fetch(origin + project + '/files/' + trash.id, { method: 'DELETE' })).status, 200);
    const copy = (folder, name, path = from) => post('/folders/copy', { from: path, folder, name });
    if (browserPath) {
      browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
      const page = await browser.newPage();
      await page.goto(origin);
      await page.locator('#manage-files').click();
      const row = page.locator('#folders-list .manage-row').filter({ has: page.getByText(from + '/', { exact: true }) });
      await row.getByRole('button', { name: '复制目录', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '复制项目目录' });
      const destination = dialog.getByLabel('目标目录');
      assert.equal(await destination.locator('option').filter({ hasText: '原始/空目录' }).count(), 0);
      await destination.selectOption('分析');
      const [saved] = await Promise.all([page.waitForResponse(response =>
        response.url() === origin + project + '/folders/copy' && response.request().method() === 'POST'),
      dialog.getByRole('button', { name: '复制目录', exact: true }).click()]);
      assert.equal(saved.status(), 201);
      assert.deepEqual(await saved.json(), { path: '分析/原始', copiedDirectories: 3, copiedFiles: 2 });
      await dialog.waitFor({ state: 'hidden' });
      await page.locator('#folders-list').getByText('分析/原始/空目录/', { exact: true }).waitFor();
    } else {
      assert.deepEqual(await requireStatus(await copy('分析'), 201), { path: '分析/原始', copiedDirectories: 3, copiedFiles: 2 });
    }
    assert.equal((await copy('分析')).status, 409);
    assert.equal((await copy(from)).status, 400);
    assert.equal((await copy(from + '/空目录')).status, 400);
    assert.equal((await copy('', '根副本', '')).status, 400);
    assert.equal((await copy('', '已有目标')).status, 409);
    assert.equal((await copy('不存在')).status, 404);
    assert.deepEqual(await requireStatus(await copy(''), 201), { path: '原始', copiedDirectories: 3, copiedFiles: 2 });

    const root = await fetch(origin + project).then(response => response.json());
    for (const target of ['分析/原始', '原始']) {
      assert.ok(root.folders.includes(target + '/空目录'));
      const copies = root.files.filter(file => file.folder === target || file.folder.startsWith(target + '/'));
      assert.deepEqual(copies.map(file => file.name).sort(), ['测量.csv', '附件.bin'].sort());
      const csv = copies.find(file => file.name === '测量.csv');
      assert.ok(![prior.id, latest.id].includes(csv.id));
      const read = id => fetch(origin + project + '/files/' + id);
      assert.equal(await (await read(csv.id)).text(), 'result\n2\n');
      assert.deepEqual(Buffer.from(await (await read(copies.find(file => file.name === '附件.bin').id)).arrayBuffer()), binary);
      const version = await fetch(origin + project + '/files/' + csv.id + '/versions').then(response => response.json());
      assert.deepEqual(version.map(file => file.id), [csv.id]);
    }
    assert.deepEqual(root.files.filter(file => [prior.id, latest.id].includes(file.id)).map(file => file.folder), [from, from]);
    const long = '路/路/路/路/路/路/路/路';
    await requireStatus(await post('/folders', { path: long }), 201);
    assert.equal((await copy(long, '不能完整复制')).status, 201);
    const longer = long + '/更深';
    await requireStatus(await post('/folders', { path: longer }), 201);
    assert.equal((await copy(longer, '事务回滚')).status, 400);
    const after = await fetch(origin + project).then(response => response.json());
    assert.equal(after.folders.includes(longer + '/事务回滚'), false);
  });

test('text versions survive moving and renaming older files and compare within the project',
  { timeout: 25_000 }, async t => {
    const temp = await realpath(tmpdir());
    const directory = await mkdtemp(join(temp, 'yanlu-versions-test-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === temp && basename(path).startsWith('yanlu-versions-test-')) await rm(path, { recursive: true, force: true });
    });
    const db = new DatabaseSync(join(directory, 'workbench.sqlite'));
    try {
      const insert = db.prepare('INSERT INTO files VALUES (?, ?, ?, ?, ?, ?)');
      insert.run('legacy-draft-one', 'research', 'old.md', 'draft', Buffer.from('Context\r\nOld observation\r\n'), '2024-01-01T01:00:00.000Z');
      insert.run('legacy-draft-two', 'research', 'old.md', 'draft', Buffer.from('Context\nIntermediate result\n'), '2024-01-01T02:00:00.000Z');
    } finally { db.close(); }
    const origin = await app.listen(0);
    const base = '/api/projects/research';
    async function call(path, data, method = data === undefined ? 'GET' : 'POST', status = 200) {
      const response = await fetch(origin + path, {
        method, ...(data === undefined ? {} : { body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } }),
      });
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result;
    }
    const legacy = await call(base + '/files/legacy-draft-two/versions');
    assert.deepEqual(legacy.map(item => item.id), ['legacy-draft-two', 'legacy-draft-one']);
    await call(base + '/files/legacy-draft-two', { folder: 'drafts', name: 'updated.md' }, 'PATCH');
    const newest = await call(base + '/drafts', { folder: 'drafts', name: 'updated.md', text: 'Context\nVerified measurement.\n' }, 'POST', 201);
    const url = base + '/files/' + newest.id;
    const versions = await call(url + '/versions');
    assert.deepEqual(versions.map(item => item.id), [newest.id, 'legacy-draft-two', 'legacy-draft-one']);
    const diff = await call(url + '/compare?against=legacy-draft-one');
    assert.deepEqual(diff.summary, { added: 1, removed: 1, same: 1 });
    assert.match(diff.changes.find(item => item.kind === 'removed').text, /Old observation/);
    assert.match(diff.changes.find(item => item.kind === 'added').text, /Verified measurement/);
    const other = await call('/api/projects', { name: 'Unrelated' }, 'POST', 201);
    const foreign = await call('/api/projects/' + other.id + '/drafts', { name: 'updated.md', text: 'Different project' }, 'POST', 201);
    const forbidden = await fetch(origin + url + '/compare?against=' + foreign.id);
    assert.equal(forbidden.status, 404);

    if (browserPath) {
      browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
      const page = await browser.newPage();
      await page.goto(origin);
      await page.locator('#manage-files').click();
      await page.locator('#files-manager-list .manage-row').filter({ hasText: 'drafts/updated.md' }).first()
        .getByRole('button', { name: '版本', exact: true }).click();
      const dialog = page.locator('#versions-dialog');
      const chosen = dialog.getByRole('link', { name: '下载所选版本' });
      const reference = dialog.getByRole('link', { name: '下载参照版本' });
      await reference.waitFor();
      assert.equal(await chosen.getAttribute('href'), url);
      assert.equal(await reference.getAttribute('href'), base + '/files/legacy-draft-two');
      await page.locator('#version-base').selectOption('legacy-draft-one');
      await page.locator('#version-diff .removed').getByText(/Old observation/).waitFor();
      await page.locator('#version-diff .added').getByText(/Verified measurement/).waitFor();
      for (const [link, id, contents] of [
        [chosen, newest.id, 'Context\nVerified measurement.\n'],
        [reference, 'legacy-draft-one', 'Context\r\nOld observation\r\n'],
      ]) {
        const { name } = versions.find(version => version.id === id);
        const drag = await link.evaluate(anchor => {
          const dataTransfer = new DataTransfer();
          anchor.dispatchEvent(new DragEvent('dragstart', { dataTransfer, bubbles: true }));
          return { draggable: anchor.draggable, url: dataTransfer.getData('DownloadURL') };
        });
        assert.deepEqual(drag, {
          draggable: true, url: `application/octet-stream:${name}:${origin}${base}/files/${id}`,
        });
        const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
        assert.equal(download.suggestedFilename(), name);
        assert.equal(await readFile(await download.path(), 'utf8'), contents);
      }
      await call(base + '/files/legacy-draft-two', undefined, 'DELETE');
      const [failedComparison] = await Promise.all([
        page.waitForResponse(response => response.url().endsWith('/compare?against=legacy-draft-two')),
        page.locator('#version-base').selectOption('legacy-draft-two'),
      ]);
      assert.equal(failedComparison.status(), 404);
      await reference.waitFor({ state: 'detached' });
      assert.equal(await chosen.getAttribute('href'), url);
    }
  });

test('moving an entire project folder keeps nested files, version families and recoverable files together',
  { timeout: 25_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const directory = await mkdtemp(join(temporary, 'yanlu-folder-move-test-'));
    let app;
    let origin;
    let browser;
    t.after(async () => {
      await browser?.close();
      await app?.close();
      const path = await realpath(directory);
      if (dirname(path) === temporary && basename(path).startsWith('yanlu-folder-move-test-')) {
        await rm(path, { recursive: true, force: true });
      }
    });
    async function start() {
      app = createWorkbench({ directory, env: {} });
      origin = await app.listen(0);
    }
    async function call(path, input, method = input === undefined ? 'GET' : 'POST', status = 200) {
      const response = await fetch(origin + path, {
        method, ...(input === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }),
      });
      const value = await response.json();
      assert.equal(response.status, status, JSON.stringify(value));
      return value;
    }
    await start();
    const project = '/api/projects/research';
    const folders = project + '/folders';
    const source = '稿件';
    const nested = source + '/草稿';
    const destination = '归档/当期';
    assert.deepEqual(await call(folders, { path: nested }, 'POST', 201), { path: nested });
    await call(folders, { path: '已存在' }, 'POST', 201);
    const earlier = await call(project + '/drafts', { name: 'evidence.md', folder: nested, text: 'original evidence' }, 'POST', 201);
    const later = await call(project + '/drafts', { name: 'evidence.md', folder: nested, text: 'updated evidence' }, 'POST', 201);
    const archived = await call(project + '/drafts', { name: 'discarded.md', folder: source, text: 'recoverable evidence' }, 'POST', 201);
    await call(project + '/files/' + archived.id, undefined, 'DELETE');
    const other = await call('/api/projects', { name: 'Other research' }, 'POST', 201);
    const otherProject = '/api/projects/' + other.id;
    await call(otherProject + '/folders', { path: nested }, 'POST', 201);
    await call(otherProject + '/folders', { path: '仅在其他项目' }, 'POST', 201);
    const snapshot = (await call(project)).folders;
    await call(folders, { from: source, to: '已存在' }, 'PATCH', 400);
    await call(folders, { from: source, to: nested + '/子目录' }, 'PATCH', 400);
    await call(folders, { from: source, to: 'a/b/c/d/e/f/g/h/i/j' }, 'PATCH', 400);
    await call(folders, { from: '仅在其他项目', to: '不应创建' }, 'PATCH', 404);
    assert.deepEqual((await call(project)).folders, snapshot);

    let moved;
    if (browserPath) {
      browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
      const page = await browser.newPage();
      await page.goto(origin);
      await page.locator('#manage-files').click();
      const row = page.locator('#folders-list .manage-row').filter({ has: page.getByText(source + '/', { exact: true }) });
      page.once('dialog', dialog => dialog.accept(destination));
      const saved = page.waitForResponse(response => response.url().endsWith(folders) && response.request().method() === 'PATCH');
      await row.getByRole('button', { name: '移动或重命名' }).click();
      const response = await saved;
      assert.equal(response.status(), 200);
      moved = await response.json();
      await page.locator('#folders-list').getByText(destination + '/草稿/', { exact: true }).waitFor();
      assert.equal(await row.count(), 0);
    } else moved = await call(folders, { from: source, to: destination }, 'PATCH');
    assert.deepEqual(moved, { path: destination, movedDirectories: 2, movedFiles: 3 });
    assert.deepEqual((await call(otherProject)).folders.toSorted(), [source, nested, '仅在其他项目'].toSorted());
    const trash = await call(project + '/trash');
    assert.equal(trash.find(file => file.id === archived.id).folder, destination);
    const versions = await call(project + '/files/' + later.id + '/versions');
    assert.deepEqual(versions.map(({ id, folder }) => [id, folder]), [
      [later.id, destination + '/草稿'], [earlier.id, destination + '/草稿'],
    ]);

    await app.close();
    app = undefined;
    await start();
    await call(project + '/files/' + archived.id + '/restore', {});
    assert.equal((await call(project)).files.find(file => file.id === archived.id).folder, destination);
    const historical = await fetch(origin + project + '/files/' + earlier.id);
    assert.equal(await historical.text(), 'original evidence');
  });

test('task timeline keeps the exact saved version and the predecessor at the time of the edit',
  { timeout: 25_000 }, async t => {
    const temp = await realpath(tmpdir());
    const directory = await mkdtemp(join(temp, 'yanlu-versions-test-'));
    let browser;
    const app = createWorkbench({
      directory, env: { OPENAI_BASE_URL: 'http://127.0.0.1:9999/v1', OPENAI_MODEL: 'fixture', YANLU_MODEL_STREAM: '0' },
      fetcher: async (_url, init) => {
        const request = JSON.parse(init.body);
        const message = request.messages.at(-1).role === 'tool' ? { content: 'Revised.' } : {
          tool_calls: [{ id: 'new-draft', type: 'function', function: { name: 'save_draft',
            arguments: JSON.stringify({ name: 'notes.md', content: 'Context\nRevised finding\n' }) } }],
        };
        return Response.json({ choices: [{ message }] });
      },
    });
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === temp && basename(path).startsWith('yanlu-versions-test-')) await rm(path, { recursive: true, force: true });
    });
    const origin = await app.listen(0);
    const base = origin + '/api/projects/research';
    async function send(path, body, status, method = 'POST') {
      const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result;
    }
    const original = await send('/drafts', { name: 'notes.md', text: 'Context\nPreliminary observation\n' }, 201);
    const task = await send('/runs', { prompt: 'Revise my results' }, 202);
    const route = base + '/runs/' + task.id;
    let run;
    for (let i = 0; i < 60; i++) {
      run = await fetch(route).then(response => response.json());
      if (run.status !== 'running') break;
      await delay(30);
    }
    assert.equal(run.status, 'completed');
    const saved = run.events.flatMap(event => event.detail?.files ?? [])[0];
    assert.equal(saved.previous, original.id);
    await send('/drafts', { name: 'notes.md', text: 'Later outside the task\n' }, 201);
    await send('/files/' + original.id, { name: 'earlier-notes.md', folder: 'archive' }, 200, 'PATCH');
    const originalBytes = await fetch(base + '/files/' + saved.id).then(response => response.text());
    assert.match(originalBytes, /Revised finding/);
    const diff = await fetch(base + '/files/' + saved.id + '/compare?against=' + original.id).then(response => response.json());
    assert.match(diff.changes.find(item => item.kind === 'removed').text, /Preliminary observation/);
    assert.match(diff.changes.find(item => item.kind === 'added').text, /Revised finding/);
    if (!browserPath) return;
    browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
    const page = await browser.newPage();
    await page.goto(origin);
    await page.getByRole('button', { name: /Revise my results/ }).click();
    const compare = page.getByRole('button', { name: '查看当次差异' });
    await compare.click();
    assert.equal(await page.getByRole('link', { name: '下载版本 notes.md' }).count(), 1);
    await page.locator('#version-diff .removed').getByText(/Preliminary observation/).waitFor();
    assert.equal(await page.locator('#version-base').inputValue(), original.id);
    await page.locator('#versions-dialog [data-close="versions-dialog"]').click();
    await send('/files/' + original.id, undefined, 200, 'DELETE');
    await compare.click();
    await page.getByText(/找不到此操作保存时的参照版本/).waitFor();
    const dialog = page.locator('#versions-dialog');
    assert.equal(await dialog.getByRole('link', { name: '下载参照版本' }).count(), 0);
    assert.equal(await dialog.getByRole('link', { name: '下载所选版本' }).getAttribute('href'),
      '/api/projects/research/files/' + saved.id);
  });
