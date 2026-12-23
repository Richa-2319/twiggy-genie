import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { InvalidClientMetadataError, InvalidGrantError, InvalidScopeError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

export const ordersScope = 'twiggy:orders';
export const oauthScopes = [ordersScope, 'offline_access'];
export const clientMethods = ['none', 'client_secret_post'];
export const opaque = () => randomBytes(32).toString('base64url');
export const digest = value => createHash('sha256').update(value).digest('hex');
const accessLifetime = 3600;
const refreshLifetime = 30 * 86_400_000;
const invalidGrant = () => new InvalidGrantError('Request a new authorization from Twiggy.');

// ChatGPT uses a stable callback with issuer identification, or a connection-specific path.
// Registration pins the full URI. Never derive a redirect from the request host or client name.
function chatgptCallback(uri) {
  return uri === 'https://chatgpt.com/connector_platform_oauth_redirect' ||
    /^https:\/\/chatgpt\.com\/connector\/oauth\/[a-zA-Z0-9_-]{1,200}$/.test(uri);
}

export function createGrants(store, resource) {
  const { db } = store;
  db.exec(`
    CREATE TABLE IF NOT EXISTS oauth_clients (
      id TEXT PRIMARY KEY, redirects TEXT NOT NULL, secret_hash TEXT, issued INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_codes (
      hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_id TEXT NOT NULL REFERENCES oauth_clients(id), redirect TEXT NOT NULL, challenge TEXT NOT NULL,
      resource TEXT NOT NULL, scope TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_grants (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_id TEXT NOT NULL REFERENCES oauth_clients(id), resource TEXT NOT NULL, scope TEXT NOT NULL,
      access_hash TEXT NOT NULL UNIQUE, access_expires INTEGER NOT NULL,
      refresh_hash TEXT UNIQUE, expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS oauth_owner ON oauth_grants(user_id);
    CREATE TABLE IF NOT EXISTS oauth_spent (
      hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS oauth_spent_grant ON oauth_spent(grant_id);
  `);

  const clientsStore = {
    registerClient(info) {
      const { client_id, client_id_issued_at, redirect_uris, client_secret, token_endpoint_auth_method } = info;
      if (!redirect_uris.length || redirect_uris.length > 4 || !redirect_uris.every(chatgptCallback)) {
        throw new InvalidClientMetadataError('Use the ChatGPT connector callback URI.');
      }
      if (!clientMethods.includes(token_endpoint_auth_method) ||
          info.grant_types?.some(type => !['authorization_code', 'refresh_token'].includes(type)) ||
          info.response_types?.some(type => type !== 'code')) {
        throw new InvalidClientMetadataError('Use the authorization code flow with PKCE.');
      }
      db.prepare('INSERT INTO oauth_clients VALUES (?, ?, ?, ?)').run(
        client_id, JSON.stringify(redirect_uris), client_secret ? digest(client_secret) : null, client_id_issued_at);
      return { client_id, client_id_issued_at, redirect_uris, client_name: 'ChatGPT', token_endpoint_auth_method,
        ...(client_secret && { client_secret, client_secret_expires_at: 0 }),
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: oauthScopes.join(' ') };
    },
    getClient(id) {
      const row = db.prepare('SELECT * FROM oauth_clients WHERE id = ?').get(id);
      if (!row) return undefined;
      return { client_id: row.id, redirect_uris: JSON.parse(row.redirects), client_secret: row.secret_hash };
    }
  };

  function issue(grant, refresh = false) {
    const access = opaque();
    const renewable = grant.scope.split(' ').includes('offline_access');
    const next = renewable ? opaque() : null;
    const now = Date.now();
    const expires = renewable ? (grant.expires ?? now + refreshLifetime) : Math.min(grant.expires ?? Infinity, now + accessLifetime * 1000);
    const seconds = Math.min(accessLifetime, Math.floor((expires - now) / 1000));
    if (seconds < 1) throw invalidGrant();
    const fields = [digest(access), now + seconds * 1000, next ? digest(next) : null];
    if (refresh) {
      db.prepare('INSERT INTO oauth_spent VALUES (?, ?)').run(grant.refresh_hash, grant.id);
      // A refresh may drop offline_access. Persist the narrower scope and the shorter grant together.
      db.prepare('UPDATE oauth_grants SET access_hash=?, access_expires=?, refresh_hash=?, scope=?, expires=? WHERE id=?')
        .run(...fields, grant.scope, expires, grant.id);
    } else {
      db.prepare('INSERT INTO oauth_grants VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        randomUUID(), grant.user_id, grant.client_id, grant.resource, grant.scope, ...fields, expires);
    }
    return { access_token: access, token_type: 'Bearer', expires_in: seconds, scope: grant.scope,
      ...(next && { refresh_token: next }) };
  }

  function codeFor(client, code) {
    const row = db.prepare('SELECT * FROM oauth_codes WHERE hash=? AND client_id=? AND expires>? AND resource=?')
      .get(digest(code), client.client_id, Date.now(), resource());
    if (!row) throw invalidGrant();
    return row;
  }

  // The SDK checks S256 before calling exchangeAuthorizationCode. The transactional re-read
  // prevents two simultaneous exchanges from redeeming the same code after that async check.
  return {
    clientsStore,
    authorize(request, userId) {
      const code = opaque();
      const now = Date.now();
      db.prepare('DELETE FROM oauth_codes WHERE expires<=?').run(now);
      db.prepare('DELETE FROM oauth_grants WHERE expires<=?').run(now);
      db.prepare('INSERT INTO oauth_codes VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(digest(code), userId,
        request.client_id, request.redirect_uri, request.code_challenge, request.resource, request.scope, now + 90_000);
      return code;
    },
    challengeForAuthorizationCode(client, code) {
      return codeFor(client, code).challenge;
    },
    exchangeAuthorizationCode(client, code, _verifier, redirect, audience) {
      return store.transaction(() => {
        const row = codeFor(client, code);
        if (row.redirect !== redirect || row.resource !== audience?.href) throw invalidGrant();
        db.prepare('DELETE FROM oauth_codes WHERE hash=?').run(row.hash);
        return issue({ ...row, expires: undefined });
      });
    },
    exchangeRefreshToken(client, token, scopes, audience) {
      if (audience && audience.href !== resource()) throw invalidGrant();
      const hash = digest(token);
      const tokens = store.transaction(() => {
        const grant = db.prepare('SELECT * FROM oauth_grants WHERE refresh_hash=? AND client_id=? AND resource=? AND expires>?')
          .get(hash, client.client_id, resource(), Date.now());
        if (!grant) {
          // Commit family revocation before returning invalid_grant for a previously spent refresh token.
          db.prepare('DELETE FROM oauth_grants WHERE client_id=? AND id IN (SELECT grant_id FROM oauth_spent WHERE hash=?)')
            .run(client.client_id, hash);
          return null;
        }
        if (scopes && (scopes.some(scope => !grant.scope.split(' ').includes(scope)) || !scopes.includes(ordersScope))) {
          throw new InvalidScopeError('Request the original Twiggy scopes.');
        }
        if (scopes) grant.scope = scopes.join(' ');
        return issue(grant, true);
      });
      if (!tokens) throw invalidGrant();
      return tokens;
    },
    revokeToken(client, { token }) {
      const hash = digest(token);
      db.prepare('DELETE FROM oauth_grants WHERE client_id=? AND (access_hash=? OR refresh_hash=?)')
        .run(client.client_id, hash, hash);
    },
    connected(userId) {
      const now = Date.now();
      return Boolean(db.prepare(`SELECT 1 FROM oauth_grants WHERE user_id=? AND resource=? AND expires>?
        AND (refresh_hash IS NOT NULL OR access_expires>?) LIMIT 1`).get(userId, resource(), now, now));
    },
    user(token) {
      if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) return null;
      const row = db.prepare(`SELECT u.id, u.profile, g.scope FROM oauth_grants g JOIN users u ON u.id=g.user_id
        WHERE g.access_hash=? AND g.resource=? AND g.access_expires>?`).get(digest(token), resource(), Date.now());
      return row?.scope.split(' ').includes(ordersScope) ? { id: row.id, profile: JSON.parse(row.profile) } : null;
    }
  };
}
