import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { desktopSourceFiles } from './src/desktop/desktop-source-files.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('.', import.meta.url));
const [destination, nodeZip, wix, profile = 'desktop', versionOverride] = process.argv.slice(2);
if (process.platform !== 'win32' || process.arch !== 'x64' || !destination || !nodeZip || !wix ||
  !/^[a-z0-9][a-z0-9-]{0,59}$/.test(profile) || !/\.msi$/i.test(destination)) {
  console.error('用法（Windows x64）：node prepare-windows-install.mjs 输出.msi Node-24.20.0官方zip WiX工具目录 [安装标识] [版本]');
  process.exit(2);
}

const target = resolve(destination);
const toolDirectory = resolve(wix);
const app = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const version = versionOverride ?? app.version;
if (!/^\d{1,3}\.\d{1,3}\.\d{1,5}$/.test(version) ||
  version.split('.').some((part, index) => Number(part) > (index < 2 ? 255 : 65_535))) throw new Error('版本不符合 MSI 的版本范围。');
const originalTemp = await realpath(tmpdir());
const staged = await mkdtemp(join(originalTemp, 'yanlu-windows-release-'));
const runtimeVersion = '24.20.0';
const archiveHash = '6cac9ffbca8f6a47091e4b5c772e0606049c3871cb67d900c0cedde630e545ba';
const nodeExecutableHash = '5c976096e04e5c2c1f091938926234cc9fbebfe9787ddd149351b3b0ecc707b5';
const installer = join(root, 'windows-installer');
const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  /^(?:PATH|SYSTEMROOT|WINDIR|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|LANG)$/i.test(name)));
const run = async (command, args, cwd = staged, timeout = 900_000) => {
  try {
    return await exec(command, args, { cwd, env: environment, windowsHide: true, timeout, maxBuffer: 5_000_000 });
  } catch (error) {
    if (error.killed) error.message += `\n${basename(command)} 已终止，等待上限为 ${timeout / 1000} 秒。`;
    throw error;
  }
};
const sha256 = data => createHash('sha256').update(data).digest('hex');

function installId(label) {
  const bytes = createHash('sha1').update('yanlu.workbench.windows.msi/' + profile + '/' + label).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 0x50;
  bytes[8] = (bytes[8] & 63) | 0x80;
  const id = bytes.toString('hex');
  return [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20)].join('-');
}

const xml = value => value.replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
})[character]);
const wixId = (kind, path) => kind + sha256(path).slice(0, 28);

async function applicationComponents(payload) {
  const components = [];
  async function directory(path) {
    const nodes = [];
    const files = [];
    const entries = await readdir(join(payload, path), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      const relative = path ? path + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        const children = await directory(relative);
        if (children) nodes.push(`<Directory Id="${wixId('D', relative)}" Name="${xml(entry.name)}">${children}</Directory>`);
      } else if (entry.isFile()) {
        files.push(`<File Id="${wixId('F', relative)}"${files.length ? '' : ' KeyPath="yes"'} Source="${xml(join(payload, relative))}"/>`);
      } else {
        throw new Error('安装包包含不支持的文件类型 · ' + relative);
      }
    }
    if (files.length) {
      const id = wixId('C', path);
      components.push(`<ComponentRef Id="${id}"/>`);
      nodes.unshift(`<Component Id="${id}" Guid="${installId('directory/' + path)}" Win64="yes">\n${files.join('\n')}\n</Component>`);
    }
    return nodes.join('\n');
  }
  const entries = await directory('');
  return '<Wix xmlns="http://schemas.microsoft.com/wix/2006/wi"><Fragment><DirectoryRef Id="INSTALLFOLDER">\n' +
    entries + '\n</DirectoryRef><ComponentGroup Id="ApplicationFiles">\n' + components.join('\n') + '\n</ComponentGroup></Fragment></Wix>';
}

