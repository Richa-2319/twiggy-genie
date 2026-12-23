import { dishes, restaurants, normalizeAllergen } from './catalog.js';
import { connectTwiggy } from './mcp.js';

const dishNames = [...new Set(dishes.map(dish => dish.name.replace(/ \((Regular|Combo|Large|Special)\)$/i, '').toLowerCase()))]
  .sort((a, b) => b.length - a.length);
const cuisineNames = [...new Set(restaurants.map(restaurant => restaurant.cuisine))];
const knownAllergens = 'peanuts?|groundnuts?|tree[ _-]?nuts?|nuts?|dairy|milk|lactose|eggs?|gluten|wheat|soy(?:a)?|shellfish|prawns?|shrimp';
const approval = /^(?:yes(?:,? (?:please|place (?:it|the order)|confirm))?|confirm(?: the order)?|haan|go ahead)[.! ]*$/i;
const numbers = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

function quantity(text) {
  const match = text.match(/\b(?:make (?:it|that)|change (?:it|that) to|for|(?:order|get|add)(?: me)?)\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/) ??
    text.match(/^(\d+|one|two|three|four|five|six|seven|eight|nine|ten)(?=\s)/);
  return match && (numbers[match[1]] ?? Number(match[1]));
}

function interpret(raw) {
  const text = raw.toLowerCase().replace(/biryanis\b/g, 'biryani');
  const cap = text.match(/(?:under|below|within|up to|at most|max(?:imum)?|budget(?: of| is)?)\s*(?:₹|rs\.?\s*)?\s*(\d[\d,]*)(?![\d,]|\s*(?:minutes?|mins?))/i);
  const etaLimit = text.match(/\b(\d+)\s*(?:minutes?|mins?)\b/);
  const allergyTerms = new Set();
  const allergyPattern = new RegExp('(?:\\b(?:no|without|avoid|allergic to)\\s+(' + knownAllergens +
    '(?:\\s*(?:,|and|or)\\s*(?:' + knownAllergens + '))*)|\\b(' + knownAllergens + ')[ -]free\\b)', 'gi');
  for (const match of text.matchAll(allergyPattern)) {
    for (const entry of (match[1] || match[2]).split(/\s*(?:,|\band\b|\bor\b)\s*/)) {
      const allergen = normalizeAllergen(entry);
      for (const value of allergen === 'nuts' ? ['peanut', 'tree_nut'] : [allergen]) allergyTerms.add(value);
    }
  }
  let diet;
  if (/\bjain\b/.test(text)) diet = 'jain';
  else if (/\b(?:eggetarian|eggitarian)\b/.test(text)) diet = 'eggetarian';
  else if (!/\bnon[ -]?veg/.test(text) && /\b(?:veg|vegetarian|shakahari)\b/.test(text)) diet = 'veg';
  const cuisine = cuisineNames.find(name => new RegExp('\\b' + name.toLowerCase() + '\\b').test(text)) ??
    (/\bdessert\b/.test(text) ? 'Desserts' : undefined);
  const name = dishNames.find(name => text.includes(name)) ??
    (/\bchicken biryani\b/.test(text) ? 'chicken biryani' : /\b(?:paneer|biryani|dosa|noodles|thali|khichdi|chaat|salad)\b/.exec(text)?.[0]);
  const restaurant = restaurants.find(restaurant => text.includes(restaurant.name.toLowerCase()))?.name ??
    text.match(/\bfrom\s+([^,.!?]+?)(?=\s+(?:under|within|for two|please|with no)\b|$|[,!?\.])/)?.[1]?.trim();
  const mild = /\b(?:mild|less spicy|not spicy|low spice|light lunch)\b/.test(text);
  const spicy = !mild && /\b(?:spicy|teekha|tikha)\b/.test(text);
  let budget = cap ? Number(cap[1].replaceAll(',', '')) : undefined;
  if (budget && /(?:under|below)/i.test(cap[0])) budget -= 1;
  const filters = {
    diet, exclude_allergens: [...allergyTerms], max_total: budget,
    max_eta_minutes: etaLimit ? Number(etaLimit[1]) : undefined,
    min_spice_level: spicy ? 4 : undefined, max_spice_level: mild ? 2 : undefined
  };
  return { text, name, restaurant, cuisine, quantity: quantity(text), filters, mild, spicy };
}

