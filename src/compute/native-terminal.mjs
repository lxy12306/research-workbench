import { applicationRoot } from '../shared/paths.mjs';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { toNamespacedPath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { desktopHelper } from '../workspace/workspace-folders.mjs';

const require = createRequire(import.meta.url);
const protocol = 'yanlu-terminal';
// Leave room for a relative 8.3 filename within the legacy Windows path limit.
const legacyDirectoryLimit = 260 - 12;
const localEnvironment = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA',
  'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'COMSPEC', 'SYSTEMDRIVE', 'USERNAME']);
const sshEnvironment = new Set(['HOME', 'USER', 'LOGNAME', 'SSH_AUTH_SOCK']);
const columns = value => Number.isInteger(value) && value >= 12 && value <= 400;
const rows = value => Number.isInteger(value) && value >= 4 && value <= 160;

const legacyDirectoryScript = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System.Text;
using System.Runtime.InteropServices;
public class TerminalDirectoryName {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    public static extern uint GetShortPathNameW(string path, StringBuilder result, uint capacity);
}
'@
$name = [Text.StringBuilder]::new(32768)
$length = [TerminalDirectoryName]::GetShortPathNameW($env:YANLU_TERMINAL_DIRECTORY, $name, [uint32]$name.Capacity)
if ($length -gt 0 -and $length -lt $name.Capacity) { [Console]::Write($name.ToString()) }
`, 'utf16le').toString('base64');

export async function legacyTerminalDirectory(root) {
  try {
    const { stdout } = await desktopHelper(legacyDirectoryScript, { YANLU_TERMINAL_DIRECTORY: toNamespacedPath(root) },
      { timeout: 10_000 });
    const alias = stdout.startsWith('\\\\?\\') ? stdout.slice(4) : stdout;
    if (alias.length < 260 && /^[a-z]:[\\/]/i.test(alias) &&
        (await realpath(alias)).toLowerCase() === root.toLowerCase()) return alias;
  } catch { /* A volume may provide no usable short name. */ }
  return root;
}

export function createNativeTerminal({ env, folders, hosted, project, remoteEnabled, remoteHost, remoteAccount }) {
  const requested = process.platform === 'win32' && env.YANLU_TERMINAL === '1' &&
    !hosted && (!env.YANLU_BIND || env.YANLU_BIND === '127.0.0.1');
  let engine = false;
  if (requested || remoteEnabled) {
    try { engine = Boolean(require.resolve('node-pty')); }
    catch { /* Optional native component. */ }
  }
  const local = requested && engine;
  const remoteAvailable = Boolean(remoteEnabled && engine);
  const token = local ? randomBytes(24).toString('base64url') : undefined;
  const sessions = new Map();
  const tickets = new Map();
  let closing = false;
  const transport = new WebSocketServer({
    noServer: true, maxPayload: 16 * 1024, perMessageDeflate: false, handleProtocols: () => protocol,
  });

  function reject(socket, status) {
    socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  }

  function authorize(req, provided) {
    const host = req.headers.host;
    return Boolean(local && !closing && provided === token && req.socket.remoteAddress === '127.0.0.1' &&
      ['127.0.0.1:', 'localhost:'].some(local => host === local + req.socket.localPort) &&
      req.headers.origin === 'http://' + host);
  }

  async function connect(id, ws, remote) {
    let child;
    let stopped = false;
    let forceStop;
    let exitFallback;
    let checkAccess;
    let complete = false;
    let done;
    const ended = new Promise(resolve => { done = resolve; });
    const send = message => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > 1024 * 1024) ws.terminate();
      else ws.send(JSON.stringify(message));
    };
    const finish = () => {
      if (stopped) return;
      stopped = true;
      if (child?.connected) child.send({ type: 'stop' }, error => { if (error) child.kill(); });
      if (child) {
        forceStop = setTimeout(() => child.kill(), 1600);
        forceStop.unref();
      }
    };
    const cleanup = () => {
      if (complete) return;
      complete = true;
      clearTimeout(forceStop);
      clearTimeout(exitFallback);
      clearInterval(checkAccess);
      if (sessions.get(id)?.ended === ended) sessions.delete(id);
      done();
    };
    const authorizeInput = () => {
      if (!remote || remote.permitted()) return true;
      ws.close(1008);
      finish();
      return false;
    };
    sessions.set(id, { finish, ended, host: remote?.host.id });
    ws.once('error', finish);
    ws.once('close', finish);
    try {
      const cwd = remote ? applicationRoot : (await folders.open(id)).root;
      const nativeCwd = !remote && cwd.length >= legacyDirectoryLimit ? await legacyTerminalDirectory(cwd) : cwd;
      if (stopped) { cleanup(); return; }
      if (!authorizeInput()) { cleanup(); return; }
      const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => {
        const name = key.toUpperCase();
        return localEnvironment.has(name) || (remote && sshEnvironment.has(name));
      }));
      child = fork(fileURLToPath(new URL('./native-terminal-host.mjs', import.meta.url)),
        [cwd, JSON.stringify(remote?.host ?? null), nativeCwd], {
          cwd: nativeCwd, env: clean, windowsHide: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      child.on('message', message => {
        send(message);
        if ((message.type === 'exit' || message.type === 'error') && child.connected) {
          child.send({ type: 'terminal-ack' }, () => {});
        }
      });
      const childEnded = (closeCode = 1000) => {
        if (complete) return;
        stopped = true;
        if (child.connected) child.disconnect();
        cleanup();
        ws.close(closeCode);
      };
      child.once('error', () => {
        send({ type: 'error', message: remote ? 'SSH 终端进程启动失败。' : '本机终端进程启动失败。' });
        childEnded(1011);
      });
      child.once('exit', () => {
        if (complete) return;
        // The process-exit notification can arrive before buffered IPC messages.
        exitFallback = setTimeout(childEnded, 1200);
        exitFallback.unref();
      });
      child.once('close', () => childEnded());
      if (remote) {
        checkAccess = setInterval(authorizeInput, 2000);
        checkAccess.unref();
      }
      ws.on('message', (data, binary) => {
        if (binary || stopped || !child.connected || !authorizeInput()) return;
        try {
          const input = JSON.parse(data);
          const typed = input?.type === 'input' && typeof input.data === 'string' && input.data.length <= 4096;
          const dimensions = input?.type === 'resize' && columns(input.cols) && rows(input.rows);
          if (typed || dimensions) child.send(input, error => { if (error) finish(); });
          else ws.terminate();
        } catch {
          ws.terminate();
        }
      });
    } catch {
      send({ type: 'error', message: remote ? 'SSH 终端启动失败。' : '本机终端启动失败。' });
      finish();
      if (!child) cleanup();
      ws.close(1011);
    }
  }

  return {
    config: () => ({ enabled: Boolean(local), ...(local && { token }) }),
    authorize,
    isActive: id => sessions.has(id),
    isRemoteActive: host => [...sessions.values()].some(session => session.host === host),
    offersRemote: id => remoteAvailable && Boolean(remoteHost(id)),
    issueRemote(req, projectId, id) {
      if (!remoteAvailable || closing) return null;
      const account = remoteAccount(req, projectId);
      const host = typeof id === 'string' && remoteHost(id);
      if (!account || !host) return null;
      const now = Date.now();
      for (const [value, ticket] of tickets) if (ticket.until <= now) tickets.delete(value);
      if (tickets.size >= 64) return null;
      const value = randomBytes(24).toString('base64url');
      tickets.set(value, { project: projectId, host: id, account: account.id, until: now + 30_000 });
      return { token: value, label: host.label };
    },
    upgrade(req, socket, head) {
      if (!engine || closing) return reject(socket, '404 Not Found');
      const protocols = req.headers['sec-websocket-protocol']?.split(',').map(value => value.trim());
      if (protocols?.length !== 2 || protocols[0] !== protocol) {
        return reject(socket, '403 Forbidden');
      }
      const remoteId = /^\/api\/projects\/([a-z0-9-]+)\/terminal\/remote$/.exec(req.url)?.[1];
      if (remoteId && remoteAvailable) {
        const permit = tickets.get(protocols[1]);
        const account = remoteAccount(req, remoteId);
        if (!permit || permit.until <= Date.now() || permit.project !== remoteId || !account || permit.account !== account.id) {
          return reject(socket, '403 Forbidden');
        }
        tickets.delete(protocols[1]);
        const host = remoteHost(permit.host);
        if (!host) return reject(socket, '404 Not Found');
        const session = 'ssh:' + remoteId + ':' + host.id;
        if (sessions.has(session) || sessions.size >= 3) return reject(socket, '409 Conflict');
        const permitted = () => !closing && remoteAccount(req, remoteId)?.id === account.id;
        return transport.handleUpgrade(req, socket, head, ws => connect(session, ws, { host, permitted }));
      }
      if (!authorize(req, protocols[1])) return reject(socket, '403 Forbidden');
      const id = /^\/api\/projects\/([a-z0-9-]+)\/terminal$/.exec(req.url)?.[1];
      if (!id || !project(id)) return reject(socket, '404 Not Found');
      if (sessions.has(id) || sessions.size >= 3) return reject(socket, '409 Conflict');
      transport.handleUpgrade(req, socket, head, ws => connect(id, ws));
    },
    async close() {
      closing = true;
      for (const ws of transport.clients) ws.terminate();
      const all = [...sessions.values()];
      for (const { finish } of all) finish();
      await Promise.allSettled(all.map(session => session.ended));
      transport.close();
    },
  };
}
