const supported = /\.(csv|xls[xm]|parquet|doc[xm]|ppt[xm]|fits?|fts|mrcs?|map|ccp4|(?:nii|hdr|img)(?:\.gz)?|nrrd|nhdr|raw|dat|bin|gz|tiff?|np[yz]|obj|ply|stl|pcd|glb|3mf|dae|fa|fasta|fna|faa|fq|fastq|pdf|md|mmd|ipynb|txt|tex|typ|sty|cls|bst|bib|json|xml|svg|py|png|jpe?g|webp)$/i;
const fileLimit = 12 * 1024 * 1024;
const permission = { mode: 'readwrite' };
const relativePath = (folder, name) => folder ? folder + '/' + name : name;
const pathKey = path => path.normalize('NFC').toLowerCase();
const segment = name => name && name.length <= 160 && !/[\\/:*?"<>|\u0000-\u001f]/u.test(name) &&
  !/[. ]$/.test(name) && !/^(?:aux|con|nul|prn|com[0-9²³¹]|lpt[0-9²³¹])(?:\.|$)/i.test(name);

async function database(mode, operation) {
  const request = indexedDB.open('yanlu-native-folders', 1);
  const connection = await new Promise((resolve, reject) => {
    request.onupgradeneeded = () => request.result.createObjectStore('project');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = connection.transaction('project', mode);
      const item = operation(tx.objectStore('project'));
      tx.oncomplete = () => resolve(item.result);
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } finally { connection.close(); }
}

export const folderBinding = key => database('readonly', table => table.get(key));
const lock = (key, callback) => navigator.locks ? navigator.locks.request('yanlu-sync:' + key, callback) : callback();
export const bindFolder = (key, handle) => lock(key, () => database('readwrite', table => table.put({ handle, records: [] }, key)));
export const unbindFolder = key => lock(key, () => database('readwrite', table => table.delete(key)));
export const downloadFolder = key => database('readonly', table => table.get('download:' + key));
export const setDownloadFolder = (key, handle) => lock('downloads', () => database('readwrite', table =>
  handle ? table.put(handle, 'download:' + key) : table.delete('download:' + key)));

async function checksum(file) {
  const result = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return [...new Uint8Array(result)].map(value => value.toString(16).padStart(2, '0')).join('');
}

async function walk(folder, name, depth, index, result) {
  for await (const [label, handle] of folder.entries()) {
    if (!segment(label)) continue;
    const path = relativePath(name, label);
    if (++result.visited > 4000) throw new Error('目录包含过多条目。');
    if (handle.kind === 'directory' && depth < 10) {
      await walk(handle, path, depth + 1, index, result);
    } else if (handle.kind === 'file' && supported.test(label)) {
      const key = pathKey(path);
      if (index.has(key)) result.conflicts.add(path);
      else index.set(key, { path, handle });
    }
  }
}

async function replaceLocal(root, path, current, expected, source) {
  let handle = current?.handle;
  let createdAt;
  if (!handle) {
    const parts = path.split('/');
    const name = parts.pop();
    let folder = root;
    for (const part of parts) folder = await folder.getDirectoryHandle(part, { create: true });
    try {
      await folder.getFileHandle(name);
      throw new Error('同步时本机文件已创建。');
    } catch (error) {
      if (error.name !== 'NotFoundError') throw error;
    }
    handle = await folder.getFileHandle(name, { create: true });
    const initial = await handle.getFile();
    if (initial.size !== 0) throw new Error('同步时本机文件已创建。');
    createdAt = initial.lastModified;
  }
  let output;
  const unchanged = async () => {
    const latest = await handle.getFile();
    return current ? (await checksum(latest)) === expected : latest.size === 0 && latest.lastModified === createdAt;
  };
  try {
    output = await handle.createWritable({ mode: 'exclusive' });
    if (!await unchanged()) throw new Error('同步时本机文件已改动。');
    await output.write(source);
    if (!await unchanged()) throw new Error('同步时本机文件已改动。');
    await output.close();
  } catch (error) {
    await output?.abort().catch(() => {});
    // The browser cannot conditionally remove the empty entry if another writer has changed it.
    throw error;
  }
}

export async function writeFolderDownload(key, root, offeredName, blob) {
  const name = segment(offeredName) ? offeredName : '下载文件';
  const ending = name.lastIndexOf('.');
  const dot = name.length - ending <= 24 ? ending : -1;
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  return lock('downloads', async () => {
    const current = await downloadFolder(key);
    if (!current || !await root.isSameEntry(current)) return null;
    for (let index = 1; index <= 1000; index++) {
      const suffix = index === 1 ? '' : ' (' + index + ')';
      const candidate = stem.slice(0, 160 - suffix.length - extension.length).replace(/[\ud800-\udbff]$/, '') + suffix + extension;
      try { await root.getFileHandle(candidate); }
      catch (error) {
        if (error.name === 'TypeMismatchError') continue;
        if (error.name !== 'NotFoundError') throw error;
        await replaceLocal(root, candidate, null, null, blob);
        return candidate;
      }
    }
    throw new Error('此目录已有过多同名下载。');
  });
}

export async function synchronizeFolder({ key, binding, files, download, upload }) {
  const handle = binding.handle;
  if (handle.requestPermission && await handle.requestPermission(permission) !== 'granted') throw new Error('此目录需要读写权限。');
  const synchronize = async () => {
    const latest = await folderBinding(key);
    if (!latest || !await handle.isSameEntry(latest.handle)) throw new Error('目录绑定已更改。');
    const previous = new Map(latest.records);
    const local = new Map();
    const remote = new Map();
    const conflicts = new Set();
    const blocked = new Set();
    await walk(handle, '', 0, local, { visited: 0, conflicts });
    for (const path of conflicts) blocked.add(pathKey(path));
    for (const file of await files()) {
      const path = relativePath(file.folder, file.name);
      if (!supported.test(file.name) || !path.split('/').every(segment)) continue;
      const id = pathKey(path);
      if (remote.has(id) && remote.get(id).path !== path) {
        conflicts.add(path);
        blocked.add(id);
      } else if (!remote.has(id)) remote.set(id, { path, file });
    }
    const keys = new Set([...previous.keys(), ...local.keys(), ...remote.keys()]);
    let uploaded = 0;
    let downloaded = 0;
    for (const id of keys) {
      if (blocked.has(id)) continue;
      const onDisk = local.get(id);
      const inProject = remote.get(id);
      const old = previous.get(id);
      if (!onDisk && !inProject) { previous.delete(id); continue; }
      const path = onDisk?.path || inProject.path;
      if (old && (!onDisk || !inProject)) { conflicts.add(path); continue; }
      try {
        const deviceFile = onDisk && await onDisk.handle.getFile();
        if ((deviceFile?.size ?? 0) > fileLimit || (inProject?.file.size ?? 0) > fileLimit) {
          conflicts.add(path);
          continue;
        }
        const projectFile = inProject && await download(inProject.file.id);
        const left = deviceFile && await checksum(deviceFile);
        const right = projectFile && await checksum(projectFile);
        if (left && left === right) previous.set(id, left);
        else if (deviceFile && (!projectFile || old === right)) {
          const parts = (inProject?.path || path).split('/');
          const name = parts.pop();
          await upload(name, deviceFile, parts.join('/'), inProject?.file.id);
          previous.set(id, left);
          uploaded++;
        } else if (projectFile && (!deviceFile || old === left)) {
          await replaceLocal(handle, path, onDisk, left, projectFile);
          previous.set(id, right);
          downloaded++;
        } else conflicts.add(path);
      } catch {
        conflicts.add(path);
      }
    }
    await database('readwrite', table => table.put({ handle, records: [...previous] }, key));
    return { uploaded, downloaded, conflicts: [...conflicts].slice(0, 20), conflictCount: conflicts.size };
  };
  return lock(key, synchronize);
}
