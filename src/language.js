import { dishes, restaurants, normalizeAllergen } from './catalog.js';

const dishNames = [...new Set(dishes.map(dish => dish.name.replace(/ \((Regular|Combo|Large|Special)\)$/i, '').toLowerCase()))]
  .sort((a, b) => b.length - a.length);
const cuisineNames = [...new Set(restaurants.map(restaurant => restaurant.cuisine))];
const knownAllergens = 'peanuts?|groundnuts?|tree[ _-]?nuts?|nuts?|dairy|milk|lactose|eggs?|gluten|wheat|soy(?:a)?|shellfish|prawns?|shrimp';
export const approval = /^(?:yes(?:,? (?:please|place (?:it|the order)|confirm))?|confirm(?: the order)?|haan|go ahead)[.! ]*$/i;
const numbers = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

function quantity(text) {
  const match = text.match(/\b(?:make (?:it|that)|change (?:it|that) to|for|(?:order|get|add)(?: me)?)\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/) ??
    text.match(/^(\d+|one|two|three|four|five|six|seven|eight|nine|ten)(?=\s)/);
  return match && (numbers[match[1]] ?? Number(match[1]));
}

function normalize(raw) {
  return raw.trim().toLowerCase().replace(/\b(dosa|thali|biryani|paratha|idli|vada|salad|roll|brownie|bowl|jamun|chaat|khichdi|dessert|custard|chikki|puri)s\b/g, '$1');
}

function food(text) {
  const cuisine = cuisineNames.find(name => new RegExp('\\b' + name.toLowerCase() + '\\b').test(text)) ??
    (/\bdessert\b/.test(text) ? 'Desserts' : undefined);
  const name = dishNames.find(name => text.includes(name)) ??
    (/\bchicken biryani\b/.test(text) ? 'chicken biryani' :
      /\b(?:paneer|biryani|dosa|noodles|thali|khichdi|chaat|salad|paratha|idli|vada|brownie|custard|roll|manchurian|fried rice|pizza|burger|pasta|sandwich|sushi|momos|ice cream)\b/.exec(text)?.[0]);
  return { name, cuisine };
}

export function interpret(raw) {
  const text = normalize(raw);
  const cap = text.match(/(?:under|below|within|up to|at most|max(?:imum)?|budget(?: of| is)?)\s*(?:₹|rs\.?\s*)?\s*(\d[\d,]*)(?![\d,]|\s*(?:minutes?|mins?))/i);
  // A standalone rupee amount is a spending limit. “300 rupees” is never 300 portions.
  const amount = text.match(/^(?:(?:₹|rs\.?|inr)\s*)?(\d[\d,]*)(?:\s*(?:rupees?|rs\.?|inr|bucks))?(?: please)?[.! ]*$/);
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
  const { name, cuisine } = food(text);
  const restaurant = restaurants.find(restaurant => text.includes(restaurant.name.toLowerCase()))?.name ??
    text.match(/\bfrom\s+([^,.!?]+?)(?=\s+(?:under|within|for two|please|with no)\b|$|[,!?\.])/)?.[1]?.trim();
  const mild = /\b(?:mild|milder|less spicy|not spicy|low spice|light lunch)\b/.test(text);
  const spicy = !mild && /\b(?:spicy|teekha|tikha)\b/.test(text);
  const price = cap ?? amount;
  let budget = price ? Number(price[1].replaceAll(',', '')) : undefined;
  if (budget && cap && /(?:under|below)/i.test(cap[0])) budget -= 1;
  const filters = {
    diet, exclude_allergens: [...allergyTerms], max_total: budget,
    max_eta_minutes: etaLimit ? Number(etaLimit[1]) : undefined,
    min_spice_level: spicy ? 4 : undefined, max_spice_level: mild ? 2 : undefined
  };
  const browse = /^(?:find|show|suggest|recommend|browse|what (?:is|are)|what can)\b/.test(text);
  // Keep exact limits in code. A ranking model needs only the conversational part of the message.
  const hint = amount ? '' : text.replace(cap?.[0] ?? '', '').replace(etaLimit?.[0] ?? '', '')
    .replace(allergyPattern, '').replace(/[\s,;.?!]+$/, '');
  return { text, name, restaurant, cuisine, quantity: amount ? null : quantity(text), filters, mild, spicy,
    browse: browse || Boolean(amount), hint };
}

