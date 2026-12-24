import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../src/server.js';
import { connectTwiggy } from '../src/mcp.js';
import { chat, makeEvalUser } from '../scripts/http.js';

let app;
before(async () => { app = await start({ rateLimit: false }); });
after(async () => { await app?.close(); });

async function session(t, profile = {}) {
  const bearer = await makeEvalUser(app.url, { city: 'Bengaluru', diet: 'veg', budget: 500, ...profile });
  const client = await connectTwiggy(app.url + '/mcp', bearer);
  t.after(() => client.close());
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, name + ' failed');
    return result.structuredContent;
  }
  return {
    say: message => chat(app.url, bearer, message),
    cart: () => call('view_cart'),
    remove: dish_id => call('add_to_cart', { mode: 'remove', dish_id }),
    async latestOrder() {
      const response = await fetch(app.url + '/api/orders', { headers: { Authorization: 'Bearer ' + bearer } });
      assert.equal(response.status, 200);
      return (await response.json()).latest;
    }
  };
}

// This dosa leaves ₹228 in the cart, less than the cheapest dish at its restaurant.
async function browseWithDosa(t, cuisine = 'Street Food') {
  const s = await session(t);
  assert.equal((await s.say('order a dosa')).outcome, 'preview');
  await s.say('no');
  const original = await s.cart();
  assert.equal(original.restaurant.cuisine, 'South Indian');
  assert.equal(original.budget - original.total, 228);
  assert.equal((await s.say('I am hungry')).outcome, 'clarify');
  const cuisines = await s.say('option 1');
  assert.equal(cuisines.outcome, 'clarify');
  assert.ok(cuisines.choices.includes('Street Food'));
  assert.ok(cuisines.choices.includes('South Indian'));
  const dishes = await s.say(cuisine);
  assert.equal(dishes.outcome, 'options');
  assert.ok(dishes.choices.length > 0);
  assert.deepEqual(await s.cart(), original);
  return { s, original, dishes };
}

test('browsing another cuisine leaves the cart intact through a bare yes and keep cart', async t => {
  const { s, original } = await browseWithDosa(t);
  const review = await s.say('option 1');
  assert.equal(review.outcome, 'replace_review');
  assert.deepEqual(await s.cart(), original);
  const yes = await s.say('yes');
  assert.ok(!yes.tools.includes('place_order'));
  assert.deepEqual(await s.cart(), original);
  await s.say('keep cart');
  assert.deepEqual(await s.cart(), original);
  assert.equal(await s.latestOrder(), null);
});

test('explicit cart replacement produces a new preview and still needs checkout approval', async t => {
  const { s, original, dishes } = await browseWithDosa(t);
  assert.equal((await s.say('option 1')).outcome, 'replace_review');
  const preview = await s.say('replace cart');
  assert.equal(preview.outcome, 'preview');
  assert.deepEqual(preview.cart, await s.cart());
  assert.equal(preview.cart.items.length, 1);
  assert.equal(preview.cart.items[0].name, dishes.choices[0]);
  assert.equal(preview.cart.restaurant.cuisine, 'Street Food');
  assert.notEqual(preview.cart.restaurant.id, original.restaurant.id);
  assert.ok(preview.cart.total <= original.budget);
  assert.equal(await s.latestOrder(), null);
});

test('an intervening MCP cart change prevents replacement from a stale review', async t => {
  const { s, original } = await browseWithDosa(t);
  assert.equal((await s.say('option 1')).outcome, 'replace_review');
  const changed = await s.remove(original.items[0].id);
  const result = await s.say('replace cart');
  assert.notEqual(result.outcome, 'preview');
  assert.deepEqual(await s.cart(), changed);
  assert.equal(await s.latestOrder(), null);
});

test('the current dish is never offered as an identical replacement', async t => {
  const { original, dishes } = await browseWithDosa(t, 'South Indian');
  assert.ok(!dishes.choices.includes(original.items[0].name));
});

test('a replacement request after a lost review starts with choices and keeps the cart until approved', async t => {
  const s = await session(t, { diet: 'nonveg', budget: 2500 });
  const original = (await s.say('order two dabeli')).cart;
  const choices = await s.say('replace cart');
  assert.equal(choices.outcome, 'options');
  assert.ok(choices.choices.includes('Chole Bhature (Combo)'));
  assert.equal((await s.say('Chole Bhature (Combo)')).outcome, 'replace_review');
  assert.equal((await s.say('Show my cart')).outcome, 'replace_review');
  assert.deepEqual(await s.cart(), original);
  const result = await s.say('replace my cart');
  assert.equal(result.outcome, 'preview');
  assert.equal(result.cart.items[0].name, 'Chole Bhature (Combo)');
  assert.equal(result.cart.total, 286);
  assert.equal(await s.latestOrder(), null);
});

test('clarifying a whole-cart replacement cannot silently add a second portion', async t => {
  const s = await session(t, { diet: 'nonveg' });
  const original = (await s.say('Order a dabeli')).cart;
  const question = await s.say('Replace my cart with Dabeli or Pav Bhaji');
  assert.equal(question.outcome, 'clarify');
  const turn = await s.say('option 1');
  assert.ok(!turn.tools.includes('add_to_cart'));
  assert.deepEqual(await s.cart(), original);
  const missing = await s.say('Replace my cart with pizza');
  assert.deepEqual(missing.choices, ['Show alternatives']);
  const options = await s.say('Show alternatives');
  assert.equal(options.outcome, 'options');
  assert.ok(!options.choices.includes(original.items[0].name));
  assert.equal((await s.say('option 1')).outcome, 'replace_review');
  assert.deepEqual(await s.cart(), original);
});

