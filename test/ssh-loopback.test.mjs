import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import ssh from 'ssh2';
import { WebSocket } from 'ws';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { createCompute } from '../src/compute/compute.mjs';
import { createWorkbench } from '../server.mjs';

function installedOpenSsh() {
  const version = spawnSync('ssh', ['-V'], { windowsHide: true, encoding: 'utf8', timeout: 3000 });
  return version.status === 0 && /OpenSSH/.test(version.stdout + version.stderr);
}

test('system OpenSSH crosses a verified loopback peer and delivers the workbench command and bytes',
  { timeout: 60_000, skip: !installedOpenSsh() }, async t => {
    const root = await realpath(tmpdir());
    const directory = await mkdtemp(join(root, 'yanlu-ssh-test-'));
    const connections = new Set();
    let server;
    let browser;
    let app;
    t.after(async () => {
      await browser?.close();
      await app?.close();
      for (const connection of connections) connection.end();
      if (server?.address()) await new Promise(resolve => server.close(resolve));
      const path = await realpath(directory);
      if (dirname(path) === root && basename(path).startsWith('yanlu-ssh-test-')) await rm(path, { recursive: true, force: true });
    });
    async function generateKey(name) {
      const path = join(directory, name);
      const generated = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'workbench loopback fixture', '-f', path],
        { windowsHide: true, encoding: 'utf8', timeout: 5_000 });
      assert.equal(generated.status, 0, generated.stderr || generated.error?.message);
      return { path, public: await readFile(path + '.pub', 'utf8') };
    }
    const host = await generateKey('host');
    const credential = await generateKey('identity');
    const unknown = await generateKey('wrong-host');
    const accepted = ssh.utils.parseKey(credential.public);
    const requestLines = [];
    const terminalSizes = [];
    let terminalShells = 0;
    let received;
    let authenticated = 0;
    let fixtureError;
    let gpuOutput = '3, NVIDIA A100 80GB, 555.01, 81920, N/A, [Not Supported]\r\n0,"NVIDIA, fixture",555.01, 24576, 7000, 83\r\n';
    const attempts = [];
    const longJob = Promise.withResolvers();
    const managedJob = Promise.withResolvers();
    server = new ssh.Server({ hostKeys: [await readFile(host.path)] }, connection => {
      connections.add(connection);
      connection.on('close', () => connections.delete(connection));
      connection.on('error', error => attempts.push(error.message));
      connection.on('authentication', context => {
        attempts.push(context.method);
        if (context.username !== 'workbench-fixture' || context.method !== 'publickey' ||
          context.key.algo !== accepted.type || !context.key.data.equals(accepted.getPublicSSH()) ||
          (context.signature && accepted.verify(context.blob, context.signature, context.hashAlgo) !== true)) {
          return context.reject(['publickey']);
        }
        context.accept();
      });
      connection.on('ready', () => {
        authenticated++;
        connection.on('session', accept => {
          const session = accept();
          const size = (allow, _reject, info) => {
            terminalSizes.push({ cols: info.cols, rows: info.rows });
            allow?.();
          };
          session.on('pty', size);
          session.on('window-change', size);
          session.on('shell', allow => {
            const channel = allow();
            terminalShells++;
            let input = '';
            channel.write('SSH_ROUTE_OPEN\r\n');
            channel.on('data', data => {
              input += data.toString();
              if (input.includes('ping-remote') && /[\r\n]/.test(input)) {
                input = '';
                channel.write('SSH_ROUTE_REPLY\r\n');
              }
              if (input.includes('exit') && /[\r\n]/.test(input)) {
                channel.exit(0);
                channel.end();
              }
            });
          });
          session.on('exec', (allow, reject, { command }) => {
            const gpu = command === "'nvidia-smi' '--query-gpu=index,name,driver_version,memory.total,memory.used,utilization.gpu' '--format=csv,noheader,nounits'";
            if (!gpu && !/^'docker' '(?:version|image|run|rm)' /.test(command)) return reject();
            const stream = allow();
            const parts = [];
            requestLines.push(command);
            stream.on('data', data => parts.push(data));
            stream.on('end', () => {
              try {
                let stdout = 'fixture-engine\n';
                if (gpu) {
                  if (gpuOutput === null) {
                    stream.stderr.write('nvidia-smi not present');
                    stream.exit(127);
                    stream.end();
                    return;
                  }
                  stdout = gpuOutput;
                }
                if (command.startsWith("'docker' 'image'")) stdout = 'sha256:synthetic-fixture\n';
                if (command.startsWith("'docker' 'run'")) {
                  received = JSON.parse(Buffer.concat(parts).toString('utf8'));
                  if (received.source === 'print("Wait for stop")') {
                    longJob.resolve(command);
                    return;
                  }
                  if (received.source === 'print("Wait for managed removal")') {
                    stream.write('{"event":"pro');
                    stream.write('gress","stdout":"运行阶段 ✓\\n"}\n');
                    assert.equal(received.checkpoints, true);
                    stream.write(JSON.stringify({ event: 'checkpoint', files: [{ name: '阶段文件.txt',
                      data: Buffer.from('checkpoint sample one').toString('base64'),
                    }] }) + '\n');
                    managedJob.resolve(command);
                    return;
                  }
                  stdout = JSON.stringify({ status: 0, stdout: 'verified SSH round trip', stderr: '',
                    assets: [{ name: 'output.txt', data: received.files[0].data }] });
                }
                stream.write(stdout);
                stream.exit(0);
              } catch (error) {
                fixtureError = error;
                stream.exit(1);
              }
              stream.end();
            });
          });
        });
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    const identity = credential.path;
    const knownHosts = join(directory, 'known_hosts');
    const global = join(directory, 'other_hosts');
    const config = join(directory, 'ssh_config');
    const asSetting = path => '"' + path.replaceAll('\\', '/') + '"';
    if (process.platform === 'win32') {
      const account = spawnSync('powershell.exe', ['-NoProfile', '-Command', '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],
        { windowsHide: true, encoding: 'utf8' });
      assert.equal(account.status, 0, account.stderr);
      const sid = account.stdout.trim();
      assert.match(sid, /^S-1-[0-9-]+$/);
      const acl = spawnSync('icacls.exe', [identity, '/inheritance:r', '/grant:r', `*${sid}:(F)`], { windowsHide: true, encoding: 'utf8' });
      assert.equal(acl.status, 0, acl.stderr);
    }
    await writeFile(global, '', { flag: 'wx' });
    await writeFile(config, [
      'Host fixture-lab', '  HostName 127.0.0.1', '  Port ' + port, '  User workbench-fixture', '  IdentitiesOnly yes',
      '  IdentityAgent none', '  IdentityFile ' + asSetting(identity), '  UserKnownHostsFile ' + asSetting(knownHosts),
      '  GlobalKnownHostsFile ' + asSetting(global), '  PasswordAuthentication no',
    ].join('\n') + '\n');
    const remember = async key => writeFile(knownHosts, `[127.0.0.1]:${port} ${key.public.trim()}\n`);
    const compute = createCompute({ YANLU_SSH_CONFIG: config, YANLU_SSH_HOSTS: '[{"alias":"fixture-lab","name":"SSH fixture"}]' });
    await remember(unknown);
    assert.equal((await compute.status('ssh-fixture-lab')).ready, false);
    assert.equal(authenticated, 0);
    await remember(host);
    const state = await compute.status('ssh-fixture-lab');
    assert.ok(state.ready, JSON.stringify({ state, authenticated, attempts, commands: requestLines.length, fixtureError: fixtureError?.message }));
    assert.deepEqual(state, { ready: true, engine: 'fixture-engine', image: 'sha256:synthetic-fixture', gpu: false });
    const source = 'print("Fixture")';
    const bytes = Buffer.from([0, 127, 128, 255]);
    const result = await compute.run('ssh-fixture-lab', source, [{ name: 'sample.bin', data: bytes }]);
    assert.equal(fixtureError, undefined);
    assert.equal(result.stdout, 'verified SSH round trip');
    assert.deepEqual(result.files, [{ name: 'output.txt', data: bytes }]);
    assert.equal(received.source, source);
    assert.equal(authenticated, 3);
    assert.equal(requestLines.length, 3);
    assert.match(requestLines[2], /'--network=none'/);
    assert.match(requestLines[2], /'--pull=never'/);
    const controller = new AbortController();
    const pending = compute.run('ssh-fixture-lab', 'print("Wait for stop")', [], { signal: controller.signal });
    const aborted = assert.rejects(pending, error => error.name === 'AbortError');
    const command = await longJob.promise;
    const jobName = /'--name' '(yanlu-job-[a-f0-9-]+)'/.exec(command)?.[1];
    assert.ok(jobName);
    controller.abort();
    await aborted;
    assert.equal(requestLines.at(-1), `'docker' 'rm' '-f' '${jobName}'`);
    const env = { YANLU_SSH_CONFIG: config, YANLU_SSH_HOSTS: '[{"alias":"fixture-lab","name":"GPU fixture","gpu":true}]' };
    const fleet = createCompute(env);
    const before = requestLines.length;
    const results = await Promise.all([fleet.status('ssh-fixture-lab'), fleet.status('ssh-fixture-lab')]);
    assert.deepEqual(results[0], results[1]);
    assert.equal(requestLines.length, before + 3);
    assert.deepEqual(results[0].gpuProbe, { status: 'ready', devices: [
      { index: 0, name: 'NVIDIA, fixture', driver: '555.01', totalMiB: 24576, usedMiB: 7000, utilization: 83 },
      { index: 3, name: 'NVIDIA A100 80GB', driver: '555.01', totalMiB: 81920, usedMiB: null, utilization: null },
    ] });
    gpuOutput = '';
    assert.deepEqual((await fleet.status('ssh-fixture-lab')).gpuProbe, { status: 'empty', devices: [] });
    gpuOutput = 'corrupt response';
    assert.deepEqual((await fleet.status('ssh-fixture-lab')).gpuProbe, { status: 'unavailable', devices: [] });
    gpuOutput = null;
    const unavailable = await fleet.status('ssh-fixture-lab');
    assert.equal(unavailable.ready, true);
    assert.deepEqual(unavailable.gpuProbe, { status: 'unavailable', devices: [] });
    const executablePath = installedChromium(process.env);
    if (!executablePath) return;
    gpuOutput = '0, NVIDIA fixture, 555.01, 24576, 7000, 83\n';
    const appDirectory = join(directory, 'workbench');
    const appEnv = { YANLU_SSH_CONFIG: config, YANLU_SSH_TERMINAL_HOSTS: '["fixture-lab"]' };
    app = createWorkbench({ directory: appDirectory, env: appEnv });
    const origin = await app.listen(0);
    browser = await chromium.launch({ executablePath, chromiumSandbox: true });
    const page = await browser.newPage();
    await page.goto(origin);
    await page.getByRole('button', { name: '计算主机' }).click();
    await page.getByRole('button', { name: '登记 SSH 宿主' }).click();
    await page.getByLabel('SSH 别名').fill('fixture-lab');
    await page.getByLabel('显示名称').fill('GPU fixture');
    await page.getByLabel('允许使用 GPU').check();
    await page.getByRole('button', { name: '保存宿主' }).click();
    const remote = page.locator('article').filter({ has: page.getByRole('heading', { name: 'GPU fixture', exact: true }) });
    await remote.getByRole('button', { name: '检测宿主' }).click();
    await remote.getByText('GPU 0 · NVIDIA fixture · 555.01 · 显存 7000 / 24576 MiB · 使用率 83%', { exact: true }).waitFor();
    const listed = (await fetch(origin + '/api/hosts').then(res => res.json())).find(item => item.managed);
    assert.match(listed.id, /^ssh-[a-f0-9-]{36}$/);
    assert.deepEqual(Object.keys(listed).sort(), ['gpu', 'id', 'image', 'managed', 'name',
      ...(listed.remoteTerminal ? ['remoteTerminal'] : []), 'seconds', 'type']);
    const duplicate = await fetch(origin + '/api/hosts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ alias: 'FIXTURE-LAB' }),
    });
    assert.equal(duplicate.status, 400);
    const job = await fetch(origin + '/api/projects/research/compute', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: listed.id, source: 'print("Wait for managed removal")', checkpoints: true }),
    });
    assert.equal(job.status, 202);
    const active = (await job.json()).id;
    const jobCommand = await managedJob.promise;
    assert.match(jobCommand, /^'docker' 'run'/);
    const runPath = origin + '/api/projects/research/runs/' + active;
    let progress;
    for (let attempt = 0; attempt < 50; attempt++) {
      progress = await fetch(runPath).then(res => res.json());
      if (progress.events.some(event => event.text === '已保存计算检查点')) break;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.equal(progress.status, 'running');
    assert.deepEqual(progress.events.find(event => event.detail?.computeFrame)?.detail.computeFrame, {
      stdout: '运行阶段 ✓\n', stderr: '',
    });
    const [snapshot] = progress.events.find(event => event.text === '已保存计算检查点').detail.files;
    assert.equal(snapshot.folder, '计算检查点/' + active);
    assert.equal(await fetch(origin + '/api/projects/research/files/' + snapshot.id).then(res => res.text()), 'checkpoint sample one');
    assert.equal((await fetch(origin + '/api/hosts/' + listed.id, { method: 'DELETE' })).status, 409);
    assert.equal((await fetch(origin + '/api/projects/research/runs/' + active + '/stop', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })).status, 200);
    await app.close();
    app = createWorkbench({ directory: appDirectory, env: appEnv });
    const reopened = await app.listen(0);
    assert.equal(await fetch(reopened + '/api/projects/research/files/' + snapshot.id).then(res => res.text()), 'checkpoint sample one');
    assert.deepEqual((await fetch(reopened + '/api/hosts').then(res => res.json())).find(item => item.managed), listed);
    await page.goto(reopened);
    await page.getByRole('button', { name: '计算主机' }).click();
    if (listed.remoteTerminal) {
      const ticketUrl = reopened + '/api/projects/research/terminal/ticket';
      const issue = (address, payload = { host: listed.id }) => fetch(ticketUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(address ? { Origin: address } : {}) },
        body: JSON.stringify(payload),
      });
      assert.equal((await issue()).status, 403);
      assert.equal((await issue('https://unrelated.example')).status, 403);
      assert.equal((await issue(reopened, { host: 'local' })).status, 403);
      const granted = await issue(reopened);
      assert.equal(granted.status, 201, await granted.clone().text());
      const socketUrl = reopened.replace('http:', 'ws:') + '/api/projects/research/terminal/remote';
      const used = Promise.withResolvers();
      await page.route('**/terminal/ticket', async route => {
        const response = await route.fetch();
        if (response.ok()) used.resolve((await response.json()).token);
        await route.fulfill({ response });
      });
      await page.setViewportSize({ width: 1300, height: 860 });
      await remote.getByRole('button', { name: '打开 SSH 终端' }).click();
      const screen = '#remote-terminal-screen';
      const shown = text => page.waitForFunction(({ screen, text }) => document.querySelector(screen)?.textContent.includes(text), { screen, text });
      await shown('SSH_ROUTE_OPEN');
      const replay = new WebSocket(socketUrl, ['yanlu-terminal', await used.promise], { origin: reopened });
      assert.match((await once(replay, 'error'))[0].message, /403/);
      const control = page.locator(screen + ' textarea');
      await control.pressSequentially('ping-remote');
      await control.press('Enter');
      await shown('SSH_ROUTE_REPLY');
      assert.equal((await fetch(reopened + '/api/hosts/' + listed.id, { method: 'DELETE' })).status, 409);
      const firstSize = terminalSizes.length;
      await page.setViewportSize({ width: 1000, height: 610 });
      for (let attempt = 0; attempt < 40 && terminalSizes.length === firstSize; attempt++) await new Promise(resolve => setTimeout(resolve, 50));
      assert.ok(terminalSizes.length > firstSize, JSON.stringify(terminalSizes));
      assert.ok(terminalSizes.some(size => size.rows >= 4 && size.cols >= 12));
      const shells = terminalShells;
      await control.pressSequentially('exit');
      await control.press('Enter');
      await page.getByRole('button', { name: '重新连接', exact: true }).click();
      await shown('SSH_ROUTE_OPEN');
      assert.equal(terminalShells, shells + 1);
      await page.getByRole('button', { name: '关闭 SSH 终端', exact: true }).click();
      await page.locator('#remote-terminal-panel').waitFor({ state: 'hidden' });
      for (let attempt = 0; attempt < 40 && connections.size; attempt++) await new Promise(resolve => setTimeout(resolve, 50));
    }
    page.once('dialog', popup => popup.accept());
    await remote.getByRole('button', { name: '移除此宿主' }).click();
    await remote.waitFor({ state: 'detached' });
    assert.ok(!(await fetch(reopened + '/api/hosts').then(res => res.json())).some(item => item.id === listed.id));

    if (listed.remoteTerminal) {
      await app.close();
      const password = 'remote-shell-fixture-password';
      app = createWorkbench({ directory: join(directory, 'hosted-pty'), env: {
        ...appEnv, YANLU_HOSTED: '1', YANLU_ADMIN_USER: 'owner', YANLU_ADMIN_PASSWORD: password,
        YANLU_SSH_HOSTS: '[{"alias":"fixture-lab","name":"Hosted SSH fixture"}]',
      } });
      const hosted = await app.listen(0);
      const call = (path, { input, cookie, method = input ? 'POST' : 'GET' } = {}) => fetch(hosted + path, {
        method, headers: { Origin: hosted, ...(cookie && { Cookie: cookie }), ...(input && { 'Content-Type': 'application/json' }) },
        ...(input && { body: JSON.stringify(input) }),
      });
      const signIn = async username => {
        const response = await call('/api/auth/login', { input: { username, password } });
        assert.equal(response.status, 200);
        return response.headers.get('set-cookie').split(';')[0];
      };
      const owner = await signIn('owner');
      assert.equal((await call('/api/accounts', { cookie: owner, input: { username: 'editor', password } })).status, 201);
      assert.equal((await call('/api/projects/research/members', { cookie: owner,
        input: { username: 'editor', role: 'editor' } })).status, 201);
      const editor = await signIn('editor');
      const input = { host: 'ssh-fixture-lab' };
      const ticketPath = '/api/projects/research/terminal/ticket';
      assert.equal((await call(ticketPath, { cookie: editor, input })).status, 403);
      const ticket = await call(ticketPath, { cookie: owner, input });
      assert.equal(ticket.status, 201);
      const token = (await ticket.json()).token;
      const ws = new WebSocket(hosted.replace('http:', 'ws:') + '/api/projects/research/terminal/remote',
        ['yanlu-terminal', token], { origin: hosted, headers: { Cookie: editor } });
      assert.match((await once(ws, 'error'))[0].message, /403/);

      const hostedPage = await browser.newPage();
      await hostedPage.goto(hosted);
      await hostedPage.locator('#login-user').fill('owner');
      await hostedPage.locator('#login-password').fill(password);
      await hostedPage.getByRole('button', { name: '登录', exact: true }).click();
      await hostedPage.getByRole('button', { name: '计算主机' }).click();
      await hostedPage.getByRole('button', { name: '打开 SSH 终端' }).click();
      await hostedPage.waitForFunction(() => document.querySelector('#remote-terminal-screen')?.textContent.includes('SSH_ROUTE_OPEN'));
      const browserSession = (await hostedPage.context().cookies(hosted)).find(cookie => cookie.name === 'yanlu_session');
      assert.ok(browserSession);
      assert.equal((await call('/api/auth/session', { method: 'DELETE', cookie: browserSession.name + '=' + browserSession.value })).status, 200);
      await hostedPage.getByRole('button', { name: '重新连接', exact: true }).waitFor();
      await hostedPage.reload();
      await hostedPage.locator('#login-user').fill('owner');
      await hostedPage.locator('#login-password').fill(password);
      await hostedPage.getByRole('button', { name: '登录', exact: true }).click();
      await hostedPage.getByRole('button', { name: '计算主机' }).click();
      await hostedPage.getByRole('button', { name: '打开 SSH 终端' }).click();
      await hostedPage.waitForFunction(() => document.querySelector('#remote-terminal-screen')?.textContent.includes('SSH_ROUTE_OPEN'));
      const remoteSession = (await hostedPage.context().cookies(hosted)).find(cookie => cookie.name === 'yanlu_session');
      assert.ok(remoteSession);
      const devices = await call('/api/auth/devices', { cookie: owner }).then(response => response.json());
      assert.equal(devices.total, 2);
      const target = devices.items.find(device => !device.current);
      assert.ok(target);
      assert.equal((await call('/api/auth/devices/' + target.id, { method: 'DELETE', cookie: owner })).status, 200);
      await hostedPage.getByRole('button', { name: '重新连接', exact: true }).waitFor({ timeout: 4000 });
      assert.equal((await call('/api/state', { cookie: remoteSession.name + '=' + remoteSession.value })).status, 401);
      assert.equal((await call('/api/state', { cookie: owner })).status, 200);
      assert.equal((await call('/api/state', { cookie: editor })).status, 200);
    }
  });