// Explicit navigation also works if the model is busy or the browser was just refreshed.
export function browseIntent(text) {
  const answer = text.replace(/[.!?]+$/, '').trim();
  if (/\bcuisines?\b/.test(answer)) return 'cuisines';
  if (/\bbudget\b/.test(answer)) return 'budget';
  if (/^(?:(?:i want|show me|by|suggest|recommend|give me) )?(?:(?:a|some|any|the) )?(?:dish(?:es)?|options?|menu|recommendations?|suggestions?)(?: please)?$/.test(answer) ||
      /\b(?:anything|surprise me|you (?:pick|choose|decide)|whatever|no preference|don.t (?:know|mind)|show alternatives|suggest something|what do you have)\b/.test(answer)) return 'popular';
  if (/^(?:hi|hey|hello|namaste|how are you|good (?:morning|afternoon|evening))(?: genie)?$/.test(answer)) return 'hello';
  if (/\b(?:what can you do|how (?:does (?:this|it) work|do i (?:use|order))|help)\b/.test(answer)) return 'help';
  if (/\b(?:cheap(?:er|est)?|affordable|low price|inexpensive|pocket friendly)\b/.test(answer)) return 'cheap';
  if (/\b(?:quick(?:er|est)?|fast(?:er|est)?|soonest|in a hurry)\b/.test(answer)) return 'fast';
  if (/\b(?:something nice|hungry|want food|order food|something to eat)\b/.test(answer)) return 'unclear';
}

// Only dish or cuisine alternatives need a choice. "No peanuts or dairy" is a single constraint.
export function foodChoices(text) {
  const between = /\bbetween\b/.test(text);
  if (!between && !/\bor\b/.test(text)) return [];
  const choices = new Map();
  for (const part of text.split(between ? /\b(?:and|or)\b/ : /\bor\b/)) {
    const item = food(part);
    const label = item.name ?? item.cuisine;
    if (label) choices.set(label, item);
  }
  return [...choices.values()];
}

const ordinals = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
function words(text) {
  return normalize(text).replace(/\bi['’]ll\b/g, '').replace(/\b(?:a|an|the|one|please|i|choose|prefer|want|take|add|go|with|me|it|that|this|instead|my)\b/g, ' ')
    .match(/[a-z0-9]+/g) ?? [];
}

export function optionNumber(answer) {
  const ordinal = normalize(answer).match(/^(?:(?:add|choose|i.ll take|go with|the|option|number|item)\s+)*(\d+|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)(?: one)?(?: please)?[.! ]*$/);
  if (!ordinal) return null;
  return /^\d+$/.test(ordinal[1]) ? Number(ordinal[1]) : ordinals.indexOf(ordinal[1]) + 1;
}

// Resolve an ordinal or a *unique* name. A partial name may match several cart lines.
export function matchingIndexes(answer, labels) {
  const number = optionNumber(answer);
  if (number !== null) return labels[number - 1] ? [number - 1] : [];
  const exact = labels.findIndex(label => normalize(label) === normalize(answer));
  if (exact >= 0) return [exact];
  const terms = words(answer);
  if (!terms.length) return [];
  return labels.flatMap((label, index) => {
    const parts = words(label);
    return terms.every(term => parts.includes(term)) ? [index] : [];
  });
}

export function parseEdit(plan) {
  const { text, filters, mild } = plan;
  const command = text.match(/\b(remove|swap|replace|make|change)\s+(.+)/);
  if (!command) {
    if (/^(?:something\s+)?(?:less spicy|milder)\b/.test(text)) return { mode: 'replace', mild, filters };
    return null;
  }
  const [, verb, body] = command;
  let [source, destination] = body.split(/\s+(?:for|with|to)\s+/, 2);
  let mode = verb === 'remove' ? 'remove' : ['make', 'change'].includes(verb) && !mild ? 'set' : 'replace';
  let count = plan.quantity;
  if (mode === 'set') {
    const value = (destination ?? body).match(/\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/);
    if (value) {
      count = numbers[value[1]] ?? Number(value[1]);
      if (!destination) source = body.slice(0, value.index);
    } else if (destination) {
      mode = 'replace';
    } else return null;
  }
  source = source.replace(/\s+from (?:my |the )?cart\b.*$/, '').replace(/\b(?:something |a little )?(?:less spicy|mild|milder)\b.*$/, '')
    .replace(/^(?:the |my )/, '').replace(/(?: please)?[.! ]*$/, '').trim();
  if (/^(?:it|this|that|one|that one|this one|some|something|them|its quantity|quantity)$/i.test(source)) source = '';
  const desired = destination && mode === 'replace' ? food(destination).name : undefined;
  return { mode, source, desired, mild, count, filters };
}

// A follow-up can tighten constraints, but cannot silently drop an earlier exclusion.
export function mergeFilters(original, answer) {
  const result = { ...original, exclude_allergens: [...new Set([...(original.exclude_allergens ?? []), ...answer.exclude_allergens])] };
  const diets = ['nonveg', 'eggetarian', 'veg', 'jain'];
  if (diets.indexOf(answer.diet) > diets.indexOf(original.diet)) result.diet = answer.diet;
  for (const key of ['max_total', 'max_eta_minutes', 'max_spice_level']) {
    if (answer[key] !== undefined) result[key] = Math.min(original[key] ?? Infinity, answer[key]);
  }
  if (answer.min_spice_level !== undefined) result.min_spice_level = Math.max(original.min_spice_level ?? 1, answer.min_spice_level);
  return result;
}
