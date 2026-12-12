import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { desktopRelease } from '../src/desktop/desktop-release.mjs';
import { desktopPaths } from '../src/desktop/desktop-paths.mjs';
import { createWorkbench } from '../server.mjs';

test('desktop update validates signed files, installs verified releases and reopens them offline', { timeout: 35_000 }, async t => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'yanlu-release-test-'));
  t.after(async () => {
    const target = await realpath(root);
    if (dirname(target) === temp && basename(target).startsWith('yanlu-release-test-')) await rm(target, { recursive: true, force: true });
  });
  const keys = generateKeyPairSync('ed25519');
  const metadata = version => ({ name: 'yanlu-research-workbench', version });
  await writeFile(join(root, 'package.json'), JSON.stringify(metadata('1.0.0')));
  const publicKey = join(root, 'public.pem');
  await writeFile(publicKey, keys.publicKey.export({ type: 'spki', format: 'pem' }));
  const payload = (version, desktop, { protocol = 1, includeSource = true } = {}) => {
    const pkg = metadata(version);
    const files = {
      'package.json': Buffer.from(JSON.stringify(pkg)),
      'package-lock.json': Buffer.from(JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': pkg } })),
      'server.mjs': Buffer.from('export const fixture = true;\n'),
      'public/index.html': Buffer.from('<!doctype html><title>Research</title>'),
    };
    if (desktop) files['Desktop.ps1'] = Buffer.from('# verified tray entry\n');
    if (protocol === 2 && includeSource) {
      files['server.mjs'] = Buffer.from("export { fixture } from './src/server/workbench.mjs';\n");
      files['src/server/workbench.mjs'] = Buffer.from('export const fixture = true;\n');
    }
    const manifest = Buffer.from(JSON.stringify({
      protocol, version, target: process.platform + '-' + process.arch,
      files: Object.entries(files).map(([path, data]) => ({
        path, size: data.length, sha256: createHash('sha256').update(data).digest('hex'),
      })),
    }));
    return { files, manifest, signature: sign(null, manifest, keys.privateKey).toString('base64') };
  };
  let contents = payload('1.1.0');
  const server = createServer((req, res) => {
    const data = req.url === '/release.json' ? contents.manifest : req.url === '/release.sig'
      ? contents.signature : contents.files[req.url.slice('/files/'.length)];
    res.statusCode = data ? 200 : 404;
    res.end(data);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.listening && new Promise(resolve => server.close(resolve)));
  const env = { YANLU_UPDATE_MANIFEST: 'http://127.0.0.1:' + server.address().port + '/release.json', YANLU_UPDATE_PUBLIC_KEY: publicKey };
  await mkdir(join(root, 'data'));
  await writeFile(join(root, 'data', 'keep.txt'), 'Existing project');
  const first = await desktopRelease({ root, env });
  assert.equal(first.version, '1.1.0', first.warning);
  assert.equal(first.updated, true);
  contents = payload('1.2.0');
  contents.files['server.mjs'][0] ^= 1;
  const corrupt = await desktopRelease({ root, env });
  assert.equal(corrupt.directory, first.directory);
  assert.match(corrupt.warning, /完整性/);
  contents = payload('1.2.0');
  contents.signature = Buffer.alloc(64).toString('base64');
  assert.match((await desktopRelease({ root, env })).warning, /签名/);
  contents = payload('1.0.1');
  assert.equal((await desktopRelease({ root, env })).directory, first.directory);
  await writeFile(join(first.directory, 'public', 'index.html'), 'damaged');
  assert.equal((await desktopRelease({ root, env, check: false })).version, '1.0.0');
  contents = payload('1.1.0');
  const repaired = await desktopRelease({ root, env });
  assert.equal(repaired.updated, true);
  assert.notEqual(repaired.directory, first.directory);
  assert.equal(await readFile(join(root, 'data', 'keep.txt'), 'utf8'), 'Existing project');
  const trayOptions = { root, env, check: false, requireFiles: ['Desktop.ps1'] };
  await writeFile(join(repaired.directory, 'Desktop.ps1'), '# file outside signed manifest\n');
  assert.equal((await desktopRelease(trayOptions)).directory, root);
  contents = payload('1.1.1', true);
  const signedTray = await desktopRelease({ root, env });
  assert.equal(signedTray.updated, true);
  assert.equal((await desktopRelease(trayOptions)).directory, signedTray.directory);
  contents = payload('1.2.0', true, { protocol: 2, includeSource: false });
  assert.match((await desktopRelease({ root, env })).warning, /必要文件/);
  contents = payload('1.2.0', true, { protocol: 2 });
  const structured = await desktopRelease({ root, env });
  assert.equal(structured.version, '1.2.0', structured.warning);
  const entry = pathToFileURL(join(structured.directory, 'server.mjs')).href;
  assert.equal((await import(entry)).fixture, true);
  assert.equal((await desktopRelease(trayOptions)).directory, structured.directory);
  await writeFile(join(structured.directory, 'src', 'server', 'workbench.mjs'), '// changed after verification\n');
  await new Promise(resolve => server.close(resolve));
  const offline = await desktopRelease({ root, env });
  assert.equal(offline.directory, signedTray.directory);
  assert.ok(offline.warning);
  await writeFile(join(signedTray.directory, 'Desktop.ps1'), '# modified tray entry\n');
  assert.equal((await desktopRelease(trayOptions)).directory, root);
});

