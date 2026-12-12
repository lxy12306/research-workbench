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

test('Markdown preview shows a sandboxed rich document with same-project figures and a source toggle',
  { timeout: 22_000 }, async t => {
    const root = await realpath(tmpdir());
    const directory = await mkdtemp(join(root, 'yanlu-markdown-test-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === root && basename(path).startsWith('yanlu-markdown-test-')) await rm(path, { recursive: true, force: true });
    });
    const origin = await app.listen(0);
    const base = origin + '/api/projects/research';
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==', 'base64');
    const upload = await fetch(base + '/files?name=plot.png&folder=report%2Ffigures', {
      method: 'POST', body: image, headers: { 'Content-Type': 'application/octet-stream' },
    });
    assert.equal(upload.status, 201);
    const figure = await upload.json();
    const save = (name, text) => fetch(base + '/drafts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, folder: 'report', text }),
    }).then(response => response.json());
    const chapter = await save('chapter.md', '# 方法与数据\n');
    const source = [
      '[Results section](#findings)', '', '[Details](chapter.md#方法与数据)', '',
      '# Findings', '', '```mermaid', 'flowchart LR', 'A[Sampling] --> B[Analysis]', '```', '',
      '| Group | Count |', '| --- | --- |', '| Control | 12 |', '',
      '![Local figure](./figures/plot.png)', '', '![External illustration](https://example.invalid/figure.png)', '',
      '<b>literal tag</b>', '', '## Findings',
    ].join('\n');
    const created = await save('results.md', source);
    const response = await fetch(base + '/files/' + created.id + '/markdown');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy'), /sandbox.*allow-same-origin/);
    const rendered = await response.text();
    assert.match(rendered, /<h1 id="findings">Findings<\/h1>/);
    assert.match(rendered, /<h2 id="findings-1">Findings<\/h2>/);
    assert.ok(rendered.includes('/files/' + chapter.id + '/markdown#' + encodeURIComponent('方法与数据')));
    assert.ok(rendered.includes('/files/' + created.id + '/diagram?block=0'));
    assert.match(rendered, /<table>/);
    assert.ok(rendered.includes('/files/' + figure.id + '/preview'));
    assert.doesNotMatch(rendered, /src="https:\/\/example\.invalid/);
    assert.ok(rendered.includes('&lt;b&gt;literal tag&lt;/b&gt;'));
    if (!browserPath) return;
    browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
    const ui = await browser.newPage();
    ui.setDefaultTimeout(6500);
    const remote = [];
    ui.on('request', req => { if (new URL(req.url()).hostname === 'example.invalid') remote.push(req.url()); });
    await ui.goto(origin);
    await ui.getByRole('button', { name: 'report/results.md', exact: true }).click();
    const html = ui.frameLocator('#preview-media');
    await html.getByRole('heading', { name: 'Findings', level: 1 }).waitFor();
    const diagramFrame = html.locator('iframe[title="Mermaid 图"]');
    await diagramFrame.scrollIntoViewIfNeeded();
    const diagram = diagramFrame.contentFrame();
    await diagram.locator('main svg').waitFor({ timeout: 12_000 });
    assert.match(await diagram.locator('main svg').textContent(), /Sampling/);
    const inlineImage = html.getByRole('img', { name: 'Local figure' });
    await inlineImage.evaluate(image => image.parentElement.scrollIntoView({ block: 'center' }));
    await inlineImage.waitFor();
    assert.equal(await inlineImage.evaluate(async image => { await image.decode(); return image.naturalWidth; }), 2);
    await html.getByRole('link', { name: 'Results section' }).click();
    assert.equal(await html.locator(':target').textContent(), 'Findings');
    const [details] = await Promise.all([ui.waitForEvent('popup'), html.getByRole('link', { name: 'Details' }).click()]);
    assert.equal(await details.locator(':target').textContent(), '方法与数据');
    await details.close();
    assert.deepEqual(remote, []);
    await ui.locator('#preview-markdown-toggle').click();
    const sourceView = ui.locator('#preview-text');
    await sourceView.waitFor({ state: 'visible' });
    assert.equal(await sourceView.textContent(), source);
    await ui.locator('#preview-markdown-toggle').click();
    await html.getByRole('heading', { name: 'Findings', level: 1 }).waitFor();
  });

