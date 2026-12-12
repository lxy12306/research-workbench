import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest('hex');
const challengeWindow = 60_000;
const pairingWindow = 300_000;
const invalidPairing = () => new Error('设备配对码无效或已失效。');
const invalidDevice = () => new Error('桌面设备认证无效。');

function deviceKey(encoded) {
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9_-]{59}$/.test(encoded)) throw invalidDevice();
  const bytes = Buffer.from(encoded, 'base64url');
  let key;
  try { key = createPublicKey({ key: bytes, format: 'der', type: 'spki' }); }
  catch { throw invalidDevice(); }
  if (key.asymmetricKeyType !== 'ed25519' || bytes.toString('base64url') !== encoded) throw invalidDevice();
  return bytes;
}

export function deviceProofMessage(origin, id, nonce) {
  return Buffer.from(JSON.stringify(['yanlu-workbench-device-v1', origin, id, nonce]));
}

export function createDesktopDeviceIdentity(db, origin, now = Date.now) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS desktop_pairings (
      digest TEXT PRIMARY KEY, user TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS desktop_devices (
      id TEXT PRIMARY KEY, user TEXT NOT NULL REFERENCES users(id),
      label TEXT NOT NULL, public_key BLOB NOT NULL UNIQUE,
      created INTEGER NOT NULL, active INTEGER, revoked INTEGER
    );
    CREATE INDEX IF NOT EXISTS desktop_devices_user ON desktop_devices(user);
  `);
  const challenges = new Map();
  const usable = id => db.prepare('SELECT id, user, label, public_key FROM desktop_devices WHERE id = ? AND revoked IS NULL').get(id);

  return {
    beginPairing(user) {
      const code = randomBytes(18).toString('base64url');
      const expires = now() + pairingWindow;
      db.prepare('DELETE FROM desktop_pairings WHERE expires <= ?').run(now());
      db.prepare('INSERT INTO desktop_pairings (digest, user, expires) VALUES (?, ?, ?)')
        .run(digest(code), user.id, expires);
      return { code, expires };
    },
    claim(code, name, encoded) {
      if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{24}$/.test(code)) throw invalidPairing();
      if (typeof name !== 'string' || !name.trim() || name.length > 80) throw new Error('桌面设备名称应包含 1 到 80 个字符。');
      const key = deviceKey(encoded);
      db.exec('BEGIN IMMEDIATE');
      try {
        const owner = db.prepare('DELETE FROM desktop_pairings WHERE digest = ? AND expires > ? RETURNING user')
          .get(digest(code), now());
        if (!owner) throw invalidPairing();
        const id = randomUUID();
        db.prepare('INSERT INTO desktop_devices (id, user, label, public_key, created) VALUES (?, ?, ?, ?, ?)')
          .run(id, owner.user, name.trim(), key, now());
        db.exec('COMMIT');
        return { id, label: name.trim() };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    challenge(id) {
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || !usable(id)) throw invalidDevice();
      const current = now();
      let pending = 0;
      for (const [nonce, challenge] of challenges) {
        if (challenge.expires <= current) challenges.delete(nonce);
        else if (challenge.id === id) pending++;
      }
      if (challenges.size >= 512 || pending >= 4) throw invalidDevice();
      const nonce = randomBytes(24).toString('base64url');
      const expires = current + challengeWindow;
      challenges.set(nonce, { id, expires });
      return { nonce, expires };
    },
    verify(id, nonce, encodedSignature) {
      const challenge = challenges.get(nonce);
      if (!challenge || challenge.id !== id || challenge.expires <= now()) throw invalidDevice();
      challenges.delete(nonce);
      const record = usable(id);
      if (!record || typeof encodedSignature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(encodedSignature)) throw invalidDevice();
      const publicKey = createPublicKey({ key: record.public_key, format: 'der', type: 'spki' });
      if (!verify(null, deviceProofMessage(origin, id, nonce), publicKey, Buffer.from(encodedSignature, 'base64url'))) throw invalidDevice();
      const active = now();
      if (!db.prepare('UPDATE desktop_devices SET active = ? WHERE id = ? AND revoked IS NULL').run(active, id).changes) throw invalidDevice();
      return { id, user: record.user, label: record.label };
    },
    discardChallenge(id, nonce) {
      if (challenges.get(nonce)?.id === id) challenges.delete(nonce);
    },
    touch(id) {
      return db.prepare('UPDATE desktop_devices SET active = ? WHERE id = ? AND revoked IS NULL')
        .run(now(), id).changes === 1;
    },
    owns(user, id) {
      return Boolean(db.prepare('SELECT 1 FROM desktop_devices WHERE user = ? AND id = ? AND revoked IS NULL').get(user.id, id));
    },
    list(user) {
      return db.prepare('SELECT id, label, created, active, revoked FROM desktop_devices WHERE user = ? ORDER BY created DESC, id').all(user.id);
    },
    revoke(user, id) {
      const updated = db.prepare('UPDATE desktop_devices SET revoked = ? WHERE id = ? AND user = ? AND revoked IS NULL')
        .run(now(), id, user.id).changes;
      if (updated) for (const [nonce, challenge] of challenges) if (challenge.id === id) challenges.delete(nonce);
      return updated === 1;
    },
  };
}
