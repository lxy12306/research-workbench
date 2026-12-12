import { chromium } from 'playwright-core';
import { chromiumEnvironment } from '../workspace/browser-workspace.mjs';

let active = 0;

export async function printMarkdown(html, executablePath, signal) {
  if (active >= 2) throw new Error('当前有两份 Markdown 正在导出 PDF，请稍候重试。');
  active++;
  const limit = AbortSignal.timeout(22_000);
  const operation = AbortSignal.any([limit, signal]);
  let browser;
  const close = () => { void browser?.close().catch(() => {}); };
  operation.addEventListener('abort', close, { once: true });
  try {
    operation.throwIfAborted();
    browser = await chromium.launch({ executablePath, env: chromiumEnvironment(), chromiumSandbox: true,
      headless: true, timeout: 12_000, args: ['--disable-background-networking', '--disable-quic'] });
    operation.throwIfAborted();
    const context = await browser.newContext({ javaScriptEnabled: false, offline: true, serviceWorkers: 'block' });
    await context.route('**/*', route => route.abort('blockedbyclient'));
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: 'load', timeout: 8_000, signal: operation });
    const bytes = await page.pdf({ preferCSSPageSize: true, printBackground: true, tagged: true, outline: true });
    operation.throwIfAborted();
    if (bytes.length > 24 * 1024 * 1024) throw new Error('生成的 PDF 超过 24 MB。');
    return bytes;
  } catch (error) {
    if (limit.aborted) throw new Error('Markdown 导出 PDF 超时。');
    throw error;
  } finally {
    operation.removeEventListener('abort', close);
    try { await browser?.close(); } finally { active--; }
  }
}
