import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { createWorkbench } from '../server.mjs';

test('hosted OIDC validates callback binding, signed identity and preassigned project role', { timeout: 24_000 }, async t => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-oidc-test-'));
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const client = 'workbench-test-client';
  const clientSecret = 'fixture-secret';
  const admin = { username: 'fixtureadmin', password: 'temporary password for hosted test 1' };
  const codes = new Map();
  let responseMode = 'valid';
  let issued = 0;
  let tokenRequests = 0;
  const base64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const answer = (res, value, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  const provider = createServer(async (req, res) => {
    const url = new URL(req.url, issuer);
    if (url.pathname === '/.well-known/openid-configuration') return answer(res, {
      issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token', jwks_uri: issuer + '/keys',
      response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['client_secret_post'],
    });
    if (url.pathname === '/keys') return answer(res, { keys: [{ ...key.publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256', use: 'sig' }] });
    if (url.pathname === '/authorize') {
      const code = randomUUID();
      codes.set(code, Object.fromEntries(url.searchParams));
      const callback = new URL(url.searchParams.get('redirect_uri'));
      callback.searchParams.set('code', code);
      callback.searchParams.set('state', url.searchParams.get('state'));
      res.writeHead(303, { Location: callback.href });
      return res.end();
    }
    if (url.pathname === '/token') {
      tokenRequests++;
      let body = '';
      for await (const chunk of req) body += chunk.toString();
      const values = new URLSearchParams(body);
      const code = values.get('code');
      const original = codes.get(code);
      codes.delete(code);
      const challenge = createHash('sha256').update(values.get('code_verifier') ?? '').digest('base64url');
      if (!original || values.get('grant_type') !== 'authorization_code' || values.get('client_id') !== client ||
          values.get('client_secret') !== clientSecret || values.get('redirect_uri') !== original.redirect_uri ||
          challenge !== original.code_challenge || original.code_challenge_method !== 'S256') return answer(res, { error: 'invalid_grant' }, 400);
      issued++;
      const time = Math.floor(Date.now() / 1000);
      const parts = base64({ alg: 'RS256', kid: 'fixture', typ: 'JWT' }) + '.' + base64({ iss: issuer,
        aud: responseMode === 'audience' ? 'another-client' : client,
        sub: responseMode === 'subject' ? 'unassigned' : 'assigned-subject',
        nonce: responseMode === 'nonce' ? 'unrelated-nonce' : original.nonce, iat: time, exp: time + 180 });
      const signature = sign('RSA-SHA256', Buffer.from(parts), responseMode === 'signature' ? otherKey.privateKey : key.privateKey).toString('base64url');
      return answer(res, { access_token: 'fixture-access-token', token_type: 'Bearer', expires_in: 180, id_token: parts + '.' + signature });
    }
    answer(res, { error: 'missing' }, 404);
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const issuer = 'http://127.0.0.1:' + provider.address().port;
  const app = createWorkbench({ directory, env: { YANLU_HOSTED: '1', YANLU_ADMIN_USER: admin.username,
    YANLU_ADMIN_PASSWORD: admin.password, YANLU_OIDC_CLIENT_ID: client, YANLU_OIDC_CLIENT_SECRET: clientSecret,
    YANLU_OIDC_ISSUER: issuer, YANLU_OIDC_ACCOUNTS: JSON.stringify({ 'assigned-subject': 'reader' }),
  } });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    const path = await realpath(directory);
    if (dirname(path) === temp && basename(path).startsWith('yanlu-oidc-test-')) await rm(path, { recursive: true, force: true });
  });
  const origin = await app.listen(0);
  const project = '/api/projects/research';
  const request = (path, body, cookie) => fetch(origin + path, { method: 'POST', headers: { 'Content-Type': 'application/json',
    ...(cookie && { Cookie: cookie }) }, body: JSON.stringify(body) });
  const password = await request('/api/auth/login', admin);
  assert.equal(password.status, 200);
  const administrator = password.headers.getSetCookie()[0].split(';')[0];
  assert.equal((await request('/api/accounts', { username: 'reader', password: 'hosted fixture password number 2' }, administrator)).status, 201);
  assert.equal((await request(project + '/members', { username: 'reader', role: 'viewer' }, administrator)).status, 201);
  const login = () => fetch(origin + '/api/auth/oidc/start', { redirect: 'manual' });
  async function handshake() {
    const start = await login();
    assert.equal(start.status, 303);
    const address = new URL(start.headers.get('location'));
    assert.equal(address.origin, issuer);
    assert.equal(address.searchParams.get('code_challenge_method'), 'S256');
    const [cookie] = start.headers.getSetCookie();
    assert.match(cookie, /HttpOnly; SameSite=Lax/);
    const redirect = await fetch(address, { redirect: 'manual' });
    return { address: redirect.headers.get('location'), cookie: cookie.split(';')[0] };
  }
  const callback = (address, cookie) => fetch(address, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
  const subject = await handshake();
  assert.equal((await callback(subject.address)).headers.get('location'), '/?oidc=failed');
  assert.equal(tokenRequests, 0);
  const returned = await callback(subject.address, subject.cookie);
  assert.equal(returned.headers.get('location'), '/');
  const session = returned.headers.getSetCookie().find(cookie => cookie.startsWith('yanlu_session=')).split(';')[0];
  const hosted = await fetch(origin + '/api/auth/session', { headers: { Cookie: session } }).then(response => response.json());
  assert.equal(hosted.user.username, 'reader');
  assert.equal(hosted.user.admin, 0);
  assert.equal((await fetch(origin + project, { headers: { Cookie: session } }).then(response => response.json())).role, 'viewer');
  assert.equal((await request(project + '/runs', { prompt: 'restricted' }, session)).status, 403);
  assert.equal((await callback(subject.address, subject.cookie)).headers.get('location'), '/?oidc=failed');
  assert.equal(tokenRequests, 1);
  for (const failure of ['audience', 'nonce', 'signature', 'subject']) {
    responseMode = failure;
    const next = await handshake();
    const rejected = await callback(next.address, next.cookie);
    assert.equal(rejected.headers.get('location'), '/?oidc=failed', failure);
    assert.ok(!rejected.headers.getSetCookie().some(cookie => cookie.startsWith('yanlu_session=')), failure);
  }
  assert.equal(issued, 5);
  const chromiumPath = installedChromium(process.env);
  if (!chromiumPath) return;
  responseMode = 'valid';
  browser = await chromium.launch({ executablePath: chromiumPath, chromiumSandbox: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(origin);
  await page.getByRole('link', { name: '通过身份提供方登录' }).click();
  await page.waitForURL(origin + '/');
  await page.locator('#workspace-shell').waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(async () => (await (await fetch('/api/auth/session')).json()).user.username), 'reader');
});
