import { chartHeight, drawChart } from '/chart.js';
import { normalizeRegion, regionalLocales, regionalTimeZones, regionFormatters } from '/regions.js';
import { bindFolder, downloadFolder, folderBinding, setDownloadFolder, synchronizeFolder, unbindFolder, writeFolderDownload } from '/native-sync.js';

const $ = id => document.getElementById(id);
const invitationKey = 'yanlu-project-invitation';
const signupInvitationKey = 'yanlu-signup-invitation';
const regionalKey = 'yanlu-regional-display';
let regionalPreference;
try { regionalPreference = normalizeRegion(JSON.parse(localStorage.getItem(regionalKey))); }
catch { regionalPreference = normalizeRegion(); }
let regional = regionFormatters(regionalPreference);
const descriptions = {
  tasks: ['研究任务', '提出研究问题，结合文献和项目文件完成分析。'],
  library: ['文献库', '联合检索学术数据库，收藏记录、导入开放全文并导出引用。'],
  charts: ['数据绘图', '从项目 CSV 选择数据列，绘制折线图、柱状图或散点图。'],
  latex: ['稿件编辑', '编写 LaTeX 或 Typst 源码，在本机编译并预览 PDF。'],
  skills: ['项目技能', '保存常用工作步骤，在发起任务时选择要使用的技能。'],
  compute: ['计算主机', '在本机 Python、容器或授权 SSH 宿主执行计算。'],
  browser: ['研究浏览器', '查看项目中的研究网页，可在助手和人工控制之间切换。'],
  usage: ['项目用量', '查看模型请求和服务商返回的 token 用量，设置项目额度。'],
  support: ['公告与工单', '查看宿主公告，向管理员提交和跟踪工单。'],
  images: ['科研插图', '通过配置的图像服务生成概念插图，并保存到项目。'],
};
const templates = {
  review: '请检索「研究主题」相关论文，按研究问题和方法分类，列出主要发现及 DOI，区分摘要证据和全文证据。',
  data: '请查看项目中上传的 CSV，报告数据规模、主要数值列的统计和缺失情况，并为合适的数据生成一张图。',
  draft: '请根据项目文件与已收藏文献生成一份论文大纲和初步 LaTeX 草稿。保留可核对的 DOI，明确证据不足之处，并保存为 manuscript.tex。',
};
const templateLabels = { review: '文献综述', data: '数据分析', draft: '论文草稿' };
const statuses = { running: '运行中', queued: '排队中', waiting: '待恢复', completed: '已完成', failed: '未完成', stopped: '已停止' };
const texTemplate = String.raw`\documentclass[11pt]{article}
\usepackage{graphicx}
\usepackage{amsmath}
\title{Research manuscript}
\author{Author}
\date{\today}

\begin{document}
\maketitle

\begin{abstract}
Summarize the research question, methods, and findings.
\end{abstract}

\section{Introduction}
\section{Methods}
\section{Results}
\section{Discussion}

% Uncomment these lines to use references.bib:
% \bibliographystyle{plain}
% \bibliography{references}
\end{document}
`;
const typstTemplate = `#set document(title: "Research manuscript")
= Research manuscript

== Introduction

Summarize the research question, methods, and findings.

== Results

Present the evidence and label the figures.
`;

const state = {
  tab: 'tasks', projects: [], project: null, projectLoading: false, config: null, results: [],
  run: null, selectedRun: null, runFilter: null, followUp: null, skillEdit: null,
  references: new Map(), attachments: new Map(), directories: new Set(),
  chart: null, csv: null, poll: null, projectVersion: 0, hosted: false, user: null, hosts: [],
  browser: null, browserConfig: null,
  chartId: null, chartParent: null, chartMarks: [], chartRevision: null, marking: false, markOrigin: null,
  ticket: null,
  extensions: [], typeset: {},
};
const projectUrl = (project = state.project?.id) => '/api/projects/' + encodeURIComponent(project ?? '');
const assetUrl = file => projectUrl() + '/files/' + encodeURIComponent(file.id);
let toastTimer;
let answerUrl;
let runReplay;
let replayTimer;
let runSearchTimer;
let reorderingRuns;
let spreadsheetFile;
let latexTimer;
let latexPending = false;
let latexViewer;
let latexFolder = '';
let consoleVersion = 0;
let previewScan;
let markdownFile;
let markdownEditor;
let notebookFile;
let notebookEditor;
let wordFile;
let wordEditor;
let wordReview;
let selectedDownloadFolder;
let desktopDownload;
let desktopDownloadRead = 0;
let pendingRunMessage;
const markdownExportFormats = ['txt', 'pdf', 'docx'];
let versionFile;
let comparisonRequest = 0;
const screenSelection = new Set();
const screenLabels = { pending: '待筛查', include: '已纳入', exclude: '已排除', uncertain: '待定' };
let terminalSession;
let terminalReady;
let terminalFolder;
let terminalFolderChoice;
let remoteTerminalTarget;
let remoteTerminalSession;

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function notice(text, error = false) {
  const toast = $('toast');
  toast.textContent = text;
  toast.toggleAttribute('data-error', error);
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, error ? 7000 : 3500);
}
const empty = text => element('p', text, 'empty');

async function api(url, options = {}) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || '请求失败。');
    error.status = response.status;
    throw error;
  }
  return data;
}
const jsonRequest = (url, body, method = 'POST') => api(url, {
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

function listen(id, event, handler) {
  $(id).addEventListener(event, async event => {
    try {
      await handler(event);
    } catch (error) {
      notice(error.message, true);
    }
  });
}

function actionButton(text, handler) {
  const button = element('button', text, 'button secondary compact');
  button.type = 'button';
  button.addEventListener('click', async () => {
    button.disabled = true;
    try { await handler(); }
    catch (error) { notice(error.message, true); }
    finally { button.disabled = false; }
  });
  return button;
}

const downloadScope = () => state.user?.id ?? 'local';
const downloadFilename = (response, fallback) => {
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(response.headers.get('Content-Disposition') ?? '')?.[1];
  return encoded ? decodeURIComponent(encoded) : fallback;
};
const downloadChanges = typeof BroadcastChannel === 'function' ? new BroadcastChannel('yanlu-downloads') : null;
downloadChanges?.addEventListener('message', async ({ data }) => {
  if (data !== downloadScope() || $('download-settings').hidden) return;
  const stored = await downloadFolder(data).catch(() => null);
  if (data !== downloadScope()) return;
  selectedDownloadFolder = stored;
  if (desktopDownload) await loadDesktopDownload().catch(() => {});
  renderDownloadFolder();
});

async function loadDesktopDownload(action) {
  const active = desktopDownload;
  const read = action ? null : ++desktopDownloadRead;
  const headers = { 'X-Yanlu-Download-Token': active.token };
  const options = action ? { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }) } : { headers };
  const settings = await api('/api/desktop/download-directory', options);
  if (desktopDownload?.token !== active.token || settings.canceled) return settings;
  if (action) desktopDownloadRead++;
  if (action || read === desktopDownloadRead) desktopDownload = { ...active, ...settings };
  return settings;
}

async function useDownloadFolder(source, offeredName) {
  const native = desktopDownload?.id ? desktopDownload : null;
  const folder = selectedDownloadFolder;
  const scope = downloadScope();
  if (!native) {
    if (!folder) return false;
    const permission = { mode: 'readwrite' };
    try {
      if (await folder.queryPermission(permission) !== 'granted' && await folder.requestPermission(permission) !== 'granted') return false;
    } catch (error) {
      if (['NotAllowedError', 'NotFoundError', 'SecurityError'].includes(error.name)) return false;
      throw error;
    }
  }
  let blob = source;
  let name = offeredName;
  if (!(blob instanceof Blob)) {
    const url = new URL(source, location.href);
    if (url.origin !== location.origin) return false;
    const response = await fetch(url, { mode: 'same-origin', redirect: 'error' });
    if (!response.ok) throw new Error('下载失败（HTTP ' + response.status + '）。');
    name = downloadFilename(response, name);
    blob = await response.blob();
  }
  if (scope !== downloadScope()) return false;
  if (native) {
    if (blob.size > native.limit) return false;
    const endpoint = '/api/desktop/download?' + new URLSearchParams({ name: name || '下载文件' });
    try {
      const saved = await api(endpoint, { method: 'POST', body: blob, headers: {
        'Content-Type': 'application/octet-stream', 'X-Yanlu-Download-Token': native.token, 'X-Yanlu-Download-Folder': native.id,
      } });
      notice('已保存 ' + saved.name);
      return true;
    } catch (error) {
      if (error.status === 409 && desktopDownload?.token === native.token) {
        await loadDesktopDownload().catch(() => {});
        renderDownloadFolder();
      }
      throw error;
    }
  }
  const saved = await writeFolderDownload(scope, folder, name, blob);
  if (!saved) return false;
  notice('已保存 ' + saved);
  return true;
}

