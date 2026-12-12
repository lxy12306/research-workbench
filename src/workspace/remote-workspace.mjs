import { fileName, FILE_LIMIT, folderPath } from '../shared/validation.mjs';

const workspaceRunner = String.raw`
import base64, errno, heapq, json, os, re, stat, sys, uuid
from contextlib import ExitStack

limit = ${FILE_LIMIT}
directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
file_flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK

class WorkspaceError(Exception):
    pass

def valid_name(name):
    return (isinstance(name, str) and 0 < len(name) <= 160 and name == name.strip() and
            not re.search(r'[\\/:*?"<>|\x00-\x1f\ud800-\udfff]', name) and len(name.encode("utf-16-le")) <= 320 and
            not all(char in ". " for char in name) and not name.startswith(".yanlu-transfer-"))

def folder_fd(stack, root, parts):
    if not root.startswith("/") or root == "/" or not isinstance(parts, list) or len(parts) > 10:
        raise WorkspaceError("path")
    current = os.open("/", directory_flags)
    stack.callback(os.close, current)
    for part in root.split("/")[1:] + parts:
        if not part or part in (".", "..") or "/" in part:
            raise WorkspaceError("path")
        current = os.open(part, directory_flags, dir_fd=current)
        stack.callback(os.close, current)
    return current

def list_folder(directory, after):
    def entries(scan):
        for entry in scan:
            name = entry.name
            if name <= after or not valid_name(name):
                continue
            try:
                info = entry.stat(follow_symlinks=False)
            except FileNotFoundError:
                continue
            if stat.S_ISDIR(info.st_mode):
                yield {"name": name, "directory": True, "size": None}
            elif stat.S_ISREG(info.st_mode):
                yield {"name": name, "directory": False, "size": info.st_size}
    with os.scandir(directory) as scan:
        collected = heapq.nsmallest(101, entries(scan), key=lambda item: item["name"])
    return {"items": collected[:100], "more": len(collected) > 100}

def read_file(directory, name):
    with os.fdopen(os.open(name, file_flags, dir_fd=directory), "rb") as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode):
            raise WorkspaceError("path")
        if before.st_size > limit:
            raise WorkspaceError("size")
        contents = stream.read(before.st_size + 1)
        after = os.fstat(stream.fileno())
        if (len(contents) != before.st_size or after.st_size != before.st_size or
                after.st_mtime_ns != before.st_mtime_ns or after.st_ctime_ns != before.st_ctime_ns):
            raise WorkspaceError("changed")
    return {"data": base64.b64encode(contents).decode("ascii")}

def publish_file(directory, name, encoded):
    temporary = ".yanlu-transfer-" + uuid.uuid4().hex
    contents = base64.b64decode(encoded, validate=True)
    if len(contents) > limit:
        raise WorkspaceError("size")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    os.mkdir(temporary, 0o700, dir_fd=directory)
    staging = os.open(temporary, directory_flags, dir_fd=directory)
    staged = os.fstat(staging)
    try:
        with os.fdopen(os.open("data", flags, 0o600, dir_fd=staging), "wb") as stream:
            stream.write(contents)
            stream.flush()
            os.fsync(stream.fileno())
        os.link("data", name, src_dir_fd=staging, dst_dir_fd=directory, follow_symlinks=False)
    finally:
        try:
            os.unlink("data", dir_fd=staging)
        except FileNotFoundError:
            pass
        finally:
            os.close(staging)
        try:
            current = os.stat(temporary, dir_fd=directory, follow_symlinks=False)
            if (current.st_dev, current.st_ino) == (staged.st_dev, staged.st_ino):
                os.rmdir(temporary, dir_fd=directory)
        except OSError:
            pass
    return {"name": name, "size": len(contents)}

try:
    data = json.loads(sys.stdin.buffer.read(17000001))
    parts = data["parts"]
    if not isinstance(parts, list) or not all(valid_name(part) for part in parts):
        raise WorkspaceError("path")
    with ExitStack() as stack:
        directory = folder_fd(stack, data["root"], parts)
        operation = data["operation"]
        if operation == "list":
            result = list_folder(directory, data.get("after", ""))
        else:
            name = data["name"]
            if not valid_name(name):
                raise WorkspaceError("path")
            if operation == "read":
                result = read_file(directory, name)
            elif operation == "publish":
                result = publish_file(directory, name, data["data"])
            else:
                raise WorkspaceError("path")
except WorkspaceError as error:
    result = {"error": str(error)}
except OSError as error:
    result = {"error": {errno.ENOENT: "missing", errno.EEXIST: "exists", errno.ELOOP: "path",
                        errno.ENOTDIR: "path", errno.EACCES: "permission", errno.EPERM: "permission"}.get(error.errno, "remote")}
except (KeyError, TypeError, ValueError):
    result = {"error": "path"}
print(json.dumps(result, ensure_ascii=True))
`;
const encoded = Buffer.from(workspaceRunner).toString('base64');
const runner = ['-I', '-c', `exec(__import__("base64").b64decode("${encoded}"))`];
const remoteErrors = {
  path: ['远程文件或目录路径无效。', 400],
  missing: ['远程文件或目录已不存在。', 404],
  exists: ['远程目标已存在。可以选择其它文件名。', 409],
  changed: ['读取期间远程文件发生变化。请刷新目录后重试。', 409],
  size: ['文件超过 12 MiB 的项目文件上限。', 413],
  permission: ['已登记的 SSH 账号无法访问此路径。', 403],
  remote: ['远程工作区无法完成文件操作。', 502],
};
const projectPattern = /^[a-z0-9-]{1,80}$/;
const hostPattern = /^[a-z0-9-]{1,80}$/;
const cleanSegments = value => {
  const path = folderPath(value);
  return path ? path.split('/') : [];
};

