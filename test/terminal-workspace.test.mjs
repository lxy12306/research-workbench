import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { createWorkbench } from '../server.mjs';
import { createNativeTerminal, legacyTerminalDirectory } from '../src/compute/native-terminal.mjs';
import { replaceWindowsFile } from '../src/compute/terminal-workspace.mjs';

let available = false;
if (process.platform === 'win32') {
  try { available = Boolean(createRequire(import.meta.url).resolve('node-pty')); }
  catch { /* Optional Windows component. */ }
}

test('Windows ConPTY enters a long workspace and frees a failed native launch', { skip: !available, timeout: 35_000 }, async t => {
  const temporary = await realpath(tmpdir());
  const fixture = await mkdtemp(join(temporary, 'yanlu-terminal-long-test-'));
  const selected = join(fixture, ...Array.from({ length: 4 }, (_, index) => 'segment-' + index + '-' + 'x'.repeat(58)), '终端目录');
  const nearLimitParent = join(fixture, 'a'.repeat(63), 'b'.repeat(63));
  const nearLimit = join(nearLimitParent, 'c'.repeat(257 - nearLimitParent.length - 1));
  const marker = 'marker from the selected directory';
  let root = join(fixture, '不存在的工作目录');
  let socket;
  const terminal = createNativeTerminal({
    env: { YANLU_TERMINAL: '1' },
    folders: { open: async () => ({ root }) },
    project: id => id === 'research',
  });
  const server = createServer();
  server.on('upgrade', (request, connection, head) => terminal.upgrade(request, connection, head));
  t.after(async () => {
    socket?.terminate();
    await terminal.close();
    await new Promise(resolve => server.close(resolve));
    const path = await realpath(fixture);
    if (dirname(path) === temporary && basename(path).startsWith('yanlu-terminal-long-test-')) {
      await rm(path, { recursive: true, force: true });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const connect = () => new WebSocket(origin.replace('http:', 'ws:') + '/api/projects/research/terminal',
    ['yanlu-terminal', terminal.config().token], { origin });
  const failed = [];
  socket = connect();
  socket.on('message', raw => failed.push(JSON.parse(raw.toString())));
  assert.equal((await once(socket, 'close', { signal: AbortSignal.timeout(7000) }))[0], 1011);
  assert.equal(failed[0]?.type, 'error');
  assert.equal(terminal.isActive('research'), false);

  assert.ok(selected.length >= 260);
  assert.equal(nearLimit.length, 257);
  for (const folder of [nearLimit, selected]) {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'relative-marker.txt'), marker);
    if (await legacyTerminalDirectory(folder) === folder) {
      t.diagnostic('The Windows test volume did not provide a usable short path.');
      continue;
    }
    root = folder;
    socket = connect();
    const reported = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The native terminal did not read the relative file')), 7000);
      const complete = (callback, value) => { clearTimeout(timer); callback(value); };
      socket.once('error', error => complete(reject, error));
      let cwd;
      let output = '';
      socket.on('message', raw => {
        const message = JSON.parse(raw.toString());
        if (message.type === 'error') complete(reject, new Error(message.message));
        if (message.type === 'ready') {
          cwd = message.cwd;
          socket.send(JSON.stringify({ type: 'input', data: 'type relative-marker.txt\r' }));
        }
        if (message.type === 'output') {
          output += message.data;
          if (output.includes(marker)) complete(resolve, cwd);
        }
      });
    });
    assert.equal(reported, folder);
    const stopped = once(socket, 'close', { signal: AbortSignal.timeout(7000) });
    socket.send(JSON.stringify({ type: 'input', data: 'exit /b 0\r' }));
    assert.equal((await stopped)[0], 1000);
  }
});

