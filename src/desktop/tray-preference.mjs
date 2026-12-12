import { readDesktopPreference, writeDesktopPreference } from './desktop-preference-file.mjs';

export async function readTrayVisibility(file) {
  return (await readDesktopPreference(file))?.showTrayIcon !== false;
}

export async function saveTrayVisibility(file, showTrayIcon) {
  await writeDesktopPreference(file, { showTrayIcon });
}
