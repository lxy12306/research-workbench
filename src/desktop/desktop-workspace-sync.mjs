import { randomUUID } from 'node:crypto';
import { lstat, link, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { createWorkspaceFolders } from '../workspace/workspace-folders.mjs';
import { listWorkspaceFiles, readWorkspaceFile, replaceWindowsFile, workspaceDigest, workspaceEdit,
  workspacePathKey, writeWorkspaceFile } from '../compute/terminal-workspace.mjs';
import { workspaceRelativeParts, workspaceWireBytes } from './desktop-sync-protocol.mjs';

const stateLimit = 9 * 1024 * 1024;
const rootBinding = (root, stat) => workspaceDigest(JSON.stringify([root, String(stat.dev), String(stat.ino)]));

export async function configureDeviceWorkspace(credentialFile, project, path) {
  if (!/^[a-z0-9-]{1,80}$/.test(project)) throw new Error('同步目录需要有效的项目 ID。');
  const folders = createWorkspaceFolders(credentialFile, JSON.stringify({ [project]: path }));
  const { root } = await folders.open(project);
  const disk = await lstat(root, { bigint: true });
  const binding = rootBinding(root, disk);
  const stateFile = credentialFile + '.sync-' + project + '.json';
  return { project, root, stateFile, binding };
}

async function portableReplace(source, target, backup) {
  await rename(target, backup);
  try { await link(source, target); }
  catch (error) {
    try {
      await link(backup, target);
      await unlink(backup);
    } catch {
      error.backup = backup;
    }
    throw error;
  }
  await unlink(source).catch(() => {});
}

async function loadBase(workspace) {
  try {
    const stat = await lstat(workspace.stateFile);
    if (!stat.isFile() || stat.size > stateLimit) throw new Error('桌面同步记录无效。');
    const state = JSON.parse(await readFile(workspace.stateFile, 'utf8'));
    if (state.binding !== workspace.binding) return new Map();
    if (!Array.isArray(state.files) || state.files.length > 4500 || state.files.some(item =>
      !Array.isArray(item) || typeof item[0] !== 'string' || !/^[a-f0-9]{64}$/.test(item[1]))) {
      throw new Error('桌面同步记录无效。');
    }
    return new Map(state.files);
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw error;
  }
}

async function saveBase(workspace, files) {
  const temporary = workspace.stateFile + '.' + randomUUID() + '.part';
  const state = JSON.stringify({ binding: workspace.binding, files: [...files] });
  if (Buffer.byteLength(state) > stateLimit) throw new Error('桌面同步记录过大。');
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(state);
      await file.sync();
    } finally { await file.close(); }
    await rename(temporary, workspace.stateFile);
  } finally { await unlink(temporary).catch(() => {}); }
}

async function verifyWorkspaceRoot(workspace) {
  const { root } = workspace;
  const shape = await lstat(root, { bigint: true });
  if (!shape.isDirectory() || relative(root, await realpath(root)) !== '' ||
      workspace.binding !== rootBinding(root, shape)) {
    throw new Error('桌面同步目录已改变。重新绑定后才能继续同步。');
  }
}

export function followDeviceWorkspace(workspace, request, status) {
  let stopped = false;
  let working;
  let previousStatus;
  const replace = process.platform === 'win32' ? replaceWindowsFile : portableReplace;
  const sync = input => request({ ...input, project: workspace.project });

  async function cycle() {
    const { root } = workspace;
    await verifyWorkspaceRoot(workspace);
    const base = await loadBase(workspace);
    const before = JSON.stringify([...base]);
    const { result: local, collisions } = await listWorkspaceFiles(root);
    const { files } = await sync({ action: 'manifest' });
    if (!Array.isArray(files) || files.length > 4500) throw new Error('项目返回了无效的同步清单。');
    const remote = new Map();
    for (const file of files) {
      workspaceRelativeParts(file.path);
      if (typeof file.id !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('项目返回了无效的同步文件。');
      const key = workspacePathKey(file.path);
      if (remote.has(key)) collisions.add(key);
      else remote.set(key, file);
    }

    let uploaded = 0;
    let downloaded = 0;
    const conflicts = [];
    for (const key of new Set([...base.keys(), ...local.keys(), ...remote.keys()])) {
      if (stopped) return;
      const left = local.get(key);
      const right = remote.get(key);
      const old = base.get(key);
      if (!left && !right) { base.delete(key); continue; }
      const path = left ?? right.path;
      if (collisions.has(key) || (old && (!left || !right))) { conflicts.push(path); continue; }
      try {
        const localBytes = left && await readWorkspaceFile(root, join(root, ...left.split('/')));
        if (stopped) return;
        const localSha = localBytes && workspaceDigest(localBytes);
        const edit = workspaceEdit(old, localSha, right?.sha256);
        if (edit === 'same') base.set(key, localSha);
        else if (edit === 'upload') {
          await verifyWorkspaceRoot(workspace);
          if (stopped) return;
          const { sha256 } = await sync({ action: 'put', path: right?.path ?? path, version: right?.id ?? '',
            data: localBytes.toString('base64') });
          if (sha256 !== localSha) throw new Error('服务器文件摘要与原件不一致。');
          base.set(key, sha256);
          uploaded++;
        } else if (edit === 'download') {
          const data = await sync({ action: 'get', path: right.path, version: right.id });
          if (stopped) return;
          const bytes = workspaceWireBytes(data.data);
          if (data.id !== right.id || data.sha256 !== right.sha256 || workspaceDigest(bytes) !== right.sha256) {
            throw new Error('下载文件版本或摘要不一致。');
          }
          await verifyWorkspaceRoot(workspace);
          if (stopped) return;
          await writeWorkspaceFile(root, path, localSha, bytes, replace);
          base.set(key, right.sha256);
          downloaded++;
        } else conflicts.push(path);
      } catch (error) {
        conflicts.push(error?.backup ? path + ' · 本机副本 ' + relative(root, error.backup) : path);
      }
    }
    if (stopped) return;
    if (before !== JSON.stringify([...base])) await saveBase(workspace, base);
    return { uploaded, downloaded, conflictCount: conflicts.length, conflicts: conflicts.slice(0, 20) };
  }

  function start() {
    if (stopped || working) return;
    working = cycle().catch(error => ({ error: error.message })).then(result => {
      if (stopped || !result) return;
      const current = JSON.stringify(result);
      if (current !== previousStatus) status(result);
      previousStatus = current;
    }).finally(() => { working = undefined; });
  }

  const interval = setInterval(start, 2400);
  interval.unref();
  start();
  return () => { stopped = true; clearInterval(interval); };
}
