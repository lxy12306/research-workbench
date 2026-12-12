import { join } from 'node:path';
import * as pty from 'node-pty';

const cwd = process.argv[2];
const remote = process.argv[3] ? JSON.parse(process.argv[3]) : null;
const nativeCwd = process.argv[4] ?? cwd;
const shell = join(process.env.SystemRoot || 'C:/Windows', 'System32', 'cmd.exe');
let terminal;
let finished = false;
let ready = false;
let awaiting = 0;
let inputFailure;

function end(message, kill = false) {
  if (finished) return;
  finished = true;
  clearTimeout(inputFailure);
  if (kill) {
    try { terminal?.kill(); }
    catch { /* A process that has already exited needs no further cleanup. */ }
  }
  if (!message || !process.connected) return process.exit(0);
  // Keep IPC alive until the workbench has received the terminal result.
  setTimeout(() => process.exit(0), 1600);
  process.send(message, error => { if (error) process.exit(1); });
}

process.once('disconnect', () => {
  if (finished) process.exit(0);
  else end(null, true);
});
process.on('message', action => { if (finished && action.type === 'terminal-ack') process.exit(0); });
try {
  const program = remote ? (process.platform === 'win32' ? 'ssh.exe' : 'ssh') : shell;
  terminal = pty.spawn(program, remote?.args ?? ['/D', '/Q'], {
    cwd: nativeCwd, env: process.env, name: 'xterm-256color', cols: 90, rows: 24,
    ...(process.platform === 'win32' && { useConpty: true, useConptyDll: true }),
  });
  terminal.onData(data => {
    if (finished || !process.connected) return;
    if (!ready) {
      ready = true;
      process.send({ type: 'ready', ...(remote ? { host: remote.label } : { cwd }) });
    }
    awaiting++;
    const queued = process.send({ type: 'output', data }, error => {
      awaiting--;
      if (error) end(null, true);
      else if (!finished && awaiting === 0) terminal.resume();
    });
    if (!queued) terminal.pause();
  });
  terminal.onExit(({ exitCode }) => end({ type: 'exit', code: exitCode }));
  process.on('message', action => {
    if (finished) return;
    try {
      if (action.type === 'stop') end(null, true);
      else if (action.type === 'input') {
        terminal.write(action.data);
        clearTimeout(inputFailure);
        inputFailure = undefined;
      }
      else if (action.type === 'resize') terminal.resize(action.cols, action.rows);
    } catch {
      // ConPTY can reject queued input after the shell exits before dispatching its exit event.
      if (action.type === 'input') {
        inputFailure ??= setTimeout(() => end({ type: 'error', message: '终端会话已中断。' }, true), 750);
      }
    }
  });
} catch {
  end({ type: 'error', message: remote ? 'SSH 终端启动失败。' : '本机终端启动失败。' }, true);
}
