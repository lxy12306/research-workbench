import { execFile } from 'node:child_process';
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { desktopPaths } from './desktop-paths.mjs';
import { desktopReleaseEntrypoint, desktopReleasePath, desktopReleaseProtocol } from './release-layout.mjs';

const exec = promisify(execFile);
const versionPattern = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const releasePattern = /^\d{1,5}\.\d{1,5}\.\d{1,5}-[a-f0-9]{16}(?:-[a-f0-9]{8})?$/;
const required = ['package.json', 'package-lock.json', 'server.mjs', 'public/index.html'];
const maxBytes = 120 * 1024 * 1024;
const target = process.platform + '-' + process.arch;

function compare(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

async function responseFor(url, fetcher, timeout = 15_000) {
  const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(timeout) });
  if (!response.ok || !response.body) throw new Error('更新文件下载失败 HTTP ' + response.status);
  return response;
}

async function smallFile(url, limit, fetcher) {
  const response = await responseFor(url, fetcher);
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > limit) throw new Error('更新清单超过大小限制。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function signedManifest(raw, signature, key) {
  if (!/^[A-Za-z0-9+/]{86}==$/.test(signature) ||
      !verify(null, raw, key, Buffer.from(signature, 'base64'))) throw new Error('更新签名验证失败。');
  const manifest = JSON.parse(raw);
  const structured = manifest.protocol === desktopReleaseProtocol;
  if ((!structured && manifest.protocol !== 1) || !versionPattern.test(manifest.version) || manifest.target !== target ||
      !Array.isArray(manifest.files) || manifest.files.length > 150) throw new Error('更新清单不适用于本机。');
  const names = new Set();
  let size = 0;
  for (const file of manifest.files) {
    if (typeof file?.path !== 'string' || !desktopReleasePath(file.path, manifest.protocol) || names.has(file.path) ||
        !Number.isSafeInteger(file.size) || file.size <= 0 || !/^[a-f0-9]{64}$/.test(file.sha256)) {
      throw new Error('更新清单包含无效文件。');
    }
    names.add(file.path);
    size += file.size;
  }
  if (size > maxBytes || required.some(name => !names.has(name)) || (structured && !names.has(desktopReleaseEntrypoint))) {
    throw new Error('更新缺少项目必要文件或超过大小限制。');
  }
  return manifest;
}

async function downloadReleaseFile(base, file, destination, fetcher) {
  const response = await responseFor(new URL(file.path, base), fetcher, 80_000);
  const path = join(destination, ...file.path.split('/'));
  await mkdir(dirname(path), { recursive: true });
  const writer = await open(path, 'wx');
  const hash = createHash('sha256');
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > file.size) throw new Error('更新文件长度不符。');
      hash.update(chunk);
      await writer.writeFile(chunk);
    }
  } finally {
    await writer.close();
  }
  if (size !== file.size || hash.digest('hex') !== file.sha256) throw new Error('更新文件完整性校验失败。');
}

async function installDependencies(directory) {
  const candidates = [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    '/usr/share/nodejs/npm/bin/npm-cli.js', '/usr/local/lib/node_modules/npm/bin/npm-cli.js'];
  const npm = candidates.find(path => existsSync(path));
  if (!npm) throw new Error('找不到 npm，无法安装新版本的依赖。');
  const keep = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'HOME', 'LANG']);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.has(key.toUpperCase())));
  await exec(process.execPath, [npm, 'ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund'], {
    cwd: directory, env, windowsHide: true, timeout: 160_000, maxBuffer: 500_000,
  });
}

async function verifyCachedFiles(directory, files) {
  for (const file of files) {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of createReadStream(join(directory, ...file.path.split('/')))) {
      size += chunk.length;
      if (size > file.size) return false;
      hash.update(chunk);
    }
    if (size !== file.size || hash.digest('hex') !== file.sha256) return false;
  }
  return existsSync(join(directory, '.verified.json'));
}

export async function desktopRelease({ root, env = process.env, fetcher = fetch, install = installDependencies, check = true, requireFiles = [] }) {
  const original = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (!env.YANLU_UPDATE_MANIFEST && !env.YANLU_UPDATE_PUBLIC_KEY) return { version: original.version, directory: root };
  let current = { version: original.version, directory: root };
  try {
    const url = new URL(env.YANLU_UPDATE_MANIFEST);
    const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
    if ((!loopback && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash ||
        !url.pathname.endsWith('/release.json')) throw new Error('更新源须指向受信任的 release.json。');
    const key = createPublicKey(await readFile(env.YANLU_UPDATE_PUBLIC_KEY));
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('更新公钥须采用 Ed25519。');
    const area = desktopPaths(root, env).releases;
    await mkdir(area, { recursive: true });
    const candidates = (await readdir(area)).filter(name => releasePattern.test(name))
      .sort((left, right) => compare(right.split('-')[0], left.split('-')[0]));
    for (const name of candidates) {
      try {
        const directory = join(area, name);
        const disk = JSON.parse(await readFile(join(directory, '.verified.json'), 'utf8'));
        const raw = Buffer.from(disk.manifest, 'base64');
        const manifest = signedManifest(raw, disk.signature, key);
        const id = manifest.version + '-' + createHash('sha256').update(raw).digest('hex').slice(0, 16);
        if ((name === id || name.startsWith(id + '-')) && compare(manifest.version, current.version) > 0 &&
            requireFiles.every(file => manifest.files.some(item => item.path === file)) &&
            await verifyCachedFiles(directory, manifest.files)) {
          current = { directory, version: manifest.version };
          break;
        }
      } catch { continue; }
    }
    if (!check) return current;
    const [raw, sig] = await Promise.all([
      smallFile(url, 60_000, fetcher), smallFile(new URL('release.sig', url), 1024, fetcher),
    ]);
    const signature = sig.toString('ascii').trim();
    const manifest = signedManifest(raw, signature, key);
    if (requireFiles.some(file => !manifest.files.some(item => item.path === file))) throw new Error('发布包缺少需要的已签名入口。');
    if (compare(manifest.version, current.version) <= 0) return current;
    const id = manifest.version + '-' + createHash('sha256').update(raw).digest('hex').slice(0, 16);
    const directory = join(area, id + '-' + randomBytes(4).toString('hex'));
    const staging = await mkdtemp(join(area, 'staging-'));
    try {
      const payload = new URL('files/', url);
      for (const file of manifest.files) await downloadReleaseFile(payload, file, staging, fetcher);
      const metadata = JSON.parse(await readFile(join(staging, 'package.json'), 'utf8'));
      if (metadata.name !== original.name || metadata.version !== manifest.version) throw new Error('更新包的项目名或版本不符。');
      await install(staging);
      await writeFile(join(staging, '.verified.json'), JSON.stringify({ manifest: raw.toString('base64'), signature }), { flag: 'wx' });
      await rename(staging, directory);
      return { directory, version: manifest.version, updated: true };
    } finally {
      const parent = await realpath(area);
      const temporary = await realpath(staging).catch(() => null);
      if (temporary && dirname(temporary) === parent && basename(temporary).startsWith('staging-')) {
        await rm(temporary, { recursive: true, force: true });
      }
    }
  } catch (error) {
    return { ...current, warning: error.message };
  }
}
