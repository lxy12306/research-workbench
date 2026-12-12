import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { createWorkbench } from '../server.mjs';

const browserPath = [process.env.YANLU_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(path => path && existsSync(path));

test('sequence text preview pages through inert FASTA and validates multiline FASTQ', { timeout: 25_000 }, async t => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-sequence-fixture-'));
  const app = createWorkbench({ directory, env: {} });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const path = await realpath(directory);
    if (dirname(path) === temp && basename(path).startsWith('yanlu-sequence-fixture-')) await rm(path, { recursive: true, force: true });
  });
  const origin = await app.listen(0);
  const project = origin + '/api/projects/research';
  async function upload(name, body) {
    const response = await fetch(project + '/files?name=' + name, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
    });
    assert.equal(response.status, 201);
    return project + '/files/' + (await response.json()).id;
  }
  const input = '>样本 <script>alert(1)</script>\r\nAC GT\r\nNN\r\n' +
    Array.from({ length: 79 }, (_, index) => '>fixture-' + index + '\nACGT\n').join('') + '>最后一条\n' + 'N'.repeat(121) + '\n';
  const fasta = await upload('fixture.fasta', input);
  const first = await fetch(fasta + '/sequence');
  assert.equal(first.status, 200);
  assert.match(first.headers.get('content-security-policy'), /script-src 'none'|default-src 'none'/);
  const body = await first.text();
  assert.match(body, /FASTA · 81 条记录 · 长度 4 至 121/);
  assert.match(body, /样本 &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(body, /<code>ACGTNN<\/code>/);
  assert.doesNotMatch(body, /最后一条/);
  assert.equal(await fetch(fasta).then(response => response.text()), input);
  assert.equal((await fetch(fasta + '/sequence?page=3')).status, 400);
  const good = await upload('reads.fastq', '@one\nAC\nGT\n+one\n@@\n!!\n@two\nNN\n+\n~~\n');
  const valid = await fetch(good + '/sequence');
  assert.equal(valid.status, 200);
  assert.match(await valid.text(), /FASTQ · 2 条记录 · 长度 2 至 4/);
  const bad = await upload('truncated.fq', '@one\nACGT\n+\n!!');
  const invalid = await fetch(bad + '/sequence');
  assert.equal(invalid.status, 400);
  assert.match(await invalid.text(), /质量字符数与序列长度不一致/);
  if (!browserPath) return;
  browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(8500);
  await page.goto(origin);
  await page.getByRole('button', { name: 'fixture.fasta', exact: true }).click();
  const preview = page.frameLocator('#preview-media');
  await preview.getByRole('link', { name: '下一页' }).click();
  await preview.getByText('最后一条').waitFor();
  assert.equal(await preview.locator('tbody code').textContent(), 'N'.repeat(120) + '…');
  await preview.getByRole('link', { name: '上一页' }).click();
  await preview.getByText('样本 <script>alert(1)</script>').waitFor();
});
