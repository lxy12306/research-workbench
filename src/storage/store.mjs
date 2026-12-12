import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { FILE_LIMIT, fileName, folderPath, requireText } from '../shared/validation.mjs';
import { normalizePaper } from '../literature/records.mjs';
import { createIdentity } from '../accounts/identity.mjs';
import { buildDelivery } from '../workspace/delivery.mjs';
import { screenBatch, screeningAbstractHash } from '../literature/screening.mjs';
import { comparedText } from './file-versions.mjs';
import { skillCatalog } from '../agent/skill-catalog.mjs';

export function acquireWorkbenchWriter(directory) {
  const lock = new DatabaseSync(join(directory, '.workbench-writer.sqlite'));
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
    return () => lock.close();
  } catch (error) {
    lock.close();
    if (error.errcode === 5 || error.errcode === 6) throw new Error('此数据目录已有工作台正在使用。');
    throw error;
  }
}

export function createStore(directory, env = {}) {
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(join(directory, 'workbench.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
      name TEXT NOT NULL, kind TEXT NOT NULL, data BLOB NOT NULL, created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS papers (
      project TEXT NOT NULL REFERENCES projects(id), doi TEXT NOT NULL,
      metadata TEXT NOT NULL, created TEXT NOT NULL, PRIMARY KEY (project, doi)
    );
    CREATE TABLE IF NOT EXISTS paper_screening (
      project TEXT NOT NULL, id TEXT NOT NULL, stage TEXT NOT NULL, decision TEXT NOT NULL,
      reason TEXT NOT NULL, reviewer TEXT NOT NULL, updated TEXT NOT NULL,
      PRIMARY KEY (project, id, stage),
      FOREIGN KEY (project, id) REFERENCES papers(project, doi) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), prompt TEXT NOT NULL,
      model TEXT NOT NULL, status TEXT NOT NULL, answer TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id), text TEXT NOT NULL, created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS run_options (
      run TEXT PRIMARY KEY REFERENCES runs(id), parent TEXT REFERENCES runs(id), title TEXT,
      pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
      preferences TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS run_positions (
      run TEXT PRIMARY KEY REFERENCES runs(id), position INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS event_details (
      event INTEGER PRIMARY KEY REFERENCES events(seq), detail TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS research_checkpoints (
      run TEXT PRIMARY KEY REFERENCES runs(id), plan TEXT NOT NULL, progress TEXT NOT NULL DEFAULT 'null'
    );
    CREATE TABLE IF NOT EXISTS research_full_texts (
      run TEXT NOT NULL REFERENCES research_checkpoints(run) ON DELETE CASCADE,
      pmcid TEXT NOT NULL, source_url TEXT NOT NULL, version TEXT NOT NULL, text TEXT NOT NULL, size INTEGER NOT NULL,
      PRIMARY KEY (run, pmcid)
    );
    CREATE TABLE IF NOT EXISTS compute_cleanup (
      run TEXT PRIMARY KEY REFERENCES runs(id), host TEXT NOT NULL, container TEXT, engine TEXT, due_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS notebook_kernel_leases (
      id TEXT PRIMARY KEY, host TEXT NOT NULL, engine TEXT NOT NULL, container TEXT, created INTEGER NOT NULL, due_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS research_messages (
      seq INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id), id TEXT NOT NULL,
      author TEXT, text TEXT NOT NULL, status TEXT NOT NULL, created TEXT NOT NULL, UNIQUE(run, id)
    );
    CREATE TABLE IF NOT EXISTS research_message_followups (
      run TEXT NOT NULL, message TEXT NOT NULL, followup TEXT NOT NULL REFERENCES runs(id),
      PRIMARY KEY (run, message), FOREIGN KEY (run, message) REFERENCES research_messages(run, id)
    );
    CREATE TABLE IF NOT EXISTS research_handoff_windows (
      run TEXT PRIMARY KEY REFERENCES runs(id), plan TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS file_trash (
      file TEXT PRIMARY KEY REFERENCES files(id), trashed TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chart_versions (
      file TEXT PRIMARY KEY REFERENCES files(id), family TEXT NOT NULL, version INTEGER NOT NULL,
      parent TEXT REFERENCES files(id), UNIQUE(family, version)
    );
    CREATE TABLE IF NOT EXISTS folders (
      project TEXT NOT NULL REFERENCES projects(id), path TEXT NOT NULL, PRIMARY KEY(project, path)
    );
    CREATE TABLE IF NOT EXISTS file_locations (
      file TEXT PRIMARY KEY REFERENCES files(id), folder TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS text_file_families (
      file TEXT PRIMARY KEY REFERENCES files(id), family TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS text_file_family ON text_file_families(family);
    CREATE TABLE IF NOT EXISTS pdf_sync (
      file TEXT PRIMARY KEY REFERENCES files(id), metadata TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS project_deliveries (
      project TEXT NOT NULL REFERENCES projects(id), version INTEGER NOT NULL,
      file TEXT NOT NULL REFERENCES files(id), PRIMARY KEY (project, version)
    );
    CREATE TABLE IF NOT EXISTS terminal_workspaces (
      project TEXT PRIMARY KEY REFERENCES projects(id), enabled INTEGER NOT NULL, records TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE IF NOT EXISTS terminal_directory_bindings (
      project TEXT PRIMARY KEY REFERENCES projects(id), path TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS browser_history (
      project TEXT PRIMARY KEY REFERENCES projects(id), history TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS provider_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1), base TEXT NOT NULL, model TEXT NOT NULL, stream INTEGER NOT NULL, secret TEXT NOT NULL,
      api TEXT NOT NULL DEFAULT 'chat-completions' CHECK (api IN ('chat-completions', 'responses'))
    );
    CREATE TABLE IF NOT EXISTS ssh_hosts (
      id TEXT PRIMARY KEY, alias TEXT NOT NULL COLLATE NOCASE UNIQUE, name TEXT NOT NULL,
      gpu INTEGER NOT NULL CHECK (gpu IN (0, 1)), image TEXT NOT NULL, seconds INTEGER NOT NULL,
      notebook_kernels TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE IF NOT EXISTS skills (
      id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
      name TEXT NOT NULL, instructions TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS catalog_skill_installs (
      project TEXT NOT NULL REFERENCES projects(id), item TEXT NOT NULL,
      skill TEXT NOT NULL UNIQUE REFERENCES skills(id) ON DELETE CASCADE, PRIMARY KEY (project, item)
    );
    CREATE TABLE IF NOT EXISTS usage (
      id INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id), model TEXT NOT NULL, created TEXT NOT NULL,
      input_tokens INTEGER, output_tokens INTEGER, cached_tokens INTEGER
    );
    CREATE TABLE IF NOT EXISTS project_limits (
      project TEXT PRIMARY KEY REFERENCES projects(id), monthly_calls INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_run ON events(run, seq);
    INSERT OR IGNORE INTO projects VALUES ('research', '我的研究', CURRENT_TIMESTAMP);
  `);
  let identity;
  try {
    const cleanupColumns = db.prepare('PRAGMA table_info(compute_cleanup)').all().map(column => column.name);
    if (!cleanupColumns.includes('engine')) db.exec('ALTER TABLE compute_cleanup ADD COLUMN engine TEXT');
    if (!cleanupColumns.includes('due_at')) db.exec('ALTER TABLE compute_cleanup ADD COLUMN due_at INTEGER NOT NULL DEFAULT 0');
    const providerColumns = db.prepare('PRAGMA table_info(provider_settings)').all();
    if (!providerColumns.some(column => column.name === 'api')) {
      db.exec("ALTER TABLE provider_settings ADD COLUMN api TEXT NOT NULL DEFAULT 'chat-completions' CHECK (api IN ('chat-completions', 'responses'))");
    }
    if (!db.prepare('PRAGMA table_info(ssh_hosts)').all().some(column => column.name === 'notebook_kernels')) {
      db.exec("ALTER TABLE ssh_hosts ADD COLUMN notebook_kernels TEXT NOT NULL DEFAULT '[]'");
    }
    identity = createIdentity(db, env);
  } catch (error) {
    db.close();
    throw error;
  }

  const now = () => new Date().toISOString();
  const project = id => db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  const fileSummary = "SELECT f.id, f.name, f.kind, length(f.data) AS size, f.created, coalesce(l.folder, '') AS folder";
  const files = (id, trashed = false) => db.prepare(`
    ${fileSummary} FROM files f LEFT JOIN file_trash t ON f.id = t.file LEFT JOIN file_locations l ON l.file = f.id
    WHERE f.project = ? AND t.file IS ${trashed ? 'NOT ' : ''}NULL ORDER BY f.created DESC, f.rowid DESC
  `).all(id);
  const file = (projectId, fileId) => db.prepare(`
    SELECT f.*, coalesce(l.folder, '') AS folder FROM files f LEFT JOIN file_trash t ON f.id = t.file
    LEFT JOIN file_locations l ON l.file = f.id
    WHERE f.project = ? AND f.id = ? AND t.file IS NULL
  `).get(projectId, fileId);
  const papers = id => db.prepare('SELECT metadata FROM papers WHERE project = ? ORDER BY created DESC, rowid DESC')
    .all(id).map(row => JSON.parse(row.metadata));
  const screening = id => db.prepare(`
    SELECT id, stage, decision, reason, reviewer, updated FROM paper_screening WHERE project = ? ORDER BY id, stage
  `).all(id);
  const researchFullText = (run, pmcid) => db.prepare(`
    SELECT source_url AS sourceUrl, version, text FROM research_full_texts WHERE run = ? AND pmcid = ?
  `).get(run, pmcid);
  const runListing = `FROM runs r LEFT JOIN run_options o ON r.id = o.run LEFT JOIN run_positions p ON r.id = p.run`;
  const runOrder = 'p.position IS NOT NULL, p.position, r.created DESC, r.rowid DESC';
  const runs = (id, query = '', archived = false) => db.prepare(`
    SELECT r.id, coalesce(o.title, substr(r.prompt, 1, 85)) AS title, r.status, r.model, r.created,
      coalesce(o.pinned, 0) AS pinned, coalesce(o.archived, 0) AS archived, o.parent
    ${runListing}
    WHERE r.project = ? AND coalesce(o.archived, 0) = ? AND
      (instr(lower(coalesce(o.title, '') || ' ' || r.prompt), lower(?)) > 0 OR instr(lower(r.answer), lower(?)) > 0)
    ORDER BY pinned DESC, ${runOrder} LIMIT 60
  `).all(id, Number(archived), query, query);

  const skills = projectId => db.prepare('SELECT * FROM skills WHERE project = ? ORDER BY updated DESC, rowid DESC').all(projectId);
  const folders = projectId => db.prepare('SELECT path FROM folders WHERE project = ? ORDER BY path').all(projectId).map(row => row.path);
  const readRun = (projectId, id) => db.prepare(`
    SELECT r.*, o.parent, o.title, coalesce(o.pinned, 0) AS pinned, coalesce(o.archived, 0) AS archived,
      coalesce(o.preferences, '{}') AS preferences
    FROM runs r LEFT JOIN run_options o ON r.id = o.run WHERE r.project = ? AND r.id = ?
  `).get(projectId, id);
  const messageDetails = `SELECT m.id, m.author, m.text, m.status, m.created, f.followup
    FROM research_messages m LEFT JOIN research_message_followups f ON f.run = m.run AND f.message = m.id`;
  const researchMessage = (run, id) => db.prepare(messageDetails + ' WHERE m.run = ? AND m.id = ?').get(run, id);
  const researchMessages = run => db.prepare(messageDetails + ' WHERE m.run = ? ORDER BY m.seq').all(run);

  let transactionDepth = 0;
  function transaction(action) {
    const nested = transactionDepth > 0;
    const savepoint = 'workbench_' + transactionDepth;
    db.exec(nested ? 'SAVEPOINT ' + savepoint : 'BEGIN IMMEDIATE');
    transactionDepth++;
    try {
      const result = action();
      db.exec(nested ? 'RELEASE ' + savepoint : 'COMMIT');
      return result;
    } catch (error) {
      if (nested) {
        db.exec('ROLLBACK TO ' + savepoint);
        db.exec('RELEASE ' + savepoint);
      } else db.exec('ROLLBACK');
      throw error;
    } finally {
      transactionDepth--;
    }
  }

  function ensureFolder(projectId, value) {
    const path = folderPath(value);
    if (path) {
      const segments = path.split('/');
      for (let index = 1; index <= segments.length; index++) {
        db.prepare('INSERT OR IGNORE INTO folders VALUES (?, ?)').run(projectId, segments.slice(0, index).join('/'));
      }
    }
    return path;
  }

  function legacyTextFiles(projectId, name, folder, includeTrash = false) {
    return db.prepare(`
      ${fileSummary} FROM files f LEFT JOIN file_locations l ON l.file = f.id
      LEFT JOIN text_file_families v ON v.file = f.id LEFT JOIN file_trash t ON t.file = f.id
      WHERE f.project = ? AND f.name = ? AND coalesce(l.folder, '') = ? AND v.file IS NULL AND (? = 1 OR t.file IS NULL)
      ORDER BY f.created DESC, f.rowid DESC
    `).all(projectId, name, folder, Number(includeTrash));
  }

  function textFamily(projectId, item) {
    const existing = db.prepare('SELECT family FROM text_file_families WHERE file = ?').get(item.id);
    if (existing) return existing.family;
    const legacy = legacyTextFiles(projectId, item.name, item.folder, true);
    const family = legacy.at(-1)?.id ?? item.id;
    const insert = db.prepare('INSERT INTO text_file_families VALUES (?, ?)');
    for (const version of legacy) insert.run(version.id, family);
    return family;
  }

  function putFile(projectId, name, kind, content, folder = '', expected = null) {
    const id = randomUUID();
    const data = Buffer.from(content);
    const created = now();
    const validated = fileName(name);
    const text = comparedText.test(validated);
    const save = () => {
      const place = folderPath(folder);
      const preceding = (text || expected !== null) && db.prepare(`
        SELECT f.id, f.name, coalesce(l.folder, '') AS folder FROM files f
        LEFT JOIN file_locations l ON f.id = l.file LEFT JOIN file_trash t ON t.file = f.id
        WHERE f.project = ? AND f.name = ? AND coalesce(l.folder, '') = ? AND t.file IS NULL
        ORDER BY f.created DESC, f.rowid DESC LIMIT 1
      `).get(projectId, validated, place);
      if (expected !== null && (preceding?.id ?? '') !== expected) return null;
      const family = text && preceding ? textFamily(projectId, preceding) : id;
      if (place) ensureFolder(projectId, place);
      db.prepare('INSERT INTO files VALUES (?, ?, ?, ?, ?, ?)').run(id, projectId, validated, kind, data, created);
      if (place) db.prepare('INSERT INTO file_locations VALUES (?, ?)').run(id, place);
      if (text) db.prepare('INSERT INTO text_file_families VALUES (?, ?)').run(id, family);
      return { id, name: validated, kind, size: data.length, created, folder: place,
        ...(text && preceding && { previous: preceding.id }) };
    };
    return folder || expected !== null || text ? transaction(save) : save();
  }

  function chartVersion(id) {
    return db.prepare('SELECT file, family, version, parent FROM chart_versions WHERE file = ?').get(id);
  }
  const monthStart = () => new Date().toISOString().slice(0, 7) + '-01';
  const monthlyLimit = id => db.prepare('SELECT monthly_calls AS calls FROM project_limits WHERE project = ?').get(id)?.calls ?? null;
  const usageFor = id => db.prepare(`
    SELECT count(*) AS calls, count(u.input_tokens) AS reported, sum(u.input_tokens) AS input,
      sum(u.output_tokens) AS output, sum(u.cached_tokens) AS cached
    FROM usage u JOIN runs r ON u.run = r.id WHERE r.project = ? AND u.created >= ?
  `).get(id, monthStart());

  function fullRun(projectId, id) {
    const run = readRun(projectId, id);
    if (!run) return null;
    const events = db.prepare(`
      SELECT e.seq, e.text, e.created, d.detail FROM events e LEFT JOIN event_details d ON e.seq = d.event
      WHERE e.run = ? ORDER BY e.seq
    `).all(id).map(event => ({ ...event, detail: event.detail ? JSON.parse(event.detail) : undefined }));
    return { ...run, preferences: JSON.parse(run.preferences), events };
  }

  return {
    identity,
    close: () => db.close(),
    recover: () => transaction(() => {
      db.prepare('DELETE FROM research_handoff_windows WHERE expires <= ?').run(Date.now());
      const unfinishedHandoffs = `SELECT f.followup FROM research_message_followups f
        JOIN runs r ON r.id = f.followup WHERE r.status IN ('queued', 'waiting', 'running')`;
      db.prepare(`UPDATE research_checkpoints SET plan = json_remove(plan, '$.screeningReviewer')
        WHERE run IN (${unfinishedHandoffs}) AND json_type(plan, '$.screeningReviewer') IS NOT NULL`).run();
      db.prepare(`UPDATE run_options SET preferences = json_remove(preferences, '$.allowScreening')
        WHERE run IN (${unfinishedHandoffs}) AND json_type(preferences, '$.allowScreening') IS NOT NULL`).run();
      db.prepare(`
        UPDATE runs SET status = 'waiting', error = ?, updated = ?
        WHERE status = 'running' AND id IN (SELECT run FROM research_checkpoints)
      `).run('工作台已重启，正在检查任务的恢复条件。', now());
      db.prepare("UPDATE runs SET status = 'failed', error = ?, updated = ? WHERE status = 'running'")
        .run('服务已重启，作业结果待确认。已保存的成果可在项目中打开。重新提交前请核对原作业和用量。', now());
    }),
    transaction,
    projects: () => db.prepare('SELECT * FROM projects ORDER BY rowid').all(),
    project, files, papers, screening, runs, file, putFile, skills,
    fileVersionFamily(projectId, item) {
      return db.prepare('SELECT family FROM text_file_families WHERE file = ?').get(item.id)?.family ??
        legacyTextFiles(projectId, item.name, item.folder, true).at(-1)?.id ?? item.id;
    },
    textVersions(projectId, item) {
      if (!comparedText.test(item.name)) return [];
      const group = db.prepare('SELECT family FROM text_file_families WHERE file = ?').get(item.id);
      if (!group) return legacyTextFiles(projectId, item.name, item.folder);
      return db.prepare(`
        ${fileSummary} FROM files f JOIN text_file_families v ON v.file = f.id
        LEFT JOIN file_locations l ON l.file = f.id LEFT JOIN file_trash t ON t.file = f.id
        WHERE f.project = ? AND v.family = ? AND t.file IS NULL ORDER BY f.created DESC, f.rowid DESC
      `).all(projectId, group.family);
    },
    screenPapers(projectId, input, reviewer) {
      const { ids, stage, decision, reason } = screenBatch(input);
      return transaction(() => {
        const exists = db.prepare('SELECT 1 FROM papers WHERE project = ? AND doi = ?');
        if (ids.some(id => !exists.get(projectId, id))) throw new Error('选择中有当前项目未收藏的文献。');
        const update = db.prepare(`
          INSERT INTO paper_screening VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(project, id, stage) DO UPDATE SET decision = excluded.decision, reason = excluded.reason,
            reviewer = excluded.reviewer, updated = excluded.updated
        `);
        const remove = db.prepare('DELETE FROM paper_screening WHERE project = ? AND id = ? AND stage = ?');
        const timestamp = now();
        for (const id of ids) {
          if (decision === 'pending' && !reason) remove.run(projectId, id, stage);
          else update.run(projectId, id, stage, decision, reason, reviewer, timestamp);
        }
        return { count: ids.length };
      });
    },
    recordScreeningSuggestions(projectId, run, { stage, records }, reviewer, { abstracts, fullTexts }) {
      if (!Array.isArray(records) || !records.length || records.length > 12) throw new Error('每批最多记录 12 篇文献的筛查建议。');
      const selected = records.map(({ id, decision, reason }) => {
        const validated = screenBatch({ ids: [id], stage, decision, reason });
        if (!validated.reason || decision === 'pending') throw new Error('筛查建议须包含决定与依据。');
        return { id, ...validated };
      });
      if (new Set(selected.map(item => item.id)).size !== selected.length) throw new Error('同一批次内每篇文献只可提交一次。');
      return transaction(() => {
        const find = db.prepare('SELECT metadata FROM papers WHERE project = ? AND doi = ?');
        const snapshotVersion = db.prepare('SELECT version FROM research_full_texts WHERE run = ? AND pmcid = ?');
        const insert = db.prepare('INSERT INTO paper_screening VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project, id, stage) DO NOTHING');
        const saved = [];
        const skipped = [];
        const timestamp = now();
        for (const item of selected) {
          const row = find.get(projectId, item.id);
          if (!row) throw new Error('请使用当前项目已经收藏的文献编号。');
          const paper = JSON.parse(row.metadata);
          const version = fullTexts.get(paper.pmcid);
          const evidence = item.stage === 'abstract' ? abstracts.get(paper.id) === screeningAbstractHash(paper.abstract)
            : Boolean(version && snapshotVersion.get(run, paper.pmcid)?.version === version);
          if (!evidence && item.decision !== 'uncertain') {
            skipped.push({ id: item.id, reason: item.stage === 'abstract'
              ? '本任务尚未读取该文献当前的完整摘要，或文献缺少摘要。请用 list_library 和 full_abstracts 重新读取。'
              : '本任务尚未读取该文献的完整开放全文。请按 nextUnreadOffset 补齐页面。' });
            continue;
          }
          const added = insert.run(projectId, item.id, item.stage, item.decision, item.reason, reviewer, timestamp);
          if (added.changes) saved.push(item.id);
          else skipped.push({ id: item.id, reason: '这个阶段已经有筛查记录。' });
        }
        return { saved, skipped };
      });
    },
    modelSettings() {
      return db.prepare('SELECT base, model, stream, secret, api FROM provider_settings WHERE id = 1').get();
    },
    saveModelSettings({ base, model, stream, secret, api }) {
      db.prepare(`
        INSERT INTO provider_settings (id, base, model, stream, secret, api) VALUES (1, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET base = excluded.base, model = excluded.model,
          stream = excluded.stream, secret = excluded.secret, api = excluded.api
      `).run(base, model, Number(stream), secret, api);
    },
    sshHosts() {
      return db.prepare('SELECT id, alias, name, gpu, image, seconds, notebook_kernels FROM ssh_hosts ORDER BY rowid').all()
        .map(({ notebook_kernels, ...host }) => ({ ...host, notebookKernels: JSON.parse(notebook_kernels) }));
    },
    addSshHost({ alias, name, gpu, image, seconds, notebookKernels }) {
      if (db.prepare('SELECT count(*) AS total FROM ssh_hosts').get().total >= 20) throw new Error('最多可额外登记 20 个 SSH 宿主。');
      const id = 'ssh-' + randomUUID();
      db.prepare('INSERT INTO ssh_hosts (id, alias, name, gpu, image, seconds, notebook_kernels) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, alias, name, Number(gpu), image, seconds, JSON.stringify(notebookKernels ?? []));
      return id;
    },
    sshHostInUse(id) {
      return Boolean(db.prepare('SELECT 1 FROM notebook_kernel_leases WHERE host = ? LIMIT 1').get(id) ??
        db.prepare('SELECT 1 FROM compute_cleanup WHERE host = ? LIMIT 1').get(id) ?? db.prepare(`
        SELECT 1 FROM runs r JOIN run_options o ON o.run = r.id
        WHERE r.status IN ('running','queued','waiting','stopping') AND json_extract(o.preferences, '$.computeHost') = ? LIMIT 1
      `).get(id));
    },
    removeSshHost(id) {
      return Boolean(db.prepare('DELETE FROM ssh_hosts WHERE id = ?').run(id).changes);
    },
    terminalWorkspace(projectId) {
      const row = db.prepare('SELECT enabled, records FROM terminal_workspaces WHERE project = ?').get(projectId);
      const saved = row ? JSON.parse(row.records) : [];
      return { enabled: Boolean(row?.enabled), ...(Array.isArray(saved) ? { records: saved, binding: 'managed' } : saved) };
    },
    workspaceDirectoryBindings() {
      return db.prepare('SELECT project, path FROM terminal_directory_bindings').all().map(row => [row.project, row.path]);
    },
    setWorkspaceDirectory(projectId, path) {
      if (path === null) db.prepare('DELETE FROM terminal_directory_bindings WHERE project = ?').run(projectId);
      else db.prepare(`INSERT INTO terminal_directory_bindings VALUES (?, ?) ON CONFLICT(project) DO UPDATE SET path = excluded.path`)
        .run(projectId, path);
    },
    browserHistory(projectId) {
      const row = db.prepare('SELECT history FROM browser_history WHERE project = ?').get(projectId);
      return row ? JSON.parse(row.history) : [];
    },
    saveBrowserHistory(projectId, history) {
      db.prepare(`INSERT INTO browser_history VALUES (?, ?) ON CONFLICT(project) DO UPDATE SET history = excluded.history`)
        .run(projectId, JSON.stringify(history));
    },
    terminalWorkspaceEnabled(projectId, enabled) {
      db.prepare(`
        INSERT INTO terminal_workspaces (project, enabled) VALUES (?, ?)
        ON CONFLICT (project) DO UPDATE SET enabled = excluded.enabled
      `).run(projectId, Number(enabled));
    },
    terminalWorkspaceState(projectId, records, binding) {
      db.prepare('UPDATE terminal_workspaces SET records = ? WHERE project = ?').run(JSON.stringify({ records, binding }), projectId);
    },
    activeTerminalWorkspaces() {
      return db.prepare('SELECT project FROM terminal_workspaces WHERE enabled = 1 ORDER BY project').all().map(row => row.project);
    },
    putDelivery(projectId, withTasks) {
      return transaction(() => {
        const version = db.prepare('SELECT coalesce(max(version), 0) + 1 AS next FROM project_deliveries WHERE project = ?').get(projectId).next;
        const sources = files(projectId).filter(item => item.kind !== 'delivery');
        if (sources.reduce((sum, item) => sum + item.size, 0) > 48 * 1024 * 1024 || sources.length > 997) {
          throw new Error('项目文件超过交付包容量。');
        }
        const taskIds = withTasks ? db.prepare('SELECT id FROM runs WHERE project = ? ORDER BY created DESC, rowid DESC LIMIT 998').all(projectId) : [];
        if (sources.length + taskIds.length > 997) throw new Error('交付包最多包含 997 个项目文件和任务。');
        const data = buildDelivery({ project: project(projectId), version, folders: folders(projectId), files: sources,
          readFile: id => file(projectId, id)?.data, papers: papers(projectId), screening: screening(projectId),
          tasks: taskIds.map(({ id }) => fullRun(projectId, id)) });
        const artifact = putFile(projectId, '项目交付-v' + version + '.zip', 'delivery', data);
        db.prepare('INSERT INTO project_deliveries VALUES (?, ?, ?)').run(projectId, version, artifact.id);
        return { ...artifact, version };
      });
    },
    putPdf(projectId, name, data, folder, mapping) {
      return transaction(() => {
        const artifact = putFile(projectId, name, 'pdf', data);
        if (folder) {
          artifact.folder = ensureFolder(projectId, folder);
          db.prepare('INSERT INTO file_locations VALUES (?, ?)').run(artifact.id, artifact.folder);
        }
        if (mapping) db.prepare('INSERT INTO pdf_sync VALUES (?, ?)').run(artifact.id, JSON.stringify(mapping));
        return artifact;
      });
    },
    pdfSync(fileId) {
      const row = db.prepare('SELECT metadata FROM pdf_sync WHERE file = ?').get(fileId);
      return row ? JSON.parse(row.metadata) : null;
    },
    folders,
    createFolder: (projectId, folder) => transaction(() => ensureFolder(projectId, folder)),
    copyFolder(projectId, from, destination, name) {
      const source = folderPath(from);
      const parent = folderPath(destination);
      if (!source) throw new Error('项目根目录不能作为复制来源。');
      const within = (path, root) => path === root || path.startsWith(root + '/');
      if (within(parent, source)) throw new Error('不能将目录复制到自身或子目录。');
      const label = fileName(name ?? source.split('/').at(-1));
      const target = folderPath(parent ? parent + '/' + label : label);
      return transaction(() => {
        const existing = folders(projectId);
        if (!existing.includes(source) || (parent && !existing.includes(parent))) return null;
        const entries = files(projectId);
        if (existing.some(path => within(path, target)) || entries.some(entry =>
          within(entry.folder, target) || (entry.folder === parent && entry.name === label))) return { conflict: true };
        const directories = existing.filter(path => within(path, source));
        const duplicates = new Map();
        for (const entry of entries) {
          if (!within(entry.folder, source)) continue;
          const path = entry.folder + '/' + entry.name;
          if (!duplicates.has(path)) duplicates.set(path, entry);
        }
        const copyPath = path => folderPath(target + path.slice(source.length));
        for (const directory of directories) ensureFolder(projectId, copyPath(directory));
        for (const entry of duplicates.values()) {
          const original = file(projectId, entry.id);
          const copied = putFile(projectId, original.name, original.kind, original.data, copyPath(original.folder), '');
          if (!copied) throw new Error('复制目录时出现重名文件。');
        }
        return { path: target, copiedDirectories: directories.length, copiedFiles: duplicates.size };
      });
    },
    moveFolder(projectId, from, to) {
      const source = folderPath(from);
      const target = folderPath(to);
      if (!source || !target) throw new Error('项目根目录不能作为移动来源或目标。');
      if (target.startsWith(source + '/')) throw new Error('不能将目录移动到自己的子目录。');
      return transaction(() => {
        const existing = new Set(folders(projectId));
        if (!existing.has(source)) return null;
        if (source === target) return { path: target, movedDirectories: 0, movedFiles: 0 };
        const moves = [...existing].filter(path => path === source || path.startsWith(source + '/'))
          .map(path => [path, folderPath(target + path.slice(source.length))]);
        if (moves.some(([, destination]) => existing.has(destination))) throw new Error('目标目录已存在。');
        ensureFolder(projectId, target.split('/').slice(0, -1).join('/'));
        const updateDirectory = db.prepare('UPDATE folders SET path = ? WHERE project = ? AND path = ?');
        const updateFiles = db.prepare(`UPDATE file_locations SET folder = ? WHERE folder = ? AND
          file IN (SELECT id FROM files WHERE project = ?)`);
        let movedFiles = 0;
        for (const [path, destination] of moves) {
          updateDirectory.run(destination, projectId, path);
          movedFiles += updateFiles.run(destination, path, projectId).changes;
        }
        return { path: target, movedDirectories: moves.length, movedFiles };
      });
    },
    deleteFolder(projectId, folder) {
      const path = folderPath(folder);
      if (!path) throw new Error('不能删除项目根目录。');
      return transaction(() => {
        const inUse = db.prepare(`
          SELECT f.id FROM file_locations l JOIN files f ON f.id = l.file
          WHERE f.project = ? AND (l.folder = ? OR instr(l.folder, ? || '/') = 1) LIMIT 1
        `).get(projectId, path, path);
        if (inUse) throw new Error('目录含文件或回收站条目，请先移出文件。');
        return Boolean(db.prepare("DELETE FROM folders WHERE project = ? AND (path = ? OR instr(path, ? || '/') = 1)")
          .run(projectId, path, path).changes);
      });
    },
    putChart(projectId, chart, parent = null) {
      const title = chart.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 115).trim();
      return transaction(() => {
        let ancestor;
        if (parent) {
          const source = file(projectId, parent);
          if (!source || source.kind !== 'chart') throw new Error('修订来源须为当前项目的图表。');
          db.prepare('INSERT OR IGNORE INTO chart_versions VALUES (?, ?, 1, NULL)').run(parent, parent);
          ancestor = chartVersion(parent);
        }
        const version = ancestor ? db.prepare('SELECT max(version) AS latest FROM chart_versions WHERE family = ?')
          .get(ancestor.family).latest + 1 : 1;
        const artifact = putFile(projectId, `${title || '科研图表'} v${version}.chart.json`, 'chart', JSON.stringify(chart));
        const family = ancestor?.family ?? artifact.id;
        db.prepare('INSERT INTO chart_versions VALUES (?, ?, ?, ?)').run(artifact.id, family, version, parent);
        return { ...artifact, family, version, parent };
      });
    },
    chartHistory(projectId, id) {
      if (!file(projectId, id)) return [];
      const version = chartVersion(id);
      if (!version) return [{ id, version: 1 }];
      return db.prepare(`
        SELECT f.id, f.name, f.created, v.version FROM chart_versions v JOIN files f ON f.id = v.file
        LEFT JOIN file_trash t ON t.file = v.file
        WHERE v.family = ? AND f.project = ? AND t.file IS NULL ORDER BY v.version DESC
      `).all(version.family, projectId);
    },
    usage(projectId) {
      return {
        month: monthStart().slice(0, 7), limit: monthlyLimit(projectId), totals: usageFor(projectId),
        recent: db.prepare(`
          SELECT u.model, u.created, u.input_tokens, u.output_tokens, u.cached_tokens, u.run FROM usage u
          JOIN runs r ON u.run = r.id WHERE r.project = ? ORDER BY u.id DESC LIMIT 120
        `).all(projectId),
      };
    },
    updateLimit(id, limit) {
      if (limit !== null && (!Number.isSafeInteger(limit) || limit < 0 || limit > 1_000_000)) {
        throw new Error('用量上限应为 0 至 1,000,000 次请求，或留空。');
      }
      if (limit === null) db.prepare('DELETE FROM project_limits WHERE project = ?').run(id);
      else db.prepare('INSERT INTO project_limits VALUES (?, ?) ON CONFLICT (project) DO UPDATE SET monthly_calls = excluded.monthly_calls')
        .run(id, limit);
    },
    reserveUsage(projectId, run, model) {
      return transaction(() => {
        const limit = monthlyLimit(projectId);
        if (limit !== null && usageFor(projectId).calls >= limit) throw new Error('项目本月模型请求额度已用完。');
        return db.prepare('INSERT INTO usage (run, model, created) VALUES (?, ?, ?)').run(run, model, now()).lastInsertRowid;
      });
    },
    recordUsage(id, usage) {
      const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
      db.prepare('UPDATE usage SET input_tokens = ?, output_tokens = ?, cached_tokens = ? WHERE id = ?').run(
        count(usage.prompt_tokens ?? usage.input_tokens), count(usage.completion_tokens ?? usage.output_tokens),
        count(usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens), id,
      );
    },
    createProject(name, user) {
      return transaction(() => {
        const id = randomUUID();
        db.prepare('INSERT INTO projects VALUES (?, ?, ?)').run(id, requireText(name, '项目名称', 80), now());
        identity.ownProject(user, id);
        return project(id);
      });
    },
    renameProject(id, name) {
      db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(requireText(name, '项目名称', 80), id);
      return project(id);
    },
    putPaper(projectId, input) {
      const paper = normalizePaper(input);
      const subscriptionRecord = paper.wosId || paper.embaseId || paper.embaseAccession;
      const save = () => {
        if (subscriptionRecord) {
          const existing = db.prepare('SELECT metadata FROM papers WHERE project = ? AND doi = ?').get(projectId, paper.id);
          if (existing) {
            const previous = JSON.parse(existing.metadata);
            for (const field of ['pmid', 'pmcid', 'arxivId', 'nctId', 'citationKey', 'url', 'wosId', 'embaseId', 'embaseAccession']) {
              if (previous[field] && !paper[field]) paper[field] = previous[field];
            }
            if (previous.abstract) paper.abstract = previous.abstract;
            if (previous.citation) paper.citation = { ...paper.citation, ...previous.citation };
            paper.source = [...new Set([previous.source, paper.source].filter(Boolean).flatMap(value => value.split(' · ')))]
              .join(' · ').slice(0, 80);
          }
        }
        db.prepare(`
          INSERT INTO papers VALUES (?, ?, ?, ?) ON CONFLICT (project, doi) DO UPDATE SET metadata = excluded.metadata
        `).run(projectId, paper.id, JSON.stringify(paper), now());
        return paper;
      };
      return subscriptionRecord ? transaction(save) : save();
    },
    importPapers(projectId, records) {
      const add = db.prepare('INSERT INTO papers VALUES (?, ?, ?, ?) ON CONFLICT (project, doi) DO NOTHING');
      return transaction(() => {
        let added = 0;
        for (const paper of records) added += add.run(projectId, paper.id, JSON.stringify(paper), now()).changes;
        return { added, duplicates: records.length - added };
      });
    },
    removePaper: (projectId, doi) => db.prepare('DELETE FROM papers WHERE project = ? AND doi = ?').run(projectId, doi),
    renameFile(projectId, fileId, { name, folder }) {
      const source = file(projectId, fileId);
      if (!source) return null;
      const newName = name === undefined ? source.name : fileName(name);
      if (source.name.split('.').at(-1).toLowerCase() !== newName.split('.').at(-1).toLowerCase()) {
        throw new Error('重命名时请保留原文件扩展名。');
      }
      return transaction(() => {
        const place = folder === undefined ? source.folder : ensureFolder(projectId, folder);
        if (comparedText.test(source.name)) textFamily(projectId, source);
        db.prepare('UPDATE files SET name = ? WHERE project = ? AND id = ?').run(newName, projectId, fileId);
        db.prepare('INSERT INTO file_locations VALUES (?, ?) ON CONFLICT(file) DO UPDATE SET folder = excluded.folder')
          .run(fileId, place);
        return { id: fileId, name: newName, folder: place };
      });
    },
    trashFile(projectId, fileId, restore = false) {
      if (restore) {
        return Boolean(db.prepare('DELETE FROM file_trash WHERE file = (SELECT id FROM files WHERE project = ? AND id = ?)')
          .run(projectId, fileId).changes);
      }
      return Boolean(db.prepare('INSERT OR IGNORE INTO file_trash SELECT id, ? FROM files WHERE project = ? AND id = ?')
        .run(now(), projectId, fileId).changes);
    },
    putSkill(projectId, skillId, input) {
      const name = requireText(input.name, '技能名', 80);
      const instructions = requireText(input.instructions, '技能说明', 30_000);
      const id = skillId || randomUUID();
      if (skillId && !db.prepare('SELECT id FROM skills WHERE project = ? AND id = ?').get(projectId, skillId)) return null;
      db.prepare(`
        INSERT INTO skills VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, instructions = excluded.instructions, updated = excluded.updated
      `).run(id, projectId, name, instructions, now());
      return { id, name, instructions };
    },
    removeSkill(projectId, skillId) {
      return Boolean(db.prepare('DELETE FROM skills WHERE project = ? AND id = ?').run(projectId, skillId).changes);
    },
    skillCatalog(projectId) {
      const installed = new Map(db.prepare('SELECT item, skill FROM catalog_skill_installs WHERE project = ?')
        .all(projectId).map(({ item, skill }) => [item, skill]));
      return skillCatalog.map(item => ({ ...item, installed: installed.get(item.id) ?? null }));
    },
    installCatalogSkill(projectId, id) {
      const item = skillCatalog.find(entry => entry.id === id);
      if (!item) return null;
      return transaction(() => {
        const existing = db.prepare(`SELECT id, name, instructions FROM skills WHERE project = ? AND id =
          (SELECT skill FROM catalog_skill_installs WHERE project = ? AND item = ?)`).get(projectId, projectId, id);
        if (existing) return { ...existing, installed: false };
        const skill = { id: randomUUID(), name: item.name, instructions: item.instructions };
        db.prepare('INSERT INTO skills VALUES (?, ?, ?, ?, ?)').run(skill.id, projectId, skill.name, skill.instructions, now());
        db.prepare('INSERT INTO catalog_skill_installs VALUES (?, ?, ?)').run(projectId, id, skill.id);
        return { ...skill, installed: true };
      });
    },
    readRun: fullRun,
    referencedFiles(projectId, ids) {
      if (!Array.isArray(ids) || ids.length > 8 || ids.some(id => typeof id !== 'string')) {
        throw new Error('每项研究最多引用八个项目文件。');
      }
      const find = db.prepare(`
        ${fileSummary} FROM files f LEFT JOIN file_trash t ON f.id = t.file LEFT JOIN file_locations l ON l.file = f.id
        WHERE f.project = ? AND f.id = ? AND t.file IS NULL
      `);
      return [...new Set(ids)].map(id => {
        const file = find.get(projectId, id);
        if (!file) throw new Error('只能引用当前项目可用的文件。');
        return file;
      });
    },
    referencedDirectories(projectId, paths) {
      if (!Array.isArray(paths) || paths.length > 8 || paths.some(path => typeof path !== 'string' || !path)) {
        throw new Error('每项研究最多引用八个有效的项目目录。');
      }
      const known = new Set(folders(projectId));
      return [...new Set(paths)].map(path => {
        if (folderPath(path) !== path || !known.has(path)) throw new Error('只能引用当前项目中的目录。');
        return path;
      });
    },
    listProjectDirectory(projectId, path = '', offset = 0) {
      if (typeof path !== 'string' || folderPath(path) !== path || !Number.isSafeInteger(offset) || offset < 0) {
        throw new Error('目录路径或分页位置无效。');
      }
      const known = folders(projectId);
      if (path && !known.includes(path)) throw new Error('当前项目中找不到该目录。');
      const prefix = path ? path + '/' : '';
      const directories = known.filter(folder => folder.startsWith(prefix) && folder.length > prefix.length &&
        !folder.slice(prefix.length).includes('/')).map(path => ({ path, type: 'directory' }));
      const latest = new Map();
      for (const file of files(projectId)) {
        if (file.folder === path && !latest.has(file.name)) latest.set(file.name, file);
      }
      const entries = [...directories, ...[...latest.values()].map(file => ({ ...file, type: 'file' }))];
      const limit = 35;
      return { path, entries: entries.slice(offset, offset + limit),
        nextOffset: offset + limit < entries.length ? offset + limit : null };
    },
    referenceRuns(projectId, ids) {
      if (!Array.isArray(ids) || ids.length > 3 || ids.some(id => typeof id !== 'string')) {
        throw new Error('每项研究最多引用三个已完成任务。');
      }
      return [...new Set(ids)].map(id => {
        const run = readRun(projectId, id);
        if (run?.status !== 'completed' || !run.answer.trim()) throw new Error('只能引用当前项目已有结果的已完成任务。');
        return { id, title: run.title || run.prompt.slice(0, 90), result: run.answer.slice(0, 8000), excerpt: run.answer.length > 8000 };
      });
    },
    conversation(projectId, parent) {
      const history = [];
      let cursor = parent;
      for (let count = 0; cursor && count < 8; count++) {
        const turn = readRun(projectId, cursor);
        if (!turn) throw new Error('找不到上一个任务。');
        if (['running', 'waiting', 'queued'].includes(turn.status)) throw new Error('请等待上一个任务结束后继续。');
        const additions = researchMessages(turn.id).filter(message => message.status === 'adopted').map(message => message.text).join('\n\n');
        const { attachments = [], directories = [] } = JSON.parse(turn.preferences);
        const documents = attachments.map(({ id, name, folder }) => ({ id, name, folder }));
        const input = [turn.prompt.slice(0, 3000), documents.length && '项目文件\n' + JSON.stringify(documents),
          directories.length && '项目目录\n' + JSON.stringify(directories),
          additions && '后续补充\n' + additions.slice(0, 3000)].filter(Boolean).join('\n\n');
        history.unshift([
          { role: 'user', content: input },
          ...(turn.answer ? [{ role: 'assistant', content: turn.answer.slice(0, 5000) }] : []),
        ]);
        cursor = turn.parent;
      }
      return history.flat();
    },
    updateRun(projectId, id, patch) {
      const title = patch.title === undefined ? null : requireText(patch.title, '任务标题', 120);
      const pinned = typeof patch.pinned === 'boolean' ? Number(patch.pinned) : null;
      const archived = typeof patch.archived === 'boolean' ? Number(patch.archived) : null;
      return transaction(() => {
        const previous = readRun(projectId, id);
        if (!previous) return null;
        db.prepare(`
          INSERT INTO run_options (run, title, pinned, archived) VALUES (?, ?, coalesce(?, 0), coalesce(?, 0))
          ON CONFLICT (run) DO UPDATE SET title = coalesce(excluded.title, run_options.title),
            pinned = coalesce(?, run_options.pinned), archived = coalesce(?, run_options.archived)
        `).run(id, title, pinned, archived, pinned, archived);
        if ((pinned !== null && pinned !== previous.pinned) || (archived !== null && archived !== previous.archived)) {
          db.prepare('DELETE FROM run_positions WHERE run = ?').run(id);
        }
        return readRun(projectId, id);
      });
    },
    reorderRun(projectId, id, target, placement) {
      return transaction(() => {
        const item = readRun(projectId, id);
        const reference = readRun(projectId, target);
        if (!item || !reference) return 'missing';
        if (item.pinned !== reference.pinned || item.archived !== reference.archived) return 'different-group';
        if (id === target) return 'ok';
        const group = db.prepare(`SELECT r.id, p.position ${runListing}
          WHERE r.project = ? AND coalesce(o.pinned, 0) = ? AND coalesce(o.archived, 0) = ? ORDER BY ${runOrder}
        `).all(projectId, item.pinned, item.archived);
        const from = group.findIndex(run => run.id === id);
        const [moved] = group.splice(from, 1);
        const to = group.findIndex(run => run.id === target) + (placement === 'after' ? 1 : 0);
        if (from === to) return 'ok';
        group.splice(to, 0, moved);
        const assign = db.prepare(`INSERT INTO run_positions (run, position) VALUES (?, ?)
          ON CONFLICT (run) DO UPDATE SET position = excluded.position`);
        group.forEach((run, position) => { if (run.position !== position) assign.run(run.id, position); });
        return 'ok';
      });
    },
    startRun(projectId, prompt, model, { parent = null, ...preferences } = {}, plan, queued = false) {
      return transaction(() => {
        const id = randomUUID();
        const timestamp = now();
        db.prepare(`
          INSERT INTO runs (id, project, prompt, model, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(id, projectId, prompt, model, queued ? 'queued' : 'running', timestamp, timestamp);
        db.prepare('INSERT INTO run_options (run, parent, preferences) VALUES (?, ?, ?)')
          .run(id, parent, JSON.stringify(preferences));
        if (plan) db.prepare('INSERT INTO research_checkpoints (run, plan) VALUES (?, ?)').run(id, JSON.stringify(plan));
        if (queued) db.prepare('INSERT INTO events (run, text, created) VALUES (?, ?, ?)')
          .run(id, '任务已排队，执行位置空出后自动开始。', timestamp);
        return id;
      });
    },
    waitingResearch() {
      return db.prepare("SELECT id FROM runs WHERE status IN ('waiting', 'queued') ORDER BY rowid").all().map(row => row.id);
    },
    queuedResearch(projectId) {
      return db.prepare("SELECT count(*) AS total, count(CASE WHEN project = ? THEN 1 END) AS project FROM runs WHERE status = 'queued'").get(projectId);
    },
    researchCheckpoint(id) {
      const row = db.prepare(`
        SELECT r.id, r.project, r.prompt, r.status, r.error, c.plan, c.progress
        FROM runs r JOIN research_checkpoints c ON c.run = r.id WHERE r.id = ?
      `).get(id);
      return row && { ...row, plan: JSON.parse(row.plan), progress: JSON.parse(row.progress) };
    },
    researchMessage,
    researchMessages,
    researchPlan(run) {
      const entry = db.prepare(`SELECT r.project, c.plan FROM research_checkpoints c
        JOIN runs r ON r.id = c.run WHERE c.run = ?`).get(run);
      return entry && { project: entry.project, plan: JSON.parse(entry.plan) };
    },
    rememberResearchHandoff(run, plan) {
      const timestamp = Date.now();
      db.prepare('DELETE FROM research_handoff_windows WHERE expires <= ?').run(timestamp);
      db.prepare('INSERT INTO research_handoff_windows VALUES (?, ?, ?)').run(run, JSON.stringify(plan), timestamp + 120_000);
    },
    researchHandoff(run) {
      const entry = db.prepare('SELECT plan FROM research_handoff_windows WHERE run = ? AND expires > ?').get(run, Date.now());
      return entry && JSON.parse(entry.plan);
    },
    closeResearchHandoff(run) {
      db.prepare('DELETE FROM research_handoff_windows WHERE run = ?').run(run);
    },
    linkResearchMessages(run, messages, followup) {
      const mark = db.prepare("UPDATE research_messages SET status = 'forwarded' WHERE run = ? AND id = ? AND status IN ('queued', 'discarded')");
      const link = db.prepare('INSERT INTO research_message_followups VALUES (?, ?, ?)');
      for (const message of messages) {
        if (mark.run(run, message.id).changes !== 1) throw new Error('无法交接该补充消息。');
        link.run(run, message.id, followup);
      }
    },
    researchMessageOwner(run) {
      return db.prepare(`SELECT json_extract(plan, '$.kind') AS kind, json_extract(plan, '$.messageOwner') AS author,
        json_type(plan, '$.messageOwner') AS bound FROM research_checkpoints WHERE run = ?`).get(run);
    },
    queueResearchMessage(run, id, author, text) {
      if (db.prepare('SELECT count(*) AS total FROM research_messages WHERE run = ?').get(run).total >= 20) return null;
      db.prepare("INSERT INTO research_messages (run, id, author, text, status, created) VALUES (?, ?, ?, ?, 'queued', ?)")
        .run(run, id, author, text, now());
      return researchMessage(run, id);
    },
    cancelResearchMessage(run, id) {
      db.prepare("UPDATE research_messages SET status = 'canceled' WHERE run = ? AND id = ? AND status = 'queued'").run(run, id);
      return researchMessage(run, id);
    },
    adoptResearchMessages(run, canAdopt) {
      const update = db.prepare("UPDATE research_messages SET status = ? WHERE run = ? AND id = ? AND status = 'queued'");
      return researchMessages(run).filter(message => {
        if (message.status !== 'queued') return false;
        const allowed = canAdopt(message.author);
        update.run(allowed ? 'adopted' : 'discarded', run, message.id);
        return allowed;
      });
    },
    saveResearchProgress(id, progress) {
      db.prepare('UPDATE research_checkpoints SET progress = ? WHERE run = ?').run(JSON.stringify(progress), id);
    },
    researchFullText,
    saveResearchFullText(run, pmcid, { sourceUrl, text }) {
      if (typeof text !== 'string' || !text.trim()) throw new Error('该记录没有可读取的开放全文。');
      const size = Buffer.byteLength(text);
      if (size > FILE_LIMIT) throw new Error('全文超过项目文件大小限制。');
      return transaction(() => {
        const existing = researchFullText(run, pmcid);
        if (existing) return existing;
        const total = db.prepare('SELECT coalesce(sum(size), 0) AS bytes FROM research_full_texts WHERE run = ?').get(run).bytes;
        if (total + size > 2 * FILE_LIMIT) throw new Error('本任务的开放全文快照已达到大小限制。');
        const version = createHash('sha256').update(text).digest('hex');
        db.prepare('INSERT INTO research_full_texts VALUES (?, ?, ?, ?, ?, ?)').run(run, pmcid, sourceUrl, version, text, size);
        return { sourceUrl, version, text };
      });
    },
    queueComputeCleanup(run, host, { container, engine }, dueAt = 0) {
      db.prepare('INSERT OR IGNORE INTO compute_cleanup (run, host, container, engine, due_at) VALUES (?, ?, ?, ?, ?)')
        .run(run, host, container ?? null, engine ?? null, dueAt);
    },
    computeCleanup() {
      return db.prepare('SELECT run, host, container, engine FROM compute_cleanup WHERE due_at <= ? ORDER BY due_at, rowid LIMIT 5')
        .all(Date.now());
    },
    deferComputeCleanup(run) {
      db.prepare('UPDATE compute_cleanup SET due_at = ? WHERE run = ?').run(Date.now() + 60_000, run);
    },
    finishComputeCleanup(run) {
      db.prepare('DELETE FROM compute_cleanup WHERE run = ?').run(run);
    },
    rememberNotebookKernel(id, host, engine, container) {
      db.prepare(`INSERT INTO notebook_kernel_leases (id, host, engine, container, created) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET container = excluded.container`).run(id, host, engine, container ?? null, Date.now());
    },
    recoverNotebookKernels() {
      db.prepare('UPDATE notebook_kernel_leases SET due_at = CASE WHEN container IS NULL THEN max(created + 60_000, ?) ELSE ? END WHERE due_at IS NULL')
        .run(Date.now(), Date.now());
    },
    deferNotebookKernel(id, delay) {
      db.prepare('UPDATE notebook_kernel_leases SET due_at = ? WHERE id = ?').run(Date.now() + delay, id);
    },
    notebookKernelCleanup() {
      return db.prepare('SELECT id, host, engine, container FROM notebook_kernel_leases WHERE due_at <= ? ORDER BY due_at LIMIT 5')
        .all(Date.now());
    },
    finishNotebookKernel(id) {
      db.prepare('DELETE FROM notebook_kernel_leases WHERE id = ?').run(id);
    },
    waitForResearch(id, error) {
      return db.prepare("UPDATE runs SET status = 'waiting', error = ?, updated = ? WHERE id = ? AND status IN ('running', 'waiting', 'queued') AND error <> ?")
        .run(error, now(), id, error);
    },
    startWaitingResearch(id) {
      return Boolean(db.prepare("UPDATE runs SET status = 'running', error = '', updated = ? WHERE id = ? AND status IN ('waiting', 'queued')")
        .run(now(), id).changes);
    },
    log(id, message, detail) {
      if (detail === undefined) return db.prepare('INSERT INTO events (run, text, created) VALUES (?, ?, ?)').run(id, message, now());
      return transaction(() => {
        const event = db.prepare('INSERT INTO events (run, text, created) VALUES (?, ?, ?)').run(id, message, now());
        db.prepare('INSERT INTO event_details VALUES (?, ?)').run(event.lastInsertRowid, JSON.stringify(detail));
        return event;
      });
    },
    updateAnswer: (id, answer) => db.prepare("UPDATE runs SET answer = ?, updated = ? WHERE id = ? AND status = 'running'")
      .run(answer, now(), id),
    finish: (id, status, answer = null, error = '') => transaction(() => {
      const changed = db.prepare(
        "UPDATE runs SET status = ?, answer = coalesce(?, answer), error = ?, updated = ? WHERE id = ? AND status IN ('running', 'waiting', 'queued')",
      ).run(status, answer, error, now(), id);
      if (changed.changes) {
        db.prepare('DELETE FROM research_checkpoints WHERE run = ?').run(id);
        db.prepare("UPDATE research_messages SET status = 'discarded' WHERE run = ? AND status = 'queued'").run(id);
      }
      return changed;
    }),
  };
}
