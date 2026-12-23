import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const token = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('hex');
const defaultCart = () => ({ items: {}, restrictions: {}, budget: null, revision: 0 });

export class CommerceError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function createStore(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT UNIQUE, password TEXT, profile TEXT NOT NULL, created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS carts (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS confirmations (
      id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL, expires INTEGER NOT NULL, phase INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS confirmations_owner ON confirmations(user_id);
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created INTEGER NOT NULL, data TEXT NOT NULL, canceled INTEGER
    );
    CREATE INDEX IF NOT EXISTS orders_owner ON orders(user_id, created);
    CREATE TABLE IF NOT EXISTS chats (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, data TEXT NOT NULL
    );
  `);
  const issue = (userId, duration) => {
    const bearer = token();
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(digest(bearer), userId, Date.now() + duration);
    return bearer;
  };
  const dummySalt = randomBytes(16).toString('hex');
  return {
    db,
    transaction(work) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    async signUp(email, password, profile) {
      const id = randomUUID();
      const salt = randomBytes(16).toString('hex');
      const key = await derive(password, salt, 64);
      try {
        return this.transaction(() => {
          db.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?)').run(id, email, salt + ':' + key.toString('hex'), JSON.stringify(profile), Date.now());
          return issue(id, 7 * 86_400_000);
        });
      } catch (error) {
        if (error.errcode === 2067) throw new CommerceError('ACCOUNT_EXISTS', 'This email already has an account.', 409);
        throw error;
      }
    },
    async logIn(email, password) {
      const row = db.prepare('SELECT id, password FROM users WHERE email = ?').get(email);
      const [salt, expected] = row ? row.password.split(':') : [dummySalt, '0'.repeat(128)];
      const actual = await derive(password, salt, 64);
      if (!timingSafeEqual(actual, Buffer.from(expected, 'hex')) || !row) {
        throw new CommerceError('INVALID_LOGIN', 'Email or password is incorrect.', 401);
      }
      return issue(row.id, 7 * 86_400_000);
    },
    evalUser(profile) {
      const id = randomUUID();
      return this.transaction(() => {
        db.prepare('DELETE FROM sessions WHERE expires <= ?').run(Date.now());
        db.prepare('DELETE FROM users WHERE email IS NULL AND created <= ?').run(Date.now() - 86_400_000);
        db.prepare('INSERT INTO users VALUES (?, NULL, NULL, ?, ?)').run(id, JSON.stringify(profile), Date.now());
        return issue(id, 86_400_000);
      });
    },
    user(bearer) {
      if (typeof bearer !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(bearer)) return null;
      const row = db.prepare(`SELECT users.id, users.profile FROM sessions
        JOIN users ON users.id = sessions.user_id WHERE token_hash = ? AND expires > ?`).get(digest(bearer), Date.now());
      return row && { id: row.id, profile: JSON.parse(row.profile) };
    },
    mcpToken(userId) {
      return issue(userId, 24 * 60 * 60_000);
    },
    logout(bearer) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(digest(bearer));
    },
    cart(userId) {
      const row = db.prepare('SELECT data FROM carts WHERE user_id = ?').get(userId);
      return row ? JSON.parse(row.data) : defaultCart();
    },
    saveCart(userId, cart) {
      db.prepare('INSERT OR REPLACE INTO carts VALUES (?, ?)').run(userId, JSON.stringify(cart));
      db.prepare('DELETE FROM confirmations WHERE user_id = ?').run(userId);
    },
    confirmation(userId, revision, phase) {
      const id = token();
      const expires = Date.now() + 5 * 60_000;
      db.prepare('DELETE FROM confirmations WHERE user_id = ?').run(userId);
      db.prepare('INSERT INTO confirmations VALUES (?, ?, ?, ?, ?)').run(digest(id), userId, revision, expires, phase);
      return { confirmation_id: id, expires_at: new Date(expires).toISOString() };
    },
    findConfirmation(userId, id, revision) {
      if (!id) return null;
      return db.prepare(`SELECT phase FROM confirmations WHERE id_hash = ? AND user_id = ?
        AND revision = ? AND expires > ?`).get(digest(id), userId, revision, Date.now());
    },
    insertOrder(userId, data) {
      const id = randomUUID();
      db.prepare('INSERT INTO orders VALUES (?, ?, ?, ?, NULL)').run(id, userId, Date.now(), JSON.stringify(data));
      return id;
    },
    order(userId, id) {
      return id ? db.prepare('SELECT * FROM orders WHERE user_id = ? AND id = ?').get(userId, id) :
        db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created DESC, rowid DESC LIMIT 1').get(userId);
    },
    cancel(userId, id) {
      db.prepare('UPDATE orders SET canceled = ? WHERE user_id = ? AND id = ?').run(Date.now(), userId, id);
    },
    chat(userId) {
      const row = db.prepare('SELECT data FROM chats WHERE user_id = ?').get(userId);
      return row ? JSON.parse(row.data) : {};
    },
    saveChat(userId, chat) {
      db.prepare('INSERT OR REPLACE INTO chats VALUES (?, ?)').run(userId, JSON.stringify(chat));
    }
  };
}