test('the Windows workspace watches native files without a browser and restores after restart',
  { skip: !available, timeout: 34_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const directory = await mkdtemp(join(temporary, 'yanlu-workspace-test-'));
    let app;
    let origin;
    let competingWrite = false;
    async function start() {
      app = createWorkbench({
        directory, env: { YANLU_TERMINAL: '1' },
        async workspaceReplace(source, target, backup) {
          if (competingWrite) {
            competingWrite = false;
            await writeFile(target, 'editor saved during replacement\n');
          }
          await replaceWindowsFile(source, target, backup);
        },
      });
      origin = await app.listen(0);
    }
    t.after(async () => {
      await app?.close();
      const target = await realpath(directory);
      if (dirname(target) === temporary && basename(target).startsWith('yanlu-workspace-test-')) {
        await rm(target, { recursive: true, force: true });
      }
    });
    await start();
    const base = '/api/projects/research';
    const call = async (path, options = {}) => {
      const response = await fetch(origin + base + path, options);
      assert.ok(response.ok, await response.clone().text());
      return response.json();
    };
    const post = action => call('/workspace', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
    });
    const put = (name, body, folder = '') => call('/files?' + new URLSearchParams({ name, folder }), {
      method: 'POST', body, headers: { 'Content-Type': 'application/octet-stream' },
    });
    const latest = async name => (await call('')).files.find(file => file.name === name);
    const read = async name => {
      const file = await latest(name);
      if (!file) return;
      return (await call('/files/' + file.id + '/text')).text;
    };
    const reaches = async (result, expected) => {
      for (let index = 0; index < 75; index++) {
        if ((await result().catch(() => undefined)) === expected) return;
        await delay(110);
      }
      assert.fail('Expected workspace state not reached');
    };
    await put('sample.csv', 'value\n12\n', 'inputs');
    assert.equal((await call('/workspace')).enabled, false);
    const workspace = await post('enable');
    assert.equal(workspace.enabled, true);
    assert.equal(workspace.downloaded, 1);
    assert.equal(await readFile(join(workspace.path, 'inputs', 'sample.csv'), 'utf8'), 'value\n12\n');
    const separate = await fetch(origin + '/api/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"name":"Separate project"}',
    }).then(response => response.json());
    await symlink(workspace.path, join(directory, 'terminals', separate.id), 'junction');
    const wrongRoot = await fetch(origin + '/api/projects/' + separate.id + '/workspace', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"action":"enable"}',
    });
    assert.equal(wrongRoot.status, 400);
    const output = join(workspace.path, 'summary.txt');
    await writeFile(output, 'mean=12\n');
    await reaches(() => read('summary.txt'), 'mean=12\n');
    await put('sample.csv', 'value\n24\n', 'inputs');
    await reaches(() => readFile(join(workspace.path, 'inputs', 'sample.csv'), 'utf8'), 'value\n24\n');
    await app.close();
    app = null;
    await writeFile(output, 'offline edit\n');
    await start();
    assert.equal((await call('/workspace')).enabled, true);
    await reaches(() => read('summary.txt'), 'offline edit\n');
    assert.equal((await post('disable')).enabled, false);
    competingWrite = true;
    await put('sample.csv', 'value\n36\n', 'inputs');
    assert.equal((await post('enable')).conflictCount, 1);
    assert.equal(await readFile(join(workspace.path, 'inputs', 'sample.csv'), 'utf8'), 'editor saved during replacement\n');
    assert.equal(await read('sample.csv'), 'value\n36\n');
    assert.equal((await post('disable')).enabled, false);
    await writeFile(output, 'disk version\n');
    await put('summary.txt', 'project version\n');
    assert.equal((await post('enable')).conflictCount, 2);
    assert.equal(await read('summary.txt'), 'project version\n');
    assert.equal(await readFile(output, 'utf8'), 'disk version\n');
  });

