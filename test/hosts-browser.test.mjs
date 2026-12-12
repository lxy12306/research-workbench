import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { commandFor, createCompute } from '../src/compute/compute.mjs';
import { createBrowserWorkspace } from '../src/workspace/browser-workspace.mjs';
import { createWorkbench } from '../server.mjs';

const executable = process.env.YANLU_BROWSER_BIN || (process.platform === 'win32'
  ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '/usr/bin/chromium');

test('compute transport serializes only the chosen inputs and uses a bounded container', async () => {
  const calls = [];
  const compute = createCompute({
    YANLU_COMPUTE: '1', YANLU_SSH_HOSTS: '[{"alias":"lab-gpu","gpu":true,"image":"yanlu/analysis:test"}]',
  }, async (host, args, options) => {
    calls.push({ host, args, options });
    if (args[0] === 'version') return '28.0.0';
    if (args[0] === 'image') return 'sha256:fixture';
    return JSON.stringify({ status: 0, stdout: 'Mean 3', stderr: '', assets: [
      { name: 'score.txt', data: Buffer.from('Mean 3').toString('base64') },
      { name: '../outside.txt', data: 'dGVzdA==' },
    ] });
  });
  assert.equal((await compute.status('local')).ready, true);
  const result = await compute.run('ssh-lab-gpu', 'print("Mean 3")', [{ name: 'sample.csv', data: 'X\n3' }], { gpu: true });
  assert.equal(result.stdout, 'Mean 3');
  assert.deepEqual(result.files.map(file => file.name), ['score.txt']);
  const job = calls.at(-1);
  assert.ok(['--pull=never', '--network=none', '--read-only', '--cap-drop=ALL', '--user=65532:65532', '--gpus']
    .every(flag => job.args.includes(flag)));
  assert.equal(job.args.includes('--volume'), false);
  assert.deepEqual(JSON.parse(job.options.input).files.map(file => file.name), ['sample.csv']);
  const [program, args] = commandFor(job.host, job.args);
  assert.equal(program, 'ssh');
  assert.ok(args.includes('StrictHostKeyChecking=yes'));
  assert.ok(args.includes('lab-gpu'));
  await assert.rejects(compute.run('local', 'print(1)', [], { gpu: true }), /GPU/);
});

test('an explicit human action submits a locally authorized form and keeps its session private',
  { skip: !existsSync(executable), timeout: 25_000 }, async t => {
    let postRequests = 0;
    let issued;
    const site = createServer(async (req, res) => {
      if (req.method === 'POST') postRequests++;
      if (req.url === '/login') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<title>Sign in locally</title><form method="post" action="/authenticate">' +
          '<input style="position:absolute;left:40px;top:40px;width:220px;height:32px" name="passphrase" type="password" required></form>' +
          '<script>fetch("/background", {method:"POST"}).catch(()=>{});</script>');
      }
      if (req.method === 'POST' && req.url === '/authenticate') {
        let body = '';
        for await (const part of req) body += part;
        issued = new URLSearchParams(body).get('passphrase');
        res.writeHead(303, { 'Set-Cookie': 'fixture_session=temporary; Path=/; HttpOnly; SameSite=Lax',
          Location: '/member?q=research&session_id=private#part' });
        return res.end();
      }
      if (req.url.startsWith('/member')) {
        const loggedIn = req.headers.cookie?.includes('fixture_session=temporary');
        res.writeHead(loggedIn ? 200 : 401, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(loggedIn ? '<title>Member page</title><p>Local signed-in evidence</p>' : '<title>Login required</title>');
      }
      res.writeHead(404).end();
    });
    await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + site.address().port;
    const browser = createBrowserWorkspace({ YANLU_BROWSER_BIN: executable, YANLU_BROWSER_ORIGINS: origin, YANLU_BROWSER_FORM_ORIGINS: origin });
    t.after(async () => {
      await browser.close();
      site.closeAllConnections();
      await new Promise(resolve => site.close(resolve));
    });
    const action = (name, values = {}) => browser.control('first', { action: name, ...values });
    assert.equal((await action('navigate', { url: origin + '/login' })).forms, true);
    await action('mode', { mode: 'agent' });
    await assert.rejects(action('submit'), /接管/);
    await action('mode', { mode: 'human' });
    await action('click', { x: 55, y: 55 });
    await action('text', { text: '  temporary passphrase  ' });
    const signedIn = await action('submit');
    assert.equal(signedIn.title, 'Member page');
    assert.equal(signedIn.url, origin + '/member?q=research');
    assert.equal(signedIn.lastUrl, signedIn.url);
    assert.equal(issued, '  temporary passphrase  ');
    assert.equal(postRequests, 1);
    await assert.rejects(browser.control('other', { action: 'navigate', url: signedIn.url }), /401/);
    await action('mode', { mode: 'agent' });
    assert.match((await browser.research('first')).text, /Local signed-in evidence/);
    await action('close');
    await assert.rejects(action('resume'), /401/);
  });

