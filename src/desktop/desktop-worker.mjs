import { createPrivateKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { open, readFile, unlink } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { protectModelKey, unprotectModelKey } from '../models/model-credentials.mjs';
import { deviceProofMessage } from './desktop-device-identity.mjs';
import { desktopCsvSummary } from './desktop-csv.mjs';
import { desktopPythonCapability, desktopPythonInput, encodeDesktopPythonResult } from './desktop-python.mjs';
import { desktopSyncCapability, desktopSyncFrameLimit } from './desktop-sync-protocol.mjs';
import { configureDeviceWorkspace, followDeviceWorkspace } from './desktop-workspace-sync.mjs';
import { createEmbeddedCompute } from '../compute/embedded-compute.mjs';
import { desktopWorkerPath, desktopWorkerProtocol } from './desktop-worker-links.mjs';

function hostedOrigin(value) {
  const url = new URL(value);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) ||
      url.origin !== value || url.username || url.password) throw new Error('桌面设备只连接显式 HTTPS 源或本机回环 HTTP 源。');
  return url;
}

export async function pairDesktopWorker(file, address, name, code) {
  const origin = hostedOrigin(address).origin;
  if (!/^[A-Za-z0-9_-]{24}$/.test(code)) throw new Error('设备配对码无效。');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const raw = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url');
  const windows = process.platform === 'win32';
  let protectedKey = raw;
  if (windows) {
    try { protectedKey = await protectModelKey(raw); }
    catch { throw new Error('Windows 无法保存桌面设备凭据。'); }
  }
  const handle = await open(file, 'wx', 0o600);
  let enrolled = false;
  try {
    const response = await fetch(origin + '/api/desktop-devices/claim', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, name, publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') }),
    });
    const device = await response.json();
    if (!response.ok || typeof device?.id !== 'string' || !/^[a-f0-9-]{36}$/.test(device.id)) {
      throw new Error(response.ok ? '服务器没有返回有效设备标识。' : device.error || '设备配对失败。');
    }
    await handle.writeFile(JSON.stringify({ origin, id: device.id, protection: windows ? 'dpapi' : 'file', privateKey: protectedKey }));
    await handle.sync();
    enrolled = true;
    return device;
  } finally {
    await handle.close();
    if (!enrolled) await unlink(file).catch(() => {});
  }
}

export async function loadDesktopWorker(file) {
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 16384 || (process.platform !== 'win32' && (stat.mode & 0o077))) {
      throw new Error('桌面设备凭据文件的类型或权限无效。');
    }
    const device = JSON.parse(await handle.readFile('utf8'));
    hostedOrigin(device.origin);
    if (typeof device.id !== 'string' || !/^[a-f0-9-]{36}$/.test(device.id) || typeof device.privateKey !== 'string') {
      throw new Error('桌面设备凭据无效。');
    }
    const expected = process.platform === 'win32' ? 'dpapi' : 'file';
    if (device.protection !== expected) throw new Error('桌面设备凭据不适用于当前操作系统。');
    let raw = device.privateKey;
    if (expected === 'dpapi') {
      try { raw = await unprotectModelKey(raw); }
      catch { throw new Error('Windows 无法读取桌面设备凭据。'); }
    }
    const key = createPrivateKey({ key: Buffer.from(raw, 'base64url'), format: 'der', type: 'pkcs8' });
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('桌面设备密钥无效。');
    return { id: device.id, origin: device.origin, key };
  } finally { await handle.close(); }
}

