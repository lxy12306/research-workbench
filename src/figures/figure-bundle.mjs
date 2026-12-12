import { applicationUrl } from '../shared/paths.mjs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createCanvas, PDFDocument } from '@napi-rs/canvas';
import { zipSync } from 'fflate';
import { chartFontFamily, chartHeight, drawChart } from '../../public/chart.js';

const width = 1440;
const pdfWidth = 720;
const pdfFontFamily = 'Arial, "DejaVu Sans", SimHei, "WenQuanYi Micro Hei", sans-serif';
const digest = data => createHash('sha256').update(data).digest('hex');

export async function buildFigureBundle(file, source, versions) {
  const spec = Buffer.from(file.data);
  const chart = JSON.parse(spec);
  const pdfHeight = chartHeight(chart);
  const height = pdfHeight * 2;
  const code = await readFile(new URL('./public/chart.js', applicationUrl), 'utf8');
  const canvas = createCanvas(width, height);
  drawChart(canvas, chart);
  const pdf = new PDFDocument({ title: chart.title, creator: '研录' });
  const page = pdf.beginPage(pdfWidth, pdfHeight);
  drawChart({ width: pdfWidth, height: pdfHeight, getContext: () => page }, chart, { fontFamily: pdfFontFamily });
  pdf.endPage();
  const embeddedSpec = JSON.stringify(chart).replaceAll('<', '\\u003c');
  const reproduction = '<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'">' +
    '<title>研录图表复现</title><style>body{margin:16px;font:16px system-ui}canvas{display:block;max-width:100%;height:auto}</style>' +
    `<canvas id="figure" width="${width}" height="${height}" role="img" aria-label="科研图表"></canvas>` +
    `<script type="module">\n${code}\nconst chart = ${embeddedSpec};\n` +
    'const figure = document.getElementById("figure");\nfigure.setAttribute("aria-label", chart.title);\ndrawChart(figure, chart);\n</script></html>';
  const entries = {
    'figure.png': canvas.toBuffer('image/png'), 'figure.pdf': pdf.close(), 'chart.json': spec, 'chart.js': Buffer.from(code),
    'reproduce.html': Buffer.from(reproduction), 'history.json': Buffer.from(JSON.stringify(versions, null, 2)),
  };
  if (source) entries['source.csv'] = Buffer.from(source.data);
  entries['manifest.json'] = Buffer.from(JSON.stringify({
    format: 'yanlu-figure', schema: 1, file: { id: file.id, name: file.name },
    width, height, pdf: { widthPoints: pdfWidth, heightPoints: pdfHeight }, source: { ...chart.source, archivePath: source ? 'source.csv' : null },
    environment: { node: process.versions.node, exportRenderer: '@napi-rs/canvas', reproduction: 'Browser Canvas 2D',
      font: chartFontFamily, pdfFontFamily },
    files: Object.fromEntries(Object.entries(entries).map(([name, data]) => [name, digest(data)])),
  }, null, 2));
  return zipSync(entries, { level: 0 });
}
