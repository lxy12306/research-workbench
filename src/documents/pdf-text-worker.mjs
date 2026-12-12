import { parentPort, workerData } from 'node:worker_threads';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const { data, limit } = workerData;
const task = getDocument({ data, isEvalSupported: false, useWasm: false, useSystemFonts: false,
  disableFontFace: true, useWorkerFetch: false, verbosity: 0 });
try {
  const pdf = await task.promise;
  let text = '';
  for (let i = 1; i <= Math.min(30, pdf.numPages) && text.length < limit; i++) {
    const page = await pdf.getPage(i);
    const stream = page.streamTextContent().getReader();
    try {
      while (text.length < limit) {
        const { done, value } = await stream.read();
        if (done) break;
        for (const item of value.items) {
          if (typeof item.str === 'string') text += item.str + (item.hasEOL ? '\n' : '');
          if (text.length >= limit) break;
        }
      }
      text += '\n\n';
    } finally {
      await stream.cancel();
      page.cleanup();
    }
  }
  parentPort.postMessage({ text: text.slice(0, limit).trim() });
} catch {
  parentPort.postMessage({ error: '无法提取 PDF 文本。请使用未加密的文字版 PDF。' });
} finally {
  await task.destroy();
}