async function downloadBlob(content, name, type = 'text/plain;charset=utf-8') {
  const blob = content instanceof Blob ? content : new Blob([content], { type });
  if (await useDownloadFolder(blob, name)) return;
  const url = URL.createObjectURL(blob);
  const link = element('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

async function openDownload(address, name) {
  if (!await useDownloadFolder(address, name)) window.location.assign(address);
}

function renderDownloadFolder() {
  $('download-folder-status').textContent = desktopDownload?.name ?? selectedDownloadFolder?.name ?? '浏览器默认下载位置';
  $('reset-download-folder').hidden = !desktopDownload?.id && !selectedDownloadFolder;
}

async function changeDownloadFolder(handle) {
  const scope = downloadScope();
  await setDownloadFolder(scope, handle);
  if (scope !== downloadScope()) return;
  selectedDownloadFolder = handle;
  downloadChanges?.postMessage(scope);
  renderDownloadFolder();
}

document.addEventListener('click', event => {
  const link = event.target.closest?.('a[data-project-download], a[download]');
  if ((!desktopDownload?.id && !selectedDownloadFolder) || !link || link.getAttribute('href') === '#' ||
      event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  const address = new URL(link.href, location.href);
  if (address.origin !== location.origin) return;
  event.preventDefault();
  const name = link.download || link.dataset.downloadName;
  void useDownloadFolder(address.href, name).then(saved => {
    if (saved) return;
    const browserDownload = element('a');
    browserDownload.href = address.href;
    if (link.hasAttribute('download')) browserDownload.download = name;
    browserDownload.click();
  }).catch(error => notice(error.message, true));
});

function renderConfig() {
  const config = state.config;
  $('task-codex-label').hidden = !state.localCodex;
  if (!state.localCodex) $('task-codex').checked = false;
  const local = $('task-codex').checked;
  $('research-options').hidden = local;
  $('task-screening-label').hidden = local;
  $('task-browser').disabled = local;
  for (const input of $('task-mcp').querySelectorAll('input')) input.disabled = local;
  $('model-state').textContent = config?.ready ? config.model : '尚未配置';
  $('model-dot').toggleAttribute('data-ready', Boolean(config?.ready));
  $('composer-model').lastElementChild.textContent = local ? '本机 Codex · ' + state.localCodex.model :
    config?.ready ? config.model : '尚未配置模型';
  $('composer-model').firstElementChild.toggleAttribute('data-ready', local || Boolean(config?.ready));
}

function openSettings() {
  $('base-url').value = state.config?.base || 'https://api.openai.com/v1';
  $('model-id').value = state.config?.model ?? '';
  $('model-api').value = state.config?.api ?? 'chat-completions';
  $('api-key').value = '';
  $('api-key').placeholder = state.config?.hasKey ? '留空保留当前 Key' : '仅在本次运行中使用';
  $('clear-key-label').hidden = !state.config?.hasKey;
  $('clear-key').checked = false;
  $('remember-key-label').hidden = !state.config?.canRememberKey;
  $('remember-key').checked = state.config?.keyRemembered === true;
  $('model-catalog').replaceChildren();
  $('model-stream').checked = state.config?.stream !== false;
  $('settings-error').hidden = true;
  $('settings').showModal();
}

function setTab(name) {
  if (name !== 'tasks' && runReplay?.playing) pauseRunReplay();
  if (!Object.hasOwn(descriptions, name)) return;
  state.tab = name;
  if (name === 'compute') void refreshTerminalWorkspace().catch(error => notice(error.message, true));
  for (const tab of Object.keys(descriptions)) $(tab).hidden = tab !== name;
  document.querySelectorAll('#navigation button').forEach(button => {
    if (button.dataset.tab === name) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  const [title, description] = descriptions[name];
  $('page-title').textContent = title;
  $('page-desc').textContent = description;
  if (name === 'charts' && state.chart) drawChart($('plot'), state.chart);
  if (name === 'browser') refreshBrowser().catch(error => notice(error.message, true));
  if (name === 'usage') refreshUsage().catch(error => notice(error.message, true));
  if (name === 'support') refreshSupport().catch(error => notice(error.message, true));
}

function option(value, text) {
  const node = element('option', text);
  node.value = value;
  return node;
}

function fillSelect(select, items, selected) {
  select.replaceChildren(...items.map(([id, name]) => option(id, name)));
  if (items.some(([id]) => id === selected)) select.value = selected;
}

function renderProjects(current) {
  fillSelect($('projects'), state.projects.map(project => [project.id, project.name]), current);
}

const paperId = paper => paper.id || paper.doi;
function doiLink(paper, title = paper.doi || paper.pmid || paper.pmcid || paper.nctId || paper.arxivId || paper.wosId ||
  paper.embaseId || paper.embaseAccession || (paper.url && '文献来源') || paper.citationKey) {
  const link = element('a', title);
  if (paper.doi) link.href = 'https://doi.org/' + encodeURIComponent(paper.doi).replaceAll('%2F', '/');
  else if (paper.pmid) link.href = 'https://pubmed.ncbi.nlm.nih.gov/' + encodeURIComponent(paper.pmid) + '/';
  else if (paper.pmcid) link.href = 'https://europepmc.org/articles/' + encodeURIComponent(paper.pmcid);
  else if (paper.nctId) link.href = 'https://clinicaltrials.gov/study/' + encodeURIComponent(paper.nctId);
  else if (paper.arxivId) link.href = 'https://arxiv.org/abs/' + paper.arxivId.split('/').map(encodeURIComponent).join('/');
  else if (/^WOS:[A-Z0-9]{15}$/i.test(paper.wosId)) link.href = 'https://www.webofscience.com/wos/woscc/full-record/' + paper.wosId;
  else if (/^L\d{1,16}$/.test(paper.embaseId)) link.href = 'https://www.embase.com/records?subaction=viewrecord&id=' + paper.embaseId;
  else if (/^https?:\/\//i.test(paper.url || '')) link.href = paper.url;
  if (!link.hasAttribute('href')) return element('span', title);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function prepareFileDownload(link, file) {
  link.href = assetUrl(file);
  link.dataset.projectDownload = '';
  link.dataset.downloadName = file.name;
  link.title = '下载或拖到本机文件夹';
  link.draggable = true;
  link.ondragstart = event => {
    if (!event.dataTransfer) return;
    event.dataTransfer.setData('DownloadURL', 'application/octet-stream:' + file.name + ':' + link.href);
    event.dataTransfer.effectAllowed = 'copy';
  };
}

function fileRow(file) {
  const row = element('div', '', 'file-row');
  const badge = element('span', file.kind === 'chart' ? '图表' : file.name.split('.').at(-1).toUpperCase().slice(0, 7), 'type-label');
  const preview = element('button', file.folder ? file.folder + '/' + file.name : file.name, 'text-button');
  preview.type = 'button';
  preview.title = file.name;
  preview.addEventListener('click', () => openFile(file).catch(error => notice(error.message, true)));
  const link = element('a', '↓');
  prepareFileDownload(link, file);
  link.setAttribute('aria-label', '下载 ' + file.name);
  row.append(badge, preview, link);
  if (terminalReady?.enabled) {
    const reveal = element('button', '↗', 'text-button');
    reveal.type = 'button';
    reveal.title = '在资源管理器中显示';
    reveal.setAttribute('aria-label', '在资源管理器中显示 ' + file.name);
    reveal.addEventListener('click', () => showWorkspaceInExplorer(reveal, file.id).catch(error => notice(error.message, true)));
    row.append(reveal);
  }
  return row;
}

function renderSidebar() {
  const { files, papers } = state.project;
  $('project-name').textContent = state.project.name;
  $('files-count').textContent = files.length;
  $('saved-count').textContent = papers.length;
  $('files').replaceChildren(...(files.length ? files.map(fileRow) : [empty('还没有项目文件')]));
  $('paper-mini').replaceChildren(...(papers.length ? papers.slice(0, 4).map(paper => doiLink(paper, paper.title)) : [empty('收藏的论文会出现在这里')]));
  $('project-members').hidden = !state.hosted || state.project.role !== 'owner';
  $('start-task').disabled = state.projectLoading || state.project.role === 'viewer';
  const gallery = files.filter(file => file.kind === 'image');
  $('image-gallery').replaceChildren(...(gallery.length ? gallery.map(file => {
    const box = element('article', '', 'card paper');
    const url = assetUrl(file);
    const image = element('img');
    image.src = url + '/preview';
    image.alt = file.name;
    const link = element('a', '下载 ' + file.name);
    prepareFileDownload(link, file);
    box.append(image, link);
    return box;
  }) : [empty('项目还没有生成的插图。')]));
}

function paperCard(paper, saved, screen = null) {
  const card = element('article', '', 'card paper');
  const title = element('h3');
  title.append(doiLink(paper, paper.title));
  const meta = element('p', [paper.source, paper.year, paper.venue, paper.authors.slice(0, 4).join(' · ')].filter(Boolean).join(' · '), 'quiet');
  card.append(title, meta);
  if (screen) {
    const details = [screenLabels[screen.decision], screen.reason, screen.reviewer].filter(Boolean);
    card.append(element('p', details.join(' · '), 'quiet'));
  }
  if (paper.abstract) {
    const detail = element('details');
    detail.append(element('summary', '摘要'), element('p', paper.abstract));
    card.append(detail);
  }
  const footer = element('div', '', 'paper-footer');
  const button = element('button', saved ? '移出收藏' : '收藏', 'button secondary compact');
  button.type = 'button';
  button.addEventListener('click', async () => {
    try {
      const base = projectUrl();
      button.disabled = true;
      if (saved) await api(base + '/papers?' + new URLSearchParams({ id: paperId(paper) }), { method: 'DELETE' });
      else await jsonRequest(base + '/papers', paper);
      await refreshProject();
    } catch (error) {
      notice(error.message, true);
    } finally {
      button.disabled = false;
    }
  });
  const actions = element('div', '', 'paper-actions');
  if (screen && state.project.role !== 'viewer') {
    const check = element('input');
    check.type = 'checkbox';
    check.checked = screenSelection.has(paperId(paper));
    check.setAttribute('aria-label', '选择筛查 ' + paper.title);
    check.addEventListener('change', () => {
      if (check.checked) screenSelection.add(paperId(paper));
      else screenSelection.delete(paperId(paper));
      renderScreeningSummary();
    });
    const label = element('label', '', 'checkbox');
    label.append(check, document.createTextNode('选择'));
    actions.append(label);
  }
  if (paper.pmcid) {
    const full = element('button', '导入开放全文', 'button secondary compact');
    full.type = 'button';
    full.addEventListener('click', async () => {
      full.disabled = true;
      try {
        const version = state.projectVersion;
        const file = await jsonRequest(projectUrl() + '/papers/fulltext', { pmcid: paper.pmcid });
        if (version === state.projectVersion) await refreshProject();
        notice('已导入 ' + file.name);
      } catch (error) {
        notice(error.message, true);
      } finally {
        full.disabled = false;
      }
    });
    actions.append(full);
  }
  actions.append(button);
  footer.append(doiLink(paper), actions);
  card.append(footer);
  return card;
}

function reviewRecords() {
  return new Map((state.project.screening ?? []).filter(item => item.stage === $('screening-stage').value).map(item => [item.id, item]));
}

function visibleScreenPapers(records) {
  const filter = $('screening-filter').value;
  return state.project.papers.filter(paper => !filter || (records.get(paperId(paper))?.decision ?? 'pending') === filter);
}

function renderScreeningSummary(records = reviewRecords()) {
  const counts = { pending: 0, include: 0, exclude: 0, uncertain: 0 };
  for (const paper of state.project.papers) counts[records.get(paperId(paper))?.decision ?? 'pending']++;
  const status = Object.entries(counts).map(([decision, count]) => screenLabels[decision] + ' ' + count).join(' · ');
  $('screening-count').textContent = status + (screenSelection.size ? ' · 已选 ' + screenSelection.size + ' 篇' : '') +
    (screenSelection.size > 500 ? ' · 每批最多 500 篇' : '');
  $('screening-apply').disabled = !screenSelection.size || screenSelection.size > 500;
}

function renderPapers() {
  const papers = state.project.papers;
  const saved = new Set(papers.map(paperId));
  for (const id of screenSelection) if (!saved.has(id)) screenSelection.delete(id);
  const records = reviewRecords();
  const shown = visibleScreenPapers(records);
  $('saved-papers').replaceChildren(...(shown.length ? shown.map(paper => paperCard(paper, true, records.get(paperId(paper)) ?? { decision: 'pending' }))
    : [empty(papers.length ? '当前筛查条件没有文献。' : '还没有收藏文献。')]));
  $('screening-controls').hidden = !papers.length;
  $('screening-batch').hidden = state.project.role === 'viewer';
  $('import-references').hidden = state.project.role === 'viewer';
  $('screening-export').href = projectUrl() + '/papers/screen/export?' + new URLSearchParams({ stage: $('screening-stage').value });
  renderScreeningSummary(records);
  $('paper-results').replaceChildren(...(state.results.length
    ? state.results.map(paper => paperCard(paper, saved.has(paperId(paper))))
    : [empty('输入检索词查找论文。')]));
  $('paper-count').textContent = state.results.length ? state.results.length + ' 条' : '';
  $('bib-link').href = projectUrl() + '/papers/bib';
  $('bib-link').dataset.projectDownload = '';
}

function setRunOrderBusy(busy) {
  const list = $('recent-runs');
  list.setAttribute('aria-busy', String(busy));
  for (const button of list.querySelectorAll('.run-order button')) button.disabled = busy;
}

function renderRuns() {
  const runs = state.runFilter ?? state.project.runs;
  const canReorder = state.project.role !== 'viewer' && !$('task-query').value.trim();
  const items = runs.map((run, index) => {
    const row = element('div', '', 'run-entry');
    row.id = 'run-entry-' + run.id;
    const button = element('button', '', 'run-row');
    button.type = 'button';
    const title = element('span', (run.pinned ? '◆ ' : '') + run.title, 'run-label');
    const status = element('span', statuses[run.status] ?? run.status, 'quiet');
    button.append(title, status);
    if (state.run === run.id) button.setAttribute('aria-current', 'true');
    button.addEventListener('click', () => watchRun(run.id));
    row.append(button);
    if (canReorder) {
      const controls = element('div', '', 'run-order');
      for (const [neighbor, placement, symbol, label] of [
        [runs[index - 1], 'before', '↑', '上移'], [runs[index + 1], 'after', '↓', '下移'],
      ]) {
        if (!neighbor || neighbor.pinned !== run.pinned || neighbor.archived !== run.archived) continue;
        const move = element('button', symbol, 'text-button');
        move.type = 'button';
        move.dataset.placement = placement;
        move.title = label + ' ' + run.title;
        move.setAttribute('aria-label', move.title);
        move.addEventListener('click', async () => {
          const version = state.projectVersion;
          if (reorderingRuns === version) return;
          reorderingRuns = version;
          setRunOrderBusy(true);
          let saved = false;
          try {
            await jsonRequest(projectUrl() + '/runs/' + run.id + '/order', { target: neighbor.id, placement });
            if (version !== state.projectVersion) return;
            await refreshProject();
            saved = true;
          } catch (error) { notice(error.message, true); }
          finally {
            if (reorderingRuns === version) reorderingRuns = undefined;
            if (version === state.projectVersion) setRunOrderBusy(false);
          }
          if (saved && version === state.projectVersion) {
            const updated = $(row.id);
            (updated?.querySelector('[data-placement="' + placement + '"]') ?? updated?.querySelector('.run-row'))?.focus();
          }
        });
        controls.append(move);
      }
      if (controls.childElementCount) row.append(controls);
    }
    return row;
  });
  $('recent-runs').replaceChildren(...(items.length ? items : [empty(state.runFilter ? '没有匹配的任务。' : '项目还没有研究任务。')]));
  setRunOrderBusy(reorderingRuns === state.projectVersion);
}

async function refreshRunFilters() {
  if (!state.project) return;
  const q = $('task-query').value.trim();
  const archived = $('show-archived').checked ? '1' : '0';
  const version = state.projectVersion;
  const results = q || archived === '1'
    ? await api(projectUrl() + '/runs?' + new URLSearchParams({ q, archived }))
    : null;
  if (version !== state.projectVersion || q !== $('task-query').value.trim() ||
      (archived === '1') !== $('show-archived').checked) return;
  state.runFilter = results;
  renderRuns();
}

function setFollowUp(id, label = '') {
  state.followUp = id;
  $('followup-state').hidden = !id;
  $('followup-label').textContent = '继续对话 · ' + label;
}

function closePromptCommands() {
  $('prompt-commands').hidden = true;
  $('prompt').removeAttribute('aria-activedescendant');
}

function usePromptTemplate(name) {
  $('prompt').value = templates[name];
  closePromptCommands();
  $('prompt').focus();
}

function highlightPromptCommand(button) {
  $('prompt-commands').querySelector('[aria-selected="true"]')?.setAttribute('aria-selected', 'false');
  button.setAttribute('aria-selected', 'true');
  $('prompt').setAttribute('aria-activedescendant', button.id);
}

function slashCommands() {
  const localCommands = state.localCodex ? [{ name: 'codex', label: '使用本机 Codex', apply: () => {
    $('task-codex').checked = true;
    renderConfig();
    $('prompt').value = '';
    closePromptCommands();
    $('prompt').focus();
  } }] : [];
  const templatesToShow = Object.entries(templateLabels).map(([name, label]) => ({ name, label, apply: () => usePromptTemplate(name) }));
  const skillsToShow = state.project.skills.map(skill => ({ name: '', label: skill.name, apply: () => {
    const boxes = [...$('task-skills').querySelectorAll('input')];
    const box = boxes.find(input => input.value === skill.id);
    if (!box) return;
    if (!box.checked && boxes.filter(input => input.checked).length >= 5) return notice('最多可以选择五个项目技能。', true);
    box.checked = true;
    $('task-config').open = true;
    $('prompt').value = '';
    closePromptCommands();
    $('prompt').focus();
  } }));
  return [...localCommands, ...templatesToShow, ...skillsToShow];
}

const filePathLabel = file => [file.folder, file.name].filter(Boolean).join('/');

function addTaskReference(run) {
  if (state.references.size >= 3 && !state.references.has(run.id)) {
    notice('每项研究最多引用三个已完成任务。', true);
    return false;
  }
  state.references.set(run.id, run.title || run.prompt?.slice(0, 90) || '研究任务');
  renderTaskReferences();
  return true;
}

function mentionChoices(prompt, match) {
  const value = prompt.value;
  const end = prompt.selectionStart;
  const start = match.index + match[0].indexOf('@');
  const commit = select => {
    if (value !== prompt.value || !select()) return;
    prompt.setRangeText('', start, end, 'end');
    closePromptCommands();
    prompt.focus();
  };
  const latest = new Map();
  for (const file of state.project.files) {
    const path = filePathLabel(file);
    if (!latest.has(path)) latest.set(path, file);
  }
  const files = [...latest].map(([path, file]) => ({ label: '文件 · ' + path, apply: () => commit(() => {
    if (state.attachments.size >= 8 && !state.attachments.has(file.id)) {
      notice('每项研究最多引用八个项目文件。', true);
      return false;
    }
    state.attachments.set(file.id, file);
    renderTaskAttachments();
    return true;
  }) }));
  const directories = state.project.folders.map(path => ({ label: '目录 · ' + path, apply: () => commit(() => {
    if (state.directories.size >= 8 && !state.directories.has(path)) {
      notice('每项研究最多引用八个项目目录。', true);
      return false;
    }
    state.directories.add(path);
    renderTaskAttachments();
    return true;
  }) }));
  const tasks = state.project.runs.filter(run => run.status === 'completed')
    .map(run => ({ label: '任务 · ' + run.title, apply: () => commit(() => addTaskReference(run)) }));
  return [...directories, ...files, ...tasks];
}

function showPromptCommands() {
  if (!state.project || state.projectLoading || state.project.role === 'viewer') return closePromptCommands();
  const prompt = $('prompt');
  const slash = /^\/([^\n]*)$/.exec(prompt.value);
  const mention = prompt.selectionStart === prompt.selectionEnd &&
    /(?:^|[\s([{（【，、])@([^@\n]*)$/u.exec(prompt.value.slice(0, prompt.selectionStart));
  if (!slash && !mention) return closePromptCommands();
  const query = (slash || mention)[1].trim().toLowerCase();
  const choices = slash ? slashCommands() : mentionChoices(prompt, mention);
  const actions = choices.filter(entry => `${entry.name ?? ''} ${entry.label}`.toLowerCase().includes(query));
  const menu = $('prompt-commands');
  menu.setAttribute('aria-label', slash ? '研究任务命令和技能' : '研究任务引用');
  const buttons = actions.slice(0, 15).map(({ name, label, apply }, index) => {
    const button = element('button', name ? `/${name} · ${label}` : label, 'prompt-command');
    button.type = 'button';
    button.id = 'prompt-command-' + index;
    button.setAttribute('role', 'option');
    button.setAttribute('aria-selected', 'false');
    button.addEventListener('click', apply);
    return button;
  });
  menu.replaceChildren(...buttons);
  if (!buttons.length) return closePromptCommands();
  menu.hidden = false;
  highlightPromptCommand(buttons[0]);
}

function renderTaskReferences() {
  const row = $('task-references');
  row.hidden = !state.references.size;
  row.replaceChildren(...[...state.references].map(([id, title]) => {
    const button = element('button', title + ' ×', 'chip');
    button.type = 'button';
    button.setAttribute('aria-label', '移除参考任务 ' + title);
    button.addEventListener('click', () => {
      state.references.delete(id);
      renderTaskReferences();
    });
    return button;
  }));
}

function renderTaskAttachments() {
  const row = $('task-attachments');
  const entries = [
    ...[...state.attachments.values()].map(file => ({ path: filePathLabel(file), type: '文件', remove: () => state.attachments.delete(file.id) })),
    ...[...state.directories].map(path => ({ path, type: '目录', remove: () => state.directories.delete(path) })),
    ...(state.chartRevision ? [{ path: state.chartRevision.title, type: '图表修订', remove: () => { state.chartRevision = null; } }] : []),
  ];
  row.hidden = !entries.length;
  row.replaceChildren(...entries.map(({ path, type, remove }) => {
    const button = element('button', path + ' ×', 'chip');
    button.type = 'button';
    button.setAttribute('aria-label', '移除项目' + type + ' ' + path);
    button.addEventListener('click', () => {
      remove();
      renderTaskAttachments();
    });
    return button;
  }));
}

function resetSkillForm() {
  state.skillEdit = null;
  $('skill-name').value = '';
  $('skill-body').value = '';
  $('skill-form-title').textContent = '添加技能';
  $('cancel-skill-edit').hidden = true;
}

function renderSkills() {
  const skills = state.project.skills ?? [];
  const selected = new Set([...$('task-skills').querySelectorAll('input:checked')].map(input => input.value));
  $('task-skill-field').hidden = !skills.length;
  $('task-skills').replaceChildren(...skills.map(skill => {
    const label = element('label', '', 'checkbox');
    const input = element('input');
    input.type = 'checkbox';
    input.value = skill.id;
    input.checked = selected.has(skill.id);
    label.append(input, document.createTextNode(skill.name));
    return label;
  }));
  $('skills-list').replaceChildren(...(skills.length ? skills.map(skill => {
    const panel = element('article', '', 'card paper');
    panel.append(element('h3', skill.name), element('p', skill.instructions.slice(0, 200), 'quiet'));
    const actions = element('div', '', 'paper-actions');
    actions.append(actionButton('编辑', () => {
      state.skillEdit = skill.id;
      $('skill-form-title').textContent = '编辑技能';
      $('skill-name').value = skill.name;
      $('skill-body').value = skill.instructions;
      $('cancel-skill-edit').hidden = false;
      $('skill-name').focus();
    }), actionButton('移除', async () => {
      if (!window.confirm('移除技能「' + skill.name + '」？')) return;
      await api(projectUrl() + '/skills/' + skill.id, { method: 'DELETE' });
      if (state.skillEdit === skill.id) resetSkillForm();
      await refreshProject();
    }));
    if (state.project.role !== 'viewer') panel.append(actions);
    return panel;
  }) : [empty('项目还没有安装技能。')]));
  $('skill-form').hidden = state.project.role === 'viewer';
  $('skill-catalog').replaceChildren(...(state.project.skillCatalog ?? []).map(item => {
    const panel = element('article', '', 'card paper');
    const details = element('details');
    details.append(element('summary', '查看技能说明'), element('p', item.instructions, 'skill-instructions'));
    panel.append(element('h3', item.name), element('p', item.description), details);
    if (item.installed) panel.append(element('p', '已安装到此项目', 'quiet'));
    else if (state.project.role !== 'viewer') {
      panel.append(actionButton('安装到项目', async () => {
        const version = state.projectVersion;
        await jsonRequest(projectUrl() + '/skills/catalog', { id: item.id });
        if (version === state.projectVersion) await refreshProject();
      }));
    }
    return panel;
  }));
}

function renderExtensions() {
  $('task-mcp-field').hidden = !state.extensions.length;
  $('task-mcp').replaceChildren(...state.extensions.map(service => {
    const label = element('label', '', 'checkbox');
    const input = element('input');
    input.type = 'checkbox';
    input.value = service.id;
    label.append(input, document.createTextNode(service.name));
    return label;
  }));
  $('mcp-list').replaceChildren(...(state.extensions.length ? state.extensions.map(service => {
    const card = element('article', '', 'card paper');
    card.append(element('h3', service.name), element('p', service.tools.join('、'), 'quiet'));
    return card;
  }) : [empty('宿主尚未登记 MCP 扩展。')]));
}

function renderInputFiles(field, files, selected = new Set()) {
  const labels = files.map(file => {
    const label = element('label', '', 'checkbox');
    const input = element('input');
    input.type = 'checkbox';
    input.value = file.id;
    input.checked = selected.has(file.id);
    label.append(input, document.createTextNode(file.folder ? file.folder + '/' + file.name : file.name));
    return label;
  });
  $(field).replaceChildren(...(labels.length ? labels : [element('span', '无项目输入文件', 'quiet')]));
}

function renderComputeFiles() {
  for (const field of ['compute-files', 'console-files']) {
    renderInputFiles(field, state.project.files, new Set(selectedFiles(field)));
  }
}

function selectedFiles(field) {
  return [...$(field).querySelectorAll('input:checked')].map(input => input.value);
}

function renderComputeHost() {
  const host = state.hosts.find(item => item.id === $('compute-host').value);
  $('compute-gpu-label').hidden = !host?.gpu;
  if (!host?.gpu) $('compute-gpu').checked = false;
  const canSnapshot = host && host.type !== 'embedded';
  $('compute-checkpoint-label').hidden = !canSnapshot;
  if (!canSnapshot) $('compute-checkpoints').checked = false;
  const canEdit = state.project && state.project.role !== 'viewer';
  $('compute-form').hidden = !canEdit || !state.hosts.length;
  $('python-console').hidden = !canEdit || !state.hosts.some(item => item.type === 'embedded');
}

function renderBrowser() {
  const available = state.browserConfig?.enabled && state.project && state.project.role !== 'viewer';
  $('browser-availability').hidden = Boolean(available);
  $('browser-availability').textContent = state.project?.role === 'viewer'
    ? '项目浏览器需要编辑权限。' : '此宿主未配置研究浏览器。';
  $('browser-form').hidden = !available;
  $('task-browser-label').hidden = !available;
  const active = state.browser;
  const open = Boolean(available && active?.open);
  $('browser-view').hidden = !open;
  $('browser-close').hidden = !open;
  $('browser-mode').hidden = !open;
  $('browser-resume').hidden = !available || open || !active?.lastUrl;
  $('browser-clear-history').hidden = !available || !active?.history?.length;
  $('browser-history').hidden = !open || !active.history.length;
  if (!open) return;
  $('browser-title').textContent = active.title || '项目浏览器';
  $('browser-current').textContent = active.url;
  $('browser-mode').textContent = active.mode === 'agent' ? '人工接管' : '交给助手';
  $('browser-mode').disabled = active.signIn === true;
  $('browser-manual').hidden = active.mode !== 'human';
  $('browser-submit').hidden = !active.forms;
  $('browser-password-label').hidden = !active.forms;
  $('browser-image').toggleAttribute('data-human', active.mode === 'human');
  $('browser-image').src = projectUrl() + '/browser/screenshot?v=' + Date.now();
  $('browser-history-list').replaceChildren(...active.history.slice().reverse().map(entry => element('li', entry.url)));
}

async function refreshBrowser() {
  if (!state.browserConfig?.enabled || !state.project || state.project.role === 'viewer') {
    renderBrowser();
    return;
  }
  const version = state.projectVersion;
  const value = await api(projectUrl() + '/browser');
  if (version !== state.projectVersion) return;
  state.browser = value;
  renderBrowser();
}

async function browserAction(action, values = {}) {
  if (!state.project) return;
  const version = state.projectVersion;
  const next = await jsonRequest(projectUrl() + '/browser', { action, ...values });
  if (version !== state.projectVersion) return;
  state.browser = next;
  renderBrowser();
}

function renderUsage(usage) {
  const { month, limit, totals, recent } = usage;
  $('usage-totals').textContent = month + ' UTC · ' + totals.calls + ' 次请求 · ' +
    totals.reported + ' 次返回 token 记录' + (limit === null ? '' : ' · 上限 ' + limit);
  $('usage-limit').value = limit === null ? '' : limit;
  const owner = state.project.role === 'owner';
  $('usage-limit-label').hidden = !owner;
  $('usage-actions').hidden = !owner;
  if (!recent.length) {
    $('usage-ledger').replaceChildren(empty('项目还没有模型调用。'));
    return;
  }
  const table = element('table');
  const thead = element('thead');
  const header = element('tr');
  header.append(...['时间', '模型', '输入', '输出', '缓存'].map(value => element('th', value)));
  thead.append(header);
  const tbody = element('tbody');
  for (const item of recent) {
    const row = element('tr');
    row.append(...[regional.date(item.created), item.model, regional.number(item.input_tokens), regional.number(item.output_tokens), regional.number(item.cached_tokens)]
      .map(value => element('td', value === null ? '—' : String(value))));
    tbody.append(row);
  }
  table.append(thead, tbody);
  $('usage-ledger').replaceChildren(table);
}

async function refreshUsage() {
  if (!state.project) return;
  const version = state.projectVersion;
  const value = await api(projectUrl() + '/usage');
  if (version === state.projectVersion) renderUsage(value);
}

async function showTicket(id) {
  const ticket = await api('/api/tickets/' + id);
  state.ticket = id;
  $('ticket-details').hidden = false;
  $('ticket-detail-title').textContent = ticket.title;
  $('reply-status').value = ticket.status;
  $('ticket-posts').replaceChildren(...ticket.posts.map(post => {
    const message = element('div', '', 'paper');
    message.append(element('p', post.author + ' · ' + regional.date(post.created), 'quiet'),
      element('div', post.text, 'article'));
    return message;
  }));
}

async function refreshSupport() {
  if (!state.hosted) return;
  const [notices, tickets] = await Promise.all([api('/api/notices'), api('/api/tickets')]);
  $('notice-editor').hidden = !state.user?.admin;
  $('notices-list').replaceChildren(...(notices.length ? notices.map(notice => {
    const card = element('article', '', 'card paper');
    card.append(element('h3', notice.title), element('p', notice.text));
    if (state.user?.admin) card.append(actionButton('撤下', async () => {
      await api('/api/notices/' + notice.id, { method: 'DELETE' });
      await refreshSupport();
    }));
    return card;
  }) : [empty('暂无公告。')]));
  $('tickets-list').replaceChildren(...(tickets.length ? tickets.map(ticket => {
    const row = element('article', '', 'card paper');
    row.append(element('h3', ticket.title), element('p', ticket.author + ' · ' +
      (ticket.status === 'resolved' ? '已解决' : '处理中'), 'quiet'),
    actionButton('查看工单', () => showTicket(ticket.id)));
    return row;
  }) : [empty('暂无工单。')]));
}

async function refreshHosts() {
  state.hosts = await api('/api/hosts');
  $('add-ssh-host').hidden = !state.user?.admin;
  const choices = state.hosts.map(host => [host.id, host.name]);
  fillSelect($('task-host'), [['', '关闭'], ...choices], $('task-host').value);
  fillSelect($('compute-host'), choices, $('compute-host').value);
  $('task-host-label').hidden = !choices.length;
  renderComputeHost();
  const panels = state.hosts.map(host => {
    const panel = element('article', '', 'card paper');
    const status = element('p', '尚未检测', 'quiet');
    const devices = element('div');
    panel.append(element('h3', host.name), element('p', [host.type === 'ssh' ? 'SSH' : '本机', host.image, host.gpu && 'GPU'].filter(Boolean).join(' · '), 'quiet'), status);
    const check = actionButton('检测宿主', async () => {
      check.disabled = true;
      status.textContent = '正在检测…';
      devices.replaceChildren();
      try {
        const value = await api('/api/hosts/' + host.id);
        status.textContent = value.ready ? '容器可用 · ' + value.engine : '暂不可用 · ' + value.error;
        if (value.gpuProbe === undefined) return;
        if (value.gpuProbe.status !== 'ready') {
          devices.append(element('p', value.gpuProbe.status === 'empty' ? '未发现 NVIDIA GPU。' : '无法读取 NVIDIA GPU 指标。', 'quiet'));
          return;
        }
        devices.append(...value.gpuProbe.devices.map(device => {
          const memory = device.totalMiB === null ? '' : '显存 ' + (device.usedMiB === null ? '' : device.usedMiB + ' / ') + device.totalMiB + ' MiB';
          const usage = device.utilization === null ? '' : '使用率 ' + device.utilization + '%';
          return element('p', ['GPU ' + device.index, device.name, device.driver, memory, usage].filter(Boolean).join(' · '), 'quiet');
        }));
      } catch (error) {
        status.textContent = error.message;
      } finally { check.disabled = false; }
    });
    panel.append(devices, check);
    if (host.remoteTerminal && state.project?.role !== 'viewer') {
      panel.append(actionButton('打开 SSH 终端', () => openRemoteTerminal(host)));
    }
    if (host.managed && state.user?.admin) panel.append(actionButton('移除此宿主', async () => {
      if (!window.confirm('移除「' + host.name + '」？')) return;
      await api('/api/hosts/' + host.id, { method: 'DELETE' });
      await refreshHosts();
    }));
    return panel;
  });
  $('hosts-list').replaceChildren(...(panels.length ? panels : [empty('尚未登记计算宿主。启动选项见使用说明。')]));
}

function showProjectCopy({ sourceName, originalFolder, from }, folders, address, version, update) {
  const dialog = $('file-copy-dialog');
  const folder = $('file-copy-folder');
  const name = $('file-copy-name');
  const error = $('file-copy-error');
  const submit = $('file-copy-submit');
  const close = $('file-copy-close');
  const kind = from ? '目录' : '文件';
  const parts = from ? null : sourceName.match(/^(.*)(\.[^.]+)$/);
  const localCopy = parts ? parts[1] + ' 副本' + parts[2] : sourceName + ' 副本';
  let typed = false;
  const destinations = from ? folders.filter(path => path !== from && !path.startsWith(from + '/')) : folders;
  $('file-copy-title').textContent = '复制项目' + kind;
  submit.textContent = '复制' + kind;
  folder.replaceChildren(new Option('项目根目录', ''), ...destinations.map(path => new Option(path, path)));
  folder.value = originalFolder;
  folder.onchange = () => { if (!typed) name.value = folder.value === originalFolder ? localCopy : sourceName; };
  name.value = localCopy;
  name.oninput = () => { typed = true; };
  error.hidden = true;
  dialog.oncancel = event => { if (submit.disabled) event.preventDefault(); };
  $('file-copy-form').onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    if (version !== state.projectVersion) {
      dialog.close();
      return;
    }
    const destination = { name: name.value, folder: folder.value, ...(from ? { from } : { createOnly: true }) };
    submit.disabled = close.disabled = name.disabled = folder.disabled = true;
    error.hidden = true;
    try {
      await jsonRequest(address, destination);
      dialog.close();
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
      return;
    } finally { submit.disabled = close.disabled = name.disabled = folder.disabled = false; }
    if (version === state.projectVersion) await update().catch(failure => notice(failure.message, true));
  };
  dialog.showModal();
}

async function renderFileManager() {
  const base = projectUrl();
  const version = state.projectVersion;
  const [project, trash] = await Promise.all([api(base), api(base + '/trash')]);
  if (version !== state.projectVersion) return;
  const update = async () => {
    await refreshProject();
    if (version === state.projectVersion) await renderFileManager();
  };
  const row = (file, archived) => {
    const line = element('div', '', 'manage-row');
    line.append(element('span', (file.folder ? file.folder + '/' : '') + file.name, 'name'));
    const address = base + '/files/' + file.id;
    if (archived) {
      line.append(actionButton('恢复', async () => { await jsonRequest(address + '/restore', {}); await update(); }));
    } else {
      if (/\.(md|mmd|ipynb|txt|tex|typ|bib|csv|json|py|xml|svg|sty|cls|bst)$/i.test(file.name)) {
        line.append(actionButton('版本', () => showFileVersions(file, base)));
      }
      const copy = actionButton('复制', () => showProjectCopy({ sourceName: file.name, originalFolder: file.folder ?? '' },
        project.folders ?? [], address + '/copy', version, update));
      copy.disabled = project.role === 'viewer';
      line.append(actionButton('重命名', async () => {
        const name = window.prompt('文件名', file.name);
        if (!name || name === file.name) return;
        await jsonRequest(address, { name }, 'PATCH');
        await update();
      }), copy, actionButton('移动', async () => {
        const folder = window.prompt('移动到项目目录，根目录请留空', file.folder ?? '');
        if (folder === null) return;
        await jsonRequest(address, { folder }, 'PATCH');
        await update();
      }), actionButton('移到回收站', async () => {
        await api(address, { method: 'DELETE' });
        await update();
      }));
    }
    return line;
  };
  $('files-manager-list').replaceChildren(...(project.files.length ? project.files.map(file => row(file, false)) : [empty('没有项目文件。')]));
  $('files-trash-list').replaceChildren(...(trash.length ? trash.map(file => row(file, true)) : [empty('回收站为空。')]));
  const downloadError = $('folder-download-error');
  downloadError.hidden = true;
  $('folders-list').replaceChildren(...(project.folders ?? []).map(path => {
    const item = element('div', '', 'manage-row');
    item.append(element('span', path + '/', 'name'));
    const archive = actionButton('下载 ZIP', async () => {
      downloadError.hidden = true;
      try {
        const response = await fetch(base + '/folders/archive?' + new URLSearchParams({ path }));
        if (!response.ok) {
          const detail = await response.json().catch(() => null);
          throw new Error(detail?.error || '目录下载失败（HTTP ' + response.status + '）。');
        }
        const data = await response.blob();
        if (version === state.projectVersion) await downloadBlob(data, downloadFilename(response, path.split('/').at(-1) + '.zip'));
      } catch (error) {
        if (version !== state.projectVersion) return;
        downloadError.textContent = error.message;
        downloadError.hidden = false;
      }
    });
    archive.setAttribute('aria-label', '下载 ' + path + ' ZIP');
    item.append(archive);
    if (project.role !== 'viewer') {
      const parts = path.split('/');
      const sourceName = parts.pop();
      item.append(actionButton('复制目录', () => showProjectCopy({ sourceName, originalFolder: parts.join('/'), from: path },
        project.folders ?? [], base + '/folders/copy', version, update)), actionButton('移动或重命名', async () => {
        const destination = window.prompt('项目中的目标目录路径', path);
        if (!destination?.trim() || destination === path) return;
        await jsonRequest(base + '/folders', { from: path, to: destination }, 'PATCH');
        await refreshProject();
        await renderFileManager();
      }), actionButton('删除空目录', async () => {
        await api(base + '/folders?' + new URLSearchParams({ path }), { method: 'DELETE' });
        await refreshProject();
        await renderFileManager();
      }));
    }
    return item;
  }));
  $('export-folder').hidden = typeof window.showDirectoryPicker !== 'function' || !project.files.length;
  $('export-delivery').hidden = project.role === 'viewer';
  $('delivery-options').hidden = project.role === 'viewer';
  await renderDirectoryLink(project);
}

const directoryKey = id => id + ':' + (state.user?.id ?? 'local');

async function renderDirectoryLink(project) {
  const enabled = typeof window.showDirectoryPicker === 'function' && project.role !== 'viewer';
  $('directory-link').hidden = !enabled;
  if (!enabled) return;
  const binding = await folderBinding(directoryKey(project.id));
  if (state.project?.id !== project.id) return;
  if (state.project?.id !== project.id) return;
  $('bind-directory').hidden = Boolean(binding);
  $('sync-directory').hidden = !binding;
  $('unbind-directory').hidden = !binding;
  $('directory-name').textContent = binding?.handle.name || '';
}

async function showFileVersions(file, base, against) {
  const version = state.projectVersion;
  const request = ++comparisonRequest;
  const url = base + '/files/' + encodeURIComponent(file.id);
  const versions = await api(url + '/versions');
  if (version !== state.projectVersion || request !== comparisonRequest) return;
  const choices = versions.filter(other => other.id !== file.id);
  versionFile = { url, version, choices };
  const current = versions.findIndex(item => item.id === file.id);
  const baselineAvailable = !against || choices.some(item => item.id === against);
  const selected = against ?? versions[current + 1]?.id ?? choices[0]?.id;
  $('versions-title').textContent = file.name + ' · 文本版本';
  $('version-picker').hidden = !choices.length;
  prepareFileDownload($('version-current-download'), file);
  $('version-reference-download').replaceChildren();
  const options = choices.map(item => [item.id, regional.date(item.created) + ' · ' + (item.folder ? item.folder + '/' : '') + item.name]);
  if (!baselineAvailable && choices.length) options.unshift(['', '选择其他版本']);
  fillSelect($('version-base'), options, selected);
  $('version-summary').textContent = baselineAvailable
    ? (choices.length ? '正在比较版本…' : '此文件只有一个可用版本。') : '找不到此操作保存时的参照版本，可在回收站或版本列表中查看。';
  $('version-diff').hidden = true;
  if (!$('versions-dialog').open) $('versions-dialog').showModal();
  if (choices.length && baselineAvailable) await renderFileDiff();
}

async function renderFileDiff() {
  const file = versionFile;
  if (!file || file.version !== state.projectVersion) return;
  const request = ++comparisonRequest;
  const status = $('version-summary');
  const output = $('version-diff');
  const current = () => file.version === state.projectVersion && request === comparisonRequest && $('versions-dialog').open;
  output.hidden = true;
  const reference = file.choices.find(item => item.id === $('version-base').value);
  const download = $('version-reference-download');
  download.replaceChildren();
  if (!reference) {
    status.textContent = '请选择用于比较的参照版本。';
    return;
  }
  const link = element('a', '下载参照版本', 'button secondary');
  prepareFileDownload(link, reference);
  download.append(link);
  status.textContent = '正在比较版本…';
  try {
    const result = await api(file.url + '/compare?' + new URLSearchParams({ against: reference.id }));
    if (!current()) return;
    const { changes, summary: counts } = result;
    status.textContent = counts.added || counts.removed ? '新增 ' + counts.added + ' 行 · 删除 ' + counts.removed + ' 行' : '这两个文本版本逐行一致。';
    output.replaceChildren(...changes.map(change => {
      const prefix = change.kind === 'added' ? '+ ' : change.kind === 'removed' ? '− ' : '  ';
      const lines = change.text.replace(/\n$/, '').split('\n');
      return element('span', lines.map(line => prefix + line).join('\n'), change.kind);
    }));
    output.hidden = false;
  } catch (error) {
    if (!current()) return;
    if (error.status === 403 || error.status === 404) link.remove();
    status.textContent = error.message;
  }
}

function refreshCsvChoices() {
  const items = state.project.files.filter(file => /\.csv$/i.test(file.name)).map(file => [file.id, file.name]);
  fillSelect($('csv-file'), [['', '选择项目 CSV'], ...items], $('csv-file').value);
  if (!items.some(([id]) => id === state.csv?.id)) state.csv = null;
  updateChartControls();
}

async function refreshProject() {
  const version = state.projectVersion;
  const project = await api(projectUrl());
  if (state.projectVersion !== version) return;
  state.project = project;
  renderSidebar();
  renderRuns();
  renderPapers();
  renderSkills();
  renderComputeFiles();
  refreshCsvChoices();
  if (state.runFilter || $('task-query').value || $('show-archived').checked) await refreshRunFilters();
}

async function selectProject(id) {
  const nextVersion = ++state.projectVersion;
  state.projectLoading = true;
  $('start-task').disabled = true;
  previewScan?.controller?.abort();
  spreadsheetFile?.controller?.abort();
  previewScan = null;
  closeTerminal();
  closeRemoteTerminal();
  terminalFolderChoice?.abort();
  terminalFolderChoice = undefined;
  terminalFolder = undefined;
  $('workspace-status').textContent = '';
  $('workspace-toggle').disabled = true;
  $('workspace-sync').hidden = true;
  $('workspace-pick').hidden = true;
  $('workspace-reset').hidden = true;
  resetRunReplay();
  clearTimeout(state.poll);
  screenSelection.clear();
  $('reference-import-result').hidden = true;
  $('screening-stage').value = 'abstract';
  $('screening-filter').value = '';
  $('screening-reason').value = '';
  state.run = null;
  state.selectedRun = null;
  state.runFilter = null;
  clearTimeout(runSearchTimer);
  setFollowUp(null);
  closePromptCommands();
  state.references.clear();
  renderTaskReferences();
  state.attachments.clear();
  state.directories.clear();
  state.chartRevision = null;
  renderTaskAttachments();
  resetSkillForm();
  $('task-skills').replaceChildren();
  $('task-screening').checked = false;
  $('task-mcp').querySelectorAll('input').forEach(input => { input.checked = false; });
  $('compute-files').replaceChildren();
  $('console-files').replaceChildren();
  $('console-log').textContent = '';
  $('console-code').value = '';
  $('console-save').checked = false;
  consoleVersion++;
  $('task-query').value = '';
  $('show-archived').checked = false;
  state.chart = null;
  state.chartId = null;
  setChartRevision(null);
  state.csv = null;
  state.browser = null;
  $('browser-text').value = '';
  $('browser-text').type = 'text';
  $('browser-password').checked = false;
  $('task-browser').checked = false;
  state.results = [];
  if (nextVersion !== 1) $('prompt').value = '';
  $('run-details').hidden = true;
  $('data-preview').hidden = true;
  $('chart-preview').hidden = true;
  $('compile-status').hidden = true;
  $('sync-report').hidden = true;
  $('latex-preview').hidden = true;
  latexViewer?.close();
  latexViewer = null;
  $('latex-synced').hidden = true;
  $('latex-pdf').removeAttribute('src');
  clearTimeout(latexTimer);
  $('paper-query').value = '';
  $('paper-warning').hidden = true;
  $('latex-text').value = texTemplate;
  $('latex-name').value = 'manuscript.tex';
  updateCompileControls();
  latexFolder = '';
  let project;
  try { project = await api(projectUrl(id)); }
  catch (error) {
    if (state.projectVersion !== nextVersion) return;
    state.projectLoading = false;
    if (state.project) renderProjects(state.project.id);
    $('start-task').disabled = !state.project || state.project.role === 'viewer';
    throw error;
  }
  if (state.projectVersion !== nextVersion) return;
  state.project = project;
  state.projectLoading = false;
  if (document.activeElement === $('prompt')) showPromptCommands();
  if (state.tab === 'compute') await refreshTerminalWorkspace();
  $('python-console').hidden = !state.hosts.some(host => host.type === 'embedded') || project.role === 'viewer';
  renderProjects(id);
  renderSidebar();
  renderRuns();
  renderPapers();
  renderSkills();
  renderComputeFiles();
  renderComputeHost();
  refreshCsvChoices();
  renderBrowser();
  if (state.tab === 'browser') await refreshBrowser();
  if (state.tab === 'usage') await refreshUsage();
  localStorage.setItem('yanlu-project', id);
}

function renderRun(run) {
  state.selectedRun = run;
  $('run-details').hidden = false;
  $('run-title').textContent = run.title || (run.prompt.length > 90 ? run.prompt.slice(0, 90) + '…' : run.prompt);
  $('run-meta').textContent = run.model + ' · ' + statuses[run.status];
  const waiting = run.status === 'waiting';
  const queued = run.status === 'queued';
  $('follow-up').hidden = run.status === 'running' || waiting || queued;
  $('reference-run').hidden = run.status !== 'completed' || !run.answer?.trim() || state.project.role === 'viewer';
  const references = run.preferences?.references ?? [];
  $('run-references').hidden = !references.length;
  $('run-references').replaceChildren(...(references.length ? [element('span', '参考任务', 'quiet'), ...references.map(reference => {
    const item = element('button', reference.title + (reference.excerpt ? '（节选）' : ''), 'text-button');
    item.type = 'button';
    item.addEventListener('click', () => watchRun(reference.id));
    return item;
  })] : []));
  const attachments = run.preferences?.attachments ?? [];
  const attachmentRow = $('run-attachments');
  attachmentRow.hidden = !attachments.length;
  attachmentRow.replaceChildren(...(attachments.length ? [element('span', '项目文件', 'quiet'), ...attachments.map(file => {
    const button = element('button', filePathLabel(file), 'text-button');
    button.type = 'button';
    button.addEventListener('click', () => {
      const available = state.project.files.find(item => item.id === file.id);
      if (!available) return notice('该文件版本当前不可用。', true);
      void openFile(available).catch(error => notice(error.message, true));
    });
    return button;
  })] : []));
  const directories = run.preferences?.directories ?? [];
  const directoryRow = $('run-directories');
  directoryRow.hidden = !directories.length;
  directoryRow.replaceChildren(...(directories.length ? [element('span', '项目目录', 'quiet'),
    ...directories.map(path => element('span', path))] : []));
  $('pin-run').textContent = run.pinned ? '取消置顶' : '置顶';
  $('archive-run').textContent = run.archived ? '恢复到任务' : '归档';
  $('share-run').hidden = run.status !== 'completed' || state.project.role === 'viewer';
  $('revoke-run').hidden = !run.sharedAt || state.project.role === 'viewer';
  $('resume-run').hidden = !waiting || run.unconfirmedCompute || run.computeStopPending || state.project.role === 'viewer' ||
    (run.preferences?.engine === 'codex' && !state.localCodex);
  $('resume-run').textContent = run.unconfirmedTool ? '跳过未确认工具并恢复'
    : run.unconfirmedModel?.role === 'review' ? '重试未确认的复核'
      : run.unconfirmedModel ? '重试未确认的模型请求' : '恢复任务';
  $('keep-run-answer').hidden = !waiting || run.unconfirmedModel?.role !== 'review' || state.project.role === 'viewer';
  $('stop-run').hidden = (!waiting && !queued && run.status !== 'running') || state.project.role === 'viewer';
  $('stop-run').textContent = queued ? '取消排队' : run.unconfirmedCompute ? '结束作业记录' :
    run.computeStopPending ? '重试确认停止' : '停止任务';
  renderRunMessages(run);
  $('open-run-replay').hidden = Boolean(runReplay) || !['completed', 'failed', 'stopped'].includes(run.status) || !run.events.length;
  if (runReplay?.id === run.id) updateRunReplay();
  else renderRunHistory(run);
}

function renderRunHistory(run, position = run.events.length) {
  const list = $('run-events');
  const events = run.events.slice(0, position);
  const lastSequence = events.at(-1)?.seq ?? -Infinity;
  while (list.lastElementChild && Number(list.lastElementChild.dataset.seq) > lastSequence) list.lastElementChild.remove();
  const present = new Set([...list.children].map(item => Number(item.dataset.seq)));
  const attached = new Set([...list.querySelectorAll('[data-artifact]')].map(item => item.dataset.artifact));
  let streamed = '';
  for (const event of events) {
    const frame = event.detail?.answerFrame;
    if (typeof frame?.delta === 'string') {
      streamed = frame.reset ? frame.delta : streamed + frame.delta;
      continue;
    }
    if (present.has(event.seq)) continue;
    const node = element('li', event.text);
    node.dataset.seq = event.seq;
    if (event.detail) {
      let files = event.detail.files;
      if (!files && ['save_draft', 'create_chart', 'run_python'].includes(event.detail.tool) && event.detail.output) {
        try {
          const output = JSON.parse(event.detail.output);
          if (output) files = event.detail.tool === 'run_python' ? output.files : [output];
        } catch { /* Older records may contain a truncated result. */ }
      }
      if (Array.isArray(files)) for (const file of files) {
        if (typeof file?.id !== 'string' || typeof file.name !== 'string' || attached.has(file.id)) continue;
        attached.add(file.id);
        const row = element('div', '', 'timeline-file');
        row.dataset.artifact = file.id;
        const link = element('a', file.folder ? file.folder + '/' + file.name : file.name, 'text-button');
        prepareFileDownload(link, file);
        link.setAttribute('aria-label', '下载版本 ' + file.name);
        row.append(link);
        if (file.previous && file.kind !== 'chart') {
          row.append(actionButton('查看当次差异', () => showFileVersions(file, projectUrl(), file.previous)));
        }
        node.append(row);
      }
      if (event.detail.computeFrame) {
        const { stdout, stderr } = event.detail.computeFrame;
        if (stdout) node.append(element('pre', stdout));
        if (stderr) {
          const error = element('pre', stderr);
          error.setAttribute('aria-label', '标准错误');
          node.append(error);
        }
      } else {
        const detail = element('details');
        detail.append(element('summary', '查看记录'), element('pre', JSON.stringify(event.detail, null, 2)));
        node.append(detail);
      }
    }
    list.append(node);
  }
  const finished = position >= run.events.length;
  $('run-error').hidden = !finished || !run.error;
  $('run-error').textContent = run.error;
  const answer = finished && run.answer ? run.answer : runReplay?.id === run.id ? streamed : '';
  $('run-answer').hidden = !answer;
  $('run-answer').textContent = answer;
  $('export-answer').hidden = !finished || !run.answer;
  if (finished && run.answer) {
    if (answerUrl) URL.revokeObjectURL(answerUrl);
    answerUrl = URL.createObjectURL(new Blob([run.answer], { type: 'text/markdown;charset=utf-8' }));
    $('export-answer').href = answerUrl;
  }
}

function resetRunReplay() {
  clearTimeout(replayTimer);
  runReplay = undefined;
  $('run-replay-controls').hidden = true;
}

function updateRunReplay() {
  const run = state.selectedRun;
  const { position, playing } = runReplay;
  const count = run.events.length;
  $('run-replay-seek').max = count;
  $('run-replay-seek').value = position;
  $('run-replay-position').value = position + ' / ' + count;
  $('run-replay-previous').disabled = position === 0;
  $('run-replay-next').disabled = position >= count;
  $('run-replay-play').textContent = playing ? '暂停' : position >= count ? '重新播放' : '播放';
  renderRunHistory(run, position);
}

function pauseRunReplay() {
  if (!runReplay) return;
  clearTimeout(replayTimer);
  runReplay.playing = false;
  updateRunReplay();
}

function replayNext() {
  const replay = runReplay;
  const run = state.selectedRun;
  if (!replay?.playing || replay.id !== run?.id || replay.position >= run.events.length) return;
  const first = run.events[replay.position - 1]?.created;
  const next = run.events[replay.position].created;
  const elapsed = Date.parse(next) - Date.parse(first);
  const delay = Number.isFinite(elapsed) ? Math.max(180, Math.min(1400, elapsed)) : 220;
  replayTimer = setTimeout(() => {
    if (runReplay !== replay) return;
    replay.position++;
    replay.playing = replay.position < run.events.length;
    updateRunReplay();
    replayNext();
  }, delay);
}

function seekRunReplay(position) {
  if (!runReplay) return;
  runReplay.position = Math.min(state.selectedRun.events.length, Math.max(0, position));
  pauseRunReplay();
}

const messageStatuses = { queued: '等待交付', adopted: '已交给任务', canceled: '已撤回', discarded: '未交付', forwarded: '已转入续问' };

function renderRunMessages(run) {
  $('run-message-form').hidden = !run.canSupplement && !$('run-message-text').value;
  $('submit-run-message').hidden = !run.canSupplement;
  const list = $('run-messages');
  const messages = run.messages ?? [];
  $('expedite-run-messages').hidden = !run.canExpedite || !messages.some(message => message.canCancel);
  const signature = JSON.stringify([run.id, messages]);
  list.hidden = !messages.length;
  if (list.dataset.signature === signature) return;
  list.dataset.signature = signature;
  const linked = new Set();
  list.replaceChildren(...messages.map(message => {
    const item = element('li');
    item.append(element('p', message.text), element('span', messageStatuses[message.status], 'quiet'));
    if (message.canCancel) item.append(actionButton('撤回消息', async () => {
      const version = state.projectVersion;
      const address = projectUrl() + '/runs/' + run.id;
      await api(address + '/messages?id=' + encodeURIComponent(message.id), { method: 'DELETE' });
      const updated = await api(address);
      if (version === state.projectVersion && state.run === run.id) renderRun(updated);
    }));
    if (message.followup && !linked.has(message.followup)) {
      linked.add(message.followup);
      item.append(actionButton('查看续问', () => watchRun(message.followup)));
    }
    return item;
  }));
}

function watchRun(id) {
  clearTimeout(state.poll);
  resetRunReplay();
  if (state.run !== id) $('run-message-text').value = '';
  state.run = id;
  $('run-details').hidden = true;
  $('run-events').replaceChildren();
  renderRuns();
  const base = projectUrl();
  const version = state.projectVersion;
  const current = () => state.run === id && state.projectVersion === version;
  async function poll() {
    try {
      const run = await api(base + '/runs/' + id);
      if (!current()) return;
      renderRun(run);
      if (['running', 'queued', 'waiting'].includes(run.status)) state.poll = setTimeout(poll, run.status === 'waiting' ? 3200 : 950);
      else await refreshProject();
    } catch (error) {
      if (current()) notice(error.message, true);
    }
  }
  poll();
}

async function changeRun(patch) {
  if (!state.run) return;
  const id = state.run;
  const version = state.projectVersion;
  await jsonRequest(projectUrl() + '/runs/' + id, patch, 'PATCH');
  if (version !== state.projectVersion) return;
  await refreshProject();
  if (state.run === id) watchRun(id);
}

async function showTeam() {
  const id = state.project.id;
  const canInviteSignup = Boolean(state.user?.admin);
  const [members, invitations, signupInvitations] = await Promise.all([
    api(projectUrl(id) + '/members'), api(projectUrl(id) + '/invitations'),
    canInviteSignup ? api(projectUrl(id) + '/enrollments') : [],
  ]);
  if (id !== state.project.id) return;
  $('create-signup-invite').hidden = !canInviteSignup;
  const roles = { owner: '所有者', editor: '编辑者', viewer: '查看者' };
  const rows = members.map(member => {
    const row = element('div', '', 'manage-row');
    row.append(element('span', member.username + ' · ' + roles[member.role], 'name'));
    if (member.role !== 'owner') row.append(actionButton('移除', async () => {
      await api(projectUrl(id) + '/members/' + member.id, { method: 'DELETE' });
      await showTeam();
    }));
    return row;
  });
  $('members-list').replaceChildren(...rows);
  const now = Date.now();
  const listed = [...invitations, ...signupInvitations.map(invitation => ({ ...invitation, signup: true }))];
  $('invitations-list').replaceChildren(...listed.map(invitation => {
    const row = element('div', '', 'manage-row');
    const status = invitation.redeemed ? '已接受' : invitation.revoked ? '已撤销' : invitation.expires <= now
      ? '已过期' : invitation.unavailable ? '用户名已被使用' : '有效至 ' + regional.date(invitation.expires);
    const label = invitation.signup ? '开户邀请 · ' : '';
    row.append(element('span', label + invitation.username + ' · ' + roles[invitation.role] + ' · ' + status, 'name'));
    if (!invitation.redeemed && !invitation.revoked && !invitation.unavailable && invitation.expires > now) row.append(actionButton('撤销邀请', async () => {
      const endpoint = invitation.signup ? '/enrollments/' : '/invitations/';
      await api(projectUrl(id) + endpoint + invitation.id, { method: 'DELETE' });
      if ($('invite-created').dataset.id === invitation.id) clearInvitationLink();
      if (id === state.project.id) await showTeam();
    }));
    return row;
  }));
}

function clearInvitationLink() {
  $('invite-created').hidden = true;
  delete $('invite-created').dataset.id;
  $('invite-url').value = '';
}

async function showSignupInvitation() {
  const token = sessionStorage.getItem(signupInvitationKey);
  if (!token) return false;
  $('signup-password').value = '';
  $('signup-password-field').hidden = true;
  $('signup-submit').hidden = true;
  $('signup-description').textContent = '';
  $('signup-error').hidden = true;
  try {
    const invitation = await jsonRequest('/api/auth/signup/preview', { token });
    const role = invitation.role === 'editor' ? '编辑者' : '查看者';
    $('signup-description').textContent = '创建账号「' + invitation.username + '」，以' + role + '身份加入「' + invitation.name + '」。';
    $('signup-password-field').hidden = false;
    $('signup-submit').hidden = false;
  } catch (error) {
    $('signup-error').textContent = error.message;
    $('signup-error').hidden = false;
  }
  $('signup-dialog').showModal();
  return true;
}

async function showInvitation() {
  const token = sessionStorage.getItem(invitationKey);
  if (!state.hosted || !token) return false;
  const error = $('invitation-error');
  error.hidden = true;
  $('invitation-description').textContent = '';
  $('invitation-accept').hidden = true;
  $('invitation-accept').disabled = false;
  try {
    const invitation = await jsonRequest('/api/invitations/preview', { token });
    $('invitation-description').textContent = '加入「' + invitation.name + '」，权限为' +
      (invitation.role === 'editor' ? '编辑者' : '查看者') + '。';
    $('invitation-accept').hidden = false;
  } catch (reason) {
    error.hidden = false;
    error.textContent = reason.message;
  }
  $('invitation-dialog').showModal();
  return true;
}

async function showUsers() {
  const users = await api('/api/accounts');
  $('users-list').replaceChildren(...users.map(user => element('p', user.username + (user.admin ? ' · 管理员' : ''), 'quiet')));
}

async function initializeWorkspace(preferredProject) {
  const initial = await api('/api/state');
  state.config = initial.config;
  state.projects = initial.projects;
  state.hosted = initial.hosted === true;
  state.user = initial.user;
  state.localCodex = initial.localCodex;
  state.localImages = initial.localImages;
  $('image-use-local').checked = Boolean(state.localImages);
  updateLocalImage();
  const paperSource = $('paper-source');
  for (const [name, label] of Object.entries({ wos: 'Web of Science', embase: 'Embase' })) {
    paperSource.querySelector('option[value="' + name + '"]')?.remove();
    if (initial.literature?.[name]) paperSource.append(option(name, label));
  }
  const folderSupported = typeof window.showDirectoryPicker === 'function' && Boolean(window.indexedDB);
  desktopDownload = initial.desktopDownload;
  selectedDownloadFolder = folderSupported ? await downloadFolder(downloadScope()).catch(() => null) : null;
  $('download-settings').hidden = !folderSupported && !desktopDownload;
  $('desktop-settings').hidden = initial.desktopTray !== true;
  state.browserConfig = initial.browser;
  state.extensions = initial.extensions ?? [];
  terminalReady = initial.terminal;
  $('terminal-panel').hidden = !terminalReady?.enabled;
  renderExtensions();
  $('browser-origins').replaceChildren(...(initial.browser?.origins ?? []).map(origin => option(origin + '/', origin)));
  $('workspace-shell').hidden = false;
  $('account-tools').hidden = !state.hosted;
  $('signed-in-as').textContent = state.user?.username || '';
  $('manage-users').hidden = !state.hosted || !state.user?.admin;
  $('audit-events').hidden = !state.hosted || !state.user?.admin;
  $('support-nav').hidden = !state.hosted;
  $('model-settings').disabled = state.hosted && !state.user?.admin;
  state.typeset = { tex: initial.latexAvailable, typst: initial.typstAvailable };
  updateCompileControls();
  renderConfig();
  await refreshHosts();
  const remembered = preferredProject ?? localStorage.getItem('yanlu-project');
  if (state.projects.length) {
    await selectProject(state.projects.some(project => project.id === remembered) ? remembered : state.projects[0].id);
  } else {
    $('project-name').textContent = '尚未创建项目';
    $('start-task').disabled = true;
    $('new-project-name').value = '';
  }
  if (!(await showInvitation()) && !state.projects.length) $('project-dialog').showModal();
}

function openUpload(csvOnly) {
  const input = $('file-input');
  input.accept = csvOnly ? '.csv' : '.csv,.xlsx,.xlsm,.parquet,.docx,.docm,.pptx,.pptm,.fits,.fit,.fts,.mrc,.mrcs,.map,.ccp4,.nii,.nii.gz,.hdr,.hdr.gz,.img,.img.gz,.nrrd,.nhdr,.raw,.dat,.bin,.gz,.bz2,.tif,.tiff,.npy,.npz,.obj,.ply,.stl,.pcd,.glb,.3mf,.dae,.fa,.fasta,.fna,.faa,.fq,.fastq,.pdf,.md,.mmd,.ipynb,.txt,.tex,.typ,.sty,.cls,.bst,.bib,.json,.xml,.svg,.py,.png,.jpg,.jpeg,.webp,.otf,.ttf,.ttc';
  input.click();
}

async function upload(name, bytes, project = state.project.id, folder = '', expected) {
  if (bytes.size > 12 * 1024 * 1024) throw new Error('单个文件最大为 12 MB。');
  const query = new URLSearchParams({ name, folder });
  if (expected !== undefined) query.set('expected', expected);
  return api(projectUrl(project) + '/files?' + query, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes,
  });
}

async function showCsv(id) {
  state.csv = null;
  $('data-preview').hidden = true;
  for (const field of ['chart-x', 'chart-y', 'chart-lower', 'chart-upper']) $(field).replaceChildren();
  updateChartControls();
  if (!id) return;
  const version = state.projectVersion;
  const data = await api(projectUrl() + '/files/' + id + '/csv');
  if (version !== state.projectVersion || $('csv-file').value !== id) return;
  state.csv = { id, data };
  const fields = data.fields.map(name => [name, name]);
  const numeric = data.columns.filter(column => column.numeric > 0).map(column => [column.name, column.name]);
  fillSelect($('chart-x'), fields);
  fillSelect($('chart-y'), numeric, numeric.find(([column]) => column !== $('chart-x').value)?.[0]);
  const estimates = numeric.filter(([column]) => column !== $('chart-y').value);
  fillSelect($('chart-lower'), numeric, estimates[0]?.[0]);
  fillSelect($('chart-upper'), numeric, estimates[1]?.[0]);
  updateChartControls();
  const table = element('table');
  const header = element('tr');
  header.append(...data.fields.map(field => element('th', field)));
  const thead = element('thead');
  thead.append(header);
  const tbody = element('tbody');
  for (const row of data.sample) {
    const record = element('tr');
    record.append(...row.map(value => element('td', value)));
    tbody.append(record);
  }
  table.append(thead, tbody);
  $('csv-table').replaceChildren(table);
  $('csv-summary').textContent = data.rowCount + ' 行 · ' + data.fields.length + ' 列';
  $('data-preview').hidden = false;
}

function updateChartControls() {
  const forest = $('chart-kind').value === 'forest';
  $('chart-intervals').hidden = !forest;
  $('chart-intervals').disabled = !forest;
  $('chart-x-label').textContent = forest ? '组名列' : 'X 轴';
  $('chart-y-label').textContent = forest ? '估计值列' : 'Y 轴';
  $('chart-scale-label').textContent = forest ? '数值轴比例' : 'Y 轴比例';
  const columns = [$('chart-y').value, $('chart-lower').value, $('chart-upper').value];
  $('create-chart').disabled = !state.csv || !columns[0] || (forest && (columns.includes('') || new Set(columns).size !== 3));
}

function setChartRevision(id) {
  state.chartParent = id;
  $('chart-note-label').hidden = !id;
  $('chart-note').value = '';
  $('create-chart').textContent = id ? '保存新版本' : '生成图表';
  if (!id) state.chartMarks = [];
}

function renderChartMarks() {
  const marks = state.chartMarks.length || state.chartParent ? state.chartMarks : state.chart?.annotations ?? [];
  $('chart-marks').replaceChildren(...marks.map((mark, index) => {
    const li = element('li', mark.note + ' ');
    if (state.chartParent) li.append(actionButton('移除', () => {
      state.chartMarks.splice(index, 1);
      drawChart($('plot'), { ...state.chart, annotations: state.chartMarks });
      renderChartMarks();
    }));
    return li;
  }));
}

async function createRevision() {
  if (!state.chartId || !state.chart) return false;
  const source = state.chart.source.id;
  if (![...$('csv-file').options].some(option => option.value === source)) {
    notice('这张图的源数据已移除，恢复源文件后可编辑。', true);
    return false;
  }
  $('csv-file').value = source;
  await showCsv(source);
  $('chart-kind').value = state.chart.kind;
  $('chart-x').value = state.chart.x;
  $('chart-y').value = state.chart.y;
  $('chart-scale').value = state.chart.yScale || 'linear';
  if (state.chart.kind === 'forest') {
    $('chart-lower').value = state.chart.lower;
    $('chart-upper').value = state.chart.upper;
    $('chart-reference').value = String(state.chart.reference);
  }
  updateChartControls();
  $('chart-color').value = state.chart.color || '#2f7e5a';
  $('chart-title').value = state.chart.title;
  setChartRevision(state.chartId);
  state.chartMarks = (state.chart.annotations ?? []).slice();
  renderChartMarks();
  return true;
}

function showChart(chart, id) {
  state.chart = chart;
  state.chartId = id;
  state.marking = false;
  $('plot').removeAttribute('data-marking');
  $('chart-annotate').textContent = '画框标注';
  renderChartMarks();
  $('chart-meta').textContent = chart.source.name + ' · ' + chart.points.length + ' 个数据点' +
    (chart.skipped ? ' · 跳过 ' + chart.skipped + ' 行无效数据' : '');
  $('plot').setAttribute('aria-label', chart.title);
  $('plot').height = chartHeight(chart) * 2;
  $('export-figure').hidden = !id;
  if (id) $('export-figure').href = assetUrl({ id }) + '/bundle';
  $('chart-preview').hidden = false;
  setTab('charts');
  $('chart-preview').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  if (id) {
    const version = state.projectVersion;
    api(projectUrl() + '/files/' + id + '/history').then(versions => {
      if (version !== state.projectVersion || id !== state.chartId) return;
      $('chart-history').replaceChildren(...versions.map(item => actionButton('v' + item.version, async () => {
        const next = await api(projectUrl() + '/files/' + item.id + '/chart');
        setChartRevision(null);
        showChart(next, item.id);
      })));
    }).catch(error => notice(error.message, true));
  }
}

async function openFile(file) {
  previewScan?.controller?.abort();
  previewScan = null;
  spreadsheetFile?.controller?.abort();
  spreadsheetFile = null;
  $('spreadsheet-preview').hidden = true;
  const url = assetUrl(file);
  const version = state.projectVersion;
  markdownFile?.controller?.abort();
  markdownFile = null;
  notebookFile = null;
  wordFile = null;
  $('preview-markdown-toggle').hidden = true;
  $('preview-markdown-edit').hidden = true;
  $('preview-notebook-edit').hidden = true;
  $('preview-notebook-run').hidden = true;
  $('preview-word-edit').hidden = true;
  $('preview-word-review').hidden = true;
  for (const format of markdownExportFormats) $('preview-' + format + '-export').hidden = true;
  if (file.kind === 'delivery') {
    await openDownload(url, file.name);
  } else if (file.kind === 'chart') {
    const chart = await api(url + '/chart');
    if (version === state.projectVersion) {
      setChartRevision(null);
      showChart(chart, file.id);
    }
  } else if (/\.csv$/i.test(file.name)) {
    setTab('charts');
    $('csv-file').value = file.id;
    await showCsv(file.id);
  } else {
    const pdf = /\.pdf$/i.test(file.name);
    if (file.kind === 'pdf' && /\.pdf$/i.test(file.name)) {
      const mapping = await api(url + '/sync');
      if (version !== state.projectVersion) return;
      if (typeof mapping?.source === 'string' && (mapping.points?.length || mapping.engine === 'typst')) {
        if ($('preview-dialog').open) $('preview-dialog').close();
        setTab('latex');
        $('latex-name').value = mapping.draft;
        $('latex-text').value = mapping.source;
        updateCompileControls();
        latexFolder = mapping.folder || '';
        await showLatexPdf(url, mapping.points?.length ? mapping : null, version);
        if (version === state.projectVersion) {
          $('compile-status').textContent = file.name;
          $('compile-status').hidden = false;
        }
        return;
      }
    }
    $('preview-title').textContent = file.name;
    previewScan = /\.(pdf|png|jpe?g)$/i.test(file.name) && state.project.role !== 'viewer' ? { file, url, version, pdf } : null;
    $('preview-ocr').hidden = !previewScan;
    $('ocr-first-label').hidden = !pdf;
    $('ocr-count-label').hidden = !pdf;
    $('ocr-first').value = 1;
    $('ocr-count').value = 1;
    $('ocr-save').checked = false;
    $('ocr-status').hidden = true;
    $('preview-text').textContent = '正在读取…';
    $('preview-text').hidden = false;
    const previousMedia = $('preview-media');
    const media = previousMedia.cloneNode(false);
    media.removeAttribute('src');
    media.hidden = true;
    previousMedia.replaceWith(media);
    prepareFileDownload($('preview-download'), file);
    if (!$('preview-dialog').open) $('preview-dialog').showModal();
    if (/\.(md|mmd)$/i.test(file.name)) {
      markdownFile = { url, version, file, name: file.name, source: false };
      $('preview-markdown-toggle').textContent = '查看源码';
      $('preview-markdown-toggle').hidden = false;
      $('preview-markdown-edit').hidden = !/\.md$/i.test(file.name) || state.project.role === 'viewer';
      for (const format of markdownExportFormats) $('preview-' + format + '-export').hidden = !/\.md$/i.test(file.name);
      $('preview-text').hidden = true;
      $('preview-media').src = url + (/\.mmd$/i.test(file.name) ? '/diagram' : '/markdown');
      $('preview-media').hidden = false;
      return;
    }
    if (/\.(ipynb|doc[xm])$/i.test(file.name)) {
      if (/\.ipynb$/i.test(file.name) && state.project.role !== 'viewer') {
        notebookFile = { url, version, file };
        $('preview-notebook-edit').hidden = false;
        $('preview-notebook-run').hidden = !state.hosts.length && $('desktop-workers').hidden;
        $('preview-notebook-run').textContent = state.hosts.some(host => host.notebookKernels?.length) ? '运行 Notebook' : '运行 Python Notebook';
      }
      if (/\.docx$/i.test(file.name) && state.project.role !== 'viewer') {
        wordFile = { url, version, file };
        $('preview-word-edit').hidden = false;
        $('preview-word-review').hidden = false;
      }
      $('preview-text').hidden = true;
      $('preview-media').src = url + (/\.ipynb$/i.test(file.name) ? '/notebook' : '/word');
      $('preview-media').hidden = false;
      return;
    }
    if (/\.ppt[xm]$/i.test(file.name)) {
      $('preview-text').hidden = true;
      $('preview-media').src = url + '/presentation';
      $('preview-media').hidden = false;
      return;
    }
    if (/\.(fa|fasta|fna|faa|fq|fastq)$/i.test(file.name)) {
      $('preview-text').hidden = true;
      $('preview-media').src = url + '/sequence';
      $('preview-media').hidden = false;
      return;
    }
    if (/\.(fits?|fts|mrcs?|map|ccp4)$/i.test(file.name)) {
      $('preview-text').hidden = true;
      $('preview-media').src = url + (/\.(fits?|fts)$/i.test(file.name) ? '/fits' : '/mrc');
      $('preview-media').hidden = false;
      return;
    }
    if (/\.(?:(?:nii|hdr|img)(?:\.gz)?|nrrd|nhdr)$/i.test(file.name)) {
      $('preview-text').hidden = true;
      $('preview-media').src = url + (/\.(?:nrrd|nhdr)$/i.test(file.name) ? '/nrrd' : '/nifti');
      $('preview-media').hidden = false;
      return;
    }
    if (/\.tiff?$/i.test(file.name)) {
      $('preview-text').hidden = true;
      $('preview-media').src = url + '/tiff';
      $('preview-media').hidden = false;
      return;
    }
    if (/\.(obj|ply|stl|pcd|glb|3mf|dae)$/i.test(file.name)) {
      $('preview-text').hidden = true;
      $('preview-media').src = url + '/mesh';
      $('preview-media').hidden = false;
      return;
    }
    if (/\.np[yz]$/i.test(file.name)) {
      $('preview-text').hidden = true;
      $('preview-media').src = url + '/arrays';
      $('preview-media').hidden = false;
      return;
    }
    if (/\.(xls[xm]|parquet)$/i.test(file.name)) {
      const parquet = /\.parquet$/i.test(file.name);
      spreadsheetFile = { url, version };
      $('preview-media').removeAttribute('src');
      $('preview-text').hidden = true;
      $('spreadsheet-preview').hidden = false;
      $('spreadsheet-save').hidden = state.project.role === 'viewer';
      $('spreadsheet-save').textContent = parquet ? '保存为 CSV' : '保存选中工作表为 CSV';
      $('spreadsheet-sheet').parentElement.hidden = parquet;
      $('spreadsheet-sheet').replaceChildren();
      await previewSpreadsheet();
      return;
    }
    if (/\.(pdf|png|jpe?g|webp|svg)$/i.test(file.name)) {
      $('preview-text').hidden = true;
      $('preview-media').src = url + (/\.svg$/i.test(file.name) ? '/vector' : '/preview');
      $('preview-media').hidden = false;
      return;
    }
    $('preview-media').removeAttribute('src');
    try {
      const { text } = await api(url + '/text');
      if (version !== state.projectVersion) return;
      if (/\.(tex|typ)$/i.test(file.name)) {
        $('preview-dialog').close();
        $('latex-name').value = file.name;
        $('latex-text').value = text;
        updateCompileControls();
        latexFolder = file.folder || '';
        setTab('latex');
      } else $('preview-text').textContent = text;
    } catch (error) {
      $('preview-text').textContent = error.message;
    }
  }
}

async function previewSpreadsheet(sheet) {
  const file = spreadsheetFile;
  if (!file) return;
  file.controller?.abort();
  const controller = new AbortController();
  file.controller = controller;
  const status = $('spreadsheet-status');
  const picker = $('spreadsheet-sheet');
  const save = $('spreadsheet-save');
  const tableHost = $('spreadsheet-table');
  const current = () => spreadsheetFile === file && file.version === state.projectVersion &&
    !controller.signal.aborted && $('preview-dialog').open;
  status.textContent = '正在读取工作表…';
  tableHost.replaceChildren();
  picker.disabled = true;
  save.disabled = true;
  try {
    const query = sheet ? '?' + new URLSearchParams({ sheet }) : '';
    const result = await api(file.url + '/spreadsheet' + query, { signal: controller.signal });
    if (!current()) return;
    fillSelect(picker, result.sheets.map(name => [name, name]), result.sheet);
    const table = element('table');
    if (result.columns) {
      const heading = element('thead');
      const header = element('tr');
      header.append(...result.columns.map(value => element('th', value)));
      heading.append(header);
      table.append(heading);
    }
    const body = element('tbody');
    for (const row of result.rows) {
      const line = element('tr');
      line.append(...row.map(value => element('td', value)));
      body.append(line);
    }
    table.append(body);
    tableHost.append(table);
    status.textContent = result.rowCount + ' 行 · ' + result.columnCount + ' 列' +
      (result.rowCount > 80 || result.columnCount > 40 ? ' · 预览前 80 行和 40 列' : '');
    save.disabled = !result.rowCount;
  } catch (error) {
    if (current()) status.textContent = error.message;
  } finally {
    if (current()) picker.disabled = !picker.options.length;
  }
}

listen('spreadsheet-sheet', 'change', event => previewSpreadsheet(event.currentTarget.value));
listen('spreadsheet-save', 'click', async () => {
  const file = spreadsheetFile;
  if (!file) return;
  const button = $('spreadsheet-save');
  const sheet = $('spreadsheet-sheet').value;
  button.disabled = true;
  try {
    const saved = await jsonRequest(file.url + '/spreadsheet', { sheet });
    if (spreadsheetFile === file && file.version === state.projectVersion) {
      await refreshProject();
      notice('已保存 ' + saved.name);
    }
  } finally {
    if (spreadsheetFile === file && sheet === $('spreadsheet-sheet').value) button.disabled = false;
  }
});

listen('preview-ocr', 'submit', async event => {
  event.preventDefault();
  const scan = previewScan;
  if (!scan) return;
  const status = $('ocr-status');
  const button = event.currentTarget.querySelector('button');
  const controller = new AbortController();
  scan.controller = controller;
  const current = () => scan === previewScan && scan.version === state.projectVersion && $('preview-dialog').open;
  button.disabled = true;
  status.textContent = '正在本机识别扫描文字…';
  status.hidden = false;
  try {
    const options = {
      language: $('ocr-language').value, first: Number($('ocr-first').value), count: Number($('ocr-count').value), save: $('ocr-save').checked,
    };
    const result = await api(scan.url + '/ocr', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options), signal: controller.signal,
    });
    if (!current()) return;
    $('preview-media').hidden = true;
    $('preview-text').hidden = false;
    $('preview-text').textContent = result.pages.map(page => {
      const title = '第 ' + page.page + ' 页';
      if (page.error) return title + ' · 识别失败\n' + page.error;
      return title + ' · 识别置信度 ' + page.confidence + '%\n' + (page.text || '此页未识别到文字。');
    }).join('\n\n');
    const failures = result.pages.filter(page => page.error).length;
    status.textContent = '已处理 ' + result.pages.length + ' 页，共 ' + result.totalPages + ' 页。' +
      (failures ? ' ' + failures + ' 页识别失败。' : '') +
      (result.saved ? ' 已保存 ' + result.saved.name + '。' : '');
    if (result.saved) await refreshProject();
  } catch (error) {
    if (current() && !controller.signal.aborted) status.textContent = error.message;
  } finally {
    if (scan.controller === controller) scan.controller = null;
    button.disabled = false;
  }
});
listen('preview-dialog', 'close', () => {
  previewScan?.controller?.abort();
  spreadsheetFile?.controller?.abort();
  markdownFile?.controller?.abort();
  const preview = $('preview-media');
  if (preview.getAttribute('src')?.endsWith('/mesh')) preview.removeAttribute('src');
});
listen('preview-markdown-toggle', 'click', async event => {
  const doc = markdownFile;
  if (!doc) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    if (!doc.source) {
      const { text } = await api(doc.url + '/text');
      if (doc !== markdownFile || doc.version !== state.projectVersion || !$('preview-dialog').open) return;
      $('preview-text').textContent = text;
    }
    doc.source = !doc.source;
    $('preview-media').hidden = doc.source;
    $('preview-text').hidden = !doc.source;
    button.textContent = doc.source ? '查看渲染结果' : '查看源码';
  } finally { button.disabled = false; }
});

function queueMarkdownPreview() {
  const editor = markdownEditor;
  if (!editor) return;
  clearTimeout(editor.timer);
  editor.pending?.abort();
  const source = $('markdown-editor-source').value;
  const changed = source !== editor.original;
  const tooLarge = new Blob([source]).size > 200_000;
  $('markdown-editor-save').disabled = editor.saving || !changed || tooLarge;
  $('markdown-editor-status').textContent = tooLarge ? '预览和保存最多支持 200 KB。' : changed ? '有未保存的改动。' : '';
  if (tooLarge) return;
  editor.timer = setTimeout(async () => {
    const pending = new AbortController();
    editor.pending = pending;
    try {
      const response = await fetch(editor.url + '/markdown', { method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: source, signal: pending.signal });
      if (!response.ok) throw new Error((await response.json()).error || '预览失败。');
      const html = await response.text();
      if (markdownEditor === editor && !pending.signal.aborted) $('markdown-editor-preview').srcdoc = html;
    } catch (error) {
      if (markdownEditor === editor && !pending.signal.aborted) $('markdown-editor-status').textContent = error.message;
    }
  }, 230);
}

listen('preview-markdown-edit', 'click', async event => {
  const document = markdownFile;
  if (!document || state.project.role === 'viewer') return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const response = await fetch(document.url);
    if (!response.ok) throw new Error((await response.json()).error || '无法读取源稿。');
    const data = await response.arrayBuffer();
    if (document !== markdownFile || document.version !== state.projectVersion || !$('preview-dialog').open) return;
    if (data.byteLength > 200_000) throw new Error('Markdown 编辑最多支持 200 KB。');
    const input = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    const bom = input.startsWith('\ufeff');
    const text = bom ? input.slice(1) : input;
    const crlf = text.includes('\r\n') && !text.replaceAll('\r\n', '').includes('\n');
    const field = $('markdown-editor-source');
    field.value = text;
    markdownEditor = { ...document, project: state.project.id, original: field.value, bom, crlf, saving: false };
    $('markdown-editor-title').textContent = document.name;
    $('markdown-editor').showModal();
    queueMarkdownPreview();
  } finally { button.disabled = false; }
});

listen('markdown-editor-source', 'input', queueMarkdownPreview);

function closeMarkdownEditor() {
  const editor = markdownEditor;
  if (!editor || editor.saving) return;
  if ($('markdown-editor-source').value !== editor.original && !window.confirm('放弃未保存的改动？')) return;
  $('markdown-editor').close();
}

listen('markdown-editor-close', 'click', closeMarkdownEditor);
listen('markdown-editor', 'cancel', event => { event.preventDefault(); closeMarkdownEditor(); });
listen('markdown-editor', 'close', () => {
  clearTimeout(markdownEditor?.timer);
  markdownEditor?.pending?.abort();
  markdownEditor = null;
  $('markdown-editor-preview').removeAttribute('srcdoc');
});

const markdownStyle = {
  heading: ['## ', ''], bold: ['**', '**'], italic: ['*', '*'], list: ['- ', ''], code: ['```\n', '\n```'],
};
for (const button of document.querySelectorAll('[data-markdown-style]')) {
  button.addEventListener('click', () => {
    const field = $('markdown-editor-source');
    const [prefix, suffix] = markdownStyle[button.dataset.markdownStyle];
    const start = field.selectionStart;
    const end = field.selectionEnd;
    if (suffix) {
      field.setRangeText(prefix + field.value.slice(start, end) + suffix, start, end);
      field.setSelectionRange(start + prefix.length, end + prefix.length);
    } else {
      const line = start === 0 ? 0 : field.value.lastIndexOf('\n', start - 1) + 1;
      field.setRangeText(prefix, line, line, 'preserve');
    }
    field.focus();
    queueMarkdownPreview();
  });
}

listen('markdown-editor-save', 'click', async () => {
  const editor = markdownEditor;
  if (!editor || editor.saving || editor.version !== state.projectVersion) return;
  const field = $('markdown-editor-source');
  const source = field.value;
  if (source === editor.original) return;
  const bytes = new Blob([(editor.bom ? '\ufeff' : '') + (editor.crlf ? source.replaceAll('\n', '\r\n') : source)]);
  if (bytes.size > 200_000) return notice('保存后的文件超过 200 KB。', true);
  editor.saving = true;
  field.readOnly = true;
  $('markdown-editor-save').disabled = true;
  try {
    const { file } = editor;
    const saved = await upload(file.name, bytes, editor.project, file.folder || '', file.id);
    editor.original = source;
    $('markdown-editor').close();
    if (editor.version !== state.projectVersion) return;
    await refreshProject();
    if (editor.version === state.projectVersion) await openFile(saved);
    notice('已保存 Markdown 新版本。');
  } catch (error) {
    if (markdownEditor === editor) $('markdown-editor-status').textContent = error.message;
    else throw error;
  } finally {
    editor.saving = false;
    field.readOnly = false;
    if (markdownEditor === editor) $('markdown-editor-save').disabled = field.value === editor.original;
  }
});

for (const format of markdownExportFormats) {
  listen('preview-' + format + '-export', 'click', async event => {
    const doc = markdownFile;
    if (!doc || doc.controller) return;
    const button = event.currentTarget;
    const controller = new AbortController();
    doc.controller = controller;
    button.disabled = true;
    try {
      const response = await fetch(doc.url + '/export?format=' + format, { signal: controller.signal });
      if (!response.ok) throw new Error((await response.json()).error || '导出失败。');
      const data = await response.blob();
      if (!controller.signal.aborted && doc.version === state.projectVersion) await downloadBlob(data, doc.name.replace(/\.md$/i, '.' + format));
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      doc.controller = null;
      button.disabled = false;
    }
  });
}

function notebookChanged(editor) {
  return $('notebook-editor-source').value !== editor.original;
}

function notebookRunHost() {
  const host = state.hosts.find(item => item.id === $('notebook-run-host').value);
  $('notebook-run-gpu-label').hidden = !host?.gpu;
  if (!host?.gpu) $('notebook-run-gpu').checked = false;
  const kernels = host?.notebookKernels ?? [];
  fillSelect($('notebook-run-kernel'), [['', '内置 Python 3'], ...kernels.map(kernel => [kernel, kernel])], notebookFile?.kernel ?? '');
  $('notebook-run-kernel-label').hidden = !kernels.length;
}

window.addEventListener('message', async event => {
  const file = notebookFile;
  const id = event.data?.notebookWidgetSaved;
  if (!file || typeof id !== 'string' || id === file.file.id || event.origin !== location.origin ||
      event.source !== $('preview-media').contentWindow || !$('preview-dialog').open) return;
  try {
    await refreshProject();
    if (notebookFile !== file || file.version !== state.projectVersion) return;
    const saved = state.project.files.find(item => item.id === id && item.previous === file.file.id);
    if (!saved) return;
    if (notebookEditor?.file.id === file.file.id) {
      notebookEditor.file = saved;
      notebookEditor.url = assetUrl(saved);
    }
    await openFile(saved);
    notice('控件状态已保存为 Notebook 新版本。');
  } catch (error) { notice(error.message, true); }
});

listen('preview-notebook-run', 'click', async () => {
  const file = notebookFile;
  if (!file || file.version !== state.projectVersion) return;
  if (state.hosts.some(host => host.notebookKernels?.length)) {
    const { kernel } = await api(file.url + '/cells');
    if (file !== notebookFile || file.version !== state.projectVersion || !$('preview-dialog').open) return;
    file.kernel = kernel;
  }
  const desktops = $('desktop-workers').hidden ? [] : (await api('/api/desktop-devices'))
    .filter(device => device.offlinePython && !device.revoked);
  if (file !== notebookFile || file.version !== state.projectVersion || !$('preview-dialog').open || $('notebook-run-dialog').open) return;
  const hosts = [...state.hosts.map(host => [host.id, host.name]),
    ...desktops.map(device => ['desktop:' + device.id, '桌面离线 Python · ' + device.label])];
  if (!hosts.length) throw new Error('没有可用计算宿主。可先启动启用了离线 Python 的桌面进程。');
  const defaultHost = state.hosts.find(host => host.notebookKernels?.includes(file.kernel)) ??
    state.hosts.find(host => host.id === 'embedded');
  fillSelect($('notebook-run-host'), hosts, defaultHost?.id ?? $('compute-host').value);
  renderInputFiles('notebook-run-files', state.project.files.filter(item => item.id !== file.file.id));
  $('notebook-run-gpu').checked = false;
  notebookRunHost();
  $('notebook-run-dialog').showModal();
});
listen('notebook-run-host', 'change', notebookRunHost);
listen('notebook-run-close', 'click', () => $('notebook-run-dialog').close());
listen('notebook-run-form', 'submit', async event => {
  event.preventDefault();
  const file = notebookFile;
  if (!file || file.version !== state.projectVersion) return;
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const host = $('notebook-run-host').value;
    const placement = host.startsWith('desktop:') ? { desktopDevice: host.slice('desktop:'.length) } : {
      host, kernel: $('notebook-run-kernel').value, gpu: $('notebook-run-gpu').checked,
    };
    const run = await jsonRequest(file.url + '/execute', { ...placement, files: selectedFiles('notebook-run-files') });
    if (file !== notebookFile || file.version !== state.projectVersion) return;
    $('notebook-run-dialog').close();
    $('preview-dialog').close();
    await refreshProject();
    if (file.version !== state.projectVersion) return;
    setTab('tasks');
    watchRun(run.id);
  } finally { button.disabled = false; }
});

function notebookSaveControl() {
  const editor = notebookEditor;
  const tooLarge = new Blob([$('notebook-editor-source').value]).size > 100_000;
  $('notebook-editor-save').disabled = !editor || editor.busy || !notebookChanged(editor) || tooLarge;
  if (editor && !editor.busy) $('notebook-editor-status').textContent = tooLarge ? '单元最多支持 100 KB。' : notebookChanged(editor) ? '有未保存的改动。' : '';
  const runtime = Boolean(editor?.kernelOptions?.length);
  $('notebook-editor-runtime').hidden = !runtime;
  $('notebook-editor-run').hidden = !runtime || editor.type !== 'code';
  $('notebook-editor-run').disabled = !runtime || editor.busy || editor.resetting || notebookChanged(editor) || !editor.original.trim();
  $('notebook-editor-reset').hidden = !editor?.session;
  $('notebook-editor-reset').disabled = Boolean(editor?.resetting);
  $('notebook-editor-kernel').disabled = Boolean(editor?.session || editor?.busy);
  $('notebook-editor-inputs').hidden = Boolean(editor?.session);
  $('notebook-editor-inputs').disabled = Boolean(editor?.busy);
}

async function loadNotebookCell(editor, index) {
  const cell = await api(editor.url + '/cells?index=' + index);
  const field = $('notebook-editor-source');
  field.value = cell.source;
  editor.original = field.value;
  editor.index = cell.index;
  editor.type = cell.type;
  $('notebook-editor-cell').value = String(cell.index);
  notebookSaveControl();
}

listen('preview-notebook-edit', 'click', async event => {
  const file = notebookFile;
  const button = event.currentTarget;
  if (!file) return;
  button.disabled = true;
  try {
    const [{ cells, kernel }, session] = await Promise.all([api(file.url + '/cells'),
      state.hosts.some(host => host.notebookKernels?.length) ? api(file.url + '/session') : null]);
    if (!cells.length) throw new Error('此 Notebook 没有可编辑单元。');
    if (file !== notebookFile || file.version !== state.projectVersion || !$('preview-dialog').open) return;
    const labels = { code: '代码', markdown: 'Markdown', raw: '原始文本' };
    fillSelect($('notebook-editor-cell'), cells.map(cell => [String(cell.index), '第 ' + (cell.index + 1) + ' 个单元 · ' + labels[cell.type]]));
    const kernelOptions = state.hosts.flatMap(host => (host.notebookKernels ?? [])
      .map(name => [host.id + '|' + name, host.name + ' · ' + name]));
    const editor = { ...file, busy: false, kernelOptions, session };
    await loadNotebookCell(editor, cells[0].index);
    if (file !== notebookFile || file.version !== state.projectVersion || !$('preview-dialog').open) return;
    notebookEditor = editor;
    fillSelect($('notebook-editor-kernel'), kernelOptions,
      session ? session.host + '|' + session.kernel : kernelOptions.find(([id]) => id.endsWith('|' + kernel))?.[0]);
    renderInputFiles('notebook-editor-files', state.project.files.filter(item => item.id !== file.file.id));
    $('notebook-editor-title').textContent = editor.file.name;
    $('notebook-editor').showModal();
    notebookSaveControl();
  } finally { button.disabled = false; }
});

listen('notebook-editor-source', 'input', notebookSaveControl);
listen('notebook-editor-cell', 'change', async event => {
  const editor = notebookEditor;
  if (!editor || editor.busy) return;
  const selector = event.currentTarget;
  if (notebookChanged(editor) && !window.confirm('放弃这个单元未保存的改动？')) { selector.value = String(editor.index); return; }
  editor.busy = true;
  selector.disabled = true;
  $('notebook-editor-source').readOnly = true;
  notebookSaveControl();
  try { await loadNotebookCell(editor, Number(selector.value)); }
  finally {
    editor.busy = false;
    selector.disabled = false;
    $('notebook-editor-source').readOnly = false;
    selector.value = String(editor.index);
    notebookSaveControl();
  }
});

function closeNotebookEditor() {
  const editor = notebookEditor;
  if (!editor || editor.busy) return;
  if (notebookChanged(editor) && !window.confirm('放弃这个单元未保存的改动？')) return;
  $('notebook-editor').close();
}

listen('notebook-editor-close', 'click', closeNotebookEditor);
listen('notebook-editor', 'cancel', event => { event.preventDefault(); closeNotebookEditor(); });
listen('notebook-editor', 'close', () => { notebookEditor = null; });
listen('notebook-editor-run', 'click', async () => {
  const editor = notebookEditor;
  if (!editor || editor.busy || editor.resetting || editor.type !== 'code' || notebookChanged(editor) ||
    editor.version !== state.projectVersion) return;
  const source = $('notebook-editor-source');
  editor.busy = true;
  source.readOnly = true;
  $('notebook-editor-cell').disabled = true;
  notebookSaveControl();
  $('notebook-editor-status').textContent = '正在运行代码单元…';
  let message;
  try {
    if (!editor.session) {
      const [host, kernel] = $('notebook-editor-kernel').value.split('|');
      editor.session = await jsonRequest(editor.url + '/session', {
        action: 'open', host, kernel, files: selectedFiles('notebook-editor-files'),
      });
      notebookSaveControl();
    }
    const result = await jsonRequest(editor.url + '/session', {
      action: 'execute', session: editor.session.id, operation: crypto.randomUUID(), index: editor.index,
    });
    if (notebookEditor !== editor || editor.version !== state.projectVersion) return;
    editor.session = result.session;
    editor.file = result.file;
    editor.url = assetUrl(result.file);
    await refreshProject();
    if (editor.version === state.projectVersion) await openFile(result.file);
    message = result.error || '已保存此单元的输出。内核累计执行 ' + result.session.count + ' 次。';
  } catch (error) {
    message = error.message;
    if (notebookEditor === editor && editor.version === state.projectVersion) {
      editor.session = await api(editor.url + '/session').catch(() => null);
    }
  } finally {
    editor.busy = false;
    if (notebookEditor === editor) {
      source.readOnly = false;
      $('notebook-editor-cell').disabled = false;
      notebookSaveControl();
      if (message) $('notebook-editor-status').textContent = message;
    }
  }
});
listen('notebook-editor-reset', 'click', async () => {
  const editor = notebookEditor;
  if (!editor?.session || editor.resetting) return;
  editor.resetting = true;
  notebookSaveControl();
  try {
    const outcome = await api(editor.url + '/session?id=' + encodeURIComponent(editor.session.id), { method: 'DELETE' });
    editor.session = null;
    if (notebookEditor === editor) {
      $('notebook-editor-status').textContent = outcome.closed ? '内核已关闭。' : '正在等待宿主清理内核。';
    }
  } finally {
    editor.resetting = false;
    if (notebookEditor === editor) {
      const message = $('notebook-editor-status').textContent;
      notebookSaveControl();
      $('notebook-editor-status').textContent = message;
    }
  }
});
listen('notebook-editor-save', 'click', async () => {
  const editor = notebookEditor;
  if (!editor || editor.busy || !notebookChanged(editor) || editor.version !== state.projectVersion) return;
  const source = $('notebook-editor-source');
  editor.busy = true;
  source.readOnly = true;
  $('notebook-editor-cell').disabled = true;
  notebookSaveControl();
  let error;
  try {
    const saved = await jsonRequest(editor.url + '/cells', { index: editor.index, source: source.value });
    $('notebook-editor').close();
    if (editor.version !== state.projectVersion) return;
    await refreshProject();
    if (editor.version === state.projectVersion) await openFile(saved);
    notice('已保存 Notebook 新版本。');
  } catch (reason) { error = reason; }
  finally {
    editor.busy = false;
    source.readOnly = false;
    $('notebook-editor-cell').disabled = false;
    notebookSaveControl();
  }
  if (error) {
    if (notebookEditor === editor) $('notebook-editor-status').textContent = error.message;
    else throw error;
  }
});

function wordChanges(editor) {
  return [...$('word-editor-text').querySelectorAll('input')].flatMap((field, index) =>
    field.value === editor.segments[index] ? [] : [{ segment: index + 1, text: field.value }]);
}

function wordEditorControls(editor, status) {
  const { busy, list } = editor;
  const fields = [...$('word-editor-text').querySelectorAll('input')];
  const total = fields.reduce((sum, field) => sum + field.value.length, 0);
  const changed = wordChanges(editor).length > 0;
  $('word-editor-paragraph').disabled = busy;
  $('word-editor-paragraph').value = String(editor.index);
  $('word-editor-previous').disabled = busy || list.page <= 1;
  $('word-editor-next').disabled = busy || list.page >= list.pages;
  $('word-editor-close').disabled = busy;
  $('word-editor-save').disabled = busy || !changed || total > 24_000;
  $('word-editor-status').textContent = status ?? (total > 24_000 ? '单个段落最多 24000 字。' : changed ? '有未保存的改动。' : '');
  fields.forEach(field => { field.readOnly = busy; });
}

async function wordSelection(editor, { page, index }) {
  const url = editor.url + '/paragraphs';
  const list = page === editor.list?.page ? editor.list : await api(url + '?page=' + page);
  if (!list.paragraphs.length) throw new Error('此 Word 文档没有可编辑的正文段落。');
  const paragraph = await api(url + '?index=' + (index ?? list.paragraphs[0].index));
  return { list, ...paragraph };
}

function renderWordEditor(editor, selection) {
  Object.assign(editor, selection);
  const { list, segments, trackRevisions } = editor;
  $('word-editor-save').textContent = trackRevisions ? '保存修订为新版本' : '保存 Word 新版本';
  const label = id => '第 ' + id + ' 段';
  fillSelect($('word-editor-paragraph'), list.paragraphs.map(item =>
    [String(item.index), label(item.index) + (item.excerpt ? ' · ' + item.excerpt : '')]));
  $('word-editor-page').textContent = list.page + ' / ' + list.pages;
  $('word-editor-text').replaceChildren(...segments.map((value, index) => {
    const label = element('label', segments.length === 1 ? '段落文字' : '文字片段 ' + (index + 1));
    const field = element('input');
    field.type = 'text';
    field.maxLength = 4000;
    field.value = value;
    label.append(field);
    return label;
  }));
  wordEditorControls(editor);
}

function confirmWordAbandon(editor) {
  return !wordChanges(editor).length || window.confirm('放弃这个段落未保存的改动？');
}

listen('preview-word-edit', 'click', async event => {
  const file = wordFile;
  if (!file) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const editor = { ...file, busy: false };
    const selection = await wordSelection(editor, { page: 1 });
    if (file !== wordFile || editor.version !== state.projectVersion || !$('preview-dialog').open) return;
    wordEditor = editor;
    $('word-editor-title').textContent = editor.file.name;
    renderWordEditor(editor, selection);
    $('word-editor').showModal();
  } finally { button.disabled = false; }
});

async function selectWordParagraph(position) {
  const editor = wordEditor;
  if (!editor || editor.busy) return;
  if (!confirmWordAbandon(editor)) {
    $('word-editor-paragraph').value = String(editor.index);
    return;
  }
  editor.busy = true;
  wordEditorControls(editor, '正在读取…');
  let error;
  try { renderWordEditor(editor, await wordSelection(editor, position)); }
  catch (reason) { error = reason; }
  finally {
    editor.busy = false;
    wordEditorControls(editor, error?.message);
  }
}

function closeWordEditor() {
  if (wordEditor && !wordEditor.busy && confirmWordAbandon(wordEditor)) $('word-editor').close();
}

listen('word-editor-text', 'input', () => { if (wordEditor) wordEditorControls(wordEditor); });
listen('word-editor-paragraph', 'change', event => selectWordParagraph({ page: wordEditor.list.page, index: Number(event.currentTarget.value) }));
listen('word-editor-previous', 'click', () => selectWordParagraph({ page: wordEditor.list.page - 1 }));
listen('word-editor-next', 'click', () => selectWordParagraph({ page: wordEditor.list.page + 1 }));
listen('word-editor-close', 'click', closeWordEditor);
listen('word-editor', 'cancel', event => { event.preventDefault(); closeWordEditor(); });
listen('word-editor', 'close', () => { wordEditor = null; });
listen('word-editor-save', 'click', async () => {
  const editor = wordEditor;
  if (!editor || editor.busy || editor.version !== state.projectVersion) return;
  const changes = wordChanges(editor);
  if (!changes.length) return;
  editor.busy = true;
  wordEditorControls(editor, '正在保存…');
  try {
    const saved = await jsonRequest(editor.url + '/paragraphs', { index: editor.index, changes });
    $('word-editor').close();
    if (editor.version !== state.projectVersion) return;
    await refreshProject();
    if (editor.version === state.projectVersion) await openFile(saved);
    notice('已保存 Word 新版本。');
  } catch (error) {
    if (wordEditor !== editor || !$('word-editor').open) throw error;
    editor.busy = false;
    wordEditorControls(editor, error.message);
  }
});

function renderWordReview(review, error) {
  const { list, busy } = review;
  const storyLabels = { header: '页眉', footer: '页脚', footnotes: '脚注', endnotes: '尾注', comments: '批注' };
  const count = list.total ? '共 ' + list.total + ' 项可审阅修订。' : '此版本没有可审阅的修订。';
  const skipped = list.skippedStories?.length ? ' 无法读取部分' + list.skippedStories.map(kind => storyLabels[kind]).join('、') + '。' : '';
  $('word-review-page').textContent = list.page + ' / ' + list.pages;
  $('word-review-previous').disabled = busy || list.page <= 1;
  $('word-review-next').disabled = busy || list.page >= list.pages;
  $('word-review-status').textContent = error ?? (busy ? '正在处理…' : count + skipped);
  $('word-review-list').replaceChildren(...list.revisions.map(revision => {
    const item = element('li');
    const heading = { ins: '插入', del: '删除', rPrChange: '文字格式', pPrChange: '段落格式',
      tblPrChange: '表格属性', tblGridChange: '表格列网格', tblPrExChange: '表格行级属性',
      trPrChange: '表格行属性', tcPrChange: '单元格属性',
      rowIns: '插入表格行', rowDel: '删除表格行', cellIns: '插入单元格',
      cellDel: '删除单元格', cellMerge: '单元格纵向合并或拆分' }[revision.kind];
    item.append(element('p', revision.author ? heading + ' · ' + revision.author : heading, 'muted'));
    if (revision.location) {
      const { kind, number, id } = revision.location;
      const label = storyLabels[kind] + (number ? ' ' + number : '（ID ' + id + '）');
      item.append(element('p', label, 'muted'));
    }
    item.append(element('p', revision.excerpt));
    if (revision.blockedReason) item.append(element('p', revision.blockedReason, 'muted'));
    for (const [action, label] of [['accept', '接受'], ['reject', '拒绝']]) {
      const button = element('button', label, 'button secondary compact');
      button.type = 'button';
      button.disabled = busy || action === revision.blockedAction || Boolean(revision.blockedActions?.includes(action));
      button.setAttribute('aria-label', label + '修订 ' + revision.index);
      button.addEventListener('click', () => resolveWordReview(review, revision.index, action));
      item.append(button);
    }
    return item;
  }));
}

async function selectWordReview(page) {
  const review = wordReview;
  if (!review || review.busy || review.version !== state.projectVersion) return;
  review.busy = true;
  renderWordReview(review);
  let error;
  try { review.list = await api(review.url + '/revisions?page=' + page); }
  catch (reason) { error = reason.message; }
  finally {
    review.busy = false;
    if (wordReview === review) renderWordReview(review, error);
  }
}

async function resolveWordReview(review, index, decision) {
  if (wordReview !== review || review.busy || review.version !== state.projectVersion) return;
  review.busy = true;
  renderWordReview(review);
  try {
    const saved = await jsonRequest(review.url + '/revisions', { index, decision });
    const stillOpen = wordReview === review && $('word-review').open;
    if (stillOpen) $('word-review').close();
    if (review.version !== state.projectVersion) return;
    await refreshProject();
    if (stillOpen && review.version === state.projectVersion) await openFile(saved);
    notice('已保存 Word 修订的新版本。');
  } catch (error) {
    review.busy = false;
    if (wordReview === review && $('word-review').open) renderWordReview(review, error.message);
    else notice(error.message);
  }
}

listen('preview-word-review', 'click', async event => {
  const file = wordFile;
  if (!file) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const list = await api(file.url + '/revisions');
    if (file !== wordFile || file.version !== state.projectVersion || !$('preview-dialog').open) return;
    wordReview = { ...file, list, busy: false };
    renderWordReview(wordReview);
    $('word-review').showModal();
  } finally { button.disabled = false; }
});
listen('word-review', 'close', () => { wordReview = null; });
listen('word-review-previous', 'click', () => selectWordReview(wordReview.list.page - 1));
listen('word-review-next', 'click', () => selectWordReview(wordReview.list.page + 1));

for (const button of document.querySelectorAll('#navigation button')) {
  button.addEventListener('click', () => setTab(button.dataset.tab));
}
for (const button of document.querySelectorAll('[data-template]')) {
  button.addEventListener('click', () => usePromptTemplate(button.dataset.template));
}
for (const button of document.querySelectorAll('[data-close]')) {
  button.addEventListener('click', () => $(button.dataset.close).close());
}
listen('model-settings', 'click', openSettings);
function readRegionForm() {
  return normalizeRegion({ locale: $('regional-locale').value, timeZone: $('regional-timezone').value });
}
function showRegionExample() {
  const next = regionFormatters(readRegionForm());
  $('regional-example').textContent = next.date(Date.now()) + ' · ' + next.number(1234.56);
}
listen('regional-settings', 'click', () => {
  fillSelect($('regional-locale'), [['', '跟随浏览器'], ...regionalLocales], regionalPreference.locale);
  fillSelect($('regional-timezone'), [['', '跟随系统'], ...regionalTimeZones.map(zone => [zone, zone])], regionalPreference.timeZone);
  showRegionExample();
  $('regional-dialog').showModal();
});
listen('regional-form', 'change', showRegionExample);
listen('regional-form', 'submit', async event => {
  event.preventDefault();
  const next = readRegionForm();
  try { localStorage.setItem(regionalKey, JSON.stringify(next)); }
  catch { return notice('此浏览器无法保存区域显示设置。', true); }
  regionalPreference = next;
  regional = regionFormatters(next);
  $('regional-dialog').close();
  if (state.tab === 'usage' && state.project) await refreshUsage();
});
listen('desktop-settings', 'click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const { showTrayIcon } = await api('/api/desktop/tray');
    $('show-tray-icon').checked = showTrayIcon;
    $('desktop-error').hidden = true;
    $('desktop-dialog').showModal();
  } finally { button.disabled = false; }
});
listen('desktop-form', 'submit', async event => {
  event.preventDefault();
  const save = $('desktop-save');
  save.disabled = true;
  $('desktop-error').hidden = true;
  try {
    await jsonRequest('/api/desktop/tray', { showTrayIcon: $('show-tray-icon').checked }, 'PUT');
    $('desktop-dialog').close();
    notice('桌面设置已保存');
  } catch (error) {
    $('desktop-error').textContent = error.message;
    $('desktop-error').hidden = false;
  } finally { save.disabled = false; }
});
listen('download-settings', 'click', async () => {
  if (desktopDownload) await loadDesktopDownload();
  renderDownloadFolder();
  $('downloads-dialog').showModal();
});
listen('choose-download-folder', 'click', async () => {
  if (desktopDownload) {
    const button = $('choose-download-folder');
    button.disabled = true;
    try {
      const settings = await loadDesktopDownload('pick');
      if (!settings.canceled) downloadChanges?.postMessage(downloadScope());
      renderDownloadFolder();
    } finally { button.disabled = false; }
    return;
  }
  try {
    const chosen = await window.showDirectoryPicker({ id: 'yanlu-downloads', mode: 'readwrite' });
    await changeDownloadFolder(chosen);
  } catch (error) {
    if (error.name !== 'AbortError') throw error;
  }
});
listen('reset-download-folder', 'click', async () => {
  if (!desktopDownload) return changeDownloadFolder(null);
  await loadDesktopDownload('reset');
  if (window.indexedDB) await changeDownloadFolder(null);
  else downloadChanges?.postMessage(downloadScope());
  renderDownloadFolder();
});
listen('login-dialog', 'cancel', event => event.preventDefault());
function returnToLogin() {
  if ($('signup-submit').disabled) return;
  sessionStorage.removeItem(signupInvitationKey);
  $('signup-password').value = '';
  $('signup-dialog').close();
  $('login-dialog').showModal();
}
listen('signup-dialog', 'cancel', event => {
  event.preventDefault();
  returnToLogin();
});
listen('signup-close', 'click', returnToLogin);
listen('signup-form', 'submit', async event => {
  event.preventDefault();
  const button = $('signup-submit');
  if (button.disabled || button.hidden) return;
  button.disabled = true;
  try {
    const account = await jsonRequest('/api/auth/signup/accept', {
      token: sessionStorage.getItem(signupInvitationKey), password: $('signup-password').value,
    });
    $('login-user').value = account.username;
    $('login-error').hidden = true;
    $('login-signup-status').hidden = false;
    button.disabled = false;
    returnToLogin();
    $('login-password').focus();
  } catch (error) {
    $('signup-error').textContent = error.message;
    $('signup-error').hidden = false;
  } finally {
    button.disabled = false;
  }
});
listen('login-form', 'submit', async event => {
  event.preventDefault();
  $('login-signup-status').hidden = true;
  try {
    await jsonRequest('/api/auth/login', { username: $('login-user').value, password: $('login-password').value });
    $('login-password').value = '';
    $('login-dialog').close();
    await initializeWorkspace();
  } catch (error) {
    $('login-error').textContent = error.message;
    $('login-error').hidden = false;
  }
});
listen('sign-out', 'click', async () => {
  await api('/api/auth/session', { method: 'DELETE' });
  location.assign('/');
});
let deviceOffset = 0;
const devicePageSize = 30;
async function showDeviceSessions(offset = 0) {
  const list = await api('/api/auth/devices?offset=' + offset);
  if (!list.items.length && offset > 0) return showDeviceSessions(Math.max(0, offset - devicePageSize));
  deviceOffset = offset;
  $('device-session-count').textContent = list.total + ' 个有效会话';
  $('device-previous').disabled = offset === 0;
  $('device-next').disabled = offset + devicePageSize >= list.total;
  const method = { password: '密码', oidc: '身份提供方', legacy: '旧会话', passkey: '通行密钥' };
  $('device-rows').replaceChildren(...list.items.map(item => {
    const row = element('tr');
    row.append(...[
      item.browser + ' · ' + item.platform,
      method[item.method] ?? '未知',
      regional.date(item.issued),
      regional.date(item.expiry),
    ].map(text => element('td', text)));
    const controls = element('td');
    if (item.current) {
      controls.textContent = '当前会话';
    } else {
      const button = element('button', '退出此会话', 'button secondary compact');
      button.type = 'button';
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          await api('/api/auth/devices/' + encodeURIComponent(item.id), { method: 'DELETE' });
          await showDeviceSessions(deviceOffset);
        } catch (error) {
          notice(error.message);
          button.disabled = false;
        }
      });
      controls.append(button);
    }
    row.append(controls);
    return row;
  }));
}
const passkeyPath = '/api/auth/passkeys';
let passkeysAvailable = false;

