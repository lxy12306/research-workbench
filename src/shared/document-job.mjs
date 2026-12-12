import { Worker } from 'node:worker_threads';

export function documentJob(script, bytes, workerOptions, { timeout, memory, signal, label }) {
  signal?.throwIfAborted();
  const data = new Uint8Array(bytes);
  return new Promise((resolve, reject) => {
    const worker = new Worker(script, {
      workerData: { ...workerOptions, data }, transferList: [data.buffer],
      resourceLimits: { maxOldGenerationSizeMb: memory }, execArgv: [], env: {}, stdout: true, stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.resume();
    let settled = false;
    let replied = false;
    let result;
    let failure;
    let terminating = false;
    const stop = () => {
      failure ??= signal.reason;
      if (!replied) terminate();
    };
    const deadline = setTimeout(() => {
      failure ??= new Error(label + '超时。');
      terminate();
    }, timeout);

    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener('abort', stop);
      if (error) reject(error);
      else resolve(result);
    }

    function terminate() {
      if (settled || terminating) return;
      terminating = true;
      void worker.terminate().catch(() => finish(failure ?? new Error(label + '无法关闭。')));
    }

    signal?.addEventListener('abort', stop, { once: true });
    worker.once('error', () => { failure ??= new Error(label + '无法完成。'); });
    worker.once('message', value => { replied = true; result = value; });
    worker.once('exit', code => {
      // A response can arrive while native libraries are still releasing worker resources.
      const error = result?.error ? new Error(result.error) : null;
      finish(failure ?? error ?? (replied && code === 0 ? null : new Error(label + '过程未返回结果。')));
    });
  });
}
