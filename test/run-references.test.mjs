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

test('referencing a completed task captures its result without creating a follow-up or crossing projects',
  { timeout: 22_000 }, async t => {
    const temp = await realpath(tmpdir());
    const directory = await mkdtemp(join(temp, 'yanlu-run-references-'));
    let browser;
    const calls = [];
    const app = createWorkbench({
      directory, env: { OPENAI_BASE_URL: 'http://127.0.0.1:9999/v1', OPENAI_MODEL: 'fixture', YANLU_MODEL_STREAM: '0' },
      fetcher: async (_url, init) => {
        const request = JSON.parse(init.body);
        calls.push(request);
        const prompt = request.messages.at(-1).content;
        const content = prompt === '原始检索' ? '项目纳入研究 17 篇。' + '资料'.repeat(4300) : '已汇总数据。';
        return Response.json({ choices: [{ message: { content } }] });
      },
    });
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === temp && basename(path).startsWith('yanlu-run-references-')) await rm(path, { recursive: true, force: true });
    });
    const origin = await app.listen(0);
    async function request(path, method = 'GET', data, status = 200) {
      const response = await fetch(origin + path, {
        method, ...(data !== undefined && { body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } }),
      });
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result;
    }
    async function completed(path) {
      for (let n = 0; n < 80; n++) {
        const run = await request(path);
        if (run.status === 'completed') return run;
        assert.equal(run.status, 'running', run.error);
        await delay(25);
      }
      assert.fail('task failed to complete');
    }
    const base = '/api/projects/research/runs';
    const current = await request(base, 'POST', { prompt: '原始检索' }, 202);
    await completed(base + '/' + current.id);
    await request(base + '/' + current.id, 'PATCH', { title: '先前研究', archived: true });
    const other = '/api/projects/' + (await request('/api/projects', 'POST', { name: '其他项目' }, 201)).id + '/runs';
    await request(other, 'POST', { prompt: '拒绝跨项目', references: [current.id] }, 400);
    let target;
    if (executable) {
      browser = await chromium.launch({ executablePath: executable, chromiumSandbox: true });
      const ui = await browser.newPage();
      await ui.goto(origin);
      await ui.locator('#show-archived').check();
      await ui.getByRole('button', { name: /先前研究/ }).click();
      await ui.getByRole('button', { name: '引用结果' }).click();
      await ui.getByRole('button', { name: '移除参考任务 先前研究' }).waitFor();
      await ui.locator('#prompt').fill('汇总研究');
      const [created] = await Promise.all([
        ui.waitForResponse(response => response.url() === origin + base && response.request().method() === 'POST'),
        ui.locator('#start-task').click(),
      ]);
      assert.equal(created.status(), 202);
      target = await created.json();
      const link = ui.locator('#run-references').getByRole('button', { name: '先前研究（节选）' });
      await link.click();
      await ui.getByRole('heading', { name: '先前研究', exact: true }).waitFor();
      assert.equal(await ui.locator('#task-references').isHidden(), true);
    } else target = await request(base, 'POST', { prompt: '汇总研究', references: [current.id, current.id] }, 202);
    const run = await completed(base + '/' + target.id);
    assert.equal(run.parent, null);
    assert.deepEqual(run.preferences.references, [{ id: current.id, title: '先前研究', excerpt: true }]);
    const prompt = calls[1].messages.at(-1).content;
    const [reference] = JSON.parse(prompt.slice(prompt.indexOf('[{"id"')));
    assert.match(reference.result, /项目纳入研究 17 篇/);
    assert.equal(reference.result.length, 8000);
  });
