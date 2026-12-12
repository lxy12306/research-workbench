import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { unzipSync, zipSync } from 'fflate';
import { chromium } from 'playwright-core';
import { DOMParser } from '@xmldom/xmldom';
import { extractRawText } from 'mammoth';
import { createWorkbench } from '../server.mjs';

const browserPath = [process.env.YANLU_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(path => path && existsSync(path));
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const pkg = 'http://schemas.openxmlformats.org/package/2006/relationships';
const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/';

function manuscript() {
  const xml = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '</Types>',
    '_rels/.rels': `<Relationships xmlns="${pkg}"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/_rels/document.xml.rels': `<Relationships xmlns="${pkg}"><Relationship Id="rId2" Type="${rel}/styles" Target="styles.xml"/>` +
      `<Relationship Id="rId3" Type="${rel}/hyperlink" Target="https://example.invalid/source" TargetMode="External"/>` +
      `<Relationship Id="rId4" Type="${rel}/image" Target="media/plot.png"/></Relationships>`,
    'word/styles.xml': `<w:styles xmlns:w="${word}"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`,
    'word/document.xml': `<w:document xmlns:w="${word}" xmlns:r="${rel}" xmlns:wp="${drawing}wordprocessingDrawing" xmlns:a="${drawing}main" xmlns:pic="${drawing}picture"><w:body>` +
      '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>研究结果</w:t></w:r></w:p>' +
      '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>加粗结论</w:t></w:r><w:hyperlink r:id="rId3"><w:r><w:t>原文</w:t></w:r></w:hyperlink></w:p>' +
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>样本数 42</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
      '<w:p><w:r><w:drawing><wp:inline><wp:docPr id="4" name="Figure" descr="项目图片"/>' +
      '<a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId4"/></pic:blipFill></pic:pic></a:graphicData></a:graphic>' +
      '</wp:inline></w:drawing></w:r></w:p></w:body></w:document>',
  };
  const parts = Object.fromEntries(Object.entries(xml).map(([name, value]) => [name, Buffer.from(value)]));
  parts['word/media/plot.png'] = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==', 'base64');
  return zipSync(parts);
}

test('Word preview displays formatted project documents and embedded pictures in a scriptless frame',
  { timeout: 38_000 }, async t => {
    const root = await realpath(tmpdir());
    const directory = await mkdtemp(join(root, 'yanlu-word-test-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === root && basename(path).startsWith('yanlu-word-test-')) await rm(path, { recursive: true, force: true });
    });
    const origin = await app.listen(0);
    const project = origin + '/api/projects/research';
    const original = manuscript();
    const upload = async (name, body) => {
      const response = await fetch(project + '/files?' + new URLSearchParams({ name }), {
        method: 'POST', body, headers: { 'Content-Type': 'application/octet-stream' },
      });
      assert.equal(response.status, 201);
      return response.json();
    };
    const file = await upload('稿件.docx', original);
    const damaged = await upload('damaged.docx', 'unreadable document');
    const url = project + '/files/' + file.id;
    const preview = await fetch(url + '/word');
    assert.equal(preview.status, 200, await preview.clone().text());
    assert.doesNotMatch(preview.headers.get('content-security-policy'), /allow-scripts/);
    const html = await preview.text();
    assert.match(html, /<h1>研究结果<\/h1>/);
    assert.match(html, /<strong>加粗结论<\/strong>/);
    assert.match(html, /<table>/);
    assert.match(html, /data:image\/png;base64/);
    const raw = await fetch(url + '/text').then(response => response.json());
    assert.match(raw.text, /样本数 42/);
    const downloaded = await fetch(url).then(response => response.arrayBuffer());
    assert.deepEqual(Buffer.from(downloaded), Buffer.from(original));
    const unreadable = await fetch(project + '/files/' + damaged.id + '/word');
    assert.equal(unreadable.status, 400);
    assert.match(await unreadable.text(), /无法读取此 Word 文档/);
    if (!browserPath) return;
    browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(14_000);
    const outbound = [];
    page.on('request', request => { if (request.url().startsWith('https://example.invalid/')) outbound.push(request.url()); });
    await page.goto(origin);
    await page.getByRole('button', { name: '稿件.docx', exact: true }).click();
    const view = page.frameLocator('#preview-media');
    await view.getByRole('heading', { name: '研究结果' }).waitFor();
    assert.equal(await view.getByRole('link', { name: '原文' }).getAttribute('rel'), 'noopener noreferrer');
    const image = view.getByRole('img', { name: '项目图片' });
    await image.evaluate(element => element.scrollIntoView());
    assert.equal(await image.evaluate(async element => { await element.decode(); return element.naturalWidth; }), 2);
    assert.deepEqual(outbound, []);
  });

test('Word edits preserve run formatting, original document bytes, protected fields and concurrent versions',
  { timeout: 55_000, skip: !browserPath }, async t => {
    const root = await realpath(tmpdir());
    const directory = await mkdtemp(join(root, 'yanlu-word-edit-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === root && basename(path).startsWith('yanlu-word-edit-')) await rm(path, { recursive: true, force: true });
    });
    const origin = await app.listen(0);
    const project = origin + '/api/projects/research/files';
    async function upload(name, data) {
      const response = await fetch(project + '?' + new URLSearchParams({ name }), {
        method: 'POST', body: data, headers: { 'Content-Type': 'application/octet-stream' },
      });
      assert.equal(response.status, 201);
      return project + '/' + (await response.json()).id;
    }
    async function change(path, input, status) {
      const response = await fetch(path + '/paragraphs', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
      });
      assert.equal(response.status, status, await response.clone().text());
      return response.json();
    }
    const parts = unzipSync(manuscript());
    const source = '\ufeff<?xml version="1.0" encoding="UTF-8"?>\r\n' + Buffer.from(parts['word/document.xml']).toString()
      .replace('<w:t>加粗结论', '<w:t xml:space="default">加粗结论')
      .replace('</w:body>', [
        '<w:p><w:r><w:fldChar w:fldCharType="begin"/><w:instrText>TOC</w:instrText></w:r></w:p>',
        '<w:p><w:r><w:t>自动字段结果</w:t></w:r></w:p>',
        '<w:p><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>',
        '<w:sdt><w:sdtContent><w:p><w:r><w:t>控件</w:t></w:r></w:p></w:sdtContent></w:sdt>',
        '<w:p><w:r><w:t /></w:r></w:p>',
        ...Array.from({ length: 36 }, (_value, index) => '<w:p><w:r><w:t>数据 ' + index + '</w:t></w:r></w:p>'),
        '</w:body>',
      ].join('\r\n'));
    parts['word/document.xml'] = Buffer.from(source);
    const bytes = zipSync(parts);
    const file = await upload('研究手稿.docx', bytes);
    const get = async query => {
      const response = await fetch(file + '/paragraphs' + query);
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    };
    const first = await get('');
    assert.equal(first.pages, 2);
    assert.deepEqual(first.paragraphs.slice(0, 4).map(item => item.index), [1, 2, 3, 8]);
    assert.equal((await get('?page=2')).paragraphs.length, 4);
    assert.deepEqual((await get('?index=2')).segments, ['加粗结论', '原文']);
    await change(file, { index: 6, changes: [{ segment: 1, text: 'erroneous' }] }, 400);
    await change(file, { index: 2, changes: [{ segment: 1, text: 'bad\nrow' }] }, 400);
    await change(file, { index: 2, changes: [{ segment: 1, text: '加粗结论' }] }, 400);
    const signed = await upload('signed.docx', zipSync({ ...parts, '_xmlsignatures/origin.sigs': Buffer.alloc(0) }));
    assert.equal((await fetch(signed + '/paragraphs')).status, 400);
    const links = Buffer.from(parts['word/_rels/document.xml.rels']).toString().replace('</Relationships>',
      `<Relationship Id="settings" Type="${rel}/settings" Target="../custom/document-settings.xml"/></Relationships>`);
    const protectedParts = { ...parts, 'word/_rels/document.xml.rels': Buffer.from(links),
      'custom/document-settings.xml': Buffer.from(`<q:settings xmlns:q="${word}"><q:documentProtection q:edit="readOnly" q:enforcement="1"/></q:settings>`) };
    const restricted = await upload('read-only.docx', zipSync(protectedParts));
    assert.equal((await fetch(restricted + '/paragraphs')).status, 400);
    assert.match((await change(restricted, { index: 2, changes: [{ segment: 1, text: 'no update' }] }, 400)).error, /编辑保护/);
    const rootLinks = Buffer.from(parts['_rels/.rels']).toString().replace('</Relationships>',
      `<Relationship Id="sig" Type="${pkg}/digital-signature/origin" Target="another/signature.sigs"/></Relationships>`);
    const alternateSignature = await upload('signed-alternate.docx', zipSync({ ...parts,
      '_rels/.rels': Buffer.from(rootLinks), 'another/signature.sigs': Buffer.alloc(0) }));
    assert.equal((await fetch(alternateSignature + '/paragraphs')).status, 400);

    browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
    const page = await browser.newPage();
    await page.goto(origin);
    await page.getByRole('button', { name: '研究手稿.docx', exact: true }).click();
    await page.getByRole('button', { name: '编辑 Word 正文' }).click();
    const editor = page.locator('#word-editor');
    await editor.getByRole('button', { name: '下一组' }).click();
    await editor.getByText('2 / 2', { exact: true }).waitFor();
    await editor.getByRole('button', { name: '上一组' }).click();
    await editor.getByText('1 / 2', { exact: true }).waitFor();
    await editor.getByLabel('正文段落').selectOption('2');
    const field = editor.getByRole('textbox', { name: '文字片段 1', exact: true });
    const replacement = ' 统计 🚀 & <试验> ';
    await field.fill(replacement);
    page.once('dialog', dialog => dialog.dismiss());
    await editor.getByLabel('正文段落').selectOption('3');
    assert.equal(await field.inputValue(), replacement);
    const response = page.waitForResponse(res => res.url() === file + '/paragraphs' && res.request().method() === 'POST');
    await editor.getByRole('button', { name: '保存 Word 新版本' }).click();
    const saved = await response;
    assert.equal(saved.status(), 201, await saved.text());
    const updatedPath = project + '/' + (await saved.json()).id;
    await editor.waitFor({ state: 'hidden' });
    await page.frameLocator('#preview-media').getByText('统计 🚀 & <试验>').waitFor();
    const updatedBytes = new Uint8Array(await fetch(updatedPath).then(res => res.arrayBuffer()));
    const updated = unzipSync(updatedBytes);
    assert.deepEqual(Object.keys(updated).sort(), Object.keys(parts).sort());
    for (const key of Object.keys(parts)) {
      if (key === 'word/document.xml') continue;
      assert.deepEqual(Buffer.from(updated[key]), Buffer.from(parts[key]), key);
    }
    const expected = source.replace('xml:space="default">加粗结论', 'xml:space="preserve"> 统计 🚀 &amp; &lt;试验&gt; ');
    assert.equal(Buffer.from(updated['word/document.xml']).toString(), expected);
    assert.deepEqual(Buffer.from(await fetch(file).then(res => res.arrayBuffer())), Buffer.from(bytes));
    await change(file, { index: 3, changes: [{ segment: 1, text: 'stale' }] }, 409);
    const empty = await change(updatedPath, { index: 8, changes: [{ segment: 1, text: '填充空白' }] }, 201);
    const changedEmpty = unzipSync(new Uint8Array(await fetch(project + '/' + empty.id).then(res => res.arrayBuffer())));
    assert.equal(Buffer.from(changedEmpty['word/document.xml']).toString(), expected.replace('<w:t />', '<w:t >填充空白</w:t>'));
  });

test('Word tracked edits preserve prior revisions and accept or reject without losing formatting', {
  timeout: 35_000,
}, async t => {
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, 'yanlu-word-track-'));
  const app = createWorkbench({ directory, env: {} });
  t.after(async () => {
    await app.close();
    const path = await realpath(directory);
    if (dirname(path) === root && basename(path).startsWith('yanlu-word-track-')) await rm(path, { recursive: true, force: true });
  });
  const endpoint = (await app.listen(0)) + '/api/projects/research/files';
  const parts = unzipSync(manuscript());
  const prior = '<w:r><w:rPr><w:b/><w:rPrChange w:id="19" w:author="Alice"><w:rPr/></w:rPrChange></w:rPr><w:t>保持格式</w:t></w:r>';
  const oldInsertion = '<w:ins w:author="Alice" w:id="001"><w:r><w:t>原有修订</w:t></w:r></w:ins>';
  const source = Buffer.from(parts['word/document.xml']).toString().replace('<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>加粗结论',
    '<w:p>' + prior + oldInsertion + '<w:r><w:rPr><w:b/></w:rPr><w:t>加粗结论');
  parts['word/document.xml'] = Buffer.from(source);
  parts['word/settings.xml'] = Buffer.from('<w:settings xmlns:w="' + word + '"><w:trackRevisions/></w:settings>');
  parts['word/_rels/document.xml.rels'] = Buffer.from(Buffer.from(parts['word/_rels/document.xml.rels']).toString()
    .replace('</Relationships>', '<Relationship Id="settings" Type="' + rel + '/settings" Target="settings.xml"/></Relationships>'));
  const original = Buffer.from(zipSync(parts));
  const uploaded = await fetch(endpoint + '?name=tracked.docx', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: original,
  });
  assert.equal(uploaded.status, 201);
  const file = endpoint + '/' + (await uploaded.json()).id;
  const selection = await fetch(file + '/paragraphs?index=2');
  assert.equal(selection.status, 200);
  assert.deepEqual(await selection.json(), { index: 2, trackRevisions: true, segments: ['加粗结论', '原文'] });
  const changed = await fetch(file + '/paragraphs', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ index: 2, author: 'Impersonated', changes: [{ segment: 1, text: '加粗结果' }, { segment: 2, text: '论文' }] }),
  });
  assert.equal(changed.status, 201, await changed.clone().text());
  const saved = await fetch(endpoint + '/' + (await changed.json()).id);
  const bytes = Buffer.from(await saved.arrayBuffer());
  const next = unzipSync(bytes);
  const edited = Buffer.from(next['word/document.xml']).toString();
  assert.equal(edited.split(prior).length, 2);
  assert.equal(edited.split(oldInsertion).length, 2);
  assert.deepEqual(Buffer.from(next['word/settings.xml']), Buffer.from(parts['word/settings.xml']));
  const doc = new DOMParser().parseFromString(edited, 'application/xml');
  const revisions = ['ins', 'del'].flatMap(kind => [...doc.getElementsByTagNameNS(word, kind)]);
  assert.equal(new Set(revisions.map(node => BigInt(node.getAttributeNS(word, 'id')))).size, 5);
  const newest = revisions.filter(node => node.getAttributeNS(word, 'author') === '本机用户');
  assert.equal(newest.length, 4);
  assert.ok(newest.filter(node => node.parentNode.localName === 'p').every(node => node.getElementsByTagNameNS(word, 'b').length === 1));
  assert.ok(newest.filter(node => node.parentNode.localName === 'hyperlink').every(node => node.parentNode.getAttributeNS(rel, 'id') === 'rId3'));
  const accepted = await extractRawText({ buffer: bytes });
  assert.match(accepted.value, /保持格式原有修订加粗结果论文/);
  for (const decision of ['accept', 'reject']) {
    const branch = await fetch(endpoint + '?name=' + decision + '.docx', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes,
    });
    assert.equal(branch.status, 201);
    const start = endpoint + '/' + (await branch.json()).id;
    let current = start;
    const listing = await fetch(start + '/revisions');
    assert.equal(listing.status, 200);
    const { revisions: listed } = await listing.json();
    const entries = listed.filter(entry => entry.author === '本机用户').reverse();
    assert.equal(entries.length, 4);
    const resolve = (version, index) => fetch(version + '/revisions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ index, decision }),
    });
    for (const entry of entries) {
      const reviewed = await resolve(current, entry.index);
      assert.equal(reviewed.status, 201, await reviewed.clone().text());
      current = endpoint + '/' + (await reviewed.json()).id;
    }
    assert.equal((await resolve(start, entries[0].index)).status, 409);
    const { revisions: remaining } = await (await fetch(current + '/revisions')).json();
    assert.deepEqual(remaining.map(entry => [entry.author, entry.kind]), [['Alice', 'rPrChange'], ['Alice', 'ins']]);
    const output = Buffer.from(await (await fetch(current)).arrayBuffer());
    const outputParts = unzipSync(output);
    assert.ok(Buffer.from(outputParts['word/document.xml']).toString().includes(prior));
    const result = await extractRawText({ buffer: output });
    assert.match(result.value, decision === 'accept' ? /保持格式原有修订加粗结果论文/ : /保持格式原有修订加粗结论原文/);
    assert.deepEqual(Buffer.from(await (await fetch(start)).arrayBuffer()), bytes);
  }
  assert.deepEqual(Buffer.from(await (await fetch(file)).arrayBuffer()), original);
});

test('Word review keeps current formatting on accept and restores previous formatting on reject', {
  timeout: 45_000,
}, async t => {
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, 'yanlu-word-format-'));
  const app = createWorkbench({ directory, env: {} });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const target = await realpath(directory);
    if (dirname(target) === root && basename(target).startsWith('yanlu-word-format-')) await rm(target, { recursive: true, force: true });
  });
  const origin = await app.listen(0);
  const endpoint = origin + '/api/projects/research/files';
  const parts = unzipSync(manuscript());
  const paragraph = '<w:pPr><w:jc w:val="center"/><w:pPrChange w:id="21" w:author="段落作者" xmlns:old="' + word +
    '"><old:pPr><old:jc old:val="right"/></old:pPr></w:pPrChange></w:pPr>';
  const run = '<w:rPr><w:b/><w:rPrChange w:id="22" w:author="格式作者" xmlns:old="' + word +
    '"><old:rPr><old:i/></old:rPr></w:rPrChange></w:rPr>';
  const combined = '<w:pPr><w:rPr><w:del w:id="31" w:author="另一作者"/></w:rPr>' +
    '<w:pPrChange w:id="32" w:author="保留作者"><w:pPr/></w:pPrChange></w:pPr>';
  const source = Buffer.from(parts['word/document.xml']).toString()
    .replace('<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>加粗结论', '<w:p>' + paragraph + '<w:r>' + run + '<w:t>加粗结论')
    .replace('<w:p><w:r><w:t>样本数 42', '<w:p>' + combined + '<w:r><w:t>样本数 42');
  parts['word/document.xml'] = Buffer.from(source);
  const original = Buffer.from(zipSync(parts));
  async function upload(name) {
    const result = await fetch(endpoint + '?' + new URLSearchParams({ name }), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: original,
    });
    assert.equal(result.status, 201, await result.clone().text());
    return endpoint + '/' + (await result.json()).id;
  }
  async function resolve(file, index, decision) {
    const result = await fetch(file + '/revisions', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ index, decision }) });
    assert.equal(result.status, 201, await result.clone().text());
    return endpoint + '/' + (await result.json()).id;
  }
  for (const decision of ['accept', 'reject']) {
    const name = decision === 'accept' ? '保留现在格式.docx' : '恢复原始格式.docx';
    const originalVersion = await upload(name);
    const { revisions } = await fetch(originalVersion + '/revisions').then(response => response.json());
    assert.deepEqual(revisions.map(({ kind, excerpt }) => [kind, excerpt]),
      [['pPrChange', '加粗结论原文'], ['rPrChange', '加粗结论']]);
    let next;
    if (decision === 'accept' && browserPath) {
      browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
      const page = await browser.newPage();
      await page.goto(origin);
      await page.getByRole('button', { name, exact: true }).click();
      await page.getByRole('button', { name: '审阅 Word 修订', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '审阅 Word 修订' });
      await dialog.getByText('段落格式 · 段落作者', { exact: true }).waitFor();
      await dialog.getByText('文字格式 · 格式作者', { exact: true }).waitFor();
      const [saved] = await Promise.all([
        page.waitForResponse(response => response.url() === originalVersion + '/revisions' && response.request().method() === 'POST'),
        dialog.getByRole('button', { name: '接受修订 1', exact: true }).click(),
      ]);
      assert.equal(saved.status(), 201);
      next = endpoint + '/' + (await saved.json()).id;
    } else {
      next = await resolve(originalVersion, 1, decision);
    }
    const selected = await resolve(next, 1, decision);
    const output = unzipSync(Buffer.from(await (await fetch(selected)).arrayBuffer()));
    for (const [key, bytes] of Object.entries(parts)) {
      if (key !== 'word/document.xml') assert.deepEqual(output[key], bytes);
    }
    const result = Buffer.from(output['word/document.xml']).toString();
    assert.ok(result.includes(combined));
    const document = new DOMParser().parseFromString(result, 'application/xml');
    const alignment = document.getElementsByTagNameNS(word, 'jc')[0].getAttributeNS(word, 'val');
    assert.equal(alignment, decision === 'accept' ? 'center' : 'right');
    assert.equal(document.getElementsByTagNameNS(word, 'b').length, decision === 'accept' ? 1 : 0);
    assert.equal(document.getElementsByTagNameNS(word, 'i').length, decision === 'reject' ? 1 : 0);
    assert.equal(document.getElementsByTagNameNS(word, 't')[1].textContent, '加粗结论');
    assert.deepEqual((await (await fetch(selected + '/revisions')).json()).revisions, []);
    assert.deepEqual(Buffer.from(await (await fetch(originalVersion)).arrayBuffer()), original);
  }
});

test('Word table row and cell revisions preserve content, rejoin vertical merges and protect cross-cell references', {
  timeout: 65_000,
}, async t => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-word-row-'));
  const app = createWorkbench({ directory, env: {} });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const target = await realpath(directory);
    if (dirname(target) === temp && basename(target).startsWith('yanlu-word-row-')) {
      await rm(target, { recursive: true, force: true });
    }
  });
  const origin = await app.listen(0);
  const endpoint = origin + '/api/projects/research/files';
  const packageParts = unzipSync(manuscript());
  const record = Buffer.from(packageParts['word/document.xml']).toString();
  const originalTable = '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>样本数 42</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
  const createDocument = table => record.replace(originalTable, table);
  const createTable = (...rows) => '<w:tbl><w:tblGrid><w:gridCol w:w="1600"/><w:gridCol w:w="2400"/></w:tblGrid>' +
    rows.join('') + '</w:tbl>';
  const cell = (text, properties = '', tail = '') => '<w:tc>' + properties +
    '<w:p><w:r><w:t>' + text + '</w:t></w:r>' + tail + '</w:p></w:tc>';
  const row = (contents, revision = '') => '<w:tr>' + revision + contents + '</w:tr>';
  const first = row(cell('前一行甲') + cell('前一行乙'));
  const last = row(cell('后一行甲') + cell('后一行乙'));
  const makeMark = kind => '<w:' + kind + ' w:id="51" w:author="行作者"/>';
  const buildMarked = (contents, mark) => row(contents, '<w:trPr><w:trHeight w:val="240"/>' + mark + '</w:trPr>');
  const ownRevisions = '<w:ins w:id="22" w:author="文字作者"><w:r><w:rPr><w:b/></w:rPr><w:t>内文修订</w:t></w:r></w:ins>' +
    '<w:hyperlink r:id="rId3"><w:r><w:t>参考链接</w:t></w:r></w:hyperlink>';
  async function upload(name, source) {
    const original = Buffer.from(zipSync({ ...packageParts, 'word/document.xml': Buffer.from(source) }));
    const response = await fetch(endpoint + '?' + new URLSearchParams({ name }), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: original,
    });
    assert.equal(response.status, 201, await response.clone().text());
    return { url: endpoint + '/' + (await response.json()).id, original };
  }
  async function revisions(file) {
    const response = await fetch(file.url + '/revisions');
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).revisions;
  }
  function apply(file, index, decision) {
    return fetch(file.url + '/revisions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ index, decision }),
    });
  }
  async function assertNewVersion(file, response, expected, staleDecision = 'accept') {
    const status = typeof response.status === 'function' ? response.status() : response.status;
    assert.equal(status, 201);
    const latest = endpoint + '/' + (await response.json()).id;
    const contents = unzipSync(Buffer.from(await (await fetch(latest)).arrayBuffer()));
    assert.equal(Buffer.from(contents['word/document.xml']).toString(), expected);
    for (const [key, bytes] of Object.entries(packageParts)) {
      if (key !== 'word/document.xml') assert.deepEqual(contents[key], bytes);
    }
    assert.deepEqual(Buffer.from(await (await fetch(file.url)).arrayBuffer()), file.original);
    assert.equal((await apply(file, 1, staleDecision)).status, 409);
    return { url: latest };
  }
  for (const kind of ['ins', 'del']) {
    for (const decision of ['accept', 'reject']) {
      const mark = makeMark(kind);
      const marked = buildMarked(cell('待审阅行', '', ownRevisions) + cell('同一行的另一格'), mark);
      const source = createDocument(createTable(first, marked, last));
      const file = await upload(kind + '-' + decision + '.docx', source);
      const before = await revisions(file);
      assert.deepEqual(before.map(item => [item.kind, item.author]), [[kind === 'ins' ? 'rowIns' : 'rowDel', '行作者'], ['ins', '文字作者']]);
      const keep = (kind === 'ins') === (decision === 'accept');
      const after = await assertNewVersion(file, await apply(file, before[0].index, decision),
        source.replace(marked, keep ? marked.replace(mark, '') : ''));
      assert.deepEqual((await revisions(after)).map(item => item.author), keep ? ['文字作者'] : []);
    }
  }

  const span = '<w:gridSpan w:val="2"/>';
  const merge = value => '<w:tcPr>' + span + value + '</w:tcPr>';
  const mergeStart = '<w:vMerge w:val="restart"/>';
  const mergeContinue = '<w:vMerge/>';
  const lower = row(cell('延续合并', merge(mergeContinue)));
  const start = buildMarked(cell('合并起点', merge(mergeStart)), makeMark('del'));
  const startSource = createDocument(createTable(first, start, lower, lower, last));
  const startFile = await upload('合并起点.docx', startSource);
  await assertNewVersion(startFile, await apply(startFile, 1, 'accept'),
    createDocument(createTable(first, lower.replace(mergeContinue, mergeStart), lower, last)));

  const middle = buildMarked(cell('合并中间行', merge(mergeContinue)), makeMark('ins'));
  const upper = row(cell('原有合并起点', merge(mergeStart)));
  const middleSource = createDocument(createTable(upper, middle, lower, last));
  const middleFile = await upload('合并中间行.docx', middleSource);
  await assertNewVersion(middleFile, await apply(middleFile, 1, 'reject'),
    createDocument(createTable(upper, lower, last)));

  const only = buildMarked(cell('唯一表格行'), makeMark('ins'));
  const onlyTable = createTable(only);
  const onlySource = createDocument(onlyTable);
  const onlyFile = await upload('最后一行.docx', onlySource);
  await assertNewVersion(onlyFile, await apply(onlyFile, 1, 'reject'), onlySource.replace(onlyTable, ''));

  const propertyChange = '<w:tblPr><w:tblPrChange w:id="44" w:author="表格属性作者"><w:tblPr/></w:tblPrChange></w:tblPr>';
  const propertyTable = createTable(buildMarked(cell('删除前待审阅'), makeMark('del'))).replace('<w:tbl>', '<w:tbl>' + propertyChange);
  const propertySource = createDocument(propertyTable);
  const propertyFile = await upload('表格属性未决.docx', propertySource);
  const propertyRevisions = await revisions(propertyFile);
  assert.equal(propertyRevisions[0].kind, 'tblPrChange');
  const protectedTable = propertyRevisions.find(item => item.kind === 'rowDel');
  assert.equal(protectedTable.blockedAction, 'accept');
  assert.match(protectedTable.blockedReason, /表的属性/);
  assert.equal((await apply(propertyFile, protectedTable.index, 'accept')).status, 400);
  await assertNewVersion(propertyFile, await apply(propertyFile, protectedTable.index, 'reject'), propertySource.replace(makeMark('del'), ''), 'reject');

  const crossing = buildMarked(cell('跨行书签起点', '', '<w:bookmarkStart w:id="18" w:name="spansRows"/>'), makeMark('del'));
  const next = row(cell('跨行书签终点', '', '<w:bookmarkEnd w:id="18"/>'));
  const crossSource = createDocument(createTable(first, crossing, next));
  const crossFile = await upload('跨行范围.docx', crossSource);
  const [revision] = await revisions(crossFile);
  assert.equal(revision.blockedAction, 'accept');
  const refused = await apply(crossFile, 1, 'accept');
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /跨行范围/);
  assert.deepEqual(Buffer.from(await (await fetch(crossFile.url)).arrayBuffer()), crossFile.original);

  const cellMark = (kind, attrs = '') => '<w:' + kind + ' w:id="52" w:author="单元格作者"' + attrs + '/>';
  const cellProperties = markup => '<w:tcPr>' + markup + '</w:tcPr>';
  for (const kind of ['cellIns', 'cellDel']) {
    for (const decision of ['accept', 'reject']) {
      const mark = cellMark(kind);
      const marked = cell('待审阅单元格', cellProperties(mark), ownRevisions);
      const source = createDocument(createTable(first, row(marked + cell('同一行要保留')), last));
      const file = await upload(kind + '-' + decision + '.docx', source);
      assert.deepEqual((await revisions(file)).map(item => [item.kind, item.author]), [[kind, '单元格作者'], ['ins', '文字作者']]);
      const keep = (kind === 'cellIns') === (decision === 'accept');
      const after = await assertNewVersion(file, await apply(file, 1, decision),
        source.replace(marked, keep ? marked.replace(mark, '') : ''));
      assert.deepEqual((await revisions(after)).map(item => item.author), keep ? ['文字作者'] : []);
    }
  }

  const mergeMark = cellMark('cellMerge', ' w:vMerge="cont"');
  const newlyMerged = row(cell('同列上方') + cell('上方未改列'));
  const newlyMergedResult = newlyMerged.replace('<w:tc>', '<w:tc>' + cellProperties(mergeStart));
  const mergeTarget = cell('参与合并', cellProperties(mergeMark));
  const mergeSource = createDocument(createTable(newlyMerged, row(mergeTarget + cell('下方未改列'))));
  const mergeFile = await upload('单元格纵向合并.docx', mergeSource);
  const mergeExpected = mergeSource.replace(newlyMerged, newlyMergedResult)
    .replace(mergeMark, '<w:vMerge w:val="continue"/>');
  assert.deepEqual((await revisions(mergeFile)).map(item => item.kind), ['cellMerge']);
  const rejectedMerge = await upload('拒绝纵向合并.docx', mergeSource);
  await assertNewVersion(rejectedMerge, await apply(rejectedMerge, 1, 'reject'), mergeSource.replace(mergeMark, ''), 'reject');

  const splitMark = cellMark('cellMerge', ' w:vMerge="rest" w:vMergeOrig="cont"');
  const splitSource = createDocument(createTable(upper,
    row(cell('参与拆分', merge(mergeContinue + splitMark))), lower, last));
  for (const decision of ['accept', 'reject']) {
    const file = await upload('纵向拆分-' + decision + '.docx', splitSource);
    const expected = decision === 'accept'
      ? splitSource.replace(mergeContinue + splitMark, '').replace(lower, lower.replace(mergeContinue, mergeStart))
      : splitSource.replace(splitMark, '');
    await assertNewVersion(file, await apply(file, 1, decision), expected, decision);
  }

  const impossibleSource = createDocument(createTable(upper, row(mergeTarget + cell('跨度不一致'))));
  const impossibleFile = await upload('不能改写邻格.docx', impossibleSource);
  assert.deepEqual((await revisions(impossibleFile))[0].blockedActions, ['accept']);
  assert.equal((await apply(impossibleFile, 1, 'accept')).status, 400);
  await assertNewVersion(impossibleFile, await apply(impossibleFile, 1, 'reject'), impossibleSource.replace(mergeMark, ''), 'reject');

  const deletion = cellMark('cellDel');
  const protectedCells = row(cell('跨单元格书签开始', cellProperties(deletion), '<w:bookmarkStart w:id="19" w:name="spansCells"/>') +
    cell('跨单元格书签结束', '', '<w:bookmarkEnd w:id="19"/>'));
  const protectedSource = createDocument(createTable(protectedCells));
  const protectedFile = await upload('跨单元格范围.docx', protectedSource);
  assert.equal((await revisions(protectedFile))[0].blockedAction, 'accept');
  assert.equal((await apply(protectedFile, 1, 'accept')).status, 400);
  await assertNewVersion(protectedFile, await apply(protectedFile, 1, 'reject'), protectedSource.replace(deletion, ''), 'reject');

  const pendingNeighbor = cell('邻格的原属性', cellProperties('<w:tcPrChange w:id="53" w:author="属性作者">' +
    cellProperties(mergeContinue) + '</w:tcPrChange>'));
  const changingGrid = createDocument(createTable(row(cell('左列') + cell('右列', cellProperties(mergeStart))),
    row(cell('删除会移动下一格', cellProperties(deletion)) + pendingNeighbor)));
  const pendingFile = await upload('邻格属性未决.docx', changingGrid);
  const [pendingDeletion] = await revisions(pendingFile);
  assert.equal(pendingDeletion.blockedAction, 'accept');
  assert.equal((await apply(pendingFile, 1, 'accept')).status, 400);
  await assertNewVersion(pendingFile, await apply(pendingFile, 1, 'reject'), changingGrid.replace(deletion, ''), 'reject');

  const rowWithOneCell = row(cell('被删除的合并起点', merge(mergeStart + deletion)));
  const removeCellAndRow = createDocument(createTable(rowWithOneCell, lower, last));
  const removeCellAndRowFile = await upload('删除仅一格的行.docx', removeCellAndRow);
  await assertNewVersion(removeCellAndRowFile, await apply(removeCellAndRowFile, 1, 'accept'),
    createDocument(createTable(lower.replace(mergeContinue, mergeStart), last)));

  if (browserPath) {
    browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
    const page = await browser.newPage();
    await page.goto(origin);
    await page.getByRole('button', { name: '跨行范围.docx', exact: true }).click();
    await page.getByRole('button', { name: '审阅 Word 修订', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '审阅 Word 修订' });
    await dialog.getByText('删除表格行 · 行作者', { exact: true }).waitFor();
    assert.equal(await dialog.getByRole('button', { name: '接受修订 1', exact: true }).isDisabled(), true);
    const [saved] = await Promise.all([
      page.waitForResponse(response => response.url() === crossFile.url + '/revisions' && response.request().method() === 'POST'),
      dialog.getByRole('button', { name: '拒绝修订 1', exact: true }).click(),
    ]);
    await assertNewVersion(crossFile, saved, crossSource.replace(makeMark('del'), ''), 'reject');

    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '单元格纵向合并.docx', exact: true }).click();
    await page.getByRole('button', { name: '审阅 Word 修订', exact: true }).click();
    await dialog.getByText('单元格纵向合并或拆分 · 单元格作者', { exact: true }).waitFor();
    const [merged] = await Promise.all([
      page.waitForResponse(response => response.url() === mergeFile.url + '/revisions' && response.request().method() === 'POST'),
      dialog.getByRole('button', { name: '接受修订 1', exact: true }).click(),
    ]);
    await assertNewVersion(mergeFile, merged, mergeExpected);
  } else {
    await assertNewVersion(crossFile, await apply(crossFile, 1, 'reject'), crossSource.replace(makeMark('del'), ''), 'reject');
    await assertNewVersion(mergeFile, await apply(mergeFile, 1, 'accept'), mergeExpected);
  }
});

test('Word table property revisions restore snapshots and preserve neighbouring revisions and merge topology', {
  timeout: 65_000,
}, async t => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-word-table-properties-'));
  const app = createWorkbench({ directory, env: {} });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const target = await realpath(directory);
    if (dirname(target) === temp && basename(target).startsWith('yanlu-word-table-properties-')) {
      await rm(target, { recursive: true, force: true });
    }
  });
  const origin = await app.listen(0);
  const endpoint = origin + '/api/projects/research/files';
  const parts = unzipSync(manuscript());
  const doc = Buffer.from(parts['word/document.xml']).toString();
  const originalTable = '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>样本数 42</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
  const originalCell = '<w:p><w:r><w:t>表格文字</w:t></w:r></w:p>';
  const cell = (properties = '') => '<w:tc>' + properties + originalCell + '</w:tc>';
  const row = (...contents) => '<w:tr>' + contents.join('') + '</w:tr>';
  const table = (...contents) => '<w:tbl>' + contents.join('') + '</w:tbl>';
  const columns = '<w:gridCol w:w="1200"/><w:gridCol w:w="1500"/><w:gridCol w:w="1600"/>';
  const grid = '<w:tblGrid>' + columns + '</w:tblGrid>';
  const property = (name, markup) => '<w:' + name + '>' + markup + '</w:' + name + '>';
  function history(name, old, attrs = '') {
    const kind = name + 'Change';
    return '<w:' + kind + ' w:id="31" w:author="属性作者"' + attrs + '>' + old + '</w:' + kind + '>';
  }
  const fileSource = markup => doc.replace(originalTable, markup);
  async function upload(name, source) {
    const original = Buffer.from(zipSync({ ...parts, 'word/document.xml': Buffer.from(source) }));
    const response = await fetch(endpoint + '?' + new URLSearchParams({ name }), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: original,
    });
    assert.equal(response.status, 201, await response.clone().text());
    return { url: endpoint + '/' + (await response.json()).id, original };
  }
  async function list(file) {
    const response = await fetch(file.url + '/revisions');
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).revisions;
  }
  function review(file, decision, index = 1) {
    return fetch(file.url + '/revisions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ index, decision }),
    });
  }
  async function checkVersion(file, response, expected) {
    const status = typeof response.status === 'function' ? response.status() : response.status;
    assert.equal(status, 201);
    const latest = endpoint + '/' + (await response.json()).id;
    const output = unzipSync(Buffer.from(await (await fetch(latest)).arrayBuffer()));
    assert.equal(Buffer.from(output['word/document.xml']).toString(), expected);
    const workbook = new DOMParser().parseFromString(expected, 'application/xml');
    assert.ok(Array.from(workbook.getElementsByTagNameNS(word, 't')).some(node => node.textContent === '表格文字'));
    for (const [key, bytes] of Object.entries(parts)) {
      if (key !== 'word/document.xml') assert.deepEqual(output[key], bytes);
    }
    assert.deepEqual(Buffer.from(await (await fetch(file.url)).arrayBuffer()), file.original);
    return { url: latest };
  }
  const exception = '<w:tblPrEx><w:tblW w:type="auto" w:w="0"/></w:tblPrEx>';
  const cases = [
    ['tblPr', '<w:tblW w:type="auto" w:w="0"/>', '<w:tblPr/>', value => table(value, grid, row(cell()))],
    ['tblPrEx', '<w:tblW w:type="auto" w:w="0"/>', '<w:tblPrEx/>', value => table(grid, row(value, cell()))],
    ['tblGrid', columns, '<w:tblGrid>' + columns + '<w:gridCol w:w="500"/></w:tblGrid>', value => table(value, row(cell(), cell(), cell()))],
    ['trPr', '<w:cantSplit/>', '<w:trPr/>', value => table(grid, row(exception, value, cell()))],
    ['tcPr', '<w:gridSpan w:val="2"/><w:shd w:fill="FFFF00"/>',
      '<w:tcPr><w:gridSpan w:val="1"/></w:tcPr>', value => table(grid, row(cell(value), cell()))],
  ];
  for (const [name, now, old, markup] of cases) {
    const change = history(name, old);
    for (const decision of ['accept', 'reject']) {
      const source = fileSource(markup(property(name, now + change)));
      const file = await upload(name + '-' + decision + '.docx', source);
      const [revision] = await list(file);
      assert.equal(revision.kind, name + 'Change');
      assert.equal(revision.blockedAction, undefined);
      const expected = fileSource(markup(decision === 'accept' ? property(name, now) : old));
      const next = await checkVersion(file, await review(file, decision), expected);
      assert.deepEqual(await list(next), []);
    }
  }

  const rowMarker = '<w:ins w:id="45" w:author="独立行作者"/>';
  const overlapping = history('trPr', '<w:trPr/>');
  const sameProperties = fileSource(table(grid, row(property('trPr', rowMarker + overlapping), cell()), row(cell())));
  const simultaneous = await upload('同一属性块的独立修订.docx', sameProperties);
  const [, format] = await list(simultaneous);
  assert.equal(format.blockedAction, 'reject');
  assert.equal((await review(simultaneous, 'reject', format.index)).status, 400);
  const retained = await checkVersion(simultaneous,
    await review(simultaneous, 'accept', format.index), sameProperties.replace(overlapping, ''));
  assert.deepEqual((await list(retained)).map(item => item.kind), ['rowIns']);

  const zero = '<w:gridBefore w:val="0"/>';
  const one = '<w:gridBefore w:val="1"/>';
  const propertyChange = history('trPr', property('trPr', one));
  const restart = property('tcPr', '<w:vMerge w:val="restart"/>');
  const continuation = property('tcPr', '<w:vMerge/>');
  const upper = row(cell(), cell(restart));
  const lower = row(property('trPr', zero + propertyChange), cell(), cell(continuation));
  const shifted = fileSource(table(grid, upper, lower));
  const shiftedFile = await upload('纵向续接保护.docx', shifted);
  assert.equal((await list(shiftedFile))[0].blockedAction, 'reject');
  assert.equal((await review(shiftedFile, 'reject')).status, 400);
  await checkVersion(shiftedFile, await review(shiftedFile, 'accept'), shifted.replace(propertyChange, ''));

  const startingPoint = history('tcPr', restart);
  const middle = property('tcPr', '<w:vMerge/>' + startingPoint);
  const detached = fileSource(table(grid, row(cell(restart)), row(cell(middle)), row(cell(continuation))));
  const detachedFile = await upload('纵向合并起点保护.docx', detached);
  assert.equal((await list(detachedFile))[0].blockedAction, 'reject');
  assert.equal((await review(detachedFile, 'reject')).status, 400);
  await checkVersion(detachedFile, await review(detachedFile, 'accept'), detached.replace(startingPoint, ''));

  const hRestart = '<w:hMerge w:val="restart"/>';
  const hContinue = '<w:hMerge/>';
  const hChange = history('tcPr', '<w:tcPr/>');
  const horizontal = fileSource(table(grid, row(cell(property('tcPr', hRestart + hChange)), cell(property('tcPr', hContinue)))));
  const horizontalFile = await upload('横向续接保护.docx', horizontal);
  assert.equal((await list(horizontalFile))[0].blockedAction, 'reject');
  assert.equal((await review(horizontalFile, 'reject')).status, 400);
  await checkVersion(horizontalFile, await review(horizontalFile, 'accept'), horizontal.replace(hChange, ''));

  const hAnchor = history('tcPr', property('tcPr', hRestart));
  const changedAnchor = cell(property('tcPr', hContinue + hAnchor));
  const horizAnchor = fileSource(table(grid,
    row(cell(property('tcPr', hRestart)), changedAnchor, cell(property('tcPr', hContinue)))));
  const horizAnchorFile = await upload('横向合并起点保护.docx', horizAnchor);
  assert.equal((await list(horizAnchorFile))[0].blockedAction, 'reject');
  assert.equal((await review(horizAnchorFile, 'reject')).status, 400);
  await checkVersion(horizAnchorFile, await review(horizAnchorFile, 'accept'), horizAnchor.replace(hAnchor, ''));

  const shortGrid = history('tblGrid', property('tblGrid', '<w:gridCol w:w="1400"/>'));
  const insufficient = fileSource(table(property('tblGrid', columns + shortGrid), row(cell(), cell())));
  const insufficientFile = await upload('列网格不足.docx', insufficient);
  assert.equal((await list(insufficientFile))[0].blockedAction, 'reject');
  assert.equal((await review(insufficientFile, 'reject')).status, 400);
  await checkVersion(insufficientFile, await review(insufficientFile, 'accept'), insufficient.replace(shortGrid, ''));

  if (browserPath) {
    const browserRevision = history('tcPr', '<old:tcPr><old:vAlign old:val="bottom"/></old:tcPr>', ' xmlns:old="' + word + '"');
    const modern = property('tcPr', '<w:vAlign w:val="center"/>' + browserRevision);
    const browserSource = fileSource(table(grid, row(cell(modern))));
    const browserFile = await upload('单元格格式实际审阅.docx', browserSource);
    browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
    const page = await browser.newPage();
    await page.goto(origin);
    await page.getByRole('button', { name: '单元格格式实际审阅.docx', exact: true }).click();
    await page.getByRole('button', { name: '审阅 Word 修订', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '审阅 Word 修订' });
    await dialog.getByText('单元格属性 · 属性作者', { exact: true }).waitFor();
    const [restored] = await Promise.all([
      page.waitForResponse(response => response.url() === browserFile.url + '/revisions' && response.request().method() === 'POST'),
      dialog.getByRole('button', { name: '拒绝修订 1', exact: true }).click(),
    ]);
    const old = '<old:tcPr xmlns:old="' + word + '"><old:vAlign old:val="bottom"/></old:tcPr>';
    await checkVersion(browserFile, restored, browserSource.replace(modern, old));
  }
});

test('Word review pages across the body, shared headers, footers, notes, and comments and rewrites only the selected component', {
  timeout: 55_000,
}, async t => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-word-stories-'));
  const app = createWorkbench({ directory, env: {} });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const target = await realpath(directory);
    if (dirname(target) === temp && basename(target).startsWith('yanlu-word-stories-')) {
      await rm(target, { recursive: true, force: true });
    }
  });
  const origin = await app.listen(0);
  const endpoint = origin + '/api/projects/research/files';
  const parts = unzipSync(manuscript());
  const prefix = 'application/vnd.openxmlformats-officedocument.wordprocessingml.';
  const headerPath = 'word/components/shared-head.xml';
  const footerPath = 'word/components/bottom.xml';
  const relationshipPath = 'word/_rels/document.xml.rels';
  const auxiliary = [
    ['header', headerPath, 'head1', 'components/shared-head.xml'],
    ['header', headerPath, 'head2', '/' + headerPath],
    ['footer', footerPath, 'foot', 'components/bottom.xml'],
    ['footnotes', 'word/notes/x-note.xml', 'footnotes', 'notes/x-note.xml'],
    ['endnotes', 'word/notes/y-note.xml', 'endnotes', 'notes/y-note.xml'],
    ['comments', 'word/notes/x-comment.xml', 'comments', 'notes/x-comment.xml'],
  ];
  const types = Array.from(new Map(auxiliary.map(([kind, path]) => [path, kind])));
  const manifestPath = '[Content_Types].xml';
  parts[manifestPath] = Buffer.from(Buffer.from(parts[manifestPath]).toString().replace('</Types>', types.map(([path, kind]) =>
    '<Override PartName="/' + path + '" ContentType="' + prefix + kind + '+xml"/>').join('') + '</Types>'));
  parts[relationshipPath] = Buffer.from('<Relationships xmlns="' + pkg + '">' +
    auxiliary.map(([kind, , id, target]) => '<Relationship Id="' + id + '" Type="' + rel + '/' + kind +
      '" Target="' + target + '"/>').join('') +
    '<Relationship Id="unusedHead" Type="' + rel + '/header" Target="unused.xml"/></Relationships>');
  const revision = (text, id = 70) => '<w:p><w:ins w:id="' + id + '" w:author="部件作者"><w:r><w:t>' +
    text + '</w:t></w:r></w:ins></w:p>';
  const paragraph = text => '<w:p><w:r><w:t>' + text + '</w:t></w:r></w:p>';
  const xml = (tag, content, withBom = false) => Buffer.from((withBom ? '\ufeff' : '') +
    '<w:' + tag + ' xmlns:w="' + word + '">' + content + '</w:' + tag + '>');
  parts['word/document.xml'] = Buffer.from('<w:document xmlns:w="' + word + '" xmlns:r="' + rel + '"><w:body>' +
    Array.from({ length: 35 }, (_, index) => revision('正文修订 ' + (index + 1), index + 1)).join('') +
    '<w:p><w:pPr><w:sectPr><w:headerReference r:id="head1" w:type="default"/></w:sectPr></w:pPr></w:p>' +
    '<w:p><w:r><w:footnoteReference w:id="1"/><w:footnoteReference w:id="2"/><w:endnoteReference w:id="3"/></w:r>' +
    '<w:commentRangeStart w:id="9"/><w:r><w:t>批注位置</w:t></w:r><w:commentRangeEnd w:id="9"/>' +
    '<w:r><w:commentReference w:id="9"/></w:r></w:p>' +
    '<w:sectPr><w:headerReference r:id="head2" w:type="default"/><w:footerReference r:id="foot" w:type="default"/></w:sectPr>' +
    '</w:body></w:document>');
  parts[headerPath] = xml('hdr', revision('共用页眉'));
  parts[footerPath] = xml('ftr', revision('独立页脚'), true);
  parts['word/notes/x-note.xml'] = xml('footnotes', '<w:footnote w:id="1"><w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r></w:p>' +
    revision('旧字段内排除') + '</w:footnote>' +
    '<w:footnote w:id="4" w:type="separator">' + revision('正数分隔符排除') + '</w:footnote>' +
    '<w:footnote w:id="02">' + revision('脚注独立字段作用域') + '</w:footnote>' +
    '<w:footnote w:id="8">' + revision('无引用脚注排除') + '</w:footnote>');
  parts['word/notes/y-note.xml'] = xml('endnotes', '<w:endnote w:id="3">' + revision('尾注正文') + '</w:endnote>');
  parts['word/notes/x-comment.xml'] = xml('comments', '<w:comment w:id="9" w:author="批注作者">' +
    revision('批注正文') + '</w:comment>');
  parts['word/unused.xml'] = xml('hdr', revision('未关联页眉排除'));

  async function upload(name, entries = parts) {
    const data = Buffer.from(zipSync(entries));
    const response = await fetch(endpoint + '?' + new URLSearchParams({ name }), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: data,
    });
    assert.equal(response.status, 201, await response.clone().text());
    return { url: endpoint + '/' + (await response.json()).id, data };
  }
  async function list(file, page = 1) {
    const response = await fetch(file.url + '/revisions?page=' + page);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  function review(file, index, decision) {
    return fetch(file.url + '/revisions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ index, decision }),
    });
  }
  async function checkSaved(file, response, originalParts, changedPath, contents) {
    const status = typeof response.status === 'function' ? response.status() : response.status;
    assert.equal(status, 201);
    const url = endpoint + '/' + (await response.json()).id;
    const saved = Buffer.from(await (await fetch(url)).arrayBuffer());
    assert.deepEqual(Buffer.from(await (await fetch(file.url)).arrayBuffer()), file.data);
    const unpacked = unzipSync(saved);
    assert.deepEqual(Object.keys(unpacked).sort(), Object.keys(originalParts).sort());
    for (const [key, bytes] of Object.entries(originalParts)) {
      assert.deepEqual(unpacked[key], key === changedPath ? new Uint8Array(contents) : bytes, key);
    }
    return { url, data: saved, parts: unpacked };
  }
  const name = '可审阅的多个文档部件.docx';
  const file = await upload(name);
  const first = await list(file);
  assert.equal(first.pages, 2);
  assert.equal(first.total, 40);
  assert.equal(first.skippedStories, undefined);
  assert.equal(first.revisions.length, 36);
  assert.equal(first.revisions[0].location, undefined);
  assert.deepEqual(first.revisions[35].location, { kind: 'header', number: 1 });
  assert.equal(first.revisions[35].excerpt, '共用页眉');
  const next = await list(file, 2);
  assert.deepEqual(next.revisions.map(({ index, location, excerpt }) => [index, location, excerpt]), [
    [37, { kind: 'footer', number: 1 }, '独立页脚'],
    [38, { kind: 'footnotes', id: '2' }, '脚注独立字段作用域'],
    [39, { kind: 'endnotes', id: '3' }, '尾注正文'],
    [40, { kind: 'comments', id: '9' }, '批注正文'],
  ]);
  assert.equal((await fetch(file.url + '/revisions?page=3')).status, 400);
  assert.equal((await review(file, 41, 'accept')).status, 400);
  let footer;
  if (browserPath) {
    browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
    const page = await browser.newPage();
    await page.goto(origin);
    await page.getByRole('button', { name, exact: true }).click();
    await page.getByRole('button', { name: '审阅 Word 修订', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '审阅 Word 修订' });
    await dialog.getByText('页眉 1', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: '下一组' }).click();
    await dialog.getByText('页脚 1', { exact: true }).waitFor();
    await dialog.getByText('脚注（ID 2）', { exact: true }).waitFor();
    const [saved] = await Promise.all([
      page.waitForResponse(response => response.url() === file.url + '/revisions' && response.request().method() === 'POST'),
      dialog.getByRole('button', { name: '接受修订 37', exact: true }).click(),
    ]);
    footer = saved;
  } else footer = await review(file, 37, 'accept');
  const savedFooter = await checkSaved(file, footer, unzipSync(file.data), footerPath, xml('ftr', paragraph('独立页脚'), true));
  assert.equal((await review(file, 38, 'reject')).status, 409);
  const note = (await list(savedFooter, 2)).revisions[0];
  assert.equal(note.location.kind, 'footnotes');
  const notePath = 'word/notes/x-note.xml';
  const savedNote = await checkSaved(savedFooter, await review(savedFooter, note.index, 'reject'), savedFooter.parts, notePath,
    Buffer.from(Buffer.from(parts[notePath]).toString().replace(revision('脚注独立字段作用域'), '<w:p></w:p>')));
  const comment = (await list(savedNote, 2)).revisions.find(item => item.location.kind === 'comments');
  const commentPath = 'word/notes/x-comment.xml';
  await checkSaved(savedNote, await review(savedNote, comment.index, 'accept'), savedNote.parts, commentPath,
    Buffer.from(Buffer.from(parts[commentPath]).toString().replace(revision('批注正文'), paragraph('批注正文'))));

  const badFooter = { ...parts, [relationshipPath]: Buffer.from(Buffer.from(parts[relationshipPath]).toString()
    .replace('Target="components/bottom.xml"', 'Target="https://example.invalid/external.xml" TargetMode="External"')) };
  const malformed = await upload('外部页脚关系依旧可审阅正文.docx', badFooter);
  const surviving = await list(malformed, 2);
  assert.equal(surviving.total, 39);
  assert.deepEqual(surviving.skippedStories, ['footer']);
  assert.equal(surviving.revisions[0].location.kind, 'footnotes');

  const word14 = 'http://schemas.microsoft.com/office/word/2010/wordml';
  const word15 = 'http://schemas.microsoft.com/office/word/2012/wordml';
  const threadPath = 'word/notes/threads.xml';
  const anchoredTable = '<w:tbl><w:tr><w:trPr><w:del w:id="81" w:author="删除作者"/></w:trPr>' +
    '<w:tc><w:p w14:paraId="10000002"><w:r><w:t>批注回复锚点</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
  const modernComments = Buffer.from('<w:comments xmlns:w="' + word + '" xmlns:w14="' + word14 + '">' +
    '<w:comment w:id="9" w:author="批注作者">' +
    revision('批注正文').replace('<w:p>', '<w:p w14:paraId="10000001">') + '</w:comment>' +
    '<w:comment w:id="10" w:author="回复作者">' + revision('未直接引用的线程回复') + anchoredTable + '</w:comment></w:comments>');
  const modern = {
    ...parts,
    [commentPath]: modernComments,
    [manifestPath]: Buffer.from(Buffer.from(parts[manifestPath]).toString().replace('</Types>',
      '<Override PartName="/' + threadPath + '" ContentType="' + prefix + 'commentsExtended+xml"/></Types>')),
    [relationshipPath]: Buffer.from(Buffer.from(parts[relationshipPath]).toString().replace('</Relationships>',
      '<Relationship Id="threads" Type="http://schemas.microsoft.com/office/2011/relationships/commentsExtended"' +
        ' Target="notes/threads.xml"/></Relationships>')),
    [threadPath]: Buffer.from('<w15:commentsEx xmlns:w15="' + word15 + '">' +
      '<w15:commentEx w15:paraId="10000001"/><w15:commentEx w15:paraId="10000002" w15:paraIdParent="10000001"/></w15:commentsEx>'),
  };
  const threaded = await upload('现代批注线程.docx', modern);
  const threadList = await list(threaded, 2);
  assert.equal(threadList.total, 42);
  assert.equal(threadList.skippedStories, undefined);
  const [reply, anchor] = threadList.revisions.filter(item => item.location?.id === '10');
  assert.equal(reply.excerpt, '未直接引用的线程回复');
  assert.equal(anchor.kind, 'rowDel');
  assert.equal(anchor.blockedAction, 'accept');
  assert.match(anchor.blockedReason, /批注线程/);
  assert.equal((await review(threaded, anchor.index, 'accept')).status, 400);
  await checkSaved(threaded, await review(threaded, reply.index, 'accept'), unzipSync(threaded.data), commentPath,
    Buffer.from(modernComments.toString().replace(revision('未直接引用的线程回复'), paragraph('未直接引用的线程回复'))));

  const cycle = { ...modern, [threadPath]: Buffer.from(Buffer.from(modern[threadPath]).toString()
    .replace('w15:paraId="10000001"/>', 'w15:paraId="10000001" w15:paraIdParent="10000002"/>')) };
  const cyclic = await upload('带循环的批注线程.docx', cycle);
  const cyclicPage = await list(cyclic, 2);
  assert.equal(cyclicPage.total, 40);
  assert.deepEqual(cyclicPage.revisions.filter(item => item.location.kind === 'comments').map(item => item.location.id), ['9']);
  assert.equal((await review(cyclic, 41, 'accept')).status, 400);
});

