import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { parseSyncTeX } from './synctex.mjs';
import { FILE_LIMIT, fileName } from '../shared/validation.mjs';

const exec = promisify(execFile);

function processEnvironment() {
  const keys = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'HOME', 'LANG']);
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => keys.has(key.toUpperCase())));
}

const texInputs = {
  input: ['tex'], include: ['tex'], usepackage: ['sty'], RequirePackage: ['sty'], documentclass: ['cls'],
  LoadClass: ['cls'], bibliography: ['bib'], addbibresource: ['bib'], bibliographystyle: ['bst'],
  includegraphics: ['pdf', 'png', 'jpg', 'jpeg'],
};

const texFontFile = /\.(?:otf|ttf|ttc)$/i;
const texFontOptions = /(?:^|,)\s*(Path|Extension|UprightFont|BoldFont|ItalicFont|BoldItalicFont|SlantedFont|BoldSlantedFont|SmallCapsFont)\s*=\s*(?:\{([^{}]*)\}|([^,]*))/g;
const texFontCalls = /\\(?:set(?:CJK)?(?:main|sans|mono)font|setmathfont|fontspec|new(?:CJK)?font(?:family|face)\s*\\[a-z@]+)\s*(?:\[([^\]]*)\]\s*)?\{([^{}]+)\}(?:\s*\[([^\]]*)\])?/gi;

function* texFontPaths(code) {
  for (const [, before, raw, after] of code.matchAll(texFontCalls)) {
    const base = raw.trim();
    const options = new Map();
    for (const [, name, braced, plain] of [before, after].filter(Boolean).join(',').matchAll(texFontOptions)) {
      options.set(name, (braced ?? plain).trim());
    }
    const folder = options.get('Path') || '';
    const suffix = options.get('Extension') || '';
    options.delete('Path');
    options.delete('Extension');
    for (const choice of [base, ...options.values()]) {
      if (!choice) continue;
      const font = choice.replaceAll('*', () => base);
      const named = texFontFile.test(font) ? font : font + suffix;
      if (texFontFile.test(named)) yield folder + named;
      else if (folder) for (const extension of ['.otf', '.ttf', '.ttc']) yield folder + font + extension;
    }
  }
}

async function prepareTexInputs(folder, source, lookup) {
  const documents = [source];
  const referenced = new Map();
  const written = new Set(['manuscript.tex']);
  const graphicFolders = new Set(['']);
  const graphics = new Set();
  let bytes = 0;

  function candidates(name, types) {
    const extension = name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
    return types.includes(extension) ? [name] : types.map(type => name + '.' + type);
  }

  async function stage(path) {
    const parts = path.split('/').filter(part => part !== '.');
    const normalized = parts.join('/');
    try {
      if (path.length > 760 || parts.some(part => part !== fileName(part) || /[. ]$/u.test(part))) return false;
    } catch { return false; }
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    if (written.has(key)) return true;
    const file = lookup(normalized);
    if (!file) return false;
    bytes += file.length;
    if (bytes > 32 * 1024 * 1024 || written.size >= 161) throw new Error('LaTeX 引用资源超过 32 MB 或 160 个文件。');
    const target = join(folder, ...parts);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file, key === 'references.bib' ? undefined : { flag: 'wx' });
    written.add(key);
    if (/\.(tex|sty|cls)$/i.test(path)) {
      const text = Buffer.from(file).toString('utf8');
      documents.push(text);
      if (/\.tex$/i.test(path)) referenced.set(normalized, text);
    }
    return true;
  }

  for (const text of documents) {
    // Ignore comments before reading braced paths from the project.
    const code = text.replace(/(?<!\\)%[^\r\n]*/g, '');
    for (const font of texFontPaths(code)) await stage(font);
    const folders = [...code.matchAll(/\\graphicspath\s*\{((?:\s*\{[^{}]*\}\s*)+)\}/g)]
      .flatMap(match => [...match[1].matchAll(/\{([^{}]+\/)\}/g)].map(item => item[1]));
    for (const path of folders) graphicFolders.add(path);
    const calls = code.matchAll(/\\(includegraphics|input|include|usepackage|RequirePackage|documentclass|LoadClass|bibliography|addbibresource|bibliographystyle)\*?(?:\s*\[[^\]]*\])?\s*\{([^{}]+)\}/g);
    for (const [_, command, value] of calls) {
      if (command === 'includegraphics') {
        for (const name of candidates(value.trim(), texInputs.includegraphics)) graphics.add(name);
        continue;
      }
      for (const raw of value.split(',').map(item => item.trim()).filter(Boolean)) {
        for (const path of candidates(raw, texInputs[command])) if (await stage(path)) break;
      }
    }
  }
  for (const name of graphics) {
    for (const folder of graphicFolders) await stage(folder + name);
  }
  return referenced;
}

