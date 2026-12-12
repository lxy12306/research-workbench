import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

async function collectModules(root, directory, files) {
  for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
    const relative = directory + '/' + entry.name;
    if (entry.isDirectory() && /^[a-z0-9-]+$/.test(entry.name)) await collectModules(root, relative, files);
    else if (entry.isFile() && /^[a-z0-9-]+\.mjs$/.test(entry.name)) files.push(relative);
  }
}

export async function desktopSourceFiles(root, platform = process.platform) {
  const files = ['package.json', 'package-lock.json'];
  if (platform === 'win32') {
    for (const script of ['Desktop.cmd', 'Desktop.ps1', 'Hosted.cmd', 'Hosted.ps1']) if (existsSync(join(root, script))) files.push(script);
  }
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isFile() && /^[a-z0-9-]+\.mjs$/.test(entry.name) &&
        !['prepare-release.mjs', 'prepare-windows-install.mjs'].includes(entry.name)) files.push(entry.name);
  }
  if (existsSync(join(root, 'src'))) await collectModules(root, 'src', files);
  for (const entry of await readdir(join(root, 'public'), { withFileTypes: true })) {
    if (entry.isFile() && /^[a-z0-9-]+\.(?:js|css|html)$/.test(entry.name)) files.push('public/' + entry.name);
  }
  const compiler = platform === 'win32' ? 'tools/tectonic.exe' : 'tools/tectonic';
  if (existsSync(join(root, compiler))) files.push(compiler);
  const typst = platform === 'win32' ? 'tools/typst.exe' : 'tools/typst';
  if (existsSync(join(root, typst)) && existsSync(join(root, 'tools/typst-LICENSE'))) files.push(typst, 'tools/typst-LICENSE');
  return files.sort();
}
