import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { lstat, link, mkdir, open, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { FILE_LIMIT, fileName } from '../shared/validation.mjs';

const allowed = /\.(csv|xls[xm]|parquet|doc[xm]|ppt[xm]|fits?|fts|mrcs?|map|ccp4|(?:nii|hdr|img)(?:\.gz)?|nrrd|nhdr|raw|dat|bin|gz|bz2|tiff?|np[yz]|obj|ply|stl|pcd|glb|3mf|dae|fa|fasta|fna|faa|fq|fastq|pdf|md|mmd|ipynb|txt|tex|typ|sty|cls|bst|bib|json|xml|svg|py|png|jpe?g|webp|otf|ttf|ttc)$/i;
const reserved = /^(?:aux|con|nul|prn|com[1-9²³¹]|lpt[1-9²³¹])(?:\.|$)/i;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const keyFor = path => path.normalize('NFC').toLowerCase();
const exec = promisify(execFile);
const replaceCommand = Buffer.from(
  '$ErrorActionPreference = "Stop"\n[IO.File]::Replace($env:YANLU_REPLACE_SOURCE, $env:YANLU_REPLACE_TARGET, $env:YANLU_REPLACE_BACKUP, $true)',
  'utf16le',
).toString('base64');

export async function replaceWindowsFile(source, target, backup) {
  const windows = process.env.SystemRoot || 'C:/Windows';
  const powershell = join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await exec(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', replaceCommand], {
    windowsHide: true, timeout: 8000, maxBuffer: 8000,
    env: { SystemRoot: windows, TEMP: process.env.TEMP, TMP: process.env.TMP,
      YANLU_REPLACE_SOURCE: source, YANLU_REPLACE_TARGET: target, YANLU_REPLACE_BACKUP: backup },
  });
}

function validPart(name) {
  try { return name === fileName(name) && !/[. ]$/.test(name) && !reserved.test(name); }
  catch { return false; }
}

function within(root, path) {
  const test = relative(root, path);
  return test !== '..' && !test.startsWith('..' + sep) && !isAbsolute(test);
}

async function contents(root, path) {
  const shape = await lstat(path);
  if (!shape.isFile() || shape.size > FILE_LIMIT) throw new Error('文件类型或大小不适合同步。');
  if (!within(root, await realpath(path))) throw new Error('项目目录边界已改变。');
  const file = await open(path, 'r');
  try {
    const before = await file.stat();
    if (!before.isFile() || before.ino !== shape.ino || before.dev !== shape.dev ||
        before.size !== shape.size || before.mtimeMs !== shape.mtimeMs) throw new Error('文件正在修改。');
    const data = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw new Error('文件正在修改。');
      offset += bytesRead;
    }
    const after = await file.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error('文件正在修改。');
    return data;
  } finally { await file.close(); }
}

async function copyToDisk(root, path, expected, data, replace) {
  let folder = root;
  const pieces = path.split('/');
  const name = pieces.pop();
  for (const piece of pieces) {
    folder = join(folder, piece);
    await mkdir(folder).catch(error => { if (error.code !== 'EEXIST') throw error; });
    if (!(await lstat(folder)).isDirectory() || !within(root, await realpath(folder))) throw new Error('目录边界已改变。');
  }
  if (!(await lstat(folder)).isDirectory() || !within(root, await realpath(folder))) throw new Error('目录边界已改变。');
  const temporary = join(folder, '.yanlu-' + randomUUID() + '.part');
  const target = join(folder, name);
  await writeFile(temporary, data, { flag: 'wx' });
  try {
    const safeFolder = await realpath(folder);
    const safeTemporary = await realpath(temporary);
    if (!within(root, safeFolder) || basename(temporary) !== basename(safeTemporary) ||
        dirname(safeTemporary) !== safeFolder) throw new Error('目录边界已改变。');
    if (expected === undefined) await link(temporary, target);
    else {
      if (digest(await contents(root, target)) !== expected) throw new Error('本机文件已更新。');
      const backup = temporary + '.before';
      await replace(temporary, target, backup);
      if (digest(await contents(root, backup)) === expected) await unlink(backup);
      else {
        const latest = digest(data);
        let saved = backup;
        try {
          if (digest(await contents(root, target)) === latest) {
            const displaced = temporary + '.displaced';
            await replace(backup, target, displaced);
            saved = displaced;
            if (digest(await contents(root, displaced)) === latest) {
              await unlink(displaced);
              saved = '';
            }
          }
        } catch { /* Keep the exact displaced version when rollback is unavailable. */ }
        const error = new Error('替换期间检测到本机编辑。');
        if (saved) error.backup = relative(root, saved);
        throw error;
      }
    }
  } finally {
    const resolved = await realpath(temporary).catch(() => null);
    if (resolved && within(root, resolved) && basename(resolved) === basename(temporary)) await unlink(temporary).catch(() => {});
  }
}

