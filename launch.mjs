import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { desktopRelease } from './src/desktop/desktop-release.mjs';
import { desktopPaths } from './src/desktop/desktop-paths.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const paths = desktopPaths(root);
const selected = await desktopRelease({ root, check: false });
if (selected.warning) console.warn('更新检查未完成 · ' + selected.warning);

const load = async directory => {
  const { createWorkbench } = await import(pathToFileURL(resolve(directory, 'server.mjs')).href);
  return createWorkbench({ directory: paths.data, trayPreference: paths.trayPreference });
};
let app;
try {
  try {
    app = await load(selected.directory);
  } catch (error) {
    if (resolve(selected.directory) === resolve(root)) throw error;
    console.warn('新版无法加载，启动原有版本。');
    app = await load(root);
  }
  console.log('研录已启动 · ' + await app.listen(Number(process.env.YANLU_PORT || 8765)));
  if (process.env.YANLU_UPDATE_MANIFEST && process.env.YANLU_UPDATE_PUBLIC_KEY) {
    void desktopRelease({ root }).then(result => {
      if (result.warning) console.warn('更新检查未完成 · ' + result.warning);
      else if (result.updated) console.log('已验证版本 ' + result.version + '，下次启动时启用。');
    }).catch(error => console.warn('更新检查未完成 · ' + error.message));
  }
  const stop = async () => {
    await app.close();
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch (error) {
  await app?.close();
  console.error('启动失败 · ' + error.message);
  process.exitCode = 1;
}