listen('passkey-login', 'click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  $('login-error').hidden = true;
  try {
    const { options } = await jsonRequest(passkeyPath + '/login/start', {});
    const response = await globalThis.SimpleWebAuthnBrowser.startAuthentication({ optionsJSON: options });
    await jsonRequest(passkeyPath + '/login/finish', { response });
    $('login-password').value = '';
    $('login-dialog').close();
    await initializeWorkspace();
  } catch (error) {
    $('login-error').textContent = error.message;
    $('login-error').hidden = false;
  } finally {
    button.disabled = false;
  }
});

function takePasskeyPassword() {
  const field = $('passkey-password');
  if (!field.reportValidity()) return null;
  const password = field.value;
  field.value = '';
  return password;
}

async function showPasskeys() {
  const list = await api(passkeyPath);
  $('passkey-rows').replaceChildren(...list.map(item => {
    const row = element('div', '', 'form-actions');
    const name = element('span', item.label);
    const remove = element('button', '移除', 'button secondary compact');
    remove.type = 'button';
    remove.setAttribute('aria-label', '移除通行密钥 ' + item.label);
    remove.addEventListener('click', async () => {
      const password = takePasskeyPassword();
      if (!password) return;
      remove.disabled = true;
      try {
        await jsonRequest(passkeyPath + '/' + encodeURIComponent(item.id), { password }, 'DELETE');
        const session = await api('/api/auth/session');
        if (!session.user) location.assign('/');
        else await Promise.all([showPasskeys(), showDeviceSessions(deviceOffset)]);
      } catch (error) {
        notice(error.message, true);
      } finally {
        remove.disabled = false;
      }
    });
    row.append(name, remove);
    return row;
  }));
}

