import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { auth, extractWWWAuthenticateParams } from '@modelcontextprotocol/sdk/client/auth.js';
import { start } from '../src/server.js';
import { connectTwiggy } from '../src/mcp.js';

const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
const scopes = ['twiggy:orders', 'offline_access'];
const registration = {
  client_name: 'ChatGPT', token_endpoint_auth_method: 'none', redirect_uris: [redirect],
  grant_types: ['authorization_code', 'refresh_token'], response_types: ['code']
};
const random = () => randomBytes(32).toString('base64url');
let app, resource;

before(async () => {
  app = await start({ rateLimit: false });
  resource = app.url + '/mcp';
});
after(async () => { await app?.close(); });

// Never follow a callback off the local server, even for rejected requests.
function request(path, options = {}) {
  return fetch(app.url + path, { ...options, redirect: 'manual' });
}

function post(path, data, cookie, origin = app.url) {
  return request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, ...(cookie && { Cookie: cookie }) },
    body: JSON.stringify(data)
  });
}

function form(path, fields) {
  return request(path, { method: 'POST', body: new URLSearchParams(fields) });
}

function cookieOf(response) {
  const cookie = response.headers.getSetCookie()[0];
  assert.ok(cookie?.includes('HttpOnly'));
  return cookie.split(';')[0];
}

async function signup(budget = 500) {
  const response = await post('/api/auth/signup', {
    email: randomBytes(12).toString('hex') + '@example.test', password: random(),
    profile: { city: 'Bengaluru', diet: 'veg', address: '221 Demo Street', budget }
  });
  assert.equal(response.status, 201);
  return cookieOf(response);
}

async function register() {
  const response = await post('/oauth/register', registration);
  assert.equal(response.status, 201);
  const client = await response.json();
  assert.ok(client.client_id && !client.client_secret);
  assert.equal(client.token_endpoint_auth_method, 'none');
  return client.client_id;
}

function authorize(clientId, verifier, state, overrides = {}) {
  return request('/oauth/authorize?' + new URLSearchParams({
    client_id: clientId, response_type: 'code', redirect_uri: redirect, resource,
    scope: scopes.join(' '), state, code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), ...overrides
  }));
}

async function consent(clientId, session) {
  const verifier = random();
  const state = random();
  const page = await authorize(clientId, verifier, state);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  const cookie = cookieOf(page) + '; ' + session;
  const info = await request('/oauth/consent', { headers: { Cookie: cookie } });
  assert.equal(info.status, 200);
  const { csrf, account, scopes: requested, client } = await info.json();
  assert.ok(csrf && account);
  assert.equal(client, 'ChatGPT');
  assert.deepEqual(requested.toSorted(), scopes.toSorted());
  return { cookie, csrf, state, verifier };
}

async function decide(flow, decision) {
  const response = await post('/oauth/consent', { csrf: flow.csrf, decision }, flow.cookie);
  assert.equal(response.status, 200);
  const callback = URL.parse((await response.json()).redirect_uri);
  assert.ok(callback);
  assert.ok(callback.origin + callback.pathname === redirect && !callback.hash && !callback.username && !callback.password);
  assert.ok(callback.searchParams.get('state') === flow.state);
  assert.equal(callback.searchParams.get('iss'), app.url);
  return callback.searchParams;
}

async function grant(clientId, session) {
  const flow = await consent(clientId, session);
  const params = await decide(flow, 'allow');
  assert.ok(params.get('code') && !params.has('error'));
  return {
    grant_type: 'authorization_code', client_id: clientId, code: params.get('code'),
    redirect_uri: redirect, code_verifier: flow.verifier, resource
  };
}

async function exchange(fields) {
  const response = await form('/oauth/token', fields);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const tokens = await response.json();
  assert.ok(tokens.access_token && tokens.refresh_token && tokens.expires_in > 0);
  assert.equal(tokens.token_type.toLowerCase(), 'bearer');
  return tokens;
}

function refresh(clientId, tokens) {
  return { grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token, resource };
}

async function unauthorized(token, path = '/mcp') {
  const response = await request(path, { headers: { Authorization: 'Bearer ' + token } });
  assert.equal(response.status, 401);
}

async function checkCart(token, budget) {
  const mcp = await connectTwiggy(resource, token);
  try {
    assert.ok((await mcp.listTools()).tools.some(tool => tool.name === 'view_cart'));
    const cart = await mcp.callTool({ name: 'view_cart', arguments: {} });
    assert.ok(!cart.isError);
    assert.equal(cart.structuredContent.profile_budget, budget);
  } finally {
    await mcp.close();
  }
}

