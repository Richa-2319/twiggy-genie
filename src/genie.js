import { connectTwiggy } from './mcp.js';
import { approval, foodChoices, interpret, matchingIndexes, mergeFilters, parseEdit } from './language.js';

function summary(cart) {
  return cart.items.map(item => item.quantity + ' × ' + item.name).join(', ') + ' from ' + cart.restaurant.name +
    ' · ₹' + cart.total + ' · ' + cart.eta_minutes + ' min';
}

function reply(text, outcome, extra = {}) {
  return { text, outcome, cost_usd: 0, ...extra };
}

export async function respond({ user, bearer, message, expectedRevision, endpoint, store, emit }) {
  const mcp = await connectTwiggy(endpoint, bearer);
  const state = store.chat(user.id);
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
      dishes: options.map(dish => dish.id), labels: options.map(dish => dish.name), filters, revision, portions, expires: Date.now() + 5 * 60_000
    } });
    return reply(options.map((dish, index) => (index + 1) + '. ' + dish.name + ' · ₹' + (dish.price * portions) +
      ' · ' + dish.eta_minutes + ' min').join('\n') + '\nWhich should I add to your cart?', 'options', { choices: options.map(dish => dish.name) });
  }

  function ask(question, revision) {
    const current = { revision, expires: Date.now() + 5 * 60_000, ...question };
    store.saveChat(user.id, { question: current });
    const choices = question.labels ?? [];
    const list = choices.map((label, i) => (i + 1) + '. ' + label).join('\n');
    return reply(question.prompt + (list ? '\n' + list : ''), 'clarify', { choices });
  }

  async function editCart(cart, edit, selectedId) {
    if (!cart.items.length) return reply('Your cart is empty. What would you like to add?', 'clarify');
    const { mode, source, count, desired, mild, filters } = edit;
    const matches = source ? matchingIndexes(source, cart.items.map(item => item.name)).map(i => cart.items[i]) : cart.items;
    if (mode === 'set' && (count < 1 || count > 50)) {
      return reply('I can set 1–50 portions, or remove the dish. What would you like?', 'clarify');
    }
    const target = selectedId ? cart.items.find(item => item.id === selectedId) :
      matches.length === 1 ? matches[0] : null;
    if (!target) {
      const items = matches.length ? matches : cart.items;
      const prompt = matches.length ? 'Which dish would you like to change?' :
        'I couldn’t match that item in your cart. Which dish did you mean?';
      return ask({ kind: 'target', prompt, edit, ids: items.map(item => item.id),
        labels: items.map(item => item.name) }, cart.revision);
    }

    const change = { mode, dish_id: target.id, expected_revision: cart.revision };
    if (mode === 'set') {
      Object.assign(change, filters, { quantity: count });
    } else if (mode === 'replace') {
      const maxSpice = mild ? target.spice_level - 1 : undefined;
      if ((!desired && !mild) || maxSpice < 1) {
        const prefix = maxSpice < 1 ? 'That dish is already at the mildest spice level. ' : '';
        return ask({ kind: 'replacement', edit, id: target.id,
          prompt: prefix + 'What would you like instead of ' + target.name + '?' }, cart.revision);
      }
      const available = Math.min(filters.max_total ?? Infinity, cart.budget) - cart.total + target.line_total;
      const result = await use('get_menu', { ...filters, restaurant_id: target.restaurant_id,
        dish_query: desired, max_spice_level: maxSpice ?? filters.max_spice_level });
      const candidates = result.dishes.filter(dish => dish.id !== target.id && dish.price * target.quantity <= available);
      // Keep existing lines separate whenever the menu offers a fresh choice.
      const item = candidates.find(dish => !cart.items.some(line => line.id === dish.id)) ?? candidates[0];
      if (!item) return reply('I couldn’t find a compatible swap within your cart budget. Would you like a different dish?', 'unavailable');
      Object.assign(change, filters, { dish_id: item.id, replace_dish_id: target.id, quantity: target.quantity,
        max_spice_level: cart.items.length === 1 ? maxSpice ?? filters.max_spice_level : undefined });
    }
    const updated = await use('add_to_cart', change);
    return updated.items.length ? await preview({ expected_revision: updated.revision }) :
      reply('I removed ' + target.name + '. Your cart is empty.', 'cart_updated');
  }

  try {
    if (/^approve budget[.! ]*$/i.test(message.trim()) && state.bulk) {
      store.saveChat(user.id, { pending: null });
      const { id, portions, spend, filters, revision } = state.bulk;
      const updated = await use('add_to_cart', { ...filters, dish_id: id, quantity: portions,
        budget_override: spend, expected_revision: revision });
      return await preview({ expected_revision: updated.revision });
    }
    const affirmative = approval.test(message.trim());
    if (affirmative && !state.alternative) {
      if (state.question && state.question.expires > Date.now()) return ask(state.question, state.question.revision);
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
    if (state.options && state.options.expires > Date.now()) {
      const { dishes: options, labels = options, filters, revision, portions } = state.options;
      const matches = matchingIndexes(message, labels);
      if (matches.length === 1) {
        const updated = await use('add_to_cart', { ...filters, dish_id: options[matches[0]], quantity: portions, expected_revision: revision });
        return await preview({ expected_revision: updated.revision });
      }
      if (matches.length > 1 || /^(?:option |the )?(?:\d+|first|second|third)(?: one)?$/i.test(message.trim())) {
        store.saveChat(user.id, { options: state.options });
        return reply('Which of the listed options should I add?', 'clarify', { choices: labels });
      }
    }
    const wantsAlternatives = affirmative || /^(?:(?:show|find|suggest)(?: me)? (?:some )?alternatives|option 1)[.! ]*$/i.test(message.trim());
    if (wantsAlternatives && state.alternative && state.alternative.expires > Date.now()) {
      const { filters, remaining, portions, revision, restaurant } = state.alternative;
      const perPortion = Math.floor(remaining / portions);
      if (perPortion < 1) return reply('There is no remaining budget for that quantity. How many portions would you like?', 'clarify');
      const result = await use('search_restaurants', { ...filters, max_total: perPortion, query: restaurant, limit: 6 });
      const matches = result.restaurants.flatMap(candidate => candidate.dishes);
      return offer(matches, filters, revision, portions);
    }
    let plan = interpret(message);
    const { text } = plan;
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

    const cart = await use('view_cart');
    // A quantity button references a position in one specific rendering of the cart.
    if (expectedRevision !== undefined && expectedRevision !== cart.revision) {
      return reply('Your cart changed. Please check the updated quantities before editing.', 'unavailable');
    }
    const question = state.question;
    const edit = parseEdit(plan);
    const freshRequest = /^(?:please )?(?:order|get|show|find|suggest|remove|swap|replace|change|make)\b/.test(text);
    if (question && !freshRequest) {
      if (question.revision !== cart.revision || question.expires <= Date.now()) {
        return reply('That choice is out of date. I left your cart unchanged. What would you like now?', 'clarify');
      }
      if (question.kind === 'replacement') {
        if (!plan.name && !plan.mild) return ask(question, cart.revision);
        const next = { ...question.edit, desired: plan.name, mild: plan.mild,
          filters: mergeFilters(question.edit.filters, plan.filters) };
        return await editCart(cart, next, question.id);
      }
      let indexes = matchingIndexes(text, question.labels);
      // Interpret a qualified choice such as “dosa under ₹250, no dairy” with the original limits.
      if (!indexes.length && question.kind === 'food' && plan.name && foodChoices(text).length < 2 &&
          !/\b(?:not|instead of|except|skip|don.t)\b/.test(text) && !text.startsWith('no ')) {
        indexes = matchingIndexes(plan.name, question.labels);
      }
      if (indexes.length !== 1) return ask(question, cart.revision);
      const index = indexes[0];
      if (question.kind === 'target') return await editCart(cart, question.edit, question.ids[index]);
      const filters = mergeFilters(question.request.filters, plan.filters);
      plan = { ...question.request, ...question.foods[index], filters, text };
    } else if (edit) {
      return await editCart(cart, edit);
    } else {
      const foods = foodChoices(text);
      if (foods.length > 1) {
        const { filters, restaurant, quantity, mild, spicy, browse } = plan;
        return ask({ kind: 'food', foods, labels: foods.map(item => { const name = item.name ?? item.cuisine; return name[0].toUpperCase() + name.slice(1); }),
          prompt: 'Which would you prefer?', request: { filters, restaurant, quantity, mild, spicy, browse } }, cart.revision);
      }
    }
    const { filters } = plan;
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
      return reply('I couldn’t find ' + focus + ' that fits your delivery, diet, allergy, and budget settings. Would you like to see alternatives?', 'unavailable', { choices: ['Show alternatives'] });
    }
    if (plan.browse) return offer(options, filters, cart.revision, portions);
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
