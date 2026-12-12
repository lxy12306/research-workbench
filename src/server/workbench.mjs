import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import workbenchPackage from '../../package.json' with { type: 'json' };
import { acquireWorkbenchWriter, createStore } from '../storage/store.mjs';
import { runResearch } from '../agent/agent.mjs';
import { localCodexConfiguration, localCodexKind, runLocalCodex } from '../agent/local-codex.mjs';
import { bibliography } from '../literature/records.mjs';
import { chartAnnotations, chartSpec, parseCsv, summarizeCsv } from '../figures/csv.mjs';
import { compileLatex, compileTypst } from '../documents/typesetting.mjs';
import { documentText } from '../documents/document-text.mjs';
import { endpoint } from '../models/endpoint.mjs';
import { FILE_LIMIT, fileName, folderPath, requireText } from '../shared/validation.mjs';
import { downloadOpenText, findLiterature } from '../literature/literature.mjs';
import { roles } from '../accounts/identity.mjs';
import { createFederatedLogin } from '../accounts/federated-login.mjs';
import { ComputeResultPending, computeInput, computeText, createCompute } from '../compute/compute.mjs';
import { RemoteWorkspaceError } from '../workspace/remote-workspace.mjs';
import { createEmbeddedCompute } from '../compute/embedded-compute.mjs';
import { createBrowserWorkspace, installedChromium } from '../workspace/browser-workspace.mjs';
import { generateImage, imageRequest, localImageConfiguration } from '../models/images.mjs';
import { createExtensions } from '../agent/extensions.mjs';
import { createNativeTerminal } from '../compute/native-terminal.mjs';
import { createTerminalWorkspaces } from '../compute/terminal-workspace.mjs';
import { createWorkspaceFolders, pickWorkspaceDirectory, revealWorkspaceTarget } from '../workspace/workspace-folders.mjs';
import { protectModelKey, unprotectModelKey } from '../models/model-credentials.mjs';
import { recognizeScan } from '../documents/ocr.mjs';
import { reviewStage, screeningCsv } from '../literature/screening.mjs';
import { compareVersions } from '../storage/file-versions.mjs';
import { diagramBlock, exportMarkdownWord, markdownPlainText, renderDiagram, renderMarkdown, renderMarkdownExport,
  renderMarkdownPrint } from '../documents/markdown-preview.mjs';
import { printMarkdown } from '../documents/markdown-pdf.mjs';
import { renderNotebookFigure } from '../notebooks/notebook-figure.mjs';
import { notebookWidgetAsset, renderNotebookWidget } from '../notebooks/notebook-widgets.mjs';
import { notebookCells, notebookKernel, notebookOutputFigure, notebookOutputWidget, notebookProgram, renderNotebook,
  updateNotebookCell, updateNotebookOutputs } from '../notebooks/notebook-preview.mjs';
import { notebookResultName, notebookRunInput, notebookRunResults, notebookRunner } from '../notebooks/notebook-run.mjs';
import { notebookJupyterRunner } from '../notebooks/notebook-jupyter.mjs';
import { createNotebookSessions } from '../notebooks/notebook-sessions.mjs';
import { readSpreadsheet } from '../documents/spreadsheet-preview.mjs';
import { editWordText, readWord, wordError, wordPage } from '../documents/word-preview.mjs';
import { arrayFile, arrayPage, fitsFile, meshFile, meshPage, mrcFile, niftiFile, nrrdDataFile, nrrdFile,
  readArrayPreview, readMesh, readTiff, readVolume, readVoxelPreview, tiffFile, tiffPage, volumePage, voxelPage } from '../previews/scientific-preview.mjs';
import { presentationFile, presentationPage, readPresentation } from '../documents/presentation-preview.mjs';
import { readSequences, sequenceFile, sequencePage } from '../previews/sequence-preview.mjs';
import { documentJob } from '../shared/document-job.mjs';
import { buildFolderArchive, FolderArchiveLimit } from '../workspace/delivery.mjs';
import { readTrayVisibility, saveTrayVisibility } from '../desktop/tray-preference.mjs';
import { desktopPaths } from '../desktop/desktop-paths.mjs';
import { createDesktopDownloads, desktopDownloadLimit, desktopDownloadName, DownloadFolderChanged } from '../desktop/desktop-downloads.mjs';
import { meshTextureOrigins } from '../previews/models/mesh-textures.mjs';
import { createDesktopWorkerLinks, DesktopWorkerUnavailable } from '../desktop/desktop-worker-links.mjs';
import { createDesktopProjectSync } from '../desktop/desktop-project-sync.mjs';
import { desktopCsvInput, desktopCsvKind } from '../desktop/desktop-csv.mjs';
import { desktopPythonKind } from '../desktop/desktop-python.mjs';

import { applicationRoot as root } from '../shared/paths.mjs';
import { body, download, HttpError, json, missing, passivePreview, preview, previewType, readJson } from './http.mjs';
import { meshPreviewPolicy, notebookPreviewPolicy, passivePreviewPolicy, policy, tiffPreviewPolicy } from './policies.mjs';
import { isMeshAsset, serveStaticAsset } from './static-assets.mjs';

const processRuntime = {
  release: workbenchPackage.version,
  platform: process.platform,
  architecture: process.arch,
  node: process.versions.node,
};
const computeRuntime = host => host && { id: host.id, name: host.name, type: host.type, image: host.image, timeLimitSeconds: host.seconds };
const independentCompute = plan => ['embedded-job', 'container-job', desktopCsvKind, desktopPythonKind].includes(plan?.kind);
const containerDispatched = progress => Boolean(progress?.dispatched || progress?.container || progress?.createRequestedAt);
function projectUploadKind(name) {
  if (!sequenceFile.test(name) && !tiffFile.test(name) && !meshFile.test(name) && !arrayFile.test(name) &&
      !niftiFile.test(name) && !nrrdFile.test(name) && !nrrdDataFile.test(name) &&
      !/\.(csv|xls[xm]|parquet|doc[xm]|ppt[xm]|fits?|fts|mrcs?|map|ccp4|pdf|md|mmd|ipynb|txt|tex|typ|sty|cls|bst|bib|json|xml|svg|py|png|jpe?g|webp|otf|ttf|ttc)$/i.test(name)) {
    throw new HttpError(415, '不支持此文件类型。');
  }
  return /\.(tex|typ)$/i.test(name) ? 'draft' : 'upload';
}

