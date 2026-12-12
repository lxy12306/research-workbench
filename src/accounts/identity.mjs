import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { requireText } from '../shared/validation.mjs';
import { createPasskeys } from './passkeys.mjs';
import { createDesktopDeviceIdentity } from '../desktop/desktop-device-identity.mjs';

const day = 86_400_000;
const hash = value => createHash('sha256').update(value).digest('hex');
const sessionName = 'yanlu_session';
export const roles = Object.freeze({ viewer: 1, editor: 2, owner: 3 });

function username(value) {
  const input = requireText(value, '用户名', 48).toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{1,47}$/.test(input)) throw new Error('用户名须包含 2 至 48 个字母、数字、点、下划线或连字符。');
  return input;
}

function passwordHash(password, salt = randomBytes(16).toString('hex')) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 180) {
    throw new Error('密码长度须为 12 至 180 个字符。');
  }
  return salt + ':' + scryptSync(password, salt, 64).toString('hex');
}

function samePassword(password, saved) {
  const [salt, digest] = saved.split(':');
  const candidate = passwordHash(password, salt).split(':')[1];
  return timingSafeEqual(Buffer.from(digest, 'hex'), Buffer.from(candidate, 'hex'));
}

function describeDevice(req) {
  const agent = req.headers['user-agent']?.slice(0, 512) ?? '';
  const browser = /Edg(?:A|iOS)?\//.test(agent) ? 'Edge'
    : /(?:OPR|OPiOS)\//.test(agent) ? 'Opera'
    : /(?:Firefox|FxiOS)\//.test(agent) ? 'Firefox'
    : /(?:Chrome|CriOS)\//.test(agent) ? 'Chrome'
    : /Safari\//.test(agent) ? 'Safari' : '未知浏览器';
  const platform = /Android/.test(agent) ? 'Android' : /iPhone|iPad|iPod/.test(agent) ? 'iOS'
    : /Windows/.test(agent) ? 'Windows' : /Macintosh|Mac OS/.test(agent) ? 'macOS'
    : /Linux/.test(agent) ? 'Linux' : '未知系统';
  return { browser, platform };
}

