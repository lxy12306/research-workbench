import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { createWorkbench } from '../server.mjs';

const executablePath = installedChromium(process.env);

test('Windows desktop settings hide and restore the saved tray preference across restarts and profiles',
  { skip: process.platform !== 'win32' || !executablePath, timeout: 55_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const fixture = await mkdtemp(join(temporary, 'yanlu-tray-preference-'));
    const handles = new Set();
    let browser;
    t.after(async () => {
      await browser?.close();
      await Promise.all([...handles].map(handle => handle.close()));
      const path = await realpath(fixture);
      if (dirname(path) === temporary && basename(path).startsWith('yanlu-tray-preference-')) {
        await rm(path, { recursive: true, force: true });
      }
    });
    const preference = profile => join(fixture, profile, 'tray-preference.json');
    async function openWorkbench(profile, options = {}) {
      const app = createWorkbench({
        directory: join(fixture, profile, 'data'), trayPreference: preference(profile), env: {}, ...options,
      });
      handles.add(app);
      const origin = await app.listen(0);
      return { app, origin, endpoint: origin + '/api/desktop/tray' };
    }

    let first = await openWorkbench('desktop-one');
    const second = await openWorkbench('desktop-two');
    const webOnly = await openWorkbench('web-only', { trayPreference: undefined });
    assert.equal((await fetch(webOnly.endpoint)).status, 404);
    assert.equal((await fetch(first.endpoint, { method: 'PUT', headers: {
      'Content-Type': 'application/json', Origin: second.origin,
    }, body: '{"showTrayIcon":false}' })).status, 403);
    assert.equal((await fetch(first.endpoint, { method: 'PUT', headers: {
      'Content-Type': 'application/json', Origin: first.origin,
    }, body: '{"showTrayIcon":"false"}' })).status, 400);

    browser = await chromium.launch({ executablePath, chromiumSandbox: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(12_000);
    const dialog = page.getByRole('dialog', { name: '桌面设置', exact: true });
    const toggle = dialog.getByRole('checkbox', { name: '显示 Windows 托盘图标' });
    async function openSettings(workbench) {
      await page.goto(workbench.origin);
      await page.getByRole('button', { name: '桌面设置', exact: true }).click();
      await dialog.waitFor();
    }
    async function save(visible) {
      await toggle.setChecked(visible);
      await dialog.getByRole('button', { name: '保存', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
    }
    await openSettings(first);
    assert.equal(await toggle.isChecked(), true);
    await save(false);
    assert.deepEqual(JSON.parse(await readFile(preference('desktop-one'), 'utf8')), { showTrayIcon: false });
    assert.equal((await fetch(first.origin + '/api/auth/session')).status, 200);
    assert.deepEqual(await (await fetch(second.endpoint)).json(), { showTrayIcon: true });

    await first.app.close();
    handles.delete(first.app);
    first = await openWorkbench('desktop-one');
    await openSettings(first);
    assert.equal(await toggle.isChecked(), false);
    await save(true);
    await openSettings(first);
    assert.equal(await toggle.isChecked(), true);
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    assert.deepEqual(await (await fetch(second.endpoint)).json(), { showTrayIcon: true });
    await page.goto(webOnly.origin);
    assert.equal(await page.getByRole('button', { name: '桌面设置', exact: true }).isVisible(), false);
  });
