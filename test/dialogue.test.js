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

function dishSuggestions(turn) {
  assert.equal(turn.outcome, 'options');
  assert.ok(turn.choices?.length > 0);
  assert.ok(!turn.tools.some(name => ['add_to_cart', 'preview_order', 'place_order'].includes(name)));
}

test('answering “a cuisine” advances to real cuisines and waits for a dish selection', async t => {
  const s = await session(t);
  const opening = await s.say('I am hungry');
  oneQuestion(opening);
  const cuisines = await s.say('a cuisine');
  oneQuestion(cuisines);
  assert.notEqual(cuisines.text, opening.text);
  assert.ok(cuisines.choices?.includes('South Indian'));
  const dishes = await s.say('South Indian');
  dishSuggestions(dishes);
  assert.equal((await s.cart()).items.length, 0);
  const choice = await s.say(dishes.choices[0]);
  assert.equal(choice.outcome, 'preview');
  assert.equal(choice.cart.restaurant.cuisine, 'South Indian');
  assert.equal(choice.cart.items[0].name, dishes.choices[0]);
  assert.ok(!choice.tools.includes('place_order'));
});

test('a standalone cuisine request supports numbered selections from compatible restaurants', async t => {
  const s = await session(t);
  const cuisines = await s.say('a cuisine');
  oneQuestion(cuisines);
  const available = ['South Indian', 'Desserts', 'Chinese', 'North Indian', 'Street Food'];
  assert.ok(cuisines.choices?.length > 1);
  assert.ok(cuisines.choices.every(label => available.includes(label)));
  dishSuggestions(await s.say('option 2'));
  const choice = await s.say('option 1');
  assert.equal(choice.outcome, 'preview');
  assert.equal(choice.cart.restaurant.cuisine, cuisines.choices[1]);
});

test('the cuisine quick action and the first cuisine button lead to dish suggestions', async t => {
  const s = await session(t);
  const opening = await s.say('something nice');
  oneQuestion(opening);
  assert.match(opening.choices?.[0] ?? '', /cuisine/i);
  const cuisines = await s.say('option 1');
  oneQuestion(cuisines);
  assert.ok(cuisines.choices?.length > 0);
  assert.notDeepEqual(cuisines.choices, opening.choices);
  dishSuggestions(await s.say('option 1'));
  assert.equal((await s.cart()).items.length, 0);
});

test('asking for a dish shows choices without changing the cart', async t => {
  const s = await session(t);
  dishSuggestions(await s.say('a dish'));
  assert.equal((await s.cart()).items.length, 0);
});

test('a budget reply in rupees limits the cart instead of setting a portion count', async t => {
  const s = await session(t);
  oneQuestion(await s.say('something within a budget'));
  dishSuggestions(await s.say('300 rupees'));
  const choice = await s.say('option 1');
  assert.equal(choice.outcome, 'preview');
  assert.equal(choice.cart.budget, 300);
  assert.ok(choice.cart.total <= 300);
  assert.equal(choice.cart.items[0].quantity, 1);
});

test('anything after a vague request offers dishes and yes alone cannot order one', async t => {
  const s = await session(t);
  oneQuestion(await s.say('something nice'));
  dishSuggestions(await s.say('anything'));
  const turn = await s.say('yes');
  assert.ok(!turn.tools.some(name => ['add_to_cart', 'preview_order', 'place_order'].includes(name)));
  assert.equal((await s.cart()).items.length, 0);
});

test('a cart change through MCP invalidates the pending cuisine selection', async t => {
  const s = await session(t);
  const cuisines = await s.say('a cuisine');
  oneQuestion(cuisines);
  assert.ok(cuisines.choices?.length > 0);
  const changed = await s.add(noodles);
  const turn = await s.say('option 1');
  assert.ok(!turn.tools.some(name => ['add_to_cart', 'preview_order', 'place_order'].includes(name)));
  assert.notEqual(turn.outcome, 'options');
  assert.deepEqual(await s.cart(), changed);
});

test('a comparison refers to the displayed dishes and preserves the same numbered choices', async t => {
  const s = await session(t);
  const listed = await s.say('Show South Indian food');
  dishSuggestions(listed);
  const times = [...listed.text.matchAll(/· (\d+) min/g)].map(match => Number(match[1]));
  const fastest = times.indexOf(Math.min(...times));
  const compared = await s.say('Which of these arrives soonest?');
  assert.deepEqual(compared.choices, listed.choices);
  assert.ok(compared.text.includes(listed.choices[fastest]));
  assert.equal((await s.cart()).items.length, 0);
  const turn = await s.say('option ' + (fastest + 1));
  assert.equal(turn.cart.items[0].name, listed.choices[fastest]);
});

test('a price refinement keeps the original dish and the user’s stricter limits', async t => {
  const s = await session(t);
  dishSuggestions(await s.say('Show dosas under 500, no peanuts'));
  const cheaper = await s.say('under ₹400');
  dishSuggestions(cheaper);
  assert.ok(cheaper.choices.every(name => /dosa/i.test(name)));
  const selected = await s.say('option 1');
  assert.equal(selected.cart.budget, 399);
  assert.ok(!selected.cart.items[0].allergens.includes('peanut'));
});

test('branching from cuisine browsing to a food choice preserves browse mode and restrictions', async t => {
  const s = await session(t, 'Hyderabad');
  oneQuestion(await s.say('Show cuisines under 750 for two, no peanuts'));
  oneQuestion(await s.say('a dosa or a thali'));
  const dishes = await s.say('1');
  dishSuggestions(dishes);
  const selected = await s.say('option 1');
  assert.equal(selected.cart.budget, 749);
  assert.equal(selected.cart.items[0].quantity, 2);
  assert.ok(!selected.cart.items[0].allergens.includes('peanut'));
});

test('an unavailable named dish with a price cannot stage an unrelated meal', async t => {
  const s = await session(t);
  const turn = await s.say('pizza under ₹300');
  assert.equal(turn.outcome, 'unavailable');
  assert.equal((await s.cart()).items.length, 0);
});

test('model-guided browsing uses eligible dish names and cannot authorize cart or order writes', async t => {
  const model = {
    async infer(hint) {
      assert.equal(hint, 'a bite to munch on');
      return 'snack';
    },
    async recommend(hint, names) {
      assert.equal(hint, 'Street Food');
      return 'My pick is ' + names[0] + '.';
    },
    stop() {}
  };
  const server = await start({ rateLimit: false, model });
  t.after(() => server.close());
  const token = await makeEvalUser(server.url, { city: 'Bengaluru', diet: 'veg', budget: 650 });
  const turn = await chat(server.url, token, 'A bite to munch on under ₹300, no peanuts');
  dishSuggestions(turn);
  assert.ok(turn.text.startsWith('My pick is ' + turn.choices[0] + '.'));
  assert.equal(turn.frames.filter(frame => frame.event === 'model').length, 2);
  assert.equal(turn.cart.items.length, 0);
  const yes = await chat(server.url, token, 'yes');
  assert.ok(!yes.tools.includes('place_order'));
  const selection = await chat(server.url, token, 'option 1');
  assert.equal(selection.outcome, 'preview');
  assert.equal(selection.cart.restaurant.cuisine, 'Street Food');
  assert.equal(selection.cart.budget, 299);
  assert.ok(!selection.cart.items[0].allergens.includes('peanut'));
  assert.equal(selection.cart.items[0].veg_type, 'veg');
});
