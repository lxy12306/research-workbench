import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { createWorkbench } from '../server.mjs';

test('manual ordering persists within each task group and respects project roles', { timeout: 32_000 }, async t => {
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, 'yanlu-task-order-'));
  const password = 'task-order-fixture-passphrase';
  const settings = { directory, env: { YANLU_HOSTED: '1', YANLU_ADMIN_USER: 'owner', YANLU_ADMIN_PASSWORD: password,
    OPENAI_BASE_URL: 'http://127.0.0.1:9999/v1', OPENAI_MODEL: 'fixture', YANLU_MODEL_STREAM: '0' },
  fetcher: async () => Response.json({ choices: [{ message: { content: 'Fixture answer' } }] }) };
  let app = createWorkbench(settings);
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const path = await realpath(directory);
    if (dirname(path) === root && basename(path).startsWith('yanlu-task-order-')) await rm(path, { recursive: true, force: true });
  });
  let origin = await app.listen(0);
  async function call(path, { body, method = body ? 'POST' : 'GET', cookie, status = 200 } = {}) {
    const res = await fetch(origin + path, { method,
      headers: { ...(cookie && { Cookie: cookie }), ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    assert.equal(res.status, status, await res.clone().text());
    return { data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] };
  }
  const login = async username => (await call('/api/auth/login', { body: { username, password } })).cookie;
  const owner = await login('owner');
  await call('/api/accounts', { body: { username: 'reader', password }, cookie: owner, status: 201 });
  const reader = await login('reader');
  const project = '/api/projects/research';
  await call(project + '/members', { body: { username: 'reader', role: 'viewer' }, cookie: owner, status: 201 });
  const start = async (prompt, space = project) => (await call(space + '/runs', { body: { prompt }, cookie: owner, status: 202 })).data.id;
  const update = (id, body) => call(project + '/runs/' + id, { body, cookie: owner, method: 'PATCH' });
  const move = (id, target, placement, options) => call(project + '/runs/' + id + '/order', {
    body: { target, placement }, cookie: owner, ...options,
  });
  const ordered = async (query = '', space = project) => (await call(space + '/runs' + query, { cookie: owner })).data.map(item => item.id);
  const first = await start('普通甲');
  const second = await start('普通乙');
  const olderPin = await start('置顶甲');
  const newerPin = await start('置顶乙');
  await update(olderPin, { pinned: true });
  await update(newerPin, { pinned: true });
  assert.deepEqual(await ordered(), [newerPin, olderPin, second, first]);
  await move(first, olderPin, 'before', { status: 409 });
  await move(first, second, 'invalid', { status: 400 });
  await move(first, second, 'before', { status: 403, cookie: reader });
  const another = '/api/projects/' + (await call('/api/projects', { body: { name: 'Isolation fixture' }, cookie: owner, status: 201 })).data.id;
  const other = await start('独立任务', another);
  await move(first, other, 'before', { status: 404 });

  const executablePath = installedChromium(process.env);
  if (executablePath) {
    browser = await chromium.launch({ executablePath, chromiumSandbox: true });
    const context = await browser.newContext();
    context.setDefaultTimeout(8_000);
    const page = await context.newPage();
    await page.goto(origin);
    await page.locator('#login-user').fill('owner');
    await page.locator('#login-password').fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    const secondTab = await context.newPage();
    await secondTab.goto(origin);
    let releaseOrder;
    let recordOrder;
    const pendingOrder = new Promise(resolve => { releaseOrder = resolve; });
    const waitingForOrder = new Promise(resolve => { recordOrder = resolve; });
    await page.route('**/order', async route => {
      recordOrder();
      await pendingOrder;
      await route.continue();
    });
    try {
      await page.getByRole('button', { name: '上移 普通甲', exact: true }).click();
      await waitingForOrder;
      assert.equal(await page.getByRole('button', { name: '上移 置顶甲', exact: true }).isEnabled(), false);
    } finally { releaseOrder(); }
    await page.getByRole('button', { name: '下移 普通甲', exact: true }).waitFor();
    await page.getByRole('button', { name: '上移 置顶甲', exact: true }).click();
    await page.getByRole('button', { name: '下移 置顶甲', exact: true }).waitFor();
    const names = ['◆ 置顶甲', '◆ 置顶乙', '普通甲', '普通乙'];
    await secondTab.getByRole('button', { name: '刷新', exact: true }).click();
    await secondTab.waitForFunction(values => JSON.stringify([...document.querySelectorAll('#recent-runs .run-label')]
      .map(item => item.textContent)) === JSON.stringify(values), names);
    await page.getByRole('searchbox', { name: '搜索项目任务' }).fill('普通');
    await page.locator('#recent-runs .run-row').first().getByText('普通甲', { exact: true }).waitFor();
    assert.equal(await page.locator('#recent-runs .run-order').count(), 0);
  } else {
    await move(first, second, 'before');
    await move(olderPin, newerPin, 'before');
  }
  assert.deepEqual(await ordered(), [olderPin, newerPin, first, second]);
  assert.deepEqual(await ordered('?q=' + encodeURIComponent('普通')), [first, second]);
  assert.deepEqual(await ordered('', another), [other]);

  await app.close();
  app = createWorkbench(settings);
  origin = await app.listen(0);
  assert.deepEqual(await ordered(), [olderPin, newerPin, first, second]);
  const newest = await start('普通新建');
  assert.deepEqual(await ordered(), [olderPin, newerPin, newest, first, second]);
  await update(first, { archived: true });
  await move(first, second, 'before', { status: 409 });
  assert.deepEqual(await ordered('?archived=1'), [first]);
});
