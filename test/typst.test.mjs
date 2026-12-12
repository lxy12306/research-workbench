import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createWorkbench } from '../server.mjs';

const binary = process.env.YANLU_TYPST || fileURLToPath(new URL(process.platform === 'win32' ? '../tools/typst.exe' : '../tools/typst', import.meta.url));
const browserPath = [process.env.YANLU_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(path => path && existsSync(path));

test('Typst compiles included project sources and opens a PDF with its stored manuscript',
  { timeout: 30_000, skip: !existsSync(binary) }, async t => {
    const temp = await realpath(tmpdir());
    const directory = await mkdtemp(join(temp, 'yanlu-typst-test-'));
    const app = createWorkbench({ directory, env: { YANLU_TYPST: binary } });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === temp && basename(path).startsWith('yanlu-typst-test-')) await rm(path, { recursive: true, force: true });
    });
    const origin = await app.listen(0);
    const base = origin + '/api/projects/research';
    const source = '= Research Results\n#include "parts/methods.typ"\n\nThe cited work @paper1.\n#bibliography("references.bib")\n';
    const request = async (path, input, status) => {
      const response = await fetch(base + path, input === undefined ? undefined : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
      });
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result;
    };
    await request('/drafts', { name: 'methods.typ', folder: 'paper/parts', text: 'A nested project method appears here.\n' }, 201);
    await request('/papers', { doi: '10.1234/sample', title: 'Auditable Reference', authors: ['A. Author'], year: 2022 }, 201);
    const job = await request('/drafts/compile', { name: 'results.typ', folder: 'paper', text: source }, 202);
    let result;
    for (let attempt = 0; attempt < 120; attempt++) {
      result = await request('/compilations/' + job.id, undefined, 200);
      if (result.status !== 'running') break;
      await delay(80);
    }
    assert.equal(result.status, 'completed', result.error);
    assert.equal(result.file.folder, 'paper');
    assert.equal(result.file.name, 'results.pdf');
    assert.equal(result.hasSync, false);
    const pdf = '/files/' + result.file.id;
    const text = await request(pdf + '/text', undefined, 200);
    assert.match(text.text, /A nested project method appears here/);
    assert.match(text.text, /Auditable Reference/);
    const snapshot = await request(pdf + '/sync', undefined, 200);
    assert.equal(snapshot.engine, 'typst');
    assert.equal(snapshot.source, source);
    if (!browserPath) return;
    browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(7000);
    await page.goto(origin);
    await page.getByRole('button', { name: 'paper/results.pdf', exact: true }).click();
    await page.locator('#latex-pdf').waitFor();
    assert.equal(await page.locator('#latex-text').inputValue(), source);
    assert.equal(await page.locator('#latex-name').inputValue(), 'results.typ');
    assert.equal(await page.locator('#latex-synced').isHidden(), true);
  });