test('human browser sign-in follows only the configured identity and callback and omits credentials from history',
  { skip: !existsSync(executable), timeout: 40_000 }, async t => {
    let identity;
    let article;
    const visits = { authenticate: 0, callback: 0, unexpected: 0, background: 0 };
    const page = (res, body, status = 200) => res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }).end(body);
    const site = createServer((req, res) => {
      const url = new URL(req.url, article);
      if (url.pathname === '/start') {
        res.writeHead(302, { Location: identity + '/sign-in?state=private-state',
          'Set-Cookie': 'fixture_state=bound; Path=/; HttpOnly; SameSite=Lax' }).end();
      } else if (url.pathname === '/bad-start') {
        res.writeHead(302, { Location: identity + '/wrong-return' }).end();
      } else if (url.pathname === '/unexpected') {
        visits.unexpected++;
        page(res, '<title>Wrong callback</title>');
      } else if (url.pathname === '/callback') {
        visits.callback++;
        assert.equal(url.searchParams.get('code'), 'private-code');
        assert.equal(url.searchParams.get('state'), 'private-state');
        assert.match(req.headers.cookie ?? '', /fixture_state=bound/);
        res.writeHead(302, { Location: '/member?q=results',
          'Set-Cookie': 'fixture_member=ready; Path=/; HttpOnly; SameSite=Lax' }).end();
      } else if (url.pathname === '/member') {
        const signedIn = req.headers.cookie?.includes('fixture_member=ready');
        page(res, signedIn ? '<title>Research account</title><main>Signed-in article.</main>' : '<title>Login required</title>',
          signedIn ? 200 : 401);
      } else page(res, '<title>Research home</title>');
    });
    const provider = createServer(async (req, res) => {
      const url = new URL(req.url, identity);
      if (url.pathname === '/sign-in') {
        res.setHeader('Set-Cookie', 'fixture_identity=present; Path=/; HttpOnly; SameSite=Lax');
        page(res, '<title>Personal sign-in</title><form method="post" action="/authenticate">' +
          '<input style="position:absolute;left:40px;top:40px;width:220px;height:32px" name="passphrase" type="password" required></form>' +
          '<script>fetch("/background", {method:"POST"}).catch(()=>{});</script>');
      } else if (url.pathname === '/authenticate') {
        visits.authenticate++;
        assert.match(req.headers.cookie ?? '', /fixture_identity=present/);
        let body = '';
        for await (const part of req) body += part;
        assert.equal(new URLSearchParams(body).get('passphrase'), ' test-only passphrase ');
        res.writeHead(303, { Location: article + '/callback?code=private-code&state=private-state' }).end();
      } else if (url.pathname === '/wrong-return') {
        res.writeHead(302, { Location: article + '/unexpected' }).end();
      } else {
        if (url.pathname === '/background') visits.background++;
        res.writeHead(404).end();
      }
    });
    await Promise.all([site, provider].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
    article = 'http://127.0.0.1:' + site.address().port;
    identity = 'http://localhost:' + provider.address().port;
    const stored = new Map();
    const browser = createBrowserWorkspace({ YANLU_BROWSER_BIN: executable, YANLU_BROWSER_ORIGINS: article,
      YANLU_BROWSER_SIGN_IN: JSON.stringify([{ site: article, identity, callback: '/callback' }]) }, {
      loadHistory: id => stored.get(id) ?? [],
      saveHistory: (id, history) => stored.set(id, JSON.parse(JSON.stringify(history))),
    });
    t.after(async () => {
      await browser.close();
      await Promise.all([site, provider].map(server => {
        server.closeAllConnections();
        return new Promise(resolve => server.close(resolve));
      }));
    });
    const action = (name, values = {}) => browser.control('research', { action: name, ...values });
    await assert.rejects(action('navigate', { url: identity + '/sign-in' }), /允许/);
    await action('navigate', { url: article });
    await action('mode', { mode: 'agent' });
    await assert.rejects(browser.research('research', identity + '/sign-in'), /允许/);
    await action('mode', { mode: 'human' });
    const signingIn = await action('navigate', { url: article + '/start' });
    assert.equal(signingIn.signIn, true);
    assert.equal(signingIn.url, identity);
    assert.equal(signingIn.title, '第三方登录');
    assert.equal(signingIn.forms, true);
    await assert.rejects(action('mode', { mode: 'agent' }), /完成第三方登录/);
    await assert.rejects(browser.research('research'), /人工控制/);
    await action('click', { x: 50, y: 50 });
    await action('text', { text: ' test-only passphrase ' });
    const finished = await action('submit');
    assert.equal(finished.signIn, false);
    assert.equal(finished.url, article + '/member?q=results');
    assert.equal(finished.title, 'Research account');
    assert.deepEqual(stored.get('research').map(entry => entry.url), [article + '/', article + '/member?q=results']);
    assert.equal(visits.authenticate, 1);
    assert.equal(visits.callback, 1);
    assert.equal(visits.background, 0);
    await assert.rejects(browser.control('other', { action: 'navigate', url: finished.url }), /401/);

    await action('mode', { mode: 'agent' });
    assert.match((await browser.research('research')).text, /Signed-in article/);
    await action('mode', { mode: 'human' });
    await action('navigate', { url: article + '/bad-start' }).catch(() => {});
    assert.equal(visits.unexpected, 0);
  });

