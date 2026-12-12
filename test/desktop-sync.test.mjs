import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createWorkbench } from '../server.mjs';

const worker = fileURLToPath(new URL('../desktop-worker.mjs', import.meta.url));

test('paired project folders sync both ways while preserving simultaneous edits and editor permissions', {
  timeout: 75_000,
}, async t => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'yanlu-desktop-sync-'));
  const reserve = createServer();
  reserve.listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const origin = 'http://localhost:' + port;
  const password = randomBytes(24).toString('hex');
  const env = { YANLU_HOSTED: '1', YANLU_ORIGIN: origin, YANLU_ADMIN_USER: 'owner', YANLU_ADMIN_PASSWORD: password };
  const app = createWorkbench({ directory: join(root, 'app'), env });
  const children = new Set();
  t.after(async () => {
    const exits = [...children].map(process => { process.child.kill(); return process.closed; });
    await Promise.allSettled(exits);
    await app.close();
    const target = await realpath(root);
    if (dirname(target) === temp && basename(target).startsWith('yanlu-desktop-sync-')) await rm(target, { recursive: true, force: true });
  });

  assert.equal(await app.listen(port), origin);
  const project = '/api/projects/research';
  const devices = '/api/desktop-devices';
  function request(path, { cookie, input } = {}) {
    return fetch(origin + path, {
      method: input ? 'POST' : 'GET',
      headers: { Connection: 'close', ...(cookie && { Cookie: cookie }), ...(input && { 'Content-Type': 'application/json' }) },
      ...(input && { body: JSON.stringify(input) }),
    });
  }
  async function login(username) {
    const result = await request('/api/auth/login', { input: { username, password } });
    assert.equal(result.status, 200);
    return result.headers.getSetCookie().find(item => item.startsWith('yanlu_session=')).split(';')[0];
  }
  function cli(args, code) {
    const child = spawn(process.execPath, [worker, ...args], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    let error = '';
    const running = { child, closed: once(child, 'close'), stderr: () => error };
    children.add(running);
    child.stderr.setEncoding('utf8').on('data', item => { error += item; });
    child.stdin.end(code);
    child.once('close', () => children.delete(running));
    return running;
  }
  async function check(predicate, message) {
    for (let n = 0; n < 120; n++) {
      if (await predicate()) return;
      await delay(150);
    }
    assert.fail(message);
  }
  const local = (directory, name) => readFile(join(directory, name), 'utf8').catch(() => null);
  async function remote(name) {
    const files = (await request(project, { cookie: owner }).then(result => result.json())).files;
    const file = files.find(item => item.name === name);
    return file ? request(project + '/files/' + file.id, { cookie: owner }).then(result => result.text()) : null;
  }
  async function pair(cookie, name) {
    const response = await request(devices + '/pair', { cookie, input: { password } });
    assert.equal(response.status, 201);
    const { code } = await response.json();
    const key = join(root, name + '.json');
    const directory = join(root, name);
    await mkdir(directory);
    const pairing = cli(['pair', key, origin, name], code);
    assert.equal((await pairing.closed)[0], 0, pairing.stderr());
    const { id } = JSON.parse(await readFile(key, 'utf8'));
    return { id, key, directory };
  }
  const device = (cookie, id) => request(devices, { cookie }).then(result => result.json()).then(rows => rows.find(row => row.id === id));
  const run = target => cli(['run', target.key, '--sync', 'research', target.directory]);
  async function stop(proc) {
    proc.child.kill();
    await proc.closed;
  }

  const owner = await login('owner');
  assert.equal((await request('/api/accounts', { cookie: owner, input: { username: 'collaborator', password } })).status, 201);
  const editor = await login('collaborator');
  assert.equal((await request(project + '/members', { cookie: owner, input: { username: 'collaborator', role: 'editor' } })).status, 201);
  const left = await pair(owner, '左端');
  const right = await pair(editor, '右端');

  await mkdir(join(left.directory, '资料'));
  await writeFile(join(left.directory, '资料', 'observations.csv'), 'value\n3\n');
  let first = run(left);
  let second = run(right);
  await check(async () => await local(right.directory, '资料/observations.csv') === 'value\n3\n',
    'second desktop never received the source file');
  await writeFile(join(right.directory, 'notes.txt'), 'editor notes');
  await check(async () => await local(left.directory, 'notes.txt') === 'editor notes',
    'file from the second desktop was not propagated back');

  await stop(first);
  await stop(second);
  await check(async () => !(await device(owner, left.id)).online && !(await device(editor, right.id)).online,
    'disconnected desktop was still reported online');
  await writeFile(join(left.directory, '资料', 'observations.csv'), 'value\n10\n');
  await writeFile(join(right.directory, '资料', 'observations.csv'), 'value\n20\n');
  first = run(left);
  await check(async () => await remote('observations.csv') === 'value\n10\n', 'desktop did not restore its baseline');
  second = run(right);
  await check(async () => (await device(editor, right.id)).workspace?.conflicts === 1, 'parallel change did not produce a conflict');
  assert.equal(await local(left.directory, '资料/observations.csv'), 'value\n10\n');
  assert.equal(await local(right.directory, '资料/observations.csv'), 'value\n20\n');

  assert.equal((await request(project + '/members', { cookie: owner, input: { username: 'collaborator', role: 'viewer' } })).status, 201);
  await writeFile(join(right.directory, 'local-only.txt'), 'should stay local');
  await check(async () => (await device(editor, right.id)).workspace === null, 'lost edit permission did not revoke synchronization');
  await delay(2800);
  assert.equal(await remote('local-only.txt'), null);
  assert.equal(await local(right.directory, 'local-only.txt'), 'should stay local');
});