listen('passkey-form', 'submit', async event => {
  event.preventDefault();
  const submit = $('passkey-register');
  if (submit.disabled) return;
  const password = takePasskeyPassword();
  if (!password) return;
  submit.disabled = true;
  try {
    const label = $('passkey-name').value;
    const { flow, options } = await jsonRequest(passkeyPath + '/register/start', { password, label });
    const response = await globalThis.SimpleWebAuthnBrowser.startRegistration({ optionsJSON: options });
    await jsonRequest(passkeyPath + '/register/finish', { flow, response });
    $('passkey-name').value = '';
    await showPasskeys();
  } catch (error) {
    notice(error.message, true);
  } finally {
    submit.disabled = false;
  }
});
listen('device-dialog', 'close', () => { $('passkey-password').value = ''; });

let desktopPairTimer;

async function renderDesktopWorkers() {
  const devices = await api('/api/desktop-devices');
  const body = $('desktop-worker-rows');
  body.replaceChildren(...devices.map(device => {
    const row = element('tr');
    const workspace = device.workspace;
    const sync = workspace ? workspace.project +
      (workspace.error ? ' · 检查失败' : workspace.conflicts ? ' · ' + workspace.conflicts + ' 项冲突' : '') : '未绑定';
    row.append(element('td', device.label),
      element('td', device.revoked ? '已撤销' : device.online ? device.offlinePython ? '在线 · Python' : '在线' : '离线'),
      element('td', sync),
      element('td', device.active ? regional.date(device.active) : '尚未连接'));
    const cell = element('td');
    if (!device.revoked) {
      const button = element('button', '撤销', 'button secondary compact');
      button.type = 'button';
      button.addEventListener('click', async () => {
        if (!window.confirm('撤销「' + device.label + '」并断开连接？')) return;
        button.disabled = true;
        try {
          await api('/api/desktop-devices/' + device.id, { method: 'DELETE' });
          await renderDesktopWorkers();
        } catch (error) { notice(error.message, true); }
        finally { button.disabled = false; }
      });
      cell.append(button);
    }
    row.append(cell);
    return row;
  }));
  $('desktop-worker-count').textContent = devices.filter(device => device.online).length + ' 台设备在线';
  $('desktop-workspace-project').textContent = state.project?.id ?? '尚未选择';
  const workers = devices.filter(device => !device.revoked).map(device => [device.id, device.label]);
  const files = (state.project?.files ?? []).filter(file => /\.csv$/i.test(file.name)).map(file => [file.id, file.name]);
  fillSelect($('desktop-selected-worker'), workers.length ? workers : [['', '先配对一台设备']], $('desktop-selected-worker').value);
  fillSelect($('desktop-selected-csv'), files.length ? files : [['', '项目中没有 CSV 文件']], $('desktop-selected-csv').value);
  const editor = ['owner', 'editor'].includes(state.project?.role);
  $('desktop-submit-csv').disabled = !workers.length || !files.length || !editor;
  const python = devices.filter(device => !device.revoked && device.offlinePython).map(device => [device.id, device.label]);
  fillSelect($('desktop-python-worker'), python.length ? python : [['', '启动支持 Python 的桌面进程']], $('desktop-python-worker').value);
  const select = $('desktop-python-files');
  const selected = new Set([...select.selectedOptions].map(item => item.value));
  select.replaceChildren(...(state.project?.files ?? []).map(file => {
    const item = option(file.id, file.name);
    item.selected = selected.has(file.id);
    return item;
  }));
  $('desktop-submit-python').disabled = !python.length || !editor;
}
function resetDesktopPairCode() {
  clearTimeout(desktopPairTimer);
  $('desktop-worker-code').textContent = '';
  $('desktop-worker-code-line').hidden = true;
}
listen('desktop-workers', 'click', async () => {
  await renderDesktopWorkers();
  $('desktop-worker-dialog').showModal();
});
listen('desktop-worker-refresh', 'click', renderDesktopWorkers);
listen('desktop-worker-dialog', 'close', () => {
  resetDesktopPairCode();
  $('desktop-worker-password').value = '';
});
listen('desktop-worker-pair-form', 'submit', async event => {
  event.preventDefault();
  const field = $('desktop-worker-password');
  const password = field.value;
  field.value = '';
  const button = $('desktop-worker-pair');
  button.disabled = true;
  try {
    const pair = await jsonRequest('/api/desktop-devices/pair', { password });
    resetDesktopPairCode();
    if (!$('desktop-worker-dialog').open) return;
    $('desktop-worker-code').textContent = pair.code;
    $('desktop-worker-code-line').hidden = false;
    desktopPairTimer = setTimeout(resetDesktopPairCode, Math.max(0, pair.expires - Date.now()));
    await renderDesktopWorkers();
  } finally { button.disabled = false; }
});
async function submitDesktopJob(button, input) {
  if (button.disabled || !state.project) return;
  const version = state.projectVersion;
  button.disabled = true;
  try {
    const { id } = await jsonRequest(projectUrl() + '/desktop', input);
    $('desktop-worker-dialog').close();
    if (state.projectVersion !== version) return;
    setTab('tasks');
    await refreshProject();
    if (state.projectVersion === version) watchRun(id);
  } finally { button.disabled = false; }
}
listen('desktop-worker-csv-form', 'submit', event => {
  event.preventDefault();
  return submitDesktopJob($('desktop-submit-csv'), {
    file: $('desktop-selected-csv').value, device: $('desktop-selected-worker').value,
  });
});
listen('desktop-worker-python-form', 'submit', event => {
  event.preventDefault();
  return submitDesktopJob($('desktop-submit-python'), {
    kind: 'desktop-offline-python', device: $('desktop-python-worker').value, source: $('desktop-python-source').value,
    files: [...$('desktop-python-files').selectedOptions].map(item => item.value),
  });
});

