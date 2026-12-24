import { connectTwiggy } from './mcp.js';
import { dishById, eligible, restaurantById } from './catalog.js';
import { approval, browseIntent, foodChoices, interpret, matchingIndexes, mergeFilters, optionNumber, parseEdit } from './language.js';

function summary(cart) {
  return cart.items.map(item => item.quantity + ' × ' + item.name).join(', ') + ' from ' + cart.restaurant.name +
    ' · ₹' + cart.total + ' · ' + cart.eta_minutes + ' min';
}

function reply(text, outcome, extra = {}) {
  return { text, outcome, cost_usd: 0, ...extra };
}

function unchangedCart(cart, id, portions) {
  return cart.items.length === 1 && cart.items[0].id === id && cart.items[0].quantity === portions;
}

export async function respond({ user, bearer, message, expectedRevision, review, endpoint, store, emit, model }) {
  const mcp = await connectTwiggy(endpoint, bearer);
  const state = store.chat(user.id);
  const startsOrder = /^(?:please )?(?:order|get|add)\b/i.test(message);
  const replace = /^(?:yes,? |please )?replace (?:(?:my |the )?cart|it)(?: please)?[.! ]*$/i.test(message);
  const requestReplacement = replace || /^(?:please )?replace (?:the |my )?cart with /i.test(message);
  // Keep replacement searches read-only through clarifications, refinements and alternative offers.
  const replaceCart = requestReplacement || (state.replaceCart === true && !startsOrder);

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

  function dishesFrom(result) {
    return result.restaurants.flatMap(restaurant =>
      restaurant.dishes.map(dish => ({ ...dish, restaurant_name: restaurant.name })));
  }

  // The profile, diet and allergy checks stay active even when diagnosing an empty search.
  // Only offer another search when the catalogue establishes that it can return a dish.
  async function noMatch(cart, filters, portions, focus) {
    const cap = Math.min(cart.budget, filters.max_total ?? Infinity);
    const cheapest = await use('search_restaurants', { ...filters, max_total: undefined,
      sort: 'price', limit: 1, dishes_per_restaurant: 1 });
    const minimum = cheapest.restaurants[0]?.min_price;
    if (!minimum) {
      const constraints = [filters.max_eta_minutes && filters.max_eta_minutes + ' min delivery',
        (filters.min_spice_level > 1 || filters.max_spice_level < 5) && 'spice level'].filter(Boolean);
      const reason = constraints.length ? ' with your ' + constraints.join(' and ') + ' limits' : '';
      return reply('No open restaurant in ' + user.profile.city + ' has a dish matching your food preferences' +
        reason + '. I kept your diet and allergy restrictions in place.', 'unavailable');
    }
    const total = minimum * portions;
    let label = 'Show alternatives';
    let message = 'I couldn’t find ' + (focus ?? 'an addition to your cart') + ' within those limits. ';
    if (total > cap) {
      message = 'The lowest matching price in ' + user.profile.city + ' is ₹' + minimum +
        (portions > 1 ? ' per portion (₹' + total + ' for ' + portions + ')' : '') + '. Your limit is ₹' + cap + '. ';
      if (portions > 1 && minimum <= cap) {
        portions = 1;
        label = 'Show one portion';
      } else if (total <= cart.budget) {
        filters = { ...filters, max_total: total };
        label = 'Browse up to ₹' + total;
      } else {
        return reply(message + 'Nothing was added or charged.', 'unavailable');
      }
    } else if (cart.restaurant) {
      message += 'Your cart is from ' + cart.restaurant.name + ' with ₹' + (cart.budget - cart.total) +
        ' left. You can browse across ' + user.profile.city + ' without changing it. ';
    }
    store.saveChat(user.id, { replaceCart, alternative: {
      filters, portions, revision: cart.revision, label, expires: Date.now() + 5 * 60_000
    } });
    return reply(message + (label === 'Show alternatives' ? 'Would you like to see alternatives?' : label + '?'),
      'unavailable', { choices: [label] });
  }

  async function offer(matches, filters, cart, portions, subject = {}, intro = '', recommendation) {
    const { revision, restaurant } = cart;
    const remaining = Math.min(cart.budget, filters.max_total ?? Infinity) - cart.total;
    const incompatible = cart.items.some(item => !eligible(item, restaurant, user.profile, filters));
    const replaces = item => restaurant && (replaceCart || restaurant.id !== item.restaurant_id ||
      item.price * portions > remaining || incompatible);
    const seen = new Set();
    const options = matches.filter(item => {
      if (seen.has(item.name) || (replaces(item) && unchangedCart(cart, item.id, portions))) return false;
      seen.add(item.name);
      return true;
    }).slice(0, 3);
    if (!options.length) return reply('That’s already in your cart. No other dish matched these limits. Your cart is unchanged.', 'unavailable');
    const replacements = options.map(item => replaces(item) ? item.restaurant_name : null);
    if (recommendation && model?.recommend) {
      const suggestion = await model.recommend(recommendation, options.map(dish => dish.name));
      if (suggestion) {
        emit('model', { name: 'Qwen2.5 · 0.5B', recommendation: true });
        intro = suggestion + '\n';
      }
    }
    store.saveChat(user.id, { replaceCart, options: {
      dishes: options.map(dish => dish.id), labels: options.map(dish => dish.name),
      prices: options.map(dish => dish.price * portions), times: options.map(dish => dish.eta_minutes),
      filters, revision, portions, subject, replacements, expires: Date.now() + 5 * 60_000
    } });
    return reply(intro + options.map((dish, index) => (index + 1) + '. ' + dish.name + ' · ₹' + (dish.price * portions) +
      ' · ' + dish.eta_minutes + ' min' + (replacements[index] ? ' · replaces cart' : '')).join('\n') +
      (replacements.some(Boolean) ? '\nWhich would you like? I’ll ask before replacing your cart.' : '\nWhich should I add to your cart?'),
    'options', { choices: options.map(dish => dish.name) });
  }

  function reviewReplacement(cart, choice, intro = '') {
    const dish = dishById.get(choice.id);
    const restaurant = restaurantById.get(dish.restaurant_id);
    const next = choice.portions + ' × ' + dish.name + ' from ' + restaurant.name + ' · ₹' + dish.price * choice.portions;
    store.saveChat(user.id, { switchCart: { ...choice, expires: Date.now() + 5 * 60_000 } });
    // Older pages render choices by position and only retain a review tag for visible actions.
    return reply(intro + 'Your cart has ' + summary(cart) + '. Replace the entire cart with ' + next +
      '? Choose “Replace cart” or “Keep cart”. You’ll still review before ordering.',
    'replace_review', { choices: ['Replace cart', 'Keep cart'] });
  }

  function ask(question, revision) {
    const current = { revision, expires: Date.now() + 5 * 60_000, ...question };
    store.saveChat(user.id, { replaceCart, question: current });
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
    const choice = state.switchCart;
    const keep = /^keep (?:my |the )?cart[.! ]*$/i.test(message);
    const button = choice && /^option [12]$/i.test(message) ? optionNumber(message) : null;
    const showReview = /^show (?:my |the )?cart[.! ]*$/i.test(message);
    if (choice && (replace || keep || affirmative || button || showReview)) {
      if (keep || button === 2) {
        store.saveChat(user.id, {});
        return reply('I kept your current cart.', 'declined');
      }
      const cart = await use('view_cart');
      if (cart.revision !== choice.revision || unchangedCart(cart, choice.id, choice.portions)) {
        store.saveChat(user.id, {});
        return reply('Your cart already matches that dish or has changed. Ask for replacements again.', 'unavailable');
      }
      // A lost review can be shown again, never inferred from a bare yes or another tab.
      const approved = replace ? review === 'verified' || review === 'api' : button === 1 && review === 'verified';
      if (!approved || choice.expires <= Date.now()) {
        const reason = choice.expires <= Date.now() ? 'That review expired. Please check the details again. ' :
          affirmative ? 'Please choose “Replace cart” to switch dishes. ' :
            showReview ? '' : 'Please confirm the replacement on this page. ';
        return reviewReplacement(cart, choice, reason);
      }
      const updated = await use('add_to_cart', { ...choice.filters, mode: 'replace_cart',
        dish_id: choice.id, quantity: choice.portions, expected_revision: choice.revision });
      store.saveChat(user.id, {});
      const result = await preview({ expected_revision: updated.revision });
      result.text = 'Cart replaced. ' + result.text;
      return result;
    }
    const exploring = ['preference', 'cuisine', 'budget'].includes(state.question?.kind);
    if (affirmative && state.options && state.options.expires > Date.now()) {
      return reply('Please choose a dish by name or number. Which one would you like?', 'clarify', { choices: state.options.labels });
    }
    if (affirmative && !state.alternative && !exploring) {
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
        const index = matches[0];
        const restaurant = state.options.replacements?.[index];
        if (restaurant) {
          const cart = await use('view_cart');
          if (cart.revision !== revision) return reply('Your cart changed. Please choose again.', 'unavailable');
          if (unchangedCart(cart, options[index], portions)) return reply('That’s already in your cart. Nothing changed.', 'unavailable');
          return reviewReplacement(cart, { id: options[index], portions, filters, revision });
        }
        const updated = await use('add_to_cart', { ...filters, dish_id: options[index], quantity: portions, expected_revision: revision });
        return await preview({ expected_revision: updated.revision });
      }
      if (matches.length > 1 || /^(?:(?:option |the )\d+|\d|first|second|third)(?: one)?$/i.test(message.trim())) {
        store.saveChat(user.id, state);
        return reply('Which of the listed options should I add?', 'clarify', { choices: labels });
      }
    }
    const wantsAlternatives = affirmative || /^(?:(?:show|find|suggest)(?: me)? (?:some )?alternatives|option 1)[.! ]*$/i.test(message.trim());
    if (state.alternative && (wantsAlternatives || message.trim().toLowerCase() === state.alternative.label?.toLowerCase())) {
      const { portions, revision, label = 'Show alternatives', expires } = state.alternative;
      const cart = await use('view_cart');
      if (cart.revision !== revision || expires <= Date.now()) {
        return reply('Your options changed or expired. Please ask for fresh suggestions.', 'unavailable');
      }
      if (label !== 'Show alternatives' && !/^option 1$/i.test(message.trim()) && message.trim().toLowerCase() !== label.toLowerCase()) {
        store.saveChat(user.id, state);
        return reply('Select “' + label + '” to change the search. Your cart is unchanged.', 'clarify', { choices: [label] });
      }
      const filters = mergeFilters(cart.restrictions ?? {}, state.alternative.filters);
      const perPortion = Math.floor(Math.min(cart.budget, filters.max_total ?? Infinity) / portions);
      if (perPortion < 1) return await noMatch(cart, filters, portions);
      const result = await use('search_restaurants', { ...filters, max_total: perPortion, limit: 20 });
      const matches = dishesFrom(result);
      if (!matches.length) return await noMatch(cart, filters, portions);
      return await offer(matches, filters, cart, portions);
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
    // A replacement request without a current review starts browsing. It never clears the cart.
    if (requestReplacement && !cart.items.length) return reply('Your cart is empty. What would you like to add?', 'clarify');
    const edit = requestReplacement ? null : parseEdit(plan);
    const freshRequest = /^(?:please )?(?:order|get|show|find|suggest|remove|swap|replace|change|make)\b/.test(text);
    if (question && !freshRequest && !exploring) {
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
      if (optionNumber(text) !== null) delete plan.filters.max_total;
      const filters = mergeFilters(question.request.filters, plan.filters);
      plan = { ...question.request, ...question.foods[index], filters, text };
    } else if (edit) {
      return await editCart(cart, edit);
    }
    if (replaceCart) plan.browse = true;
    let intent = requestReplacement ? 'popular' : browseIntent(text);
    let interpreted = false;
    const following = exploring && !startsOrder;
    const refining = state.options && !startsOrder;
    if (following || refining) {
      const prior = following ? question : state.options;
      if (prior.revision !== cart.revision || prior.expires <= Date.now()) {
        return reply('Those choices expired or your cart changed. Please ask for fresh suggestions.', 'unavailable');
      }
      if (following) {
        const indexes = matchingIndexes(text, question.labels);
        if (indexes.length > 1 && question.kind === 'cuisine') {
          return ask({ ...question, labels: indexes.map(index => question.labels[index]),
            prompt: 'Which of these cuisines sounds good?' }, cart.revision);
        }
        if (indexes.length === 1 && !(question.kind === 'budget' && plan.filters.max_total !== undefined)) {
          if (optionNumber(text) !== null) delete plan.filters.max_total;
          const index = indexes[0];
          if (question.kind === 'preference') intent = ['cuisines', 'popular', 'budget'][index];
          if (question.kind === 'cuisine') {
            plan.cuisine = question.labels[index];
            plan.name = undefined;
          }
          if (question.kind === 'budget') plan.filters.max_total = cart.budget;
        }
      }
      if (refining && prior.prices && ['fast', 'cheap'].includes(intent) &&
          /\b(?:which|of these|of those|among them|one of them)\b/.test(text) &&
          !plan.name && !plan.cuisine && !plan.restaurant && !plan.spicy && !plan.mild &&
          !plan.filters.diet && !plan.filters.exclude_allergens.length && !plan.filters.max_eta_minutes && plan.filters.max_total === undefined) {
        const values = intent === 'fast' ? prior.times : prior.prices;
        const i = values.indexOf(Math.min(...values));
        store.saveChat(user.id, state);
        const result = intent === 'fast' ? 'arrives soonest' : 'costs the least';
        return reply('Of those options, ' + prior.labels[i] + ' ' + result + ' at ₹' + prior.prices[i] +
          ' · ' + prior.times[i] + ' min. Which dish would you like?', 'options', { choices: prior.labels });
      }
      plan.quantity ??= prior.portions;
      plan.filters = mergeFilters(prior.filters, plan.filters);
      plan.browse = true;
    }
    const foods = foodChoices(text);
    if (foods.length > 1 && (!question || freshRequest || exploring)) {
      const { filters, restaurant, quantity, mild, spicy, browse } = plan;
      return ask({ kind: 'food', foods, labels: foods.map(item => {
        const name = item.name ?? item.cuisine;
        return name[0].toUpperCase() + name.slice(1);
      }), prompt: 'Which would you prefer?', request: { filters, restaurant, quantity, mild, spicy, browse } }, cart.revision);
    }
    let { filters } = plan;
    const hasConstraint = plan.name || plan.restaurant || plan.cuisine || plan.mild || plan.spicy ||
      filters.diet || filters.max_total !== undefined || filters.max_eta_minutes || filters.exclude_allergens.length;
    const portions = plan.quantity ?? 1;

    // Only open-ended language is delegated. A model prediction can guide a search, never a cart write.
    if (!plan.name && !plan.restaurant && !plan.cuisine && !plan.mild && !plan.spicy && !filters.diet &&
        !intent && !affirmative && plan.hint && !/^(?:order|get|show|find)(?: me)?(?: something)?$/.test(plan.hint)) {
      const prediction = await model?.infer(plan.hint, following ? question.kind : refining ? 'dish choices' : undefined);
      if (prediction) {
        emit('model', { name: 'Qwen2.5 · 0.5B' });
        interpreted = true;
        intent = prediction;
      }
      if (/\b(?:sweet|meetha|mithai)\b/.test(plan.hint)) intent = 'sweet';
      plan.browse = true;
    }
    if (intent === 'budget' && filters.max_total === undefined && !plan.name && !plan.cuisine) {
      return ask({ kind: 'budget', filters, portions, labels: ['Use ₹' + cart.budget],
        prompt: 'What’s your total budget in rupees? You can type an amount up to ₹' + cart.budget + '.' }, cart.revision);
    }
    if (!hasConstraint && (intent === 'help' || intent === 'hello' ||
        (!following && !refining && (!intent || intent === 'unclear') && !/^(?:suggest|recommend|show|browse|find)\b/.test(text)))) {
      const intro = intent === 'help' ? 'I can suggest meals, update your cart and track orders. You confirm before I order. ' :
        intent === 'hello' ? 'Hi! Let’s find you something to eat. ' : '';
      return ask({ kind: 'preference', filters, portions, labels: ['By cuisine', 'By dish', 'By budget'],
        prompt: intro + 'How would you like to choose?' }, cart.revision);
    }
    const listCuisines = intent === 'cuisines' && !plan.name && !plan.cuisine;
    if (!hasConstraint || listCuisines || ['popular', 'fast', 'cheap', 'budget'].includes(intent)) plan.browse = true;
    if (!plan.cuisine && !plan.name) {
      plan.cuisine = { sweet: 'Desserts', healthy: 'Healthy', snack: 'Street Food' }[intent];
    }
    if (refining && !listCuisines && !plan.name && !plan.cuisine && !plan.restaurant) {
      Object.assign(plan, state.options.subject);
    }
    if (portions < 1 || portions > 50 || (filters.max_total !== undefined && (filters.max_total < 1 || filters.max_total > 100_000))) {
      return reply('What quantity and budget should I use? I can handle 1–50 portions and a positive budget.', 'clarify');
    }
    // Browsing considers a complete meal anywhere in the city. A direct add still has
    // to fit the current restaurant and the funds remaining in the existing cart.
    if (cart.restaurant) filters = mergeFilters(cart.restrictions ?? {}, filters);
    const cap = Math.min(cart.budget, filters.max_total ?? Infinity);
    const bulkReview = !plan.browse && !cart.items.length && portions >= 8 && plan.name && filters.max_total === undefined;
    const remaining = plan.browse ? cap : cap - cart.total;
    if (remaining < portions && !bulkReview) return await noMatch(cart, filters, portions, plan.name ?? plan.cuisine);
    const searchArgs = {
      ...filters, query: plan.browse ? plan.restaurant : cart.restaurant?.name ?? plan.restaurant, cuisine: plan.cuisine,
      dish_query: plan.name, limit: 20, dishes_per_restaurant: ['fast', 'cheap'].includes(intent) ? 25 : 8,
      max_total: bulkReview ? undefined : Math.floor(remaining / portions), sort: plan.spicy ? 'eta' : 'rating'
    };
    const result = await use('search_restaurants', searchArgs);
    if (listCuisines && result.restaurants.length) {
      const labels = [...new Set(result.restaurants.map(restaurant => restaurant.cuisine))].sort();
      const context = cart.restaurant ? 'You have ₹' + (cart.budget - cart.total) + ' left at ' + cart.restaurant.name +
        '. I’ll ask before replacing your cart. ' : '';
      return ask({ kind: 'cuisine', filters, portions, labels,
        prompt: context + 'Which cuisine would you like to explore in ' + user.profile.city + '?' }, cart.revision);
    }
    const options = dishesFrom(result);
    options.sort((a, b) => bulkReview || intent === 'cheap' ? a.price - b.price :
      intent === 'fast' ? a.eta_minutes - b.eta_minutes : b.rating - a.rating || a.eta_minutes - b.eta_minutes);
    const item = options[0];
    if (!item) return await noMatch(cart, filters, portions, plan.name ?? plan.restaurant ?? plan.cuisine);
    if (plan.browse) {
      const intro = intent === 'fast' ? 'Here are the quickest deliveries.\n' : intent === 'cheap' ?
        'Here are the lowest prices.\n' : plan.cuisine === 'Desserts' ? 'Here are a few sweet options.\n' :
          plan.cuisine ? 'Here’s what I found for ' + plan.cuisine + '.\n' : '';
      const { name, cuisine, restaurant } = plan;
      const recommend = interpreted || intent === 'popular' || (following && question.kind === 'cuisine');
      const hint = recommend && !['cheap', 'fast'].includes(intent) ? cuisine ?? plan.hint : undefined;
      return await offer(options, filters, cart, portions, { name, cuisine, restaurant }, intro, hint);
    }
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
