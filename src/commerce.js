import { z } from 'zod';
import { allowed, dishById, dishView, eligible, eta, menu, money, restaurantById, restrictions, search } from './catalog.js';
import { CommerceError } from './store.js';

const dishId = z.string().regex(/^D\d{4}$/i).transform(id => id.toUpperCase());
const restaurantId = z.string().regex(/^R\d{3}$/i).transform(id => id.toUpperCase());
const orderId = z.string().uuid();
const confirmationId = z.string().min(1).max(128);
const count = z.number().int().min(1).max(50);
const text = z.string().trim().min(1).max(100);
const revision = z.number().int().nonnegative();

const restaurant = z.object({
  id: z.string(), name: z.string(), city: z.string(), cuisine: z.string(),
  lat: z.number(), lng: z.number(), rating: z.number(), open_hours: z.string(),
  is_open: z.boolean(), price_band: z.number()
});
const dish = z.object({
  id: z.string(), restaurant_id: z.string(), name: z.string(), veg_type: z.enum(['veg', 'egg', 'nonveg']),
  jain_friendly: z.boolean(), spice_level: z.number(), allergens: z.array(z.string()),
  price: z.number(), prep_minutes: z.number(), eta_minutes: z.number(), rating: z.number()
});
const cart = z.object({
  restaurant: restaurant.nullable(),
  items: z.array(dish.extend({ quantity: z.number(), line_total: z.number() })),
  total: z.number(), currency: z.literal('INR'), eta_minutes: z.number().nullable(),
  budget: z.number(), profile_budget: z.number(), revision,
  restrictions: z.object(restrictions).optional()
});
const states = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELED'];
const order = z.object({
  order_id: orderId, status: z.enum(states), placed_at: z.string(),
  cart, can_cancel: z.boolean()
});
const preview = z.object({
  cart, confirmation_id: z.string(), expires_at: z.string(),
  requires_extra_confirmation: z.boolean(), message: z.string()
});

export const tools = {
  search_restaurants: {
    description: 'Find open restaurants and matching dishes in your delivery city. Profile diet and allergies always apply. Set dish_query for a dish name, max_total for per-dish price, and max_eta_minutes for prep plus travel.',
    input: z.object({
      ...restrictions, query: text.optional(), dish_query: text.optional(), cuisine: text.optional(),
      min_rating: z.number().min(0).max(5).optional(), include_closed: z.boolean().optional(),
      limit: z.number().int().min(1).max(20).optional(),
      dishes_per_restaurant: z.number().int().min(1).max(25).optional(),
      sort: z.enum(['rating', 'eta', 'price']).optional()
    }),
    output: z.object({ restaurants: z.array(restaurant.extend({ eta_minutes: z.number(), min_price: z.number(), dishes: z.array(dish) })) })
  },
  get_menu: {
    description: 'Read compatible dishes for a restaurant in your city. Check is_open before ordering.',
    input: z.object({ ...restrictions, restaurant_id: restaurantId, dish_query: text.optional() }),
    output: z.object({ restaurant, dishes: z.array(dish) })
  },
  add_to_cart: {
    description: 'Add a dish to your cart. Use mode set to change its quantity, mode remove to remove, or mode replace to swap it with replace_dish_id atomically. replace_cart clears the prior cart and adds the new dish atomically. max_total is a hard cart cap. Only use budget_override when the user explicitly grants a higher spend. Profile diet and allergies always apply.',
    input: z.object({
      ...restrictions, dish_id: dishId, quantity: count.optional(),
      mode: z.enum(['add', 'set', 'remove', 'replace', 'replace_cart']).optional(),
      replace_dish_id: dishId.optional(), budget_override: money.optional(), expected_revision: revision.optional()
    }),
    output: cart
  },
  view_cart: { description: 'View the current cart, total in INR, budget, cart revision, and estimated delivery.', input: z.object({}), output: cart },
  preview_order: {
    description: 'Show cart and create a five-minute confirmation ID. Ask the user for explicit approval. For a cart over ₹2,000, after the user has approved the first preview, call again with its confirmation_id and high_total_acknowledged=true. Show the second preview and ask again before placing.',
    input: z.object({ confirmation_id: confirmationId.optional(), high_total_acknowledged: z.boolean().optional(), expected_revision: revision.optional() }),
    output: preview
  },
  place_order: {
    description: 'Place only after the user approves the latest preview. Requires its valid, unexpired confirmation_id. High totals require a second preview and a second user approval.',
    input: z.object({ confirmation_id: confirmationId }),
    output: order
  },
  track_order: { description: 'Track one of your orders or your most recent order.', input: z.object({ order_id: orderId.optional() }), output: order },
  cancel_order: { description: 'Cancel one of your orders before it goes out for delivery. Call only on a clear cancellation request.', input: z.object({ order_id: orderId.optional() }), output: order }
};

