import { createHash, createPrivateKey, sign } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopSourceFiles } from './src/desktop/desktop-source-files.mjs';
import { desktopReleaseProtocol } from './src/desktop/release-layout.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const [destination, keyFile] = process.argv.slice(2);
if (!destination || !keyFile) {
  console.error('用法：node prepare-release.mjs 发布目录 Ed25519私钥路径');
  process.exit(2);
}
const output = resolve(destination);
const key = createPrivateKey(await readFile(keyFile));
if (key.asymmetricKeyType !== 'ed25519') throw new Error('发布私钥须采用 Ed25519。');
const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
if (!/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(packageJson.version)) throw new Error('发布版本须使用主版本.次版本.修订号。');
await mkdir(output);
const records = [];
for (const path of await desktopSourceFiles(root)) {
  const data = await readFile(join(root, path));
  const target = join(output, 'files', path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, data, { flag: 'wx' });
  records.push({ path, size: data.length, sha256: createHash('sha256').update(data).digest('hex') });
}
const manifest = Buffer.from(JSON.stringify({
  protocol: desktopReleaseProtocol, version: packageJson.version, target: process.platform + '-' + process.arch, files: records,
}));
await writeFile(join(output, 'release.json'), manifest, { flag: 'wx' });
await writeFile(join(output, 'release.sig'), sign(null, manifest, key).toString('base64') + '\n', { flag: 'wx' });
console.log('签名发布文件已生成 · ' + output);
