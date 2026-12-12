import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { createWorkbench } from '../server.mjs';

const executable = [process.env.YANLU_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(path => path && existsSync(path));

test('a catalog skill installs once per project and uses the project copy in a research run', { timeout: 20_000 }, async t => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-skill-catalog-'));
  const prefixes = [];
  let app;
  let origin;
  let browser;
  async function start() {
    app = createWorkbench({
      directory, env: { OPENAI_BASE_URL: 'http://127.0.0.1:9999/v1', OPENAI_MODEL: 'fixture', YANLU_MODEL_STREAM: '0' },
      fetcher: async (_url, init) => {
        prefixes.push(JSON.parse(init.body).messages.map(message => message.content).join('\n'));
        return Response.json({ choices: [{ message: { content: 'Reviewed evidence.' } }] });
      },
    });
    origin = await app.listen(0);
  }
  t.after(async () => {
    await browser?.close();
    await app?.close();
    const path = await realpath(directory);
    if (dirname(path) === temp && basename(path).startsWith('yanlu-skill-catalog-')) await rm(path, { recursive: true, force: true });
  });
  await start();
  async function request(path, method = 'GET', data, status = 200) {
    const response = await fetch(origin + path, {
      method, ...(data !== undefined && { body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } }),
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  const project = '/api/projects/research';
  const route = project + '/skills/catalog';
  const selection = { id: 'evidence-review' };
  const initial = (await request(project)).skillCatalog.find(item => item.id === selection.id);
  assert.equal(initial.installed, null);
  if (executable) {
    browser = await chromium.launch({ executablePath: executable, chromiumSandbox: true });
    const page = await browser.newPage();
    await page.goto(origin);
    await page.locator('[data-tab="skills"]').click();
    const card = page.locator('#skill-catalog article').filter({ hasText: initial.name });
    await card.getByText('查看技能说明', { exact: true }).click();
    await card.getByText(/优先使用原始研究和登记记录/).waitFor();
    await card.getByRole('button', { name: '安装到项目' }).click();
    await card.getByText('已安装到此项目', { exact: true }).waitFor();
    await page.locator('[data-tab="tasks"]').click();
    const prompt = page.locator('#prompt');
    const menu = page.getByRole('listbox', { name: '研究任务命令和技能' });
    await prompt.fill('/');
    await menu.getByRole('option', { name: '/review · 文献综述' }).waitFor();
    await prompt.press('ArrowDown');
    assert.equal(await menu.getByRole('option', { name: '/data · 数据分析' }).getAttribute('aria-selected'), 'true');
    await prompt.press('Enter');
    assert.match(await prompt.inputValue(), /^请查看项目中上传的 CSV/);
    await prompt.fill('/文献证据');
    await menu.getByRole('option', { name: initial.name, exact: true }).waitFor();
    await prompt.press('Enter');
    assert.equal(await prompt.inputValue(), '');
    assert.ok(await page.getByRole('checkbox', { name: initial.name, exact: true }).isChecked());
    await prompt.fill('/draft');
    await prompt.press('Escape');
    assert.equal(await prompt.inputValue(), '/draft');
    assert.equal(await menu.isHidden(), true);
    await browser.close();
    browser = null;
  }
  const installed = await request(route, 'POST', selection, executable ? 200 : 201);
  await request(project + '/skills/' + installed.id, 'PATCH', { name: initial.name, instructions: '优先核对研究单位。' });
  assert.equal((await request(route, 'POST', selection)).instructions, '优先核对研究单位。');
  const other = '/api/projects/' + (await request('/api/projects', 'POST', { name: '独立项目' }, 201)).id;
  assert.equal((await request(other)).skillCatalog.find(item => item.id === selection.id).installed, null);
  await request(other + '/runs', 'POST', { prompt: 'Check it', skills: [installed.id] }, 400);
  await app.close();
  app = null;
  await start();
  const loaded = await request(project);
  assert.equal(loaded.skillCatalog.find(item => item.id === selection.id).installed, installed.id);
  const run = await request(project + '/runs', 'POST', { prompt: '核对证据', skills: [installed.id] }, 202);
  for (let n = 0; n < 80; n++) {
    const result = await request(project + '/runs/' + run.id);
    if (result.status === 'completed') break;
    assert.equal(result.status, 'running', result.error);
    await delay(25);
  }
  assert.equal((await request(project + '/runs/' + run.id)).status, 'completed');
  assert.match(prefixes[0], /优先核对研究单位/);
  await request(project + '/skills/' + installed.id, 'DELETE');
  assert.equal((await request(project)).skillCatalog.find(item => item.id === selection.id).installed, null);
  assert.notEqual((await request(route, 'POST', selection, 201)).id, installed.id);
});
