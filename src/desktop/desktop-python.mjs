import { computeInput } from '../compute/compute.mjs';
import { fileName } from '../shared/validation.mjs';

export const desktopPythonKind = 'desktop-offline-python';
export const desktopPythonCapability = 'offline-python';

function decodeFiles(files, maxFiles, maxBytes) {
  if (!Array.isArray(files) || files.length > maxFiles) throw new Error('桌面 Python 文件数量无效。');
  const names = new Set();
  let count = 0;
  return files.map(item => {
    const name = fileName(item?.name);
    const encoded = item?.data;
    if (names.has(name) || typeof encoded !== 'string' || encoded.length % 4 ||
        encoded.length > Math.ceil((maxBytes - count) / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
      throw new Error('桌面 Python 文件内容无效或超过大小限制。');
    }
    const data = Buffer.from(encoded, 'base64');
    count += data.length;
    if (count > maxBytes || data.toString('base64') !== encoded) throw new Error('桌面 Python 文件内容无效或超过大小限制。');
    names.add(name);
    return { name, data };
  });
}

export function desktopPythonInput(input) {
  const files = decodeFiles(input?.files, 16, 8 * 1024 * 1024);
  const { source } = computeInput(input.source, files);
  return { source, files };
}

export function encodeDesktopPythonResult(result) {
  return {
    status: result.status, stdout: result.stdout, stderr: result.stderr,
    files: result.files.map(file => ({ name: file.name, data: file.data.toString('base64') })),
  };
}

export function desktopPythonResult(result) {
  if (![0, 1].includes(result?.status) || typeof result.stdout !== 'string' || typeof result.stderr !== 'string' ||
      result.stdout.length > 100_000 || result.stderr.length > 100_000) throw new Error('桌面 Python 返回了无效的执行结果。');
  return {
    status: result.status, stdout: result.stdout, stderr: result.stderr,
    files: decodeFiles(result.files, 18, 6 * 1024 * 1024),
  };
}
