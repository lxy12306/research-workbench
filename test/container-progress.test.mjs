import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { createCompute } from '../src/compute/compute.mjs';

const python = spawnSync('python', ['--version'], { windowsHide: true, encoding: 'utf8', timeout: 3000 }).status === 0;

test('the Python container runner reports bounded Unicode progress before the final job result',
  { timeout: 25_000, skip: !python }, async t => {
    const root = await realpath(tmpdir());
    const temporary = await mkdtemp(join(root, 'yanlu-compute-progress-'));
    t.after(async () => {
      const path = await realpath(temporary);
      if (dirname(path) === root && basename(path).startsWith('yanlu-compute-progress-')) await rm(path, { recursive: true, force: true });
    });
    let sequence = 0;
    const tool = createCompute({ YANLU_COMPUTE: '1' }, async (_host, args, options) => {
      if (args[0] === 'rm') return '';
      const payload = /b64decode\("([A-Za-z0-9+/=]+)"\)/.exec(args.at(-1))?.[1];
      assert.ok(payload);
      const data = JSON.parse(options.input);
      const work = await mkdtemp(join(temporary, 'work-' + ++sequence + '-'));
      const script = Buffer.from(payload, 'base64').toString().replace('pathlib.Path("/work")', 'pathlib.Path(' + JSON.stringify(work) + ')');
      const child = spawn('python', ['-I', '-c', script], { windowsHide: true, signal: AbortSignal.timeout(12_000) });
      const result = [];
      const errors = [];
      child.stdout.on('data', bytes => {
        result.push(bytes);
        for (let position = 0; position < bytes.length; position += 29) options.onStdout?.(bytes.subarray(position, position + 29));
      });
      child.stderr.on('data', bytes => errors.push(bytes));
      child.stdin.end(JSON.stringify({ ...data, seconds: sequence === 1 || data.checkpoints ? 8 : 1 }));
      const [status] = await once(child, 'close');
      assert.equal(status, 0, Buffer.concat(errors).toString());
      const raw = Buffer.concat(result);
      assert.ok(raw.length < 650_000);
      return raw.toString();
    });
    const first = Promise.withResolvers();
    const frames = [];
    let finished = false;
    const job = tool.run('local', String.raw`import sys, time
sys.stdout.buffer.write(b"first sample\n\xf0\x9f")
sys.stdout.buffer.flush()
time.sleep(0.6)
sys.stderr.buffer.write(b"warning after phase one\n")
sys.stdout.buffer.write(b"\x9a\x80\n")
sys.stdout.buffer.flush()
time.sleep(0.6)
sys.stdout.write("x" * 2000000)
from pathlib import Path
Path("results/output.txt").write_text("retained", encoding="utf-8")`, [], {
      onProgress: frame => { frames.push(frame); first.resolve(frame); },
    }).then(result => { finished = true; return result; });
    assert.match((await Promise.race([first.promise, job.then(() => ({ stdout: 'job has already ended' }))])).stdout, /first sample/);
    assert.equal(finished, false);
    const result = await job;
    assert.equal(result.status, 0);
    assert.equal(result.stdout.length, 100_000);
    assert.match(result.stdout.slice(0, 50), /^first sample\n🚀\n/);
    assert.equal(result.stderr, 'warning after phase one\n');
    assert.deepEqual(result.files, [{ name: 'output.txt', data: Buffer.from('retained') }]);
    assert.match(frames.map(frame => frame.stdout).join('').slice(0, 50), /^first sample\n🚀\n/);
    assert.doesNotMatch(frames.map(frame => frame.stdout).join(''), /�/);
    assert.equal(frames.map(frame => frame.stderr).join(''), 'warning after phase one\n');

    const timed = await tool.run('local', 'import time\nprint("before timeout")\ntime.sleep(15)', []);
    assert.equal(timed.status, 124);
    assert.match(timed.stdout, /before timeout/);
    assert.match(timed.stderr, /Execution time limit reached/);

    const boundary = await tool.run('local', String.raw`import sys
data = b"\xe4\xb8\xad" * 39999 + b"\xf0\x9f\x9a\x80"
sys.stdout.buffer.write(data)
sys.stderr.buffer.write(data)`, []);
    assert.equal(boundary.stdout.length, 39999);
    assert.equal(boundary.stderr.length, 39999);
    assert.equal(boundary.stdout.at(-1), '中');
    assert.equal(boundary.stderr.at(-1), '中');

    const previousTransport = createCompute({ YANLU_COMPUTE: '1' }, async () =>
      JSON.stringify({ status: 0, stdout: 'x'.repeat(99999) + '🚀', stderr: 'x'.repeat(99999) + '🚀', assets: [] }));
    const previous = await previousTransport.run('local', 'print("old transport")', []);
    assert.equal(previous.stdout.length, 99999);
    assert.equal(previous.stderr.length, 99999);
    assert.ok(previous.stdout.isWellFormed() && previous.stderr.isWellFormed());

    const snapshots = [];
    const checkpoint = tool.run('local', `from pathlib import Path
import time
target = Path("results/stage.txt")
target.write_bytes(b"first snapshot")
time.sleep(1.7)
target.write_bytes(b"second snapshot")
time.sleep(1.7)
target.write_bytes(b"second snapshot")
time.sleep(1.4)`, [], {
      checkpoints: true,
      onProgress: frame => { if (frame.checkpointFiles) snapshots.push(...frame.checkpointFiles); },
    });
    const complete = await checkpoint;
    assert.deepEqual(snapshots, [
      { name: 'stage.txt', data: Buffer.from('first snapshot') },
      { name: 'stage.txt', data: Buffer.from('second snapshot') },
    ]);
    assert.deepEqual(complete.files, [{ name: 'stage.txt', data: Buffer.from('second snapshot') }]);
  });
