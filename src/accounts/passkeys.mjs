import { randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';

const duration = 120_000;
const maximumChallenges = 512;
const cookieName = 'yanlu_passkey_flow';

export function createPasskeys(db, origin) {
  if (!origin || isIP(origin.hostname.replace(/^\[|\]$/g, '')) ||
    (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && origin.hostname === 'localhost'))) return null;

  const rpID = origin.hostname;
  const cookieFlags = '; Path=/api/auth/passkeys/login; HttpOnly; SameSite=Strict' +
    (origin.protocol === 'https:' ? '; Secure' : '');
  const flows = new Map();
  db.exec(`
    CREATE TABLE IF NOT EXISTS passkeys (
      credential TEXT PRIMARY KEY, public_id TEXT NOT NULL UNIQUE,
      user TEXT NOT NULL REFERENCES users(id), public_key BLOB NOT NULL,
      counter INTEGER NOT NULL, label TEXT NOT NULL, added INTEGER NOT NULL, used INTEGER
    );
    CREATE INDEX IF NOT EXISTS passkeys_user ON passkeys(user);
    CREATE TABLE IF NOT EXISTS passkey_sessions (
      token TEXT PRIMARY KEY REFERENCES sessions(token) ON DELETE CASCADE,
      credential TEXT NOT NULL REFERENCES passkeys(credential)
    );
    CREATE INDEX IF NOT EXISTS passkey_sessions_credential ON passkey_sessions(credential);
  `);

  function addFlow(kind, challenge, fields = {}) {
    const now = Date.now();
    for (const [id, item] of flows) if (item.expires <= now) flows.delete(id);
    if (flows.size >= maximumChallenges) throw new Error('通行密钥验证暂忙，请稍后重试。');
    const id = randomBytes(24).toString('hex');
    flows.set(id, { kind, expires: now + duration, challenge, ...fields });
    return id;
  }

  function readFlow(id, kind, matches) {
    const flow = typeof id === 'string' && flows.get(id);
    if (!flow || flow.kind !== kind || flow.expires <= Date.now() || !matches(flow)) {
      throw new Error('通行密钥验证已失效，请重新开始。');
    }
    flows.delete(id);
    return flow;
  }

  const allCredentials = user => db.prepare('SELECT credential FROM passkeys WHERE user = ?').all(user);
  const activeSession = (user, key) => db.prepare('SELECT 1 FROM sessions WHERE user = ? AND token = ? AND expiry > ?')
    .get(user.id, key, Date.now());
  const userHandle = id => Buffer.from(id).toString('base64url');
  const invalid = () => new Error('通行密钥验证失败，请使用已登记的通行密钥。');

  return {
    list(user) {
      return db.prepare('SELECT public_id AS id, label, added, used FROM passkeys WHERE user = ? ORDER BY added DESC, public_id')
        .all(user.id);
    },
    async beginRegistration(user, key, label) {
      const credentials = allCredentials(user.id);
      if (credentials.length >= 20) throw new Error('此账号最多可登记 20 个通行密钥。');
      const options = await generateRegistrationOptions({
        rpName: '研录', rpID, userID: Buffer.from(user.id), userName: user.username,
        attestationType: 'none', timeout: duration, excludeCredentials: credentials.map(row => ({ id: row.credential })),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      });
      return { options, flow: addFlow('register', options.challenge, { user: user.id, key, label }) };
    },
    async finishRegistration(user, key, id, response) {
      const flow = readFlow(id, 'register', item => item.user === user.id && item.key === key);
      let result;
      try {
        result = await verifyRegistrationResponse({
          response, expectedChallenge: flow.challenge, expectedOrigin: origin.origin,
          expectedRPID: rpID, requireUserVerification: true,
        });
      } catch { throw invalid(); }
      if (!result.verified || !activeSession(user, key) || allCredentials(user.id).length >= 20) throw invalid();
      const { id: credential, publicKey, counter } = result.registrationInfo.credential;
      const publicId = randomUUID();
      const added = Date.now();
      if (!db.prepare(`INSERT OR IGNORE INTO passkeys
        (credential, public_id, user, public_key, counter, label, added)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(credential, publicId, user.id, publicKey, counter, flow.label, added).changes) {
        throw invalid();
      }
      return { id: publicId, label: flow.label, added, used: null };
    },
    async beginLogin(res) {
      const options = await generateAuthenticationOptions({ rpID, timeout: duration, userVerification: 'required' });
      const flow = addFlow('login', options.challenge);
      res.appendHeader('Set-Cookie', cookieName + '=' + flow + cookieFlags + '; Max-Age=120');
      return { options };
    },
    async finishLogin(req, res, response) {
      const flowId = (req.headers.cookie ?? '').match(/(?:^|;\s*)yanlu_passkey_flow=([a-f0-9]{48})(?:;|$)/)?.[1];
      res.appendHeader('Set-Cookie', cookieName + '=' + cookieFlags + '; Max-Age=0');
      const flow = readFlow(flowId, 'login', () => true);
      const id = response?.id;
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,2048}$/.test(id)) throw invalid();
      const row = db.prepare(`SELECT p.credential, p.public_key, p.counter, u.id, u.username, u.admin
        FROM passkeys p JOIN users u ON u.id = p.user WHERE p.credential = ?`).get(id);
      if (!row || response.response?.userHandle !== userHandle(row.id)) throw invalid();
      let result;
      try {
        result = await verifyAuthenticationResponse({
          response, expectedChallenge: flow.challenge, expectedOrigin: origin.origin, expectedRPID: rpID,
          credential: { id: row.credential, publicKey: row.public_key, counter: row.counter },
          requireUserVerification: true,
        });
      } catch { throw invalid(); }
      if (!result.verified || !db.prepare('UPDATE passkeys SET counter = ?, used = ? WHERE credential = ? AND counter = ?')
        .run(result.authenticationInfo.newCounter, Date.now(), row.credential, row.counter).changes) throw invalid();
      return { id: row.id, username: row.username, admin: row.admin, credential: row.credential };
    },
    linkSession(token, credential, user) {
      if (!db.prepare(`INSERT INTO passkey_sessions (token, credential)
        SELECT ?, credential FROM passkeys WHERE credential = ? AND user = ?`).run(token, credential, user).changes) throw invalid();
    },
    revoke(user, id) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db.prepare('SELECT credential FROM passkeys WHERE public_id = ? AND user = ?').get(id, user.id);
        if (!row) {
          db.exec('COMMIT');
          return null;
        }
        const sessions = db.prepare(`DELETE FROM sessions WHERE user = ? AND token IN
          (SELECT token FROM passkey_sessions WHERE credential = ?) RETURNING token`).all(user.id, row.credential);
        db.prepare('DELETE FROM passkeys WHERE credential = ?').run(row.credential);
        db.exec('COMMIT');
        return sessions.map(item => item.token);
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
