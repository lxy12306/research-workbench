import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { DOMParser } from '@xmldom/xmldom';
import { unzipSync } from 'fflate';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { chromium } from 'playwright-core';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { createWorkbench } from '../server.mjs';

const browserPath = installedChromium(process.env);
const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==', 'base64');

test('Markdown exports rendered PDF, Word and text with local resources and no network access',
  { timeout: 58_000, skip: !browserPath }, async t => {
    const temp = await realpath(tmpdir());
    const directory = await mkdtemp(join(temp, 'yanlu-markdown-export-'));
    const app = createWorkbench({ directory, env: { YANLU_BROWSER_BIN: browserPath } });
    let watcher;
    let renderer;
    t.after(async () => {
      await renderer?.close();
      await watcher?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === temp && basename(path).startsWith('yanlu-markdown-export-')) await rm(path, { recursive: true, force: true });
    });
    const { createServer } = await import('node:http');
    let outgoing = 0;
    watcher = createServer((req, res) => { outgoing++; res.end(picture); });
    await new Promise(resolve => watcher.listen(0, '127.0.0.1', resolve));
    const origin = await app.listen(0);
    const project = origin + '/api/projects/research';
    async function upload(name, content) {
      const response = await fetch(project + '/files?name=' + encodeURIComponent(name), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: content,
      });
      assert.equal(response.status, 201);
      return project + '/files/' + (await response.json()).id;
    }
    await upload('local.png', picture);
    const source = '# 研究记录\n\nThis is **bold evidence**.\n\n| Item | Count |\n| --- | --- |\n| Cells | 25 |\n\n' +
      '![local diagram](local.png)\n\n![remote omitted](http://127.0.0.1:' + watcher.address().port + '/image.png)\n\n' +
      'Quadratic $z^2$. Prices are $5 or $7.\n\n$$\n\\frac{1987}{6543}\n$$\n\n```math\n\\sqrt[3]{8}\n```\n';
    const url = await upload('研究记录.md', source);
    const text = await fetch(url + '/export?format=txt');
    assert.equal(text.status, 200);
    assert.match(text.headers.get('content-type'), /text\/plain/);
    assert.equal(await text.text(), '研究记录\n\nThis is bold evidence.\n\nItem\tCount\nCells\t25\n\nlocal diagram\n\nremote omitted\n\n' +
      'Quadratic z^2. Prices are $5 or $7.\n\n\\frac{1987}{6543}\n\n\\sqrt[3]{8}\n');
    assert.equal((await fetch(url + '/export?format=smart')).status, 400);
    const tooLarge = await upload('large.md', 'x'.repeat(200_001));
    assert.equal((await fetch(tooLarge + '/export?format=pdf')).status, 413);
    const formatted = await upload('可编辑.md', source + '\n4. Fourth\n   - nested\n5. Fifth\n\n[回到标题](#研究记录)\n\n```text\nexample()\n```\n' +
      '\n- > 引文甲\n\n  接续乙\n\n' + [
        String.raw`$$\begin{pmatrix} 1 & 2 \\ 3 & 4 \end{pmatrix}$$`,
        String.raw`$$\begin{cases} \frac{x^2}{5} & \text{when }x>1 \\ 0 & \text{otherwise} \end{cases}$$`,
        String.raw`$$\begin{array}{lr} a & \\ b & c \end{array}$$`,
        String.raw`$$\begin{vmatrix} x & y \\ \begin{bmatrix} 6 & 7 \end{bmatrix} & 8 \end{vmatrix}$$`,
        String.raw`$$\begin{array}{|c|} 9 \end{array}$$`,
        String.raw`$$\begin{array}{c}1\\\hline 2\end{array}$$`,
        String.raw`$$\begin{matrix}a\\[2em]b\end{matrix}$$`,
        String.raw`$$\begin{equation}a=b\tag{T}\end{equation}$$`,
      ].join('\n\n') + '\n');
    renderer = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
    const view = await renderer.newPage();
    view.setDefaultTimeout(13_000);
    await view.goto(origin);
    await view.getByRole('button', { name: '研究记录.md', exact: true }).click();
    const frame = view.frameLocator('#preview-media');
    const fraction = frame.locator('math mfrac');
    await fraction.waitFor();
    assert.ok((await fraction.evaluate(element => element.getBoundingClientRect().height)) > 12);
    assert.equal(await frame.locator('math').count(), 3);
    const pendingDownload = view.waitForEvent('download', { timeout: 25_000 });
    void pendingDownload.catch(() => {});
    const pendingResponse = view.waitForResponse(url + '/export?format=pdf', { timeout: 25_000 });
    await view.getByRole('button', { name: '导出 PDF' }).click();
    const response = await pendingResponse;
    assert.equal(response.status(), 200, response.ok() ? undefined : await response.text());
    const download = await pendingDownload;
    assert.equal(download.suggestedFilename(), '研究记录.pdf');
    const bytes = await readFile(await download.path());
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
    const pdf = getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, verbosity: 0 });
    try {
      const page = await (await pdf.promise).getPage(1);
      const content = (await page.getTextContent()).items.map(item => item.str).join(' ');
      assert.match(content, /研究记录/);
      assert.match(content, /This is\s+bold evidence/);
      assert.match(content, /Item\s+Count\s+Cells\s+25/);
      assert.match(content, /1987\s+6543|6543\s+1987/);
      const operators = (await page.getOperatorList()).fnArray;
      assert.ok(operators.includes(OPS.paintImageXObject) || operators.includes(OPS.paintInlineImageXObject));
    } finally { await pdf.destroy(); }
    await view.getByRole('button', { name: '关闭', exact: true }).last().click();
    await view.getByRole('button', { name: '可编辑.md', exact: true }).click();
    const pendingWord = view.waitForEvent('download', { timeout: 22_000 });
    void pendingWord.catch(() => {});
    const pendingWordResponse = view.waitForResponse(formatted + '/export?format=docx', { timeout: 22_000 });
    await view.getByRole('button', { name: '导出 Word' }).click();
    const wordResponse = await pendingWordResponse;
    assert.equal(wordResponse.status(), 200, wordResponse.ok() ? undefined : await wordResponse.text());
    const word = await pendingWord;
    assert.equal(word.suggestedFilename(), '可编辑.docx');
    const docx = await readFile(await word.path());
    const files = unzipSync(docx);
    const xml = Buffer.from(files['word/document.xml']).toString();
    assert.match(xml, /<w:pStyle w:val="Heading1"/);
    assert.match(xml, /<w:b\/>[\s\S]{0,100}bold evidence/);
    assert.match(xml, /<w:tbl>/);
    assert.match(xml, /<w:bookmarkStart[^>]+w:name="section_1"/);
    assert.match(xml, /<w:hyperlink[^>]+w:anchor="section_1"/);
    assert.match(xml, /example\(\)/);
    assert.match(xml, /引文甲[\s\S]+接续乙/);
    assert.match(xml, /<m:oMath><m:sSup>/);
    assert.match(xml, /<m:oMath><m:f>/);
    assert.match(xml, /<m:oMath><m:rad>/);
    const document = new DOMParser().parseFromString(xml, 'application/xml');
    const ns = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
    const descendants = (node, name) => Array.from(node.getElementsByTagNameNS(ns, name));
    const children = (node, name) => Array.from(node.childNodes).filter(item => item.namespaceURI === ns && item.localName === name);
    const values = matrix => children(matrix, 'mr').map(row => children(row, 'e').map(cell => cell.textContent));
    const [matrix, cases, grid, determinant, nested] = descendants(document, 'm');
    assert.equal(descendants(document, 'm').length, 5);
    assert.deepEqual(values(matrix), [['1', '2'], ['3', '4']]);
    assert.deepEqual(values(grid), [['a', ''], ['b', 'c']]);
    assert.deepEqual(descendants(grid, 'mcJc').map(item => item.getAttributeNS(ns, 'val')), ['left', 'right']);
    assert.equal(descendants(grid, 'plcHide').length, 1);
    assert.equal(descendants(cases, 'f').length, 1);
    assert.equal(descendants(cases, 'sSup').length, 1);
    assert.deepEqual(descendants(cases, 'nor').map(item => item.parentNode.parentNode.textContent), ['when\u00a0', 'otherwise']);
    assert.deepEqual(values(nested), [['6', '7']]);
    assert.equal(nested.parentNode.parentNode.parentNode.parentNode.parentNode, determinant);
    assert.deepEqual(descendants(document, 'begChr').map(item => item.getAttributeNS(ns, 'val')), ['(', '{', '|', '[']);
    assert.deepEqual(descendants(document, 'endChr').map(item => item.getAttributeNS(ns, 'val') || ''), [')', '', '|', ']']);
    assert.doesNotMatch(xml, /\\begin\{(?:pmatrix|cases|vmatrix|bmatrix)\}/);
    assert.match(xml, /\\begin\{array\}\{\|c\|\}/);
    assert.match(xml, /\\hline 2/);
    assert.match(xml, /\\\\\[2em\]/);
    assert.match(xml, /\\tag\{T\}/);
    assert.match(Buffer.from(files['word/numbering.xml']).toString(), /<w:start w:val="4"\/>/);
    assert.deepEqual(Buffer.from(files[Object.keys(files).find(name => /^word\/media\/.*\.png$/.test(name))]), picture);
    const reopened = await upload('reopened.docx', docx);
    const wordPreview = await fetch(reopened + '/word');
    assert.equal(wordPreview.status, 200);
    assert.match(await wordPreview.text(), /<h1[^>]*>[\s\S]{0,100}研究记录/);
    assert.equal(outgoing, 0);
    assert.equal(await fetch(url).then(response => response.text()), source);
  });
