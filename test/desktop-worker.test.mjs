import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { createWorkbench } from '../server.mjs';

const workerFile = fileURLToPath(new URL('../desktop-worker.mjs', import.meta.url));

test('a paired desktop worker restores a CSV task with its pinned input and loses access when revoked', {
  timeout: 115_000,
}, async t => {
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, 'yanlu-desktop-worker-'));
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise(resolve => reservation.close(resolve));
  const origin = 'http://localhost:' + port;
  const password = randomBytes(24).toString('hex');
  const env = { YANLU_HOSTED: '1', YANLU_ORIGIN: origin, YANLU_ADMIN_USER: 'owner', YANLU_ADMIN_PASSWORD: password };
  const keyFile = join(directory, 'device.json');
  const children = new Set();
  let app;

  t.after(async () => {
    for (const child of children) child.kill();
    await app?.close();
    const target = await realpath(directory);
    if (dirname(target) === root && basename(target).startsWith('yanlu-desktop-worker-')) await rm(target, { recursive: true, force: true });
  });
  async function start() {
    app = createWorkbench({ directory, env });
    assert.equal(await app.listen(port), origin);
  }
  function request(path, { cookie, data, method } = {}) {
    return fetch(origin + path, {
      method: method ?? (data ? 'POST' : 'GET'),
      headers: { Connection: 'close', ...(cookie && { Cookie: cookie }), ...(data && { 'Content-Type': 'application/json' }) },
      ...(data && { body: JSON.stringify(data) }),
    });
  }
  async function login(username) {
    const response = await request('/api/auth/login', { data: { username, password } });
    assert.equal(response.status, 200);
    return response.headers.getSetCookie().find(item => item.startsWith('yanlu_session=')).split(';')[0];
  }
  function worker(args, code) {
    const child = spawn(process.execPath, [workerFile, ...args], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    children.add(child);
    child.once('close', () => children.delete(child));
    let error = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { error += chunk; });
    child.stdin.end(code);
    return once(child, 'close').then(([status]) => ({ status, error }));
  }
  async function waitFor(fn, message) {
    for (let attempt = 0; attempt < 320; attempt++) {
      if (await fn()) return;
      await delay(100);
    }
    assert.fail(message);
  }

  await start();
  const owner = await login('owner');
  assert.equal((await request('/api/accounts', { cookie: owner, data: { username: 'editor', password } })).status, 201);
  const editor = await login('editor');
  const project = '/api/projects/research';
  assert.equal((await request(project + '/members', { cookie: owner, data: { username: 'editor', role: 'editor' } })).status, 201);

  const devices = '/api/desktop-devices';
  const issued = await request(devices + '/pair', { cookie: owner, data: { password } });
  assert.equal(issued.status, 201);
  const { code } = await issued.json();
  const paired = await worker(['pair', keyFile, origin, 'Windows 统计端'], code);
  assert.equal(paired.status, 0, paired.error);
  const list = cookie => request(devices, { cookie }).then(response => response.json());
  const [{ id: device }] = await list(owner);
  assert.deepEqual(await list(editor), []);
  const replay = await worker(['pair', join(directory, 'replay.json'), origin, 'replay'], code);
  assert.equal(replay.status, 1);

  const csv = 'value,group\r\n1,A\r\n2,B\r\n3,B\r\n';
  async function upload(text, name = 'observations.csv') {
    const response = await fetch(origin + project + '/files?' + new URLSearchParams({ name }), {
      method: 'POST', headers: { Cookie: owner, Connection: 'close', 'Content-Type': 'application/octet-stream' }, body: text,
    });
    assert.equal(response.status, 201);
    return response.json();
  }
  const source = await upload(csv);
  const payload = { file: source.id, device };
  assert.equal((await request(project + '/desktop', { cookie: editor, data: payload })).status, 404);
  const submitted = await request(project + '/desktop', { cookie: owner, data: payload });
  assert.equal(submitted.status, 202);
  const { id: run } = await submitted.json();
  const kind = () => request(project + '/runs/' + run, { cookie: owner }).then(response => response.json());
  await waitFor(async () => (await kind()).status === 'waiting', 'task never entered the wait queue');
  await upload('value,group\r\n100,changed\r\n');
  await app.close();
  app = undefined;
  await start();

  let shell = worker(['run', keyFile]);
  await waitFor(async () => {
    const state = await kind();
    assert.notEqual(state.status, 'failed', state.error);
    return state.status === 'completed';
  }, 'desktop task was not restored');
  const { files } = await request(project, { cookie: owner }).then(response => response.json());
  const matches = files.filter(item => item.name === '桌面统计-' + run.slice(0, 8) + '.json');
  assert.equal(matches.length, 1);
  const value = await request(project + '/files/' + matches[0].id, { cookie: owner }).then(response => response.json());
  assert.equal(value.source.id, source.id);
  assert.equal(value.source.sha256, createHash('sha256').update(csv).digest('hex'));
  assert.equal(value.rowCount, 3);
  assert.equal(value.columns[0].mean, 2);

  await t.test('offline desktop Python runs only with explicit local opt-in', { skip: !installedChromium(process.env) }, async () => {
    const pythonSource = [
      'import csv',
      'from pathlib import Path',
      'rows = list(csv.DictReader(Path("data/observations.csv").open()))',
      'values = [int(row["value"]) for row in rows]',
      'Path("results/mean.txt").write_text(str(sum(values) / len(values)))',
      'print("desktop rows", len(values))',
    ].join('\n');
    assert.equal((await list(owner))[0].offlinePython, false);
    const response = await request(project + '/desktop', { cookie: owner, data: {
      kind: 'desktop-offline-python', device, source: pythonSource, files: [source.id],
    } });
    assert.equal(response.status, 202);
    const { id: pythonRun } = await response.json();
    const pythonState = () => request(project + '/runs/' + pythonRun, { cookie: owner }).then(response => response.json());
    await waitFor(async () => (await pythonState()).status === 'waiting', 'Python started without capability');
    const previous = shell;
    shell = worker(['run', keyFile, '--python']);
    assert.equal((await previous).status, 0);
    await waitFor(async () => (await list(owner))[0].offlinePython, 'capability was never advertised');
    await waitFor(async () => {
      const state = await pythonState();
      assert.notEqual(state.status, 'failed', state.error);
      return state.status === 'completed';
    }, 'Python task did not run');
    assert.match((await pythonState()).answer, /desktop rows 3/);
    const snapshot = await request(project, { cookie: owner }).then(response => response.json());
    const outputs = snapshot.files.filter(file => file.folder === '桌面成果/' + pythonRun);
    assert.deepEqual(outputs.map(file => file.name).sort(), ['mean.txt', 'research-task.py']);
    const report = outputs.find(file => file.name === 'mean.txt');
    assert.equal(await request(project + '/files/' + report.id, { cookie: owner }).then(response => response.text()), '2.0');
  });
  await t.test('a desktop notebook saves cell outputs as a new version', { skip: !installedChromium(process.env) }, async () => {
    const notebook = {
      nbformat: 4, nbformat_minor: 5,
      metadata: { kernelspec: { name: 'python3', language: 'python', display_name: 'Python 3' } },
      cells: [
        { cell_type: 'markdown', id: 'intro', metadata: {}, source: ['# Versioned heading'] },
        { cell_type: 'code', id: 'summary', metadata: {}, execution_count: null, outputs: [],
          source: ['import csv' + String.fromCharCode(10),
            'values = list(csv.DictReader(open("data/observations.csv")))' + String.fromCharCode(10),
            'print("notebook rows", len(values))'] },
      ],
    };
    const bytes = JSON.stringify(notebook, null, 2);
    const selected = await upload(bytes, 'desktop-summary.ipynb');
    const execute = project + '/files/' + selected.id + '/execute';
    const badKernel = await request(execute, { cookie: owner, data: { desktopDevice: device, kernel: 'bash' } });
    assert.equal(badKernel.status, 400);
    const response = await request(execute, { cookie: owner, data: { desktopDevice: device, files: [source.id] } });
    assert.equal(response.status, 202);
    const { id: job } = await response.json();
    await waitFor(async () => {
      const state = await request(project + '/runs/' + job, { cookie: owner }).then(result => result.json());
      assert.notEqual(state.status, 'failed', state.error);
      return state.status === 'completed';
    }, 'desktop Notebook did not finish');
    const snapshot = await request(project, { cookie: owner }).then(result => result.json());
    const saved = snapshot.files.find(file => file.name === selected.name);
    assert.notEqual(saved.id, selected.id);
    const rendered = await request(project + '/files/' + saved.id, { cookie: owner }).then(result => result.json());
    assert.deepEqual(rendered.cells[0], notebook.cells[0]);
    assert.match(JSON.stringify(rendered.cells[1].outputs), /notebook rows 3/);
    assert.equal(await request(project + '/files/' + selected.id, { cookie: owner }).then(result => result.text()), bytes);
    assert.equal((await request(execute, { cookie: owner, data: { desktopDevice: device } })).status, 409);
  });
  const remove = cookie => request(devices + '/' + device, { method: 'DELETE', cookie });
  assert.equal((await remove(editor)).status, 404);
  assert.equal((await list(owner))[0].online, true);
  assert.equal((await remove(owner)).status, 200);
  assert.equal((await list(owner))[0].online, false);
  const stopped = await shell;
  assert.equal(stopped.status, 1);
  assert.match(stopped.error, /已撤销/);
  assert.equal((await worker(['run', keyFile])).status, 1);
});