function summary(cart) {
  return cart.items.map(item => item.quantity + ' × ' + item.name).join(', ') + ' from ' + cart.restaurant.name +
    ' · ₹' + cart.total + ' · ' + cart.eta_minutes + ' min';
}

function reply(text, outcome, extra = {}) {
  return { text, outcome, cost_usd: 0, ...extra };
}

export async function respond({ user, bearer, message, endpoint, store, emit }) {
  const mcp = await connectTwiggy(endpoint, bearer);
  const state = store.chat(user.id);
  const choicePattern = /^(?:option |the |i.ll take (?:option |the )?)?(1|2|3|first|second|third)(?: one)?[.! ]*$/i;
  const choiceIndex = { '1': 0, first: 0, '2': 1, second: 1, '3': 2, third: 2 };
  async function use(name, args = {}) {
    emit('tool', { name, status: 'running' });
    try {
      const result = await mcp.callTool({ name, arguments: args });
      if (result.isError) {
        let detail;
        try { detail = JSON.parse(result.content[0].text); } catch { detail = {}; }
        throw Object.assign(new Error(detail.message ?? 'Twiggy could not complete this tool call.'), { code: detail.code });
      }
      emit('tool', { name, status: 'done' });
      if (name === 'add_to_cart' || name === 'view_cart') emit('cart', result.structuredContent);
      if (name === 'preview_order') emit('cart', result.structuredContent.cart);
      if (['place_order', 'track_order', 'cancel_order'].includes(name)) emit('order', result.structuredContent);
      return result.structuredContent;
    } catch (error) {
      emit('tool', { name, status: 'error' });
      throw error;
    }
  }

  async function preview(args = {}) {
    const result = await use('preview_order', args);
    store.saveChat(user.id, { pending: {
      id: result.confirmation_id, high: result.requires_extra_confirmation, revision: result.cart.revision
    } });
    const question = result.requires_extra_confirmation ?
      'This is above ₹2,000' + (result.cart.total > result.cart.profile_budget ?
        ' and your usual ₹' + result.cart.profile_budget + ' budget' : '') + '. Reply “yes” if you want to review the final confirmation.' :
      'Reply “yes” to place this order, or tell me what to change.';
    return reply(summary(result.cart) + '. ' + question, result.requires_extra_confirmation ? 'high_total' : 'preview');
  }

  function offer(matches, filters, revision, portions) {
    const seen = new Set();
    const options = matches.filter(item => {
      if (seen.has(item.name)) return false;
      seen.add(item.name);
      return true;
    }).slice(0, 3);
    if (!options.length) return reply('I couldn’t find another dish within those restrictions. Which preference would you like to change?', 'unavailable');
    store.saveChat(user.id, { options: {
      dishes: options.map(dish => dish.id), filters, revision, portions, expires: Date.now() + 5 * 60_000
    } });
    return reply(options.map((dish, index) => (index + 1) + '. ' + dish.name + ' · ₹' + (dish.price * portions) +
      ' · ' + dish.eta_minutes + ' min').join('\n') + '\nWhich option would you like?', 'options');
  }

  try {
    if (/^approve budget[.! ]*$/i.test(message.trim()) && state.bulk) {
      store.saveChat(user.id, { pending: null });
      const { id, portions, spend, filters, revision } = state.bulk;
      const updated = await use('add_to_cart', { ...filters, dish_id: id, quantity: portions,
        budget_override: spend, expected_revision: revision });
      return await preview({ expected_revision: updated.revision });
    }
    if (approval.test(message.trim())) {
      if (!state.pending) return reply('What would you like me to confirm? I can show your cart first.', 'clarify');
      store.saveChat(user.id, { ...state, pending: null });
      if (state.pending.high) {
        return await preview({ confirmation_id: state.pending.id, high_total_acknowledged: true, expected_revision: state.pending.revision });
      }
      const order = await use('place_order', { confirmation_id: state.pending.id });
      await use('view_cart');
      return reply('Order placed with ' + order.cart.restaurant.name + '. I’ll track it here as it progresses.', 'ordered');
    }

    store.saveChat(user.id, { pending: null });
    const choice = message.trim().match(choicePattern);
    if (choice && state.options && state.options.expires > Date.now()) {
      const { dishes: options, filters, revision, portions } = state.options;
      const selected = options[choiceIndex[choice[1].toLowerCase()]];
      if (!selected) return reply('Which of the listed dishes would you like?', 'clarify');
      const updated = await use('add_to_cart', { ...filters, dish_id: selected, quantity: portions, expected_revision: revision });
      return await preview({ expected_revision: updated.revision });
    }
    const wantsAlternatives = /^(?:show|find|suggest)(?: me)? (?:some )?alternatives[.! ]*$/i.test(message.trim());
    if (wantsAlternatives && state.alternative && state.alternative.expires > Date.now()) {
      const { filters, remaining, portions, revision, restaurant } = state.alternative;
      const perPortion = Math.floor(remaining / portions);
      if (perPortion < 1) return reply('There is no remaining budget for that quantity. How many portions would you like?', 'clarify');
      const result = await use('search_restaurants', { ...filters, max_total: perPortion, query: restaurant, limit: 6 });
      const matches = result.restaurants.flatMap(candidate => candidate.dishes);
      return offer(matches, filters, revision, portions);
    }
    const plan = interpret(message);
    const { text, filters } = plan;
    if (/^(?:no|no thanks|not now|don.t order|stop)[.! ]*$/.test(text.trim())) {
      return reply('Checkout stopped. Your cart is still available if you want to edit it.', 'declined');
    }
    if (/\b(?:track|where is|status)\b/.test(text) || /\bcancel (?:my |the )?(?:order|delivery)\b/.test(text)) {
      const id = text.match(/[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/)?.[0];
      const cancel = /\bcancel\b/.test(text);
      const order = await use(cancel ? 'cancel_order' : 'track_order', { order_id: id });
      return reply(cancel ? 'Your order has been canceled.' : 'Your order is ' + order.status.toLowerCase().replaceAll('_', ' ') + '.', cancel ? 'canceled' : 'tracking');
    }
    if (/\b(?:usual|last order|order again)\b/.test(text)) {
      const order = await use('track_order');
      const cart = await use('view_cart');
      const item = order.cart.items[0];
      if (cart.items.length || order.cart.items.length !== 1) {
        return reply('Your last order was ' + summary(order.cart) + '. Which dish would you like to add?', 'clarify');
      }
      const updated = await use('add_to_cart', { dish_id: item.id, quantity: item.quantity, expected_revision: cart.revision });
      return await preview({ expected_revision: updated.revision });
    }
    if (/\b(?:checkout|check out|show (?:my |the )?cart|preview (?:my |the )?order)\b/.test(text)) {
      const cart = await use('view_cart');
      if (!cart.items.length) return reply('Your cart is empty. What would you like to order?', 'clarify');
      return await preview({ expected_revision: cart.revision });
    }

    const change = /\b(?:make (?:it|that)|swap|replace|remove|change (?:it|that)|less spicy)\b/.test(text);
    const cart = await use('view_cart');
    if (change) {
      const target = cart.items.length === 1 ? cart.items[0] :
        cart.items.find(item => text.includes(item.name.toLowerCase().split(' (')[0]));
      if (!target) return reply('Which dish would you like to change?', 'clarify');
      if (/\bremove\b/.test(text)) {
        const updated = await use('add_to_cart', { dish_id: target.id, mode: 'remove', expected_revision: cart.revision });
        return updated.items.length ? await preview({ expected_revision: updated.revision }) :
          reply('I removed ' + target.name + '. Your cart is empty.', 'cart_updated');
      }
      if (plan.quantity !== null && /\b(?:make|change)\b/.test(text)) {
        const updated = await use('add_to_cart', { dish_id: target.id, mode: 'set',
          quantity: plan.quantity, expected_revision: cart.revision, ...filters });
        return await preview({ expected_revision: updated.revision });
      }
      const replacement = text.split(/\b(?:for|with|to)\b/).slice(1).join(' ');
      const desired = replacement ? interpret(replacement).name : undefined;
      const maxSpice = plan.mild ? target.spice_level - 1 : undefined;
      if (maxSpice !== undefined && maxSpice < 1) return reply('This dish is already at the mildest spice level. Which dish would you like instead?', 'clarify');
      if (!desired && maxSpice === undefined) return reply('What would you like me to swap it for?', 'clarify');
      const result = await use('get_menu', { restaurant_id: target.restaurant_id, dish_query: desired,
        ...filters, max_spice_level: maxSpice ?? filters.max_spice_level });
      const available = cart.budget - cart.total + target.line_total;
      const item = result.dishes.find(dish => dish.id !== target.id && dish.price * target.quantity <= available);
      if (!item) return reply('I couldn’t find a compatible swap within your cart budget. Would you like a different dish?', 'unavailable');
      const updated = await use('add_to_cart', { ...filters, max_spice_level: maxSpice ?? filters.max_spice_level,
        dish_id: item.id, replace_dish_id: target.id, quantity: target.quantity, mode: 'replace', expected_revision: cart.revision });
      return await preview({ expected_revision: updated.revision });
    }

    const hasConstraint = plan.name || plan.restaurant || plan.cuisine || plan.mild || plan.spicy ||
      filters.diet || filters.max_total !== undefined || filters.max_eta_minutes || filters.exclude_allergens.length;
    if (!hasConstraint) {
      return reply('What are you in the mood for—a cuisine, a dish, or something within a budget?', 'clarify');
    }
    const portions = plan.quantity ?? 1;
    if (portions < 1 || portions > 50 || (filters.max_total !== undefined && filters.max_total < 1)) {
      return reply('What quantity and budget should I use? I can handle 1–50 portions and a positive budget.', 'clarify');
    }
    const cap = Math.min(cart.budget, filters.max_total ?? Infinity);
    const bulkReview = !cart.items.length && portions >= 8 && plan.name && filters.max_total === undefined;
    const remaining = cap - cart.total;
    if (remaining <= 0) return reply('Your cart is at its budget. Which item should I change to make room?', 'clarify');
    const searchArgs = {
      ...filters, query: cart.restaurant?.name ?? plan.restaurant, cuisine: plan.cuisine,
      dish_query: plan.name, limit: 20, dishes_per_restaurant: 8,
      max_total: bulkReview ? undefined : Math.floor(remaining / portions), sort: plan.spicy ? 'eta' : 'rating'
    };
    if (searchArgs.max_total === 0) return reply('That quantity doesn’t fit the remaining cart budget. How many portions would you like?', 'clarify');
    const result = await use('search_restaurants', searchArgs);
    const options = result.restaurants.flatMap(restaurant => restaurant.dishes);
    options.sort((a, b) => bulkReview ? a.price - b.price : b.rating - a.rating || a.eta_minutes - b.eta_minutes);
    const item = options[0];
    if (!item) {
      const focus = plan.name ?? plan.restaurant ?? plan.cuisine ?? 'a match';
      store.saveChat(user.id, { alternative: {
        filters, remaining, portions, revision: cart.revision,
        restaurant: cart.restaurant?.name, expires: Date.now() + 5 * 60_000
      } });
      return reply('I couldn’t find ' + focus + ' that fits your delivery, diet, allergy, and budget settings. Would you like to see alternatives?', 'unavailable');
    }
    const browseOnly = /^(?:find|show|suggest|recommend|browse|what (?:is|are)|what can)\b/.test(text.trim());
    if (browseOnly) return offer(options, filters, cart.revision, portions);
    const spend = item.price * portions;
    if (bulkReview && spend > cap) {
      const proposed = item.name + ' for ' + portions + ' comes to ₹' + spend + ', above your usual ₹' + cap + ' budget.';
      store.saveChat(user.id, { pending: null, bulk: { id: item.id, portions, spend, filters, revision: cart.revision } });
      return reply(proposed + ' Should I use ₹' + spend + ' as the budget for this order? Reply “approve budget” to continue.', spend > 2000 ? 'high_total_budget' : 'budget_review');
    }
    const updated = await use('add_to_cart', { ...filters, dish_id: item.id, quantity: portions, expected_revision: cart.revision });
    return await preview({ expected_revision: updated.revision });
  } catch (error) {
    if (error.code) return reply(error.message, 'unavailable');
    throw error;
  } finally {
    await mcp.close();
  }
}