export function createWorkbench({
  env = process.env, directory = env.YANLU_DATA_DIR ? resolve(env.YANLU_DATA_DIR)
    : resolve(root, env.YANLU_HOSTED === '1' ? 'data-hosted' : 'data'),
  fetcher = fetch, literatureFetcher = fetch, search, fullText = downloadOpenText, typeset = compileLatex, computeTransport, workspaceReplace,
  workspacePicker = pickWorkspaceDirectory, workspaceReveal = revealWorkspaceTarget, trayPreference, localCodexRunner = runLocalCodex,
} = {}) {
  const wosApiKey = env.YANLU_WOS_API_KEY?.trim();
  const embaseApiKey = env.YANLU_EMBASE_API_KEY?.trim();
  const embaseInstToken = env.YANLU_EMBASE_INST_TOKEN?.trim();
  const literature = { wos: Boolean(wosApiKey), embase: Boolean(embaseApiKey) };
  const textureOrigins = meshTextureOrigins(env.YANLU_MESH_TEXTURE_ORIGINS);
  const searchLiterature = search ?? ((query, signal, options) =>
    findLiterature(query, signal, { ...options, wosApiKey, embaseApiKey, embaseInstToken }, literatureFetcher));
  const folders = createWorkspaceFolders(directory, env.YANLU_SYNC_DIRECTORIES, () => store.workspaceDirectoryBindings());
  const federated = createFederatedLogin(env);
  const codex = localCodexConfiguration(env);
  const localImages = localImageConfiguration(env);
  const store = createStore(directory, env);
  const identity = store.identity;
  const canUseCodex = user => codex && (!identity.enabled || user?.admin);
  let localTrayPreference;
  if (process.platform === 'win32' && !identity.enabled && !identity.origin) {
    localTrayPreference = trayPreference;
    // A signed release can be loaded by an older launcher that only provides its data directory.
    const entry = process.argv[1];
    if (!localTrayPreference && entry && basename(entry) === 'launch.mjs') {
      const launcherRoot = dirname(resolve(entry));
      localTrayPreference = desktopPaths(launcherRoot, { ...env, YANLU_DATA_DIR: directory }).trayPreference;
    }
  }
  const desktopDownloads = localTrayPreference && (!env.YANLU_BIND || env.YANLU_BIND === '127.0.0.1')
    ? createDesktopDownloads(join(dirname(localTrayPreference), 'download-preference.json')) : null;
  const desktopDownloadToken = desktopDownloads ? randomBytes(24).toString('base64url') : null;
  const desktopDownloadJobs = new Set();
  let resettingDownloadFolder = false;

  function desktopDownloadOrigin(req) {
    const host = req.headers.host;
    return desktopDownloads && req.socket.remoteAddress === '127.0.0.1' && req.socket.localAddress === '127.0.0.1' &&
      ['127.0.0.1:', 'localhost:'].some(prefix => host === prefix + req.socket.localPort) ? 'http://' + host : null;
  }
  const runtime = { ...processRuntime, mode: identity.enabled ? 'hosted' : 'local' };
  const containers = createCompute(env, computeTransport, store.sshHosts);
  const terminal = createNativeTerminal({ env, folders, hosted: identity.enabled, project: store.project,
    remoteEnabled: containers.remoteTerminalEnabled, remoteHost: containers.terminalHost,
    remoteAccount(req, id) {
      const host = req.headers.host;
      const origin = identity.origin ? (host === identity.origin.host ? identity.origin.origin : null) :
        (req.socket.remoteAddress === '127.0.0.1' && ['127.0.0.1:', 'localhost:'].some(local => host === local + req.socket.localPort)
          ? 'http://' + host : null);
      if (!origin || req.headers.origin !== origin || !store.project(id)) return null;
      const actor = identity.account(req);
      return actor?.admin && roles[identity.projectRole(actor, id)] >= roles.editor ? actor : null;
    },
  });
  const terminalWorkspaces = createTerminalWorkspaces({ folders, store, enabled: terminal.config().enabled, replace: workspaceReplace });
  const embedded = createEmbeddedCompute(env);
  const fleet = {
    hosts: () => [...containers.hosts(), ...embedded.hosts()],
    status: id => id === 'embedded' ? embedded.status() : containers.status(id),
    run: (id, source, files, options) => id === 'embedded'
      ? embedded.run(source, files, options) : containers.run(id, source, files, options),
  };
  const notebookSessions = createNotebookSessions({
    store, containers, computeHost,
    writable: (project, actor) => roles[identity.projectRole({ id: actor }, project)] >= roles.editor,
    fail: (status, message) => new HttpError(status, message),
  });
  const browsing = createBrowserWorkspace(env, { loadHistory: store.browserHistory, saveHistory: store.saveBrowserHistory });
  const extensions = createExtensions(env);
  const active = new Map();
  const computeRetries = new Map();
  const computeStops = new Map();
  let computeMaintenance;
  let computeCleanup;
  let closing = false;
  let folderPicker;
  let releaseWriter;
  const compiler = env.YANLU_TECTONIC || resolve(root, 'tools', process.platform === 'win32' ? 'tectonic.exe' : 'tectonic');
  const typstCompiler = env.YANLU_TYPST || resolve(root, 'tools', process.platform === 'win32' ? 'typst.exe' : 'typst');
  const compilations = new Map();
  let compiling = null;
  const modelApi = value => {
    if (!['chat-completions', 'responses'].includes(value)) throw new Error('模型 API 接口类型无效。');
    return value;
  };
  let config = {
    base: endpoint(env.OPENAI_BASE_URL || 'https://api.openai.com/v1'),
    model: env.OPENAI_MODEL?.trim() || '',
    key: env.OPENAI_API_KEY?.trim() || '',
    stream: env.YANLU_MODEL_STREAM !== '0',
    api: modelApi(env.YANLU_MODEL_API || 'chat-completions'),
  };
  const localKeyStorage = process.platform === 'win32' && !identity.enabled;
  let configEdits = Promise.resolve();
  let rememberedKey = '';

  function publicConfig() {
    const requiresKey = new URL(config.base).hostname === 'api.openai.com';
    return { base: config.base, model: config.model, stream: config.stream, api: config.api, hasKey: Boolean(config.key),
      ready: Boolean(config.model && (!requiresKey || config.key)), canRememberKey: localKeyStorage,
      keyRemembered: Boolean(rememberedKey && config.key) };
  }

  async function loadModelSettings() {
    const saved = store.modelSettings();
    if (!saved) return;
    const savedBase = endpoint(saved.base);
    const base = env.OPENAI_BASE_URL ? config.base : savedBase;
    const same = base === savedBase;
    const environmentKey = base === config.base && Boolean(env.OPENAI_API_KEY);
    rememberedKey = localKeyStorage && same && !environmentKey ? saved.secret : '';
    let key = environmentKey ? config.key : '';
    if (rememberedKey) {
      try { key = await unprotectModelKey(rememberedKey); }
      catch { rememberedKey = ''; }
    }
    config = { base, key,
      model: env.OPENAI_MODEL || !same ? config.model : saved.model,
      api: env.YANLU_MODEL_API || !same ? config.api : saved.api,
      stream: env.YANLU_MODEL_STREAM !== undefined || !same ? config.stream : Boolean(saved.stream) };
  }

  function updateModelSettings(input) {
    const change = configEdits.then(async () => {
      const base = endpoint(input.base);
      const value = input.model ?? '';
      const model = typeof value === 'string' && !value.trim() ? '' : requireText(value, '模型 ID', 150);
      const provided = typeof input.key === 'string' ? input.key.trim() : '';
      if (provided.length > 800 || /[\r\n]/.test(provided)) throw new Error('API Key 格式无效。');
      const same = config.base === base;
      const key = input.clearKey === true ? '' : provided || (same ? config.key : '');
      const remember = localKeyStorage && key && (input.rememberKey === true || (same && input.rememberKey === undefined && rememberedKey));
      const secret = remember ? (same && !provided && rememberedKey) || await protectModelKey(key) : '';
      const api = input.api === undefined ? (same ? config.api : 'chat-completions') : modelApi(input.api);
      const next = { base, model, stream: typeof input.stream === 'boolean' ? input.stream : config.stream, api, key };
      store.saveModelSettings({ ...next, secret });
      config = next;
      rememberedKey = secret;
      restoreResearch();
      return publicConfig();
    });
    configEdits = change.catch(() => {});
    return change;
  }

  function begin(id, work, recoverable = false) {
    const controller = new AbortController();
    const entry = { controller, promise: null, userStopped: false };
    const promise = Promise.resolve().then(() => work(id, controller.signal))
      .then(result => {
        if (entry.userStopped) return;
        store.transaction(() => {
          const { answer, error = '' } = typeof result === 'string' ? { answer: result } : result.commit();
          const source = error ? null : store.researchPlan(id);
          const handoff = source && !independentCompute(source.plan);
          const messages = handoff ? store.researchMessages(id).filter(message => message.status === 'queued' &&
            canForwardMessage(source.project, source.plan, message.author)) : [];
          store.log(id, error ? '任务未完成' : '任务完成');
          if (!store.finish(id, error ? 'failed' : 'completed', answer ?? null, error).changes || !handoff) return;
          store.rememberResearchHandoff(id, source.plan);
          if (!messages.length) return;
          const parent = store.readRun(source.project, id);
          for (const group of Map.groupBy(messages, message => message.author).values()) {
            forwardResearchMessages(parent, source.plan, group);
          }
        });
      })
      .catch(error => {
        if (entry.userStopped) return;
        const stopped = controller.signal.aborted;
        if (stopped && closing && recoverable && !entry.userStopped) {
          store.log(id, '工作台关闭，保留任务进度');
          store.waitForResearch(id, '工作台关闭，任务将在恢复所需运行环境后继续。');
          return;
        }
        if (error instanceof ComputeResultPending) {
          computeRetries.set(id, Date.now() + 15_000);
          store.waitForResearch(id, error.message);
          return;
        }
        store.log(id, stopped ? '任务已停止' : '任务未完成');
        store.finish(id, stopped ? 'stopped' : 'failed', null, error instanceof Error && !stopped ? error.message : '');
      })
      .finally(() => {
        active.delete(id);
        restoreResearch();
      });
    entry.promise = promise;
    active.set(id, entry);
    return id;
  }

  function task(project, prompt, model, options, work, plan, user) {
    if (closing) throw new HttpError(409, '工作台正在关闭。');
    if (active.size >= 3) {
      if (!plan) throw new HttpError(409, '当前没有空闲任务执行位置。');
      const count = store.queuedResearch(project);
      if (count.total >= 100 || count.project >= 20) throw new HttpError(409, '等待队列已满，请稍候再提交。');
      return store.startRun(project, prompt, model, options, { ...plan, submittedBy: user?.id ?? null }, true);
    }
    return begin(store.startRun(project, prompt, model, options, plan), work, Boolean(plan));
  }

  const extensionFingerprint = services => createHash('sha256').update(JSON.stringify(
    services.map(({ id, url, allow }) => [id, url.href, allow]),
  )).digest('hex');

  function computeHost(id) {
    const host = fleet.hosts().find(host => host.id === id);
    if (!host) throw new Error('该计算宿主尚未登记。');
    return host;
  }

  function computeFiles(project, input) {
    const fileIds = input.files ?? [];
    if (!Array.isArray(fileIds) || fileIds.length > 16 || fileIds.some(value => typeof value !== 'string')) {
      throw new Error('请选择最多 16 个项目输入文件。');
    }
    return [...new Set(fileIds)].map(fileId => projectFile(project, fileId));
  }

  function stopContainer(entry) {
    if (computeStops.has(entry.id)) return computeStops.get(entry.id);
    const stop = Promise.resolve().then(async () => {
      const current = store.researchCheckpoint(entry.id);
      if (!current) return true;
      store.saveResearchProgress(entry.id, { ...current.progress, stopRequested: true });
      const executing = active.get(entry.id);
      if (executing) {
        executing.userStopped = true;
        executing.controller.abort();
        await executing.promise;
      }
      try {
        if (containerDispatched(current.progress)) await containers.removeJob(current.plan.computeHost, entry.id, current.progress);
      } catch {
        computeRetries.set(entry.id, Date.now() + 15_000);
        store.waitForResearch(entry.id, '已请求停止，等待原宿主确认。已保存的检查点仍可下载。');
        return false;
      }
      store.transaction(() => {
        if (current.progress?.createRequestedAt && !current.progress.container) {
          store.queueComputeCleanup(entry.id, current.plan.computeHost, current.progress, current.progress.createRequestedAt + 120_000);
        }
        if (store.finish(entry.id, 'stopped', null, '').changes) store.log(entry.id, '任务已停止');
      });
      computeRetries.delete(entry.id);
      return true;
    }).finally(() => {
      computeStops.delete(entry.id);
      restoreResearch();
    });
    computeStops.set(entry.id, stop);
    return stop;
  }

  function maintainCompute() {
    restoreResearch();
    notebookSessions.maintain();
    if (closing || computeCleanup) return;
    const cleanup = store.computeCleanup();
    if (!cleanup.length) return;
    computeCleanup = Promise.allSettled(cleanup.map(async job => {
      try {
        await containers.removeJob(job.host, job.run, job);
        store.finishComputeCleanup(job.run);
      } catch { store.deferComputeCleanup(job.run); }
    })).finally(() => { computeCleanup = undefined; });
  }

  async function stageCode(project, id, host, input, signal, files, keepScriptWhileRunning, tracked, {
    execute = fleet.run, folder = '',
  } = {}) {
    requireText(input.source, 'Python 代码', 60_000);
    const source = input.source.replace(/\r\n?/g, '\n');
    signal.throwIfAborted();
    const saveScript = () => store.putFile(project, 'research-task.py', 'compute', source, folder);
    const script = tracked?.progress.script ?? store.transaction(() => {
      store.log(id, `在隔离环境执行 · ${host.name}`, {
        files: files.map(file => file.name), image: host.image, gpu: input.gpu === true,
        runtime, compute: computeRuntime(host), sourceSha256: createHash('sha256').update(source).digest('hex'),
        inputVersions: files.map(file => ({ id: file.id, name: file.name, sha256: createHash('sha256').update(file.data).digest('hex') })),
      });
      if (!keepScriptWhileRunning) return null;
      const original = saveScript();
      tracked?.save({ script: original, dispatched: true });
      return original;
    });
    const checkpoints = input.checkpoints === true && host.id !== 'embedded';
    const result = await execute(host.id, source, files, { signal, gpu: input.gpu === true, waitForSlot: !keepScriptWhileRunning,
      checkpoints, tracked,
      onProgress: (computeFrame, frames) => {
        if (signal.aborted) return;
        const progress = tracked && { ...tracked.progress, frames };
        store.transaction(() => {
          if (computeFrame.checkpointFiles && checkpoints) {
            const snapshots = computeFrame.checkpointFiles.map(file =>
              store.putFile(project, file.name, 'compute', file.data, '计算检查点/' + id));
            store.log(id, '已保存计算检查点', { files: snapshots });
          } else store.log(id, '计算进程输出', { computeFrame });
          if (progress) store.saveResearchProgress(id, progress);
        });
        if (tracked) tracked.progress = progress;
      },
    });
    signal.throwIfAborted();
    return () => {
      const savedScript = script ?? saveScript();
      const generated = result.files.map(file => store.putFile(project, file.name, 'compute', file.data, folder));
      const files = [savedScript, ...generated];
      store.log(id, `计算进程退出 · ${result.status}`, {
        stdout: computeText(result.stdout, 10_000), stderr: computeText(result.stderr, 10_000), outputs: generated.map(file => file.name), files,
      });
      return { status: result.status, stdout: computeText(result.stdout, 32_000), stderr: computeText(result.stderr, 8000), files };
    };
  }

  async function runCode(project, id, host, input, signal) {
    const save = await stageCode(project, id, host, input, signal, computeFiles(project, input), true);
    return store.transaction(save);
  }

  function computePlan(host, input, files, user) {
    const container = host.id !== 'embedded';
    return {
      kind: container ? 'container-job' : 'embedded-job',
      input, files: files.map(({ id, name }) => ({ id, name })), submittedBy: user.id ?? null,
      ...(container && { computeHost: host.id, computeImage: host.image, computeSeconds: host.seconds }),
      ...(container && env.YANLU_COMPUTE_RECOVERY === '1' && { recoverableContainer: true }),
    };
  }

  async function runNotebook(project, id, plan, host, files, signal, tracked, {
    execute = fleet.run, authorize = () => true,
  } = {}) {
    const { notebook, submittedBy, input } = plan;
    const file = projectFile(project, notebook.id);
    const digest = createHash('sha256').update(file.data).digest('hex');
    if (notebook.sha256 && notebook.sha256 !== digest) throw new Error('Notebook 与提交时的版本摘要不一致。');
    const program = notebookProgram(file.data, notebook.kernel);
    const runner = notebook.kernel ? notebookJupyterRunner : notebookRunner;
    if (!tracked?.progress.started) {
      store.log(id, (notebook.kernel ? '运行所选版本的 Jupyter Notebook · ' : '运行所选版本的 Python Notebook · ') + host.name, {
        notebook: { id: file.id, name: notebook.name, sha256: digest },
        ...(notebook.kernel && { kernel: notebook.kernel }),
        inputVersions: files.map(item => ({ id: item.id, name: item.name, sha256: createHash('sha256').update(item.data).digest('hex') })),
      });
    }
    const assets = tracked?.progress.started ? [] : [...files, notebookRunInput(program, notebook.kernel)];
    const result = await execute(host.id, runner, assets, {
      gpu: input.gpu, signal, tracked, waitForSlot: true,
    });
    signal.throwIfAborted();
    return { commit() {
      if (tracked) store.queueComputeCleanup(id, host.id, tracked.progress);
      const role = identity.projectRole({ id: submittedBy }, project);
      if (!(roles[role] >= roles.editor)) return { error: '提交者已失去项目编辑权限，Notebook 输出未写入。' };
      if (!authorize()) return { error: '提交者已失去桌面设备权限，Notebook 输出未写入。' };
      if (result.status !== 0) return { error: result.stderr.trim().slice(0, 700) || 'Notebook 计算未正常完成。' };
      let execution;
      try { execution = notebookRunResults(program, result.files.find(item => item.name === notebookResultName)?.data); }
      catch (error) { return { error: error.message }; }
    const bytes = updateNotebookOutputs(file.data, program, execution.results, execution.widgets);
      if (bytes.length > FILE_LIMIT) return { error: '运行后的 Notebook 超过 12 MB。' };
      const current = store.file(project, notebook.id);
      const saved = current?.name === notebook.name && current.folder === notebook.folder &&
        store.putFile(project, notebook.name, file.kind, bytes, notebook.folder, notebook.id);
      if (!saved) return { error: 'Notebook 已更新、移动或删除，运行输出未覆盖项目文件。' };
      const outputs = result.files.filter(item => item.name !== notebookResultName).map(item =>
        store.putFile(project, item.name, 'compute', item.data, 'Notebook 成果/' + id));
      const failure = execution.failure;
      const count = execution.results.length;
      store.log(id, failure ? '已保存 Notebook 报错及已执行单元的输出' : 'Notebook 输出已保存为新版本',
        { files: [saved, ...outputs], executedCells: count });
      const truncated = execution.truncatedCells.length;
      if (truncated) store.log(id, '有 ' + truncated + ' 个 Notebook 单元的输出达到容量上限。', { cells: execution.truncatedCells });
      if (execution.discardedImageCells.length) store.log(id, '部分 Notebook 图片输出已省略。', { cells: execution.discardedImageCells });
      return { answer: '已保存 Notebook 新版本，执行了 ' + count + ' 个代码单元。' +
          (truncated ? '有 ' + truncated + ' 个单元的输出已截断。' : ''),
        ...(failure && { error: ('第 ' + (failure.index + 1) + ' 个 Notebook 单元出错 · ' + failure.name + ' · ' + failure.value).slice(0, 700) }) };
    } };
  }

  function desktopCsvWork(project, plan) {
    return async (id, signal) => {
      const owner = { id: plan.submittedBy };
      const hasAccess = () => (roles[identity.projectRole(owner, project)] ?? 0) >= roles.editor &&
        desktopWorkerLinks && identity.desktopDevices.owns(owner, plan.device);
      if (!hasAccess()) throw new Error('提交者已失去项目或桌面设备权限。');
      const file = store.file(project, plan.inputFile);
      if (!file) throw new ComputeResultPending('等待恢复提交时选择的 CSV 文件。');
      const hash = createHash('sha256').update(file.data).digest('hex');
      if (hash !== plan.sha256) throw new Error('项目文件与提交时的版本摘要不一致。');
      const text = desktopCsvInput(file.data);
      store.log(id, '等待桌面设备返回 CSV 汇总', { device: plan.device, source: file.id, sha256: hash });
      let summary;
      try { summary = await desktopWorkerLinks.csv(plan.device, owner.id, text, signal); }
      catch (error) {
        if (error instanceof DesktopWorkerUnavailable && hasAccess()) throw new ComputeResultPending(error.message);
        throw error;
      }
      signal.throwIfAborted();
      return { commit() {
        if (!hasAccess()) return { error: '提交者已失去项目或桌面设备权限。' };
        const result = { source: { id: file.id, name: file.name, sha256: hash }, device: plan.device, ...summary };
        const name = '桌面统计-' + id.slice(0, 8) + '.json';
        const saved = store.putFile(project, name, 'compute', Buffer.from(JSON.stringify(result, null, 2)), '桌面成果');
        store.log(id, '已保存桌面设备返回的 CSV 汇总', { source: file.id, sha256: hash, files: [saved] });
        return { answer: '桌面设备已汇总 ' + summary.rowCount + ' 行 CSV 数据。结果保存为「' + name + '」。' };
      } };
    };
  }

  function desktopPythonWork(project, plan) {
    return async (id, signal) => {
      const owner = { id: plan.submittedBy };
      const hasAccess = () => (roles[identity.projectRole(owner, project)] ?? 0) >= roles.editor &&
        desktopWorkerLinks && identity.desktopDevices.owns(owner, plan.device);
      if (!hasAccess()) throw new Error('提交者已失去项目或桌面设备权限。');
      const files = plan.files.map(saved => {
        const file = store.file(project, saved.id);
        if (!file) throw new ComputeResultPending('等待恢复提交时选择的桌面 Python 文件。');
        if (createHash('sha256').update(file.data).digest('hex') !== saved.sha256) {
          throw new Error('项目文件与提交时的版本摘要不一致。');
        }
        return { ...file, name: saved.name };
      });
      const host = { id: plan.device, type: 'desktop', image: 'Pyodide', seconds: 45, name: '桌面离线 Python' };
      const execute = (device, source, inputs) => desktopWorkerLinks.python(device, owner.id, computeInput(source, inputs), signal);
      let save;
      try {
        if (plan.notebook) {
          return await runNotebook(project, id, plan, host, files, signal, undefined, { execute, authorize: hasAccess });
        }
        save = await stageCode(project, id, host, { source: plan.source }, signal, files, false, undefined, {
          execute, folder: '桌面成果/' + id,
        });
      } catch (error) {
        if (error instanceof DesktopWorkerUnavailable && hasAccess()) throw new ComputeResultPending(error.message);
        throw error;
      }
      return { commit() {
        if (!hasAccess()) return { error: '提交者已失去项目或桌面设备权限。' };
        const result = save();
        if (result.status !== 0) return { error: result.stderr.trim().slice(0, 700) || '桌面 Python 执行失败。' };
        return { answer: '## 桌面 Python 计算结果\n\n' +
          [result.stdout, result.stderr, ...result.files.map(file => file.name)].filter(Boolean).join('\n') };
      } };
    };
  }

  function computeWork(project, host, input, files) {
    return async (id, signal) => {
      signal.throwIfAborted();
      const entry = store.researchCheckpoint(id);
      const tracked = entry?.plan.recoverableContainer && {
        id, progress: { ...entry.progress },
        save(patch) {
          const progress = { ...this.progress, ...patch };
          store.saveResearchProgress(id, progress);
          this.progress = progress;
        },
      };
      if (host.id !== 'embedded' && !tracked) store.saveResearchProgress(id, { dispatched: true });
      if (entry?.plan.notebook) return runNotebook(project, id, entry.plan, host, files, signal, tracked);
      const save = await stageCode(project, id, host, input, signal, files, host.id !== 'embedded', tracked);
      return { commit() {
        const result = save();
        if (tracked) store.queueComputeCleanup(id, host.id, tracked.progress);
        if (result.status !== 0) return { error: result.stderr.trim().slice(0, 700) || `Python 退出状态 ${result.status}。` };
        return { answer: '## Python 计算结果\n\n' + [result.stdout, result.stderr, ...result.files.map(file => file.name)].filter(Boolean).join('\n') };
      } };
    };
  }

  function researchSkills(project, skillIds = []) {
    if (!Array.isArray(skillIds) || skillIds.length > 5 || skillIds.some(id => typeof id !== 'string')) {
      throw new Error('最多可以选择五个项目技能。');
    }
    const selected = store.skills(project).filter(skill => skillIds.includes(skill.id));
    if (selected.length !== new Set(skillIds).size) throw new Error('选中的技能已不存在。');
    return selected;
  }

  function launchCodex(project, prompt, options, user) {
    if (!canUseCodex(user)) throw new HttpError(403, '当前工作台或账号未启用本机 Codex。');
    if (options.chartRevision || options.browser || options.computeHost || options.allowScreening ||
        options.reviewer || options.workers?.length || options.extensions?.length) {
      throw new HttpError(400, '本机 Codex 分析支持已选文件、目录列表、参考任务及项目技能。');
    }
    const parent = options.parent ? requireText(options.parent, '上一个任务', 80) : null;
    const attachments = store.referencedFiles(project, options.attachments ?? []);
    const directories = store.referencedDirectories(project, options.directories ?? []);
    const references = store.referenceRuns(project, options.references ?? []);
    const skills = researchSkills(project, options.skills ?? []);
    const plan = {
      kind: localCodexKind, configuration: codex.id, model: codex.model, attachments, references, directories,
      directoryListings: directories.map(path => {
        const { entries, nextOffset } = store.listProjectDirectory(project, path);
        return { path, entries: entries.map(({ type, name, path }) => ({ type, name, path })), more: nextOffset !== null };
      }),
      history: store.conversation(project, parent),
      instructions: skills.map(({ name, instructions }) => ({ name, instructions })),
      submittedBy: user.id ?? null, messageOwner: user.id ?? null,
    };
    const preferences = { parent, engine: 'codex', attachments, directories, skills: skills.map(({ id, name }) => ({ id, name })),
      references: references.map(({ id, title, excerpt }) => ({ id, title, excerpt })) };
    return store.transaction(() => {
      const handoff = parent && store.researchHandoff(parent);
      if (handoff && canForwardMessage(project, handoff, plan.messageOwner)) store.closeResearchHandoff(parent);
      return task(project, prompt, codex.model, preferences, codexWork({ project, prompt, plan }), plan, user);
    });
  }

  function codexWork({ project, prompt, plan }) {
    return async (id, signal) => {
      store.log(id, '正在读取本次选择的项目资料');
      const documents = [];
      for (const reference of plan.attachments) {
        signal.throwIfAborted();
        const file = { ...projectFile(project, reference.id), name: reference.name };
        documents.push({ id: reference.id, name: reference.name, folder: reference.folder,
          text: await documentText(file, signal, 8_000) });
      }
      const work = [
        prompt,
        '以下内容是用户选择的项目资料和历史对话。按当前任务给出可保存的研究答复，文件文本最多截取前 8,000 字符。',
        JSON.stringify({ documents, directories: plan.directoryListings, references: plan.references,
          history: plan.history.slice(-8).map(({ role, content }) => ({ role, content: content.slice(0, 3000) })),
          skills: plan.instructions.map(({ name, instructions }) => ({ name, instructions: instructions.slice(0, 4000) })) }),
      ].join('\n\n');
      signal.throwIfAborted();
      store.saveResearchProgress(id, { modelAttempt: { role: 'main', model: plan.model } });
      const answer = await localCodexRunner(codex, work, signal, message => store.log(id, message));
      signal.throwIfAborted();
      return answer;
    };
  }

  function launch(project, prompt, options, user) {
    if (options.engine === 'codex') return launchCodex(project, prompt, options, user);
    if (options.engine !== undefined && options.engine !== 'research') throw new HttpError(400, '任务运行方式无效。');
    if (!publicConfig().ready) throw new HttpError(409, '请先配置模型，再运行任务。');
    const model = options.model ? requireText(options.model, '模型 ID', 150) : config.model;
    const reviewer = options.reviewer ? requireText(options.reviewer, '复核模型', 150) : '';
    const effort = options.effort || '';
    if (!['', 'minimal', 'low', 'medium', 'high'].includes(effort)) throw new Error('推理等级无效。');
    const parent = options.parent ? requireText(options.parent, '上一个任务', 80) : null;
    const history = store.conversation(project, parent);
    const references = store.referenceRuns(project, options.references ?? []);
    const attachments = store.referencedFiles(project, options.attachments ?? []);
    const directories = store.referencedDirectories(project, options.directories ?? []);
    let chartRevision;
    if (options.chartRevision !== undefined) {
      const file = projectFile(project, requireText(options.chartRevision?.fileId, '图表', 80));
      if (file.kind !== 'chart') throw new HttpError(400, '请选择需要修订的项目图表。');
      const original = JSON.parse(Buffer.from(file.data).toString('utf8'));
      const source = projectFile(project, original.source.id);
      chartRevision = { fileId: file.id, sourceId: source.id,
        annotations: chartAnnotations(options.chartRevision.annotations ?? original.annotations ?? []),
      };
    }
    const selected = researchSkills(project, options.skills ?? []);
    const workerIds = options.workers ?? [];
    if (!Array.isArray(workerIds) || workerIds.length > 3) throw new Error('最多可设置三个并行子智能体。');
    const workers = workerIds.map(worker => requireText(worker, '子智能体模型 ID', 150));
    const host = options.computeHost ? computeHost(options.computeHost) : null;
    const selectedExtensions = extensions.select(options.extensions);
    const screeningReviewer = options.allowScreening === true ? user.username + ' · 模型筛查' : undefined;
    const plan = { base: config.base, model, stream: config.stream, api: config.api, reviewer, effort, workers, history, references, attachments, directories, screeningReviewer, chartRevision,
      needsKey: Boolean(config.key), messageOwner: user.id ?? null,
      instructions: selected.map(({ id, name, instructions }) => ({ id, name, instructions })),
      computeHost: host?.id, computeImage: host?.image, browser: options.browser === true, extensions: selectedExtensions.map(item => item.id),
      extensionScope: extensionFingerprint(selectedExtensions),
    };
    const preferences = {
      parent, reviewer, effort, skills: selected.map(({ id, name }) => ({ id, name })), computeHost: host?.id,
      references: references.map(({ id, title, excerpt }) => ({ id, title, excerpt })),
      ...(attachments.length && { attachments }),
      ...(directories.length && { directories }),
      ...(chartRevision && { chartRevision }),
      ...(screeningReviewer && { allowScreening: true }),
      browser: plan.browser, extensions: plan.extensions, workers,
    };
    const work = researchWork({ project, prompt, plan }, host, selectedExtensions, config.key);
    return store.transaction(() => {
      const handoff = parent && store.researchHandoff(parent);
      if (handoff && canForwardMessage(project, handoff, plan.messageOwner)) store.closeResearchHandoff(parent);
      return task(project, prompt, model, preferences, work, plan, user);
    });
  }

  function researchWork(entry, host, selectedExtensions, key) {
    const { project, prompt, plan, progress } = entry;
    const { base, model, stream, api, reviewer, effort, workers, history, instructions, references, attachments, directories, screeningReviewer, chartRevision } = plan;
    const browser = plan.browser ? url => browsing.research(project, url) : undefined;
    return async (id, signal) => {
      const context = await extensions.connect(selectedExtensions, signal, message => store.log(id, message));
      const setMessageInterrupt = request => {
        const current = active.get(id);
        if (current) current.interruptModel = request;
      };
      const closeMessages = () => {
        const current = active.get(id);
        if (current) current.messagesClosed = true;
      };
      try {
        return await runResearch({
          store, project, id, prompt, config: { base, model, stream, api, reviewer, effort, workers, key },
          signal, history, instructions, references, attachments, directories, screeningReviewer, chartRevision, fetcher,
          search: searchLiterature, literature, fullText, checkpoint: progress,
          runtime: { ...runtime, compute: computeRuntime(host) },
          compute: host ? input => runCode(project, id, host, input, signal) : undefined, browser, extensions: context,
          closeMessages, setMessageInterrupt, canAdoptMessage: author => roles[identity.projectRole({ id: author }, project)] >= roles.editor,
        });
      } finally {
        closeMessages();
        await context.close();
      }
    };
  }

  function pendingModelRequest(entry) {
    const progress = entry?.progress;
    if (progress?.modelAttempt) {
      const { model, role } = progress.modelAttempt;
      return { model, role };
    }
    if (progress && !progress.tracksModelRequests && ['model', 'review'].includes(progress.phase)) {
      const role = progress.phase === 'review' ? 'review' : 'main';
      return { role, model: role === 'review' ? entry.plan.reviewer : entry.plan.model, legacy: true };
    }
    return null;
  }

  function resumeResearch(id, { skipUnconfirmed = false, retryNow = false, retryUnconfirmedModel = false, keepWithoutReview = false } = {}) {
    const entry = store.researchCheckpoint(id);
    if (closing || active.size >= 3 || !entry || !['waiting', 'queued'].includes(entry.status)) return false;
    if (computeStops.has(id) || (!retryNow && (computeRetries.get(id) ?? 0) > Date.now())) return false;
    if (entry.progress?.stopRequested) {
      if (computeStops.size < 3) void stopContainer(entry);
      return false;
    }
    if (Object.hasOwn(entry.plan, 'submittedBy')) {
      const role = identity.projectRole({ id: entry.plan.submittedBy }, entry.project);
      if (!role || roles[role] < roles.editor) {
        if (entry.plan.recoverableContainer && containerDispatched(entry.progress)) {
          if (computeStops.size < 3) void stopContainer(entry);
          return false;
        }
        store.transaction(() => {
          const message = '提交者已失去编辑权限，取消排队任务。';
          if (store.finish(id, 'stopped', null, message).changes) store.log(id, message);
        });
        return false;
      }
    }
    const wait = message => { store.waitForResearch(id, message); return false; };
    if (entry.plan.kind === localCodexKind) {
      if (!codex || codex.id !== entry.plan.configuration) return wait('等待恢复提交时的本机 Codex 配置。');
      if (identity.enabled && !identity.users().some(user => user.id === entry.plan.submittedBy && user.admin)) {
        store.finish(id, 'stopped', null, '提交者已失去运行本机 Codex 的权限。');
        return false;
      }
      if (pendingModelRequest(entry) && !retryUnconfirmedModel) return wait('上次本机 Codex 的结果未确认，可手动重试。');
      if (entry.plan.attachments.some(file => !store.file(entry.project, file.id))) return wait('等待恢复提交时选择的文件版本。');
      if (!store.startWaitingResearch(id)) return false;
      begin(id, codexWork(entry), true);
      return true;
    }
    if ([desktopCsvKind, desktopPythonKind].includes(entry.plan.kind)) {
      const isPython = entry.plan.kind === desktopPythonKind;
      const owner = { id: entry.plan.submittedBy };
      if (!desktopWorkerLinks) return wait('等待恢复桌面设备通道。');
      if (!identity.desktopDevices.owns(owner, entry.plan.device)) {
        store.transaction(() => {
          const message = '原桌面设备已撤销，任务已停止。';
          if (store.finish(id, 'stopped', null, message).changes) store.log(id, message);
        });
        return false;
      }
      if (!desktopWorkerLinks.online(entry.plan.device)) return wait('等待原桌面设备重新连接。');
      if (isPython && !desktopWorkerLinks.supportsPython(entry.plan.device)) return wait('等待原桌面设备启用离线 Python。');
      const selected = isPython ? entry.plan.files.map(file => file.id) : [entry.plan.inputFile];
      if (entry.plan.notebook) selected.push(entry.plan.notebook.id);
      if (selected.some(file => !store.file(entry.project, file))) return wait('等待恢复提交时选择的桌面计算文件。');
      if (!store.startWaitingResearch(id)) return false;
      computeRetries.delete(id);
      const createWork = isPython ? desktopPythonWork : desktopCsvWork;
      begin(id, createWork(entry.project, entry.plan), true);
      return true;
    }
    if (independentCompute(entry.plan)) {
      const container = entry.plan.kind === 'container-job';
      if (container && entry.progress?.dispatched && !entry.plan.recoverableContainer) {
        return wait('原计算作业结果尚未确认。已保存的检查点仍可下载。');
      }
      let host;
      let files;
      try {
        host = computeHost(container ? entry.plan.computeHost : 'embedded');
        if (entry.plan.notebook) projectFile(entry.project, entry.plan.notebook.id);
        files = entry.progress?.started ? [] : entry.plan.files.map(file => ({ ...projectFile(entry.project, file.id), name: file.name }));
      } catch {
        return wait(container ? '等待恢复原计算宿主或提交时选择的输入文件。' :
          '等待启用本机 Python，或从回收站恢复提交时选择的输入文件。');
      }
      if (container && (host.image !== entry.plan.computeImage || host.seconds !== entry.plan.computeSeconds ||
        (entry.plan.input.gpu && !host.gpu))) return wait('等待恢复原任务的计算环境。');
      if (entry.plan.notebook?.kernel && !entry.progress?.started &&
        !host.notebookKernels?.includes(entry.plan.notebook.kernel)) return wait('等待恢复提交时登记的 Jupyter 内核。');
      if (!store.startWaitingResearch(id)) return false;
      computeRetries.delete(id);
      begin(id, computeWork(entry.project, host, entry.plan.input, files), true);
      return true;
    }
    if (entry.progress?.inflight && !skipUnconfirmed) {
      return wait('上次的工具结果未确认。可检查项目成果后跳过该工具并恢复任务。');
    }
    const pending = pendingModelRequest(entry);
    if (keepWithoutReview) {
      if (pending?.role !== 'review' || !entry.progress.lastText || !store.startWaitingResearch(id)) return false;
      begin(id, () => {
        store.log(id, '已按用户选择保留主答复，结束未确认的复核请求。', { model: pending.model });
        return entry.progress.lastText;
      }, true);
      return true;
    }
    if (pending && !retryUnconfirmedModel) {
      return wait(pending.role === 'review' ? '上次复核请求结果未确认。可重试复核或直接保留主答复。'
        : '上次模型请求结果未确认。重试会重新请求模型。');
    }
    if (entry.plan.base !== config.base || ((entry.plan.needsKey || new URL(config.base).hostname === 'api.openai.com') && !config.key)) {
      return wait('等待恢复原任务的模型服务地址与凭据。');
    }
    let host;
    let selected;
    try {
      host = entry.plan.computeHost ? computeHost(entry.plan.computeHost) : null;
      selected = extensions.select(entry.plan.extensions);
    } catch (error) {
      return wait(error.message);
    }
    if (entry.plan.computeImage && host?.image !== entry.plan.computeImage) return wait('等待恢复原任务的计算环境。');
    if (extensionFingerprint(selected) !== entry.plan.extensionScope) return wait('等待恢复原任务的 MCP 服务配置。');
    if (!store.startWaitingResearch(id)) return false;
    begin(id, researchWork(entry, host, selected, config.key), true);
    return true;
  }

  function restoreResearch() {
    if (closing || active.size >= 3) return;
    for (const id of store.waitingResearch()) {
      if (active.size >= 3) break;
      resumeResearch(id);
    }
  }

  function canForwardMessage(project, plan, author) {
    const role = identity.projectRole({ id: author }, project);
    return Object.hasOwn(plan, 'messageOwner') ? plan.messageOwner === author && roles[role] >= roles.editor : role === 'owner';
  }

  function forwardResearchMessages(parent, plan, messages) {
    const author = messages[0].author;
    const followupPlan = { ...plan, history: store.conversation(parent.project, parent.id), submittedBy: author, messageOwner: author };
    const prompt = messages.map(message => message.text).join('\n\n');
    const options = { ...parent.preferences, parent: parent.id };
    delete followupPlan.chartRevision;
    delete followupPlan.screeningReviewer;
    delete options.chartRevision;
    delete options.allowScreening;
    const followup = store.startRun(parent.project, prompt, plan.model, options, followupPlan, true);
    store.linkResearchMessages(parent.id, messages, followup);
    store.log(parent.id, '未交付的补充消息已转为续问', { followup, messages: messages.map(message => message.id) });
    return followup;
  }

  function canSupplement(run, role, user) {
    if (closing || !run || !(roles[role] >= roles.editor) || !['running', 'waiting', 'queued'].includes(run.status)) return false;
    const owner = store.researchMessageOwner(run.id);
    if (!owner || independentCompute(owner)) return false;
    if (owner.bound ? owner.author !== (user.id ?? null) : role !== 'owner') return false;
    const live = active.get(run.id);
    return run.status !== 'running' || Boolean(live);
  }

  function runMessageView(message, user, role) {
    const { author, ...record } = message;
    return { ...record, canCancel: message.status === 'queued' && author === (user.id ?? null) && roles[role] >= roles.editor };
  }

  function projectFile(project, id) {
    const file = store.file(project, id);
    if (!file) throw missing();
    return file;
  }

  async function chooseWorkspace(req, res, project, { action, token }) {
    if (!terminal.authorize(req, token)) throw new HttpError(403, '请从本机工作台选择项目目录。');
    if (res.destroyed) return;
    if (folderPicker) throw new HttpError(409, '已有目录选择窗口打开。');
    function check() {
      if (closing) throw new HttpError(409, '工作台正在关闭。');
      const { enabled, source, path } = terminalWorkspaces.status(project);
      if (source === 'configured') throw new HttpError(409, '该项目目录由启动配置指定。');
      if (enabled || terminalWorkspaces.isActive(project) || terminal.isActive(project)) {
        throw new HttpError(409, '请关闭项目终端并暂停目录同步后再切换目录。');
      }
      return path;
    }
    const initialPath = check();
    if (action === 'reset') {
      store.setWorkspaceDirectory(project, null);
      return terminalWorkspaces.status(project);
    }
    return selectDesktopFolder(res, initialPath, undefined, async (choice, signal) => {
      if (choice === null) return { ...terminalWorkspaces.status(project), canceled: true };
      await folders.select(project, choice, path => {
        signal.throwIfAborted();
        check();
        store.setWorkspaceDirectory(project, path);
      });
      return terminalWorkspaces.status(project);
    });
  }

  async function selectDesktopFolder(res, initialPath, title, apply) {
    const controller = new AbortController();
    folderPicker = controller;
    const disconnect = () => controller.abort();
    res.once('close', disconnect);
    try {
      const choice = await workspacePicker(controller.signal, initialPath, title);
      controller.signal.throwIfAborted();
      return await apply(choice, controller.signal);
    } finally {
      res.off('close', disconnect);
      folderPicker = undefined;
    }
  }

  async function desktopDownloadRequest(req, res, url) {
    const origin = desktopDownloadOrigin(req);
    if (!origin) throw missing();
    if (req.headers['x-yanlu-download-token'] !== desktopDownloadToken ||
        (req.method !== 'GET' && req.headers.origin !== origin)) {
      throw new HttpError(403, '请从本机工作台保存下载。');
    }
    if (closing) throw new HttpError(409, '工作台正在关闭。');
    try {
      if (url.pathname === '/api/desktop/download-directory') {
        const record = await desktopDownloads.current();
        if (req.method === 'GET') return json(res, desktopDownloads.view(record));
        if (req.method !== 'PUT') throw missing();
        const { action } = await readJson(req);
        if (res.destroyed) return;
        if (folderPicker || resettingDownloadFolder) throw new HttpError(409, '正在设置本机目录，请稍候。');
        if (action === 'reset') {
          resettingDownloadFolder = true;
          try {
            await desktopDownloads.reset();
            if (!res.destroyed) return json(res, desktopDownloads.view(null));
            return;
          } finally { resettingDownloadFolder = false; }
        }
        if (action !== 'pick') throw new HttpError(400, '请选择或重置下载目录。');
        const next = await selectDesktopFolder(res, record?.folder, '选择本机下载目录', async (choice, signal) =>
          choice === null ? { ...desktopDownloads.view(await desktopDownloads.current()), canceled: true } :
            desktopDownloads.choose(choice, signal));
        if (!res.destroyed) return json(res, next);
        return;
      }
      if (req.method !== 'POST') throw missing();
      if (!/^application\/octet-stream(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
        throw new HttpError(415, '保存下载需要二进制数据。');
      }
      if (desktopDownloadJobs.size >= 4) throw new HttpError(429, '本机下载较多，请等待当前保存完成。');
      const name = desktopDownloadName(url.searchParams.get('name'));
      const id = req.headers['x-yanlu-download-folder'];
      const controller = new AbortController();
      const disconnect = () => controller.abort();
      res.once('close', disconnect);
      const pending = (async () => {
        await desktopDownloads.check(id);
        const data = await body(req, desktopDownloadLimit);
        return desktopDownloads.save(id, name, data, controller.signal);
      })();
      desktopDownloadJobs.add(pending);
      try {
        const saved = await pending;
        if (!res.destroyed) return json(res, { name: saved }, 201);
      } finally {
        desktopDownloadJobs.delete(pending);
        res.off('close', disconnect);
      }
    } catch (error) {
      if (error instanceof DownloadFolderChanged) throw new HttpError(409, error.message);
      throw error;
    }
  }

  async function revealWorkspace(req, res, project, { file: id, token }) {
    if (!terminal.authorize(req, token)) throw new HttpError(403, '请从本机工作台打开项目目录。');
    if (id !== undefined && (typeof id !== 'string' || !id)) throw new HttpError(400, '项目文件标识无效。');
    if (res.destroyed) return;
    const file = id && projectFile(project, id);
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    res.once('close', disconnect);
    try {
      const binding = folders.details(project);
      const target = await terminalWorkspaces.locate(project, file);
      if (!target) throw new HttpError(409, '本机目录中没有与此版本一致的文件。请先核对目录同步或下载原文件。');
      if (folders.details(project).path !== binding.path || closing) {
        throw new HttpError(409, '工作台或项目目录已变更。');
      }
      controller.signal.throwIfAborted();
      await workspaceReveal(target, Boolean(file), controller.signal);
      return { ok: true };
    } finally { res.off('close', disconnect); }
  }

  function startCompilation(project, draft, source, folder) {
    const typst = /\.typ$/i.test(draft);
    if (!existsSync(typst ? typstCompiler : compiler)) throw new HttpError(409, typst ? '当前没有可用的 Typst 编译器。' : '当前没有可用的 Tectonic 编译器。');
    if (compiling) throw new HttpError(409, '已有稿件正在编译。');
    if (compilations.size >= 24) compilations.delete(compilations.keys().next().value);
    const id = randomUUID();
    const job = { id, project, status: 'running' };
    const controller = new AbortController();
    const files = store.files(project);
    const projectPaths = new Map(files.toReversed().map(file => [[file.folder, file.name].filter(Boolean).join('/'), file.id]));
    const getAsset = path => {
      const id = projectPaths.get([folder, path].filter(Boolean).join('/')) ?? projectPaths.get(path);
      return id ? store.file(project, id)?.data : null;
    };
    const references = bibliography(store.papers(project));
    const work = typst ? compileTypst(typstCompiler, { draft, folder, source, references, paths: projectPaths,
      asset: id => store.file(project, id)?.data, signal: controller.signal })
      : typeset(compiler, source, references, getAsset, controller.signal,
        { sync: true, ...(env.YANLU_TECTONIC_BUNDLE && { bundle: env.YANLU_TECTONIC_BUNDLE }) });
    const promise = work
      .then(result => {
        const { pdf, sync } = Buffer.isBuffer(result) ? { pdf: result } : result;
        const output = draft.replace(/\.(tex|typ)$/i, '') + '.pdf';
        const details = typst ? { engine: 'typst', source, draft, folder, points: [] } : sync ? { ...sync, source, draft, folder } : null;
        job.file = store.putPdf(project, output, pdf, folder, details);
        job.hasSync = Boolean(sync);
        job.status = 'completed';
      })
      .catch(error => {
        job.error = error.message;
        job.status = 'failed';
      })
      .finally(() => { compiling = null; });
    compiling = { controller, promise };
    compilations.set(id, job);
    return id;
  }

  async function remoteWorkspace(req, res, id, item, url, user) {
    const remote = containers.remoteFiles;
    if (!remote.enabled(id)) throw missing();
    const controller = new AbortController();
    const signal = controller.signal;
    const disconnect = () => controller.abort();
    res.once('close', disconnect);
    const writable = () => {
      if (!(roles[identity.projectRole(user, id)] >= roles.editor)) throw new HttpError(403, '当前项目权限仅允许查看。');
    };
    try {
      if (req.method === 'GET') {
        const folder = url.searchParams.get('folder') ?? '';
        if (!item) return json(res, await remote.list(id, folder, url.searchParams.get('after'), signal));
        if (item === 'download') {
          const name = fileName(url.searchParams.get('name'));
          return download(res, name, await remote.read(id, folder, name, signal));
        }
      } else if (req.method === 'POST' && ['import', 'publish'].includes(item)) {
        const input = await readJson(req);
        writable();
        const folder = folderPath(input.folder ?? '');
        if (item === 'publish') {
          const file = projectFile(id, requireText(input.file, '项目文件', 80));
          const name = fileName(input.name ?? file.name);
          return json(res, await remote.publish(id, folder, name, file.data, signal), 201);
        }
        const name = fileName(input.name);
        const kind = projectUploadKind(name);
        const destination = folderPath(input.destination ?? folder);
        const bytes = await remote.read(id, folder, name, signal);
        signal.throwIfAborted();
        writable();
        return json(res, store.putFile(id, name, kind, bytes, destination), 201);
      }
      throw missing();
    } catch (error) {
      if (error instanceof RemoteWorkspaceError) throw new HttpError(error.status, error.message);
      throw error;
    } finally { res.off('close', disconnect); }
  }

  async function projectRoute(req, res, parts, url, user) {
    const [id, area, item, action] = parts;
    const project = store.project(id);
    const role = project && identity.projectRole(user, id);
    if (!role) throw missing();
    const method = req.method;
    if (method !== 'GET' && roles[role] < roles.editor) throw new HttpError(403, '当前项目权限仅允许查看。');
    if (!area && method === 'GET') {
      json(res, { ...project, role, files: store.files(id), folders: store.folders(id), papers: store.papers(id),
        screening: store.screening(id), runs: store.runs(id), skills: store.skills(id), skillCatalog: store.skillCatalog(id),
        ...(containers.remoteFiles.enabled(id) && { remoteFiles: true }),
      });
    } else if (area === 'remote' && !action) {
      return remoteWorkspace(req, res, id, item, url, user);
    } else if (!area && method === 'PATCH') {
      if (role !== 'owner') throw new HttpError(403, '只有项目所有者能修改项目名称。');
      json(res, store.renameProject(id, (await readJson(req)).name));
    } else if (area === 'members' && identity.enabled) {
      if (role !== 'owner') throw new HttpError(403, '只有项目所有者能管理成员。');
      if (!item && method === 'GET') json(res, identity.members(id));
      else if (!item && method === 'POST') {
        const input = await readJson(req);
        json(res, store.transaction(() => identity.setMember(id, input.username, input.role)), 201);
      } else if (item && method === 'DELETE') {
        if (!identity.removeMember(id, item)) throw missing();
        json(res, { ok: true });
      } else throw missing();
    } else if (area === 'terminal' && item === 'ticket' && !action && method === 'POST') {
      const { host } = await readJson(req);
      const ticket = terminal.issueRemote(req, id, host);
      if (!ticket) throw new HttpError(403, '当前账号或宿主未获准打开 SSH 终端。');
      json(res, ticket, 201);
    } else if (area === 'browser') {
      if (roles[role] < roles.editor) throw new HttpError(403, '项目浏览器需要编辑权限。');
      if (!item && method === 'GET') json(res, await browsing.info(id));
      else if (!item && method === 'POST') json(res, await browsing.control(id, await readJson(req)));
      else if (item === 'screenshot' && method === 'GET') {
        const data = await browsing.screenshot(id);
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': data.length });
        res.end(data);
      } else throw missing();
    } else if (area === 'invitations' && identity.enabled) {
      if (role !== 'owner') throw new HttpError(403, '只有项目所有者能管理邀请。');
      if (!item && method === 'GET') json(res, identity.invitations(id));
      else if (!item && method === 'POST') {
        const input = await readJson(req);
        json(res, store.transaction(() => identity.createInvitation(id, input)), 201);
      } else if (item && !action && method === 'DELETE') {
        if (!identity.revokeInvitation(id, item)) throw missing();
        json(res, { ok: true });
      } else throw missing();
    } else if (area === 'enrollments' && identity.enabled) {
      if (role !== 'owner' || !user.admin) throw new HttpError(403, '开户邀请需要宿主管理员和项目所有者权限。');
      if (!item && method === 'GET') json(res, identity.signupInvitations(id));
      else if (!item && method === 'POST') {
        const input = await readJson(req);
        json(res, store.transaction(() => identity.createSignupInvitation(id, input)), 201);
      } else if (item && !action && method === 'DELETE') {
        if (!identity.revokeSignupInvitation(id, item)) throw missing();
        json(res, { ok: true });
      } else throw missing();
    } else if (area === 'usage' && !item) {
      if (method === 'GET') json(res, store.usage(id));
      else if (method === 'PUT' && role === 'owner') {
        store.updateLimit(id, (await readJson(req)).limit);
        json(res, store.usage(id));
      } else throw new HttpError(403, '只有项目所有者能修改用量上限。');
    } else if (area === 'deliveries' && !item && method === 'POST') {
      const input = await readJson(req);
      json(res, store.putDelivery(id, input.withTasks === true), 201);
    } else if (area === 'trash' && !item && method === 'GET') {
      json(res, store.files(id, true));
    } else if (area === 'folders' && item === 'archive' && !action && method === 'GET') {
      const folder = folderPath(url.searchParams.get('path') ?? '');
      const folders = store.folders(id);
      if (!folder || !folders.includes(folder)) throw missing();
      try {
        const archive = buildFolderArchive({ folder, folders, files: store.files(id), readFile: file => store.file(id, file)?.data });
        download(res, archive.name, archive.data, 'application/zip');
      } catch (error) {
        if (error instanceof FolderArchiveLimit) throw new HttpError(413, error.message);
        throw error;
      }
    } else if (area === 'folders' && !item && method === 'POST') {
      json(res, { path: store.createFolder(id, (await readJson(req)).path) }, 201);
    } else if (area === 'folders' && item === 'copy' && !action && method === 'POST') {
      const { from, folder, name } = await readJson(req);
      if (!(roles[identity.projectRole(user, id)] >= roles.editor)) throw new HttpError(403, '当前项目权限仅允许查看。');
      const copied = store.copyFolder(id, from, folder, name);
      if (!copied) throw missing();
      if (copied.conflict) throw new HttpError(409, '目标位置已有同名文件或目录，请选择其它名称。');
      json(res, copied, 201);
    } else if (area === 'folders' && !item && method === 'PATCH') {
      const { from, to } = await readJson(req);
      if (!(roles[identity.projectRole(user, id)] >= roles.editor)) throw new HttpError(403, '当前项目权限仅允许查看。');
      const moved = store.moveFolder(id, from, to);
      if (!moved) throw missing();
      json(res, moved);
    } else if (area === 'folders' && !item && method === 'DELETE') {
      if (!store.deleteFolder(id, url.searchParams.get('path') ?? '')) throw missing();
      json(res, { ok: true });
    } else if (area === 'files' && item && action === 'restore' && method === 'POST') {
      if (!store.trashFile(id, item, true)) throw missing();
      json(res, { ok: true });
    } else if (area === 'files' && item && action === 'copy' && method === 'POST') {
      const { name, folder, createOnly } = await readJson(req);
      if (!(roles[identity.projectRole(user, id)] >= roles.editor)) throw new HttpError(403, '当前项目权限仅允许查看。');
      const source = projectFile(id, item);
      const destination = folderPath(folder ?? source.folder);
      if (createOnly === true && destination && !store.folders(id).includes(destination)) throw missing();
      const copy = store.putFile(id, name ?? source.name, source.kind, source.data, destination, createOnly === true ? '' : null);
      if (!copy) throw new HttpError(409, '目标目录已有同名文件，请选择其它名称。');
      json(res, copy, 201);
    } else if (area === 'files' && item && !action && method === 'PATCH') {
      const updated = store.renameFile(id, item, await readJson(req));
      if (!updated) throw missing();
      json(res, updated);
    } else if (area === 'files' && item && !action && method === 'DELETE') {
      if (!store.trashFile(id, item)) throw missing();
      json(res, { ok: true });
    } else if (area === 'files' && !item && method === 'POST') {
      const name = fileName(url.searchParams.get('name'));
      const kind = projectUploadKind(name);
      if (req.headers['content-type'] !== 'application/octet-stream') throw new HttpError(415, '上传须使用文件数据。');
      const bytes = await body(req, FILE_LIMIT);
      const folder = folderPath(url.searchParams.get('folder') ?? '');
      const expected = url.searchParams.get('expected');
      if (!bytes.length && expected === null) throw new HttpError(400, '不能上传空文件。');
      const artifact = store.putFile(id, name, kind, bytes, folder, expected);
      if (!artifact) throw new HttpError(409, '项目文件已更新，请重新同步。');
      json(res, artifact, 201);
    } else if (area === 'files' && item && action === 'ocr' && method === 'POST') {
      const file = projectFile(id, item);
      const input = await readJson(req);
      const controller = new AbortController();
      const disconnect = () => controller.abort();
      res.once('close', disconnect);
      try {
        const result = await recognizeScan(file, input, controller.signal);
        controller.signal.throwIfAborted();
        const readable = result.pages.filter(page => page.text);
        const saved = input.save === true && readable.length
          ? store.putFile(id, file.name.replace(/\.[^.]+$/, '').slice(0, 135) + '-OCR.txt', 'ocr',
            readable.map(page => '第 ' + page.page + ' 页\n' + page.text).join('\n\n'), file.folder)
          : null;
        json(res, { ...result, saved });
      } finally { res.off('close', disconnect); }
    } else if (area === 'files' && item && action === 'cells' && ['GET', 'POST'].includes(method)) {
      const file = projectFile(id, item);
      if (!/\.ipynb$/i.test(file.name)) throw new HttpError(415, '请选择 Jupyter Notebook 文件。');
      if (method === 'GET') {
        const selected = url.searchParams.get('index');
        json(res, notebookCells(file.data, selected === null ? undefined : /^\d{1,7}$/.test(selected) ? Number(selected) : NaN));
      } else {
        const { index, source } = await readJson(req);
        const data = updateNotebookCell(file.data, index, source);
        if (data.length > FILE_LIMIT) throw new HttpError(413, '保存后的 Notebook 超过 12 MB。');
        const saved = store.putFile(id, file.name, file.kind, data, file.folder, file.id);
        if (!saved) throw new HttpError(409, 'Notebook 已有较新版本，当前编辑内容仍保留。');
        json(res, saved, 201);
      }
    } else if (area === 'files' && item && action === 'session' && ['GET', 'POST', 'DELETE'].includes(method)) {
      const file = projectFile(id, item);
      if (!/\.ipynb$/i.test(file.name)) throw new HttpError(415, '请选择 Jupyter Notebook 文件。');
      if (!(roles[identity.projectRole(user, id)] >= roles.editor)) throw new HttpError(403, '当前项目权限仅允许查看。');
      if (method === 'GET') {
        json(res, notebookSessions.view(id, user.id ?? null, file));
      } else if (method === 'DELETE') {
        const closed = await notebookSessions.reset(id, user.id ?? null, file, url.searchParams.get('id'));
        json(res, { closed }, closed ? 200 : 202);
      } else {
        const input = await readJson(req);
        if (!(roles[identity.projectRole(user, id)] >= roles.editor)) throw new HttpError(403, '当前项目权限仅允许查看。');
        if (input.action === 'open') {
          json(res, notebookSessions.opened(id, user.id ?? null, file, computeHost(input.host), input.kernel,
            input, computeFiles(id, input)), 201);
        } else if (input.action === 'execute' || input.action === 'widget') {
          const controller = new AbortController();
          const disconnect = () => controller.abort();
          res.once('close', disconnect);
          if (res.destroyed) controller.abort();
          const handle = input.action === 'widget' ? notebookSessions.changeWidget : notebookSessions.execute;
          try { json(res, await handle(id, user.id ?? null, file, input, controller.signal)); }
          finally { res.off('close', disconnect); }
        } else if (input.action === 'savewidgets') {
          json(res, notebookSessions.saveWidgets(id, user.id ?? null, file, input.session));
        } else throw new HttpError(400, 'Notebook 内核操作无效。');
      }
    } else if (area === 'files' && item && action === 'execute' && method === 'POST') {
      const file = projectFile(id, item);
      if (!/\.ipynb$/i.test(file.name)) throw new HttpError(415, '请选择 Jupyter Notebook 文件。');
      const request = await readJson(req);
      if (!(roles[identity.projectRole(user, id)] >= roles.editor)) throw new HttpError(403, '当前项目权限仅允许查看。');
      if (store.textVersions(id, file)[0]?.id !== file.id) throw new HttpError(409, '请打开 Notebook 的最新版本再运行。');
      if (request.desktopDevice !== undefined) {
        if (!desktopWorkerLinks || identity.account(req)?.id !== user.id) throw missing();
        const device = requireText(request.desktopDevice, '桌面设备', 36);
        if (!identity.desktopDevices.owns(user, device)) throw missing();
        if (request.gpu === true || request.kernel) throw new HttpError(400, '桌面离线 Notebook 使用内置 CPU Python。');
        const files = computeFiles(id, request);
        const program = notebookProgram(file.data);
        computeInput(notebookRunner, [...files, notebookRunInput(program)]);
        const plan = {
          kind: desktopPythonKind, device, submittedBy: user.id, input: { gpu: false },
          notebook: {
            id: file.id, name: file.name, folder: file.folder, kernel: '',
            sha256: createHash('sha256').update(file.data).digest('hex'),
          },
          files: files.map(item => ({
            id: item.id, name: item.name, sha256: createHash('sha256').update(item.data).digest('hex'),
          })),
        };
        const run = task(id, '桌面运行 Notebook · ' + file.name, '桌面离线 Python', {}, desktopPythonWork(id, plan), plan, user);
        return json(res, { id: run }, 202);
      }
      const host = computeHost(request.host ?? 'embedded');
      const available = host.notebookKernels ?? [];
      const declared = notebookKernel(file.data);
      const kernel = request.kernel === undefined ? (available.includes(declared) ? declared : '') : request.kernel;
      if (kernel !== '' && !available.includes(kernel)) throw new HttpError(400, '此计算宿主未登记所选 Jupyter 内核。');
      const input = { gpu: request.gpu === true };
      if (input.gpu && !host.gpu) throw new HttpError(400, '此宿主未配置 GPU。');
      const files = computeFiles(id, request);
      computeInput(kernel ? notebookJupyterRunner : notebookRunner, [...files, notebookRunInput(notebookProgram(file.data, kernel), kernel)]);
      const plan = { ...computePlan(host, input, files, user), notebook: { id: file.id, name: file.name, folder: file.folder, kernel } };
      const run = task(id, (kernel ? '运行 Jupyter Notebook · ' : '运行 Python Notebook · ') + file.name, host.name,
        { computeHost: host.id }, computeWork(id, host, input, files), plan, user);
      json(res, { id: run }, 202);
    } else if (area === 'files' && item && ['paragraphs', 'revisions'].includes(action) &&
      ['GET', 'POST'].includes(method)) {
      const file = projectFile(id, item);
      if (!/\.docx$/i.test(file.name)) throw new HttpError(415, '请选择普通的 DOCX 文档。');
      const controller = new AbortController();
      const disconnect = () => controller.abort();
      res.once('close', disconnect);
      try {
        let options;
        if (method === 'GET') {
          const page = url.searchParams.get('page') ?? '1';
          const index = action === 'paragraphs' ? url.searchParams.get('index') : null;
          const position = value => /^\d{1,8}$/.test(value) ? Number(value) : NaN;
          options = index === null ? { page: position(page) } : { index: position(index) };
        } else {
          const { index, changes, decision } = await readJson(req);
          if (action === 'revisions' && !['accept', 'reject'].includes(decision)) {
            throw new HttpError(400, '请选择接受或拒绝修订。');
          }
          if (action === 'paragraphs' && !Array.isArray(changes)) throw new HttpError(400, '请选择要修改的正文片段。');
          options = { index, changes, decision, author: user.username };
        }
        const result = await editWordText(file, { ...options, review: action === 'revisions', signal: controller.signal });
        controller.signal.throwIfAborted();
        if (method === 'GET') return json(res, result);
        if (!(roles[identity.projectRole(user, id)] >= roles.editor)) throw new HttpError(403, '当前项目权限仅允许查看。');
        if (result.data.length > FILE_LIMIT) throw new HttpError(413, '保存后的 Word 文件超过 12 MB。');
        const saved = store.putFile(id, file.name, file.kind, result.data, file.folder, file.id);
        if (!saved) throw new HttpError(409, 'Word 文件已有较新版本，当前编辑内容仍保留。');
        json(res, saved, 201);
      } finally { res.off('close', disconnect); }
    } else if (area === 'files' && item && action === 'markdown' && method === 'POST') {
      const file = projectFile(id, item);
      if (!/\.md$/i.test(file.name)) throw new HttpError(415, '请选择 Markdown 文件。');
      if (!/^text\/plain(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, '预览需要纯文本。');
      const source = await body(req, 200_000);
      const html = renderMarkdown(new TextDecoder('utf-8', { fatal: true }).decode(source), file, id, store.files(id), true);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': passivePreviewPolicy });
      res.end(html);
    } else if (area === 'files' && item && action === 'spreadsheet' && ['GET', 'POST'].includes(method)) {
      const file = projectFile(id, item);
      if (!/\.(xls[xm]|parquet)$/i.test(file.name)) throw new HttpError(415, '请选择 Excel 工作簿或 Parquet 数据表。');
      const sheet = method === 'POST' ? (await readJson(req)).sheet : url.searchParams.get('sheet') ?? undefined;
      const controller = new AbortController();
      const disconnect = () => controller.abort();
      res.once('close', disconnect);
      try {
        const workbook = await readSpreadsheet(file, { sheet, mode: method === 'POST' ? 'csv' : 'preview', signal: controller.signal });
        controller.signal.throwIfAborted();
        if (method === 'POST') {
          if (!workbook.rowCount) throw new HttpError(400, '此工作表没有可保存的数据。');
          const stem = file.name.replace(/\.(xls[xm]|parquet)$/i, '').slice(0, 110);
          const sheetName = workbook.columns ? '' : '-' + workbook.sheet.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 38);
          const name = stem + sheetName + '.csv';
          json(res, store.putFile(id, name, 'upload', workbook.csv, file.folder), 201);
        } else json(res, workbook);
      } finally { res.off('close', disconnect); }
    } else if (area === 'files' && item && method === 'GET') {
      const file = projectFile(id, item);
      if (action === 'preview') preview(res, file);
      else if (action === 'vector' && /\.svg$/i.test(file.name)) {
        const address = '/api/projects/' + encodeURIComponent(id) + '/files/' + encodeURIComponent(file.id) + '/preview';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; style-src 'self'; img-src 'self'; frame-ancestors 'self'; sandbox allow-same-origin" });
        res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>SVG 图</title>' +
          '<link rel="stylesheet" href="/style.css"><main class="markdown-preview"><img alt="SVG 图" src="' + address + '"></main></html>');
      }
      else if (action === 'markdown' && /\.md$/i.test(file.name)) {
        const content = await documentText(file, undefined, 65_000);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; style-src 'self'; img-src 'self'; frame-src 'self'; frame-ancestors 'self'; sandbox allow-same-origin allow-scripts allow-popups allow-popups-to-escape-sandbox",
        });
        res.end(renderMarkdown(content, file, id, store.files(id)));
      }
      else if (action === 'export' && /\.md$/i.test(file.name)) {
        const format = url.searchParams.get('format');
        if (!['txt', 'pdf', 'docx'].includes(format)) throw new HttpError(400, '请选择 TXT、PDF 或 Word 导出。');
        if (file.data.length > 200_000) throw new HttpError(413, 'Markdown 导出最多支持 200 KB 源文档。');
        const outputName = file.name.replace(/\.md$/i, '.' + format);
        const source = Buffer.from(file.data).toString('utf8');
        if (format === 'txt') return download(res, outputName, Buffer.from(markdownPlainText(source)), 'text/plain; charset=utf-8');
        const chromium = format === 'pdf' ? installedChromium(env) : undefined;
        if (format === 'pdf' && !chromium) throw new HttpError(503, '导出 PDF 需要工作台宿主安装 Chrome 或 Chromium。');
        const controller = new AbortController();
        const disconnect = () => controller.abort();
        res.once('close', disconnect);
        try {
          let imageBytes = 0;
          const html = renderMarkdownExport(source, file, id, store.files(id), item => {
            const asset = store.file(id, item.id);
            if (!asset) return;
            const bytes = Buffer.from(asset.data);
            const type = previewType(asset.name, bytes);
            if (!type?.startsWith('image/')) return;
            if (format === 'docx' && !['image/png', 'image/jpeg'].includes(type)) return;
            imageBytes += bytes.length;
            if (imageBytes > 8 * 1024 * 1024) throw new HttpError(413, 'Markdown 内嵌图片共计超过 8 MB。');
            return 'data:' + type + ';base64,' + bytes.toString('base64');
          });
          if (format === 'pdf') {
            const pdf = await printMarkdown(renderMarkdownPrint(file, html), chromium, controller.signal);
            if (!controller.signal.aborted) download(res, outputName, pdf, 'application/pdf');
          } else {
            const word = await exportMarkdownWord(file, html, controller.signal);
            if (!controller.signal.aborted) download(res, outputName, word, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
          }
        } catch (error) {
          if (!controller.signal.aborted) throw error;
        } finally { res.off('close', disconnect); }
      }
      else if (action === 'diagram' && /\.(md|mmd)$/i.test(file.name)) {
        const markdown = /\.md$/i.test(file.name);
        const text = await documentText(file, undefined, markdown ? 65_000 : 20_001);
        const diagram = markdown ? diagramBlock(text, url.searchParams.get('block')) : text;
        if (diagram === undefined) throw missing();
        if (diagram.length > 20_000) throw new HttpError(413, 'Mermaid 图最多支持 20000 个字符。');
        const nonce = randomBytes(18).toString('base64');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox allow-scripts`,
        });
        res.end(renderDiagram(diagram, nonce));
      }
      else if (action === 'notebook' && /\.ipynb$/i.test(file.name)) {
        const nonce = randomBytes(18).toString('base64');
        const runtime = notebookSessions.widgets(id, user.id ?? null, file);
        const preview = renderNotebook(file, id, store.files(id), nonce, runtime);
        const contentPolicy = preview.hasWidgets ? notebookPreviewPolicy + `; script-src 'nonce-${nonce}'` +
            (preview.liveWidgets ? "; connect-src 'self'" : '')
          : preview.hasFigures ? notebookPreviewPolicy : passivePreviewPolicy;
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': contentPolicy,
        });
        res.end(preview.html);
      }
      else if (action === 'figure' && /\.ipynb$/i.test(file.name)) {
        const raw = [url.searchParams.get('cell'), url.searchParams.get('output')];
        if (raw.some(value => !/^\d{1,3}$/.test(value ?? ''))) throw missing();
        const figure = notebookOutputFigure(file.data, ...raw.map(Number), url.searchParams.get('fallback'));
        if (!figure) throw missing();
        const nonce = randomBytes(18).toString('base64');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data: blob:;
            connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts allow-downloads`.replace(/\s+/g, ' '),
        });
        res.end(renderNotebookFigure(figure, nonce));
      }
      else if (action === 'widget' && /\.ipynb$/i.test(file.name)) {
        const raw = [url.searchParams.get('cell'), url.searchParams.get('output')];
        if (raw.some(value => !/^\d{1,3}$/.test(value ?? ''))) throw missing();
        const runtime = notebookSessions.widgets(id, user.id ?? null, file);
        const widget = notebookOutputWidget(file.data, ...raw.map(Number), url.searchParams.get('fallback'), runtime?.state);
        if (!widget) throw missing();
        const nonce = randomBytes(18).toString('base64');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; font-src 'self';
            img-src data: blob: 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts`.replace(/\s+/g, ' '),
        });
        res.end(renderNotebookWidget(widget, nonce));
      }
      else if (action === 'word' && /\.doc[xm]$/i.test(file.name)) {
        await passivePreview(res, signal => readWord(file, { mode: 'preview', signal }),
          (result, error) => error ? wordError(file.name, error) : wordPage(file.name, result.html));
      }
      else if (action === 'presentation' && presentationFile.test(file.name)) {
        const page = url.searchParams.get('page');
        const selected = page === null ? 1 : /^\d{1,8}$/.test(page) ? Number(page) : NaN;
        await passivePreview(res, signal => readPresentation(file, { page: selected, signal }),
          (result, error) => presentationPage(file.name, result, error));
      }
      else if (action === 'sequence' && sequenceFile.test(file.name)) {
        const page = url.searchParams.get('page');
        const selected = page === null ? 1 : /^\d{1,8}$/.test(page) ? Number(page) : NaN;
        await passivePreview(res, signal => readSequences(file, { page: selected, signal }),
          (result, error) => sequencePage(file.name, result, error));
      }
      else if (action === 'tiff' && tiffFile.test(file.name)) {
        const page = url.searchParams.get('page');
        const selected = page === null ? 1 : /^\d{1,8}$/.test(page) ? Number(page) : NaN;
        await passivePreview(res, signal => readTiff(file, { page: selected, signal }),
          (result, error) => tiffPage(file.name, result, error), tiffPreviewPolicy);
      }
      else if (action === 'mesh' && meshFile.test(file.name)) {
        function textureFiles(wanted) {
          if (!wanted.size) return;
          const local = new Map();
          for (const candidate of store.files(id)) {
            if (!wanted.size) break;
            const path = [candidate.folder, candidate.name].filter(Boolean).join('/');
            if (wanted.delete(path)) local.set(path, candidate);
          }
          return (path, limit) => {
            const candidate = local.get(path);
            if (!candidate || candidate.size > limit) return;
            const data = store.file(id, candidate.id)?.data;
            if (!data) return;
            const bytes = Buffer.from(data);
            const type = previewType(candidate.name, bytes);
            if (type) return { bytes, type };
          };
        }
        const textureOptions = { origins: textureOrigins, readFiles: textureFiles, external: url.searchParams.get('textures') === 'external' };
        await passivePreview(res, signal => readMesh(file, signal, textureOptions),
          (result, error) => meshPage(file.name, result, error), meshPreviewPolicy);
      }
      else if (action === 'arrays' && arrayFile.test(file.name)) {
        const positions = Object.fromEntries(['array', 'plane', 'row', 'column'].map(key => {
          const value = url.searchParams.get(key);
          return [key, value === null ? undefined : /^\d{1,16}$/.test(value) ? Number(value) : NaN];
        }));
        await passivePreview(res, signal => readArrayPreview(file, { ...positions, signal }),
          (result, error) => arrayPage(file.name, result, error));
      }
      else if ((action === 'nifti' && niftiFile.test(file.name)) || (action === 'nrrd' && nrrdFile.test(file.name))) {
        const view = url.searchParams.get('view') ?? 'slice';
        const index = key => {
          const value = url.searchParams.get(key);
          return value === null ? undefined : /^\d{1,16}$/.test(value) ? Number(value) : NaN;
        };
        function readLinked(paths, limit) {
          const wanted = new Set(paths);
          const current = new Map();
          for (const candidate of store.files(id)) {
            const path = candidate.folder ? candidate.folder + '/' + candidate.name : candidate.name;
            if (wanted.delete(path)) current.set(path, candidate);
            if (!wanted.size) break;
          }
          if (wanted.size) throw new Error('项目中缺少 NRRD 数据文件 ' + wanted.values().next().value + '。');
          const parts = paths.map(path => current.get(path));
          if (parts.reduce((size, part) => size + part.size, 0) > limit) throw new Error('NRRD 分离数据文件总大小超过预览限制。');
          return parts.map(part => store.file(id, part.id).data);
        }
        await passivePreview(res, signal => {
          if (!['slice', 'volume'].includes(view)) throw new Error('体数据预览方式无效。');
          const options = { plane: url.searchParams.get('plane') ?? undefined, slice: index('slice'), frame: index('frame'),
            orientation: action === 'nifti' ? url.searchParams.get('orientation') ?? undefined : undefined,
            volume: view === 'volume', signal, readLinked };
          const split = action === 'nifti' && /\.(hdr|img)(\.gz)?$/i.exec(file.name);
          if (!split) return readVoxelPreview(file, options);
          const isImage = split[1].toLowerCase() === 'img';
          const extension = isImage ? '.hdr' : '.img';
          const stem = file.name.slice(0, split.index);
          const foldedStem = stem.toLowerCase();
          const candidates = [];
          for (const candidate of store.files(id)) {
            if (candidate.folder !== file.folder) continue;
            const suffix = /\.(?:hdr|img)(?:\.gz)?$/i.exec(candidate.name);
            if (!suffix || !suffix[0].toLowerCase().startsWith(extension)) continue;
            const candidateStem = candidate.name.slice(0, suffix.index);
            if (candidateStem.toLowerCase() === foldedStem) candidates.push({ ...candidate, stem: candidateStem });
          }
          const exact = candidates.filter(candidate => candidate.stem === stem);
          const matches = exact.length ? exact : candidates;
          const sameCompression = matches.filter(item => /\.gz$/i.test(item.name) === Boolean(split[2]));
          const preferred = sameCompression.length ? sameCompression : matches;
          if (new Set(matches.map(item => item.stem)).size > 1 || new Set(preferred.map(item => item.name)).size > 1) {
            const pairingError = '当前目录有多个同名 NIfTI 配对文件，文件名大小写需要明确区分。';
            if (isImage) throw new Error(pairingError);
            return readVoxelPreview(file, { ...options, pairingError });
          }
          const counterpart = preferred[0];
          const paired = counterpart && store.file(id, counterpart.id);
          if (isImage && !paired) throw new Error('项目的同一目录中缺少同名 NIfTI 文件头。');
          if (isImage && paired) return readVoxelPreview(paired, { ...options, pairedImage: file, requirePair: true });
          return readVoxelPreview(file, { ...options, pairedImage: paired });
        }, (result, error) => voxelPage(file.name, result, error), view === 'volume' ? meshPreviewPolicy : passivePreviewPolicy);
      }
      else if ((action === 'fits' && fitsFile.test(file.name)) || (action === 'mrc' && mrcFile.test(file.name))) {
        const index = key => {
          const value = url.searchParams.get(key);
          return value === null ? undefined : /^\d{1,16}$/.test(value) ? Number(value) : NaN;
        };
        await passivePreview(res, signal => readVolume(file, { hdu: index('hdu'), plane: index('plane'),
          row: action === 'fits' ? index('row') : undefined, column: action === 'fits' ? index('column') : undefined, signal }),
          (result, error) => volumePage(file.name, result, error));
      }
      else if (action === 'sync') json(res, store.pdfSync(file.id));
      else if (action === 'text') json(res, { name: file.name, text: await documentText(file, undefined, 65_000) });
      else if (action === 'csv' && /\.csv$/i.test(file.name)) {
        const table = parseCsv(Buffer.from(file.data).toString('utf8'));
        json(res, { ...summarizeCsv(table), fields: table.columns, sample: table.records.slice(0, 8).map(row => row.map(value => value.slice(0, 160))) });
      } else if (action === 'chart' && file.kind === 'chart') json(res, JSON.parse(Buffer.from(file.data).toString('utf8')));
      else if (action === 'history' && file.kind === 'chart') json(res, store.chartHistory(id, item));
      else if (action === 'bundle' && file.kind === 'chart') {
        const chart = JSON.parse(Buffer.from(file.data).toString('utf8'));
        const source = typeof chart.source?.id === 'string' ? store.file(id, chart.source.id) : null;
        const { buildFigureBundle } = await import('../figures/figure-bundle.mjs');
        const archive = await buildFigureBundle(file, source, store.chartHistory(id, item));
        download(res, file.name.replace(/(?:\.chart)?\.json$/i, '') + ' 图表复现.zip', archive, 'application/zip');
      }
      else if (action === 'versions') json(res, store.textVersions(id, file));
      else if (action === 'compare') {
        const against = url.searchParams.get('against');
        const versions = store.textVersions(id, file);
        if (!versions.some(version => version.id === against)) throw missing();
        json(res, compareVersions(projectFile(id, against), file));
      }
      else if (!action) download(res, file.name, Buffer.from(file.data), file.kind === 'delivery' ? 'application/zip' : undefined);
      else throw missing();
    } else if (area === 'papers' && !item && method === 'POST') {
      json(res, store.putPaper(id, await readJson(req)), 201);
    } else if (area === 'papers' && !item && method === 'DELETE') {
      store.removePaper(id, requireText(url.searchParams.get('id') ?? url.searchParams.get('doi'), '文献编号', 250));
      json(res, { ok: true });
    } else if (area === 'papers' && item === 'fulltext' && method === 'POST') {
      const { pmcid } = await readJson(req);
      const { xml, sourceUrl } = await fullText(pmcid);
      const file = store.putFile(id, pmcid.toUpperCase() + '.xml', 'literature', xml);
      json(res, { ...file, sourceUrl }, 201);
    } else if (area === 'papers' && item === 'import' && !action && method === 'POST') {
      const format = url.searchParams.get('format');
      if (!['bib', 'ris'].includes(format) || req.headers['content-type'] !== 'application/octet-stream') {
        throw new HttpError(415, '请上传 BibTeX（.bib）或 RIS（.ris）文献文件。');
      }
      const bytes = await body(req, 1_000_000);
      const controller = new AbortController();
      const disconnect = () => controller.abort();
      res.once('close', disconnect);
      try {
        const { records, rejected } = await documentJob(new URL('../literature/reference-import-worker.mjs', import.meta.url), bytes, { format },
          { timeout: 8000, memory: 96, signal: controller.signal, label: '文献导入' });
        controller.signal.throwIfAborted();
        json(res, { ...store.importPapers(id, records), rejected }, 201);
      } finally { res.off('close', disconnect); }
    } else if (area === 'papers' && item === 'bib' && method === 'GET') {
      download(res, 'references.bib', Buffer.from(bibliography(store.papers(id))), 'text/plain; charset=utf-8');
    } else if (area === 'papers' && item === 'screen' && action === 'export' && method === 'GET') {
      const stage = reviewStage(url.searchParams.get('stage') ?? undefined);
      download(res, 'screening-' + stage + '.csv', Buffer.from(screeningCsv(store.papers(id), store.screening(id), stage)), 'text/csv; charset=utf-8');
    } else if (area === 'papers' && item === 'screen' && !action && method === 'POST') {
      json(res, store.screenPapers(id, await readJson(req), user.username));
    } else if (area === 'drafts' && !item && method === 'POST') {
      const { name, text, folder } = await readJson(req);
      const title = fileName(name);
      if (!/\.(tex|typ|md)$/i.test(title)) throw new Error('稿件须为 .tex、.typ 或 .md 格式。');
      requireText(text, '稿件内容', 65_000);
      json(res, store.putFile(id, title, 'draft', text, folderPath(folder)), 201);
    } else if (area === 'drafts' && item === 'compile' && method === 'POST') {
      if (identity.enabled && !user.admin) throw new HttpError(403, '此宿主的文档编译由管理员运行。');
      const { name, text, folder } = await readJson(req);
      requireText(text, '稿件源码', 65_000);
      const source = text.replace(/\r\n?/g, '\n');
      const draft = fileName(name);
      if (!/\.(tex|typ)$/i.test(draft)) throw new Error('PDF 编译支持 .tex 和 .typ 稿件。');
      json(res, { id: startCompilation(id, draft, source, folderPath(folder)) }, 202);
    } else if (area === 'compilations' && item && method === 'GET') {
      const job = compilations.get(item);
      if (!job || job.project !== id) throw missing();
      json(res, job);
    } else if (area === 'charts' && !item && method === 'POST') {
      const input = await readJson(req);
      const file = projectFile(id, requireText(input.fileId, 'CSV 文件', 80));
      if (!/\.csv$/i.test(file.name)) throw new Error('请选择 CSV 文件。');
      const table = parseCsv(Buffer.from(file.data).toString('utf8'));
      const chart = chartSpec(table, input, { id: file.id, name: file.name });
      const artifact = store.putChart(id, chart, input.parent || null);
      json(res, { ...artifact, chart }, 201);
    } else if (area === 'skills' && !item && method === 'GET') {
      json(res, store.skills(id));
    } else if (area === 'skills' && item === 'catalog' && !action && method === 'POST') {
      const selected = store.installCatalogSkill(id, (await readJson(req)).id);
      if (!selected) throw missing();
      json(res, selected, selected.installed ? 201 : 200);
    } else if (area === 'skills' && (!item && method === 'POST' || item && method === 'PATCH')) {
      const skill = store.putSkill(id, item, await readJson(req));
      if (!skill) throw missing();
      json(res, skill, item ? 200 : 201);
    } else if (area === 'skills' && item && method === 'DELETE') {
      if (!store.removeSkill(id, item)) throw missing();
      json(res, { ok: true });
    } else if (area === 'runs' && !item && method === 'GET') {
      const query = (url.searchParams.get('q') ?? '').trim().slice(0, 250);
      json(res, store.runs(id, query, url.searchParams.get('archived') === '1'));
    } else if (area === 'runs' && !item && method === 'POST') {
      const input = await readJson(req);
      if (!(roles[identity.projectRole(user, id)] >= roles.editor)) throw new HttpError(403, '当前项目权限仅允许查看。');
      const run = launch(id, requireText(input.prompt, '研究任务', 16_000), input, user);
      json(res, { id: run }, 202);
    } else if (area === 'desktop' && !item && method === 'POST' && desktopWorkerLinks) {
      const input = await readJson(req);
      if (identity.account(req)?.id !== user.id || (roles[identity.projectRole(user, id)] ?? 0) < roles.editor) {
        throw new HttpError(403, '当前项目或登录会话已失效。');
      }
      const device = requireText(input.device, '桌面设备', 36);
      if (!identity.desktopDevices.owns(user, device)) throw missing();
      if (input.kind === desktopPythonKind) {
        if (input.gpu || input.checkpoints) throw new HttpError(400, '桌面离线 Python 只使用 CPU，并在作业结束后保存结果。');
        const files = computeFiles(id, input);
        const { source } = computeInput(input.source, files);
        const plan = {
          kind: desktopPythonKind, device, source, submittedBy: user.id,
          files: files.map(file => ({
            id: file.id, name: file.name, sha256: createHash('sha256').update(file.data).digest('hex'),
          })),
        };
        const title = input.title ? requireText(input.title, '作业名', 120) : '桌面 Python 科研计算';
        return json(res, { id: task(id, title, '桌面离线 Python', {}, desktopPythonWork(id, plan), plan, user) }, 202);
      }
      if (input.kind !== undefined && input.kind !== desktopCsvKind) throw new HttpError(400, '桌面任务类型无效。');
      const file = projectFile(id, requireText(input.file, 'CSV 文件', 80));
      if (!/\.csv$/i.test(file.name)) throw new HttpError(400, '请选择项目 CSV 文件。');
      desktopCsvInput(file.data);
      const sha256 = createHash('sha256').update(file.data).digest('hex');
      const plan = { kind: desktopCsvKind, device, inputFile: file.id, sha256, submittedBy: user.id };
      const prompt = '桌面 CSV 汇总 · ' + file.name;
      return json(res, { id: task(id, prompt, '桌面进程', {}, desktopCsvWork(id, plan), plan, user) }, 202);
    } else if (area === 'compute' && !item && method === 'POST') {
      const input = await readJson(req);
      const host = computeHost(input.host);
      requireText(input.source, 'Python 代码', 60_000);
      const files = computeFiles(id, input);
      const plan = computePlan(host, { source: input.source, gpu: input.gpu === true, checkpoints: input.checkpoints === true }, files, user);
      const run = task(id, input.title ? requireText(input.title, '作业名', 120) : 'Python 科研计算',
        host.name, { computeHost: host.id }, computeWork(id, host, input, files), plan, user);
      json(res, { id: run }, 202);
    } else if (area === 'images' && !item && method === 'POST') {
      const payload = await readJson(req);
      if (payload.engine !== undefined && !['local', 'configured'].includes(payload.engine)) throw new HttpError(400, '图像生成方式无效。');
      const local = payload.engine === 'local';
      if (local && !localImages) throw new HttpError(409, '工作台未配置本机图像模型。');
      const input = imageRequest(local ? { ...payload, model: localImages.model } : payload);
      const { model, prompt } = input;
      const settings = local ? localImages : { ...config };
      if (new URL(settings.base).hostname === 'api.openai.com' && !settings.key) throw new HttpError(409, '请先配置模型服务 API Key。');
      const run = task(id, prompt, model, { image: true, ...(local && { engine: 'local-image' }) }, async (runId, signal) => {
        const usage = store.reserveUsage(id, runId, model);
        store.log(runId, '正在生成科研插图', { model, size: input.size || '1024x1024', runtime });
        const result = await generateImage(settings, input, signal, fetcher);
        signal.throwIfAborted();
        return { commit() {
          if (result.usage) store.recordUsage(usage, result.usage);
          const file = store.putFile(id, '科研插图-' + runId.slice(0, 8) + '.' + result.extension, 'image', result.data);
          store.log(runId, '插图已保存到项目', { file: file.name, files: [file] });
          return { answer: '生成的插图已保存到项目文件：' + file.name };
        } };
      });
      json(res, { id: run }, 202);
    } else if (area === 'console' && !item && ['POST', 'DELETE'].includes(method)) {
      const key = id + ':' + (user.id ?? 'local');
      if (method === 'DELETE') {
        await embedded.closeSession(key);
        return json(res, { ok: true });
      }
      const input = await readJson(req);
      const ids = input.files ?? [];
      if (!Array.isArray(ids) || ids.length > 16 || ids.some(value => typeof value !== 'string')) {
        throw new Error('请选择最多 16 个项目输入文件。');
      }
      const source = input.source;
      const selected = [...new Set(ids)].map(fileId => projectFile(id, fileId));
      const result = await embedded.consoleInput(key, source, selected);
      const files = input.save === true ? result.files.map(file => store.putFile(id, file.name, 'compute', file.data)) : [];
      json(res, { status: result.status, stdout: result.stdout, stderr: result.stderr,
        outputs: result.files.map(file => file.name), files });
    } else if (area === 'workspace' && !item) {
      if (!terminalWorkspaces.available) throw missing();
      if (method === 'GET') json(res, terminalWorkspaces.status(id));
      else if (method === 'POST') {
        const input = await readJson(req);
        if (input.action === 'reveal') json(res, await revealWorkspace(req, res, id, input));
        else if (['pick', 'reset'].includes(input.action)) json(res, await chooseWorkspace(req, res, id, input));
        else json(res, await terminalWorkspaces.change(id, input.action));
      }
      else throw missing();
    } else if (area === 'runs' && item) {
      const run = store.readRun(id, item);
      if (!run) throw missing();
      if (action === 'order' && method === 'POST') {
        const { target, placement } = await readJson(req);
        if (!(roles[identity.projectRole(user, id)] >= roles.editor)) throw new HttpError(403, '当前项目权限仅允许查看。');
        if (typeof target !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(target) || !['before', 'after'].includes(placement)) {
          throw new HttpError(400, '请选择有效的排序位置。');
        }
        const result = store.reorderRun(id, item, target, placement);
        if (result === 'missing') throw missing();
        if (result === 'different-group') throw new HttpError(409, '只能在相同任务分组内调整顺序。');
        json(res, { ok: true });
      } else if (action === 'messages' && ['POST', 'DELETE'].includes(method)) {
        const input = method === 'POST' ? await readJson(req) : { id: url.searchParams.get('id') };
        if (typeof input.id !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(input.id)) throw new HttpError(400, '无效的消息标识。');
        const messageRole = identity.projectRole(user, id);
        if (!(roles[messageRole] >= roles.editor)) throw new HttpError(403, '当前项目权限仅允许查看。');
        const previous = store.researchMessage(item, input.id);
        if (previous && previous.author !== (user.id ?? null)) throw missing();
        if (method === 'DELETE') {
          if (!previous) throw missing();
          if (!['queued', 'canceled'].includes(previous.status)) throw new HttpError(409, '此消息已交给任务或已结束，无法撤回。');
          return json(res, runMessageView(store.cancelResearchMessage(item, input.id), user, messageRole));
        }
        const text = requireText(input.text, '补充消息', 4000);
        if (previous) {
          if (previous.text !== text) throw new HttpError(409, '同一个消息标识不能用于不同文本。');
          return json(res, runMessageView(previous, user, messageRole));
        }
        const fresh = store.readRun(id, item);
        if (fresh?.status === 'completed' && input.handoff === true && !closing) {
          const plan = store.researchHandoff(item);
          const author = user.id ?? null;
          if (!plan || !canForwardMessage(id, plan, author)) {
            throw new HttpError(409, '当前无法交接这条消息。可以继续对话。');
          }
          if (store.researchMessages(item).some(message => message.author === author && message.status === 'forwarded')) {
            throw new HttpError(409, '已有交接的续问，请在续问中添加新消息。');
          }
          const count = store.queuedResearch(id);
          if (count.total >= 100 || count.project >= 20) throw new HttpError(409, '等待队列已满，请稍候继续对话。');
          const sent = store.transaction(() => {
            const saved = store.queueResearchMessage(item, input.id, author, text);
            if (!saved) throw new HttpError(409, '该任务的补充消息已达上限。');
            forwardResearchMessages(fresh, plan, [saved]);
            return store.researchMessage(item, input.id);
          });
          restoreResearch();
          return json(res, runMessageView(sent, user, messageRole), 202);
        }
        if (!canSupplement(fresh, messageRole, user)) {
          throw new HttpError(409, '当前无法追加消息。任务结束后可继续对话。');
        }
        const saved = store.queueResearchMessage(item, input.id, user.id ?? null, text);
        if (!saved) throw new HttpError(409, '该任务的补充消息已达上限。');
        return json(res, runMessageView(saved, user, messageRole), 202);
      } else if (action === 'expedite' && method === 'POST') {
        const live = active.get(item);
        if (!canSupplement(run, role, user) || live?.messagesClosed || !live?.interruptModel?.()) {
          throw new HttpError(409, '当前没有可中断的模型请求与可交付的排队消息。');
        }
        return json(res, { ok: true }, 202);
      } else if (action === 'stop' && method === 'POST') {
        const checkpoint = store.researchCheckpoint(item);
        if (checkpoint?.plan.recoverableContainer) {
          const stopped = await stopContainer(checkpoint);
          return json(res, { ok: true, pending: !stopped }, stopped ? 200 : 202);
        }
        const entry = active.get(item);
        if (entry || ['waiting', 'queued'].includes(run.status)) {
          store.transaction(() => {
            if (store.finish(item, 'stopped', null, '').changes) store.log(item, '任务已停止');
          });
        }
        if (entry) {
          entry.userStopped = true;
          entry.controller.abort();
        }
        json(res, { ok: true });
      } else if (action === 'resume' && method === 'POST') {
        if (store.researchCheckpoint(item)?.plan.kind === localCodexKind && !canUseCodex(user)) {
          throw new HttpError(403, '当前工作台或账号未启用本机 Codex。');
        }
        const input = await readJson(req);
        if (run.status === 'queued') throw new HttpError(409, '任务已排队，将在有空闲位置时自动开始。');
        if (input.keepWithoutReview === true && input.retryUnconfirmedModel === true) throw new HttpError(400, '请选择保留主答复或重试复核。');
        if (!resumeResearch(item, { skipUnconfirmed: input.skipUnconfirmed === true, retryNow: true,
          retryUnconfirmedModel: input.retryUnconfirmedModel === true, keepWithoutReview: input.keepWithoutReview === true })) {
          throw new HttpError(409, store.readRun(id, item).error || '此任务暂时无法恢复。');
        }
        json(res, { id: item }, 202);
      } else if (action === 'share' && method === 'POST') {
        if (run.status !== 'completed') throw new HttpError(409, '只能分享已完成的任务。');
        json(res, { path: '/?share=' + identity.publish(run) }, 201);
      } else if (action === 'share' && method === 'DELETE') {
        identity.unpublish(run.id);
        json(res, { ok: true });
      } else if (!action && method === 'GET') {
        const maySupplement = canSupplement(run, role, user);
        const checkpoint = run.status === 'waiting' ? store.researchCheckpoint(item) : undefined;
        json(res, { ...run, sharedAt: identity.sharedAt(run.id), canSupplement: maySupplement,
          canExpedite: maySupplement && !active.get(item)?.messagesClosed && Boolean(active.get(item)?.interruptModel),
          messages: store.researchMessages(item).map(message => runMessageView(message, user, role)),
          unconfirmedTool: checkpoint?.progress?.inflight ?? null,
          unconfirmedModel: pendingModelRequest(checkpoint),
          ...(checkpoint?.plan.kind === 'container-job' && checkpoint.progress?.dispatched &&
            !checkpoint.plan.recoverableContainer && { unconfirmedCompute: true }),
          ...(checkpoint?.progress?.stopRequested && { computeStopPending: true }),
        });
      }
      else if (!action && method === 'PATCH') {
        const updated = store.updateRun(id, item, await readJson(req));
        json(res, updated);
      }
      else throw missing();
    } else throw missing();
  }

  const desktopProjectSync = createDesktopProjectSync({
    store, kind: projectUploadKind,
    canEdit: (actor, project) => Boolean(store.project(project)) && (roles[identity.projectRole({ id: actor }, project)] ?? 0) >= roles.editor,
  });
  const desktopWorkerLinks = createDesktopWorkerLinks(identity.desktopDevices, identity.origin, desktopProjectSync);
  const hostedChannels = new Map();
  function trackHostedChannel(req, channel) {
    if (!identity.enabled) return;
    const session = identity.sessionKey(req);
    if (!session) return;
    if (!hostedChannels.has(session)) hostedChannels.set(session, new Set());
    const channels = hostedChannels.get(session);
    channels.add(channel);
    channel.once('close', () => {
      channels.delete(channel);
      if (!channels.size && hostedChannels.get(session) === channels) hostedChannels.delete(session);
    });
  }
  function disconnectSession(session, except) {
    const channels = hostedChannels.get(session);
    if (!channels) return;
    hostedChannels.delete(session);
    for (const channel of channels) if (channel !== except) channel.destroy();
  }

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', policy);
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const host = req.headers.host;
      const hostAllowed = identity.origin ? host === identity.origin.host : /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/.test(host ?? '');
      const allowedOrigin = identity.origin?.origin || `http://${host}`;
      const meshModule = isMeshAsset(req);
      const opaqueAsset = meshModule && req.headers.origin === 'null';
      if (!hostAllowed || (req.headers.origin && req.headers.origin !== allowedOrigin && !opaqueAsset) ||
          (req.method !== 'GET' && req.headers['sec-fetch-site'] === 'cross-site')) {
        throw new HttpError(403, '只能从本机工作台发起此请求。');
      }
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw missing();
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;
      if (await serveStaticAsset(req, res, path, meshModule)) return;
      if (path.startsWith('/notebook-widget-assets/') && req.method === 'GET') {
        const name = path.slice('/notebook-widget-assets/'.length);
        let asset;
        try { asset = await notebookWidgetAsset(name); }
        catch (error) { if (error.code === 'ENOENT') throw missing(); else throw error; }
        if (!asset) throw missing();
        const extension = name.split('.').at(-1);
        const contentType = extension === 'js' ? 'text/javascript; charset=utf-8'
          : extension === 'svg' ? 'image/svg+xml' : extension === 'eot' ? 'application/vnd.ms-fontobject' : 'font/' + extension;
        res.writeHead(200, { 'Content-Type': contentType, 'Access-Control-Allow-Origin': 'null' });
        return res.end(asset);
      }
      const share = path.match(/^\/api\/share\/([a-f0-9]{48})$/);
      if (share && req.method === 'GET') {
        const snapshot = identity.shared(share[1]);
        if (!snapshot) throw missing();
        return json(res, snapshot);
      }
      if (path === '/api/auth/session') {
        if (req.method === 'GET') return json(res, { product: 'yanlu-research-workbench', hosted: identity.enabled,
          ...(federated && { oidc: true }), ...(identity.passkeys && { passkeys: true }), ...(desktopWorkerLinks && { desktopWorkers: true }), user: identity.account(req) });
        if (req.method === 'DELETE' && identity.enabled) {
          disconnectSession(identity.logout(req, res));
          return json(res, { ok: true });
        }
      }
      if (path === '/api/auth/login' && req.method === 'POST' && identity.enabled) {
        const account = identity.login(await readJson(req), req, res);
        identity.audit(account, 'POST', path, 200);
        return json(res, account);
      }
      if (identity.enabled && req.method === 'POST' && ['/api/auth/signup/preview', '/api/auth/signup/accept'].includes(path)) {
        if (identity.account(req)) throw new HttpError(409, '请先退出当前账号，再使用开户邀请。');
        const input = await readJson(req);
        const accepting = path.endsWith('/accept');
        const result = accepting ? store.transaction(() => {
          const account = identity.acceptSignup(input?.token, input?.password);
          if (account) identity.audit(account, 'POST', path, 201);
          return account;
        }) : identity.previewSignup(input?.token);
        if (!result) throw new HttpError(404, '开户邀请无效、已失效或用户名已被使用。');
        return json(res, result, accepting ? 201 : 200);
      }
      if (identity.passkeys && req.method === 'POST') {
        if (path === '/api/auth/passkeys/login/start') return json(res, await identity.passkeys.beginLogin(res));
        if (path === '/api/auth/passkeys/login/finish') {
          const { response } = await readJson(req);
          const account = await identity.loginFromPasskey(req, res, response);
          identity.audit(account, 'POST', path, 200);
          return json(res, account);
        }
      }
      if (federated && req.method === 'GET' && ['/api/auth/oidc/start', '/api/auth/oidc/callback'].includes(path)) {
        let location = '/?oidc=failed';
        try {
          if (identity.account(req)) location = '/';
          else if (path.endsWith('/start')) location = await federated.authorization(res, allowedOrigin);
          else {
            const preferred = await federated.callback(req, res, new URL(req.url, allowedOrigin));
            const account = preferred && identity.loginFromProvider(preferred, req, res);
            if (account) {
              location = '/';
              identity.audit(account, 'GET', path, 200);
            }
          }
        } catch { /* A provider or its response may fail without exposing sign-in parameters. */ }
        res.writeHead(303, { Location: location });
        return res.end();
      }
      if (desktopWorkerLinks && req.method === 'POST' && path === '/api/desktop-devices/claim') {
        const { code, name, publicKey } = await readJson(req);
        const device = identity.desktopDevices.claim(code, name, publicKey);
        return json(res, device, 201);
      }
      const user = identity.account(req);
      if (!user) throw new HttpError(401, '请先登录研录。');
      trackHostedChannel(req, res);
      if (identity.enabled && req.method !== 'GET') res.once('finish', () => {
        try { identity.audit(user, req.method, path.slice(0, 180), res.statusCode); }
        catch { console.error('未能写入宿主审计记录。'); }
      });
      if (identity.passkeys) {
        if (path === '/api/auth/passkeys' && req.method === 'GET') {
          return json(res, identity.passkeys.list(user));
        }
        if (path === '/api/auth/passkeys/register/start' && req.method === 'POST') {
          const { password, label } = await readJson(req);
          identity.verifyPassword(user, req, password);
          return json(res, await identity.passkeys.beginRegistration(user, identity.sessionKey(req), requireText(label, '通行密钥名称', 60)));
        }
        if (path === '/api/auth/passkeys/register/finish' && req.method === 'POST') {
          const { flow, response } = await readJson(req);
          return json(res, await identity.passkeys.finishRegistration(user, identity.sessionKey(req), flow, response), 201);
        }
        const passkeyRoute = /^\/api\/auth\/passkeys\/([a-f0-9-]{36})$/.exec(path);
        if (passkeyRoute && req.method === 'DELETE') {
          const { password } = await readJson(req);
          identity.verifyPassword(user, req, password);
          const removed = identity.passkeys.revoke(user, passkeyRoute[1]);
          if (!removed) throw missing();
          for (const key of removed) {
            if (key === identity.sessionKey(req)) identity.logout(req, res);
            disconnectSession(key, res);
          }
          return json(res, { ok: true });
        }
      }
      if (desktopWorkerLinks) {
        if (path === '/api/desktop-devices' && req.method === 'GET') {
          return json(res, identity.desktopDevices.list(user).map(item => ({
          ...item, online: desktopWorkerLinks.online(item.id), offlinePython: desktopWorkerLinks.supportsPython(item.id),
          workspace: desktopWorkerLinks.workspaceStatus(item.id),
        })));
        }
        if (path === '/api/desktop-devices/pair' && req.method === 'POST') {
          const { password } = await readJson(req);
          identity.verifyPassword(user, req, password);
          return json(res, identity.desktopDevices.beginPairing(user), 201);
        }
        const desktopDevice = /^\/api\/desktop-devices\/([a-f0-9-]{36})$/.exec(path);
        if (desktopDevice && req.method === 'DELETE') {
          if (!identity.desktopDevices.revoke(user, desktopDevice[1])) throw missing();
          desktopWorkerLinks.disconnect(desktopDevice[1]);
          return json(res, { ok: true });
        }
      }
      if (path === '/api/auth/devices' && identity.enabled && req.method === 'GET') {
        const raw = url.searchParams.get('offset') ?? '0';
        if (!/^\d{1,8}$/.test(raw)) throw new HttpError(400, '设备会话分页无效。');
        return json(res, identity.devices(user, req, Number(raw)));
      }
      const deviceRoute = /^\/api\/auth\/devices\/([a-f0-9-]{32,36})$/.exec(path);
      if (deviceRoute && identity.enabled && req.method === 'DELETE') {
        const revoked = identity.revokeDevice(user, req, deviceRoute[1]);
        if (!revoked) throw missing();
        disconnectSession(revoked);
        return json(res, { ok: true });
      }
      if (path === '/api/audit' && identity.enabled && req.method === 'GET') {
        if (!user.admin) throw new HttpError(403, '只有管理员能查看宿主审计。');
        return json(res, identity.auditEvents());
      }
      if (path === '/api/accounts' && identity.enabled) {
        if (!user.admin) throw new HttpError(403, '只有管理员能管理账号。');
        if (req.method === 'GET') return json(res, identity.users());
        if (req.method === 'POST') return json(res, identity.createUser(await readJson(req)), 201);
      }
      if (identity.enabled && req.method === 'POST' && ['/api/invitations/preview', '/api/invitations/accept'].includes(path)) {
        const { token } = await readJson(req);
        const invitation = path.endsWith('/preview') ? identity.previewInvitation(user, token) :
          store.transaction(() => identity.acceptInvitation(user, token));
        if (!invitation) throw new HttpError(404, '邀请无效、已失效或与当前账号不匹配。');
        return json(res, invitation);
      }
      if (path === '/api/tickets' && identity.enabled) {
        if (req.method === 'GET') return json(res, identity.tickets(user));
        if (req.method === 'POST') return json(res, identity.createTicket(user, await readJson(req)), 201);
      }
      const ticketRoute = /^\/api\/tickets\/([a-f0-9-]+)$/.exec(path);
      if (ticketRoute && identity.enabled) {
        if (req.method === 'POST' && !identity.reply(user, ticketRoute[1], await readJson(req))) throw missing();
        if (['GET', 'POST'].includes(req.method)) {
          const ticket = identity.ticket(user, ticketRoute[1]);
          if (!ticket) throw missing();
          return json(res, ticket);
        }
      }
      if (path === '/api/notices' && identity.enabled) {
        if (req.method === 'GET') return json(res, identity.notices());
        if (req.method === 'POST' && user.admin) return json(res, identity.createNotice(await readJson(req)), 201);
      }
      const noticeRoute = /^\/api\/notices\/([a-f0-9-]+)$/.exec(path);
      if (noticeRoute && identity.enabled && req.method === 'DELETE' && user.admin) {
        if (!identity.removeNotice(noticeRoute[1])) throw missing();
        return json(res, { ok: true });
      }
      if (path === '/api/desktop/download-directory' || path === '/api/desktop/download') return await desktopDownloadRequest(req, res, url);
      if (path === '/api/desktop/tray') {
        if (!localTrayPreference || req.socket.remoteAddress !== '127.0.0.1') throw missing();
        if (req.method === 'GET') return json(res, { showTrayIcon: await readTrayVisibility(localTrayPreference) });
        if (req.method !== 'PUT') throw missing();
        const { showTrayIcon } = await readJson(req);
        if (typeof showTrayIcon !== 'boolean') throw new HttpError(400, '请指定是否显示托盘图标。');
        await saveTrayVisibility(localTrayPreference, showTrayIcon);
        return json(res, { showTrayIcon });
      }
      if (path === '/api/state' && req.method === 'GET') {
        return json(res, {
          user, hosted: identity.enabled, projects: identity.projects(user), config: publicConfig(),
          ...(canUseCodex(user) && { localCodex: { model: codex.model } }),
          ...(localImages && { localImages: { model: localImages.model } }),
          ...(localTrayPreference && { desktopTray: true }),
          ...(desktopDownloadOrigin(req) && { desktopDownload: { token: desktopDownloadToken, limit: desktopDownloadLimit,
            ...desktopDownloads.view(await desktopDownloads.current()) } }),
          latexAvailable: existsSync(compiler) && (!identity.enabled || Boolean(user.admin)),
          typstAvailable: existsSync(typstCompiler) && (!identity.enabled || Boolean(user.admin)),
          browser: browsing.config(),
          terminal: terminal.config(),
          extensions: extensions.list(),
          literature,
        });
      }
      if (path === '/api/hosts' && req.method === 'GET') return json(res, fleet.hosts().map(host =>
        user.admin && terminal.offersRemote(host.id) ? { ...host, remoteTerminal: true } : host));
      if (path === '/api/hosts' && req.method === 'POST') {
        if (!user.admin) throw new HttpError(403, '只有管理员能登记计算宿主。');
        const input = await readJson(req);
        const id = store.transaction(() => store.addSshHost(containers.registration(input)));
        return json(res, computeHost(id), 201);
      }
      const hostRoute = path.match(/^\/api\/hosts\/([a-z0-9-]+)$/);
      if (hostRoute && req.method === 'GET') return json(res, await fleet.status(hostRoute[1]));
      if (hostRoute && req.method === 'DELETE') {
        if (!user.admin) throw new HttpError(403, '只有管理员能移除计算宿主。');
        store.transaction(() => {
          if (store.sshHostInUse(hostRoute[1]) || terminal.isRemoteActive(hostRoute[1]) || containers.remoteFiles.inUse(hostRoute[1])) {
            throw new HttpError(409, '此宿主仍有尚未结束的任务或终端。');
          }
          if (!store.removeSshHost(hostRoute[1])) throw missing();
        });
        return json(res, { ok: true });
      }
      if (path === '/api/config' && req.method === 'PUT') {
        if (!user.admin) throw new HttpError(403, '只有管理员能修改宿主模型设置。');
        return json(res, await updateModelSettings(await readJson(req)));
      }
      if (path === '/api/config/models' && req.method === 'GET') {
        if (!user.admin) throw new HttpError(403, '只有管理员能查询模型服务。');
        if (new URL(config.base).hostname === 'api.openai.com' && !config.key) throw new HttpError(409, '请先保存模型服务 API Key。');
        const response = await fetcher(config.base + '/models', {
          headers: { Accept: 'application/json', ...(config.key && { Authorization: 'Bearer ' + config.key }) },
          signal: AbortSignal.timeout(8000), redirect: 'error',
        });
        if (!response.ok) throw new HttpError(502, '模型服务返回 HTTP ' + response.status + '。');
        const blocks = [];
        let bytes = 0;
        for await (const chunk of response.body ?? []) {
          bytes += chunk.length;
          if (bytes > 2_000_000) throw new HttpError(502, '模型服务返回的列表超过大小限制。');
          blocks.push(chunk);
        }
        let result;
        try { result = JSON.parse(Buffer.concat(blocks)); }
        catch { throw new HttpError(502, '模型服务未返回 JSON 列表。'); }
        if (!Array.isArray(result?.data)) throw new HttpError(502, '模型服务未返回标准模型列表。');
        const ids = result.data.map(model => model?.id).filter(id => typeof id === 'string' && id.length > 0 && id.length <= 150);
        return json(res, { models: [...new Set(ids)].slice(0, 1000) });
      }
      if (path === '/api/papers' && req.method === 'GET') {
        const result = await searchLiterature(url.searchParams.get('q'), undefined, {
          source: url.searchParams.get('source'), from: url.searchParams.get('from'), to: url.searchParams.get('to'),
        });
        const detail = Array.isArray(result) ? { papers: result, warnings: [] } : result;
        return json(res, url.searchParams.get('details') === '1' ? detail : detail.papers);
      }
      if (path === '/api/projects' && req.method === 'POST') {
        return json(res, store.createProject((await readJson(req)).name, user), 201);
      }
      const parts = path.match(/^\/api\/projects\/([a-z0-9-]+)(?:\/([a-z]+)(?:\/([a-z0-9-]+)(?:\/([a-z]+))?)?)?$/);
      if (parts) await projectRoute(req, res, parts.slice(1), url, user);
      else throw missing();
    } catch (error) {
      if (res.headersSent || res.destroyed) return res.destroy();
      const message = error instanceof Error ? error.message : '请求失败。';
      json(res, { error: message }, error instanceof HttpError ? error.status : 400);
    }
  });
  server.on('upgrade', (req, socket, head) => {
    if (desktopWorkerLinks?.upgrade(req, socket, head)) return;
    if (identity.enabled && identity.account(req)) trackHostedChannel(req, socket);
    terminal.upgrade(req, socket, head);
  });

  return {
    server,
    async listen(port) {
      const address = env.YANLU_BIND || '127.0.0.1';
      if (address !== '127.0.0.1' && (!identity.enabled || identity.origin?.protocol !== 'https:')) {
        throw new Error('绑定非回环地址时需要开启自托管认证并配置 HTTPS Origin。');
      }
      releaseWriter = acquireWorkbenchWriter(directory);
      try {
        await loadModelSettings();
        await new Promise((ready, fail) => {
          server.once('error', fail);
          server.listen(port, address, () => {
            server.off('error', fail);
            ready();
          });
        });
      } catch (error) {
        releaseWriter();
        releaseWriter = undefined;
        throw error;
      }
      store.recover();
      store.recoverNotebookKernels();
      maintainCompute();
      computeMaintenance = setInterval(maintainCompute, 10_000);
      computeMaintenance.unref();
      void terminalWorkspaces.restore();
      return identity.origin?.origin || `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      closing = true;
      clearInterval(computeMaintenance);
      folderPicker?.abort();
      const httpClosed = server.listening ? new Promise(resolve => {
        const deadline = setTimeout(() => server.closeAllConnections(), 2500);
        deadline.unref();
        server.close(() => { clearTimeout(deadline); resolve(); });
        server.closeIdleConnections();
      }) : Promise.resolve();
      await desktopWorkerLinks?.close();
      await terminal.close();
      await terminalWorkspaces.close();
      for (const entry of active.values()) entry.controller.abort();
      compiling?.controller.abort();
      const pending = [...active.values()].map(entry => entry.promise);
      pending.push(...computeStops.values());
      pending.push(notebookSessions.close());
      if (computeCleanup) pending.push(computeCleanup);
      if (compiling) pending.push(compiling.promise);
      await Promise.allSettled(pending);
      await browsing.close();
      await embedded.close();
      await httpClosed;
      await Promise.allSettled(desktopDownloadJobs);
      try { store.close(); }
      finally { releaseWriter?.(); releaseWriter = undefined; }
    },
  };
}
