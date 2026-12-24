import express from 'express';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { cities, profileInput } from './catalog.js';
import { createCommerce, tools } from './commerce.js';
import { connectTwiggy, mcpHandler } from './mcp.js';
import { respond } from './genie.js';
import { approval } from './language.js';
import { startModel } from './model.js';
import { cookie, mountOAuth } from './oauth.js';
import { CommerceError, createStore } from './store.js';

const credentials = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(10).max(128)
});
const signUp = credentials.extend({ profile: profileInput.refine(value => value.address, 'A delivery address is required.') });
const chatInput = z.object({
  message: z.string().trim().min(1).max(800), expected_revision: z.number().int().nonnegative().optional()
});
const cookieName = 'twiggy_session';
// These preconditions only detect stale browser views. Authentication still requires the cookie or bearer.
const viewTag = value => createHash('sha256').update(JSON.stringify(value)).digest('base64url');

function stream(res) {
  res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  return (event, data) => {
    if (!res.destroyed && !res.writableEnded) res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
  };
}

export async function start({
  port = 0, host = '127.0.0.1', database = ':memory:', stageMs = 12_000,
  enableEval = true, cookieSecure = false, publicOrigin, rateLimit = true, model = null
} = {}) {
  if (database !== ':memory:') mkdirSync(dirname(resolve(database)), { recursive: true });
  const store = createStore(database);
  const commerce = createCommerce(store, stageMs);
  const app = express();
  const inFlight = new Set();
  const attempts = new Map();
  let endpoint;

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'"
    });
    if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
    const origin = req.get('Origin');
    const local = ['localhost', '127.0.0.1', '[::1]'].some(hostname => {
      const hostHeader = req.get('Host') ?? '';
      return hostHeader === hostname || hostHeader.startsWith(hostname + ':');
    });
    const allowedOrigin = origin && (origin === publicOrigin ||
      (local && [`http://${req.get('Host')}`, `https://${req.get('Host')}`].includes(origin)));
    const chatgptClient = origin === 'https://chatgpt.com' &&
      (/^\/mcp\/?$/.test(req.path) || /^\/oauth\/(register|token|revoke)$/.test(req.path) || req.path.startsWith('/.well-known/'));
    if (origin && !allowedOrigin && !chatgptClient) return res.status(403).json({ code: 'ORIGIN_FORBIDDEN', message: 'Origin not allowed.' });
    next();
  });
  app.use(express.json({ limit: '24kb' }));
  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url)), { index: 'index.html' }));

  function limit(req, res, next) {
    if (!rateLimit) return next();
    const now = Date.now();
    for (const [key, bucket] of attempts) if (bucket.expires <= now) attempts.delete(key);
    const key = req.ip + '|' + req.path;
    const bucket = attempts.get(key) ?? { count: 0, expires: now + 60_000 };
    const quota = ['/api/eval/token', '/oauth/token', '/oauth/revoke'].includes(req.path) ? 90 : 15;
    if (bucket.count >= quota || (!attempts.has(key) && attempts.size >= 5_000)) {
      return res.status(429).set('Retry-After', '60').json({ code: 'RATE_LIMIT', message: 'Try again in a minute.' });
    }
    bucket.count += 1;
    attempts.set(key, bucket);
    next();
  }

  // Do not trust the request's Host when publishing issuer or audience URLs.
  const issuer = () => publicOrigin ?? new URL(endpoint).origin;
  const oauth = mountOAuth(app, { store, issuer, cookieName, cookieSecure, limit });

  function authenticate(req, res, next) {
    const bearer = req.get('Authorization')?.match(/^Bearer (\S+)$/i)?.[1];
    // The matched route is canonical even if Express accepted a trailing slash or different casing.
    const isMcp = req.route.path === '/mcp';
    if (isMcp) res.set('Cache-Control', 'no-store');
    req.bearer = bearer ?? (isMcp ? undefined : cookie(req, cookieName));
    req.user = store.user(req.bearer) ?? (isMcp ? oauth.user(bearer) : null);
    const profileTag = req.get('X-Twiggy-Profile');
    req.browserSession = !bearer || Boolean(profileTag);
    if (!req.user || (profileTag && profileTag !== viewTag(req.user.id))) {
      if (isMcp) res.set('WWW-Authenticate', oauth.challenge());
      return res.status(401).json({ code: 'UNAUTHORIZED', message: 'Sign in or supply a valid bearer token.' });
    }
    next();
  }

  const cookieOptions = { httpOnly: true, secure: cookieSecure, sameSite: 'strict', path: '/' };
  app.get('/api/health', (req, res) => res.json({ status: 'ok' }));
  app.get('/api/config', (req, res) => res.json({ cities: Object.keys(cities) }));
  app.post('/api/auth/signup', limit, async (req, res) => {
    const { email, password, profile } = signUp.parse(req.body);
    const bearer = await store.signUp(email, password, profile);
    res.cookie(cookieName, bearer, { ...cookieOptions, maxAge: 7 * 86_400_000 }).status(201).json({ profile });
  });
  app.post('/api/auth/login', limit, async (req, res) => {
    const { email, password } = credentials.parse(req.body);
    const bearer = await store.logIn(email, password);
    res.cookie(cookieName, bearer, { ...cookieOptions, maxAge: 7 * 86_400_000 }).json({ profile: store.user(bearer).profile });
  });
  app.post('/api/auth/logout', authenticate, (req, res) => {
    store.logout(req.bearer);
    res.clearCookie(cookieName, cookieOptions).status(204).end();
  });
  app.post('/api/auth/mcp-token', limit, authenticate, (req, res) => {
    if (req.get('Authorization')) throw new CommerceError('SESSION_REQUIRED', 'Sign in to issue a new MCP token.', 403);
    res.json({ token: store.mcpToken(req.user.id) });
  });
  app.get('/api/profile', authenticate, (req, res) => {
    res.set('X-Twiggy-Profile', viewTag(req.user.id)).json({ profile: req.user.profile });
  });
  app.get('/api/auth/chatgpt', authenticate, (req, res) => {
    res.json({ connected: oauth.connected(req.user.id) });
  });
  app.post('/api/auth/chatgpt/disconnect', authenticate, (req, res) => {
    if (req.get('Authorization') || req.get('Origin') !== issuer() || !req.is('application/json')) {
      return res.status(403).json({ message: 'Disconnect from your signed-in Twiggy profile.' });
    }
    store.transaction(() => {
      store.db.prepare('DELETE FROM oauth_codes WHERE user_id=?').run(req.user.id);
      store.db.prepare('DELETE FROM oauth_grants WHERE user_id=?').run(req.user.id);
    });
    res.status(204).end();
  });
  if (enableEval) app.post('/api/eval/token', limit, (req, res) => {
    const profile = profileInput.parse(req.body);
    res.json({ token: store.evalUser({ ...profile, address: profile.address ?? profile.city + ' city centre (evaluation)' }) });
  });

  const apiRoutes = [
    ['post', '/api/restaurants/search', 'search_restaurants'],
    ['get', '/api/restaurants/:restaurant_id/menu', 'get_menu', req => ({ restaurant_id: req.params.restaurant_id })],
    ['get', '/api/cart', 'view_cart', () => ({})],
    ['post', '/api/cart/items', 'add_to_cart'],
    ['post', '/api/orders/preview', 'preview_order'],
    ['post', '/api/orders', 'place_order'],
    ['get', '/api/orders/:order_id', 'track_order', req => ({ order_id: req.params.order_id })],
    ['post', '/api/orders/:order_id/cancel', 'cancel_order', req => ({ order_id: req.params.order_id })]
  ];
  for (const [method, path, tool, input = req => req.body ?? {}] of apiRoutes) {
    app[method](path, authenticate, (req, res) => {
      res.status(tool === 'place_order' ? 201 : 200).json(commerce[tool](req.user, tools[tool].input.parse(input(req))));
    });
  }
  app.all('/mcp', authenticate, mcpHandler(commerce));
  app.post('/api/chat', authenticate, async (req, res) => {
    const { message, expected_revision } = chatInput.parse(req.body);
    if (inFlight.has(req.user.id)) throw new CommerceError('CHAT_BUSY', 'Genie is still working on your previous message.', 409);
    const replyTag = req.get('X-Twiggy-Reply');
    if (replyTag && replyTag !== viewTag(store.chat(req.user.id))) {
      throw new CommerceError('CHAT_CHANGED', 'The conversation changed in another tab. Review your cart again.', 409);
    }
    const review = replyTag ? 'verified' : req.browserSession ? 'missing' : 'api';
    if (review === 'missing' && (approval.test(message) || /^approve budget[.! ]*$/i.test(message))) {
      throw new CommerceError('REVIEW_REQUIRED', 'Review your cart in this tab before confirming.', 409);
    }
    inFlight.add(req.user.id);
    const write = stream(res);
    let revision = store.cart(req.user.id).revision;
    const emit = (event, data) => {
      if (event === 'cart') revision = data.revision;
      write(event, data);
    };
    // A dropped browser connection must not leave a hidden confirmation usable in chat.
    let disconnected = false;
    res.on('close', () => { disconnected = !res.writableFinished; });
    try {
      const result = await respond({ user: req.user, bearer: req.bearer, message, expectedRevision: expected_revision,
        review, endpoint, store, emit, model });
      for (const chunk of result.text.match(/\S+\s*|\s+/g) ?? []) emit('delta', { text: chunk });
      emit('done', {
        outcome: result.outcome, cost_usd: result.cost_usd, choices: result.choices,
        cart_revision: revision, reply_tag: viewTag(store.chat(req.user.id))
      });
    } catch (error) {
      console.error('Chat failed:', error.name);
      emit('chat_error', { message: 'Genie is temporarily unavailable. Refresh your cart before retrying.' });
    } finally {
      if (disconnected) store.saveChat(req.user.id, {});
      inFlight.delete(req.user.id);
      res.end();
    }
  });

  app.get('/api/order-events/:order_id', authenticate, async (req, res) => {
    const args = tools.track_order.input.parse(req.params);
    commerce.track_order(req.user, args);
    const emit = stream(res);
    let previous;
    let running = false;
    const timer = setInterval(async () => {
      if (running || res.destroyed) return;
      running = true;
      let client;
      try {
        client = await connectTwiggy(endpoint, req.bearer);
        const result = await client.callTool({ name: 'track_order', arguments: args });
        if (result.isError) return res.end();
        const order = result.structuredContent;
        if (order.status !== previous) {
          emit('order', order);
          previous = order.status;
        }
        if (['DELIVERED', 'CANCELED'].includes(order.status)) res.end();
      } catch {
        res.end();
      } finally {
        if (client) await client.close();
        running = false;
      }
    }, Math.min(stageMs, 1_500));
    res.on('close', () => clearInterval(timer));
  });
  app.get('/api/orders', authenticate, (req, res) => {
    const row = store.order(req.user.id);
    res.json({ latest: row ? commerce.track_order(req.user, { order_id: row.id }) : null });
  });
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof CommerceError) return res.status(error.status).json({ code: error.code, message: error.message });
    if (error instanceof z.ZodError) return res.status(400).json({
      code: 'INVALID_INPUT', message: error.issues.map(issue => [issue.path.join('.'), issue.message].filter(Boolean).join(': ')).join('; ')
    });
    if (error.status === 400 || error.status === 413) {
      return res.status(error.status).json({ code: 'INVALID_REQUEST', message: 'Invalid JSON or request too large.' });
    }
    console.error('Request failed:', error.name);
    res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Twiggy could not complete the request.' });
  });

  const server = await new Promise((resolve, reject) => {
    const instance = app.listen(port, host, error => error ? reject(error) : resolve(instance));
    instance.on('error', reject);
  });
  endpoint = 'http://127.0.0.1:' + server.address().port + '/mcp';
  return {
    url: new URL('/', endpoint).href.replace(/\/$/, ''), store,
    async close() {
      model?.stop();
      await new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
      store.db.close();
    }
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const publicOrigin = process.env.PUBLIC_ORIGIN ? new URL(process.env.PUBLIC_ORIGIN).origin : undefined;
  const production = process.env.NODE_ENV === 'production';
  if (production && !publicOrigin?.startsWith('https://')) throw new Error('Set PUBLIC_ORIGIN to the public HTTPS origin.');
  const app = await start({
    port: Number(process.env.PORT ?? 3000), host: process.env.HOST ?? (production ? '0.0.0.0' : '127.0.0.1'),
    database: process.env.DATABASE_PATH ?? './var/twiggy.sqlite', publicOrigin,
    model: startModel(process.env.TWIGGY_LLM_BIN, process.env.TWIGGY_MODEL_PATH),
    cookieSecure: production, enableEval: !production || process.env.ENABLE_EVAL_TOKENS === 'true'
  });
  // Shut the private inference child down with the web server on a normal service restart.
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void app.close(); });
  console.log('Twiggy Genie listening on ' + app.url);
}