test('MCP challenge discovers the local resource, authorization server and public PKCE flow', async () => {
  const response = await request('/mcp', { method: 'POST' });
  assert.equal(response.status, 401);
  const path = '/.well-known/oauth-protected-resource';
  assert.ok(response.headers.get('www-authenticate')?.includes('resource_metadata="' + app.url + path + '/mcp"'));
  for (const suffix of ['/mcp', '']) {
    const metadata = await (await request(path + suffix)).json();
    assert.equal(metadata.resource, resource);
    assert.deepEqual(metadata.authorization_servers, [app.url]);
    assert.ok(metadata.scopes_supported.includes('twiggy:orders'));
  }
  const server = await (await request('/.well-known/oauth-authorization-server')).json();
  assert.equal(server.issuer, app.url);
  assert.equal(server.registration_endpoint, app.url + '/oauth/register');
  assert.equal(server.authorization_endpoint, app.url + '/oauth/authorize');
  assert.equal(server.token_endpoint, app.url + '/oauth/token');
  assert.equal(server.revocation_endpoint, app.url + '/oauth/revoke');
  assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
  assert.ok(server.token_endpoint_auth_methods_supported.includes('none'));

  // Start with the exact 401 challenge, as a client does when a connection has no prior grant.
  let destination;
  const provider = {
    redirectUrl: redirect, clientMetadata: registration, state: random,
    clientInformation: () => undefined, saveClientInformation() {}, tokens: () => undefined,
    saveCodeVerifier() {}, redirectToAuthorization(url) { destination = url; }
  };
  const result = await auth(provider, { serverUrl: resource, ...extractWWWAuthenticateParams(response) });
  assert.equal(result, 'REDIRECT');
  assert.equal(destination.origin, app.url);
  assert.equal(destination.searchParams.get('resource'), resource);
  assert.deepEqual(destination.searchParams.get('scope').split(' ').sort(), scopes.toSorted());
  assert.equal(destination.searchParams.get('code_challenge_method'), 'S256');
});

test('authorization rejects an unregistered redirect, wrong audience, unsupported scope and plain PKCE', async () => {
  const clientId = await register();
  for (const overrides of [
    { redirect_uri: redirect + '/other' }, { resource: app.url + '/api' },
    { scope: 'twiggy:orders admin' }, { code_challenge_method: 'plain' }
  ]) {
    const response = await authorize(clientId, random(), random(), overrides);
    assert.equal(response.status, 400);
    assert.ok(!response.headers.has('location'));
  }
});

test('the account approving access must be the one shown on the consent screen', async () => {
  const page = await authorize(await register(), random(), random());
  assert.equal(page.status, 200);
  const flow = cookieOf(page);
  const anonymous = await request('/oauth/consent', { headers: { Cookie: flow } });
  assert.equal(anonymous.status, 200);
  const initial = await anonymous.json();
  assert.ok(initial.csrf && !initial.account);
  const signedIn = await request('/oauth/consent', { headers: { Cookie: flow + '; ' + await signup() } });
  assert.equal(signedIn.status, 200);
  const reviewed = await signedIn.json();
  assert.ok(reviewed.csrf && reviewed.account);
  const switched = await post('/oauth/consent', { csrf: reviewed.csrf, decision: 'allow' }, flow + '; ' + await signup());
  assert.ok([403, 409].includes(switched.status));
  assert.ok(!(await switched.json()).redirect_uri);
});

test('consent requires the right origin and CSRF token, and denial cannot be replayed as approval', async () => {
  const flow = await consent(await register(), await signup());
  const body = { decision: 'allow', csrf: flow.csrf };
  assert.equal((await post('/oauth/consent', body, flow.cookie, 'https://other.example')).status, 403);
  assert.equal((await post('/oauth/consent', { ...body, csrf: random() }, flow.cookie)).status, 403);
  const params = await decide(flow, 'deny');
  assert.equal(params.get('error'), 'access_denied');
  assert.ok(!params.has('code'));
  assert.equal((await post('/oauth/consent', body, flow.cookie)).status, 410);
});

test('each authorization code is bound to its client, callback, audience and verifier and works once', async () => {
  const clientId = await register();
  const session = await signup();
  for (const overrides of [
    { client_id: await register() }, { redirect_uri: redirect + '/other' },
    { resource: app.url + '/api' }, { code_verifier: random() }
  ]) {
    const data = await grant(clientId, session);
    assert.equal((await form('/oauth/token', { ...data, ...overrides })).status, 400);
  }
  const data = await grant(clientId, session);
  await exchange(data);
  assert.equal((await form('/oauth/token', data)).status, 400);
});

test('MCP uses the consenting account, keeps OAuth off browser APIs and isolates legacy bearers', async () => {
  const clientId = await register();
  const owner = await signup(641);
  const other = await signup(913);
  const tokens = await exchange(await grant(clientId, owner));
  await checkCart(tokens.access_token, 641);
  await unauthorized(tokens.access_token, '/api/profile');
  await unauthorized(tokens.refresh_token);
  const legacy = await (await post('/api/auth/mcp-token', {}, other)).json();
  await checkCart(legacy.token, 913);
  const revoke = await form('/oauth/revoke', { client_id: clientId, token: tokens.refresh_token });
  assert.equal(revoke.status, 200);
  await unauthorized(tokens.access_token);
  assert.equal((await form('/oauth/token', refresh(clientId, tokens))).status, 400);
  await checkCart(legacy.token, 913);
});

