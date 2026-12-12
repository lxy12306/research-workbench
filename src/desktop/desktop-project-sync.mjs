import { workspaceRelativeParts, workspaceWireBytes } from './desktop-sync-protocol.mjs';
import { workspaceDigest, workspacePathKey } from '../compute/terminal-workspace.mjs';

export function createDesktopProjectSync({ store, canEdit, kind }) {
  const digests = new Map();

  function remember(id, data) {
    if (digests.size >= 4600) digests.delete(digests.keys().next().value);
    const info = { size: data.length, sha256: workspaceDigest(data) };
    digests.set(id, info);
    return info;
  }

  function manifest(project) {
    const result = [];
    for (const candidate of store.files(project)) {
      const path = candidate.folder ? candidate.folder + '/' + candidate.name : candidate.name;
      try { workspaceRelativeParts(path); }
      catch { continue; }
      let info = digests.get(candidate.id);
      if (!info) {
        const file = store.file(project, candidate.id);
        if (!file) continue;
        info = remember(candidate.id, file.data);
      }
      result.push({ id: candidate.id, path, ...info });
      if (result.length > 4500) throw new Error('该项目同步文件过多。');
    }
    return result;
  }

  return {
    canEdit,
    respond(device, project, request) {
      if (request.project !== project || !canEdit(device.user, project)) throw new Error('桌面设备已失去项目编辑权限。');
      if (request.action === 'manifest') return { files: manifest(project) };
      const { name, folder } = workspaceRelativeParts(request.path);
      const normalized = workspacePathKey(request.path);
      const matching = store.files(project).filter(file =>
        workspacePathKey(file.folder ? file.folder + '/' + file.name : file.name) === normalized);
      const current = matching[0];
      if (matching.length > 1 || (current && (current.name !== name || current.folder !== folder))) {
        throw new Error('项目中的同名路径冲突。');
      }
      if (request.action === 'get') {
        if (!current || current.id !== request.version) throw new Error('项目文件在同步期间已经更新。');
        const file = store.file(project, current.id);
        if (!file) throw new Error('项目文件在同步期间已经更新。');
        const info = digests.get(file.id) ?? remember(file.id, file.data);
        return { id: file.id, sha256: info.sha256, data: Buffer.from(file.data).toString('base64') };
      }
      if (request.action === 'put') {
        if (typeof request.version !== 'string' || request.version !== (current?.id ?? '')) {
          throw new Error('项目文件在同步期间已经更新。');
        }
        const bytes = workspaceWireBytes(request.data);
        const saved = store.putFile(project, name, kind(name), bytes, folder, request.version);
        if (!saved) throw new Error('项目文件在同步期间已经更新。');
        return { id: saved.id, sha256: remember(saved.id, bytes).sha256 };
      }
      throw new Error('无效的桌面同步请求。');
    },
  };
}
