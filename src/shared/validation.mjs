export const FILE_LIMIT = 12 * 1024 * 1024;
export const TEXT_LIMIT = 60_000;

export function requireText(value, label, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new Error(`${label}须为 1 至 ${limit} 个字符。`);
  }
  return value.trim();
}

export function fileName(value) {
  const name = requireText(value, '文件名', 160);
  if (/[\\/:*?"<>|\u0000-\u001f]/u.test(name) || /^[. ]+$/.test(name)) {
    throw new Error('文件名包含无效字符。');
  }
  return name;
}

export function folderPath(value = '') {
  if (value === '') return '';
  const path = requireText(value, '目录路径', 600);
  const parts = path.split('/');
  if (parts.length > 10) throw new Error('项目目录最多支持 10 层。');
  return parts.map(fileName).join('/');
}