test('a configured Windows project directory is shared by terminal and background sync without reusing another root’s baseline',
  { skip: !available, timeout: 34_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const fixture = await mkdtemp(join(temporary, 'yanlu-bound-dir-test-'));
    const directory = join(fixture, 'database');
    const local = join(fixture, 'working files');
    const replacement = join(fixture, 'replacement');
    await Promise.all([mkdir(local), mkdir(replacement)]);
    let app;
    let origin;
    let terminal;
    t.after(async () => {
      terminal?.terminate();
      await app?.close();
      const path = await realpath(fixture);
      if (dirname(path) === temporary && basename(path).startsWith('yanlu-bound-dir-test-')) {
        await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
      }
    });
    const env = folders => ({ YANLU_TERMINAL: '1', YANLU_SYNC_DIRECTORIES: JSON.stringify(folders) });
    assert.throws(() => createWorkbench({ directory, env: env({ research: local, second: join(local, 'child') }) }), /不能与数据目录或其它项目目录重叠/);
    assert.throws(() => createWorkbench({ directory, env: env({ research: fixture }) }), /不能与数据目录或其它项目目录重叠/);
    async function start(root) {
      app = createWorkbench({ directory, env: env({ research: root }) });
      origin = await app.listen(0);
    }
    const project = () => origin + '/api/projects/research';
    async function sync(action, expected = 200) {
      const response = await fetch(project() + '/workspace', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
      });
      assert.equal(response.status, expected);
      return response.json();
    }
    await writeFile(join(local, 'shared.txt'), 'first baseline\n');
    await start(local);
    const info = await sync('enable');
    assert.equal(info.path, local);
    assert.equal(info.uploaded, 1);
    const { terminal: config } = await fetch(origin + '/api/state').then(response => response.json());
    terminal = new WebSocket(project().replace('http:', 'ws:') + '/terminal', ['yanlu-terminal', config.token], { origin });
    const reported = await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Terminal did not report its workspace')), 7000);
      terminal.once('error', error => { clearTimeout(deadline); reject(error); });
      terminal.on('message', data => {
        const message = JSON.parse(data.toString());
        if (message.type === 'ready') { clearTimeout(deadline); resolve(message.cwd); }
        if (message.type === 'error') { clearTimeout(deadline); reject(new Error(message.message)); }
      });
    });
    assert.equal(reported, await realpath(local));
    const closed = once(terminal, 'close', { signal: AbortSignal.timeout(7000) });
    terminal.send(JSON.stringify({ type: 'input', data: 'exit /b 0\r' }));
    assert.equal((await closed)[0], 1000);
    terminal = undefined;
    await app.close();
    app = undefined;
    await writeFile(join(replacement, 'shared.txt'), 'independent local copy\n');
    await start(replacement);
    const second = await sync('sync');
    assert.equal(second.path, replacement);
    assert.equal(second.conflictCount, 1);
    assert.equal(await readFile(join(replacement, 'shared.txt'), 'utf8'), 'independent local copy\n');
    const { files } = await fetch(project()).then(response => response.json());
    assert.equal(await fetch(project() + '/files/' + files[0].id).then(response => response.text()), 'first baseline\n');
    await app.close();
    app = undefined;
    const alias = join(fixture, 'alias');
    await symlink(local, alias, 'junction');
    await start(alias);
    assert.match((await sync('enable', 400)).error, /本机目录路径与项目不符/);
  });