export function connectDesktopWorker(device, onReady = () => {}, python, workspace) {
  const url = hostedOrigin(device.origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = desktopWorkerPath;
  const socket = new WebSocket(url, desktopWorkerProtocol, {
    handshakeTimeout: 10000, maxPayload: desktopSyncFrameLimit, perMessageDeflate: false, followRedirects: false,
  });
  let proofSent = false;
  let authenticated = false;
  let cause;
  let pythonJob;
  let stopSync;
  const requests = new Map();
  socket.once('open', () => socket.send(JSON.stringify({
    type: 'hello', id: device.id,
    capabilities: [...(python ? [desktopPythonCapability] : []), ...(workspace ? [desktopSyncCapability] : [])],
    ...(workspace && { workspace: workspace.project }),
  })));

  function requestSync(input) {
    if (socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('桌面同步连接已断开。'));
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      function finish(error, result) {
        if (!requests.delete(id)) return;
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve(result);
      }
      const timeout = setTimeout(() => finish(new Error('桌面同步请求超时。')), 18_000);
      timeout.unref();
      requests.set(id, finish);
      socket.send(JSON.stringify({ type: 'sync-request', id, ...input }), error => { if (error) finish(error); });
    });
  }


  function runPython(message) {
    const reply = { type: 'python-result', id: message.id };
    if (!python || pythonJob) {
      socket.send(JSON.stringify({ ...reply, error: '离线 Python 未启用或正在运行作业。' }));
      return;
    }
    const controller = new AbortController();
    const current = { id: message.id, controller };
    pythonJob = current;
    void Promise.resolve().then(() => {
      const { source, files } = desktopPythonInput(message.input);
      return python.run(source, files, { signal: controller.signal });
    }).then(result => {
      reply.result = encodeDesktopPythonResult(result);
    }).catch(error => {
      reply.error = error instanceof Error ? error.message : String(error);
    }).then(() => {
      if (pythonJob === current) pythonJob = undefined;
      if (!controller.signal.aborted && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(reply));
    });
  }
  socket.on('error', error => { cause = error; });
  socket.on('message', (data, binary) => {
    try {
      if (binary) throw new Error('无效的桌面设备消息。');
      const message = JSON.parse(data.toString('utf8'));
      if (authenticated) {
        if (!/^[a-f0-9-]{36}$/.test(message.id)) throw new Error('桌面任务标识无效。');
        if (message.type === 'sync-response') {
          requests.get(message.id)?.(message.error ? new Error(message.error) : null, message.result);
          return;
        }
        if (message.type === 'cancel-python') {
          if (pythonJob?.id === message.id) {
            pythonJob.controller.abort();
            pythonJob = undefined;
          }
          return;
        }
        if (message.type === 'python-run') {
          runPython(message);
          return;
        }
        if (message.type !== 'csv-summary') throw new Error('桌面任务类型无效。');
        const reply = { type: 'csv-result', id: message.id };
        try { reply.result = desktopCsvSummary(message.text); }
        catch (error) { reply.error = error.message; }
        socket.send(JSON.stringify(reply));
        return;
      }
      if (!proofSent && message.type === 'challenge' && /^[A-Za-z0-9_-]{32}$/.test(message.nonce)) {
        const signature = sign(null, deviceProofMessage(device.origin, device.id, message.nonce), device.key).toString('base64url');
        proofSent = true;
        socket.send(JSON.stringify({ type: 'proof', nonce: message.nonce, signature }));
      } else if (proofSent && message.type === 'ready' && message.device === device.id) {
        authenticated = true;
        onReady(device.id);
        if (workspace && message.workspace === workspace.project) {
          stopSync = followDeviceWorkspace(workspace, requestSync, result => {
            const text = result.error ? result.error :
              '上传 ' + result.uploaded + ' · 下载 ' + result.downloaded + ' · 冲突 ' + result.conflictCount;
            console.log('项目同步 · ' + workspace.project + ' · ' + text);
            if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({
              type: 'sync-status', uploaded: result.uploaded, downloaded: result.downloaded,
              conflicts: result.conflictCount, error: Boolean(result.error),
            }), () => {});
          });
        } else if (workspace) console.error('项目同步未启用，请检查宿主版本和项目编辑权限。');
      } else throw new Error('无效的桌面设备握手。');
    } catch (error) {
      cause = error;
      socket.close(4003, 'Device protocol failure');
    }
  });
  const closed = new Promise(resolve => {
    socket.once('close', (code, reason) => {
      pythonJob?.controller.abort();
      stopSync?.();
      for (const finish of requests.values()) finish(new Error('桌面同步连接已断开。'));
      resolve({ code, reason: reason.toString(), authenticated, cause });
    });
  });
  return { socket, closed };
}

