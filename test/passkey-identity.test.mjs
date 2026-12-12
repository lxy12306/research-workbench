import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { createWorkbench } from '../server.mjs';

const browserPath = installedChromium(process.env);

test('a passkey challenge stays in its browser session, survives restart, and revokes only its own sessions', {
  timeout: 45_000, skip: !browserPath,
}, async t => {
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, 'yanlu-passkey-test-'));
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const origin = 'http://localhost:' + port;
  const password = randomBytes(24).toString('hex');
  const env = { YANLU_HOSTED: '1', YANLU_ORIGIN: origin, YANLU_ADMIN_USER: 'owner', YANLU_ADMIN_PASSWORD: password };
  let app;
  let browser;
  t.after(async () => {
    await browser?.close();
    await app?.close();
    const path = await realpath(directory);
    if (dirname(path) === root && basename(path).startsWith('yanlu-passkey-test-')) await rm(path, { recursive: true, force: true });
  });
  async function start() {
    app = createWorkbench({ directory, env });
    assert.equal(await app.listen(port), origin);
  }
  await start();
  browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
  const device = await browser.newContext();
  const backup = await browser.newContext();
  const stranger = await browser.newContext();
  const passkeys = '/api/auth/passkeys';
  const send = (context, path, data) => context.request.post(origin + path, { data });
  for (const context of [device, backup]) {
    const logged = await send(context, '/api/auth/login', { username: 'owner', password });
    assert.equal(logged.status(), 200);
  }

  const page = await device.newPage();
  await page.goto(origin);
  await page.waitForFunction(() => typeof globalThis.SimpleWebAuthnBrowser?.startRegistration === 'function');
  const protocol = await device.newCDPSession(page);
  await protocol.send('WebAuthn.enable');
  await protocol.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true,
  } });
  async function perform(method, optionsJSON) {
    return page.evaluate(({ method, optionsJSON }) => {
      return globalThis.SimpleWebAuthnBrowser[method]({ optionsJSON });
    }, { method, optionsJSON });
  }
  const registration = await send(device, passkeys + '/register/start', { password, label: '实验密钥' });
  assert.equal(registration.status(), 200);
  const { options, flow } = await registration.json();
  assert.equal(options.authenticatorSelection.userVerification, 'required');
  const registered = await perform('startRegistration', options);
  const register = session => send(session, passkeys + '/register/finish', { flow, response: registered });
  assert.equal((await register(backup)).status(), 400);
  const added = await register(device);
  assert.equal(added.status(), 201);
  const key = await added.json();
  assert.equal((await register(device)).status(), 400);
  assert.equal((await device.request.delete(origin + '/api/auth/session')).status(), 200);
  await app.close();
  app = undefined;
  await start();

  async function begin() {
    const result = await send(device, passkeys + '/login/start', {});
    assert.equal(result.status(), 200);
    return (await result.json()).options;
  }
  const challenge = await begin();
  assert.equal(challenge.userVerification, 'required');
  const assertion = await perform('startAuthentication', challenge);
  const login = (session, response) => send(session, passkeys + '/login/finish', { response });
  assert.equal((await login(stranger, assertion)).status(), 400);
  assert.equal((await login(device, assertion)).status(), 200);
  assert.equal((await login(device, assertion)).status(), 400);
  const records = await device.request.get(origin + '/api/auth/devices').then(result => result.json());
  assert.equal(records.items[0].current, true);
  assert.equal(records.items[0].method, 'passkey');

  assert.equal((await backup.request.delete(origin + passkeys + '/' + key.id, { data: { password } })).status(), 200);
  assert.equal((await device.request.get(origin + '/api/state')).status(), 401);
  assert.equal((await backup.request.get(origin + '/api/state')).status(), 200);
  const removedKey = await perform('startAuthentication', await begin());
  assert.equal((await login(device, removedKey)).status(), 400);
});