export class RemoteWorkspaceError extends Error {
  constructor(code) {
    const [message, status] = Object.hasOwn(remoteErrors, code) ? remoteErrors[code] : remoteErrors.remote;
    super(message);
    this.status = status;
  }
}

export function createRemoteWorkspace(env, resolveHost, execute) {
  const configured = env.YANLU_SSH_FILE_ROOTS ? JSON.parse(env.YANLU_SSH_FILE_ROOTS) : [];
  if (!Array.isArray(configured) || configured.length > 50) throw new Error('远程目录须通过 JSON 数组配置。');
  const projects = new Map();
  for (const item of configured) {
    if (!item || typeof item.project !== 'string' || !projectPattern.test(item.project) ||
        typeof item.host !== 'string' || !hostPattern.test(item.host) ||
        typeof item.root !== 'string' || item.root.length > 600 ||
        !/^\/(?:[^/\u0000-\u001f]+\/)*[^/\u0000-\u001f]+$/u.test(item.root) ||
        item.root.split('/').some(part => part === '.' || part === '..') || projects.has(item.project)) {
      throw new Error('远程目录配置需要不同的项目、SSH 宿主 ID 及真实的绝对目录。');
    }
    projects.set(item.project, { host: item.host, root: item.root });
  }
  const active = new Map();
  async function request(project, operation, folder, values, signal) {
    const mapping = projects.get(project);
    const host = mapping && resolveHost(mapping.host);
    if (!host) throw new RemoteWorkspaceError('missing');
    if ([...active.values()].reduce((total, count) => total + count, 0) >= 3) {
      throw new Error('远程文件操作正在使用全部连接，请稍后重试。');
    }
    const parts = cleanSegments(folder);
    active.set(mapping.host, (active.get(mapping.host) ?? 0) + 1);
    try {
      const raw = await execute(host, runner, { program: 'python3', signal, timeout: 120_000,
        outputLimit: 17_000_000, input: JSON.stringify({ operation, root: mapping.root, parts, ...values }) });
      const result = JSON.parse(raw);
      if (result.error) throw new RemoteWorkspaceError(result.error);
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof RemoteWorkspaceError) throw error;
      throw new RemoteWorkspaceError('remote');
    } finally {
      const remaining = active.get(mapping.host) - 1;
      if (remaining) active.set(mapping.host, remaining);
      else active.delete(mapping.host);
    }
  }
  return {
    enabled: project => Boolean(projects.has(project) && resolveHost(projects.get(project).host)),
    inUse: host => active.has(host),
    async list(project, folder, after, signal) {
      const page = await request(project, 'list', folder, { after: after ? fileName(after) : '' }, signal);
      if (!Array.isArray(page.items) || page.items.length > 100) throw new RemoteWorkspaceError('remote');
      return { files: page.items.map(item => ({
        name: fileName(item.name), directory: item.directory === true,
        size: Number.isSafeInteger(item.size) && item.size >= 0 ? item.size : null,
      })), more: page.more === true };
    },
    async read(project, folder, name, signal) {
      const result = await request(project, 'read', folder, { name: fileName(name) }, signal);
      if (typeof result.data !== 'string' || result.data.length > 4 * Math.ceil(FILE_LIMIT / 3)) throw new RemoteWorkspaceError('remote');
      const data = Buffer.from(result.data, 'base64');
      if (result.data !== data.toString('base64')) throw new RemoteWorkspaceError('remote');
      return data;
    },
    async publish(project, folder, name, data, signal) {
      if (data.byteLength > FILE_LIMIT) throw new RemoteWorkspaceError('size');
      const target = fileName(name);
      const size = data.byteLength;
      const result = await request(project, 'publish', folder, { name: target, data: Buffer.from(data).toString('base64') }, signal);
      if (result.name !== target || result.size !== size) throw new RemoteWorkspaceError('remote');
      return { name: target, size };
    },
  };
}