async function pairCode() {
  let code = '';
  for await (const chunk of process.stdin) {
    code += chunk.toString('utf8');
    if (code.length > 256) throw new Error('设备配对码无效。');
  }
  return code.trim();
}

async function trayOptions(file, settings) {
  const handle = await open(settings, 'r').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!handle) return {};
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4096) throw new Error('桌面工作进程设置文件无效。');
    const options = JSON.parse((await handle.readFile('utf8')).replace(/^\uFEFF/, ''));
    if (!options || Array.isArray(options) || typeof options !== 'object' ||
        (options.python !== undefined && typeof options.python !== 'boolean') ||
        (options.sync !== undefined && (typeof options.sync?.project !== 'string' || typeof options.sync?.directory !== 'string'))) {
      throw new Error('桌面工作进程设置文件无效。');
    }
    const workspace = options.sync && await configureDeviceWorkspace(file, options.sync.project, options.sync.directory);
    return { python: options.python, workspace };
  } finally {
    await handle.close();
  }
}

async function runOptions(file, args) {
  let python = false;
  let workspace;
  while (args.length) {
    const option = args.shift();
    if (option === '--python' && !python) python = true;
    else if (option === '--sync' && !workspace && args.length >= 2) {
      workspace = await configureDeviceWorkspace(file, args.shift(), args.shift());
    } else throw new Error('桌面工作进程选项无效。');
  }
  return { python, workspace };
}

function trayExitDeadline() {
  return setTimeout(() => process.exit(1), 6_000).unref();
}

export async function startDesktopWorker() {
  let runtime;
  let tray;
  let exitDeadline;
  try {
    const [action, file, address, label] = process.argv.slice(2);
    if (action === 'pair' && file && address && label) {
      const device = await pairDesktopWorker(file, address, label, await pairCode());
      console.log('已登记桌面设备 ' + device.id);
    } else if ((action === 'run' || (action === 'run-tray' && address && !label)) && file) {
      tray = action === 'run-tray';
      let connection;
      const signal = new AbortController();
      const stop = () => {
        if (signal.signal.aborted) return;
        if (tray) exitDeadline = trayExitDeadline();
        signal.abort();
        connection?.socket.terminate();
      };
      for (const event of ['SIGTERM', 'SIGINT']) process.once(event, stop);
      if (tray) {
        process.stdin.once('data', stop);
        process.stdin.once('end', stop);
        process.stdin.resume();
      }
      const { python, workspace } = tray ? await trayOptions(file, address) : await runOptions(file, process.argv.slice(4));
      const device = await loadDesktopWorker(file);
      if (python) {
        runtime = createEmbeddedCompute({ YANLU_HOSTED: '1', YANLU_EMBEDDED: '1', YANLU_BROWSER_BIN: process.env.YANLU_BROWSER_BIN });
        if (!(await runtime.status()).ready) throw new Error('无法启动桌面离线 Python，请检查本机 Chromium。');
      }
      let failures = 0;
      while (!signal.signal.aborted) {
        connection = connectDesktopWorker(device, id => console.log('桌面设备已连接 ' + id), runtime, workspace);
        const result = await connection.closed;
        if (signal.signal.aborted || result.code === 4002) break;
        if (result.code === 4003) {
          console.error('桌面设备已撤销或身份不可用。');
          process.exitCode = 1;
          break;
        }
        failures = result.authenticated ? 0 : failures + 1;
        try { await delay(Math.min(30000, 1000 * 2 ** Math.min(failures, 5)), undefined, { signal: signal.signal }); }
        catch { if (!signal.signal.aborted) throw new Error('桌面设备重连失败。'); }
      }
    } else throw new Error('用法：desktop-worker.mjs pair 凭据文件 站点源 设备名称（配对码从标准输入读取），或 run 凭据文件 [--python] [--sync 项目ID 目录]。');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    if (tray) {
      exitDeadline ??= trayExitDeadline();
      process.stdin.destroy();
    }
    try { await runtime?.close(); }
    finally { clearTimeout(exitDeadline); }
  }
}