async function projectFiles(root) {
  const result = new Map();
  const collisions = new Set();
  let count = 0;
  async function walk(folder, prefix = '', remaining = 10) {
    if (!(await lstat(folder)).isDirectory() || !within(root, await realpath(folder))) throw new Error('目录边界已改变。');
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (++count > 4500) throw new Error('终端目录文件过多。');
      if (!validPart(entry.name)) continue;
      const path = prefix + entry.name;
      if (entry.isDirectory() && remaining > 0) await walk(join(folder, entry.name), path + '/', remaining - 1);
      else if (entry.isFile() && allowed.test(entry.name)) {
        const key = keyFor(path);
        if (result.has(key)) collisions.add(key);
        else result.set(key, path);
      }
    }
  }
  await walk(root);
  return { result, collisions };
}

export {
  allowed as syncFileType, contents as readWorkspaceFile, copyToDisk as writeWorkspaceFile,
  digest as workspaceDigest, keyFor as workspacePathKey, projectFiles as listWorkspaceFiles,
  validPart as syncValidPart,
};

export function workspaceEdit(base, local, remote) {
  if (local && local === remote) return 'same';
  if (local && (!remote || base === remote)) return 'upload';
  if (remote && (!local || base === local)) return 'download';
  return 'conflict';
}
export function createTerminalWorkspaces({ folders, store, enabled, replace = replaceWindowsFile }) {
  const sessions = new Map();
  const failures = new Map();
  let closing = false;

  async function synchronize(project, entry) {
    const root = entry.root;
    const { path } = folders.details(project);
    if (relative(root, await realpath(path)) !== '' || !(await lstat(path)).isDirectory()) {
      throw new Error('本机目录已改变。');
    }
    const snapshot = store.terminalWorkspace(project);
    const previous = new Map(snapshot.binding === entry.binding ? snapshot.records : []);
    const { result: device, collisions: clashes } = await projectFiles(root);
    const remote = new Map();
    for (const file of store.files(project)) {
      const parts = [ ...(file.folder ? file.folder.split('/') : []), file.name ];
      if (!allowed.test(file.name) || !parts.every(validPart)) continue;
      const candidate = parts.join('/');
      const id = keyFor(candidate);
      if (remote.has(id) && remote.get(id).name !== candidate) clashes.add(id);
      if (!remote.has(id)) remote.set(id, { file, name: candidate });
    }
    let uploaded = 0;
    let downloaded = 0;
    const conflicts = [];
    const ids = new Set([...previous.keys(), ...device.keys(), ...remote.keys()]);
    for (const id of ids) {
      if (entry.stopping) break;
      const local = device.get(id);
      const synced = remote.get(id);
      const base = previous.get(id);
      if (!local && !synced) { previous.delete(id); continue; }
      const name = local || synced.name;
      if (clashes.has(id) || (base && (!local || !synced))) { conflicts.push(name); continue; }
      try {
        const left = local && await contents(root, join(root, ...local.split('/')));
        const right = synced && store.file(project, synced.file.id)?.data;
        if (synced && !right) throw new Error('项目文件已更新。');
        const localHash = left && digest(left);
        const remoteHash = right && digest(right);
        const edit = workspaceEdit(base, localHash, remoteHash);
        if (edit === 'same') previous.set(id, localHash);
        else if (edit === 'upload') {
          const parts = (synced?.name || name).split('/');
          const leaf = parts.pop();
          const artifact = store.putFile(project, leaf, /\.(tex|typ)$/i.test(leaf) ? 'draft' : 'upload',
            left, parts.join('/'), synced?.file.id ?? '');
          if (!artifact) throw new Error('项目文件已更新。');
          previous.set(id, localHash);
          uploaded++;
        } else if (edit === 'download') {
          await copyToDisk(root, name, localHash, right, replace);
          previous.set(id, remoteHash);
          downloaded++;
        } else conflicts.push(name);
      } catch (error) { conflicts.push(error?.backup ? name + ' · 本机副本 ' + error.backup : name); }
    }
    store.terminalWorkspaceState(project, [...previous], entry.binding);
    return { uploaded, downloaded, conflictCount: conflicts.length, conflicts: conflicts.slice(0, 20), checked: new Date().toISOString() };
  }

  function run(project, entry) {
    if (entry.stopping) return Promise.resolve();
    entry.pending ??= synchronize(project, entry).then(result => {
      if (!entry.result || result.uploaded || result.downloaded || result.conflictCount || entry.result.conflictCount || entry.result.error) {
        entry.result = result;
      }
    }).catch(error => { entry.result = { error: error.message }; })
      .finally(() => { entry.pending = null; });
    return entry.pending;
  }

  function schedule(project, entry) {
    if (entry.stopping || entry.timer) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void run(project, entry);
    }, 250);
    entry.timer.unref();
  }

  async function start(project) {
    if (closing) throw new Error('工作台正在关闭。');
    const current = sessions.get(project);
    if (current?.stopping) {
      await current.shutdown;
      return start(project);
    }
    if (current) return current.ready;
    const entry = {};
    sessions.set(project, entry);
    entry.ready = (async () => {
      const { root, binding } = await folders.open(project);
      entry.root = root;
      entry.binding = binding;
      failures.delete(project);
      if (entry.stopping) return entry;
      entry.watcher = watch(root, { recursive: true }, (_event, name) => {
        if (!name || !basename(name).startsWith('.yanlu-')) schedule(project, entry);
      });
      entry.watcher.on('error', () => entry.watcher.close());
      entry.interval = setInterval(() => schedule(project, entry), 2400);
      entry.interval.unref();
      return entry;
    })().catch(error => {
      if (sessions.get(project) === entry) sessions.delete(project);
      failures.set(project, { error: error.message });
      throw error;
    });
    return entry.ready;
  }

  function stop(project, entry) {
    if (entry.shutdown) return entry.shutdown;
    entry.stopping = true;
    entry.watcher?.close();
    clearInterval(entry.interval);
    clearTimeout(entry.timer);
    entry.shutdown = Promise.allSettled([entry.ready, entry.pending]).then(() => {
      if (sessions.get(project) === entry) sessions.delete(project);
    });
    return entry.shutdown;
  }

  function status(project) {
    return { enabled: store.terminalWorkspace(project).enabled, ...folders.details(project), ...(sessions.get(project)?.result ?? failures.get(project)) };
  }

  return {
    available: enabled,
    status,
    isActive: project => sessions.has(project),
    async locate(project, file) {
      const { root } = await folders.open(project);
      if (!file) return root;
      const parts = [...(file.folder ? file.folder.split('/') : []), file.name];
      if (!parts.every(validPart)) return null;
      const path = join(root, ...parts);
      const actual = await realpath(path).catch(() => null);
      if (!actual || relative(path, actual) !== '') return null;
      const bytes = await contents(root, path).catch(() => null);
      return bytes?.equals(file.data) ? path : null;
    },
    async change(project, action) {
      if (action === 'disable') {
        store.terminalWorkspaceEnabled(project, false);
        failures.delete(project);
        const entry = sessions.get(project);
        if (entry) await stop(project, entry);
      } else if (action === 'enable' || action === 'sync') {
        if (action === 'sync' && !status(project).enabled) throw new Error('请先启用终端目录同步。');
        const entry = await start(project);
        if (entry.stopping) throw new Error('终端目录同步正在停止。');
        store.terminalWorkspaceEnabled(project, true);
        await run(project, entry);
      } else throw new Error('未知的终端目录操作。');
      return status(project);
    },
    async restore() {
      if (!enabled) return;
      for (const project of store.activeTerminalWorkspaces()) {
        if (closing) return;
        try { const entry = await start(project); schedule(project, entry); }
        catch { /* The directory may be re-enabled by the local operator. */ }
      }
    },
    async close() {
      closing = true;
      await Promise.allSettled([...sessions.entries()].map(([id, entry]) => stop(id, entry)));
    },
  };
}
