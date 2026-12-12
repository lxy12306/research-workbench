import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { normalizeRegion, regionFormatters } from '../public/regions.js';
import { createWorkbench } from '../server.mjs';

test('regional formatting validates saved values and treats SQLite timestamps as UTC', () => {
  assert.deepEqual(normalizeRegion({ locale: 'invalid', timeZone: 'Earth/Centre' }), { locale: '', timeZone: '' });
  const german = regionFormatters({ locale: 'de-DE', timeZone: 'UTC' });
  const china = regionFormatters({ locale: 'de-DE', timeZone: 'Asia/Shanghai' });
  assert.equal(german.number(1234.56), '1.234,56');
  assert.equal(german.date('2026-09-01 10:20:30', true), '10:20:30');
  assert.equal(china.date('2026-09-01 10:20:30', true), '18:20:30');
  assert.equal(china.date('2026-09-01 10:20:30', true), china.date('2026-09-01T10:20:30.000Z', true));
});

test('Chromium saves regional display settings without discarding the active task draft', { timeout: 20_000 }, async t => {
  const executablePath = installedChromium(process.env);
  if (!executablePath) return t.skip('Chromium is not installed');
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-region-test-'));
  const app = createWorkbench({ directory, env: {} });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const path = await realpath(directory);
    if (dirname(path) === temp && basename(path).startsWith('yanlu-region-test-')) await rm(path, { recursive: true, force: true });
  });
  const origin = await app.listen(0);
  browser = await chromium.launch({ executablePath, chromiumSandbox: true });
  const page = await browser.newPage({ locale: 'en-US', timezoneId: 'America/Los_Angeles' });
  await page.goto(origin);
  await page.locator('#prompt').fill('draft before switching timezone');
  await page.locator('#regional-settings').click();
  await page.locator('#regional-locale').selectOption('de-DE');
  await page.locator('#regional-timezone').selectOption('Asia/Shanghai');
  assert.match(await page.locator('#regional-example').textContent(), /1\.234,56/);
  await page.locator('#regional-form button[type="submit"]').click();
  await page.locator('#regional-dialog').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#prompt').inputValue(), 'draft before switching timezone');
  await page.reload();
  await page.locator('#regional-settings').click();
  assert.equal(await page.locator('#regional-locale').inputValue(), 'de-DE');
  assert.equal(await page.locator('#regional-timezone').inputValue(), 'Asia/Shanghai');
});