listen('device-sessions', 'click', async () => {
  await showDeviceSessions();
  $('passkey-panel').hidden = !passkeysAvailable;
  if (passkeysAvailable) await showPasskeys();
  if (!$('device-dialog').open) $('device-dialog').showModal();
});
listen('device-previous', 'click', () => showDeviceSessions(Math.max(0, deviceOffset - devicePageSize)));
listen('device-next', 'click', () => showDeviceSessions(deviceOffset + devicePageSize));

listen('project-members', 'click', async () => {
  clearInvitationLink();
  await showTeam();
  $('members-dialog').showModal();
});
listen('member-form', 'submit', async event => {
  event.preventDefault();
  const buttons = [...event.currentTarget.querySelectorAll('button[type="submit"]')];
  if (buttons.some(button => button.disabled)) return;
  buttons.forEach(button => { button.disabled = true; });
  const project = state.project.id;
  const member = { username: $('member-user').value, role: $('member-role').value };
  try {
    const kind = event.submitter?.value;
    if (kind === 'invite' || kind === 'signup') {
      const endpoint = kind === 'signup' ? '/enrollments' : '/invitations';
      const invite = await jsonRequest(projectUrl(project) + endpoint, member);
      if (project !== state.project.id || !$('members-dialog').open) return;
      const url = new URL('/', location.origin);
      url.hash = kind + '=' + invite.token;
      $('invite-url').value = url.href;
      $('invite-created').dataset.id = invite.id;
      $('invite-created').hidden = false;
      $('invite-url').select();
    } else {
      await jsonRequest(projectUrl(project) + '/members', member);
      if (project !== state.project.id) return;
      clearInvitationLink();
    }
    $('member-user').value = '';
    await showTeam();
  } finally { buttons.forEach(button => { button.disabled = false; }); }
});
listen('members-dialog', 'close', clearInvitationLink);
listen('copy-invite', 'click', async () => {
  await navigator.clipboard.writeText($('invite-url').value);
  notice('已复制邀请链接。');
});
function dismissInvitation() {
  if ($('invitation-accept').disabled) return;
  sessionStorage.removeItem(invitationKey);
  $('invitation-dialog').close();
  if (!state.projects.length && !$('project-dialog').open) $('project-dialog').showModal();
}
listen('invitation-close', 'click', dismissInvitation);
listen('invitation-dialog', 'cancel', event => { event.preventDefault(); dismissInvitation(); });
listen('invitation-accept', 'click', async event => {
  const button = event.currentTarget;
  if (button.disabled) return;
  const token = sessionStorage.getItem(invitationKey);
  button.disabled = true;
  let invitation;
  try {
    invitation = await jsonRequest('/api/invitations/accept', { token });
  } catch (error) {
    $('invitation-error').textContent = error.message;
    $('invitation-error').hidden = false;
    return;
  } finally { button.disabled = false; }
  sessionStorage.removeItem(invitationKey);
  $('invitation-dialog').close();
  if ($('project-dialog').open) $('project-dialog').close();
  await initializeWorkspace(invitation.project);
  notice('已加入「' + invitation.name + '」。');
});
listen('manage-users', 'click', async () => {
  await showUsers();
  $('users-dialog').showModal();
});
listen('audit-events', 'click', async () => {
  const audit = await api('/api/audit');
  $('audit-list').textContent = audit.map(item => [
      regional.date(item.created), item.actor, item.action, item.path, item.status,
  ].join('  ')).join('\n') || '暂无操作记录。';
  $('audit-dialog').showModal();
});
listen('user-form', 'submit', async event => {
  event.preventDefault();
  try {
    await jsonRequest('/api/accounts', { username: $('new-user').value, password: $('new-user-password').value });
    $('new-user').value = '';
    await showUsers();
  } finally {
    $('new-user-password').value = '';
  }
});
listen('go-library', 'click', () => setTab('library'));
listen('import-references', 'click', () => $('reference-input').click());
listen('reference-input', 'change', async event => {
  const input = event.currentTarget;
  const [file] = input.files;
  input.value = '';
  if (!file || !state.project) return;
  const format = file.name.split('.').at(-1).toLowerCase();
  if (!['bib', 'ris'].includes(format) || file.size > 1_000_000) throw new Error('请选择不超过 1 MB 的 .bib 或 .ris 文件。');
  const version = state.projectVersion;
  const button = $('import-references');
  const result = $('reference-import-result');
  result.hidden = true;
  button.disabled = true;
  try {
    const summary = await api(projectUrl() + '/papers/import?' + new URLSearchParams({ format }), {
      method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' },
    });
    if (state.projectVersion !== version) return;
    await refreshProject();
    if (state.projectVersion !== version) return;
    const invalid = summary.rejected.slice(0, 5).map(({ row, reason }) => `第 ${row} 条，${reason}`);
    result.textContent = `已导入 ${summary.added} 篇，重复 ${summary.duplicates} 篇，无法导入 ${summary.rejected.length} 篇。` + invalid.join(' ');
    result.hidden = false;
  } finally { button.disabled = false; }
});
for (const id of ['screening-stage', 'screening-filter']) {
  listen(id, 'change', () => {
    if (!state.project) return;
    screenSelection.clear();
    renderPapers();
  });
}
listen('screening-select', 'click', () => {
  if (!state.project) return;
  const visible = visibleScreenPapers(reviewRecords());
  const clear = visible.every(paper => screenSelection.has(paperId(paper)));
  screenSelection.clear();
  if (!clear) for (const paper of visible) screenSelection.add(paperId(paper));
  renderPapers();
});
listen('screening-batch', 'submit', async event => {
  event.preventDefault();
  const version = state.projectVersion;
  const button = $('screening-apply');
  button.disabled = true;
  try {
    const { count } = await jsonRequest(projectUrl() + '/papers/screen', {
      ids: [...screenSelection], stage: $('screening-stage').value,
      decision: $('screening-decision').value, reason: $('screening-reason').value,
    });
    if (version !== state.projectVersion) return;
    screenSelection.clear();
    $('screening-reason').value = '';
    await refreshProject();
    notice('已更新 ' + count + ' 篇文献的筛查记录。');
  } finally {
    if (version === state.projectVersion && state.project) renderScreeningSummary();
  }
});
listen('manage-files', 'click', async () => {
  await renderFileManager();
  $('open-remote-files').hidden = !state.project?.remoteFiles;
  $('files-dialog').showModal();
});
let remoteFilesDialog = null;
function renderRemoteFileSources() {
  const source = $('remote-files-source');
  const selected = source.value;
  source.replaceChildren(new Option('选择项目文件', ''), ...state.project.files.map(file =>
    new Option(file.folder ? file.folder + '/' + file.name : file.name, file.id)));
  if (state.project.files.some(file => file.id === selected)) source.value = selected;
}
async function renderRemoteFiles(folder, after = '') {
  const current = remoteFilesDialog;
  if (!current) return;
  current.request?.abort();
  const controller = new AbortController();
  current.request = controller;
  current.folder = folder;
  const list = $('remote-files-list');
  const status = $('remote-files-status');
  $('remote-files-path').textContent = folder || '远程根目录';
  $('remote-files-up').disabled = !folder;
  $('remote-files-more').hidden = true;
  if (!after) list.replaceChildren();
  status.textContent = '正在读取远程目录…';
  try {
    const query = new URLSearchParams({ folder, after });
    const page = await api(current.base + '/remote?' + query, { signal: controller.signal });
    if (controller.signal.aborted || current !== remoteFilesDialog) return;
    for (const file of page.files) {
      const row = element('div', '', 'browser-actions');
      if (file.directory) {
        row.append(actionButton(file.name, () => renderRemoteFiles(folder ? folder + '/' + file.name : file.name)));
      } else {
        const path = current.base + '/remote/download?' + new URLSearchParams({ folder, name: file.name });
        row.append(element('span', file.name), actionButton('下载', () => openDownload(path, file.name)));
        if (current.writable) row.append(actionButton('导入到项目', async () => {
          await jsonRequest(current.base + '/remote/import', { folder, name: file.name });
          if (state.project.id === current.project) {
            await refreshProject();
            if (current === remoteFilesDialog) renderRemoteFileSources();
            if ($('files-dialog').open) await renderFileManager();
          }
          notice('已导入 ' + file.name + '。');
        }));
      }
      list.append(row);
    }
    status.textContent = !after && !page.files.length ? '这个远程目录是空的。' : '';
    current.cursor = page.more ? page.files.at(-1)?.name : '';
    $('remote-files-more').hidden = !current.cursor;
  } catch (error) {
    if (!controller.signal.aborted && current === remoteFilesDialog) status.textContent = error.message;
  }
}
listen('open-remote-files', 'click', async () => {
  if (!state.project?.remoteFiles) return;
  remoteFilesDialog = { base: projectUrl(), project: state.project.id, writable: state.project.role !== 'viewer', folder: '' };
  renderRemoteFileSources();
  $('remote-files-source').value = '';
  $('remote-files-name').value = '';
  $('remote-files-publish').hidden = !remoteFilesDialog.writable;
  $('remote-files-dialog').showModal();
  await renderRemoteFiles('');
});
listen('remote-files-up', 'click', () => renderRemoteFiles(remoteFilesDialog.folder.split('/').slice(0, -1).join('/')));
listen('remote-files-refresh', 'click', () => renderRemoteFiles(remoteFilesDialog.folder));
listen('remote-files-more', 'click', () => renderRemoteFiles(remoteFilesDialog.folder, remoteFilesDialog.cursor));
listen('remote-files-dialog', 'close', () => {
  remoteFilesDialog?.request?.abort();
  remoteFilesDialog = null;
});
listen('remote-files-publish', 'submit', async event => {
  event.preventDefault();
  const current = remoteFilesDialog;
  if (!current?.writable) return;
  const file = $('remote-files-source').value;
  const name = $('remote-files-name').value.trim();
  const folder = current.folder;
  const button = event.submitter;
  button.disabled = true;
  try {
    const published = await jsonRequest(current.base + '/remote/publish', { file, folder, ...(name && { name }) });
    if (current === remoteFilesDialog && folder === current.folder) await renderRemoteFiles(folder);
    notice('已上传 ' + published.name + '。');
  } finally { button.disabled = false; }
});
listen('version-base', 'change', renderFileDiff);
listen('versions-dialog', 'close', () => { versionFile = null; comparisonRequest++; });
listen('new-folder', 'click', async () => {
  const path = window.prompt('项目目录路径，例如 results/figures');
  if (!path?.trim()) return;
  await jsonRequest(projectUrl() + '/folders', { path });
  await refreshProject();
  await renderFileManager();
});
listen('import-folder', 'click', () => $('folder-input').click());
listen('folder-input', 'change', async event => {
  const files = [...event.currentTarget.files];
  event.currentTarget.value = '';
  const id = state.project.id;
  let successful = 0;
  const errors = [];
  for (const file of files) {
    const folder = file.webkitRelativePath.split('/').slice(0, -1).join('/');
    try { await upload(file.name, file, id, folder); successful++; }
    catch (error) { errors.push(file.name + '：' + error.message); }
  }
  if (id === state.project.id) {
    await refreshProject();
    if ($('files-dialog').open) await renderFileManager();
  }
  const firstError = errors[0] ? '。' + errors[0] : '';
  notice('已导入 ' + successful + ' 个文件' + (errors.length ? '，' + errors.length + ' 个未导入' + firstError : '。'), Boolean(errors.length));
});
listen('export-folder', 'click', async () => {
  const id = state.project.id;
  const files = state.project.files.slice();
  const picked = await window.showDirectoryPicker({ mode: 'readwrite' });
  const root = await picked.getDirectoryHandle('研录导出-' + Date.now(), { create: true });
  const paths = new Set();
  for (const file of files) {
    let dir = root;
    for (const segment of (file.folder ?? '').split('/').filter(Boolean)) dir = await dir.getDirectoryHandle(segment, { create: true });
    const response = await fetch(projectUrl(id) + '/files/' + file.id);
    if (!response.ok) throw new Error('导出中断。已保存的文件留在新建导出目录。');
    const parts = file.name.match(/^(.*)(\.[^.]+)$/);
    let name = file.name;
    let count = 1;
    const folderKey = (file.folder ?? '').toLowerCase() + '/';
    while (paths.has(folderKey + name.toLowerCase())) {
      count++;
      name = parts ? parts[1] + '-' + count + parts[2] : file.name + '-' + count;
    }
    paths.add(folderKey + name.toLowerCase());
    const output = await (await dir.getFileHandle(name, { create: true })).createWritable();
    try {
      await output.write(await response.blob());
      await output.close();
    } catch (error) {
      await output.abort().catch(() => {});
      throw error;
    }
  }
  notice('已将项目文件导出至 ' + root.name + '。');
});
listen('export-delivery', 'click', async event => {
  const id = state.project.id;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const file = await jsonRequest(projectUrl(id) + '/deliveries', { withTasks: $('delivery-tasks').checked });
    if (state.project.id !== id) return;
    await refreshProject();
    await renderFileManager();
    await openDownload(projectUrl(id) + '/files/' + file.id, file.name);
  } finally {
    button.disabled = false;
  }
});
listen('bind-directory', 'click', async () => {
  const project = state.project;
  let handle;
  try { handle = await window.showDirectoryPicker({ mode: 'readwrite' }); }
  catch (error) { if (error.name === 'AbortError') return; throw error; }
  await bindFolder(directoryKey(project.id), handle);
  await renderDirectoryLink(project);
});
listen('unbind-directory', 'click', async () => {
  const project = state.project;
  await unbindFolder(directoryKey(project.id));
  $('sync-report').hidden = true;
  await renderDirectoryLink(project);
});
listen('sync-directory', 'click', async event => {
  const project = state.project;
  const base = projectUrl(project.id);
  const key = directoryKey(project.id);
  const button = event.currentTarget;
  button.disabled = true;
  $('unbind-directory').disabled = true;
  try {
    const binding = await folderBinding(key);
    if (!binding) return;
    const result = await synchronizeFolder({
      key, binding, async files() {
        const current = await api(base);
        if (current.role === 'viewer') throw new Error('同步目录需要项目编辑权限。');
        return current.files;
      },
      async download(id) {
        const response = await fetch(base + '/files/' + encodeURIComponent(id));
        if (!response.ok) throw new Error('无法读取项目文件。');
        return response.blob();
      },
      upload(name, body, folder, expected) {
        return api(base + '/files?' + new URLSearchParams({ name, folder, expected: expected ?? '' }), {
          method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
        });
      },
    });
    if (project.id !== state.project?.id) return;
    await refreshProject();
    await renderFileManager();
    const status = $('sync-report');
    status.textContent = '已同步到项目 ' + result.uploaded + ' 个，到本机 ' + result.downloaded + ' 个。' +
      (result.conflictCount ? '需处理 ' + result.conflictCount + ' 个文件 · ' + result.conflicts.join('、') : '');
    status.hidden = false;
  } finally {
    button.disabled = false;
    $('unbind-directory').disabled = false;
  }
});
listen('top-upload', 'click', () => openUpload(false));
listen('side-upload', 'click', () => openUpload(false));
listen('upload-csv', 'click', () => openUpload(true));
listen('refresh-tasks', 'click', refreshProject);
listen('task-query', 'input', () => {
  clearTimeout(runSearchTimer);
  runSearchTimer = setTimeout(() => refreshRunFilters().catch(error => notice(error.message, true)), 200);
});
listen('show-archived', 'change', refreshRunFilters);
listen('projects', 'change', event => selectProject(event.target.value));
listen('new-project', 'click', () => {
  $('new-project-name').value = '';
  $('project-dialog').showModal();
});
listen('project-form', 'submit', async event => {
  event.preventDefault();
  const project = await jsonRequest('/api/projects', { name: $('new-project-name').value });
  state.projects.push(project);
  $('project-dialog').close();
  await selectProject(project.id);
});
listen('settings-form', 'submit', async event => {
  event.preventDefault();
  try {
    state.config = await jsonRequest('/api/config', {
      base: $('base-url').value, model: $('model-id').value, key: $('api-key').value, clearKey: $('clear-key').checked,
      stream: $('model-stream').checked, api: $('model-api').value, rememberKey: $('remember-key').checked,
    }, 'PUT');
    $('api-key').value = '';
    renderConfig();
    $('settings').close();
    notice(state.config.ready ? '模型设置已保存。' :
      state.config.model ? '模型 ID 已保存。OpenAI 官方 API 还需要 Key。' : '服务地址已保存。选择模型后即可发起任务。');
  } catch (error) {
    $('settings-error').textContent = error.message;
    $('settings-error').hidden = false;
  }
});
listen('refresh-models', 'click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const { models } = await api('/api/config/models');
    $('model-catalog').replaceChildren(...models.map(id => option(id, id)));
    $('settings-error').hidden = true;
    if (models.length) $('model-id').focus();
    notice('已读取 ' + models.length + ' 个模型。');
  } catch (error) {
    $('settings-error').textContent = error.message;
    $('settings-error').hidden = false;
  } finally {
    button.disabled = false;
  }
});
listen('task-form', 'submit', async event => {
  event.preventDefault();
  if (!state.project || state.projectLoading || state.project.role === 'viewer') return;
  const local = Boolean(state.localCodex && $('task-codex').checked);
  if (!local && !state.config?.ready) return openSettings();
  if (local && state.chartRevision) return notice('图表修订请使用工作台模型。', true);
  const prompt = $('prompt').value.trim();
  if (!prompt) return $('prompt').focus();
  const version = state.projectVersion;
  $('start-task').disabled = true;
  try {
    const shared = {
      prompt, parent: state.followUp,
      references: [...state.references.keys()],
      attachments: [...state.attachments.keys()],
      directories: [...state.directories],
      skills: [...$('task-skills').querySelectorAll('input:checked')].map(input => input.value),
    };
    const run = await jsonRequest(projectUrl() + '/runs', local ? { ...shared, engine: 'codex' } : {
      ...shared, model: $('task-model').value.trim(), reviewer: $('task-reviewer').value.trim(),
      ...(state.chartRevision && { chartRevision: { fileId: state.chartRevision.fileId, annotations: state.chartRevision.annotations } }),
      effort: $('task-effort').value,
      workers: $('task-workers').value.split(/[,，]/).map(text => text.trim()).filter(Boolean),
      computeHost: $('task-host').value,
      browser: $('task-browser').checked,
      allowScreening: $('task-screening').checked,
      extensions: [...$('task-mcp').querySelectorAll('input:checked')].map(input => input.value),
    });
    if (version !== state.projectVersion) return;
    $('prompt').value = '';
    $('task-screening').checked = false;
    setFollowUp(null);
    closePromptCommands();
    state.references.clear();
    renderTaskReferences();
    state.attachments.clear();
    state.directories.clear();
    state.chartRevision = null;
    renderTaskAttachments();
    await refreshProject();
    if (version === state.projectVersion) watchRun(run.id);
  } finally {
    if (version === state.projectVersion) $('start-task').disabled = state.projectLoading || state.project.role === 'viewer';
  }
});
listen('task-codex', 'change', renderConfig);
listen('prompt', 'input', showPromptCommands);
listen('prompt', 'keydown', event => {
  if (event.isComposing) return;
  const menu = $('prompt-commands');
  if (!menu.hidden && ['Escape', 'Enter', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
    event.preventDefault();
    if (event.key === 'Escape') return closePromptCommands();
    const buttons = [...menu.children];
    const index = buttons.findIndex(button => button.getAttribute('aria-selected') === 'true');
    if (event.key === 'Enter') return buttons[index]?.click();
    const next = buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length];
    highlightPromptCommand(next);
    next.scrollIntoView({ block: 'nearest' });
    return;
  }
  if (event.ctrlKey && event.key === 'Enter' && !$('start-task').disabled) $('task-form').requestSubmit();
});

