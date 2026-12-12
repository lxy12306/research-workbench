import { copyFile, mkdtemp, realpath, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import english from '@tesseract.js-data/eng';
import simplified from '@tesseract.js-data/chi_sim';
import { documentJob } from '../shared/document-job.mjs';

export const scanFile = /\.(pdf|png|jpe?g)$/i;
const localLanguages = { eng: english, chi_sim: simplified };
let active = 0;

export async function recognizeScan(file, input = {}, signal) {
  if (!scanFile.test(file.name)) throw new Error('扫描识别支持 PDF、PNG 和 JPEG。');
  const { language = 'eng', first = 1, count = 1 } = input;
  if (!['eng', 'chi_sim', 'chi_sim+eng'].includes(language)) throw new Error('请选择英文、简体中文或中英混排。');
  if (!Number.isSafeInteger(first) || first < 1 || !Number.isSafeInteger(count) || count < 1 || count > 6) {
    throw new Error('请输入有效页码，单次最多识别 6 页。');
  }
  const pdf = /\.pdf$/i.test(file.name);
  if (!pdf && (first !== 1 || count !== 1)) throw new Error('图像使用第 1 页。');
  if (active >= 2) throw new Error('已有两项扫描识别任务正在运行。');
  active++;
  let staging;
  let temporary;
  const names = language.split('+').map(code => code + '.traineddata.gz');
  try {
    signal?.throwIfAborted();
    let langPath = localLanguages[language]?.langPath;
    if (!langPath) {
      temporary = await realpath(tmpdir());
      staging = await mkdtemp(join(temporary, 'yanlu-ocr-language-'));
      for (const name of names) {
        const code = name.split('.')[0];
        await copyFile(join(localLanguages[code].langPath, name), join(staging, name));
      }
      langPath = staging;
    }
    const result = await documentJob(new URL('./ocr-worker.mjs', import.meta.url), file.data, { pdf, language, first, count, langPath },
      { timeout: 65_000, memory: 240, signal, label: '扫描识别' });
    return { name: file.name, language, ...result };
  } finally {
    if (staging && dirname(await realpath(staging).catch(() => '')) === temporary) {
      await Promise.allSettled(names.map(name => rm(join(staging, name), { force: true })));
      await rmdir(staging).catch(() => {});
    }
    active--;
  }
}
