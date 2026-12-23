import { readFileSync } from 'node:fs';
import { z } from 'zod';

const load = name => JSON.parse(readFileSync(new URL('../data/' + name + '.json', import.meta.url)));
export const restaurants = load('restaurants').map(({ description, ...restaurant }) => restaurant);
export const dishes = load('dishes');
export const restaurantById = new Map(restaurants.map(restaurant => [restaurant.id, restaurant]));
export const dishById = new Map(dishes.map(dish => [dish.id, dish]));
const dishesByRestaurant = Map.groupBy(dishes, dish => dish.restaurant_id);
export const cities = {
  Bengaluru: [12.9716, 77.5946], Mumbai: [19.076, 72.8777], Delhi: [28.6139, 77.209],
  Hyderabad: [17.385, 78.4867], Chennai: [13.0827, 80.2707], Pune: [18.5204, 73.8567]
};
export const diet = z.enum(['veg', 'jain', 'eggetarian', 'nonveg']);
export const money = z.number().int().min(1).max(100_000);
const coordinates = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });

const aliases = {
  peanuts: 'peanut', groundnut: 'peanut', groundnuts: 'peanut', 'pea nut': 'peanut',
  eggs: 'egg', 'tree nuts': 'tree_nut', 'tree nut': 'tree_nut', tree_nuts: 'tree_nut',
  nuts: 'nuts', nut: 'nuts', milk: 'dairy', lactose: 'dairy', shellfish: 'shellfish',
  shrimp: 'shellfish', prawns: 'shellfish', prawn: 'shellfish', wheat: 'gluten', soya: 'soy'
};
export function normalizeAllergen(value) {
  const name = value.trim().toLowerCase().replace(/[-_]+/g, ' ');
  return aliases[name] ?? name.replace(/ +/g, '_');
}
export const allergens = z.array(z.string().trim().min(1).max(40)).max(30)
  .transform(values => [...new Set(values.flatMap(value => {
    const name = normalizeAllergen(value);
    return name === 'nuts' ? ['peanut', 'tree_nut'] : [name];
  }))]);
export const profileInput = z.object({
  diet, allergens: allergens.default([]),
  city: z.string().trim().transform((input, ctx) => {
    const city = Object.keys(cities).find(value => value.toLowerCase() === input.toLowerCase());
    if (city) return city;
    ctx.addIssue({ code: 'custom', message: 'Choose a supported city.' });
    return z.NEVER;
  }),
  budget: money.default(500),
  address: z.string().trim().min(3).max(300).optional(),
  coordinates: coordinates.optional()
});
export function allowed(dish, restrictions) {
  const types = dish.veg_type;
  if (restrictions.diet === 'jain' && (types !== 'veg' || !dish.jain_friendly)) return false;
  if (restrictions.diet === 'veg' && types !== 'veg') return false;
  if (restrictions.diet === 'eggetarian' && types === 'nonveg') return false;
  return !dish.allergens.some(allergen => restrictions.allergens.includes(allergen));
}
export function eta(dish, restaurant, profile) {
  const [lat, lng] = profile.coordinates ? [profile.coordinates.lat, profile.coordinates.lng] : cities[profile.city];
  const rad = Math.PI / 180;
  const arc = Math.sin((restaurant.lat - lat) * rad / 2) ** 2 +
    Math.cos(lat * rad) * Math.cos(restaurant.lat * rad) * Math.sin((restaurant.lng - lng) * rad / 2) ** 2;
  const km = 12_742 * Math.asin(Math.sqrt(Math.min(1, arc)));
  return dish.prep_minutes + 4 + Math.ceil(km * 3);
}
export const restrictions = {
  diet: diet.optional(), veg_only: z.boolean().optional(), exclude_allergens: allergens.optional(),
  max_total: money.optional(), max_eta_minutes: z.number().int().min(1).max(240).optional(),
  min_spice_level: z.number().int().min(1).max(5).optional(),
  max_spice_level: z.number().int().min(1).max(5).optional()
};
export function eligible(dish, restaurant, profile, args) {
  return allowed(dish, profile) &&
    allowed(dish, { diet: args.diet, allergens: args.exclude_allergens ?? [] }) &&
    (!args.veg_only || dish.veg_type === 'veg') &&
    dish.price <= (args.max_total ?? Infinity) &&
    eta(dish, restaurant, profile) <= (args.max_eta_minutes ?? Infinity) &&
    dish.spice_level >= (args.min_spice_level ?? 1) && dish.spice_level <= (args.max_spice_level ?? 5);
}
export function dishView(dish, restaurant, profile) {
  return { ...dish, eta_minutes: eta(dish, restaurant, profile) };
}
function matchesDish(name, query) {
  if (!query) return true;
  const words = query.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return words.every(word => name.toLowerCase().includes(word.replace(/biryanis$/, 'biryani')));
}
export function menu(profile, args) {
  const restaurant = restaurantById.get(args.restaurant_id);
  if (!restaurant || restaurant.city !== profile.city) return null;
  const result = (dishesByRestaurant.get(restaurant.id) ?? []).filter(dish =>
    matchesDish(dish.name, args.dish_query) && eligible(dish, restaurant, profile, args))
    .map(dish => dishView(dish, restaurant, profile));
  return { restaurant, dishes: result.sort((a, b) => b.rating - a.rating || a.price - b.price) };
}
export function search(profile, args) {
  const term = args.query?.toLowerCase();
  const results = [];
  for (const restaurant of restaurants) {
    if (restaurant.city !== profile.city || (!args.include_closed && !restaurant.is_open) ||
        (term && !restaurant.name.toLowerCase().includes(term)) ||
        (args.cuisine && !restaurant.cuisine.toLowerCase().includes(args.cuisine.toLowerCase())) ||
        restaurant.rating < (args.min_rating ?? 0)) continue;
    const { dishes: matches } = menu(profile, { ...args, restaurant_id: restaurant.id });
    if (!matches.length) continue;
    matches.sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes || a.price - b.price);
    results.push({
      ...restaurant,
      eta_minutes: Math.min(...matches.map(dish => dish.eta_minutes)),
      min_price: Math.min(...matches.map(dish => dish.price)),
      dishes: matches.slice(0, args.dishes_per_restaurant ?? 5)
    });
  }
  results.sort((a, b) => args.sort === 'price' ? a.min_price - b.min_price :
    args.sort === 'eta' ? a.eta_minutes - b.eta_minutes : b.rating - a.rating || a.eta_minutes - b.eta_minutes);
  return { restaurants: results.slice(0, args.limit ?? 10) };
}
