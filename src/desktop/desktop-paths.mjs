import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function desktopPaths(root, env = process.env) {
  const marker = join(root, 'yanlu-install.json');
  let installState;
  if (process.platform === 'win32' && existsSync(marker) && existsSync(join(root, 'runtime', 'node.exe'))) {
    const { profile } = JSON.parse(readFileSync(marker, 'utf8'));
    if (typeof profile !== 'string' || !/^[a-z0-9][a-z0-9-]{0,59}$/.test(profile)) {
      throw new Error('Windows 安装标识无效。');
    }
    const local = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    installState = join(local, 'Yanlu', 'Workbench', profile);
  }
  const storage = env.YANLU_HOSTED === '1' ? 'data-hosted' : 'data';
  const data = env.YANLU_DATA_DIR ? resolve(root, env.YANLU_DATA_DIR) : join(installState ?? root, storage);
  return {
    data,
    releases: join(installState ?? root, '.yanlu-managed'),
    trayPreference: join(installState ?? data, 'tray-preference.json'),
  };
}