test('a same-restaurant dish that fits only as a replacement also needs explicit approval', async t => {
  const { s, original, dishes } = await browseWithDosa(t, 'South Indian');
  // The top-ranked Medu Vada and the original dosa both come from Sweet Corner 85.
  const index = dishes.choices.indexOf('Medu Vada');
  assert.ok(index >= 0);
  const review = await s.say('option ' + (index + 1));
  assert.equal(review.outcome, 'replace_review');
  assert.deepEqual(await s.cart(), original);
  const preview = await s.say('replace cart');
  assert.equal(preview.outcome, 'preview');
  assert.equal(preview.cart.restaurant.id, original.restaurant.id);
  assert.equal(preview.cart.items.length, 1);
  assert.equal(preview.cart.items[0].name, 'Medu Vada');
  assert.ok(preview.cart.total + original.total > original.budget);
  assert.equal(await s.latestOrder(), null);
});

for (const answer of ['1 please', '1.']) {
  test('a preference choice of “' + answer + '” does not impose a ₹1 budget', async t => {
    const s = await session(t);
    await s.say('I am hungry');
    const cuisines = await s.say(answer);
    assert.equal(cuisines.outcome, 'clarify');
    assert.ok(cuisines.choices.includes('South Indian'));
    assert.equal((await s.say('South Indian')).outcome, 'options');
    const preview = await s.say('option 1');
    assert.equal(preview.outcome, 'preview');
    assert.equal(preview.cart.budget, 500);
  });
}

test('Bengaluru nonveg ₹500 can browse cuisines and genuine alternatives with an existing cart', async t => {
  const s = await session(t, { diet: 'nonveg', allergens: [] });
  const empty = await s.say('By cuisine');
  assert.ok(empty.choices.includes('Street Food'));
  const original = (await s.say('order a dosa')).cart;
  await s.say('no');
  await s.say('hi');
  const cuisines = await s.say('By cuisine');
  assert.deepEqual(cuisines.choices, empty.choices);
  assert.match(cuisines.text, /₹228 left/);
  const missing = await s.say('order a pizza');
  assert.deepEqual(missing.choices, ['Show alternatives']);
  const alternative = await s.say('Show alternatives');
  assert.equal(alternative.outcome, 'options');
  assert.ok(alternative.choices.length > 0);
  assert.deepEqual(await s.cart(), original);
  assert.equal((await s.say('option 1')).outcome, 'replace_review');
  assert.deepEqual(await s.cart(), original);
  assert.equal(await s.latestOrder(), null);
});

test('an unaffordable profile limit reports an actual minimum without offering an empty search', async t => {
  const s = await session(t, { budget: 150, city: 'Hyderabad' });
  await s.say('hi');
  const turn = await s.say('option 1');
  assert.equal(turn.outcome, 'unavailable');
  assert.match(turn.text, /₹184/);
  assert.match(turn.text, /₹150/);
  assert.ok(!turn.choices?.length);
  assert.equal((await s.cart()).total, 0);
});

test('a requested limit is raised only after choosing a clearly priced search within the profile cap', async t => {
  const s = await session(t);
  const turn = await s.say('Show cuisines under ₹50');
  assert.deepEqual(turn.choices, ['Browse up to ₹92']);
  assert.equal((await s.say('yes')).outcome, 'clarify');
  const options = await s.say('option 1');
  assert.equal(options.outcome, 'options');
  assert.equal((await s.cart()).total, 0);
  assert.equal((await s.say('option 1')).cart.total, 92);
});

test('a large party can opt into browsing one portion without altering the current cart', async t => {
  const s = await session(t);
  await s.say('I am hungry for 10');
  const results = await s.say('By cuisine');
  assert.deepEqual(results.choices, ['Show one portion']);
  assert.equal((await s.say('Show one portion')).outcome, 'options');
  assert.equal((await s.cart()).items.length, 0);
  const preview = await s.say('option 1');
  assert.equal(preview.cart.items[0].quantity, 1);
});

test('a stale alternatives prompt cannot act on an edited cart', async t => {
  const s = await session(t);
  const original = (await s.say('order a dosa')).cart;
  const missing = await s.say('order a pizza');
  assert.deepEqual(missing.choices, ['Show alternatives']);
  await s.remove(original.items[0].id);
  const stale = await s.say('option 1');
  assert.equal(stale.outcome, 'unavailable');
  assert.equal((await s.cart()).items.length, 0);
});

test('browsing with an existing cart preserves diet, allergens, spice, ETA and the earlier price ceiling', async t => {
  const s = await session(t, { diet: 'nonveg', allergens: [] });
  const original = await s.say('Order something spicy and vegetarian under ₹300, no peanuts, in 30 minutes.');
  assert.equal(original.outcome, 'preview');
  await s.say('hi');
  const list = await s.say('option 1');
  assert.equal(list.outcome, 'clarify');
  assert.ok(list.choices.length);
  const dishes = await s.say('option 1');
  assert.equal(dishes.outcome, 'options');
  assert.equal((await s.say('option 1')).outcome, 'replace_review');
  const preview = await s.say('replace cart');
  assert.equal(preview.outcome, 'preview');
  assert.notEqual(preview.cart.items[0].id, original.cart.items[0].id);
  assert.equal(preview.cart.budget, 299);
  const item = preview.cart.items[0];
  assert.equal(item.veg_type, 'veg');
  assert.ok(!item.allergens.includes('peanut'));
  assert.ok(item.spice_level >= 4 && item.eta_minutes <= 30 && preview.cart.total <= 299);
});