document.addEventListener('focusin', event => {
  if (event.target !== $('prompt') && !$('prompt-commands').contains(event.target)) closePromptCommands();
});
listen('open-run-replay', 'click', () => {
  const run = state.selectedRun;
  if (!run?.events.length || !['completed', 'failed', 'stopped'].includes(run.status)) return;
  runReplay = { id: run.id, position: 0, playing: false };
  $('open-run-replay').hidden = true;
  $('run-replay-controls').hidden = false;
  updateRunReplay();
  $('run-replay-play').focus();
});
listen('run-replay-play', 'click', () => {
  if (!runReplay) return;
  if (runReplay.playing) return pauseRunReplay();
  if (runReplay.position >= state.selectedRun.events.length) runReplay.position = 0;
  runReplay.playing = true;
  updateRunReplay();
  replayNext();
});
listen('run-replay-seek', 'input', event => seekRunReplay(Number(event.currentTarget.value)));
listen('run-replay-previous', 'click', () => seekRunReplay((runReplay?.position ?? 0) - 1));
listen('run-replay-next', 'click', () => seekRunReplay((runReplay?.position ?? 0) + 1));
listen('close-run-replay', 'click', () => {
  if (!runReplay) return;
  resetRunReplay();
  renderRun(state.selectedRun);
  $('open-run-replay').focus();
});
listen('stop-run', 'click', async () => {
  if (!state.run) return;
  await jsonRequest(projectUrl() + '/runs/' + state.run + '/stop', {});
  notice('已请求停止任务。');
});
listen('run-message-form', 'submit', async event => {
  event.preventDefault();
  const run = state.selectedRun;
  const field = $('run-message-text');
  const text = field.value.trim();
  if (!run?.canSupplement || run.id !== state.run || !text) return;
  const version = state.projectVersion;
  const address = projectUrl() + '/runs/' + run.id;
  if (pendingRunMessage?.run !== run.id || pendingRunMessage.text !== text) {
    pendingRunMessage = { run: run.id, id: crypto.randomUUID(), text };
  }
  const button = $('submit-run-message');
  button.disabled = true;
  try {
    const sent = await jsonRequest(address + '/messages', { id: pendingRunMessage.id, text, handoff: true });
    pendingRunMessage = null;
    if (version !== state.projectVersion || state.run !== run.id) return;
    if (field.value.trim() === text) field.value = '';
    if (sent.followup) {
      notice('补充消息已转入续问。');
      await refreshProject();
      if (version === state.projectVersion && state.run === run.id) watchRun(sent.followup);
      return;
    }
    const updated = await api(address);
    if (version === state.projectVersion && state.run === run.id) renderRun(updated);
  } finally {
    button.disabled = false;
  }
});
listen('expedite-run-messages', 'click', async event => {
  const run = state.selectedRun;
  if (!run?.canExpedite || run.id !== state.run) return;
  const version = state.projectVersion;
  const address = projectUrl() + '/runs/' + run.id;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await jsonRequest(address + '/expedite', {});
    const updated = await api(address);
    if (version === state.projectVersion && state.run === run.id) renderRun(updated);
  } finally { button.disabled = false; }
});
async function resumeSelectedRun(keepWithoutReview = false) {
  const run = state.selectedRun;
  if (!run || run.status !== 'waiting') return;
  const version = state.projectVersion;
  await jsonRequest(projectUrl() + '/runs/' + run.id + '/resume', keepWithoutReview ? { keepWithoutReview: true } : {
    skipUnconfirmed: Boolean(run.unconfirmedTool), retryUnconfirmedModel: Boolean(run.unconfirmedModel),
  });
  if (version !== state.projectVersion) return;
  notice(keepWithoutReview ? '已保留主答复。' : '任务已恢复。');
  watchRun(run.id);
}
listen('resume-run', 'click', () => resumeSelectedRun());
listen('keep-run-answer', 'click', () => resumeSelectedRun(true));
listen('clear-followup', 'click', () => setFollowUp(null));
listen('follow-up', 'click', () => {
  if (!state.selectedRun) return;
  setFollowUp(state.selectedRun.id, state.selectedRun.title || state.selectedRun.prompt.slice(0, 54));
  if (state.localCodex) {
    $('task-codex').checked = state.selectedRun.preferences?.engine === 'codex';
    renderConfig();
  }
  $('prompt').focus();
});
listen('reference-run', 'click', () => {
  const run = state.selectedRun;
  if (run?.status !== 'completed' || !run.answer?.trim()) return;
  if (addTaskReference(run)) $('prompt').focus();
});
listen('pin-run', 'click', () => changeRun({ pinned: !state.selectedRun?.pinned }));
listen('archive-run', 'click', () => changeRun({ archived: !state.selectedRun?.archived }));
listen('rename-run', 'click', async () => {
  const name = window.prompt('任务名称', state.selectedRun?.title || state.selectedRun?.prompt.slice(0, 85) || '');
  if (name?.trim()) await changeRun({ title: name });
});
listen('share-run', 'click', async () => {
  if (state.selectedRun?.status !== 'completed') return;
  const result = await jsonRequest(projectUrl() + '/runs/' + state.run + '/share', {});
  $('share-url').value = new URL(result.path, location.origin).href;
  $('share-dialog').showModal();
  watchRun(state.run);
});
listen('revoke-run', 'click', async () => {
  await api(projectUrl() + '/runs/' + state.run + '/share', { method: 'DELETE' });
  watchRun(state.run);
  notice('分享链接已撤销。');
});
listen('copy-share', 'click', async () => {
  await navigator.clipboard.writeText($('share-url').value);
  notice('链接已复制。');
});
listen('skill-form', 'submit', async event => {
  event.preventDefault();
  const edit = state.skillEdit;
  const version = state.projectVersion;
  const result = await jsonRequest(projectUrl() + '/skills' + (edit ? '/' + edit : ''), {
    name: $('skill-name').value, instructions: $('skill-body').value,
  }, edit ? 'PATCH' : 'POST');
  if (version !== state.projectVersion) return;
  resetSkillForm();
  await refreshProject();
  notice('已保存技能「' + result.name + '」。');
});
listen('cancel-skill-edit', 'click', resetSkillForm);
listen('import-skill', 'click', () => $('skill-input').click());
listen('skill-input', 'change', async event => {
  const [file] = event.currentTarget.files;
  event.currentTarget.value = '';
  if (!file) return;
  if (file.size > 120_000) throw new Error('技能文件超过大小限制。');
  resetSkillForm();
  $('skill-name').value = file.name.replace(/\.[^.]+$/, '').slice(0, 80);
  $('skill-body').value = (await file.text()).slice(0, 30_000);
});
listen('refresh-hosts', 'click', refreshHosts);
listen('add-ssh-host', 'click', () => {
  $('ssh-host-form').reset();
  $('ssh-host-error').hidden = true;
  $('ssh-host-dialog').showModal();
});
listen('ssh-host-form', 'submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('button[type="submit"]');
  if (submit.disabled) return;
  const values = new FormData(form);
  const seconds = String(values.get('seconds') || '');
  const input = { alias: String(values.get('alias')).trim(), name: String(values.get('name')).trim(),
    image: String(values.get('image')).trim(), gpu: values.has('gpu'), ...(seconds && { seconds: Number(seconds) }),
    notebookKernels: String(values.get('notebookKernels') || '').split(/[\s,，]+/).filter(Boolean),
  };
  submit.disabled = true;
  try {
    await jsonRequest('/api/hosts', input);
    $('ssh-host-dialog').close();
    await refreshHosts();
    notice('已登记计算宿主。');
  } catch (error) {
    $('ssh-host-error').textContent = error.message;
    $('ssh-host-error').hidden = false;
  } finally { submit.disabled = false; }
});
listen('browser-form', 'submit', async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try { await browserAction('navigate', { url: $('browser-url').value }); }
  finally { button.disabled = false; }
});
listen('browser-refresh', 'click', refreshBrowser);
listen('browser-resume', 'click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try { await browserAction('resume'); }
  finally { button.disabled = false; }
});
listen('browser-clear-history', 'click', () => browserAction('clear-history'));
listen('refresh-usage', 'click', refreshUsage);
listen('refresh-support', 'click', refreshSupport);
listen('notice-form', 'submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  await jsonRequest('/api/notices', { title: $('notice-title').value, text: $('notice-text').value });
  form.reset();
  await refreshSupport();
});
listen('ticket-form', 'submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const ticket = await jsonRequest('/api/tickets', { title: $('ticket-title').value, text: $('ticket-text').value });
  form.reset();
  await refreshSupport();
  await showTicket(ticket.id);
});
listen('reply-form', 'submit', async event => {
  event.preventDefault();
  if (!state.ticket) return;
  const id = state.ticket;
  await jsonRequest('/api/tickets/' + id, { text: $('reply-text').value, status: $('reply-status').value });
  $('reply-text').value = '';
  await refreshSupport();
  await showTicket(id);
});
listen('usage-form', 'submit', async event => {
  event.preventDefault();
  const version = state.projectVersion;
  const entered = $('usage-limit').value;
  const next = await jsonRequest(projectUrl() + '/usage', { limit: entered === '' ? null : Number(entered) }, 'PUT');
  if (version === state.projectVersion) {
    renderUsage(next);
    notice('项目用量上限已保存。');
  }
});
listen('browser-mode', 'click', () => browserAction('mode', { mode: state.browser?.mode === 'agent' ? 'human' : 'agent' }));
listen('browser-close', 'click', () => browserAction('close'));
listen('browser-back', 'click', () => browserAction('back'));
listen('browser-up', 'click', () => browserAction('scroll', { direction: 'up' }));
listen('browser-down', 'click', () => browserAction('scroll', { direction: 'down' }));
listen('browser-enter', 'click', () => browserAction('enter'));
listen('browser-send', 'click', async () => {
  const field = $('browser-text');
  const text = field.value;
  if (!text.length) return;
  if (field.type === 'password') field.value = '';
  await browserAction('text', { text });
  if (field.value === text) field.value = '';
});
listen('browser-password', 'change', event => { $('browser-text').type = event.target.checked ? 'password' : 'text'; });
listen('browser-submit', 'click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try { await browserAction('submit'); }
  finally { button.disabled = false; }
});
listen('browser-image', 'click', event => {
  if (state.browser?.mode !== 'human') return;
  const rect = event.currentTarget.getBoundingClientRect();
  return browserAction('click', {
    x: (event.clientX - rect.left) / rect.width * state.browser.width,
    y: (event.clientY - rect.top) / rect.height * state.browser.height,
  });
});
listen('compute-host', 'change', renderComputeHost);
listen('compute-example', 'click', () => {
  $('compute-code').value = 'from statistics import mean\nfrom pathlib import Path\n\nvalues = [2.4, 3.1, 2.8]\nsummary = f"Mean: {mean(values):.2f}"\nPath("results/summary.txt").write_text(summary, encoding="utf-8")\nprint(summary)\n';
});
listen('compute-form', 'submit', async event => {
  event.preventDefault();
  const version = state.projectVersion;
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const result = await jsonRequest(projectUrl() + '/compute', {
      host: $('compute-host').value, title: $('compute-title').value.trim(), source: $('compute-code').value,
      gpu: $('compute-gpu').checked, checkpoints: $('compute-checkpoints').checked, files: selectedFiles('compute-files'),
    });
    if (version !== state.projectVersion) return;
    await refreshProject();
    setTab('tasks');
    watchRun(result.id);
  } finally {
    button.disabled = false;
  }
});
listen('console-reset', 'click', async () => {
  const version = ++consoleVersion;
  await api(projectUrl() + '/console', { method: 'DELETE' });
  if (version === consoleVersion) $('console-log').textContent = '';
});
listen('python-console', 'submit', async event => {
  event.preventDefault();
  const version = consoleVersion;
  const log = $('console-log');
  const code = $('console-code');
  const source = code.value;
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const result = await jsonRequest(projectUrl() + '/console', {
      source, save: $('console-save').checked, files: selectedFiles('console-files'),
    });
    if (version !== consoleVersion) return;
    const output = [result.stdout.trimEnd(), result.stderr.trimEnd(),
      ...result.files.map(file => '已导入 ' + file.name)].filter(Boolean).join('\n');
    log.textContent = (log.textContent + '>>> ' + source + '\n' + output + '\n\n').slice(-50_000);
    log.scrollTop = log.scrollHeight;
    if (code.value === source) code.value = '';
    if (result.files.length) await refreshProject();
  } catch (error) {
    if (version === consoleVersion) throw error;
  } finally {
    button.disabled = false;
  }
});
function closeTerminal() {
  terminalSession?.dispose();
  terminalSession = undefined;
  $('terminal-start').disabled = false;
  $('terminal-stop').disabled = true;
  $('terminal-screen').hidden = true;
  $('terminal-status').textContent = '';
}