test('browser links survive a workbench restart and reopen only after user selection',
  { skip: !existsSync(executable), timeout: 35_000 }, async t => {
    const temp = await realpath(tmpdir());
    const directory = await mkdtemp(join(temp, 'yanlu-browser-history-'));
    const visits = [];
    const site = createServer((req, res) => {
      if (req.url.startsWith('/article')) visits.push(req.url);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<title>Local evidence</title><main>Completed research page.</main>');
    });
    await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
    const fixture = 'http://127.0.0.1:' + site.address().port;
    const env = { YANLU_BROWSER_BIN: executable, YANLU_BROWSER_ORIGINS: fixture };
    let app;
    let ui;
    let origin;
    async function start() {
      app = createWorkbench({ directory, env });
      origin = await app.listen(0);
    }
    t.after(async () => {
      await ui?.close();
      await app?.close();
      site.closeAllConnections();
      await new Promise(resolve => site.close(resolve));
      const target = await realpath(directory);
      if (dirname(target) === temp && basename(target).startsWith('yanlu-browser-history-')) await rm(target, { recursive: true, force: true });
    });
    const project = '/api/projects/research';
    async function call(path, input, status = 200) {
      const response = await fetch(origin + path, input === undefined ? undefined : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
      });
      const value = await response.json();
      assert.equal(response.status, status, JSON.stringify(value));
      return value;
    }
    await start();
    const other = await call('/api/projects', { name: 'No browser history' }, 201);
    const state = await call(project + '/browser', { action: 'navigate',
      url: fixture + '/article;jsessionid=case-id?q=samples&token=fixture-token&X-Amz-Signature=fixture&session_id=case-id#section' });
    assert.equal(state.open, true);
    assert.equal(state.lastUrl, fixture + '/article?q=samples');
    await call(project + '/browser', { action: 'mode', mode: 'agent' });
    await app.close();
    app = null;
    const completed = visits.length;
    await start();
    const after = await call(project + '/browser');
    assert.equal(after.open, false);
    assert.equal(after.mode, 'human');
    assert.equal(after.lastUrl, fixture + '/article?q=samples');
    assert.equal(visits.length, completed);
    assert.equal((await call('/api/projects/' + other.id + '/browser')).lastUrl, null);
    ui = await chromium.launch({ executablePath: executable, chromiumSandbox: true });
    const page = await ui.newPage();
    page.setDefaultTimeout(12_000);
    await page.goto(origin);
    await page.locator('[data-tab="browser"]').click();
    await page.getByRole('button', { name: '继续上次页面' }).click();
    await page.getByRole('heading', { name: 'Local evidence', exact: true }).waitFor();
    assert.equal(visits.at(-1), '/article?q=samples');
    assert.equal((await call(project + '/browser')).mode, 'human');
    assert.equal((await call(project + '/browser', { action: 'clear-history' })).history.length, 0);
    await call(project + '/browser', { action: 'close' });
    assert.equal((await call(project + '/browser')).lastUrl, null);
  });

test('installed Chromium uses separate project sessions with human takeover and real screenshots',
  { skip: !existsSync(executable), timeout: 45_000 }, async () => {
    const fixture = createServer((req, res) => {
      if (req.url === '/paper') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end('<title>Research article</title><main><h1>Research article</h1><p>Measured evidence.</p></main>');
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<title>Research index</title><a href="/paper" style="position:absolute;left:8px;top:8px;width:180px;height:45px">Open paper</a>');
    });
    await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + fixture.address().port;
    const workspace = createBrowserWorkspace({ YANLU_BROWSER_BIN: executable, YANLU_BROWSER_ORIGINS: origin });
    try {
      const first = await workspace.control('alpha', { action: 'navigate', url: origin });
      assert.equal(first.mode, 'human');
      assert.equal(first.title, 'Research index');
      await workspace.control('alpha', { action: 'click', x: 60, y: 22 });
      await workspace.control('alpha', { action: 'mode', mode: 'agent' });
      const evidence = await workspace.research('alpha', origin + '/paper');
      assert.match(evidence.text, /Measured evidence/);
      const png = await workspace.screenshot('alpha');
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.equal((await workspace.info('beta')).open, false);
      await assert.rejects(workspace.research('alpha', 'https://not-in-scope.example/'), /允许/);
      await workspace.control('alpha', { action: 'mode', mode: 'human' });
      await assert.rejects(workspace.research('alpha'), /人工控制/);
      assert.equal((await workspace.info('alpha')).history.length, 2);
      await workspace.control('alpha', { action: 'close' });
      assert.equal((await workspace.info('alpha')).open, false);
    } finally {
      await workspace.close();
      await new Promise(resolve => fixture.close(resolve));
    }
  });
