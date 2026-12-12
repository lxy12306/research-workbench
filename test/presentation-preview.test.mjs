import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { zipSync } from 'fflate';
import { chromium } from 'playwright-core';
import { createWorkbench } from '../server.mjs';

const browserPath = [process.env.YANLU_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(path => path && existsSync(path));
const p = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const a = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships';

function deck() {
  const slide = (title, body, graphic = '') => `<p:sld xmlns:p="${p}" xmlns:a="${a}" xmlns:r="${r}"><p:cSld><p:spTree>` +
    '<p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>' +
    `<p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp>` +
    `<p:sp><p:txBody><a:p><a:r><a:t>${body}</a:t></a:r></a:p></p:txBody></p:sp>` + graphic + '</p:spTree></p:cSld></p:sld>';
  const links = items => `<Relationships xmlns="${relationships}">` + items.join('') + '</Relationships>';
  const link = (id, type, target, external = false) => `<Relationship Id="${id}" Type="${r}/${type}" Target="${target}"${external ? ' TargetMode="External"' : ''}/>`;
  const entries = {
    'ppt/presentation.xml': `<p:presentation xmlns:p="${p}" xmlns:r="${r}"><p:sldIdLst><p:sldId id="257" r:id="second"/><p:sldId id="256" r:id="first"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': links([link('first', 'slide', 'slides/slide1.xml'), link('second', 'slide', 'slides/slide2.xml')]),
    'ppt/slides/slide1.xml': slide('研究结论', '第二页的发现'),
    'ppt/slides/slide2.xml': slide('项目方法', '第一页的研究设计',
      '<p:pic><p:nvPicPr><p:cNvPr descr="结果示意"/></p:nvPicPr><p:blipFill><a:blip r:embed="picture"/></p:blipFill></p:pic>' +
      '<p:pic><p:blipFill><a:blip r:embed="external"/></p:blipFill></p:pic>'),
    'ppt/slides/_rels/slide2.xml.rels': links([link('picture', 'image', '../media/figure.png'), link('external', 'image', 'https://example.invalid/external.png', true)]),
  };
  const files = Object.fromEntries(Object.entries(entries).map(([name, value]) => [name, Buffer.from(value)]));
  files['ppt/media/figure.png'] = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==', 'base64');
  return zipSync(files);
}

test('PowerPoint previews text and local pictures in the slide relationship order', { timeout: 25_000 }, async t => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-slides-test-'));
  const app = createWorkbench({ directory, env: {} });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const path = await realpath(directory);
    if (dirname(path) === temp && basename(path).startsWith('yanlu-slides-test-')) await rm(path, { recursive: true, force: true });
  });
  const origin = await app.listen(0);
  const project = origin + '/api/projects/research';
  const original = deck();
  const response = await fetch(project + '/files?name=review.pptx', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: original,
  });
  assert.equal(response.status, 201);
  const slides = await response.json();
  const url = project + '/files/' + slides.id;
  const preview = await fetch(url + '/presentation');
  assert.equal(preview.status, 200);
  const html = await preview.text();
  assert.match(html, /<h1>项目方法<\/h1>/);
  assert.match(html, /data:image\/png;base64/);
  assert.doesNotMatch(html, /example\.invalid/);
  const text = await fetch(url + '/text').then(response => response.json());
  assert.match(text.text, /幻灯片 1\n项目方法[\s\S]*幻灯片 2\n研究结论/);
  assert.equal((await fetch(url + '/presentation?page=3')).status, 400);
  const archived = await fetch(url).then(response => response.arrayBuffer());
  assert.deepEqual(Buffer.from(archived), Buffer.from(original));
  if (!browserPath) return;
  browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(8500);
  await page.goto(origin);
  await page.getByRole('button', { name: 'review.pptx', exact: true }).click();
  const view = page.frameLocator('#preview-media');
  await view.getByRole('heading', { name: '项目方法' }).waitFor();
  const picture = view.getByRole('img', { name: '结果示意' });
  assert.equal(await picture.evaluate(async element => { await element.decode(); return element.naturalWidth; }), 2);
  await view.getByRole('link', { name: '下一页' }).click();
  await view.getByRole('heading', { name: '研究结论' }).waitFor();
});
