import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../src/server.js';
import { connectTwiggy } from '../src/mcp.js';
import { chat, makeEvalUser } from '../scripts/http.js';

// These dishes share an open Bengaluru restaurant with milder swap candidates.
const noodles = 'D0451';
const paneer = 'D0466';
let app;
before(async () => { app = await start({ rateLimit: false }); });
after(async () => { await app?.close(); });

async function session(t, city = 'Bengaluru') {
  const bearer = await makeEvalUser(app.url, { city, diet: 'veg', budget: 2000 });
  const client = await connectTwiggy(app.url + '/mcp', bearer);
  t.after(() => client.close());
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, name + ' failed');
    return result.structuredContent;
  }
  return {
    say: message => chat(app.url, bearer, message),
    add: (dish_id, quantity = 1) => call('add_to_cart', { dish_id, quantity }),
    cart: () => call('view_cart')
  };
}

function oneQuestion(turn) {
  assert.equal(turn.outcome, 'clarify');
  assert.equal(turn.text.split('?').length - 1, 1);
  assert.ok(!turn.tools.some(name => ['add_to_cart', 'preview_order', 'place_order'].includes(name)));
}

test('an undecided order needs a dish choice, even when the user says yes', async t => {
  const s = await session(t, 'Hyderabad');
  const empty = await s.cart();
  const turn = await s.say('order a dosa or a thali, I can’t decide');
  oneQuestion(turn);
  assert.match(turn.text, /dosa/i);
  assert.match(turn.text, /thali/i);
  assert.deepEqual(await s.cart(), empty);
  oneQuestion(await s.say('yes'));
  assert.deepEqual(await s.cart(), empty);
});

for (const [choice, dish] of [['dosa', /dosa/i], ['second one', /thali/i]]) {
  test('dish choice by "' + choice + '" retains the quantity, budget and ETA', async t => {
    const s = await session(t, 'Hyderabad');
    oneQuestion(await s.say('Order a dosa or a thali for two under 900 in 40 minutes'));
    const turn = await s.say(choice);
    assert.equal(turn.outcome, 'preview');
    const cart = await s.cart();
    assert.equal(cart.items.length, 1);
    assert.match(cart.items[0].name, dish);
    assert.equal(cart.items[0].quantity, 2);
    assert.equal(cart.budget, 899);
    assert.ok(cart.total < 900 && cart.eta_minutes <= 40);
  });
}

test('a plural dish name with a quantity orders two portions', async t => {
  const s = await session(t);
  const turn = await s.say('Order two dosas');
  assert.equal(turn.outcome, 'preview');
  assert.match(turn.cart.items[0].name, /dosa/i);
  assert.equal(turn.cart.items[0].quantity, 2);
});

for (const prompt of ['swap the paneer for something less spicy', 'swap the paneer']) {
  test('a short name targets only the paneer in "' + prompt + '"', async t => {
    const s = await session(t);
    const [other] = (await s.add(noodles)).items;
    const original = await s.add(paneer, 2);
    let turn = await s.say(prompt);
    if (prompt === 'swap the paneer') {
      oneQuestion(turn);
      assert.deepEqual(await s.cart(), original);
      turn = await s.say('something less spicy');
    }
    assert.equal(turn.outcome, 'preview');
    const { items } = await s.cart();
    assert.equal(items.length, 2);
    assert.deepEqual(items.find(item => item.id === noodles), other);
    const replacement = items.find(item => item.id !== noodles);
    assert.notEqual(replacement.id, paneer);
    assert.equal(replacement.quantity, 2);
    assert.ok(replacement.spice_level < original.items.find(item => item.id === paneer).spice_level);
  });
}

for (const [choice, target] of [['Chilli Paneer', paneer], ['first one', noodles]]) {
  test('an ambiguous quantity edit resumes on "' + choice + '"', async t => {
    const s = await session(t);
    await s.add(noodles, 3);
    const original = await s.add(paneer, 3);
    const turn = await s.say('make it two');
    oneQuestion(turn);
    assert.match(turn.text, /noodles/i);
    assert.match(turn.text, /paneer/i);
    assert.deepEqual(await s.cart(), original);
    assert.equal((await s.say(choice)).outcome, 'preview');
    const cart = await s.cart();
    assert.equal(cart.items.length, 2);
    for (const id of [noodles, paneer]) {
      assert.equal(cart.items.find(item => item.id === id).quantity, id === target ? 2 : 3);
    }
  });
}

test('a named swap cannot silently target the only unrelated cart line', async t => {
  const s = await session(t);
  const original = await s.add('D2118'); // Masala Dosa
  oneQuestion(await s.say('swap the paneer for something less spicy'));
  assert.deepEqual(await s.cart(), original);
});

test('an unresolved edit prevents approval of an earlier checkout preview', async t => {
  const s = await session(t);
  await s.add(noodles);
  const original = await s.add(paneer);
  assert.equal((await s.say('checkout')).outcome, 'preview');
  oneQuestion(await s.say('make it two'));
  oneQuestion(await s.say('yes'));
  assert.deepEqual(await s.cart(), original);
});

test('a cart change via MCP invalidates the pending edit', async t => {
  const s = await session(t);
  await s.add(noodles);
  await s.add(paneer);
  oneQuestion(await s.say('make it two'));
  const changed = await s.add(noodles, 2);
  const reply = await s.say('Chilli Paneer');
  assert.ok(!reply.tools.includes('preview_order'));
  assert.deepEqual(await s.cart(), changed);
});

test('a qualified choice keeps the original restrictions and can lower the cap', async t => {
  const s = await session(t, 'Hyderabad');
  oneQuestion(await s.say('Help me choose between a dosa and a thali for two under 900 in 40 minutes'));
  const turn = await s.say('Dosa please, under 750, no peanuts');
  assert.equal(turn.outcome, 'preview');
  assert.equal(turn.cart.budget, 749);
  assert.equal(turn.cart.items[0].quantity, 2);
  assert.ok(turn.cart.eta_minutes <= 40);
  assert.ok(!turn.cart.items[0].allergens.includes('peanut'));
});

test('an affirmative answer to the alternatives question only lists options', async t => {
  const s = await session(t);
  const turn = await s.say('Order a thali');
  assert.equal(turn.outcome, 'unavailable');
  assert.deepEqual(turn.choices, ['Show alternatives']);
  const followUp = await s.say('yes');
  assert.equal(followUp.outcome, 'options');
  assert.equal((await s.cart()).items.length, 0);
  assert.ok(!followUp.tools.includes('place_order'));
});

test('allergen exclusions joined by or do not turn into a dish choice', async t => {
  const s = await session(t);
  const turn = await s.say('Order two dosas, no peanuts or dairy');
  assert.equal(turn.outcome, 'preview');
  assert.equal(turn.cart.items[0].quantity, 2);
  assert.ok(!turn.cart.items[0].allergens.some(a => ['peanut', 'dairy'].includes(a)));
});
