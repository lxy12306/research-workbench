import { pathToFileURL } from 'node:url';
import { createWorkbench } from './src/server/workbench.mjs';

export { createWorkbench };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = createWorkbench();
  try {
    const url = await app.listen(Number(process.env.YANLU_PORT || 8765));
    console.log(`研录已启动 · ${url}`);
    const stop = async () => {
      await app.close();
      process.exit(0);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    console.error(`启动失败 · ${error.message}`);
    await app.close();
    process.exitCode = 1;
  }
}
