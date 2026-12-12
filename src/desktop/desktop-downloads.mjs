import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { readDesktopPreference, writeDesktopPreference } from './desktop-preference-file.mjs';
import { startDesktopDownload } from './desktop-download-transfer.mjs';

export const desktopDownloadLimit = 64 * 1024 * 1024;
export class DownloadFolderChanged extends Error {}

const changed = () => new DownloadFolderChanged('下载位置已更改或不可访问，请重新选择目录。');
const localPath = value => typeof value === 'string' && /^[a-z]:[\\/]/i.test(value);
const samePath = (left, right) => left.toLowerCase() === right.toLowerCase();
const device = /^(?:con(?:in\$|out\$)?|prn|aux|nul|clock\$|com[0-9¹²³]|lpt[0-9¹²³])$/iu;

export function desktopDownloadName(value) {
  const name = value || '下载文件';
  const stem = name.split('.', 1)[0].trimEnd();
  if (name.length > 160 || /[\\/:*?"<>|\u0000-\u001f]/u.test(name) || /[. ]$/.test(name) || device.test(stem)) {
    throw new Error('保存的文件名无效。');
  }
  return name;
}

async function directoryIdentity(path) {
  if (!localPath(path)) throw changed();
  const normalized = resolve(path);
  try {
    const folder = await realpath(normalized);
    const info = await stat(folder, { bigint: true });
    if (!info.isDirectory() || !samePath(folder, normalized)) throw changed();
    return { folder, identity: info.dev + ':' + info.ino };
  } catch { throw changed(); }
}

export function createDesktopDownloads(file) {
  const transfers = new Set();
  let binding = Promise.resolve();

  function updateBinding(action) {
    // A directory change follows every admitted transfer before it and gates later transfers.
    const update = Promise.allSettled([binding, ...transfers]).then(action);
    binding = update.catch(() => {});
    return update;
  }

  async function current() {
    const record = await readDesktopPreference(file);
    return localPath(record?.folder) && /^[a-f0-9-]{36}$/.test(record.id) && /^\d+:\d+$/.test(record.identity) ? record : null;
  }
  function view(record) {
    return record ? { name: basename(record.folder) || record.folder, id: record.id } : { name: null, id: null };
  }
  function choose(path, signal) {
    return updateBinding(async () => {
      signal.throwIfAborted();
      const { folder, identity } = await directoryIdentity(path);
      signal.throwIfAborted();
      const record = { folder, identity, id: randomUUID() };
      await writeDesktopPreference(file, record);
      return view(record);
    });
  }
  async function check(id) {
    const record = await current();
    if (!record || id !== record.id || (await directoryIdentity(record.folder)).identity !== record.identity) throw changed();
    return record;
  }
  function save(id, name, data, signal) {
    const transfer = binding.then(async () => {
      const selected = await check(id);
      signal.throwIfAborted();
      const execution = startDesktopDownload(selected, name, data.length);
      // An early native exit may close stdin. The helper's exit status describes the failure.
      execution.child.stdin.on('error', () => {});
      execution.child.stdin.end(data);
      // The native transaction can finish even if the HTTP connection closes after admission.
      try {
        const { stdout } = await execution;
        return stdout.replace(/\r?\n$/, '');
      } catch (error) {
        if (error.code === 3) throw new Error('此目录已有过多同名下载。');
        if (error.code === 4) throw changed();
        throw new Error('无法将下载保存到选中的本机目录。', { cause: error });
      }
    });
    transfers.add(transfer);
    return transfer.finally(() => transfers.delete(transfer));
  }
  return { current, view, choose, check, save, reset: () => updateBinding(() => writeDesktopPreference(file, {})) };
}