function closeRemoteTerminal() {
  remoteTerminalTarget = undefined;
  remoteTerminalSession?.dispose();
  remoteTerminalSession = undefined;
  $('remote-terminal-panel').hidden = true;
  $('remote-terminal-screen').hidden = true;
  $('remote-terminal-reconnect').hidden = true;
  $('remote-terminal-status').textContent = '';
}

async function openRemoteTerminal(host) {
  if (!state.project || state.project.role === 'viewer') return;
  const panel = $('remote-terminal-panel');
  if (remoteTerminalTarget?.host.id === host.id && !remoteTerminalTarget.ended) {
    panel.scrollIntoView({ block: 'nearest' });
    return;
  }
  closeRemoteTerminal();
  const target = { host, project: projectUrl(), ended: false };
  remoteTerminalTarget = target;
  const status = $('remote-terminal-status');
  $('remote-terminal-title').textContent = 'SSH 终端 · ' + host.name;
  status.textContent = '正在连接…';
  panel.hidden = false;
  panel.scrollIntoView({ block: 'nearest' });
  const ended = message => {
    if (remoteTerminalTarget !== target) return;
    target.ended = true;
    status.textContent = message;
    $('remote-terminal-reconnect').hidden = false;
  };
  try {
    const [ticket, { openTerminal }] = await Promise.all([
      jsonRequest(target.project + '/terminal/ticket', { host: host.id }), import('/terminal.js'),
    ]);
    if (remoteTerminalTarget !== target) return;
    $('remote-terminal-screen').hidden = false;
    remoteTerminalSession = openTerminal($('remote-terminal-screen'), target.project, ticket.token,
      text => { if (remoteTerminalTarget === target) status.textContent = text; }, ended, true);
  } catch (error) { ended(error.message); }
}

