import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { createWorkbench } from '../server.mjs';

let conptyInstalled = false;
if (process.platform === 'win32') {
  try { conptyInstalled = Boolean(createRequire(import.meta.url).resolve('node-pty')); }
  catch { /* Optional native dependency. */ }
}

test('Windows hosted setup prompts again after failed account creation and remembers the recovered account',
  { skip: !conptyInstalled, timeout: 65_000 }, async t => {
    const probe = fileURLToPath(new URL('../tools/hosted-bootstrap-probe.mjs', import.meta.url));
    await promisify(execFile)(process.execPath, [probe], { windowsHide: true, signal: t.signal, timeout: 60_000 });
  });

test('self-hosted sessions isolate projects, apply team roles and revoke links', { timeout: 12_000 }, async () => {
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, 'yanlu-hosted-test-'));
  const password = 'local-test-pass-123';
  let finishModel;
  const waitForSecondClient = new Promise(resolve => { finishModel = resolve; });
  const app = createWorkbench({
    directory,
    env: { YANLU_HOSTED: '1', YANLU_TERMINAL: '1', YANLU_ADMIN_USER: 'hostadmin', YANLU_ADMIN_PASSWORD: password,
      OPENAI_BASE_URL: 'http://127.0.0.1:9999/v1', OPENAI_MODEL: 'test' },
    fetcher: async () => {
      await waitForSecondClient;
      return Response.json({ choices: [{ message: { content: 'Research result.' } }] });
    },
  });
  try {
    const origin = await app.listen(0);
    async function call(path, { cookie, method = 'GET', body, headers = {} } = {}) {
      const response = await fetch(origin + path, {
        method, headers: {
          ...headers, ...(cookie && { Cookie: cookie }), ...(body && { 'Content-Type': 'application/json' }),
        }, ...(body && { body: JSON.stringify(body) }),
      });
      return { response, data: await response.json() };
    }
    const post = (path, body, cookie) => call(path, { method: 'POST', body, cookie });
    const login = async username => {
      const result = await post('/api/auth/login', { username, password });
      assert.equal(result.response.status, 200, JSON.stringify(result.data));
      assert.match(result.response.headers.get('set-cookie'), /HttpOnly/);
      return result.response.headers.get('set-cookie').split(';')[0];
    };
    assert.equal((await call('/api/state')).response.status, 401);
    const admin = await login('hostadmin');
    assert.deepEqual((await call('/api/state', { cookie: admin })).data.terminal, { enabled: false });
    const bob = await post('/api/accounts', { username: 'collaborator', password }, admin);
    assert.equal(bob.response.status, 201);
    const member = await login('collaborator');
    assert.deepEqual((await call('/api/state', { cookie: member })).data.projects, []);
    const project = '/api/projects/research';
    assert.equal((await call(project, { cookie: member })).response.status, 404);
    await post(project + '/members', { username: 'collaborator', role: 'viewer' }, admin);
    assert.equal((await call(project, { cookie: member })).data.role, 'viewer');
    assert.equal((await post(project + '/runs', { prompt: 'Private task' }, member)).response.status, 403);
    assert.equal((await post(project + '/deliveries', { withTasks: true }, member)).response.status, 403);
    assert.equal((await post('/api/hosts', { alias: 'discarded-host' }, member)).response.status, 403);
    assert.equal((await call('/api/hosts/ssh-reserved', { method: 'DELETE', cookie: member })).response.status, 403);
    assert.equal((await call('/api/config', { method: 'PUT', body: {}, cookie: member })).response.status, 403);
    const started = await post(project + '/runs', { prompt: 'Test collaboration' }, admin);
    const id = started.data.id;
    assert.equal(started.response.status, 202);
    assert.equal((await call(project + '/runs/' + id, { cookie: member })).data.status, 'running');
    finishModel();
    let result;
    for (let attempt = 0; attempt < 40; attempt++) {
      result = (await call(project + '/runs/' + id, { cookie: member })).data;
      if (result.status === 'completed') break;
      await delay(25);
    }
    assert.equal(result.answer, 'Research result.');
    const share = await post(project + '/runs/' + id + '/share', {}, admin);
    const path = '/api/share/' + new URL(share.data.path, origin).searchParams.get('share');
    const published = (await call(path)).data;
    assert.equal(published.answer, 'Research result.');
    assert.equal('events' in published, false);
    assert.equal('project' in published, false);
    await call(project + '/runs/' + id + '/share', { method: 'DELETE', cookie: admin });
    assert.equal((await call(path)).response.status, 404);
    await call(project + '/members/' + bob.data.id, { method: 'DELETE', cookie: admin });
    assert.equal((await call(project, { cookie: member })).response.status, 404);
    const ticket = await post('/api/tickets', { title: 'Compute availability', text: 'Can my project run a script?' }, member);
    assert.equal(ticket.response.status, 201);
    const replied = await post('/api/tickets/' + ticket.data.id, { text: 'A host needs to be registered.', status: 'resolved' }, admin);
    assert.equal(replied.data.posts.length, 2);
    assert.equal((await call('/api/tickets/' + ticket.data.id, { cookie: member })).data.status, 'resolved');
    assert.equal((await post('/api/notices', { title: 'Maintenance', text: 'Test' }, member)).response.status, 404);
    await post('/api/notices', { title: 'Maintenance', text: 'Test host update' }, admin);
    assert.equal((await call('/api/notices', { cookie: member })).data[0].title, 'Maintenance');
    await call('/api/auth/session', { method: 'DELETE', cookie: admin });
    assert.equal((await call('/api/state', { cookie: admin })).response.status, 401);
  } finally {
    finishModel();
    await app.close();
    assert.throws(() => createWorkbench({ directory, env: {} }), /自托管认证/);
    const target = await realpath(directory);
    if (dirname(target) === root && basename(target).startsWith('yanlu-hosted-test-')) {
      await rm(target, { recursive: true, force: true });
    }
  }
});

