import { pathToFileURL } from 'node:url';
import { startDesktopWorker } from './src/desktop/desktop-worker.mjs';

export { connectDesktopWorker, loadDesktopWorker, pairDesktopWorker } from './src/desktop/desktop-worker.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await startDesktopWorker();