listen('remote-terminal-close', 'click', closeRemoteTerminal);
listen('remote-terminal-reconnect', 'click', () => remoteTerminalTarget && openRemoteTerminal(remoteTerminalTarget.host));

function renderTerminalWorkspace(info) {
  terminalFolder = info;
  $('workspace-toggle').disabled = false;
  $('workspace-toggle').textContent = info.enabled ? '暂停终端目录同步' : '启用终端目录同步';
  $('workspace-sync').hidden = !info.enabled;
  const pick = $('workspace-pick');
  const reset = $('workspace-reset');
  pick.hidden = info.source === 'configured';
  reset.hidden = info.source !== 'selected';
  pick.disabled = reset.disabled = info.enabled || Boolean(terminalFolderChoice);
  pick.title = reset.title = info.enabled ? '请先暂停目录同步' : '';
  $('workspace-status').textContent = terminalFolderChoice ? '等待本机目录操作完成…' : info.error || (info.enabled
      ? ['已启用 · ' + info.path, info.checked && ('最近同步 ' + regional.date(info.checked, true)),
      info.conflictCount && ('需处理 ' + info.conflictCount + ' 个文件 · ' + info.conflicts.join('、'))].filter(Boolean).join(' · ')
    : '项目目录 · ' + info.path);
}
async function refreshTerminalWorkspace(action) {
  if (!terminalReady?.enabled || !state.project) return;
  const version = state.projectVersion;
  const url = projectUrl() + '/workspace';
  const info = action ? await jsonRequest(url, { action }) : await api(url);
  if (version !== state.projectVersion) return;
  renderTerminalWorkspace(info);
  if (action && info.uploaded) await refreshProject();
}
listen('workspace-toggle', 'click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try { await refreshTerminalWorkspace(terminalFolder?.enabled ? 'disable' : 'enable'); }
  finally { button.disabled = false; }
});
listen('workspace-sync', 'click', () => refreshTerminalWorkspace('sync'));
async function changeTerminalDirectory(action) {
  if (terminalFolderChoice || !terminalFolder || !state.project || !terminalReady?.enabled) return;
  const controller = new AbortController();
  terminalFolderChoice = controller;
  renderTerminalWorkspace(terminalFolder);
  try {
    const info = await api(projectUrl() + '/workspace', {
      method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, token: terminalReady.token }),
    });
    if (!controller.signal.aborted) terminalFolder = info;
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    if (terminalFolderChoice === controller) {
      terminalFolderChoice = undefined;
      renderTerminalWorkspace(terminalFolder);
    }
  }
}
listen('workspace-pick', 'click', () => changeTerminalDirectory('pick'));
listen('workspace-reset', 'click', () => changeTerminalDirectory('reset'));
async function showWorkspaceInExplorer(button, file) {
  if (!terminalReady?.enabled || !state.project) return;
  button.disabled = true;
  try {
    await jsonRequest(projectUrl() + '/workspace', { action: 'reveal', token: terminalReady.token, ...(file && { file }) });
  } finally { button.disabled = false; }
}
listen('workspace-reveal', 'click', event => showWorkspaceInExplorer(event.currentTarget));
listen('terminal-start', 'click', async () => {
  if (!terminalReady?.enabled || !state.project) return;
  const version = state.projectVersion;
  $('terminal-start').disabled = true;
  $('terminal-status').textContent = '正在连接…';
  try {
    const { openTerminal } = await import('/terminal.js');
    if (version !== state.projectVersion) return;
    terminalSession?.dispose();
    $('terminal-screen').hidden = false;
    terminalSession = openTerminal($('terminal-screen'), projectUrl(), terminalReady.token,
      text => { $('terminal-status').textContent = text; },
      text => {
        $('terminal-status').textContent = text;
        $('terminal-start').disabled = false;
        $('terminal-stop').disabled = false;
      });
    $('terminal-stop').disabled = false;
  } catch (error) {
    closeTerminal();
    throw error;
  }
});
listen('terminal-stop', 'click', closeTerminal);
window.addEventListener('pagehide', () => {
  terminalFolderChoice?.abort();
  closeTerminal();
  closeRemoteTerminal();
});
function updateLocalImage() {
  const enabled = Boolean(state.localImages);
  const local = enabled && $('image-use-local').checked;
  $('image-local-choice').hidden = !enabled;
  $('image-local-detail').hidden = !local;
  $('image-local-detail').textContent = local ? state.localImages.model : '';
  $('image-model-label').hidden = local;
  $('image-model').disabled = local;
}
listen('image-use-local', 'change', updateLocalImage);
listen('image-form', 'submit', async event => {
  event.preventDefault();
  if (!state.project) return;
  const version = state.projectVersion;
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const result = await jsonRequest(projectUrl() + '/images', {
      ...(state.localImages && $('image-use-local').checked ? { engine: 'local' } : { model: $('image-model').value }),
      size: $('image-size').value, prompt: $('image-prompt').value,
    });
    if (version !== state.projectVersion) return;
    await refreshProject();
    setTab('tasks');
    watchRun(result.id);
  } finally {
    button.disabled = false;
  }
});
listen('paper-form', 'submit', async event => {
  event.preventDefault();
  const version = state.projectVersion;
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  $('paper-warning').hidden = true;
  $('paper-results').replaceChildren(empty('正在检索学术数据库…'));
  try {
    const params = {
      q: $('paper-query').value, source: $('paper-source').value, from: $('paper-from').value,
      to: $('paper-to').value, details: '1',
    };
    const { papers: results, warnings } = await api('/api/papers?' + new URLSearchParams(params));
    if (version !== state.projectVersion) return;
    state.results = results;
    renderPapers();
    $('paper-warning').textContent = warnings.join(' ');
    $('paper-warning').hidden = !warnings.length;
    if (!results.length) $('paper-results').replaceChildren(empty('没有找到相关记录。'));
  } catch (error) {
    if (version === state.projectVersion) $('paper-results').replaceChildren(empty(error.message));
    throw error;
  } finally {
    button.disabled = false;
  }
});
listen('file-input', 'change', async event => {
  const selected = [...event.currentTarget.files];
  const csvOnly = event.currentTarget.accept === '.csv';
  event.currentTarget.value = '';
  const { id } = state.project;
  const uploaded = [];
  const errors = [];
  for (const file of selected) {
    try { uploaded.push(await upload(file.name, file, id)); }
    catch (error) { errors.push(file.name + '：' + error.message); }
  }
  if (id === state.project.id && uploaded.length) {
    await refreshProject();
    if (csvOnly) {
      $('csv-file').value = uploaded.at(-1).id;
      await showCsv(uploaded.at(-1).id);
    }
  }
  if (errors.length) notice(errors.join('；'), true);
  else if (uploaded.length) notice('已上传 ' + uploaded.length + ' 个文件。');
});
listen('csv-file', 'change', event => {
  setChartRevision(null);
  return showCsv(event.target.value);
});
for (const field of ['chart-kind', 'chart-y', 'chart-lower', 'chart-upper']) listen(field, 'change', updateChartControls);
listen('sample-csv', 'click', async () => {
  const id = state.project.id;
  const file = state.project.files.find(file => file.name === '示例-实验记录.csv') ??
    await upload('示例-实验记录.csv', new Blob(['轮次,准确率,训练秒数\n1,0.70,17\n2,0.76,23\n3,0.81,29\n4,0.83,35\n5,0.86,43\n6,0.87,50\n']), id);
  if (id !== state.project.id) return;
  await refreshProject();
  $('csv-file').value = file.id;
  await showCsv(file.id);
});
listen('chart-form', 'submit', async event => {
  event.preventDefault();
  if (!state.csv) return;
  const id = state.project.id;
  const kind = $('chart-kind').value;
  const reference = $('chart-reference').value;
  $('create-chart').disabled = true;
  try {
    const artifact = await jsonRequest(projectUrl(id) + '/charts', {
      fileId: state.csv.id, kind, x: $('chart-x').value, y: $('chart-y').value,
      title: $('chart-title').value, yScale: $('chart-scale').value, color: $('chart-color').value,
      parent: state.chartParent, annotations: state.chartMarks, note: $('chart-note').value,
      ...(kind === 'forest' && { lower: $('chart-lower').value, upper: $('chart-upper').value,
        ...(reference !== '' && { reference: Number(reference) }) }),
    });
    if (state.project.id !== id) return;
    await refreshProject();
    if (state.project.id === id) {
      setChartRevision(null);
      showChart(artifact.chart, artifact.id);
    }
  } finally {
    updateChartControls();
  }
});
listen('export-png', 'click', () => {
  $('plot').toBlob(blob => {
    if (blob) void downloadBlob(blob, 'research-chart.png').catch(error => notice(error.message, true));
  }, 'image/png');
});
listen('chart-edit', 'click', async () => {
  if (await createRevision()) $('chart-form').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
});
listen('chart-annotate', 'click', async () => {
  if (!state.marking && !state.chartParent && !(await createRevision())) return;
  state.marking = !state.marking;
  $('plot').toggleAttribute('data-marking', state.marking);
  $('chart-annotate').textContent = state.marking ? '结束标注' : '画框标注';
});
const chartPoint = event => {
  const rect = event.currentTarget.getBoundingClientRect();
  return [Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
    Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))];
};
listen('plot', 'pointerdown', event => {
  if (!state.marking) return;
  state.markOrigin = chartPoint(event);
  event.currentTarget.setPointerCapture(event.pointerId);
});
listen('plot', 'pointerup', event => {
  if (!state.marking || !state.markOrigin) return;
  const [x1, y1] = state.markOrigin;
  const [x2, y2] = chartPoint(event);
  state.markOrigin = null;
  const width = Math.abs(x2 - x1);
  const height = Math.abs(y2 - y1);
  if (width < 0.006 || height < 0.006) return;
  if (state.chartMarks.length >= 12) throw new Error('一张图最多保留 12 个标注。');
  const note = window.prompt('标注内容');
  if (!note?.trim()) return;
  state.chartMarks.push({ x: Math.min(x1, x2), y: Math.min(y1, y2), width, height, note: note.trim().slice(0, 250) });
  drawChart($('plot'), { ...state.chart, annotations: state.chartMarks });
  renderChartMarks();
});
listen('chart-ai', 'click', () => {
  if (!state.chartId) return;
  const marks = state.chartParent ? state.chartMarks : state.chart.annotations ?? [];
  state.chartRevision = { fileId: state.chartId, title: state.chart.title, annotations: marks.map(mark => ({ ...mark })) };
  $('prompt').value = marks.length ? '请按已附上的图表标注修订原图，使用同一份 CSV，并保留为新版本。' :
    '请检查已附上的图表，使用同一份 CSV 修订，并保留为新版本。';
  renderTaskAttachments();
  setTab('tasks');
  $('prompt').focus();
});
function updateCompileControls() {
  const name = $('latex-name').value.trim();
  const available = /\.typ$/i.test(name) ? state.typeset.typst : /\.tex$/i.test(name) && state.typeset.tex;
  $('compile-tex').hidden = !available;
  $('latex-auto-label').hidden = !available;
}

function useTypesettingTemplate(name, source) {
  $('latex-name').value = name;
  $('latex-text').value = source;
  latexFolder = '';
  updateCompileControls();
}

listen('latex-template', 'click', () => useTypesettingTemplate('manuscript.tex', texTemplate));
listen('typst-template', 'click', () => useTypesettingTemplate('manuscript.typ', typstTemplate));
listen('latex-name', 'input', updateCompileControls);
listen('export-tex', 'click', async () => {
  const name = $('latex-name').value.trim() || 'manuscript.tex';
  await downloadBlob($('latex-text').value, name);
});

async function showLatexPdf(url, sync, version) {
  latexViewer?.close();
  latexViewer = null;
  $('latex-preview').hidden = false;
  $('latex-synced').hidden = true;
  $('latex-pdf').hidden = true;
  $('latex-pdf').removeAttribute('src');
  if (sync) {
    try {
      const [mapping, module] = await Promise.all([sync === true ? api(url + '/sync') : sync, import('/latex-sync.js')]);
      if (state.projectVersion !== version) return;
      if (mapping?.points?.length) {
        const viewer = module.syncedPdf(url + '/preview', mapping, $('latex-text'), {
          canvas: $('latex-canvas'), status: $('latex-page'), prev: $('latex-prev'),
          next: $('latex-next'), jump: $('latex-jump'), linked: $('latex-linked'),
          selector: $('latex-source-select'), snapshot: $('latex-source-snapshot'),
        }, message => notice(message, true));
        latexViewer = viewer;
        $('latex-synced').hidden = false;
        await viewer.ready;
        return;
      }
    } catch {
      if (state.projectVersion !== version) return;
      latexViewer?.close();
      latexViewer = null;
      $('latex-synced').hidden = true;
      notice('PDF 可预览，源码定位暂不可用。', true);
    }
  }
  $('latex-pdf').src = url + '/preview';
  $('latex-pdf').hidden = false;
}

async function compileDocument() {
  const id = state.project.id;
  const version = state.projectVersion;
  const button = $('compile-tex');
  if (button.disabled) {
    latexPending = true;
    return;
  }
  const status = $('compile-status');
  button.disabled = true;
  status.textContent = /\.typ$/i.test($('latex-name').value.trim()) ? '正在编译 Typst…' : '正在编译，首次使用时可能需要下载 TeX 资源…';
  status.hidden = false;
  try {
    const { id: job } = await jsonRequest(projectUrl(id) + '/drafts/compile', {
      name: $('latex-name').value, text: $('latex-text').value, folder: latexFolder,
    });
    let result = await api(projectUrl(id) + '/compilations/' + job);
    while (result.status === 'running') {
      await new Promise(resolve => setTimeout(resolve, 1600));
      result = await api(projectUrl(id) + '/compilations/' + job);
    }
    if (result.status !== 'completed') throw new Error(result.error || '稿件编译失败。');
    const { file } = result;
    if (state.projectVersion !== version) return;
    await refreshProject();
    if (state.projectVersion !== version) return;
    await showLatexPdf(assetUrl(file), result.hasSync, version);
    if (state.projectVersion !== version) return;
    const link = element('a', '下载 ' + file.name);
    prepareFileDownload(link, file);
    status.replaceChildren(document.createTextNode('已保存到项目。'), link);
  } catch (error) {
    if (state.project.id === id) status.textContent = error.message;
    throw error;
  } finally {
    button.disabled = false;
    if (latexPending && $('latex-auto').checked) {
      latexPending = false;
      scheduleLatex();
    }
  }
}

function scheduleLatex() {
  clearTimeout(latexTimer);
  if ($('compile-tex').hidden || !$('latex-auto').checked || state.tab !== 'latex' || !$('latex-text').value.trim()) return;
  latexTimer = setTimeout(() => compileDocument().catch(error => notice(error.message, true)), 1800);
}

listen('compile-tex', 'click', compileDocument);
listen('latex-text', 'input', scheduleLatex);
listen('latex-auto', 'change', scheduleLatex);
listen('latex-form', 'submit', async event => {
  event.preventDefault();
  const id = state.project.id;
  const file = await jsonRequest(projectUrl(id) + '/drafts', {
    name: $('latex-name').value, text: $('latex-text').value, folder: latexFolder,
  });
  if (state.project.id === id) {
    await refreshProject();
    notice('已保存 ' + file.name);
  }
});

try {
  const params = new URLSearchParams(location.hash.slice(1));
  const signup = params.get('signup');
  const invite = params.get('invite');
  if (signup && /^[a-f0-9]{48}$/.test(signup)) {
    sessionStorage.removeItem(invitationKey);
    sessionStorage.setItem(signupInvitationKey, signup);
    history.replaceState(null, '', location.pathname + location.search);
  } else if (invite && /^[a-f0-9]{48}$/.test(invite)) {
    sessionStorage.removeItem(signupInvitationKey);
    sessionStorage.setItem(invitationKey, invite);
    history.replaceState(null, '', location.pathname + location.search);
  }
  const share = new URLSearchParams(location.search).get('share');
  if (share) {
    $('workspace-shell').hidden = true;
    const result = await api('/api/share/' + encodeURIComponent(share));
    $('shared-title').textContent = result.title || '研究结果';
    $('shared-by').textContent = result.model;
    $('shared-prompt').textContent = result.prompt;
    $('shared-answer').textContent = result.answer;
    $('shared-page').hidden = false;
  } else {
    const session = await api('/api/auth/session');
    $('desktop-workers').hidden = session.desktopWorkers !== true;
    passkeysAvailable = session.passkeys === true && globalThis.SimpleWebAuthnBrowser?.browserSupportsWebAuthn() === true;
    $('passkey-login').hidden = !passkeysAvailable;
    if (session.hosted && !session.user) {
      $('workspace-shell').hidden = true;
      $('login-oidc').hidden = session.oidc !== true;
      if (new URLSearchParams(location.search).get('oidc') === 'failed') {
        $('login-error').textContent = '身份提供方登录未完成。可重试或使用研录账号登录。';
        $('login-error').hidden = false;
        history.replaceState(null, '', location.pathname);
      }
      if (!(await showSignupInvitation())) $('login-dialog').showModal();
    } else {
      await initializeWorkspace();
      if (session.hosted && sessionStorage.getItem(signupInvitationKey)) notice('退出当前账号后可打开开户邀请。');
    }
  }
} catch (error) {
  notice(error.message, true);
}
