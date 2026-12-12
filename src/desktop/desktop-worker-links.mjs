import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { validateDesktopCsv } from './desktop-csv.mjs';
import { desktopPythonCapability, desktopPythonResult } from './desktop-python.mjs';
import { desktopSyncCapability, desktopSyncFrameLimit } from './desktop-sync-protocol.mjs';

export class DesktopWorkerUnavailable extends Error {}

export const desktopWorkerPath = '/api/desktop-worker/connect';
export const desktopWorkerProtocol = 'yanlu-desktop-worker-v1';

export function createDesktopWorkerLinks(identity, origin, projectSync) {
  if (!identity || !origin) return null;
  const socketServer = new WebSocketServer({ noServer: true, maxPayload: desktopSyncFrameLimit, perMessageDeflate: false,
    handleProtocols: () => desktopWorkerProtocol });
  const connected = new Map();
  const pending = new Set();
  let stopped = false;

  function deny(socket, status) {
    socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  }

  function upgrade(req, socket, head) {
    if (req.url !== desktopWorkerPath) return false;
    if (stopped || pending.size >= 64) {
      deny(socket, '503 Service Unavailable');
      return true;
    }
    if (req.headers.host !== origin.host || (req.headers.origin && req.headers.origin !== origin.origin) ||
        req.headers['sec-websocket-protocol'] !== desktopWorkerProtocol) {
      deny(socket, '403 Forbidden');
      return true;
    }
    socketServer.handleUpgrade(req, socket, head, accept);
    return true;
  }

  function accept(socket) {
    pending.add(socket);
    let device;
    let challenge;
    let hello;
    let python = false;
    let workspace;
    const timeout = setTimeout(() => socket.close(4000, 'Authentication timeout'), 9000);
    timeout.unref();
    socket.on('error', () => socket.terminate());
    socket.once('close', () => {
      pending.delete(socket);
      if (challenge && !device) identity.discardChallenge(hello, challenge.nonce);
      clearTimeout(timeout);
      const link = device && connected.get(device.id);
      if (link?.socket === socket) {
        connected.delete(device.id);
        link.job?.finish(new DesktopWorkerUnavailable('桌面设备连接已断开。'));
      }
    });
    socket.on('pong', () => {
      const current = device && connected.get(device.id);
      if (current?.socket === socket) current.alive = true;
    });
    socket.on('message', (data, binary) => {
      try {
        if (binary) throw new Error('Invalid message');
        const message = JSON.parse(data.toString('utf8'));
        if (device) {
          const link = connected.get(device.id);
          if (link?.socket !== socket) throw new Error('Unexpected desktop response');
          if (message.type === 'sync-request') {
            if (!/^[a-f0-9-]{36}$/.test(message.id)) throw new Error('Invalid sync request');
            const reply = { type: 'sync-response', id: message.id };
            try {
              if (!link.workspace) throw new Error('桌面设备未绑定可编辑的项目。');
              reply.result = projectSync.respond(device, link.workspace, message);
            } catch (error) { reply.error = error.message.slice(0, 300); }
            socket.send(JSON.stringify(reply));
            return;
          }
          if (message.type === 'sync-status') {
            if (link.workspace && projectSync.canEdit(device.user, link.workspace)) {
              const count = key => Number.isInteger(message[key]) && message[key] >= 0 && message[key] <= 4500 ? message[key] : 0;
              link.syncStatus = { uploaded: count('uploaded'), downloaded: count('downloaded'),
                conflicts: count('conflicts'), error: message.error === true, checked: new Date().toISOString() };
            }
            return;
          }
          if (!['csv-result', 'python-result'].includes(message.type)) throw new Error('Unexpected desktop response');
          if (link.job?.ticket !== message.id) return;
          if (message.type !== link.job.expected) throw new Error('Unexpected desktop result type');
          if (typeof message.error === 'string') link.job.finish(new Error(message.error.slice(0, 300)));
          else {
            try { link.job.finish(null, link.job.validate(message.result)); }
            catch (error) { link.job.finish(error); }
          }
          return;
        }
        if (!hello) {
          if (message.type !== 'hello') throw new Error('Missing hello');
          challenge = identity.challenge(message.id);
          hello = message.id;
          const capabilities = Array.isArray(message.capabilities) ? message.capabilities : [];
          python = capabilities.includes(desktopPythonCapability);
          if (projectSync && capabilities.includes(desktopSyncCapability) &&
              typeof message.workspace === 'string' && /^[a-z0-9-]{1,80}$/.test(message.workspace)) workspace = message.workspace;
          socket.send(JSON.stringify({ type: 'challenge', nonce: challenge.nonce }));
          return;
        }
        if (message.type !== 'proof' || message.nonce !== challenge.nonce) throw new Error('Invalid proof');
        device = identity.verify(hello, message.nonce, message.signature);
        clearTimeout(timeout);
        pending.delete(socket);
        const previous = connected.get(device.id);
        if (!workspace || !projectSync.canEdit(device.user, workspace)) workspace = undefined;
        connected.set(device.id, { device, socket, alive: true, python, workspace });
        previous?.job?.finish(new DesktopWorkerUnavailable('桌面设备重新连接。'));
        previous?.socket.close(4002, 'Connection replaced');
        socket.send(JSON.stringify({ type: 'ready', device: device.id, ...(workspace && { workspace }) }));
      } catch {
        if (challenge && !device) identity.discardChallenge(hello, challenge.nonce);
        socket.close(4003, 'Device authentication failed');
      }
    });
  }

  function dispatch(id, user, message, expected, validate, milliseconds, signal) {
    const link = connected.get(id);
    if (!link || link.device.user !== user || link.socket.readyState !== WebSocket.OPEN || link.job ||
        (message.type === 'python-run' && !link.python)) {
      throw new DesktopWorkerUnavailable('等待原桌面设备上线或空闲。');
    }
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const ticket = randomUUID();
      function finish(error, result) {
        if (link.job?.ticket !== ticket) return;
        link.job = null;
        clearTimeout(timeout);
        signal.removeEventListener('abort', cancel);
        if (error) reject(error);
        else resolve(result);
      }
      function abort(reason) {
        if (message.type === 'python-run' && link.socket.readyState === WebSocket.OPEN) {
          link.socket.send(JSON.stringify({ type: 'cancel-python', id: ticket }), () => {});
        }
        finish(reason);
      }
      const cancel = () => abort(signal.reason ?? new Error('桌面任务已停止。'));
      const timeout = setTimeout(() => abort(new DesktopWorkerUnavailable('桌面设备没有在时限内返回结果。')), milliseconds);
      timeout.unref();
      link.job = { ticket, finish, expected, validate };
      signal.addEventListener('abort', cancel, { once: true });
      link.socket.send(JSON.stringify({ ...message, id: ticket }), error => {
        if (error) finish(new DesktopWorkerUnavailable('桌面设备连接已断开。'));
      });
    });
  }
  function disconnect(id) {
    const link = connected.get(id);
    connected.delete(id);
    link?.job?.finish(new DesktopWorkerUnavailable('桌面设备已撤销或离线。'));
    if (link) link.socket.close(4003, 'Device revoked');
  }
  const pulses = setInterval(() => {
    for (const [id, link] of connected) {
      if (!link.alive || !identity.touch(id)) {
        link.job?.finish(new DesktopWorkerUnavailable('桌面设备连接已断开。'));
        link.socket.terminate();
        connected.delete(id);
        continue;
      }
      link.alive = false;
      link.socket.ping();
    }
  }, 10_000);
  pulses.unref();

  return {
    upgrade,
    online: id => connected.get(id)?.socket.readyState === WebSocket.OPEN,
    workspaceStatus(id) {
      const link = connected.get(id);
      return link?.workspace && projectSync.canEdit(link.device.user, link.workspace)
        ? { project: link.workspace, ...link.syncStatus }
        : null;
    },
    supportsPython: id => connected.get(id)?.python === true && connected.get(id)?.socket.readyState === WebSocket.OPEN,
    csv: (id, user, text, signal) =>
      dispatch(id, user, { type: 'csv-summary', text }, 'csv-result', validateDesktopCsv, 28_000, signal),
    python: (id, user, input, signal) =>
      dispatch(id, user, { type: 'python-run', input }, 'python-result', desktopPythonResult, 60_000, signal),
    disconnect,
    close() {
      stopped = true;
      clearInterval(pulses);
      for (const socket of socketServer.clients) socket.terminate();
      return new Promise(resolve => socketServer.close(resolve));
    },
  };
}
