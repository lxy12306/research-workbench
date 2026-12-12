import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { WebSocket } from 'ws';
import { createWorkbench } from '../server.mjs';

const executable = [process.env.YANLU_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(path => path && existsSync(path));
let supported = false;
if (process.platform === 'win32') {
  try { supported = Boolean(createRequire(import.meta.url).resolve('node-pty')); }
  catch { /* Optional native dependency. */ }
}

test('Windows terminal accepts verified loopback sessions, renders ConPTY, and can reopen after exit',
  { skip: !executable || !supported, timeout: 32_000 }, async t => {
    const temp = await realpath(tmpdir());
    const directory = await mkdtemp(join(temp, 'yanlu-terminal-test-'));
    const app = createWorkbench({ directory, env: { YANLU_TERMINAL: '1' } });
    const origin = await app.listen(0);
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const target = await realpath(directory);
      if (dirname(target) === temp && basename(target).startsWith('yanlu-terminal-test-')) {
        await rm(target, { recursive: true, force: true });
      }
    });
    const { terminal } = await fetch(origin + '/api/state').then(response => response.json());
    assert.equal(terminal.enabled, true);
    const socketUrl = origin.replace('http:', 'ws:') + '/api/projects/research/terminal';
    async function rejected(protocols, address, status, url = socketUrl) {
      const client = new WebSocket(url, protocols, { origin: address });
      const [failure] = await once(client, 'error');
      assert.match(failure.message, new RegExp('Unexpected server response: ' + status));
    }
    await rejected(['yanlu-terminal', terminal.token], 'https://outside.example', 403);
    await rejected(['yanlu-terminal', 'bad-token'], origin, 403);
    await rejected(['yanlu-terminal', terminal.token], origin, 404, socketUrl.replace('/research/', '/missing/'));
    browser = await chromium.launch({ executablePath: executable, chromiumSandbox: true });
    const page = await browser.newPage();
    const exitCodes = [];
    let sent = '';
    let received = '';
    page.on('websocket', socket => {
      socket.on('framesent', frame => {
        if (typeof frame.payload !== 'string') return;
        const message = JSON.parse(frame.payload);
        if (message.type === 'input') sent = (sent + message.data).slice(-2048);
      });
      socket.on('framereceived', frame => {
        if (typeof frame.payload !== 'string') return;
        const message = JSON.parse(frame.payload);
        if (message.type === 'exit') exitCodes.push(message.code);
        if (message.type === 'output') received = (received + message.data).slice(-2048);
      });
    });
    page.setDefaultTimeout(6500);
    await page.goto(origin);
    await page.locator('[data-tab="compute"]').click();
    await page.locator('#terminal-start').click();
    await page.getByText(/起始目录.*terminals.*research/).waitFor();
    const control = page.locator('#terminal-screen textarea');
    await control.pressSequentially('echo CWD-RESULT:%CD%');
    await control.press('Enter');
    const cwd = join(directory, 'terminals', 'research');
    try {
      await page.waitForFunction(expected => document.querySelector('#terminal-screen').textContent.toLowerCase().includes(expected),
        ('CWD-RESULT:' + cwd).toLowerCase());
    } catch (cause) {
      const screen = (await page.locator('#terminal-screen').textContent()).slice(-2048);
      throw new Error('Terminal command output was missing. ' + JSON.stringify({ sent, received, screen }), { cause });
    }
    await rejected(['yanlu-terminal', terminal.token], origin, 409);
    await control.pressSequentially('set /p value=INPUT-REQUEST:');
    await control.press('Enter');
    const line = expected => page.waitForFunction(expected => [...document.querySelectorAll('#terminal-screen .xterm-rows > div')]
      .some(row => row.textContent.trim().startsWith(expected)), expected, { timeout: 6500 });
    await line('INPUT-REQUEST:');
    await control.pressSequentially('interactive-value');
    await control.press('Enter');
    await control.pressSequentially('echo %value%');
    await control.press('Enter');
    await line('interactive-value');
    await control.pressSequentially('exit /b 0');
    await control.press('Enter');
    await page.getByText('终端已退出 · 0').waitFor();
    assert.deepEqual(exitCodes, [0]);
    await page.locator('#terminal-start').click();
    await page.getByText(/起始目录.*terminals.*research/).waitFor();
    await page.locator('#terminal-stop').click();
    await page.locator('#terminal-screen').waitFor({ state: 'hidden' });
  });
