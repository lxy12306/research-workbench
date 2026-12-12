import { loadPyodide } from './pyodide.mjs';

let runtime;
self.onmessage = async ({ data: job }) => {
  try {
    runtime ??= loadPyodide({ indexURL: self.location.origin + '/' }).then(python => {
      python.FS.mkdirTree('/work/data');
      python.FS.mkdirTree('/work/results');
      return python;
    });
    const python = await runtime;
    let stdout = '';
    let stderr = '';
    python.setStdout({ batched: text => { if (stdout.length < 100_000) stdout += text.slice(0, 100_000 - stdout.length) + '\n'; } });
    python.setStderr({ batched: text => { if (stderr.length < 100_000) stderr += text.slice(0, 100_000 - stderr.length) + '\n'; } });
    const fs = python.FS;
    fs.chdir('/work');
    for (const file of job.files) fs.writeFile('/work/data/' + file.name, Uint8Array.fromBase64(file.data));
    let status = 0;
    try {
      const result = await python.runPythonAsync(job.source);
      if (job.interactive && result !== undefined) stdout = (stdout + String(result) + '\n').slice(0, 100_000);
      result?.destroy?.();
    } catch (error) {
      status = 1;
      stderr = (stderr + error.message).slice(0, 100_000);
    }
    const files = [];
    let bytes = 0;
    for (const name of fs.readdir('/work/results').sort()) {
      if (files.length >= 18) break;
      if (!name || name.length > 160 || /^[. ]+$/.test(name) || /[\\/:*?"<>|\u0000-\u001f]/u.test(name)) continue;
      const path = '/work/results/' + name;
      const item = fs.lstat(path);
      if (!fs.isFile(item.mode) || bytes + item.size > 6 * 1024 * 1024) continue;
      files.push({ name, data: fs.readFile(path).toBase64() });
      bytes += item.size;
    }
    self.postMessage({ status, stdout, stderr, files });
  } catch (error) {
    self.postMessage({ error: String(error.message).slice(0, 2400) });
  }
};