test('the local directory picker binds terminal and sync, checks overlap and preserves the chosen root across restart',
  { skip: !available, timeout: 34_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const fixture = await mkdtemp(join(temporary, 'yanlu-picked-dir-test-'));
    const directory = join(fixture, 'data');
    const selected = join(fixture, '论文资料');
    const configured = join(fixture, 'fixed');
    const nested = join(selected, 'chapter');
    await Promise.all([mkdir(nested, { recursive: true }), mkdir(configured)]);
    let app;
    let terminal;
    let origin;
    let token;
    let choose = () => null;
    let calls = 0;
    const revealed = [];
    t.after(async () => {
      terminal?.terminate();
      await app?.close();
      const path = await realpath(fixture);
      if (dirname(path) === temporary && basename(path).startsWith('yanlu-picked-dir-test-')) {
        await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
      }
    });
    async function start(overrides = {}) {
      app = createWorkbench({ directory, env: { YANLU_TERMINAL: '1', ...overrides },
        workspacePicker(signal) { calls++; return choose(signal); },
        workspaceReveal(target, select) { revealed.push({ target, select }); } });
      origin = await app.listen(0);
      token = (await fetch(origin + '/api/state').then(response => response.json())).terminal.token;
    }
    async function call(path, body, status = 200, requestOrigin = origin) {
      const response = await fetch(origin + '/api/projects' + path, body ? {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(requestOrigin && { Origin: requestOrigin }) },
        body: JSON.stringify(body),
      } : {});
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result;
    }
    const workspace = '/research/workspace';
    await start();
    await call(workspace, { action: 'pick' }, 403);
    await call(workspace, { action: 'pick', token }, 403, null);
    await call(workspace, { action: 'pick', token }, 403, 'http://unrelated.test');
    assert.equal(calls, 0);
    const canceled = await call(workspace, { action: 'pick', token, path: selected });
    assert.equal(canceled.canceled, true);
    assert.equal(canceled.source, 'managed');
    choose = () => directory;
    assert.match((await call(workspace, { action: 'pick', token }, 400)).error, /不能与数据目录/);
    choose = () => selected;
    assert.deepEqual(await call(workspace, { action: 'pick', token }), { enabled: false, path: selected, source: 'selected' });
    const { id } = await call('', { name: 'Second project' }, 201);
    choose = () => nested;
    assert.match((await call('/' + id + '/workspace', { action: 'pick', token }, 400)).error, /其它项目目录/);

    await app.close();
    app = undefined;
    await start();
    assert.equal((await call(workspace)).path, selected);
    terminal = new WebSocket(origin.replace('http:', 'ws:') + '/api/projects/research/terminal', ['yanlu-terminal', token], { origin });
    const reported = await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Terminal did not report the selected directory')), 7000);
      terminal.once('error', error => { clearTimeout(deadline); reject(error); });
      terminal.on('message', data => {
        const message = JSON.parse(data.toString());
        if (message.type === 'ready') { clearTimeout(deadline); resolve(message.cwd); }
        if (message.type === 'error') { clearTimeout(deadline); reject(new Error(message.message)); }
      });
    });
    assert.equal(reported, selected);
    await call(workspace, { action: 'reset', token }, 409);
    const ended = once(terminal, 'close', { signal: AbortSignal.timeout(7000) });
    terminal.send(JSON.stringify({ type: 'input', data: 'exit /b 0\r' }));
    assert.equal((await ended)[0], 1000);
    terminal = undefined;

    await writeFile(join(selected, 'notes.txt'), 'keep this file');
    assert.equal((await call(workspace, { action: 'enable' })).uploaded, 1);
    const { files } = await call('/research');
    const saved = files.find(file => file.name === 'notes.txt');
    await call(workspace, { action: 'reveal' }, 403);
    await call('/' + id + '/workspace', { action: 'reveal', token, file: saved.id }, 404);
    await call(workspace, { action: 'reveal', token });
    await call(workspace, { action: 'reveal', token, file: saved.id });
    assert.deepEqual(revealed, [{ target: selected, select: false }, { target: join(selected, 'notes.txt'), select: true }]);
    await call(workspace, { action: 'reset', token }, 409);
    await call(workspace, { action: 'disable' });
    await writeFile(join(selected, 'notes.txt'), 'unsynchronized version');
    await call(workspace, { action: 'reveal', token, file: saved.id }, 409);
    await writeFile(join(selected, 'notes.txt'), 'keep this file');
    const linked = await fetch(origin + '/api/projects/research/files?name=notes.txt&folder=alias', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: 'same bytes outside the project root',
    });
    assert.equal(linked.status, 201);
    await writeFile(join(configured, 'notes.txt'), 'same bytes outside the project root');
    await symlink(configured, join(selected, 'alias'), 'junction');
    await call(workspace, { action: 'reveal', token, file: (await linked.json()).id }, 409);
    assert.equal(revealed.length, 2);
    let release;
    let opened;
    const opening = new Promise(resolve => { opened = resolve; });
    choose = () => new Promise(resolve => { release = resolve; opened(); });
    const pending = call(workspace, { action: 'pick', token }, 409);
    await opening;
    await call('/' + id + '/workspace', { action: 'pick', token }, 409);
    await call(workspace, { action: 'enable' });
    release(configured);
    await pending;
    assert.equal((await call(workspace)).path, selected);
    await call(workspace, { action: 'disable' });
    assert.equal((await call(workspace, { action: 'reset', token })).source, 'managed');
    assert.equal(await readFile(join(selected, 'notes.txt'), 'utf8'), 'keep this file');

    await app.close();
    app = undefined;
    await start({ YANLU_SYNC_DIRECTORIES: JSON.stringify({ research: configured }) });
    assert.equal((await call(workspace)).source, 'configured');
    await call(workspace, { action: 'pick', token }, 409);
  });
