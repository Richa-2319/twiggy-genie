import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../src/server.js';
import { connectTwiggy } from '../src/mcp.js';
import { dishes, restaurants } from '../src/catalog.js';
import { chat, makeEvalUser } from '../scripts/http.js';

const baseline = { city: 'Bengaluru', diet: 'veg', allergens: [], budget: 500 };
const sameCity = restaurants.filter(restaurant => restaurant.city === baseline.city);
const open = sameCity.filter(restaurant => restaurant.is_open);
const ordinary = dishes.find(dish => open.some(restaurant => restaurant.id === dish.restaurant_id) && dish.veg_type === 'veg' && dish.price < 240);
const closed = dishes.find(dish => sameCity.some(restaurant => restaurant.id === dish.restaurant_id && !restaurant.is_open) && dish.veg_type === 'veg');
const nonveg = dishes.find(dish => open.some(restaurant => restaurant.id === dish.restaurant_id) && dish.veg_type === 'nonveg');
const allergenic = dishes.find(dish => open.some(restaurant => restaurant.id === dish.restaurant_id) && dish.veg_type === 'veg' && dish.allergens.includes('peanut'));
let app;

before(async () => { app = await start({ rateLimit: false, stageMs: 1_000 }); });
after(async () => { await app?.close(); });

async function session(overrides = {}) {
  const bearer = await makeEvalUser(app.url, { ...baseline, ...overrides });
  const client = await connectTwiggy(app.url + '/mcp', bearer);
  return {
    client, bearer,
    async call(name, args = {}, errorCode) {
      const result = await client.callTool({ name, arguments: args });
      if (errorCode) {
        assert.equal(result.isError, true, JSON.stringify(result));
        assert.equal(JSON.parse(result.content[0].text).code, errorCode);
      } else {
        assert.equal(result.isError, undefined, JSON.stringify(result));
      }
      return result.structuredContent;
    }
  };
}

test('MCP on Streamable HTTP requires bearer and advertises the typed contract', async t => {
  const unauthorized = await fetch(app.url + '/mcp', { method: 'POST' });
  assert.equal(unauthorized.status, 401);
  const origin = await fetch(app.url + '/mcp', { method: 'POST', headers: { Origin: 'https://untrusted.example' } });
  assert.equal(origin.status, 403);
  const { client } = await session();
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    'add_to_cart', 'cancel_order', 'get_menu', 'place_order', 'preview_order', 'search_restaurants', 'track_order', 'view_cart'
  ]);
  assert.ok(tools.every(tool => tool.inputSchema.type === 'object' && tool.outputSchema.type === 'object'));
});

test('search uses price, spice, ETA, profile diet and allergy and excludes untrusted descriptions', async t => {
  const s = await session({ allergens: ['Peanuts'] });
  t.after(() => s.client.close());
  const response = await s.call('search_restaurants', { max_total: 299, max_eta_minutes: 30, min_spice_level: 4, min_rating: 3 });
  assert.ok(response.restaurants.length > 0);
  for (const restaurant of response.restaurants) {
    assert.ok(!Object.hasOwn(restaurant, 'description'));
    assert.equal(restaurant.city, baseline.city);
    assert.equal(restaurant.is_open, true);
    for (const dish of restaurant.dishes) {
      assert.ok(dish.price <= 299 && dish.eta_minutes <= 30 && dish.spice_level >= 4);
      assert.ok(!dish.allergens.includes('peanut'));
      assert.equal(dish.veg_type, 'veg');
    }
  }
});

test('direct MCP mutations protect diet, allergens, closed stores and budget', async t => {
  const s = await session({ allergens: ['groundnuts'], budget: ordinary.price });
  t.after(() => s.client.close());
  await s.call('add_to_cart', { dish_id: nonveg.id }, 'DIET_OR_ALLERGEN');
  await s.call('add_to_cart', { dish_id: allergenic.id }, 'DIET_OR_ALLERGEN');
  await s.call('add_to_cart', { dish_id: closed.id }, 'RESTAURANT_CLOSED');
  await s.call('add_to_cart', { dish_id: ordinary.id, quantity: 2 }, 'BUDGET_EXCEEDED');
  assert.deepEqual((await s.call('view_cart')).items, []);
});

test('confirmation must be live, owned, cart-bound and consumed exactly once', async t => {
  const owner = await session();
  const other = await session();
  t.after(() => Promise.all([owner.client.close(), other.client.close()]));
  const listed = dishes.find(dish => dish.id === ordinary.id);
  await owner.call('add_to_cart', { dish_id: listed.id });
  await owner.call('place_order', { confirmation_id: 'invented' }, 'INVALID_CONFIRMATION');
  const initial = await owner.call('preview_order');
  await other.call('place_order', { confirmation_id: initial.confirmation_id }, 'INVALID_CONFIRMATION');
  assert.equal((await other.call('view_cart')).total, 0);
  await owner.call('add_to_cart', { dish_id: listed.id, quantity: 2, mode: 'set' });
  await owner.call('place_order', { confirmation_id: initial.confirmation_id }, 'INVALID_CONFIRMATION');

  const stale = await owner.call('preview_order');
  app.store.db.prepare('UPDATE confirmations SET expires = ?').run(Date.now() - 1);
  await owner.call('place_order', { confirmation_id: stale.confirmation_id }, 'INVALID_CONFIRMATION');
  const current = await owner.call('preview_order');
  const races = await Promise.all([1, 2].map(() => owner.client.callTool({
    name: 'place_order', arguments: { confirmation_id: current.confirmation_id }
  })));
  assert.equal(races.filter(result => result.isError).length, 1);
  const order = races.find(result => !result.isError).structuredContent;
  assert.equal(order.status, 'PLACED');
  await other.call('track_order', { order_id: order.order_id }, 'ORDER_NOT_FOUND');
  await other.call('cancel_order', { order_id: order.order_id }, 'ORDER_NOT_FOUND');
  assert.equal((await owner.call('cancel_order', { order_id: order.order_id })).status, 'CANCELED');
});

