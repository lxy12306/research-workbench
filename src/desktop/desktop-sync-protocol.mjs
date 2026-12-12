import { basename } from 'node:path';
import { FILE_LIMIT, folderPath } from '../shared/validation.mjs';
import { syncFileType, syncValidPart } from '../compute/terminal-workspace.mjs';

export const desktopSyncCapability = 'project-files-v1';
export const desktopSyncFrameLimit = Math.ceil(FILE_LIMIT / 3) * 4 + 128 * 1024;

export function workspaceRelativeParts(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 1800) throw new Error('同步文件路径无效。');
  const parts = value.split('/');
  const name = parts.pop();
  const folder = parts.join('/');
  if (parts.length > 10 || !syncFileType.test(name) || ![...parts, name].every(syncValidPart) ||
      (parts.length && folderPath(folder) !== folder) || basename(name) !== name) {
    throw new Error('同步文件路径无效。');
  }
  return { folder, name };
}

export function workspaceWireBytes(value) {
  if (typeof value !== 'string' || value.length % 4 || value.length > Math.ceil(FILE_LIMIT / 3) * 4 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new Error('同步文件数据无效。');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > FILE_LIMIT || bytes.toString('base64') !== value) throw new Error('同步文件数据无效。');
  return bytes;
}
