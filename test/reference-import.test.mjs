import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { createWorkbench } from '../server.mjs';

const executable = [process.env.YANLU_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(path => path && existsSync(path));

test('library imports BibTeX and RIS without replacing duplicate records or losing citation keys', { timeout: 25_000 }, async t => {
  const temporary = await realpath(tmpdir());
  const directory = await mkdtemp(join(temporary, 'yanlu-reference-import-'));
  const app = createWorkbench({ directory, env: {} });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const path = await realpath(directory);
    if (dirname(path) === temporary && basename(path).startsWith('yanlu-reference-import-')) await rm(path, { recursive: true, force: true });
  });
  const origin = await app.listen(0);
  const project = origin + '/api/projects/research';
  const books = String.raw`@article{new-name, title={Duplicate report}, doi={10.1234/trial}}
@book{methods_2022, title={科研方法}, author={Garc{\'i}a, Ada}, publisher={Lab Press}, year={2022}}
@misc{invalid, year={2026}}
@article{roundtrip2025, title={Boundary conditions}, journal={Clinical Tests}, volume={12}, number={3}, pages={45--50}, year={2025}}
@techreport{lab2024, title={Lab dataset}, institution={Evidence Institute}, number={TR-2024-17}, year={2024}}`;
  const reviews = 'TY  - JOUR\r\nTI  - Updated review\r\nDO  - https://doi.org/10.1234/TRIAL\r\nER  -\r\n' +
    'TY  - JOUR\r\nTI  - Independent review  - follow-up\r\nAU  - Smith, Dana\r\nPY  - 2023\r\nUR  - https://example.invalid/review\r\nER  -\r\n';
  const importFile = (value, format) => fetch(project + '/papers/import?format=' + format, {
    method: 'POST', body: value, headers: { 'Content-Type': 'application/octet-stream' },
  });
  const existing = await fetch(project + '/papers', {
    method: 'POST', body: JSON.stringify({ doi: '10.1234/trial', title: 'Saved report' }),
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(existing.status, 201);
  if (executable) {
    browser = await chromium.launch({ executablePath: executable, chromiumSandbox: true });
    const ui = await browser.newPage();
    await ui.goto(origin);
    await ui.locator('[data-tab="library"]').click();
    const [picker] = await Promise.all([ui.waitForEvent('filechooser'), ui.getByRole('button', { name: '导入 BibTeX / RIS' }).click()]);
    await picker.setFiles({ name: 'library.bib', mimeType: 'text/plain', buffer: Buffer.from(books) });
    await ui.getByText(/已导入 3 篇，重复 1 篇，无法导入 1 篇/).waitFor();
    await ui.getByRole('heading', { name: '科研方法', exact: true }).waitFor();
  }
  const bib = await importFile(books, 'bib');
  assert.equal(bib.status, 201);
  const summary = await bib.json();
  assert.equal(summary.added, executable ? 0 : 3);
  assert.equal(summary.duplicates, executable ? 4 : 1);
  assert.equal(summary.rejected[0]?.row, 3);
  const ris = await importFile(reviews, 'ris');
  assert.equal(ris.status, 201);
  assert.deepEqual(await ris.json(), { added: 1, duplicates: 1, rejected: [] });
  assert.equal((await importFile(Buffer.from([0xff, 0x00]), 'bib')).status, 400);
  const { papers } = await fetch(project).then(response => response.json());
  assert.equal(papers.length, 5);
  assert.equal(papers.find(paper => paper.doi).title, 'Saved report');
  assert.deepEqual(papers.find(paper => paper.title === '科研方法').authors, ['Ada García']);
  assert.equal(papers.find(paper => paper.title === 'Independent review  - follow-up').url, 'https://example.invalid/review');
  const bibliography = await fetch(project + '/papers/bib').then(response => response.text());
  assert.match(bibliography, /@book\{methods_2022,[\s\S]*?publisher = \{Lab Press\}/);
  assert.match(bibliography, /author = \{García, Ada\}/);
  const article = /@article\{roundtrip2025,([\s\S]*?)\n\}/.exec(bibliography)?.[1];
  assert.match(article, /journal = \{Clinical Tests\}/);
  assert.match(article, /volume = \{12\}/);
  assert.match(article, /number = \{3\}/);
  assert.match(article, /pages = \{45--50\}/);
  const report = /@techreport\{lab2024,([\s\S]*?)\n\}/.exec(bibliography)?.[1];
  assert.match(report, /institution = \{Evidence Institute\}/);
  assert.match(report, /number = \{TR-2024-17\}/);
});
