import { unzipSync, zipSync } from 'fflate';

export function officeParts(bytes, keep, inspect = () => {}, { complete = false } = {}) {
  let entries = 0;
  let size = 0;
  const paths = complete ? new Set() : null;
  const parts = unzipSync(bytes, { filter({ name, originalSize }) {
    if (++entries > 1200) throw new Error('Office 文件包含过多组件。');
    if (paths) {
      const key = name.toLowerCase();
      if (paths.has(key) || key === '__proto__' || name.startsWith('/') ||
          /[\\:\x00-\x1f]/.test(name) || name.split('/').some(segment => segment === '.' || segment === '..')) {
        throw new Error('Office 文件包含重复或无效的组件路径。');
      }
      paths.add(key);
    }
    if (name.split('/').includes('..') || !keep(name)) return false;
    size += originalSize;
    if (size > 24 * 1024 * 1024) throw new Error('Office 文件展开后超过 24 MB。');
    return true;
  } });
  for (const [part, raw] of Object.entries(parts)) {
    if (!/\.(xml|rels)$/i.test(part)) continue;
    const contents = Buffer.from(raw).toString('utf8');
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(contents)) throw new Error('Office 文件包含无法读取的 XML 声明。');
    inspect(part, contents);
  }
  return parts;
}

export function readOfficeArchive(bytes, keep, inspect) {
  return Buffer.from(zipSync(officeParts(bytes, keep, inspect), { level: 0 }));
}