try {
  const packedNode = await readFile(resolve(nodeZip));
  if (sha256(packedNode) !== archiveHash) throw new Error('Node.js 运行时 ZIP 未通过 SHA-256 校验。');
  const checkedZip = join(staged, 'node.zip');
  await writeFile(checkedZip, packedNode);
  const extractedNode = join(staged, 'node-v' + runtimeVersion + '-win-x64');
  await run('tar.exe', ['-xf', checkedZip]);
  if (sha256(await readFile(join(extractedNode, 'node.exe'))) !== nodeExecutableHash) throw new Error('Node.js 可执行文件校验失败。');

  const payload = join(staged, 'payload');
  await mkdir(payload);
  for (const relative of await desktopSourceFiles(root, 'win32')) {
    const targetFile = join(payload, relative);
    await mkdir(dirname(targetFile), { recursive: true });
    await copyFile(join(root, relative), targetFile);
  }
  const { compileFolderPicker } = await import(pathToFileURL(join(payload, 'src/workspace/workspace-folders.mjs')).href);
  await mkdir(join(payload, 'tools'), { recursive: true });
  await compileFolderPicker(join(payload, 'tools', 'YanluFolderPicker.exe'));
  if (version !== app.version) {
    const lock = JSON.parse(await readFile(join(payload, 'package-lock.json'), 'utf8'));
    app.version = lock.version = lock.packages[''].version = version;
    await writeFile(join(payload, 'package.json'), JSON.stringify(app));
    await writeFile(join(payload, 'package-lock.json'), JSON.stringify(lock));
  }
  await writeFile(join(payload, 'yanlu-install.json'), JSON.stringify({ profile }));
  await copyFile(join(installer, 'StartInstalled.ps1'), join(payload, 'StartInstalled.ps1'));
  const runtime = join(payload, 'runtime');
  await mkdir(join(runtime, 'node_modules'), { recursive: true });
  for (const name of ['node.exe', 'LICENSE']) await copyFile(join(extractedNode, name), join(runtime, name));
  await cp(join(extractedNode, 'node_modules', 'npm'), join(runtime, 'node_modules', 'npm'), { recursive: true });
  const node = join(runtime, 'node.exe');
  const npm = join(runtime, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  console.log('正在按照锁文件安装运行依赖。');
  await run(node, [npm, 'ci', '--ignore-scripts', '--omit=dev', '--prefer-offline', '--no-audit', '--no-fund'], payload);
  await run(node, ['-e', "require('node-pty'); require('@napi-rs/canvas'); require('ws')"], payload);

  const displayName = profile === 'desktop' ? '研录科研工作台' : '研录科研工作台 ' + profile;
  const installFolder = profile === 'desktop' ? 'Yanlu Workbench' : 'Yanlu Workbench ' + profile;
  const vars = {
    ProductId: installId('product/' + version),
    UpgradeId: installId('upgrade'),
    ShortcutId: installId('shortcut'),
    ProductVersion: version,
    DisplayName: displayName,
    InstallFolder: installFolder,
    Profile: profile,
    LicensePath: join(installer, 'Notice.rtf'),
  };
  const fileList = join(staged, 'Payload.wxs');
  const program = name => join(toolDirectory, name + '.exe');
  await writeFile(fileList, await applicationComponents(payload));
  const objects = [];
  for (const wxs of [join(installer, 'Workbench.wxs'), fileList]) {
    const object = join(staged, basename(wxs, '.wxs') + '.wixobj');
    await run(program('candle'), ['-nologo', '-arch', 'x64', '-ext', 'WixUIExtension',
      ...Object.entries(vars).map(([key, value]) => '-d' + key + '=' + value), '-out', object, wxs]);
    objects.push(object);
  }
  console.log('正在生成 Windows 安装包。');
  const msi = join(staged, 'Workbench.msi');
  const linked = await run(program('light'), ['-nologo', '-ext', 'WixUIExtension', '-cultures:zh-cn',
    '-sice:ICE38', '-sice:ICE64', '-sice:ICE91', '-out', msi, ...objects], staged, 1_800_000);
  if (linked.stdout.trim()) console.log(linked.stdout.trim());
  await copyFile(msi, target, constants.COPYFILE_EXCL);
  console.log(target);
} catch (error) {
  console.error('安装包构建失败 · ' + error.message);
  if (error.stdout?.trim()) console.error(error.stdout.trim());
  if (error.stderr?.trim()) console.error(error.stderr.trim());
  process.exitCode = 1;
} finally {
  const path = await realpath(staged);
  if (dirname(path) === originalTemp && basename(path).startsWith('yanlu-windows-release-')) await rm(path, { recursive: true, force: true });
}