const highTotal = 2_000;
const rank = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };
const greater = (a, b) => Math.max(a ?? 1, b ?? 1);
const lower = (a, b) => Math.min(a ?? Infinity, b ?? Infinity);

export function createCommerce(store, stageMs = 12_000) {
  function cartView(user, draft) {
    const items = Object.entries(draft.items).map(([id, quantity]) => {
      const entry = dishById.get(id);
      const vendor = restaurantById.get(entry.restaurant_id);
      return { ...dishView(entry, vendor, user.profile), quantity, line_total: entry.price * quantity };
    });
    return {
      restaurant: items.length ? restaurantById.get(items[0].restaurant_id) : null,
      items, total: items.reduce((sum, item) => sum + item.line_total, 0), currency: 'INR',
      eta_minutes: items.length ? Math.max(...items.map(item => item.eta_minutes)) : null,
      budget: draft.budget ?? user.profile.budget, profile_budget: user.profile.budget, revision: draft.revision,
      restrictions: draft.restrictions
    };
  }

  function requireRevision(draft, expected) {
    if (expected !== undefined && draft.revision !== expected) {
      throw new CommerceError('CART_CHANGED', 'Your cart changed. Review the latest cart and try again.', 409);
    }
  }

  function validateCart(user, draft, view) {
    if (view.items.length && (!view.restaurant.is_open || view.restaurant.city !== user.profile.city)) {
      throw new CommerceError('RESTAURANT_CLOSED', 'This restaurant cannot currently deliver to your address.', 409);
    }
    if (view.items.some(item => !allowed(item, user.profile) ||
        !allowed(item, { diet: draft.restrictions.diet, allergens: draft.restrictions.exclude_allergens ?? [] }))) {
      throw new CommerceError('DIET_OR_ALLERGEN', 'This dish conflicts with your diet or allergy restrictions.', 409);
    }
    if (view.items.some(item => !eligible(item, view.restaurant, user.profile, draft.restrictions))) {
      throw new CommerceError('CONSTRAINT_CONFLICT', 'This cart conflicts with your delivery or spice restrictions.', 409);
    }
    if (view.total > view.budget) {
      throw new CommerceError('BUDGET_EXCEEDED', 'This change would bring your total to ₹' + view.total +
        ', above your ₹' + view.budget + ' cart budget.', 409);
    }
  }

  function orderView(row) {
    if (!row) throw new CommerceError('ORDER_NOT_FOUND', 'Order not found.', 404);
    const stage = Math.floor(Math.max(0, Date.now() - row.created) / stageMs);
    const status = row.canceled === null ? states[Math.min(stage, 4)] : 'CANCELED';
    return {
      order_id: row.id, status, placed_at: new Date(row.created).toISOString(),
      cart: JSON.parse(row.data), can_cancel: row.canceled === null && stage < 3
    };
  }

  return {
    search_restaurants: (user, args) => search(user.profile, args),
    get_menu(user, args) {
      const result = menu(user.profile, args);
      if (!result) throw new CommerceError('RESTAURANT_NOT_FOUND', 'Restaurant not found in your delivery city.', 404);
      return result;
    },
    view_cart: user => cartView(user, store.cart(user.id)),
    add_to_cart: (user, args) => store.transaction(() => {
      const draft = store.cart(user.id);
      requireRevision(draft, args.expected_revision);
      const { dish_id: id, quantity = 1, mode = 'add' } = args;
      if (!dishById.has(id)) throw new CommerceError('DISH_NOT_FOUND', 'Dish not found.', 404);

      if (mode === 'remove') {
        if (!draft.items[id]) throw new CommerceError('DISH_NOT_IN_CART', 'This dish is not in your cart.', 404);
        delete draft.items[id];
      } else {
        const previous = draft.restrictions;
        const requestedDiet = args.veg_only && args.diet !== 'jain' ? 'veg' : args.diet;
        draft.restrictions = {
          diet: rank[requestedDiet] > (rank[previous.diet] ?? -1) ? requestedDiet : previous.diet,
          exclude_allergens: [...new Set([...(previous.exclude_allergens ?? []), ...(args.exclude_allergens ?? [])])],
          max_eta_minutes: lower(previous.max_eta_minutes, args.max_eta_minutes),
          min_spice_level: mode === 'replace' || mode === 'replace_cart' ? args.min_spice_level : greater(previous.min_spice_level, args.min_spice_level),
          max_spice_level: mode === 'replace' || mode === 'replace_cart' ? args.max_spice_level : lower(previous.max_spice_level, args.max_spice_level)
        };
        draft.restrictions.max_eta_minutes = Number.isFinite(draft.restrictions.max_eta_minutes) ? draft.restrictions.max_eta_minutes : undefined;
        draft.restrictions.max_spice_level = Number.isFinite(draft.restrictions.max_spice_level) ? draft.restrictions.max_spice_level : undefined;
        let cap = draft.budget ?? user.profile.budget;
        if (args.budget_override !== undefined && (draft.budget === null || cap === user.profile.budget)) cap = args.budget_override;
        draft.budget = Math.min(cap, args.max_total ?? cap);
        if (mode === 'replace') {
          if (!draft.items[args.replace_dish_id]) throw new CommerceError('DISH_NOT_IN_CART', 'The dish to replace is not in your cart.', 404);
          delete draft.items[args.replace_dish_id];
        }
        if (mode === 'replace_cart') draft.items = {};
        draft.items[id] = mode === 'set' ? quantity : (draft.items[id] ?? 0) + quantity;
        if (draft.items[id] > 50) throw new CommerceError('QUANTITY_LIMIT', 'Use at most 50 portions per dish.');
      }

      if (new Set(Object.keys(draft.items).map(id => dishById.get(id).restaurant_id)).size > 1) {
        throw new CommerceError('SINGLE_RESTAURANT', 'A cart can only contain dishes from one restaurant.', 409);
      }
      if (!Object.keys(draft.items).length) {
        draft.budget = null;
        draft.restrictions = {};
      }
      draft.revision += 1;
      const view = cartView(user, draft);
      validateCart(user, draft, view);
      store.saveCart(user.id, draft);
      return view;
    }),
    preview_order: (user, args) => store.transaction(() => {
      const draft = store.cart(user.id);
      requireRevision(draft, args.expected_revision);
      const view = cartView(user, draft);
      if (!view.items.length) throw new CommerceError('EMPTY_CART', 'Add a dish before requesting checkout.');
      validateCart(user, draft, view);
      const high = view.total > highTotal;
      let phase = high ? 1 : 0;
      if (args.high_total_acknowledged) {
        if (!high || store.findConfirmation(user.id, args.confirmation_id, draft.revision)?.phase !== 1) {
          throw new CommerceError('INVALID_CONFIRMATION', 'The first high-total preview has expired or is no longer valid.', 409);
        }
        phase = 2;
      }
      return {
        cart: view, ...store.confirmation(user.id, draft.revision, phase),
        requires_extra_confirmation: phase === 1,
        message: phase === 1 ? 'This total exceeds ₹2,000. Get approval and call preview_order again before asking for final approval.' :
          'Show this cart and ask the user to confirm before calling place_order.'
      };
    }),
    place_order: (user, args) => store.transaction(() => {
      const draft = store.cart(user.id);
      const view = cartView(user, draft);
      const confirmation = store.findConfirmation(user.id, args.confirmation_id, draft.revision);
      if (!confirmation) throw new CommerceError('INVALID_CONFIRMATION', 'Preview this cart again before placing an order.', 409);
      if (view.total > highTotal && confirmation.phase !== 2) {
        throw new CommerceError('HIGH_TOTAL_CONFIRMATION', 'A second preview and approval are required above ₹2,000.', 409);
      }
      validateCart(user, draft, view);
      const id = store.insertOrder(user.id, view);
      store.saveCart(user.id, { items: {}, restrictions: {}, budget: null, revision: draft.revision + 1 });
      return orderView(store.order(user.id, id));
    }),
    track_order: (user, args) => orderView(store.order(user.id, args.order_id)),
    cancel_order: (user, args) => store.transaction(() => {
      const row = store.order(user.id, args.order_id);
      const current = orderView(row);
      if (current.status === 'CANCELED') return current;
      if (!current.can_cancel) throw new CommerceError('CANCEL_WINDOW_CLOSED', 'This order can no longer be canceled.', 409);
      store.cancel(user.id, row.id);
      return orderView(store.order(user.id, row.id));
    })
  };
}
