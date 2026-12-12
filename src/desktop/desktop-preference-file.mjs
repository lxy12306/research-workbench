import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

export async function readDesktopPreference(file) {
  try {
    const reader = await open(file, 'r');
    try {
      if ((await reader.stat()).size > 4096) return null;
      return JSON.parse(await reader.readFile('utf8'));
    } finally { await reader.close(); }
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

export async function writeDesktopPreference(file, value) {
  await mkdir(dirname(file), { recursive: true });
  const pending = `${file}.${randomUUID()}.tmp`;
  const writer = await open(pending, 'wx', 0o600);
  try {
    try { await writer.writeFile(JSON.stringify(value)); }
    finally { await writer.close(); }
    await rename(pending, file);
  } finally {
    await rm(pending, { force: true });
  }
}