test('Windows tray probes a workbench and keeps unrelated localhost listeners untouched',
  { timeout: 25_000, skip: process.platform !== 'win32' }, async t => {
    const temporary = await realpath(tmpdir());
    const directory = await mkdtemp(join(temporary, 'yanlu-tray-probe-'));
    const app = createWorkbench({ directory, env: {} });
    let fakeReply = { hosted: false, user: null, product: 'another-service' };
    let stalled = false;
    const unrelated = createServer((req, res) => {
      if (stalled) return;
      if (req.url === '/api/auth/session') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify(fakeReply));
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end('<title>Other app</title>');
    });
    t.after(async () => {
      if (unrelated.listening) await new Promise(resolve => unrelated.close(resolve));
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === temporary && basename(path).startsWith('yanlu-tray-probe-')) await rm(path, { recursive: true, force: true });
    });
    const powershell = join(process.env.SystemRoot || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = fileURLToPath(new URL('../Desktop.ps1', import.meta.url));
    async function probe(url) {
      const { stdout } = await promisify(execFile)(powershell,
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Status'],
        { env: { ...process.env, YANLU_PORT: new URL(url).port }, windowsHide: true, timeout: 10_000 });
      return JSON.parse(stdout);
    }
    const origin = await app.listen(0);
    assert.deepEqual(await probe(origin), { status: 'running', url: origin });
    await new Promise(resolve => unrelated.listen(0, '127.0.0.1', resolve));
    const occupied = 'http://127.0.0.1:' + unrelated.address().port;
    assert.deepEqual(await probe(occupied), { status: 'occupied', url: occupied });
    fakeReply = { hosted: false, user: null };
    assert.deepEqual(await probe(occupied), { status: 'occupied', url: occupied });
    assert.deepEqual(await fetch(occupied + '/api/auth/session').then(response => response.json()), fakeReply);
    stalled = true;
    assert.deepEqual(await probe(occupied), { status: 'occupied', url: occupied });
    await new Promise(resolve => unrelated.close(resolve));
    assert.deepEqual(await probe(occupied), { status: 'stopped', url: occupied });
  });

