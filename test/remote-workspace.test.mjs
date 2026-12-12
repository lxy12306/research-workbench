import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { createWorkbench } from '../server.mjs';

test('remote project files use the registered project root and enforce project membership and write roles', { timeout: 20_000 }, async t => {
  const temporary = await realpath(tmpdir());
  const directory = await mkdtemp(join(temporary, 'yanlu-remote-workspace-'));
  const host = 'ssh-remote-lab';
  const root = '/srv/authorized/research';
  const containerFile = Buffer.from('sample,value\nlab,42\n');
  const activity = [];
  const published = new Map();
  const password = 'fixture-remote-admin-123';
  const app = createWorkbench({
    directory,
    env: {
      YANLU_HOSTED: '1', YANLU_ADMIN_USER: 'fixture-admin', YANLU_ADMIN_PASSWORD: password, YANLU_BROWSER: '0',
      YANLU_SSH_HOSTS: JSON.stringify([{ alias: 'remote-lab' }]),
      YANLU_SSH_FILE_ROOTS: JSON.stringify([{ project: 'research', host, root }]),
    },
    async computeTransport(remote, args, options) {
      assert.equal(remote.id, host);
      assert.equal(options.program, 'python3');
      assert.deepEqual(args.slice(0, 2), ['-I', '-c']);
      const input = JSON.parse(options.input);
      assert.equal(input.root, root);
      assert.deepEqual(input.parts, ['测量']);
      activity.push(input.operation);
      if (input.operation === 'list') return JSON.stringify({ items: [
        { name: '结果.csv', directory: false, size: containerFile.byteLength },
      ], more: false });
      if (input.operation === 'read') {
        assert.equal(input.name, '结果.csv');
        return JSON.stringify({ data: containerFile.toString('base64') });
      }
      assert.equal(input.operation, 'publish');
      if (published.has(input.name)) return JSON.stringify({ error: 'exists' });
      const data = Buffer.from(input.data, 'base64');
      published.set(input.name, data);
      return JSON.stringify({ name: input.name, size: data.byteLength });
    },
  });
  t.after(async () => {
    await app.close();
    const resolved = await realpath(directory);
    if (dirname(resolved) === temporary && basename(resolved).startsWith('yanlu-remote-workspace-')) {
      await rm(resolved, { recursive: true, force: true });
    }
  });
  const origin = await app.listen(0);
  const path = '/api/projects/research';
  const remote = path + '/remote';
  const location = { folder: '测量', name: '结果.csv' };
  const url = remote + '?' + new URLSearchParams({ folder: location.folder });

  async function request(route, cookie, { body, method = body === undefined ? 'GET' : 'POST', status = 200 } = {}) {
    const response = await fetch(origin + route, {
      method, headers: { ...(cookie && { Cookie: cookie }), ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, status, await response.clone().text());
    return response;
  }
  async function login(username) {
    const response = await request('/api/auth/login', null, { body: { username, password } });
    return response.headers.get('set-cookie').split(';')[0];
  }
  const admin = await login('fixture-admin');
  await request('/api/accounts', admin, { body: { username: 'fixture-person', password }, status: 201 });
  const guest = await login('fixture-person');
  await request(url, guest, { status: 404 });
  await request(path + '/members', admin, { body: { username: 'fixture-person', role: 'viewer' }, status: 201 });
  assert.equal((await request(path, guest).then(response => response.json())).remoteFiles, true);
  const listing = await request(url, guest).then(response => response.json());
  assert.deepEqual(listing.files, [{ name: location.name, directory: false, size: containerFile.byteLength }]);
  const download = await request(remote + '/download?' + new URLSearchParams(location), guest);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), containerFile);
  await request(remote + '/import', guest, { body: location, status: 403 });
  await request(remote + '/publish', guest, { body: { folder: location.folder, file: 'unavailable' }, status: 403 });
  await request(remote + '?' + new URLSearchParams({ folder: '测量/../secret' }), admin, { status: 400 });
  assert.deepEqual(activity, ['list', 'read']);

  await request(path + '/members', admin, { body: { username: 'fixture-person', role: 'editor' }, status: 201 });
  const imported = await request(remote + '/import', guest, { body: { ...location, destination: '已导入' }, status: 201 })
    .then(response => response.json());
  assert.equal(imported.folder, '已导入');
  const local = await request(path + '/files/' + imported.id, guest);
  assert.deepEqual(Buffer.from(await local.arrayBuffer()), containerFile);
  const exportInput = { folder: location.folder, file: imported.id, name: '导出.csv' };
  await request(remote + '/publish', guest, { body: exportInput, status: 201 });
  await request(remote + '/publish', guest, { body: exportInput, status: 409 });
  assert.deepEqual(published.get('导出.csv'), containerFile);
  const another = await request('/api/projects', admin, { body: { name: 'Other project' }, status: 201 }).then(response => response.json());
  await request('/api/projects/' + another.id + '/remote', admin, { status: 404 });
  assert.deepEqual(activity, ['list', 'read', 'read', 'publish', 'publish']);
});
