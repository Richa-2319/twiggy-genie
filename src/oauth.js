import express from 'express';
import { createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { clientRegistrationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/register.js';
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import { revocationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/revoke.js';
import { clientMethods, createGrants, digest, oauthScopes, opaque, ordersScope } from './grants.js';

const consentPage = fileURLToPath(new URL('../public/connect.html', import.meta.url));
const flowCookie = 'twiggy_link';
const requestTtl = 10 * 60_000;
const metadataPath = '/.well-known/oauth-protected-resource';
const authorization = z.object({
  client_id: z.string().uuid(), response_type: z.literal('code'), redirect_uri: z.string().max(400),
  resource: z.string().max(1000), state: z.string().min(1).max(4096),
  code_challenge_method: z.literal('S256'), code_challenge: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
  scope: z.string().max(250).default(ordersScope)
});
const decision = z.object({ csrf: z.string().length(43), decision: z.enum(['allow', 'deny']) });

export function cookie(req, name) {
  return req.get('Cookie')?.split(/;\s*/).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
}

export function mountOAuth(app, { store, issuer, cookieName, cookieSecure, limit }) {
  const resource = () => issuer() + '/mcp';
  const grants = createGrants(store, resource);
  const flows = new Map();
  const cookieOptions = { httpOnly: true, sameSite: 'lax', secure: cookieSecure, path: '/oauth' };

  app.get([metadataPath, metadataPath + '/mcp'], (req, res) => res.json({
    resource: resource(), resource_name: 'Twiggy Genie', authorization_servers: [issuer()],
    scopes_supported: oauthScopes, bearer_methods_supported: ['header']
  }));
  app.get('/.well-known/oauth-authorization-server', (req, res) => res.json({
    issuer: issuer(), authorization_endpoint: issuer() + '/oauth/authorize',
    token_endpoint: issuer() + '/oauth/token', registration_endpoint: issuer() + '/oauth/register',
    revocation_endpoint: issuer() + '/oauth/revoke', scopes_supported: oauthScopes,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true,
    token_endpoint_auth_methods_supported: clientMethods, revocation_endpoint_auth_methods_supported: clientMethods
  }));

  app.use('/oauth', (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
    next();
  });
  // All OAuth routes share the app's bounded request limiter. DCR never trusts a client-supplied URL for discovery.
  app.post('/oauth/register', limit, (req, res, next) => {
    if (!req.is('application/json') || !req.body || typeof req.body !== 'object') {
      return res.status(400).json({ error: 'invalid_client_metadata' });
    }
    req.body.token_endpoint_auth_method ??= 'none';
    next();
  });
  app.use('/oauth/register', clientRegistrationHandler({
    clientsStore: grants.clientsStore, clientSecretExpirySeconds: 0, rateLimit: false
  }));

  app.get('/oauth/authorize', limit, (req, res) => {
    const parsed = authorization.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_request' });
    const request = parsed.data;
    const client = grants.clientsStore.getClient(request.client_id);
    if (!client?.redirect_uris.includes(request.redirect_uri)) return res.status(400).json({ error: 'invalid_request' });
    if (request.resource !== resource()) return res.status(400).json({ error: 'invalid_target' });
    const scopes = [...new Set(request.scope.trim().split(/\s+/))];
    if (!scopes.includes(ordersScope) || scopes.some(scope => !oauthScopes.includes(scope))) {
      return res.status(400).json({ error: 'invalid_scope' });
    }

    // Only pending browser requests live in memory. A restart requires restarting consent.
    const now = Date.now();
    for (const [key, flow] of flows) if (flow.expires <= now) flows.delete(key);
    if (flows.size >= 2000) return res.status(429).json({ error: 'temporarily_unavailable' });
    const handle = opaque();
    flows.set(digest(handle), { ...request, scope: scopes.join(' '), expires: now + requestTtl });
    res.cookie(flowCookie, handle, { ...cookieOptions, maxAge: requestTtl });
    res.sendFile(consentPage, { cacheControl: false, lastModified: false });
  });

  function consentContext(req, res, next) {
    const handle = cookie(req, flowCookie);
    const key = handle && digest(handle);
    const flow = flows.get(key);
    if (!flow || flow.expires <= Date.now()) return res.status(410).json({ error: 'expired_request' });
    const session = cookie(req, cookieName);
    const user = store.user(session);
    const email = user && store.db.prepare('SELECT email FROM users WHERE id=?').get(user.id)?.email;
    // Re-evaluate the browser session on every decision. Signing in or switching accounts changes the proof.
    const csrf = createHmac('sha256', handle).update(session ?? '').digest('base64url');
    res.locals.consent = { key, flow, csrf, user, email };
    next();
  }
  app.get('/oauth/consent', consentContext, (req, res) => {
    const { flow, csrf, email } = res.locals.consent;
    res.json({ client: 'ChatGPT', account: email ?? null, scopes: flow.scope.split(' '), csrf });
  });
  app.post('/oauth/consent', limit, consentContext, (req, res) => {
    const { key, flow, csrf, user, email } = res.locals.consent;
    const input = decision.safeParse(req.body);
    if (req.get('Origin') !== issuer() || !req.is('application/json') || !input.success || csrf !== input.data.csrf) {
      return res.status(403).json({ error: 'invalid_request' });
    }
    const approved = input.data.decision === 'allow';
    if (approved && !email) return res.status(401).json({ error: 'login_required' });
    flows.delete(key);
    res.clearCookie(flowCookie, cookieOptions);
    const target = new URL(flow.redirect_uri);
    target.searchParams.set('state', flow.state);
    target.searchParams.set('iss', issuer());
    if (approved) target.searchParams.set('code', grants.authorize(flow, user.id));
    else target.searchParams.set('error', 'access_denied');
    res.json({ redirect_uri: target.href });
  });

  // The SDK handles S256 verification and the standard form exchanges. It compares the
  // supplied secret with the registered value, so use digests on both sides for confidential clients.
  app.post(['/oauth/token', '/oauth/revoke'], limit, express.urlencoded({ extended: false, limit: '12kb' }), (req, res, next) => {
    if (!req.is('application/x-www-form-urlencoded') || !req.body || req.get('Authorization') ||
        Object.values(req.body).some(value => typeof value !== 'string')) {
      return res.status(400).json({ error: 'invalid_request' });
    }
    if (req.body.client_secret) req.body.client_secret = digest(req.body.client_secret);
    if (req.body.grant_type === 'authorization_code' && !/^[a-zA-Z0-9._~-]{43,128}$/.test(req.body.code_verifier ?? '')) {
      return res.status(400).json({ error: 'invalid_grant' });
    }
    next();
  });
  app.use('/oauth/token', tokenHandler({ provider: grants, rateLimit: false }));
  app.use('/oauth/revoke', revocationHandler({ provider: grants, rateLimit: false }));

  return {
    user: grants.user, connected: grants.connected,
    // Let the client discover both ordering and offline access from resource metadata.
    challenge: () => 'Bearer realm="Twiggy MCP", resource_metadata="' + issuer() + metadataPath + '/mcp"'
  };
}
