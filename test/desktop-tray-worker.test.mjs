import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { createWorkbench } from '../server.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const trayControl = String.raw`
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
$WorkbenchRoot = $env:YANLU_TRAY_TEST_APP
$path = Join-Path $WorkbenchRoot 'Desktop.ps1'
$ast = [System.Management.Automation.Language.Parser]::ParseFile($path,[ref]$null,[ref]$null)
$names = @('Get-WorkbenchNode','Get-WorkbenchStatus','Test-WorkbenchListener','Get-TrayWorkerStatus',
           'Start-TrayWorker','Stop-TrayWorker','Update-TrayWorkerMenu')
foreach ($function in $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] },$false)) {
    if ($names -contains $function.Name) { . ([scriptblock]::Create($function.Extent.Text)) }
}
Add-Type -AssemblyName System.Windows.Forms
$menu = [Windows.Forms.ContextMenuStrip]::new()
$workerItem = $menu.Items.Add('worker')
$workerStartItem = $menu.Items.Add('start')
$desktopWorker = @{
  Credentials = Join-Path $env:YANLU_TRAY_TEST_PROFILE 'YanluDesktopDevice.json'
  Settings = Join-Path $env:YANLU_TRAY_TEST_PROFILE 'YanluDesktopWorker.json'
  Child = $null
}
$trayState = @{ Url = $env:YANLU_TRAY_TEST_ORIGIN; Child = $null }
try {
    while ($command = [Console]::ReadLine()) {
        if ($command -eq 'start') { Start-TrayWorker }
        if ($command -eq 'lose') {
            Stop-Process -Id $desktopWorker.Child.Id -Force
            if (!$desktopWorker.Child.WaitForExit(8000)) { throw 'worker did not stop' }
        }
        if ($command -eq 'ignore-stop') {
            $process = [Diagnostics.ProcessStartInfo]::new()
            $process.FileName = Get-WorkbenchNode
            $process.Arguments = '-e "setInterval(() => {}, 1000)"'
            $process.UseShellExecute = $false
            $process.RedirectStandardInput = $true
            $process.CreateNoWindow = $true
            $desktopWorker.Child = [Diagnostics.Process]::Start($process)
        }
        if ($command -eq 'exit-tray') {
            $pidToStop = $desktopWorker.Child.Id
            Stop-TrayWorker
            if (Get-Process -Id $pidToStop -ErrorAction SilentlyContinue) {
                Wait-Process -Id $pidToStop -Timeout 12
            }
        }
        Update-TrayWorkerMenu
        $childId = if ($desktopWorker.Child) { $desktopWorker.Child.Id } else { 0 }
        $result = @{
            worker = Get-TrayWorkerStatus
            service = Get-WorkbenchStatus
            pid = $childId
            action = $workerStartItem.Available
            visible = $workerItem.Available
            label = $workerStartItem.Text
        } | ConvertTo-Json -Compress
        [Console]::WriteLine('TRAY_CHECK ' + $result)
    }
} finally {
    Stop-TrayWorker
    $menu.Dispose()
}
`;

test('Windows tray retries the same paired desktop worker while leaving the hosted service active', {
  skip: process.platform !== 'win32',
  timeout: 90_000,
}, async t => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-tray-worker-'));
  const profile = join(directory, '独立托盘用户');
  const local = join(directory, '科研数据');
  await Promise.all([mkdir(profile), mkdir(local)]);
  const credentials = join(profile, 'YanluDesktopDevice.json');
  const settings = join(profile, 'YanluDesktopWorker.json');
  const worker = join(root, 'desktop-worker.mjs');
  const shell = join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const reserve = createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const password = randomBytes(24).toString('hex');
  const app = createWorkbench({ directory: join(directory, 'app'),
    env: { YANLU_HOSTED: '1', YANLU_ORIGIN: origin, YANLU_ADMIN_USER: 'owner', YANLU_ADMIN_PASSWORD: password } });
  let control;
  let closed;
  let output;
  t.after(async () => {
    output?.close();
    if (control) control.stdin.end();
    await closed;
    await app.close();
    const target = await realpath(directory);
    if (dirname(target) === temp && basename(target).startsWith('yanlu-tray-worker-')) {
      await rm(target, { recursive: true, force: true });
    }
  });
  const { headers } = await fetch(await app.listen(port) + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password }),
  });
  const cookie = headers.getSetCookie()[0].split(';', 1)[0];
  const request = (path, options = {}) => fetch(origin + path, { ...options,
    headers: { Cookie: cookie, ...options.headers } });
  const devices = '/api/desktop-devices';
  const device = id => request(devices).then(response => response.json()).then(rows => rows.find(row => row.id === id));
  const chromium = installedChromium(process.env);
  const script = Buffer.from(trayControl, 'utf16le').toString('base64');
  control = spawn(shell, ['-NoProfile', '-NoLogo', '-NonInteractive', '-STA', '-EncodedCommand', script], {
    windowsHide: true,
    env: { ...process.env, YANLU_TRAY_TEST_APP: root, YANLU_TRAY_TEST_PROFILE: profile, YANLU_TRAY_TEST_ORIGIN: origin,
      YANLU_BROWSER_BIN: chromium || '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let diagnostics = '';
  control.stderr.setEncoding('utf8').on('data', text => { diagnostics += text; });
  closed = once(control, 'close');
  output = createInterface({ input: control.stdout });
  const lines = output[Symbol.asyncIterator]();
  async function command(action) {
    control.stdin.write(action + '\n');
    let { value, done } = await lines.next();
    while (!done && !value.startsWith('TRAY_CHECK ')) {
      ({ value, done } = await lines.next());
    }
    assert.equal(done, false, diagnostics);
    assert.match(value, /^TRAY_CHECK /, diagnostics);
    const result = JSON.parse(value.slice('TRAY_CHECK '.length));
    assert.equal(result.service, 'running');
    return result;
  }
  async function wait(predicate, failure) {
    for (let i = 0; i < 120; i++) {
      if (await predicate()) return;
      await delay(150);
    }
    assert.fail(failure + '\n' + diagnostics);
  }
  assert.deepEqual(await command('query'), { worker: 'unconfigured', action: false,
    label: '重新启动桌面工作进程', service: 'running', pid: 0, visible: false });

  const pairing = await request(devices + '/pair', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  assert.equal(pairing.status, 201);
  const { code } = await pairing.json();
  const pair = spawn(process.execPath, [worker, 'pair', credentials, origin, '托盘验收工作站'],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const pairExit = once(pair, 'close');
  let notice = '';
  pair.stdout.setEncoding('utf8').on('data', text => { notice += text; });
  pair.stdin.end(code);
  assert.equal((await pairExit)[0], 0);
  const id = notice.trim().split(' ').at(-1);
  assert.match(id, /^[a-f0-9-]{36}$/);
  assert.equal((await command('query')).worker, 'idle');

  await writeFile(settings, '\uFEFF' + JSON.stringify({ sync: { project: 'research', directory: local } }));
  const first = await command('start');
  assert.equal(first.worker, 'running');
  assert.equal(first.action, false);
  await wait(async () => (await device(id))?.workspace?.project === 'research', 'the tray did not attach the device');
  assert.equal((await command('start')).pid, first.pid);
  const lost = await command('lose');
  assert.equal(lost.worker, 'failed');
  assert.equal(lost.action, true);
  assert.equal(lost.label, '重新启动桌面工作进程');
  await wait(async () => !(await device(id)).online, 'the killed worker remained online');

  await writeFile(settings, JSON.stringify({ python: Boolean(chromium), sync: { project: 'research', directory: local } }));
  await writeFile(join(local, 'after-restart.txt'), 'verified from the reconnected worker');
  const restarted = await command('start');
  assert.notEqual(restarted.pid, first.pid);
  assert.equal(restarted.worker, 'running');
  assert.equal((await command('start')).pid, restarted.pid);
  await wait(async () => {
    const entry = await device(id);
    const { files } = await request('/api/projects/research').then(response => response.json());
    return entry.online && entry.offlinePython === Boolean(chromium) && entry.workspace?.project === 'research' &&
      files.some(file => file.name === 'after-restart.txt');
  }, 'the restarted worker did not keep its identity and enabled capabilities');
  assert.equal((await command('exit-tray')).worker, 'idle');
  await wait(async () => !(await device(id)).online, 'the worker survived the tray closing its input');
  assert.equal((await command('ignore-stop')).worker, 'running');
  assert.equal((await command('exit-tray')).worker, 'idle');
  assert.equal((await request('/api/state')).status, 200);
  control.stdin.end();
  assert.equal((await closed)[0], 0, diagnostics);
});
