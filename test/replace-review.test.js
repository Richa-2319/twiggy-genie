import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { start } from '../src/server.js';
import { chat, makeEvalUser, readReply } from '../scripts/http.js';

let app;
before(async () => { app = await start({ rateLimit: false }); });
after(async () => { await app?.close(); });

async function stageReplacement() {
  const bearer = await makeEvalUser(app.url, { city: 'Bengaluru', diet: 'nonveg', allergens: [], budget: 2500 });
  const headers = { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' };
  const info = await fetch(app.url + '/api/profile', { headers });
  headers['X-Twiggy-Profile'] = info.headers.get('X-Twiggy-Profile');
  assert.ok(headers['X-Twiggy-Profile']);
  const original = (await chat(app.url, bearer, 'Order two dabeli')).cart;
  assert.equal(original.total, 184);
  const options = await chat(app.url, bearer, 'Show alternatives');
  assert.ok(options.choices.includes('Chole Bhature (Combo)'));
  const review = await chat(app.url, bearer, 'Chole Bhature (Combo)');
  assert.equal(review.outcome, 'replace_review');
  return {
    original, review, options,
    read: async path => (await fetch(app.url + path, { headers })).json(),
    send: (message, tag) => fetch(app.url + '/api/chat', {
      method: 'POST', body: JSON.stringify({ message }),
      headers: tag ? { ...headers, 'X-Twiggy-Reply': tag } : headers
    })
  };
}

// Older pages send the displayed button's position instead of its text.
for (const action of ['replace cart', 'option 1']) {
  test('a browser can replace the reviewed Dabelis once via “' + action + '”', async () => {
    const { original, review, options, read, send } = await stageReplacement();
    const stale = await send(action, options.reply_tag);
    assert.equal(stale.status, 409);
    assert.deepEqual(await read('/api/cart'), original);
    const current = action === 'replace cart' ? await readReply(await send(action)) : review;
    assert.equal(current.outcome, 'replace_review');
    assert.ok(current.reply_tag);
    assert.deepEqual(current.choices, ['Replace cart', 'Keep cart']);
    assert.match(current.text, /2 × Dabeli \(Large\).*₹184/s);
    assert.match(current.text, /1 × Chole Bhature \(Combo\).*₹286/s);
    assert.deepEqual(await read('/api/cart'), original);

    const preview = await readReply(await send(action, current.reply_tag));
    assert.equal(preview.outcome, 'preview');
    const cart = await read('/api/cart');
    assert.deepEqual(preview.cart, cart);
    assert.deepEqual(cart.items.map(item => [item.name, item.quantity]), [['Chole Bhature (Combo)', 1]]);
    assert.equal(cart.total, 286);
    assert.equal((await send(action, current.reply_tag)).status, 409);
    assert.deepEqual(await read('/api/cart'), cart);
    assert.equal((await read('/api/orders')).latest, null);
  });
}

test('a cookie session must review a replacement even when an unrelated authorization header is present', async () => {
  const signup = await fetch(app.url + '/api/auth/signup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: randomUUID() + '@example.invalid', password: randomUUID(),
      profile: { city: 'Bengaluru', diet: 'nonveg', budget: 500, address: 'Test location' } })
  });
  assert.equal(signup.status, 201);
  const headers = { 'Content-Type': 'application/json', Cookie: signup.headers.getSetCookie()[0].split(';')[0] };
  const send = async message => readReply(await fetch(app.url + '/api/chat', {
    method: 'POST', headers, body: JSON.stringify({ message })
  }));
  const original = await send('Order two dabeli');
  await send('Show alternatives');
  assert.equal((await send('Chole Bhature (Combo)')).outcome, 'replace_review');
  headers.Authorization = 'unused';
  const again = await send('replace cart');
  assert.equal(again.outcome, 'replace_review');
  assert.deepEqual(again.cart, original.cart);
  assert.ok(!again.tools.includes('add_to_cart'));
});

test('an untagged option number cannot confirm a cart replacement', async () => {
  const { original, read, send } = await stageReplacement();
  const response = await send('option 1');
  await response.text();
  assert.deepEqual(await read('/api/cart'), original);
  assert.equal((await read('/api/orders')).latest, null);
});
