import { Terminal } from '/xterm.mjs';
import { FitAddon } from '/xterm-fit.mjs';

export function openTerminal(container, project, token, status, ended, remote = false) {
  container.replaceChildren();
  const terminal = new Terminal({
    fontFamily: 'Consolas, monospace', fontSize: 14, convertEol: false, cursorBlink: true, screenReaderMode: true,
    theme: { background: '#151d17', foreground: '#e6ede2', cursor: '#dbedc5' },
    scrollback: 1500,
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.open(container);
  const target = new URL(project + (remote ? '/terminal/remote' : '/terminal'), location.origin);
  target.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const connection = new WebSocket(target, ['yanlu-terminal', token]);
  let disposed = false;
  let reason = '终端已断开。';
  const send = value => {
    if (connection.readyState === WebSocket.OPEN) connection.send(JSON.stringify(value));
  };
  const resize = new ResizeObserver(() => {
    if (container.offsetWidth && container.offsetHeight) fit.fit();
  });
  resize.observe(container);
  terminal.onResize(({ cols, rows }) => {
    if (cols >= 12 && cols <= 400 && rows >= 4 && rows <= 160) send({ type: 'resize', cols, rows });
  });
  terminal.onData(data => {
    for (const chunk of data.match(/[\s\S]{1,1500}/gu) ?? []) send({ type: 'input', data: chunk });
  });
  connection.onopen = () => {
    send({ type: 'resize', cols: terminal.cols, rows: terminal.rows });
    terminal.focus();
  };
  connection.onmessage = ({ data }) => {
    if (disposed) return;
    const response = JSON.parse(data);
    if (response.type === 'output') terminal.write(response.data);
    else if (response.type === 'ready') status(response.host ? 'SSH 终端 · ' + response.host : '起始目录 ' + response.cwd);
    else if (response.type === 'exit') reason = '终端已退出 · ' + response.code;
    else if (response.type === 'error') reason = response.message;
  };
  connection.onerror = () => { reason = '连接终端失败。可能已有终端会话正在使用。'; };
  connection.onclose = () => {
    if (disposed) return;
    resize.disconnect();
    terminal.options.cursorBlink = false;
    terminal.options.disableStdin = true;
    terminal.blur();
    ended(reason);
  };
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      resize.disconnect();
      connection.close();
      terminal.dispose();
    },
  };
}
