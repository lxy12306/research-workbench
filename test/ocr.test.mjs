import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { createCanvas } from '@napi-rs/canvas';
import { createWorkbench } from '../server.mjs';

function card(text) {
  const canvas = createCanvas(740, 160);
  const context = canvas.getContext('2d');
  context.fillStyle = 'white';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#101010';
  context.font = '38px Arial';
  context.fillText(text, 30, 88);
  return canvas;
}

function imageOnlyPdf(canvases) {
  const encode = text => Buffer.from(text, 'ascii');
  const stream = (dictionary, data) => Buffer.concat([encode('<< ' + dictionary + ' /Length ' + data.length + ' >>\nstream\n'), data, encode('\nendstream')]);
  const objects = [
    encode('<< /Type /Catalog /Pages 2 0 R >>'),
    encode('<< /Type /Pages /Count ' + canvases.length + ' /Kids [' +
      canvases.map((_, index) => (3 + index * 3) + ' 0 R').join(' ') + '] >>'),
  ];
  for (const [index, canvas] of canvases.entries()) {
    const id = 3 + index * 3;
    const w = canvas.width;
    const h = canvas.height;
    objects.push(encode('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + w + ' ' + h +
      '] /Resources << /XObject << /Scan ' + (id + 1) + ' 0 R >> >> /Contents ' + (id + 2) + ' 0 R >>'));
    const rgba = canvas.getContext('2d').getImageData(0, 0, w, h).data;
    const rgb = Buffer.alloc(w * h * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
      rgb[j] = rgba[i]; rgb[j + 1] = rgba[i + 1]; rgb[j + 2] = rgba[i + 2];
    }
    objects.push(stream('/Type /XObject /Subtype /Image /Filter /FlateDecode /ColorSpace /DeviceRGB /BitsPerComponent 8 /Width ' +
      w + ' /Height ' + h, deflateSync(rgb)));
    objects.push(stream('', encode('q ' + w + ' 0 0 ' + h + ' 0 0 cm /Scan Do Q')));
  }
  const output = [encode('%PDF-1.7\n')];
  const entries = ['0000000000 65535 f \n'];
  let offset = output[0].length;
  for (const [index, object] of objects.entries()) {
    entries.push(String(offset).padStart(10, '0') + ' 00000 n \n');
    const part = Buffer.concat([encode((index + 1) + ' 0 obj\n'), object, encode('\nendobj\n')]);
    output.push(part);
    offset += part.length;
  }
  output.push(encode('xref\n0 ' + entries.length + '\n' + entries.join('') +
    'trailer\n<< /Root 1 0 R /Size ' + entries.length + ' >>\nstartxref\n' + offset + '\n%%EOF\n'));
  return Buffer.concat(output);
}

test('offline OCR recognizes a PNG and the selected page of a PDF with no text layer',
  { timeout: 50_000 }, async t => {
    const root = await realpath(tmpdir());
    const directory = await mkdtemp(join(root, 'yanlu-ocr-test-'));
    let imageId;
    const app = createWorkbench({
      directory, env: { YANLU_EMBEDDED: '0', OPENAI_BASE_URL: 'http://127.0.0.1:9999/v1', OPENAI_MODEL: 'ocr-fixture' },
      fetcher: async (_url, request) => {
        const body = JSON.parse(request.body);
        const last = body.messages.at(-1);
        if (last.role === 'tool') {
          assert.match(JSON.parse(last.content).pages[0].text, /Control group has 12 samples/i);
          return Response.json({ choices: [{ message: { content: 'The scan reports 12 samples.' } }] });
        }
        assert.ok(body.tools.some(tool => tool.function.name === 'read_scan'));
        return Response.json({ choices: [{ message: { tool_calls: [{
          id: 'ocr-scan', type: 'function', function: { name: 'read_scan', arguments: JSON.stringify({ file_id: imageId }) },
        }] } }] });
      },
    });
    t.after(async () => {
      await app.close();
      const target = await realpath(directory);
      if (dirname(target) === root && basename(target).startsWith('yanlu-ocr-test-')) await rm(target, { recursive: true, force: true });
    });
    const origin = await app.listen(0);
    const project = origin + '/api/projects/research';
    const upload = async (name, body) => {
      const response = await fetch(project + '/files?' + new URLSearchParams({ name, folder: 'source' }), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
      });
      assert.equal(response.status, 201);
      return response.json();
    };
    const ocr = async (file, input, expected = 200) => {
      const response = await fetch(project + '/files/' + file.id + '/ocr', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
      });
      const data = await response.json();
      assert.equal(response.status, expected, JSON.stringify(data));
      return data;
    };
    const image = await upload('control.png', await card('Control group has 12 samples').encode('png'));
    imageId = image.id;
    const result = await ocr(image, { language: 'chi_sim+eng' });
    assert.match(result.pages[0].text, /Control group has 12 samples/i);
    assert.equal(result.saved, null);

    const oversized = createCanvas(4010, 4010);
    const oversizedContext = oversized.getContext('2d');
    oversizedContext.fillStyle = 'white';
    oversizedContext.fillRect(0, 0, oversized.width, oversized.height);
    oversizedContext.fillStyle = 'black';
    oversizedContext.font = '200px Arial';
    oversizedContext.fillText('LAB NOTES', 500, 1500);
    const pdf = await upload('scanned-study.pdf', imageOnlyPdf([
      card('Baseline measurements'), card('Second page reports 28 specimens'), oversized,
    ]));
    const plain = await fetch(project + '/files/' + pdf.id + '/text');
    assert.equal(plain.status, 400);
    const page = await ocr(pdf, { first: 2, count: 2, save: true });
    assert.equal(page.totalPages, 3);
    assert.deepEqual(page.pages.map(entry => entry.page), [2, 3]);
    assert.match(page.pages[0].text, /Second page reports 28 specimens/i);
    assert.match(page.pages[1].error ?? '', /超过 1,600 万像素/, JSON.stringify(page.pages[1]));
    assert.equal(page.pages[1].confidence, null);
    assert.equal(page.saved.folder, 'source');
    const text = await fetch(project + '/files/' + page.saved.id + '/text').then(response => response.json());
    assert.match(text.text, /Second page reports 28 specimens/i);
    assert.doesNotMatch(text.text, /Baseline measurements/);
    assert.match((await ocr(pdf, { first: 4 }, 400)).error, /起始页/);

    const request = await fetch(project + '/runs', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"prompt":"Read the control image"}',
    });
    assert.equal(request.status, 202);
    const { id } = await request.json();
    let run;
    for (let attempt = 0; attempt < 125; attempt++) {
      run = await fetch(project + '/runs/' + id).then(response => response.json());
      if (run.status !== 'running') break;
      await delay(60);
    }
    assert.equal(run.status, 'completed', run.error);
    assert.match(run.answer, /12 samples/);
  });