test('Windows tray can opt into a hidden current-user login shortcut and remove only its own shortcut',
  { timeout: 25_000, skip: process.platform !== 'win32' }, async t => {
    const temporary = await realpath(tmpdir());
    const directory = await mkdtemp(join(temporary, 'yanlu-login-fixture-'));
    t.after(async () => {
      const path = await realpath(directory);
      if (dirname(path) === temporary && basename(path).startsWith('yanlu-login-fixture-')) await rm(path, { recursive: true, force: true });
    });
    const install = join(directory, "台 桌面's workbench");
    const startup = join(directory, 'startup-fixture');
    await mkdir(install);
    await mkdir(startup);
    await mkdir(join(install, 'runtime'));
    await copyFile(process.execPath, join(install, 'runtime', 'node.exe'));
    await writeFile(join(install, 'yanlu-install.json'), '{"profile":"desktop-fixture"}');
    assert.deepEqual(desktopPaths(install, { LOCALAPPDATA: directory }), {
      data: join(directory, 'Yanlu', 'Workbench', 'desktop-fixture', 'data'),
      releases: join(directory, 'Yanlu', 'Workbench', 'desktop-fixture', '.yanlu-managed'),
      trayPreference: join(directory, 'Yanlu', 'Workbench', 'desktop-fixture', 'tray-preference.json'),
    });
    await copyFile(fileURLToPath(new URL('../windows-installer/StartInstalled.ps1', import.meta.url)),
      join(install, 'StartInstalled.ps1'));
    await writeFile(join(install, 'desktop-launcher.mjs'), `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
writeFileSync('runtime.json', JSON.stringify({ binary: process.execPath, flag: process.argv[2] }));
console.log(JSON.stringify({ tray: join(process.cwd(), 'Selected tray.ps1'), data: join(process.cwd(), 'separate data') }));
`);
    await writeFile(join(install, 'Selected tray.ps1'), String.raw`param([string]$WorkbenchRoot)
$state = [ordered]@{ marker = $env:YANLU_DESKTOP_LOGIN; root = $WorkbenchRoot; data = $env:YANLU_DATA_DIR }
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'started.json'), ($state | ConvertTo-Json -Compress))
`);
    await writeFile(join(startup, 'another app.lnk'), 'unrelated');
    const powershell = join(process.env.SystemRoot || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = join(directory, 'verify-login-shortcut.ps1');
    await writeFile(script, String.raw`
$ErrorActionPreference = 'Stop'
$tokens = $null
$parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($env:YANLU_TRAY_TEST_SCRIPT, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw ($parseErrors | Out-String) }
$definitions = $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and
    $node.Name -in @('Get-WorkbenchNode', 'Get-TrayInstallationId', 'Update-LoginShortcut') }, $false)
. ([ScriptBlock]::Create(($definitions.Extent.Text -join [Environment]::NewLine)))
$WorkbenchRoot = $env:YANLU_TRAY_TEST_INSTALL
$startup = $env:YANLU_TRAY_TEST_STARTUP
$initial = Update-LoginShortcut -Directory $startup
$enabled = Update-LoginShortcut -Directory $startup -Action enable
$again = Update-LoginShortcut -Directory $startup -Action enable
$readback = Update-LoginShortcut -Directory $startup
$entries = @(Get-ChildItem -LiteralPath $startup -Filter 'Yanlu Workbench *.lnk')
$link = (New-Object -ComObject WScript.Shell).CreateShortcut($entries[0].FullName)
Start-Process -FilePath $entries[0].FullName -WindowStyle Hidden -Wait
$originalArguments = $link.Arguments
$link.Arguments = '-NoProfile -Command "exit 0"'
$link.Save()
$changedCommandProtected = $false
try { Update-LoginShortcut -Directory $startup -Action disable } catch { $changedCommandProtected = $true }
$link.Arguments = $originalArguments
$link.Save()
$disabled = Update-LoginShortcut -Directory $startup -Action disable
$disabledAgain = Update-LoginShortcut -Directory $startup -Action disable
[IO.File]::WriteAllText($entries[0].FullName, 'unrelated replacement')
$protected = $false
try { Update-LoginShortcut -Directory $startup -Action disable } catch { $protected = $true }
$shortcuts = [ordered]@{ initial = $initial; enabled = $enabled; again = $again; readback = $readback
    count = $entries.Count; target = $link.TargetPath; hidden = $link.Arguments.Contains('-WindowStyle Hidden')
    usesInstalledEntry = $originalArguments.Contains((Join-Path $WorkbenchRoot 'StartInstalled.ps1').Replace("'", "''"))
    disabled = $disabled; disabledAgain = $disabledAgain; protected = $protected; changedCommandProtected = $changedCommandProtected
    unrelated = [IO.File]::ReadAllText((Join-Path $startup 'another app.lnk'))
    replacement = [IO.File]::ReadAllText($entries[0].FullName) }
$shortcuts | ConvertTo-Json -Compress
`);
    const { stdout } = await promisify(execFile)(powershell,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-NonInteractive', '-File', script], {
        env: { ...process.env, YANLU_TRAY_TEST_INSTALL: install, YANLU_TRAY_TEST_STARTUP: startup,
          YANLU_TRAY_TEST_SCRIPT: fileURLToPath(new URL('../Desktop.ps1', import.meta.url)) },
        windowsHide: true, timeout: 18_000,
      });
    const result = JSON.parse(stdout);
    assert.deepEqual({ ...result, target: result.target.toLowerCase() }, {
      initial: false, enabled: true, again: true, readback: true, count: 1, target: powershell.toLowerCase(),
      hidden: true, usesInstalledEntry: true, disabled: false, disabledAgain: false, protected: true, changedCommandProtected: true,
      unrelated: 'unrelated', replacement: 'unrelated replacement',
    });
    assert.deepEqual(JSON.parse(await readFile(join(install, 'runtime.json'), 'utf8')), {
      binary: join(install, 'runtime', 'node.exe'), flag: '--resolve-installed-tray',
    });
    assert.deepEqual(JSON.parse(await readFile(join(install, 'started.json'), 'utf8')), {
      marker: '1', root: install, data: join(install, 'separate data'),
    });
  });