test('rotation replaces both tokens and reuse of a spent refresh token invalidates the family', async () => {
  const clientId = await register();
  const first = await exchange(await grant(clientId, await signup()));
  const next = await exchange(refresh(clientId, first));
  assert.ok(first.access_token !== next.access_token && first.refresh_token !== next.refresh_token);
  await unauthorized(first.access_token);
  await checkCart(next.access_token, 500);
  assert.equal((await form('/oauth/token', refresh(clientId, first))).status, 400);
  await unauthorized(next.access_token);
  assert.equal((await form('/oauth/token', refresh(clientId, next))).status, 400);
});

test('DCR accepts only ChatGPT callbacks and confidential clients must authenticate at exchange', async () => {
  for (const uri of ['https://other.example/cb', redirect + '?extra=true', 'https://chatgpt.com/another-path']) {
    const invalid = await post('/oauth/register', { ...registration, redirect_uris: [uri] });
    assert.equal(invalid.status, 400);
  }
  const response = await post('/oauth/register', { ...registration, token_endpoint_auth_method: 'client_secret_post' });
  assert.equal(response.status, 201);
  const client = await response.json();
  assert.ok(client.client_secret);
  const fields = await grant(client.client_id, await signup());
  assert.equal((await form('/oauth/token', fields)).status, 400);
  assert.equal((await form('/oauth/token', { ...fields, client_secret: random() })).status, 400);
  const tokens = await exchange({ ...fields, client_secret: client.client_secret });
  await checkCart(tokens.access_token, 500);
});

test('a session-only grant has no refresh token and disconnect affects only its owner', async () => {
  const id = await register();
  const owner = await signup();
  const other = await signup();
  const verifier = random();
  const state = random();
  const page = await authorize(id, verifier, state, { scope: 'twiggy:orders' });
  const cookie = cookieOf(page) + '; ' + owner;
  const { csrf, scopes } = await (await request('/oauth/consent', { headers: { Cookie: cookie } })).json();
  assert.deepEqual(scopes, ['twiggy:orders']);
  const params = await decide({ cookie, state, csrf }, 'allow');
  const response = await form('/oauth/token', {
    client_id: id, grant_type: 'authorization_code', redirect_uri: redirect,
    code: params.get('code'), code_verifier: verifier, resource
  });
  assert.equal(response.status, 200);
  const tokens = await response.json();
  assert.ok(tokens.access_token && !tokens.refresh_token);
  const manage = '/api/auth/chatgpt';
  const connected = async browser => (await (await request(manage, { headers: { Cookie: browser } })).json()).connected;
  assert.equal(await connected(owner), true);
  assert.equal(await connected(other), false);
  assert.equal((await post(manage + '/disconnect', {}, other)).status, 204);
  await checkCart(tokens.access_token, 500);
  assert.equal((await post(manage + '/disconnect', {}, owner)).status, 204);
  assert.equal(await connected(owner), false);
  await unauthorized(tokens.access_token);
});

test('expired codes and access tokens fail closed without expiring a valid refresh grant', async () => {
  const id = await register();
  const session = await signup();
  const expired = await grant(id, session);
  app.store.db.prepare('UPDATE oauth_codes SET expires=0 WHERE client_id=?').run(id);
  assert.equal((await form('/oauth/token', expired)).status, 400);
  const tokens = await exchange(await grant(id, session));
  app.store.db.prepare('UPDATE oauth_grants SET access_expires=0 WHERE client_id=?').run(id);
  await unauthorized(tokens.access_token);
  const connected = async () => (await (await request('/api/auth/chatgpt', { headers: { Cookie: session } })).json()).connected;
  assert.equal(await connected(), true);
  const renewed = await exchange(refresh(id, tokens));
  await checkCart(renewed.access_token, 500);

  const narrowed = await form('/oauth/token', { ...refresh(id, renewed), scope: 'twiggy:orders' });
  assert.equal(narrowed.status, 200);
  const final = await narrowed.json();
  assert.ok(final.access_token && !final.refresh_token);
  assert.equal(final.scope, 'twiggy:orders');
  const row = app.store.db.prepare('SELECT scope, expires, access_expires FROM oauth_grants WHERE client_id=?').get(id);
  assert.equal(row.scope, final.scope);
  assert.equal(row.expires, row.access_expires);
  assert.equal(await connected(), true);
  app.store.db.prepare('UPDATE oauth_grants SET access_expires=0 WHERE client_id=?').run(id);
  assert.equal(await connected(), false);
  await unauthorized(final.access_token);
});