test('self-hosted project invitations are account-bound, expire, and join exactly once through Chromium',
  { timeout: 45_000 }, async t => {
    const root = await realpath(tmpdir());
    const directory = await mkdtemp(join(root, 'yanlu-invite-test-'));
    const password = 'fixture-only-passphrase';
    const env = { YANLU_HOSTED: '1', YANLU_ADMIN_USER: 'owner', YANLU_ADMIN_PASSWORD: password };
    let app = createWorkbench({ directory, env });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === root && basename(path).startsWith('yanlu-invite-test-')) await rm(path, { recursive: true, force: true });
    });
    let origin = await app.listen(0);
    const project = '/api/projects/research';
    async function call(path, status, { method = 'GET', user, body } = {}) {
      const res = await fetch(origin + path, { method,
        headers: { ...(user && { Cookie: user }), ...(body && { 'Content-Type': 'application/json' }) },
        ...(body && { body: JSON.stringify(body) }),
      });
      assert.equal(res.status, status, await res.clone().text());
      return { data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] };
    }
    const post = (path, body, status, user) => call(path, status, { method: 'POST', body, user });
    const login = async username => (await post('/api/auth/login', { username, password }, 200)).cookie;
    const owner = await login('owner');
    for (const username of ['anna', 'bob', 'clara']) await post('/api/accounts', { username, password }, 201, owner);
    const anna = await login('anna'), bob = await login('bob'), clara = await login('clara');
    const create = async (username, role = 'viewer') =>
      (await post(project + '/invitations', { username, role }, 201, owner)).data;
    const preview = '/api/invitations/preview';
    const accept = '/api/invitations/accept';
    const revoked = await create('anna');
    assert.match(revoked.token, /^[a-f0-9]{48}$/);
    await post(preview, { token: revoked.token }, 401);
    await post(preview, { token: revoked.token }, 404, bob);
    await post(accept, { token: revoked.token }, 404, bob);
    await call(project, 404, { user: anna });
    await call(project + '/invitations/' + revoked.id, 200, { method: 'DELETE', user: owner });
    await post(accept, { token: revoked.token }, 404, anna);
    const replaced = await create('bob');
    const pending = await create('bob', 'editor');
    await post(preview, { token: replaced.token }, 404, bob);
    await app.close();
    app = createWorkbench({ directory, env });
    origin = await app.listen(0);
    const { data } = await post(preview, { token: pending.token }, 200, bob);
    assert.equal(data.role, 'editor');
    assert.equal('project' in data, false);
    const accepted = await Promise.all([1, 2].map(() => fetch(origin + accept, {
      method: 'POST', headers: { Cookie: bob, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: pending.token }),
    })));
    assert.deepEqual(accepted.map(res => res.status).sort(), [200, 404]);
    assert.equal((await call(project, 200, { user: bob })).data.role, 'editor');
    await call(project + '/invitations', 403, { user: bob });
    await post(project + '/invitations', { username: 'clara', role: 'editor' }, 403, bob);
    const expired = await create('clara');
    const sql = new DatabaseSync(join(directory, 'workbench.sqlite'));
    try {
      sql.prepare('UPDATE project_invitations SET expires = 1 WHERE id = ?').run(expired.id);
      const persisted = sql.prepare('SELECT digest FROM project_invitations WHERE id = ?').get(expired.id);
      assert.notEqual(persisted.digest, expired.token);
    } finally { sql.close(); }
    await post(accept, { token: expired.token }, 404, clara);
    const listed = await call(project + '/invitations', 200, { user: owner });
    assert.ok(listed.data.every(item => !('digest' in item) && !('token' in item)));
    const executablePath = installedChromium(process.env);
    if (!executablePath) return;
    browser = await chromium.launch({ executablePath, chromiumSandbox: true });
    async function browserLogin(page, user) {
      await page.locator('#login-user').fill(user);
      await page.locator('#login-password').fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
    }
    const administrator = await browser.newPage();
    await administrator.goto(origin);
    await browserLogin(administrator, 'owner');
    await administrator.getByRole('button', { name: '项目成员' }).click();
    await administrator.getByRole('textbox', { name: '用户名', exact: true }).fill('anna');
    await administrator.getByLabel('项目权限').selectOption('viewer');
    await administrator.getByRole('button', { name: '生成邀请链接' }).click();
    const link = administrator.getByRole('textbox', { name: '邀请链接' });
    await link.waitFor();
    const address = await link.inputValue();
    const token = new URLSearchParams(new URL(address).hash.slice(1)).get('invite');
    assert.match(token, /^[a-f0-9]{48}$/);
    const receiver = await browser.newPage();
    await receiver.goto(address);
    await receiver.locator('#login-user').waitFor();
    assert.equal(new URL(receiver.url()).hash, '');
    await browserLogin(receiver, 'anna');
    await receiver.getByRole('dialog', { name: '项目邀请' }).getByText(/权限为查看者/).waitFor();
    await call(project, 404, { user: anna });
    await receiver.getByRole('button', { name: '接受邀请' }).click();
    await receiver.getByRole('dialog', { name: '项目邀请' }).waitFor({ state: 'hidden' });
    await receiver.locator('#project-name').getByText(data.name, { exact: true }).waitFor();
    assert.equal((await call(project, 200, { user: anna })).data.role, 'viewer');
    await post(accept, { token }, 404, anna);
    const audit = await call('/api/audit', 200, { user: owner });
    assert.doesNotMatch(JSON.stringify(audit.data), new RegExp(token));
  });