export function createIdentity(db, env) {
  const enabled = env.YANLU_HOSTED === '1';
  const origin = env.YANLU_ORIGIN ? new URL(env.YANLU_ORIGIN) : null;
  if (origin && (
    origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
    (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(origin.hostname)))
  )) {
    throw new Error('自托管站点须配置合法的 HTTPS Origin，本机联调可以用 HTTP。');
  }
  if (origin && !enabled) throw new Error('配置站点域名时须开启自托管认证。');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password TEXT NOT NULL, admin INTEGER NOT NULL DEFAULT 0,
      created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY, user TEXT NOT NULL REFERENCES users(id), expiry INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS session_devices (
      token TEXT PRIMARY KEY REFERENCES sessions(token) ON DELETE CASCADE,
      id TEXT NOT NULL UNIQUE, browser TEXT NOT NULL, platform TEXT NOT NULL, method TEXT NOT NULL,
      issued INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user_expiry ON sessions(user, expiry);
    CREATE TABLE IF NOT EXISTS memberships (
      project TEXT NOT NULL REFERENCES projects(id), user TEXT NOT NULL REFERENCES users(id),
      role TEXT NOT NULL CHECK(role IN ('viewer','editor','owner')), PRIMARY KEY(project, user)
    );
    CREATE TABLE IF NOT EXISTS shares (
      run TEXT PRIMARY KEY REFERENCES runs(id), digest TEXT UNIQUE NOT NULL, payload TEXT NOT NULL, created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS project_invitations (
      id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, project TEXT NOT NULL REFERENCES projects(id),
      invitee TEXT NOT NULL REFERENCES users(id), role TEXT NOT NULL CHECK(role IN ('viewer','editor')),
      expires INTEGER NOT NULL, redeemed INTEGER, revoked INTEGER
    );
    CREATE TABLE IF NOT EXISTS project_signup_invitations (
      id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, project TEXT NOT NULL REFERENCES projects(id),
      username TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('viewer','editor')),
      expires INTEGER NOT NULL, redeemed INTEGER, revoked INTEGER
    );
    CREATE TABLE IF NOT EXISTS tickets (
      id TEXT PRIMARY KEY, reporter TEXT NOT NULL REFERENCES users(id), title TEXT NOT NULL,
      status TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ticket_posts (
      seq INTEGER PRIMARY KEY, ticket TEXT NOT NULL REFERENCES tickets(id), author TEXT NOT NULL REFERENCES users(id),
      text TEXT NOT NULL, created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notices (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, text TEXT NOT NULL, created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit_events (
      seq INTEGER PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, path TEXT NOT NULL,
      status INTEGER NOT NULL, created TEXT NOT NULL
    );
  `);
  const attempts = new Map();
  const dummy = enabled ? passwordHash(randomBytes(28).toString('hex')) : null;
  const hasAccounts = Boolean(db.prepare('SELECT id FROM users LIMIT 1').get());
  if (hasAccounts && !enabled) throw new Error('此数据库包含自托管账号，需在自托管认证模式下打开。');

  function createUser(input, admin = false) {
    const id = randomUUID();
    const name = username(input.username);
    const password = passwordHash(input.password);
    if (db.prepare('SELECT id FROM users WHERE username = ?').get(name)) throw new Error('该用户名已存在。');
    db.prepare('INSERT INTO users (id, username, password, admin) VALUES (?, ?, ?, ?)').run(id, name, password, Number(admin));
    return { id, username: name, admin: Number(admin) };
  }

  if (enabled && !hasAccounts) {
    if (!env.YANLU_ADMIN_USER || !env.YANLU_ADMIN_PASSWORD) throw new Error('首次启动自托管模式时请提供初始管理员账号。');
    db.exec('BEGIN IMMEDIATE');
    try {
      const admin = createUser({ username: env.YANLU_ADMIN_USER, password: env.YANLU_ADMIN_PASSWORD }, true);
      db.prepare("INSERT INTO memberships SELECT id, ?, 'owner' FROM projects").run(admin.id);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  if (enabled) {
    const now = Date.now();
    db.prepare('DELETE FROM sessions WHERE expiry <= ?').run(now);
    db.prepare(`
      INSERT INTO session_devices (token, id, browser, platform, method, issued)
      SELECT s.token, lower(hex(randomblob(16))), '未知浏览器', '未知系统', 'legacy', s.expiry - ?
      FROM sessions s LEFT JOIN session_devices d ON d.token = s.token
      WHERE d.token IS NULL
    `).run(7 * day);
  }

  const passkeys = enabled ? createPasskeys(db, origin) : null;
  const desktopDevices = enabled && origin ? createDesktopDeviceIdentity(db, origin.origin) : null;

  function sessionToken(req) {
    const token = (req.headers.cookie ?? '').match(/(?:^|;\s*)yanlu_session=([a-f0-9]{64})(?:;|$)/)?.[1];
    return token && hash(token);
  }

  function issueSession(row, req, res, method, credential) {
    const created = Date.now();
    const token = randomBytes(32).toString('hex');
    const digest = hash(token);
    const { browser, platform } = describeDevice(req);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM sessions WHERE expiry <= ?').run(created);
      db.prepare('INSERT INTO sessions (token, user, expiry) VALUES (?, ?, ?)').run(digest, row.id, created + 7 * day);
      db.prepare('INSERT INTO session_devices (token, id, browser, platform, method, issued) VALUES (?, ?, ?, ?, ?, ?)')
        .run(digest, randomUUID(), browser, platform, method, created);
      if (credential) passkeys.linkSession(digest, credential, row.id);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    res.appendHeader('Set-Cookie', `${sessionName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${origin?.protocol === 'https:' ? '; Secure' : ''}`);
    return { id: row.id, username: row.username, admin: row.admin };
  }

  const ticket = (user, id) => db.prepare(`
    SELECT t.*, u.username AS author FROM tickets t JOIN users u ON t.reporter = u.id
    WHERE t.id = ? AND (t.reporter = ? OR ?)
  `).get(id, user.id, user.admin);
  const pendingInvitation = (user, token) => typeof token === 'string' && /^[a-f0-9]{48}$/.test(token) ?
    db.prepare(`SELECT i.id, i.project, i.role, i.expires, p.name FROM project_invitations i
      JOIN projects p ON p.id = i.project
      WHERE i.digest = ? AND i.invitee = ? AND i.expires > ? AND i.redeemed IS NULL AND i.revoked IS NULL
      AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.project = i.project AND m.user = i.invitee)
    `).get(hash(token), user.id, Date.now()) : null;

  function revokeTargetInvitations(project, invitee, now) {
    db.prepare('UPDATE project_invitations SET revoked = ? WHERE project = ? AND invitee = ? AND redeemed IS NULL AND revoked IS NULL')
      .run(now, project, invitee);
  }

  function pendingSignup(token) {
    if (typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token)) return null;
    return db.prepare(`SELECT i.id, i.project, i.username, i.role, i.expires, p.name FROM project_signup_invitations i
      JOIN projects p ON p.id = i.project WHERE i.digest = ? AND i.expires > ?
      AND i.redeemed IS NULL AND i.revoked IS NULL AND NOT EXISTS (SELECT 1 FROM users u WHERE u.username = i.username)
    `).get(hash(token), Date.now());
  }


  function passwordAccount(input, req) {
    const ip = req.socket.remoteAddress ?? 'local';
    const now = Date.now();
    const attempt = attempts.get(ip);
    if (attempt?.until > now && attempt.count >= 12) throw new Error('尝试次数过多，请稍后重试。');
    const name = username(input.username);
    const row = db.prepare('SELECT id, username, admin, password FROM users WHERE username = ?').get(name);
    if (!samePassword(input.password, row?.password ?? dummy) || !row) {
      attempts.set(ip, { count: attempt?.until > now ? attempt.count + 1 : 1, until: now + 60_000 });
      throw new Error('用户名或密码错误。');
    }
    attempts.delete(ip);
    return row;
  }
  return {
    enabled, origin, passkeys, desktopDevices,
    sessionKey: sessionToken,
    createUser,
    users: () => db.prepare('SELECT id, username, admin, created FROM users ORDER BY username').all(),
    account(req) {
      if (!enabled) return { id: null, username: '本机用户', admin: 1 };
      const lookup = sessionToken(req);
      return lookup ? db.prepare(`
        SELECT u.id, u.username, u.admin FROM users u JOIN sessions s ON u.id = s.user WHERE s.token = ? AND s.expiry > ?
      `).get(lookup, Date.now()) ?? null : null;
    },
    login(input, req, res) {
      return issueSession(passwordAccount(input, req), req, res, 'password');
    },
    verifyPassword(user, req, password) {
      const row = passwordAccount({ username: user.username, password }, req);
      if (user.id !== row.id || !db.prepare('SELECT 1 FROM sessions WHERE user = ? AND token = ? AND expiry > ?')
        .get(user.id, sessionToken(req), Date.now())) throw new Error('当前登录会话已失效。');
    },
    async loginFromPasskey(req, res, response) {
      const row = await passkeys.finishLogin(req, res, response);
      return issueSession(row, req, res, 'passkey', row.credential);
    },
    loginFromProvider(accountName, req, res) {
      const row = db.prepare('SELECT id, username, admin FROM users WHERE username = ?').get(username(accountName));
      return row ? issueSession(row, req, res, 'oidc') : null;
    },
    logout(req, res) {
      const token = sessionToken(req);
      if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
      res.setHeader('Set-Cookie', `${sessionName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${origin?.protocol === 'https:' ? '; Secure' : ''}`);
      return token;
    },
    devices(user, req, offset) {
      const now = Date.now();
      const total = db.prepare('SELECT count(*) AS total FROM sessions WHERE user = ? AND expiry > ?').get(user.id, now).total;
      const items = db.prepare(`
        SELECT d.id, d.browser, d.platform, d.method, d.issued, s.expiry, d.token = ? AS current
        FROM session_devices d JOIN sessions s ON d.token = s.token
        WHERE s.user = ? AND s.expiry > ? ORDER BY current DESC, d.issued DESC, d.id LIMIT 30 OFFSET ?
      `).all(sessionToken(req), user.id, now, offset);
      return { total, items: items.map(item => ({ ...item, current: Boolean(item.current) })) };
    },
    revokeDevice(user, req, id) {
      return db.prepare(`
        DELETE FROM sessions WHERE user = ? AND expiry > ? AND token <> ?
        AND token = (SELECT token FROM session_devices WHERE id = ?) RETURNING token
      `).get(user.id, Date.now(), sessionToken(req), id)?.token;
    },
    projectRole(user, id) {
      if (!enabled) return 'owner';
      return db.prepare('SELECT role FROM memberships WHERE project = ? AND user = ?').get(id, user.id)?.role;
    },
    projects(user) {
      if (!enabled) return db.prepare('SELECT * FROM projects ORDER BY rowid').all();
      return db.prepare(`
        SELECT p.*, m.role FROM projects p JOIN memberships m ON p.id = m.project WHERE m.user = ? ORDER BY p.rowid
      `).all(user.id);
    },
    members: project => db.prepare(`
      SELECT u.id, u.username, m.role FROM memberships m JOIN users u ON u.id = m.user WHERE m.project = ?
      ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END, u.username
    `).all(project),
    ownProject(user, project) {
      if (enabled) db.prepare("INSERT INTO memberships VALUES (?, ?, 'owner')").run(project, user.id);
    },
    setMember(project, name, role) {
      if (!['editor', 'viewer'].includes(role)) throw new Error('成员角色须为编辑者或查看者。');
      const target = db.prepare('SELECT id, username FROM users WHERE username = ?').get(username(name));
      if (!target) throw new Error('该用户名尚未注册。');
      if (db.prepare("SELECT user FROM memberships WHERE project = ? AND user = ? AND role = 'owner'").get(project, target.id)) {
        throw new Error('项目所有者的权限不可通过成员设置修改。');
      }
      db.prepare('INSERT INTO memberships VALUES (?, ?, ?) ON CONFLICT(project, user) DO UPDATE SET role = excluded.role')
        .run(project, target.id, role);
      revokeTargetInvitations(project, target.id, Date.now());
      return { ...target, role };
    },
    removeMember(project, userId) {
      return Boolean(db.prepare("DELETE FROM memberships WHERE project = ? AND user = ? AND role != 'owner'")
        .run(project, userId).changes);
    },
    invitations(project) {
      return db.prepare(`SELECT i.id, u.username, i.role, i.expires, i.redeemed, i.revoked
        FROM project_invitations i JOIN users u ON i.invitee = u.id
        WHERE i.project = ? ORDER BY i.rowid DESC LIMIT 100`).all(project);
    },
    createInvitation(project, input) {
      if (!['editor', 'viewer'].includes(input.role)) throw new Error('邀请角色须为编辑者或查看者。');
      const target = db.prepare('SELECT id, username FROM users WHERE username = ?').get(username(input.username));
      if (!target) throw new Error('该用户名尚未注册。');
      if (db.prepare('SELECT 1 FROM memberships WHERE project = ? AND user = ?').get(project, target.id)) {
        throw new Error('该账号已是项目成员。');
      }
      const id = randomUUID();
      const token = randomBytes(24).toString('hex');
      const now = Date.now();
      const expires = now + day;
      revokeTargetInvitations(project, target.id, now);
      db.prepare('INSERT INTO project_invitations (id, digest, project, invitee, role, expires) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, hash(token), project, target.id, input.role, expires);
      return { id, token, username: target.username, role: input.role, expires };
    },
    revokeInvitation(project, id) {
      const now = Date.now();
      return Boolean(db.prepare(`UPDATE project_invitations SET revoked = ?
        WHERE project = ? AND id = ? AND redeemed IS NULL AND revoked IS NULL AND expires > ?`).run(now, project, id, now).changes);
    },
    previewInvitation(user, token) {
      const invitation = pendingInvitation(user, token);
      return invitation ? { name: invitation.name, role: invitation.role, expires: invitation.expires } : null;
    },
    acceptInvitation(user, token) {
      const invitation = pendingInvitation(user, token);
      if (!invitation) return null;
      db.prepare('INSERT INTO memberships VALUES (?, ?, ?)').run(invitation.project, user.id, invitation.role);
      db.prepare('UPDATE project_invitations SET redeemed = ? WHERE id = ?').run(Date.now(), invitation.id);
      return { project: invitation.project, name: invitation.name, role: invitation.role };
    },
    signupInvitations(project) {
      return db.prepare(`SELECT i.id, i.username, i.role, i.expires, i.redeemed, i.revoked,
        EXISTS (SELECT 1 FROM users u WHERE u.username = i.username) AS unavailable
        FROM project_signup_invitations i WHERE i.project = ? ORDER BY i.rowid DESC`).all(project);
    },
    createSignupInvitation(project, input) {
      if (!['viewer', 'editor'].includes(input?.role)) throw new Error('成员角色须为编辑者或查看者。');
      const name = username(input.username);
      if (db.prepare('SELECT id FROM users WHERE username = ?').get(name)) throw new Error('该用户名已注册，可以生成项目邀请。');
      const id = randomUUID();
      const token = randomBytes(24).toString('hex');
      const now = Date.now();
      const expires = now + day;
      db.prepare(`UPDATE project_signup_invitations SET revoked = ?
        WHERE project = ? AND username = ? AND redeemed IS NULL AND revoked IS NULL`).run(now, project, name);
      db.prepare('INSERT INTO project_signup_invitations (id, digest, project, username, role, expires) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, hash(token), project, name, input.role, expires);
      return { id, token, username: name, role: input.role, expires };
    },
    revokeSignupInvitation(project, id) {
      const now = Date.now();
      return Boolean(db.prepare(`UPDATE project_signup_invitations SET revoked = ?
        WHERE project = ? AND id = ? AND redeemed IS NULL AND revoked IS NULL AND expires > ?`).run(now, project, id, now).changes);
    },
    previewSignup(token) {
      const invitation = pendingSignup(token);
      if (!invitation) return null;
      return { name: invitation.name, username: invitation.username, role: invitation.role, expires: invitation.expires };
    },
    acceptSignup(token, password) {
      const invitation = pendingSignup(token);
      if (!invitation) return null;
      const account = createUser({ username: invitation.username, password });
      db.prepare('INSERT INTO memberships VALUES (?, ?, ?)').run(invitation.project, account.id, invitation.role);
      db.prepare('UPDATE project_signup_invitations SET redeemed = ? WHERE id = ?').run(Date.now(), invitation.id);
      return account;
    },
    publish(run) {
      const token = randomBytes(24).toString('hex');
      const now = new Date().toISOString();
      const payload = { title: run.title, prompt: run.prompt, answer: run.answer, model: run.model, created: run.created };
      db.prepare(`
        INSERT INTO shares VALUES (?, ?, ?, ?) ON CONFLICT(run) DO UPDATE SET digest = excluded.digest,
          payload = excluded.payload, created = excluded.created
      `).run(run.id, hash(token), JSON.stringify(payload), now);
      return token;
    },
    shared(token) {
      if (!/^[a-f0-9]{48}$/.test(token)) return null;
      const row = db.prepare('SELECT payload FROM shares WHERE digest = ?').get(hash(token));
      return row ? JSON.parse(row.payload) : null;
    },
    sharedAt: id => db.prepare('SELECT created FROM shares WHERE run = ?').get(id)?.created ?? null,
    unpublish: id => db.prepare('DELETE FROM shares WHERE run = ?').run(id),
    tickets(user) {
      return db.prepare(`
        SELECT t.*, u.username AS author FROM tickets t JOIN users u ON t.reporter = u.id
        WHERE t.reporter = ? OR ? ORDER BY t.updated DESC LIMIT 100
      `).all(user.id, user.admin);
    },
    ticket(user, id) {
      const issue = ticket(user, id);
      if (!issue) return null;
      const posts = db.prepare(`
        SELECT m.seq, m.text, m.created, u.username AS author FROM ticket_posts m
        JOIN users u ON m.author = u.id WHERE m.ticket = ? ORDER BY m.seq
      `).all(id);
      return { ...issue, posts };
    },
    createTicket(user, input) {
      const title = requireText(input.title, '工单主题', 140);
      const text = requireText(input.text, '工单内容', 10_000);
      const id = randomUUID();
      const now = new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare("INSERT INTO tickets VALUES (?, ?, ?, 'open', ?, ?)").run(id, user.id, title, now, now);
        db.prepare('INSERT INTO ticket_posts (ticket, author, text, created) VALUES (?, ?, ?, ?)').run(id, user.id, text, now);
        db.exec('COMMIT');
        return { id, title, status: 'open' };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    reply(user, id, input) {
      const issue = ticket(user, id);
      if (!issue) return false;
      const status = input.status === undefined ? issue.status : input.status;
      if (!['open', 'resolved'].includes(status)) throw new Error('未识别的工单状态。');
      const text = input.text ? requireText(input.text, '回复', 10_000) : '';
      if (!text && status === issue.status) throw new Error('请填写回复或选择新状态。');
      const now = new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        if (text) db.prepare('INSERT INTO ticket_posts (ticket, author, text, created) VALUES (?, ?, ?, ?)').run(id, user.id, text, now);
        db.prepare('UPDATE tickets SET status = ?, updated = ? WHERE id = ?').run(status, now, id);
        db.exec('COMMIT');
        return true;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    notices: () => db.prepare('SELECT * FROM notices ORDER BY created DESC LIMIT 30').all(),
    createNotice(input) {
      const id = randomUUID();
      const title = requireText(input.title, '公告标题', 120);
      const text = requireText(input.text, '公告内容', 8000);
      db.prepare('INSERT INTO notices VALUES (?, ?, ?, ?)').run(id, title, text, new Date().toISOString());
      return { id, title, text };
    },
    removeNotice: id => Boolean(db.prepare('DELETE FROM notices WHERE id = ?').run(id).changes),
    audit(user, action, path, status) {
      db.prepare('INSERT INTO audit_events (actor, action, path, status, created) VALUES (?, ?, ?, ?, ?)')
        .run(user.username, action, path, status, new Date().toISOString());
    },
    auditEvents: () => db.prepare('SELECT * FROM audit_events ORDER BY seq DESC LIMIT 250').all(),
  };
}
