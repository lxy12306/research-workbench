import { randomUUID } from 'node:crypto';
import { computeInput } from '../compute/compute.mjs';
import { FILE_LIMIT } from '../shared/validation.mjs';
import { notebookProgram, updateNotebookOutputs } from './notebook-preview.mjs';
import { notebookRunResults } from './notebook-run.mjs';
import { notebookKernelClient, notebookKernelSupervisor } from './notebook-jupyter.mjs';
import { notebookWidgetChange, notebookWidgetState, widgetAcceptsChange } from './notebook-widgets.mjs';

const ttl = 600_000;
const operationId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const visible = entry => ({ id: entry.id, host: entry.host.id, kernel: entry.kernel, count: entry.count, busy: entry.busy });

export function createNotebookSessions({ store, containers, writable, computeHost, fail }) {
  const sessions = new Map();
  let cleanup;
  let closing = false;
  const keyFor = (project, actor, file) => JSON.stringify([project, actor, store.fileVersionFamily(project, file)]);

  function retire(entry) {
    if (entry.retiring) return entry.retiring;
    entry.controller?.abort();
    entry.retiring = Promise.resolve().then(async () => {
      await entry.remote?.catch(() => {});
      if (!entry.engine) return true;
      try {
        await containers.removeNotebookKernel(entry.host.id, entry.id, entry);
        if (entry.container) store.finishNotebookKernel(entry.id);
        else store.deferNotebookKernel(entry.id, 60_000);
        return true;
      } catch {
        store.deferNotebookKernel(entry.id, 5000);
        return false;
      }
    }).finally(() => {
      if (sessions.get(entry.key) === entry) sessions.delete(entry.key);
    });
    return entry.retiring;
  }

  function maintain() {
    if (closing) return;
    for (const entry of sessions.values()) {
      if (!writable(entry.project, entry.actor) || (!entry.busy && entry.expires <= Date.now())) void retire(entry);
    }
    if (cleanup) return;
    const leases = store.notebookKernelCleanup();
    if (!leases.length) return;
    cleanup = Promise.allSettled(leases.map(async lease => {
      try {
        await containers.removeNotebookKernel(lease.host, lease.id, lease);
        store.finishNotebookKernel(lease.id);
      } catch { store.deferNotebookKernel(lease.id, 30_000); }
    })).finally(() => { cleanup = undefined; });
  }

  function opened(project, actor, file, host, kernel, input, files) {
    if (closing || !writable(project, actor)) throw fail(403, '当前无法启动 Notebook 内核。');
    if (!host.notebookKernels?.includes(kernel)) throw fail(400, '此宿主未登记所选 Jupyter 内核。');
    if (input.gpu === true && !host.gpu) throw fail(400, '此宿主未配置 GPU。');
    if (store.textVersions(project, file)[0]?.id !== file.id) throw fail(409, '请打开 Notebook 的最新版本。');
    const key = keyFor(project, actor, file);
    const current = sessions.get(key);
    if (current) {
      if (current.retiring || current.host.id !== host.id || current.kernel !== kernel ||
        current.gpu !== (input.gpu === true)) throw fail(409, '请先关闭此 Notebook 的现有内核。');
      return visible(current);
    }
    if (sessions.size >= 4) throw fail(409, '当前 Notebook 内核已满。关闭闲置内核后即可启动。');
    const entry = { id: randomUUID(), key, project, actor, host, kernel, gpu: input.gpu === true,
      files: computeInput('pass', files).files, count: 0, cells: new Map(), replays: new Map(), completedWidgetOperations: new Set(),
      busy: false, expires: Date.now() + ttl };
    sessions.set(key, entry);
    return visible(entry);
  }

  async function execute(project, actor, file, input, requestSignal) {
    const entry = sessions.get(keyFor(project, actor, file));
    if (!entry || entry.id !== input.session || entry.retiring) {
      throw fail(409, 'Notebook 内核已结束。重新启动内核后可继续运行。');
    }
    if (!operationId.test(input.operation ?? '') || !Number.isSafeInteger(input.index)) throw fail(400, 'Notebook 单元请求无效。');
    const replay = entry.replays.get(input.operation);
    if (replay) {
      if (replay.version !== file.id || replay.index !== input.index) throw fail(409, '此执行请求已用于另一个单元版本。');
      return replay.result;
    }
    if (entry.completedWidgetOperations.has(input.operation)) throw fail(409, '此操作编号已用于控件请求。');
    if (entry.busy) throw fail(409, '此 Notebook 内核正在运行一个单元。');
    if (store.textVersions(project, file)[0]?.id !== file.id) throw fail(409, 'Notebook 已有较新版本。');
    const host = computeHost(entry.host.id);
    if (host.image !== entry.host.image || host.seconds !== entry.host.seconds || !host.notebookKernels?.includes(entry.kernel)) {
      await retire(entry);
      throw fail(409, '计算宿主配置已更新，Notebook 内核已重置。');
    }
    const program = notebookProgram(file.data, entry.kernel);
    const selected = program.find(cell => cell.index === input.index);
    if (!selected?.source.trim()) throw fail(400, '请选择有源码的 Notebook 代码单元。');
    entry.busy = true;
    entry.controller = new AbortController();
    const signal = AbortSignal.any([entry.controller.signal, requestSignal]);
    const count = entry.count + 1;
    entry.remote = (async () => {
      signal.throwIfAborted();
      if (!entry.container) {
        const details = await containers.openNotebookKernel(host.id, entry.id, notebookKernelSupervisor, {
          gpu: entry.gpu, signal, creating(engine) {
            entry.engine = engine;
            store.rememberNotebookKernel(entry.id, host.id, engine);
          },
        });
        Object.assign(entry, details);
        store.rememberNotebookKernel(entry.id, host.id, entry.engine, entry.container);
      }
      return containers.notebookKernelRequest(host.id, entry, notebookKernelClient, {
        operation: input.operation, index: selected.index, source: selected.source, kernel: entry.kernel,
        seconds: Math.min(host.seconds, 100), files: entry.files,
      }, { signal });
    })();
    try {
      const response = await entry.remote;
      signal.throwIfAborted();
      if (!writable(project, actor)) throw fail(403, '编辑权限已撤销，内核已关闭。');
      if (response?.error) throw fail(409, 'Notebook 内核已关闭 · ' + String(response.error).slice(0, 670));
      const rows = response?.rows;
      if (response?.operation !== input.operation || !Array.isArray(rows) || rows[0]?.index !== selected.index ||
        rows.length > program.length || new Set(rows.map(row => row.index)).size !== rows.length) {
        throw fail(409, '未收到有效的单元执行结果，Notebook 内核已关闭。');
      }
      const updates = [];
      const results = [];
      let failure;
      for (const row of rows) {
        const cell = program.find(item => item.index === row.index);
        const prior = entry.cells.get(row.index);
        if (row !== rows[0] && (!cell || !prior ||
          (cell.id && prior.id ? cell.id !== prior.id : cell.source !== prior.source))) continue;
        const execution = notebookRunResults([cell], Buffer.from(JSON.stringify([row])), row === rows[0] ? count : prior.count);
        updates.push(cell);
        results.push(execution.results[0]);
        if (row === rows[0]) failure = execution.failure;
      }
      const bytes = updateNotebookOutputs(file.data, updates, results, notebookWidgetState(response.widgets));
      if (bytes.length > FILE_LIMIT) throw fail(413, '保存后的 Notebook 超过 12 MB，内核已关闭。');
      const current = store.file(project, file.id);
      const saved = current?.name === file.name && current.folder === file.folder &&
        store.putFile(project, file.name, file.kind, bytes, file.folder, file.id);
      if (!saved) throw fail(409, 'Notebook 已有较新版本或已移动。内核已重置，未覆盖项目文件。');
      entry.count = count;
      entry.version = saved.id;
      entry.widgets = notebookWidgetState(response.widgets);
      entry.cells.set(selected.index, { id: selected.id, source: selected.source, count });
      entry.files = [];
      entry.expires = Date.now() + ttl;
      const result = { file: saved, session: { ...visible(entry), busy: false },
        ...(failure && { error: (failure.name + ' · ' + failure.value).slice(0, 700) }) };
      entry.replays.set(input.operation, { version: file.id, index: selected.index, result });
      if (entry.replays.size > 12) entry.replays.delete(entry.replays.keys().next().value);
      return result;
    } catch (error) {
      const canceled = signal.aborted;
      await retire(entry);
      if (error?.status) throw error;
      throw fail(409, '单元执行未确认，Notebook 内核已关闭。' + (canceled ? '' : ' ' + String(error.message).slice(0, 500)));
    } finally {
      entry.busy = false;
      entry.remote = undefined;
      entry.controller = undefined;
    }
  }

  function widgetSession(project, actor, file) {
    const entry = sessions.get(keyFor(project, actor, file));
    return entry?.widgets && entry.version === file.id && !entry.retiring && writable(project, actor) &&
      store.textVersions(project, file)[0]?.id === file.id ? entry : undefined;
  }

  function activeWidgetSession(project, actor, file, id) {
    const entry = widgetSession(project, actor, file);
    if (!entry || entry.id !== id || !entry.container) throw fail(409, '控件的 Notebook 内核或文件版本已变化。');
    return entry;
  }

  async function changeWidget(project, actor, file, input, requestSignal) {
    const entry = activeWidgetSession(project, actor, file, input.session);
    if (!operationId.test(input.operation ?? '')) throw fail(400, 'Notebook 控件操作无效。');
    const change = notebookWidgetChange(input);
    if (!change) throw fail(400, 'Notebook 控件状态无效。');
    const signature = JSON.stringify(change);
    const replay = entry.replays.get(input.operation);
    if (replay) {
      if (replay.version !== file.id || replay.signature !== signature) throw fail(409, '此操作编号已用于其他请求。');
      return replay.result;
    }
    if (entry.completedWidgetOperations.has(input.operation)) throw fail(409, '该控件操作已经完成，请刷新 Notebook 查看。');
    if (!widgetAcceptsChange(entry.widgets, change)) throw fail(400, 'Notebook 控件状态无效。');
    if (entry.busy) throw fail(409, 'Notebook 内核正在处理另一项操作。');
    const host = computeHost(entry.host.id);
    if (host.image !== entry.host.image || host.seconds !== entry.host.seconds || !host.notebookKernels?.includes(entry.kernel)) {
      await retire(entry);
      throw fail(409, '计算宿主配置已更新，Notebook 内核已重置。');
    }
    entry.busy = true;
    entry.controller = new AbortController();
    const signal = AbortSignal.any([entry.controller.signal, requestSignal]);
    entry.remote = Promise.resolve().then(() => containers.notebookKernelRequest(host.id, entry, notebookKernelClient, {
      action: 'widget', operation: input.operation, ...change,
    }, { signal }));
    try {
      const response = await entry.remote;
      signal.throwIfAborted();
      activeWidgetSession(project, actor, file, input.session);
      const widgets = notebookWidgetState(response?.widgets);
      if (!widgets || response.operation !== input.operation) throw fail(409, '控件操作未得到内核确认。');
      entry.widgets = widgets;
      entry.expires = Date.now() + ttl;
      const result = { widgets, ...(typeof response.widgetError === 'string' &&
        { error: response.widgetError.slice(0, 700) }) };
      entry.completedWidgetOperations.add(input.operation);
      entry.replays.set(input.operation, { version: file.id, signature, result });
      if (entry.replays.size > 12) entry.replays.delete(entry.replays.keys().next().value);
      return result;
    } catch (error) {
      await retire(entry);
      if (error?.status) throw error;
      throw fail(409, '控件更新未确认，Notebook 内核已关闭。');
    } finally {
      entry.busy = false;
      entry.remote = undefined;
      entry.controller = undefined;
    }
  }

  function saveWidgets(project, actor, file, id) {
    const entry = activeWidgetSession(project, actor, file, id);
    if (entry.busy) throw fail(409, '等待当前控件操作完成后再保存。');
    const bytes = updateNotebookOutputs(file.data, [], [], entry.widgets);
    if (bytes.length > FILE_LIMIT) throw fail(413, '保存后的 Notebook 超过 12 MB。');
    if (Buffer.from(file.data).equals(bytes)) return { id: file.id };
    const saved = store.putFile(project, file.name, file.kind, bytes, file.folder, file.id);
    if (!saved) throw fail(409, 'Notebook 已有较新版本。');
    entry.version = saved.id;
    entry.expires = Date.now() + ttl;
    return saved;
  }

  return {
    opened, execute, changeWidget, saveWidgets, maintain,
    widgets(project, actor, file) {
      const entry = widgetSession(project, actor, file);
      return entry ? { session: entry.id, state: entry.widgets } : undefined;
    },
    view(project, actor, file) {
      const entry = sessions.get(keyFor(project, actor, file));
      return entry && !entry.retiring ? visible(entry) : null;
    },
    async reset(project, actor, file, id) {
      const entry = sessions.get(keyFor(project, actor, file));
      if (!entry || entry.id !== id) return true;
      return retire(entry);
    },
    async close() {
      closing = true;
      await Promise.allSettled([...sessions.values()].map(retire));
      if (cleanup) await cleanup;
    },
  };
}
