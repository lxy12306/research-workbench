import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { zipSync } from 'fflate';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { chromium } from 'playwright-core';
import { parseCsv } from '../src/figures/csv.mjs';
import { createWorkbench } from '../server.mjs';

const executable = [process.env.YANLU_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(path => path && existsSync(path));
const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const pkg = 'http://schemas.openxmlformats.org/package/2006/relationships';
const content = 'http://schemas.openxmlformats.org/package/2006/content-types';

function workbook() {
  const sheet = rows => `<worksheet xmlns="${main}"><sheetData>${rows}</sheetData></worksheet>`;
  const inline = (address, value) => `<c r="${address}" t="inlineStr"><is><t>${value}</t></is></c>`;
  const parts = {
    '[Content_Types].xml': `<Types xmlns="${content}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
    '_rels/.rels': `<Relationships xmlns="${pkg}"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${main}" xmlns:r="${rel}"><sheets><sheet name="概览" sheetId="1" r:id="rId1"/><sheet name="测量数据" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${pkg}"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${rel}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': sheet('<row r="1">' + inline('A1', '采样概览') + '</row>'),
    'xl/worksheets/sheet2.xml': sheet('<row r="1">' + inline('A1', '组别') + inline('B1', '产量') + '</row>' +
      '<row r="2">' + inline('A2', '=SUM(10,13)') + '<c r="B2"><f>10-13</f><v>-3</v></c></row>'),
  };
  return zipSync(Object.fromEntries(Object.entries(parts).map(([name, value]) => [name, Buffer.from(value)])));
}

test('Excel preview switches worksheets and saves cached values to project CSV without running formulas',
  { timeout: 25_000 }, async t => {
    const root = await realpath(tmpdir());
    const directory = await mkdtemp(join(root, 'yanlu-xlsx-test-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === root && basename(path).startsWith('yanlu-xlsx-test-')) await rm(path, { recursive: true, force: true });
    });
    const origin = await app.listen(0);
    const project = origin + '/api/projects/research';
    const response = await fetch(project + '/files?name=results.xlsx&folder=measurements', {
      method: 'POST', body: workbook(), headers: { 'Content-Type': 'application/octet-stream' },
    });
    assert.equal(response.status, 201);
    const source = await response.json();
    const url = project + '/files/' + source.id + '/spreadsheet';
    const initial = await fetch(url);
    assert.equal(initial.status, 200, await initial.clone().text());
    assert.deepEqual((await initial.json()).sheets, ['概览', '测量数据']);
    assert.equal((await fetch(url + '?sheet=missing')).status, 400);
    let saved;
    if (executable) {
      browser = await chromium.launch({ executablePath: executable, chromiumSandbox: true });
      const page = await browser.newPage();
      page.setDefaultTimeout(7000);
      await page.goto(origin);
      await page.getByRole('button', { name: 'measurements/results.xlsx', exact: true }).click();
      await page.getByText('采样概览', { exact: true }).waitFor();
      await page.getByLabel('工作表', { exact: true }).selectOption('测量数据');
      await page.getByText('-3', { exact: true }).waitFor();
      const [result] = await Promise.all([
        page.waitForResponse(item => item.url() === url && item.request().method() === 'POST'),
        page.getByRole('button', { name: '保存选中工作表为 CSV' }).click(),
      ]);
      assert.equal(result.status(), 201);
      saved = await result.json();
    } else {
      const result = await fetch(url, { method: 'POST', body: JSON.stringify({ sheet: '测量数据' }), headers: { 'Content-Type': 'application/json' } });
      assert.equal(result.status, 201);
      saved = await result.json();
    }
    assert.equal(saved.folder, 'measurements');
    const csv = await fetch(project + '/files/' + saved.id).then(result => result.text());
    assert.deepEqual(parseCsv(csv).records, [["'=SUM(10,13)", '-3']]);
    const extracted = await fetch(project + '/files/' + source.id + '/text').then(result => result.json());
    assert.match(extracted.text, /采样概览/);
  });

test('gzip Parquet preview preserves schema, values, and exact 64-bit IDs when exporting CSV',
  { timeout: 25_000 }, async t => {
    const root = await realpath(tmpdir());
    const directory = await mkdtemp(join(root, 'yanlu-parquet-test-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === root && basename(path).startsWith('yanlu-parquet-test-')) await rm(path, { recursive: true, force: true });
    });
    const origin = await app.listen(0);
    const project = origin + '/api/projects/research';
    const dataset = parquetWriteBuffer({ codec: 'GZIP', compressors: { GZIP: value => gzipSync(value) }, rowGroupSize: 1,
      columnData: [{ name: '试样', type: 'STRING', data: ['对照', '=A1'] },
        { name: '标识号', type: 'INT64', data: [9007199254740993n, 2n] }, { name: '测量值', type: 'DOUBLE', data: [-2.5, 7.25] }],
    });
    const uploaded = await fetch(project + '/files?name=table.parquet', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: dataset,
    });
    assert.equal(uploaded.status, 201);
    const file = await uploaded.json();
    const route = project + '/files/' + file.id + '/spreadsheet';
    const preview = await fetch(route);
    assert.equal(preview.status, 200, await preview.clone().text());
    const values = await preview.json();
    assert.deepEqual(values.columns, ['试样', '标识号', '测量值']);
    assert.deepEqual(values.rows, [['对照', '9007199254740993', '-2.5'], ['=A1', '2', '7.25']]);
    let csvFile;
    if (executable) {
      browser = await chromium.launch({ executablePath: executable, chromiumSandbox: true });
      const page = await browser.newPage();
      page.setDefaultTimeout(7000);
      await page.goto(origin);
      await page.getByRole('button', { name: 'table.parquet', exact: true }).click();
      await page.getByRole('columnheader', { name: '测量值' }).waitFor();
      const [result] = await Promise.all([
        page.waitForResponse(response => response.url() === route && response.request().method() === 'POST'),
        page.getByRole('button', { name: '保存为 CSV', exact: true }).click(),
      ]);
      assert.equal(result.status(), 201);
      csvFile = await result.json();
    } else {
      const result = await fetch(route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(result.status, 201);
      csvFile = await result.json();
    }
    const csv = await fetch(project + '/files/' + csvFile.id).then(response => response.text());
    const parsed = parseCsv(csv);
    assert.deepEqual(parsed.columns, values.columns);
    assert.deepEqual(parsed.records, [['对照', '9007199254740993', '-2.5'], ["'=A1", '2', '7.25']]);
  });
