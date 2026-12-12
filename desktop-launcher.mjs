import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopRelease } from './src/desktop/desktop-release.mjs';
import { desktopPaths } from './src/desktop/desktop-paths.mjs';

try {
  const root = fileURLToPath(new URL('.', import.meta.url));
  const { data, trayPreference } = desktopPaths(root);
  const { directory } = await desktopRelease({ root, check: false, requireFiles: ['Desktop.ps1'] });
  const tray = join(directory, 'Desktop.ps1');
  if (process.argv[2] === '--resolve-installed-tray') {
    console.log(JSON.stringify({ tray, data, trayPreference }));
  } else {
    const powershell = join(process.env.SystemRoot || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const host = spawn(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-WindowStyle', 'Hidden',
      '-File', tray, '-WorkbenchRoot', root], {
      cwd: root, detached: true, windowsHide: true, stdio: 'ignore', env: {
        ...process.env, YANLU_DATA_DIR: data, YANLU_TRAY_PREFERENCE: trayPreference,
      },
    });
    await once(host, 'spawn');
    host.unref();
  }
} catch (error) {
  console.error('托盘启动失败 · ' + error.message);
  process.exitCode = 1;
}
