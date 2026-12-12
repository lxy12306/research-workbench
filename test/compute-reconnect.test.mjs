import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { ComputeCommandNotDispatched } from '../src/compute/compute.mjs';
import { createWorkbench } from '../server.mjs';

const project = '/api/projects/research';
const apiRun = id => project + '/runs/' + id;
const snapshot = (data, name = 'result.txt') => ({ name, data: Buffer.from(data).toString('base64') });
const output = frame => Buffer.from(JSON.stringify(frame) + '\n');
const initial = [
  { event: 'progress', stdout: 'initial marker\n' },
  { event: 'checkpoint', files: [snapshot('before interruption')] },
];
const finished = [
  { event: 'checkpoint', files: [snapshot('after interruption')] },
  { status: 0, stdout: 'completed on the existing container', stderr: '', assets: [snapshot('final output')] },
];

async function until(read, ready) {
  let value;
  for (let attempt = 0; attempt < 100; attempt++) {
    value = await read();
    if (ready(value)) return value;
    await delay(30);
  }
  assert.fail(JSON.stringify(value));
}

test('direct container jobs reconnect once and wait for the original daemon to acknowledge cancellation', { timeout: 30_000 }, async t => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-compute-reconnect-'));
  const containers = new Map();
  const daemon = randomUUID();
  const replacement = randomUUID();
  let currentDaemon = daemon;
  let available = true;
  let latestStartLost = false;
  let starts = 0;
  let reconnects = 0;
  const computeTransport = async (_host, [command, ...args], options) => {
    if (!available) throw new Error('fixture engine offline');
    if (command === 'info') return currentDaemon;
    if (command === 'ps') {
      const run = args.find(arg => arg.startsWith('label=')).split('=').at(-1);
      return [...containers].find(([, job]) => job.run === run)?.[0] ?? '';
    }
    if (command === 'create') {
      const run = args[args.indexOf('--label') + 1].split('=').at(-1);
      const id = (run.replaceAll('-', '') + '0'.repeat(32));
      assert.equal(containers.has(id), false);
      containers.set(id, { run, status: 'created' });
      return id;
    }
    const id = args.at(-1);
    const job = containers.get(id);
    assert.ok(job, 'all commands after creation use the original full container ID');
    if (command === 'start') {
      starts++;
      assert.equal(job.status, 'created');
      const input = JSON.parse(options.input);
      assert.equal(input.checkpoints, true);
      if (input.source === 'print("known undelivered")' && !latestStartLost) {
        latestStartLost = true;
        throw new ComputeCommandNotDispatched('SSH connection was refused before command delivery');
      }
      if (input.source === 'print("unknown delivery")') throw new Error('connection lost without a delivery status');
      job.status = 'running';
      for (const frame of initial) options.onStdout(output(frame));
      return delay(60_000, null, { signal: options.signal });
    }
    if (command === 'inspect') return JSON.stringify({ Status: job.status, ExitCode: 0 });
    if (command === 'logs') {
      reconnects++;
      assert.equal(job.status, 'running');
      job.status = 'exited';
      const bytes = Buffer.concat([...initial, ...finished].map(output));
      options.onStdout(bytes.subarray(0, 31));
      options.onStdout(bytes.subarray(31));
      return bytes.toString('utf8');
    }
    if (command === 'rm') {
      containers.delete(id);
      return id;
    }
    assert.fail('Unexpected Docker command ' + command);
  };
  let app;
  let base;
  t.after(async () => {
    await app?.close();
    const resolved = await realpath(directory);
    if (dirname(resolved) === temp && basename(resolved).startsWith('yanlu-compute-reconnect-')) {
      await rm(resolved, { recursive: true, force: true });
    }
  });
  async function open() {
    app = createWorkbench({ directory, computeTransport, env: { YANLU_COMPUTE: '1', YANLU_COMPUTE_RECOVERY: '1' } });
    base = await app.listen(0);
  }
  async function call(path, input, expected = 200) {
    const response = await fetch(base + path, input === undefined ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  }
  async function read(file) {
    const response = await fetch(base + project + '/files/' + file.id);
    assert.equal(response.status, 200);
    return response.text();
  }
  const snapshots = run => run.events.filter(event => event.text === '已保存计算检查点').flatMap(event => event.detail.files);
  await open();
  const { id } = await call(project + '/compute', { host: 'local', source: 'print(17)', checkpoints: true }, 202);
  const before = await until(() => call(apiRun(id)), run => snapshots(run).length === 1);
  assert.equal(before.status, 'running');
  assert.equal(starts, 1);
  const [job] = containers.values();
  await app.close();
  assert.equal(job.status, 'running');
  await open();
  const done = await until(() => call(apiRun(id)), run => run.status === 'completed');
  assert.equal(starts, 1);
  assert.equal(reconnects, 1);
  assert.match(done.answer, /completed on the existing container/);
  assert.equal(done.events.filter(event => event.detail?.computeFrame?.stdout?.includes('initial marker')).length, 1);
  assert.equal(snapshots(done)[0].id, snapshots(before)[0].id);
  assert.deepEqual(await Promise.all(snapshots(done).map(read)), ['before interruption', 'after interruption']);
  const result = done.events.find(event => event.detail?.outputs).detail.files.find(file => file.name === 'result.txt');
  assert.equal(await read(result), 'final output');

  const cancel = await call(project + '/compute', { host: 'local', source: 'print(23)', checkpoints: true }, 202);
  await until(() => call(apiRun(cancel.id)), run => snapshots(run).length === 1);
  available = false;
  assert.deepEqual(await call(apiRun(cancel.id) + '/stop', {}, 202), { ok: true, pending: true });
  const pending = await call(apiRun(cancel.id));
  assert.equal(pending.status, 'waiting');
  assert.equal(pending.computeStopPending, true);
  assert.match(pending.error, /等待原宿主确认/);
  await app.close();
  available = true;
  currentDaemon = replacement;
  await open();
  await until(() => call(apiRun(cancel.id)), run => run.computeStopPending && run.error.includes('等待原宿主确认'));
  assert.ok([...containers.values()].some(job => job.run === cancel.id));
  currentDaemon = daemon;
  assert.deepEqual(await call(apiRun(cancel.id) + '/stop', {}), { ok: true, pending: false });
  await until(() => call(apiRun(cancel.id)), run => run.status === 'stopped');
  assert.equal(starts, 2);
  assert.equal(reconnects, 1);
  const retriable = await call(project + '/compute', {
    host: 'local', source: 'print("known undelivered")', checkpoints: true,
  }, 202);
  await until(() => call(apiRun(retriable.id)), run => run.status === 'waiting' && run.error.includes('尚未送达'));
  const [target] = [...containers].filter(([, job]) => job.run === retriable.id);
  assert.equal(target[1].status, 'created');
  await call(apiRun(retriable.id) + '/resume', {}, 202);
  await until(() => call(apiRun(retriable.id)), run => snapshots(run).length === 1);
  assert.equal(containers.get(target[0]).status, 'running');
  assert.equal(starts, 4);
  await call(apiRun(retriable.id) + '/stop', {});

  const uncertain = await call(project + '/compute', {
    host: 'local', source: 'print("unknown delivery")', checkpoints: true,
  }, 202);
  await until(() => call(apiRun(uncertain.id)), run => run.status === 'waiting' && run.error.includes('尚未确认'));
  await call(apiRun(uncertain.id) + '/resume', {}, 202);
  await until(() => call(apiRun(uncertain.id)), run => run.status === 'waiting' && run.error.includes('尚未确认'));
  currentDaemon = replacement;
  const sameIdInSnapshot = [...containers.values()].find(job => job.run === uncertain.id);
  sameIdInSnapshot.status = 'running';
  await call(apiRun(uncertain.id) + '/resume', {}, 202);
  await until(() => call(apiRun(uncertain.id)), run => run.status === 'waiting' && run.error.includes('原 Docker 宿主'));
  assert.equal(reconnects, 1);
  currentDaemon = daemon;
  assert.equal(starts, 5);
  await call(apiRun(uncertain.id) + '/stop', {});
});
