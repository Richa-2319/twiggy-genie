import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { start } from '../src/server.js';
import { chat, makeEvalUser } from '../scripts/http.js';

const profile = { city: 'Bengaluru', diet: 'veg', budget: 2000 };
let app;
before(async () => { app = await start({ rateLimit: false }); });
after(async () => { await app?.close(); });

test('the browser cannot approve another tab’s preview or access a changed account', async () => {
  const owner = await makeEvalUser(app.url, profile);
  const other = await makeEvalUser(app.url, profile);
  const headers = { Authorization: 'Bearer ' + owner, 'Content-Type': 'application/json' };
  const info = await fetch(app.url + '/api/profile', { headers });
  headers['X-Twiggy-Profile'] = info.headers.get('X-Twiggy-Profile');
  assert.ok(headers['X-Twiggy-Profile']);
  const preview = await chat(app.url, owner, 'order a dosa');
  assert.equal(preview.outcome, 'preview');
  const latest = await chat(app.url, owner, 'make it two');
  assert.equal(latest.outcome, 'preview');
  for (const reply of [{}, { 'X-Twiggy-Reply': preview.reply_tag }]) {
    const response = await fetch(app.url + '/api/chat', {
      method: 'POST', headers: { ...headers, ...reply }, body: JSON.stringify({ message: 'yes' })
    });
    assert.equal(response.status, 409);
  }
  const orders = await fetch(app.url + '/api/orders', { headers });
  assert.equal((await orders.json()).latest, null);
  const switched = await fetch(app.url + '/api/cart', { headers: { ...headers, Authorization: 'Bearer ' + other } });
  assert.equal(switched.status, 401);
  const accepted = await fetch(app.url + '/api/chat', {
    method: 'POST', headers: { ...headers, 'X-Twiggy-Reply': latest.reply_tag }, body: JSON.stringify({ message: 'yes' })
  });
  assert.equal(accepted.status, 200);
  await accepted.text();
  const placed = await fetch(app.url + '/api/orders', { headers });
  assert.equal((await placed.json()).latest.cart.items[0].quantity, 2);
});

// Exercise the real browser event handlers and authenticated server without a browser dependency.
async function browser(t, preferences, dropFrames = false) {
  const bearer = await makeEvalUser(app.url, preferences);
  const headers = { Authorization: 'Bearer ' + bearer };
  const nodes = new Map();
  const node = () => ({
    textContent: '', children: [], dataset: {}, parentElement: {}, querySelectorAll: () => [], focus() {},
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; }
  });
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, node());
    return nodes.get(id);
  };
  const document = Object.assign(new EventTarget(), node(), { getElementById: get, createElement: node });
  let poll;
  let chats = 0;
  let reloaded = false;
  const context = {
    document, window: new EventTarget(), Option: class {}, AbortController, AbortSignal, TextDecoderStream,
    location: { reload() { reloaded = true; } },
    setInterval(fn) { poll = fn; }, clearInterval() { poll = undefined; },
    async fetch(path, init) {
      const response = await fetch(app.url + path, { ...init, headers: { ...init.headers, ...headers } });
      if (!dropFrames || path !== '/api/chat' || !response.ok) return response;
      // Drop all cart frames. On the third turn also lose the final done event after the text arrived.
      const text = (await response.text()).replace(/event: cart\ndata: .*\n\n/g, '');
      return new Response(++chats === 3 ? text.split('event: done')[0] : text);
    }
  };
  runInNewContext(readFileSync(new URL('../public/app.js', import.meta.url), 'utf8'), context);
  await t.waitFor(() => assert.equal(get('cart-count').textContent, '0 items'));
  const idle = () => t.waitFor(() => assert.equal(get('send').disabled, false));
  const send = message => {
    get('message').value = message;
    get('composer').onsubmit({ preventDefault() {} });
    return idle();
  };
  return { get, send, idle, bearer, headers, context, get poll() { return poll; }, get reloaded() { return reloaded; } };
}

test('Replace cart click updates the sidebar and saved cart without placing an order', async t => {
  const { get, send, idle, headers } = await browser(t, { ...profile, diet: 'nonveg', budget: 500 });
  const actions = get('quick-actions');
  const click = async label => {
    const action = actions.children.find(node => node.textContent === label);
    assert.ok(action, 'Missing button ' + label);
    action.onclick();
    await idle();
  };
  await send('Order two Dabeli');
  await send('Show alternatives');
  await click('Chole Bhature (Combo)');
  assert.equal(get('cart-total').textContent, '₹184');
  assert.equal(get('checkout').disabled, true);
  assert.match(get('cart-status').textContent, /Awaiting/);
  await click('Replace cart');
  assert.equal(get('cart-count').textContent, '1 item');
  assert.equal(get('cart-total').textContent, '₹286');
  assert.equal(get('checkout').disabled, false);
  assert.equal(actions.children[0].textContent, 'Yes, confirm');
  const cart = await (await fetch(app.url + '/api/cart', { headers })).json();
  assert.deepEqual(cart.items.map(item => item.name), ['Chole Bhature (Combo)']);
  assert.equal(cart.total, 286);
  assert.equal((await (await fetch(app.url + '/api/orders', { headers })).json()).latest, null);
});

test('the sidebar recovers missing cart frames, a truncated stream and external cart updates', async t => {
  const page = await browser(t, profile, true);
  const { get, send, idle, headers, bearer, context, poll } = page;
  await send('find a dosa');
  assert.equal(get('cart-count').textContent, '0 items');
  const actions = get('quick-actions');
  assert.ok(actions.children[0]?.textContent.toLowerCase().includes('dosa'));
  actions.children[0].onclick();
  await idle();
  assert.equal(get('cart-count').textContent, '1 item');
  assert.equal(actions.children[0]?.textContent, 'Yes, confirm');
  await send('make it two');
  assert.equal(get('cart-count').textContent, '2 items');
  assert.equal(actions.hidden, true);
  await send('show my cart');
  assert.equal(actions.hidden, false);
  const external = await chat(app.url, bearer, 'make it three');
  poll();
  await t.waitFor(() => assert.equal(get('cart-count').textContent, '3 items'));
  assert.equal(actions.hidden, true);

  const removed = await fetch(app.url + '/api/cart/items', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ dish_id: external.cart.items[0].id, mode: 'remove' })
  });
  assert.equal(removed.status, 200);
  context.window.dispatchEvent(new Event('focus'));
  await t.waitFor(() => assert.equal(get('cart-count').textContent, '0 items'));
  assert.equal(get('checkout').disabled, true);
  assert.equal((await fetch(app.url + '/api/auth/logout', { method: 'POST', headers })).status, 204);
  poll();
  await t.waitFor(() => assert.equal(page.reloaded, true));
  assert.equal(page.poll, undefined);
});

test('a quantity button cannot edit a different item after a concurrent cart change', async () => {
  const token = await makeEvalUser(app.url, profile);
  const original = await chat(app.url, token, 'order a dosa');
  const newer = await chat(app.url, token, 'make it two');
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const response = await fetch(app.url + '/api/chat', {
    method: 'POST', headers, body: JSON.stringify({ message: 'Remove item 1', expected_revision: original.cart.revision })
  });
  const events = await response.text();
  assert.ok(!events.includes('add_to_cart'));
  assert.deepEqual(await (await fetch(app.url + '/api/cart', { headers })).json(), newer.cart);
});