test('hosted signup invitations create exactly one scoped account and support browser enrollment', { timeout: 45_000 }, async t => {
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, 'yanlu-signup-test-'));
  const password = 'fixture-only-passphrase';
  const env = { YANLU_HOSTED: '1', YANLU_ADMIN_USER: 'owner', YANLU_ADMIN_PASSWORD: password };
  let app = createWorkbench({ directory, env });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const path = await realpath(directory);
    if (dirname(path) === root && basename(path).startsWith('yanlu-signup-test-')) await rm(path, { recursive: true, force: true });
  });
  let origin = await app.listen(0);
  const project = '/api/projects/research';
  const invitations = project + '/enrollments';
  const preview = '/api/auth/signup/preview';
  const accept = '/api/auth/signup/accept';
  async function call(path, status, { method = 'GET', cookie, body } = {}) {
    const res = await fetch(origin + path, { method,
      headers: { ...(cookie && { Cookie: cookie }), ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    if (status !== undefined) assert.equal(res.status, status, await res.clone().text());
    return { status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] };
  }
  const post = (path, status, body, cookie) => call(path, status, { method: 'POST', body, cookie });
  const login = async username => (await post('/api/auth/login', 200, { username, password })).cookie;
  const owner = await login('owner');
  await post('/api/accounts', 201, { username: 'other-owner', password }, owner);
  const other = await login('other-owner');
  const otherProject = '/api/projects/' + (await post('/api/projects', 201, { name: 'Separate project' }, other)).data.id;
  await post(otherProject + '/members', 201, { username: 'owner', role: 'editor' }, other);
  const example = { username: 'sample-guest', role: 'viewer' };
  await post(otherProject + '/enrollments', 403, example, other);
  await post(otherProject + '/enrollments', 403, example, owner);
  await post(invitations, 401, example);
  await post(invitations, 400, { ...example, role: 'owner' }, owner);
  const issue = async (username, role = 'viewer') => (await post(invitations, 201, { username, role }, owner)).data;
  const revoked = await issue('revoked-guest');
  await call(invitations + '/' + revoked.id, 200, { method: 'DELETE', cookie: owner });
  await post(preview, 404, { token: revoked.token });
  const expired = await issue('expired-guest');
  const occupied = await issue('later-registered');
  await post('/api/accounts', 201, { username: 'later-registered', password }, owner);
  await post(accept, 404, { token: occupied.token, password });
  await post(invitations, 400, { username: 'later-registered', role: 'viewer' }, owner);
  const first = await issue('transaction-guest', 'editor');
  const next = await issue('TRANSACTION-GUEST');
  const spare = (await post('/api/projects', 201, { name: 'Other enrollment' }, owner)).data.id;
  const spareInvitations = '/api/projects/' + spare + '/enrollments';
  const spareInvite = (await post(spareInvitations, 201, { username: 'transaction-guest', role: 'editor' }, owner)).data;
  assert.equal((await call(spareInvitations, 200, { cookie: owner })).data[0].unavailable, 0);
  await post(preview, 404, { token: first.token });
  await post(preview, 409, { token: next.token }, owner);
  const database = new DatabaseSync(join(directory, 'workbench.sqlite'));
  try {
    database.prepare('UPDATE project_signup_invitations SET expires = 1 WHERE id = ?').run(expired.id);
    const stored = database.prepare('SELECT digest FROM project_signup_invitations WHERE id = ?').get(next.id);
    assert.match(stored.digest, /^[a-f0-9]{64}$/);
    assert.notEqual(stored.digest, next.token);
    database.exec(`CREATE TRIGGER test_block_signup_membership BEFORE INSERT ON memberships
      WHEN (SELECT username FROM users WHERE id = NEW.user) = 'transaction-guest'
      BEGIN SELECT RAISE(ABORT,'controlled membership write failure'); END`);
    await post(accept, 404, { token: expired.token, password });
    await post(accept, 400, { token: next.token, password: 'short' });
    await post(accept, 400, { token: next.token, password });
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM users WHERE username = 'transaction-guest'").get().count, 0);
    assert.equal(database.prepare('SELECT redeemed FROM project_signup_invitations WHERE id = ?').get(next.id).redeemed, null);
    database.exec('DROP TRIGGER test_block_signup_membership');
  } finally { database.close(); }
  await app.close();
  app = createWorkbench({ directory, env: { YANLU_HOSTED: '1' } });
  origin = await app.listen(0);
  const info = (await post(preview, 200, { token: next.token })).data;
  const projectName = (await call(project, 200, { cookie: owner })).data.name;
  assert.deepEqual(info, { name: projectName, username: 'transaction-guest', role: 'viewer', expires: next.expires });
  const requests = await Promise.all([1, 2].map(() => post(accept, undefined, {
    token: next.token, password, username: 'arbitrary-user', role: 'owner', project: otherProject, admin: true,
  })));
  assert.deepEqual(requests.map(result => result.status).sort(), [201, 404]);
  assert.equal(requests.find(result => result.status === 201).data.admin, 0);
  await post(preview, 404, { token: spareInvite.token });
  assert.equal((await call(spareInvitations, 200, { cookie: owner })).data[0].unavailable, 1);
  const member = await login('transaction-guest');
  assert.deepEqual((await call('/api/state', 200, { cookie: member })).data.projects.map(item => [item.id, item.role]),
    [['research', 'viewer']]);
  await post(project + '/runs', 403, { prompt: 'Viewer cannot start a task' }, member);
  assert.ok((await call(invitations, 200, { cookie: owner })).data.every(entry => !('token' in entry) && !('digest' in entry)));
  assert.doesNotMatch(JSON.stringify((await call('/api/audit', 200, { cookie: owner })).data), new RegExp(next.token));

  const executablePath = installedChromium(process.env);
  if (!executablePath) return;
  browser = await chromium.launch({ executablePath, chromiumSandbox: true });
  const administrator = await browser.newPage();
  await administrator.goto(origin);
  await administrator.locator('#login-user').fill('owner');
  await administrator.locator('#login-password').fill(password);
  await administrator.getByRole('button', { name: '登录', exact: true }).click();
  await administrator.getByRole('button', { name: '项目成员' }).click();
  await administrator.locator('#member-user').fill('browser-guest');
  await administrator.getByLabel('项目权限').selectOption('viewer');
  await administrator.getByRole('button', { name: '生成开户邀请' }).click();
  const browserLink = administrator.locator('#invite-url');
  await browserLink.waitFor();
  const address = await browserLink.inputValue();
  assert.match(new URL(address).hash, /^#signup=[a-f0-9]{48}$/);
  const receiver = await browser.newPage();
  await receiver.goto(address);
  const signup = receiver.getByRole('dialog', { name: '开户邀请' });
  await signup.getByText(/browser-guest.*查看者/).waitFor();
  assert.equal(new URL(receiver.url()).hash, '');
  await signup.getByLabel('设置密码').fill(password);
  await signup.getByRole('button', { name: '创建账号' }).click();
  await receiver.locator('#login-user').waitFor();
  assert.equal(await receiver.locator('#login-user').inputValue(), 'browser-guest');
  await receiver.getByRole('dialog', { name: '登录研录' }).getByText('账号已创建，可以登录。').waitFor();
  await receiver.locator('#login-password').fill(password);
  await receiver.getByRole('button', { name: '登录', exact: true }).click();
  await receiver.locator('#project-name').getByText(info.name, { exact: true }).waitFor();
  assert.equal(await receiver.getByRole('button', { name: '项目成员' }).isVisible(), false);
  const browserUser = await login('browser-guest');
  assert.equal((await call(project, 200, { cookie: browserUser })).data.role, 'viewer');
});

test('older hosted databases retain sessions, file versions and task history when new tables are added',
  { timeout: 14_000 }, async t => {
    const root = await realpath(tmpdir());
    const directory = await mkdtemp(join(root, 'yanlu-hosted-schema-'));
    const password = 'schema-fixture-passphrase';
    const initialEnv = { YANLU_HOSTED: '1', YANLU_ADMIN_USER: 'owner', YANLU_ADMIN_PASSWORD: password };
    let app = createWorkbench({ directory, env: initialEnv });
    let origin = await app.listen(0);
    t.after(async () => {
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === root && basename(path).startsWith('yanlu-hosted-schema-')) await rm(path, { recursive: true, force: true });
    });
    async function call(path, status, { method = 'GET', cookie, body } = {}) {
      const res = await fetch(origin + path, { method,
        headers: { ...(cookie && { Cookie: cookie }), ...(body && { 'Content-Type': 'application/json' }) },
        ...(body && { body: JSON.stringify(body) }),
      });
      assert.equal(res.status, status, await res.clone().text());
      return res;
    }
    const post = (path, body, status, cookie) => call(path, status, { method: 'POST', body, cookie });
    const login = async username => (await post('/api/auth/login', { username, password }, 200)).headers.get('set-cookie').split(';')[0];
    const owner = await login('owner');
    await post('/api/accounts', { username: 'reader', password }, 201, owner);
    const reader = await login('reader');
    const project = '/api/projects/research';
    const drafts = project + '/drafts';
    const oldDraft = await (await post(drafts, { name: '旧稿.md', text: '# Older\r\n实验一' }, 201, owner)).json();
    const newDraft = await (await post(drafts, { name: '旧稿.md', text: '# Latest\n实验二' }, 201, owner)).json();
    await app.close();

    const database = new DatabaseSync(join(directory, 'workbench.sqlite'));
    try {
      const stamp = '2024-11-20T10:00:00.000Z';
      const run = database.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
      run.run('legacy-completed', 'research', 'Historical question', 'legacy-model', 'completed', 'Historical answer', '', stamp, stamp);
      run.run('legacy-running', 'research', 'Interrupted question', 'legacy-model', 'running', '', '', stamp, stamp);
      const event = database.prepare('INSERT INTO events (run, text, created) VALUES (?, ?, ?)');
      event.run('legacy-completed', 'Historical timeline', stamp);
      event.run('legacy-running', 'Old progress', stamp);
      database.exec(`DROP TABLE session_devices; DROP TABLE project_invitations; DROP TABLE project_signup_invitations;
        DROP TABLE ssh_hosts; DROP TABLE research_checkpoints; DROP TABLE run_positions`);
    } finally { database.close(); }

    app = createWorkbench({ directory, env: { YANLU_HOSTED: '1' },
      fetcher: () => assert.fail('Historical tasks must not call the model on migration'),
      computeTransport: () => assert.fail('Registering an SSH alias must not start it'),
    });
    origin = await app.listen(0);
    assert.equal((await (await call('/api/state', 200, { cookie: owner })).json()).user.username, 'owner');
    const devices = await (await call('/api/auth/devices', 200, { cookie: owner })).json();
    assert.equal(devices.total, 1);
    assert.equal(devices.items[0].method, 'legacy');
    assert.equal(devices.items[0].current, true);
    await call('/api/auth/devices/' + devices.items[0].id, 404, { method: 'DELETE', cookie: reader });
    await call(project, 404, { cookie: reader });
    const versions = await (await call(project + '/files/' + newDraft.id + '/versions', 200, { cookie: owner })).json();
    assert.deepEqual(versions.map(item => item.id), [newDraft.id, oldDraft.id]);
    assert.equal(await (await call(project + '/files/' + oldDraft.id, 200, { cookie: owner })).text(), '# Older\r\n实验一');
    const completed = await (await call(project + '/runs/legacy-completed', 200, { cookie: owner })).json();
    assert.equal(completed.status, 'completed');
    assert.equal(completed.answer, 'Historical answer');
    assert.deepEqual(completed.events.map(event => event.text), ['Historical timeline']);
    const interrupted = await (await call(project + '/runs/legacy-running', 200, { cookie: owner })).json();
    assert.equal(interrupted.status, 'failed');
    assert.match(interrupted.error, /重启/);
    assert.deepEqual(interrupted.events.map(event => event.text), ['Old progress']);
    await post(project + '/runs/legacy-running/resume', {}, 409, owner);
    const invite = await (await post(project + '/invitations', { username: 'reader', role: 'viewer' }, 201, owner)).json();
    await post('/api/invitations/accept', { token: invite.token }, 200, reader);
    assert.equal((await (await call(project, 200, { cookie: reader })).json()).role, 'viewer');
    const host = await (await post('/api/hosts', { alias: 'migration-fixture' }, 201, owner)).json();
    const hosts = await (await call('/api/hosts', 200, { cookie: owner })).json();
    assert.ok(hosts.some(entry => entry.id === host.id && entry.id.startsWith('ssh-')));
  });
