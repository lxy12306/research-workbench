import { existsSync } from 'node:fs';
import { EventEmitter, once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { computeInput } from './compute.mjs';
import { fileName } from '../shared/validation.mjs';

const origin = 'https://yanlu-compute.invalid';
const root = new URL('.', import.meta.resolve('pyodide'));
const runtimeFiles = new Map([
  ['/pyodide.mjs', ['pyodide.mjs', 'text/javascript']],
  ['/pyodide.asm.mjs', ['pyodide.asm.mjs', 'text/javascript']],
  ['/pyodide.asm.wasm', ['pyodide.asm.wasm', 'application/wasm']],
  ['/python_stdlib.zip', ['python_stdlib.zip', 'application/zip']],
  ['/pyodide-lock.json', ['pyodide-lock.json', 'application/json']],
]);
const workerPath = fileURLToPath(new URL('./embedded-worker.mjs', import.meta.url));
const environment = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE',
  'APPDATA', 'LOCALAPPDATA', 'LANG', 'COMSPEC', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA']);
const csp = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'";

export function createEmbeddedCompute(env) {
  const known = process.platform === 'win32'
    ? ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe']
    : ['/usr/bin/chromium', '/usr/bin/google-chrome'];
  const executablePath = env.YANLU_BROWSER_BIN || known.find(path => existsSync(path));
  const enabled = env.YANLU_EMBEDDED !== '0' && (env.YANLU_HOSTED !== '1' || env.YANLU_EMBEDDED === '1');
  const host = enabled && executablePath ? { id: 'embedded', name: '本机 Python · WebAssembly', type: 'embedded',
    gpu: false, image: 'Pyodide', seconds: 45 } : null;
  let browser;
  let active = 0;
  const slots = new EventEmitter();
  const sessions = new Map();

  async function getBrowser() {
    browser ??= chromium.launch({
      executablePath, headless: true, chromiumSandbox: true, timeout: 12_000,
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => environment.has(key.toUpperCase()))),
      args: ['--disable-quic', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
    }).then(instance => {
      instance.once('disconnected', () => { browser = null; });
      return instance;
    }).catch(error => { browser = null; throw error; });
    return browser;
  }

  async function routeFile(route) {
    const request = route.request();
    const url = new URL(request.url());
    const headers = { 'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff' };
    if (url.origin !== origin || request.method() !== 'GET' || url.search || url.hash) return route.abort('blockedbyclient');
    if (url.pathname === '/') {
      return route.fulfill({ headers, contentType: 'text/html', body: '<!doctype html><title>Python runtime</title>' });
    }
    if (url.pathname === '/worker.mjs') {
      return route.fulfill({ headers, contentType: 'text/javascript', path: workerPath });
    }
    const runtime = runtimeFiles.get(url.pathname);
    if (!runtime) return route.abort('blockedbyclient');
    return route.fulfill({ headers, contentType: runtime[1], path: fileURLToPath(new URL(runtime[0], root)) });
  }

  async function startContext(signal) {
    const context = await (await getBrowser()).newContext({ serviceWorkers: 'block', acceptDownloads: false, offline: true });
    try {
      signal?.throwIfAborted();
      await context.routeWebSocket('**/*', socket => socket.close());
      await context.route('**/*', routeFile);
      const page = await context.newPage();
      await page.goto(origin + '/');
      return { context, page };
    } catch (error) {
      await context.close().catch(() => {});
      throw error;
    }
  }

  async function exchange(page, input) {
    const result = await page.evaluate(job => new Promise((resolve, reject) => {
      globalThis.pythonWorker ??= new Worker('/worker.mjs', { type: 'module' });
      const worker = globalThis.pythonWorker;
      worker.onerror = event => reject(new Error(event.message || 'Python 初始化失败。'));
      worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data);
      worker.postMessage(job);
    }), input);
    if (!Number.isSafeInteger(result.status) || !Array.isArray(result.files)) throw new Error('Python 输出格式无效。');
    let bytes = 0;
    const output = [];
    for (const item of result.files.slice(0, 18)) {
      if (typeof item?.data !== 'string' || item.data.length > 8_400_000) continue;
      const name = fileName(item.name);
      const data = Buffer.from(item.data, 'base64');
      bytes += data.length;
      if (bytes > 6 * 1024 * 1024) break;
      output.push({ name, data });
    }
    return { status: result.status, stdout: String(result.stdout ?? '').slice(0, 100_000),
      stderr: String(result.stderr ?? '').slice(0, 100_000), files: output };
  }

  async function closeSession(key) {
    const entry = sessions.get(key);
    if (!entry) return;
    sessions.delete(key);
    clearTimeout(entry.idle);
    await entry.runtime.then(({ context }) => context.close()).catch(() => {});
  }

  return {
    hosts: () => host ? [host] : [],
    async status() {
      if (!host || !existsSync(executablePath)) return { ready: false, error: '未找到可用的 Chromium。' };
      try {
        await getBrowser();
        return { ready: true, engine: 'Chromium WebAssembly', image: host.image, gpu: false };
      } catch (error) {
        return { ready: false, error: String(error.message).split('\n')[0].slice(0, 300) };
      }
    },
    async run(source, files, { gpu = false, signal, waitForSlot = false } = {}) {
      if (!host) throw new Error('本机 WebAssembly Python 未启用。');
      if (gpu) throw new Error('本机 WebAssembly Python 使用 CPU。');
      const input = computeInput(source, files);
      while (active >= 2) {
        if (!waitForSlot) throw new Error('已有两个本机 Python 作业正在运行。');
        await once(slots, 'available', { signal });
      }
      const timeout = AbortSignal.timeout(host.seconds * 1000);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      stop.throwIfAborted();
      let context;
      const close = () => { void context?.close().catch(() => {}); };
      active++;
      stop.addEventListener('abort', close, { once: true });
      try {
        const runtime = await startContext(stop);
        context = runtime.context;
        stop.throwIfAborted();
        return await exchange(runtime.page, input);
      } catch (error) {
        if (signal?.aborted) signal.throwIfAborted();
        if (timeout.aborted) throw new Error('本机 Python 作业超过 45 秒。');
        throw error;
      } finally {
        stop.removeEventListener('abort', close);
        await context?.close().catch(() => {});
        active--;
        slots.emit('available');
      }
    },
    async consoleInput(key, source, files) {
      if (!host) throw new Error('本机 WebAssembly Python 未启用。');
      const input = computeInput(source, files);
      let entry = sessions.get(key);
      if (!entry) {
        if (sessions.size >= 3) throw new Error('已有三个本机 Python 会话，请关闭闲置的会话。');
        entry = { runtime: startContext() };
        sessions.set(key, entry);
      }
      if (entry.busy) throw new Error('此 Python 会话正在执行上一段代码。');
      entry.busy = true;
      clearTimeout(entry.idle);
      let expired = false;
      const timeout = setTimeout(() => {
        if (sessions.get(key) === entry) { expired = true; void closeSession(key); }
      }, host.seconds * 1000);
      try {
        const { page } = await entry.runtime;
        return await exchange(page, { ...input, interactive: true });
      } catch (error) {
        if (sessions.get(key) === entry) await closeSession(key);
        if (expired) throw new Error('Python 执行超时，会话已重置。');
        throw error;
      } finally {
        clearTimeout(timeout);
        if (sessions.get(key) === entry) {
          entry.busy = false;
          entry.idle = setTimeout(() => { void closeSession(key); }, 10 * 60_000);
          entry.idle.unref();
        }
      }
    },
    closeSession,
    async close() {
      await Promise.allSettled([...sessions.keys()].map(closeSession));
      if (browser) await browser.then(instance => instance.close()).catch(() => {});
    },
  };
}