export async function compileLatex(compiler, source, references, lookupAsset, signal, { sync = false, bundle } = {}) {
  let bundleArgs = [];
  if (bundle) {
    const local = isAbsolute(bundle) && await realpath(bundle).catch(() => null);
    if (!local || !/\.zip$/i.test(local) || pathToFileURL(local).hostname || !(await stat(local)).isFile()) {
      throw new Error('YANLU_TECTONIC_BUNDLE 须指向本机 TeX ZIP 资源包的绝对路径。');
    }
    bundleArgs = ['--only-cached', '--bundle', pathToFileURL(local).href];
  }
  const temp = await realpath(tmpdir());
  const folder = await mkdtemp(join(temp, 'yanlu-tex-'));
  try {
    await writeFile(join(folder, 'manuscript.tex'), source);
    await writeFile(join(folder, 'references.bib'), references);
    const referenced = await prepareTexInputs(folder, source, lookupAsset);
    try {
      await exec(compiler, ['-X', 'compile', '--untrusted', ...(sync ? ['--synctex'] : []), ...bundleArgs, 'manuscript.tex'], {
        cwd: folder, encoding: 'utf8', timeout: 8 * 60_000, maxBuffer: 1_000_000, windowsHide: true, signal,
        env: { ...processEnvironment(), TECTONIC_UNTRUSTED_MODE: '1' },
      });
    } catch (error) {
      if (signal?.aborted) throw new Error('本地服务已停止编译。');
      if (error.killed) throw new Error('LaTeX 编译超时。已下载的 TeX 资源会保留，可重试。');
      const detail = String(error.stderr || error.stdout || '').replaceAll(folder, '[编译目录]').trim().split(/\r?\n/).slice(-5).join(' ').slice(0, 600);
      throw new Error(detail ? 'LaTeX 编译失败。' + detail : 'LaTeX 编译失败。请检查 Tectonic 是否可运行。');
    }
    const result = join(folder, 'manuscript.pdf');
    if ((await stat(result)).size > FILE_LIMIT) throw new Error('生成的 PDF 超过文件大小限制。');
    const pdf = await readFile(result);
    if (!sync) return pdf;
    const mapping = await readFile(join(folder, 'manuscript.synctex.gz'))
      .then(data => parseSyncTeX(data, source, { folder, referenced })).catch(error => {
        if (['ENOENT', 'ERR_BUFFER_TOO_LARGE', 'Z_DATA_ERROR'].includes(error.code)) return null;
        throw error;
      });
    return { pdf, sync: mapping };
  } finally {
    const target = await realpath(folder);
    if (dirname(target) === temp && basename(target).startsWith('yanlu-tex-')) {
      await rm(target, { recursive: true, force: true });
    }
  }
}

export async function compileTypst(compiler, { draft, folder, source, references, paths, asset, signal }) {
  const temp = await realpath(tmpdir());
  const staging = await mkdtemp(join(temp, 'yanlu-typst-'));
  try {
    const root = join(staging, 'project');
    await mkdir(root);
    const main = [folder, draft].filter(Boolean).join('/');
    const allowed = /\.(typ|txt|md|csv|bib|json|xml|png|jpe?g|webp|svg)$/i;
    let total = 0;
    let count = 0;
    const write = async (path, contents) => {
      const fields = path.split('/').map(fileName);
      if (fields.some(field => field === '.' || field === '..')) throw new Error('Typst 文件相对路径无效。');
      const destination = join(root, ...fields);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, contents, { flag: 'wx' });
    };
    for (const [path, id] of paths) {
      if (path === main || !allowed.test(path)) continue;
      signal?.throwIfAborted();
      const contents = asset(id);
      if (!contents) continue;
      total += contents.length;
      if (++count > 400 || total > 24 * 1024 * 1024) throw new Error('Typst 编译可读取最多 400 个、合计 24 MB 的项目文件。');
      await write(path, contents);
    }
    await write(main, source);
    for (const place of new Set(['', folder])) {
      const bib = [place, 'references.bib'].filter(Boolean).join('/');
      if (!paths.has(bib)) await write(bib, references);
    }
    const output = join(staging, 'result.pdf');
    try {
      await exec(compiler, ['compile', '--root', root, '--package-path', join(staging, 'packages'),
        '--package-cache-path', join(staging, 'cache'), '--diagnostic-format', 'short', join(root, ...main.split('/')), output], {
        cwd: root, encoding: 'utf8', timeout: 45_000, maxBuffer: 500_000, windowsHide: true, signal, env: processEnvironment(),
      });
    } catch (error) {
      if (signal?.aborted) throw new Error('本地服务已停止编译。');
      if (error.killed) throw new Error('Typst 编译超过 45 秒。');
      const detail = String(error.stderr || error.stdout || '').replaceAll(staging, '[编译目录]').trim().split(/\r?\n/).slice(-6).join('\n').slice(0, 700);
      throw new Error(detail ? 'Typst 编译失败。' + detail : 'Typst 编译失败。请检查本机编译器。');
    }
    if ((await stat(output)).size > FILE_LIMIT) throw new Error('生成的 PDF 超过文件大小限制。');
    return await readFile(output);
  } finally {
    const exact = await realpath(staging);
    if (dirname(exact) === temp && basename(exact).startsWith('yanlu-typst-')) await rm(exact, { recursive: true, force: true });
  }
}