test('standalone Mermaid preview uses the local library and exposes syntax errors within its isolated frame',
  { timeout: 22_000 }, async t => {
    const root = await realpath(tmpdir());
    const directory = await mkdtemp(join(root, 'yanlu-diagram-test-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === root && basename(path).startsWith('yanlu-diagram-test-')) await rm(path, { recursive: true, force: true });
    });
    const origin = await app.listen(0);
    const base = origin + '/api/projects/research';
    const upload = async (name, body) => {
      const response = await fetch(base + '/files?' + new URLSearchParams({ name }), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
      });
      assert.equal(response.status, 201);
      return response.json();
    };
    const source = 'sequenceDiagram\n    participant A as 实验室\n    participant B as 仓库\n    A->>B: 数据文件\n';
    const workflow = await upload('workflow.mmd', source);
    const invalid = await upload('invalid.mmd', 'not a Mermaid diagram');
    const preview = await fetch(base + '/files/' + workflow.id + '/diagram');
    assert.equal(preview.status, 200);
    assert.match(preview.headers.get('content-security-policy'), /default-src 'none'.*sandbox allow-scripts$/);
    assert.doesNotMatch(preview.headers.get('content-security-policy'), /allow-same-origin/);
    assert.equal((await fetch(origin + '/mermaid.bundle.js')).status, 200);
    if (!browserPath) return;
    browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
    const ui = await browser.newPage();
    const observed = [];
    ui.on('request', request => observed.push(request.url()));
    await ui.goto(origin);
    await ui.getByRole('button', { name: 'workflow.mmd', exact: true }).click();
    const frame = ui.frameLocator('#preview-media');
    const figure = frame.locator('main svg');
    await figure.waitFor();
    assert.match(await figure.textContent(), /实验室/);
    await ui.locator('#preview-markdown-toggle').click();
    assert.equal(await ui.locator('#preview-text').textContent(), source);
    await ui.locator('#preview-dialog [data-close="preview-dialog"]').click();
    const [invalidFrame] = await Promise.all([
      ui.waitForEvent('framenavigated', { predicate: target => target.url() === base + '/files/' + invalid.id + '/diagram' }),
      ui.getByRole('button', { name: 'invalid.mmd', exact: true }).click(),
    ]);
    await invalidFrame.getByText('无法渲染 Mermaid 图。请检查语法与图的大小。', { exact: true }).waitFor({ timeout: 6500 });
    assert.ok(observed.every(url => url.startsWith(origin + '/')), observed.join('\n'));
  });

test('standalone SVG and Markdown SVG images render in image mode with project scope',
  { timeout: 22_000 }, async t => {
    const root = await realpath(tmpdir());
    const directory = await mkdtemp(join(root, 'yanlu-svg-test-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === root && basename(path).startsWith('yanlu-svg-test-')) await rm(path, { recursive: true, force: true });
    });
    const origin = await app.listen(0);
    const project = origin + '/api/projects/research';
    const bytes = '<?xml version="1.0"?>\n<!-- project diagram -->\n' +
      '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20">' +
      '<rect width="20" height="20" fill="#38a"/><image href="https://example.invalid/photo.png" width="10" height="10"/></svg>';
    const figure = await fetch(project + '/files?name=plot.svg', {
      method: 'POST', body: bytes, headers: { 'Content-Type': 'application/octet-stream' },
    }).then(response => response.json());
    const response = await fetch(project + '/files/' + figure.id + '/preview');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/svg+xml');
    assert.match(response.headers.get('content-security-policy'), /default-src 'none'.*sandbox$/);
    assert.equal(await response.text(), bytes);
    await fetch(project + '/drafts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'plot-notes.md', text: '![Project vector](plot.svg)' }),
    });
    if (!browserPath) return;
    browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
    const ui = await browser.newPage();
    ui.setDefaultTimeout(10_000);
    const outbound = [];
    ui.on('request', request => { if (request.url().startsWith('https://example.invalid/')) outbound.push(request.url()); });
    await ui.goto(origin);
    await ui.getByRole('button', { name: 'plot.svg', exact: true }).click();
    const vector = ui.frameLocator('#preview-media').getByRole('img', { name: 'SVG 图', exact: true });
    assert.equal(await vector.evaluate(async image => { await image.decode(); return image.naturalWidth; }), 20);
    await ui.locator('#preview-dialog [data-close="preview-dialog"]').click();
    await ui.getByRole('button', { name: 'plot-notes.md', exact: true }).click();
    const inline = ui.frameLocator('#preview-media').getByRole('img', { name: 'Project vector' });
    assert.equal(await inline.evaluate(async image => { await image.decode(); return image.naturalWidth; }), 20);
    assert.deepEqual(outbound, []);
  });
