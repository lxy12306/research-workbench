import { parentPort, workerData } from 'node:worker_threads';
import { createCanvas } from '@napi-rs/canvas';
import { createWorker, OEM, PSM } from 'tesseract.js';
import { rasterSize } from '../shared/raster-size.mjs';

const { data, pdf, language, first, count, langPath } = workerData;
const maxInputPixels = 16_000_000;
const maxRenderedPixels = 3_200_000;
const textLimit = 60_000;

function boundedImage() {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const [width, height] = rasterSize(bytes, bytes[0] === 255 ? 'image/jpeg' : 'image/png');
  if (!width || !height || width * height > maxInputPixels || Math.max(width, height) > 16_384) {
    throw new Error('无法读取图像，或图像超过 1,600 万像素。');
  }
  return bytes;
}

async function recognize(worker, image, page, remaining) {
  const { data: result } = await worker.recognize(image);
  return { page, text: result.text.trim().slice(0, remaining), confidence: Math.round(result.confidence || 0) };
}

async function scannedPdf(worker) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const oversizeMessage = /Image exceeded maximum allowed size/i;
  let removedImages = 0;
  const originalWarn = console.warn;
  console.warn = (...details) => {
    if (details.some(detail => typeof detail === 'string' && oversizeMessage.test(detail))) removedImages++;
  };
  const task = getDocument({ data, isEvalSupported: false, useWasm: false, useSystemFonts: false,
    disableFontFace: true, useWorkerFetch: false, maxImageSize: maxInputPixels, verbosity: 1 });
  try {
    const document = await task.promise;
    if (first > document.numPages) throw new Error('起始页超过 PDF 的总页数。');
    const pages = [];
    let length = 0;
    for (let current = first; current < first + count && current <= document.numPages && length < textLimit; current++) {
      const page = await document.getPage(current);
      const size = page.getViewport({ scale: 1 });
      const scale = Math.min(2.35, 5200 / Math.max(size.width, size.height), Math.sqrt(maxRenderedPixels / (size.width * size.height)));
      const viewport = page.getViewport({ scale });
      const canvas = createCanvas(Math.max(1, Math.ceil(viewport.width)), Math.max(1, Math.ceil(viewport.height)));
      const previous = removedImages;
      try {
        await page.render({ canvas, viewport, background: 'white', annotationMode: 0 }).promise;
        if (removedImages !== previous) throw new Error('Image exceeded maximum allowed size');
        const result = await recognize(worker, await canvas.encode('png'), current, textLimit - length);
        pages.push(result);
        length += result.text.length;
      } catch (error) {
        pages.push({ page: current, text: '', confidence: null,
          error: oversizeMessage.test(error.message)
            ? '此页内嵌扫描图像超过 1,600 万像素，请缩小图像后重试。'
            : '此页无法渲染并识别。' });
      } finally {
        page.cleanup();
        canvas.width = 1;
        canvas.height = 1;
      }
    }
    return { totalPages: document.numPages, pages };
  } finally {
    console.warn = originalWarn;
    await task.destroy();
  }
}

let worker;
try {
  const image = pdf ? null : boundedImage();
  worker = await createWorker(language, OEM.LSTM_ONLY, { langPath, cacheMethod: 'none', errorHandler: () => {} });
  await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO });
  const result = pdf ? await scannedPdf(worker) : { totalPages: 1, pages: [await recognize(worker, image, 1, textLimit)] };
  parentPort.postMessage(result);
} catch (error) {
  const message = /页超过|图像超过/.test(error.message) ? error.message : '扫描识别失败。请检查文件格式与扫描清晰度。';
  parentPort.postMessage({ error: message });
} finally { await worker?.terminate(); }