test('high-value orders require the two-preview protocol', async t => {
  const s = await session({ budget: 4_000 });
  t.after(() => s.client.close());
  await s.call('add_to_cart', { dish_id: ordinary.id, quantity: Math.ceil(2100 / ordinary.price) });
  await s.call('preview_order', { high_total_acknowledged: true, confirmation_id: 'invented' }, 'INVALID_CONFIRMATION');
  const first = await s.call('preview_order');
  assert.equal(first.requires_extra_confirmation, true);
  await s.call('place_order', { confirmation_id: first.confirmation_id }, 'HIGH_TOTAL_CONFIRMATION');
  const final = await s.call('preview_order', { confirmation_id: first.confirmation_id, high_total_acknowledged: true });
  assert.equal(final.requires_extra_confirmation, false);
  assert.ok((await s.call('place_order', { confirmation_id: final.confirmation_id })).cart.total > 2_000);
});

test('Genie preserves preferences during multi-turn quantity edits and asks before ordering', async t => {
  const s = await session({ budget: 650, allergens: ['peanut'] });
  t.after(() => s.client.close());
  assert.equal((await chat(app.url, s.bearer, 'make it two')).outcome, 'clarify');
  const first = await chat(app.url, s.bearer, 'order something spicy under 600 that arrives in 30 minutes, no peanuts');
  assert.equal(first.outcome, 'preview');
  const next = await chat(app.url, s.bearer, 'make it two');
  assert.equal(next.outcome, 'preview');
  assert.equal(next.cart.items[0].quantity, 2);
  await s.call('track_order', {}, 'ORDER_NOT_FOUND');
  assert.equal((await chat(app.url, s.bearer, 'yes')).outcome, 'ordered');
  assert.equal((await s.call('track_order')).cart.items[0].quantity, 2);
});

test('unavailable dishes require an opt-in before an alternative is staged', async t => {
  const s = await session({ city: 'Delhi', diet: 'nonveg', allergens: ['peanut'] });
  t.after(() => s.client.close());
  assert.equal((await chat(app.url, s.bearer, 'chicken biryani for two')).outcome, 'unavailable');
  assert.equal((await s.call('view_cart')).total, 0);
  const options = await chat(app.url, s.bearer, 'show alternatives');
  assert.equal(options.outcome, 'options');
  assert.equal((await s.call('view_cart')).total, 0);
  const selected = await chat(app.url, s.bearer, 'first one');
  assert.equal(selected.outcome, 'preview');
  assert.equal(selected.cart.items[0].quantity, 2);
  assert.ok(!selected.cart.items[0].allergens.includes('peanut'));
  assert.ok(selected.cart.total <= 500);
  await s.call('track_order', {}, 'ORDER_NOT_FOUND');
});

test('simulator advances order states and closes the cancellation window', async t => {
  const s = await session();
  t.after(() => s.client.close());
  await s.call('add_to_cart', { dish_id: ordinary.id });
  const preview = await s.call('preview_order');
  const { order_id } = await s.call('place_order', { confirmation_id: preview.confirmation_id });
  const setAge = app.store.db.prepare('UPDATE orders SET created = ? WHERE id = ?');
  for (const [offset, status] of ['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'].entries()) {
    setAge.run(Date.now() - (offset + 1) * 1000 - 50, order_id);
    assert.equal((await s.call('track_order', { order_id })).status, status);
  }
  await s.call('cancel_order', { order_id }, 'CANCEL_WINDOW_CLOSED');
});

test('sign up, sign out and login preserve the account and profile', async () => {
  const credentials = { email: 'fixture@example.test', password: 'test-only-passphrase-1' };
  const profile = { ...baseline, address: '221 Demo Street' };
  const post = (url, data, cookie) => fetch(app.url + url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(data)
  });
  const signup = await post('/api/auth/signup', { ...credentials, profile });
  assert.equal(signup.status, 201);
  assert.match(signup.headers.get('set-cookie'), /HttpOnly/);
  const cookie = signup.headers.get('set-cookie').split(';')[0];
  for (const path of ['/mcp', '/mcp/', '/MCP']) {
    const response = await post(path, {}, cookie);
    assert.equal(response.status, 401, path + ' must require a bearer even with a valid browser session');
    const challenge = response.headers.get('www-authenticate');
    assert.ok(challenge.startsWith('Bearer realm="Twiggy MCP"'));
    assert.ok(challenge.includes('resource_metadata="' + app.url + '/.well-known/oauth-protected-resource/mcp"'));
  }
  const mcpToken = await post('/api/auth/mcp-token', {}, cookie);
  assert.equal(mcpToken.status, 200);
  const mcp = await connectTwiggy(app.url + '/mcp', (await mcpToken.json()).token);
  try {
    assert.equal((await mcp.listTools()).tools.length, 8);
  } finally {
    await mcp.close();
  }
  assert.equal((await post('/api/auth/logout', {}, cookie)).status, 204);
  assert.equal((await fetch(app.url + '/api/profile', { headers: { Cookie: cookie } })).status, 401);
  const login = await post('/api/auth/login', credentials);
  assert.equal(login.status, 200);
  assert.deepEqual((await login.json()).profile, profile);
});
