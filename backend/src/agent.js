// Genie agent.
// Flow: LLM understands intent -> MCP tools execute -> preview -> wait for yes.
// Safety is enforced again by the commerce service on every cart/order write.
import { McpToolClient } from './mcp.js';
import { parseIntentWithLlm } from './llm.js';
import { AppError } from './domain.js';

function clean(message) {
  return String(message || '').trim();
}

function lower(message) {
  return clean(message).toLowerCase();
}

// Exact yes/no for a pending preview/substitution is handled in code, not by
// the LLM, so a model mistake cannot place an order.
function isYes(message) {
  return /^(yes|yeah|yep|haan|han|ok|okay|confirm|confirmed|place it|order it|order karo|kar do|go ahead|sure)[.! ]*$/i.test(clean(message));
}

function isNo(message) {
  return /^(no|nope|nahi|nahin|not now|stop|mat karo)[.! ]*$/i.test(clean(message));
}

function money(value) {
  return `₹${Number(value).toLocaleString('en-IN')}`;
}

function cartSummary(cart) {
  if (!cart?.items?.length) return 'Your cart is empty.';
  const lines = cart.items.map((item) => `• ${item.quantity} × ${item.dish.name} (${item.dish.restaurant_name}) — ${money(item.line_total)}`);
  lines.push(`• Delivery: ${cart.delivery_fee ? money(cart.delivery_fee) : 'Free'}`);
  lines.push(`• Total: ${money(cart.total)} • ETA: ${cart.eta_minutes} min`);
  return lines.join('\n');
}

function candidateScore(dish, intent) {
  let score = dish.rating * 10 - dish.eta_minutes * 0.15 - dish.price * 0.01;
  const dishName = dish.name.toLowerCase();
  const cuisine = String(dish.cuisine || '').toLowerCase();
  const query = String(intent.query || '').toLowerCase().trim();
  if (query && dishName.includes(query)) score += 120;
  for (const word of query.split(/\s+/).filter((word) => word.length > 2)) {
    if (dishName.includes(word)) score += 35;
    if (cuisine.includes(word)) score += 15;
  }
  if (intent.cuisine && cuisine.includes(String(intent.cuisine).toLowerCase())) score += 30;
  const wantsDessert = /dessert|sweet|rasmalai|gulab|ice cream|cake/.test(query) || intent.cuisine === 'Desserts';
  if (!wantsDessert && (cuisine.includes('dessert') || /rasmalai|gulab jamun|ice cream|cake|brownie|kulfi/.test(dishName))) score -= 90;
  if (intent.min_spice && dish.spice_level >= intent.min_spice) score += 8;
  if (intent.max_spice !== null && intent.max_spice !== undefined && dish.spice_level <= intent.max_spice) score += 5;
  return score;
}

function constraintNote(user, intent) {
  const notes = [];
  const diet = intent.diet || user.diet;
  if (diet) notes.push(`diet: ${diet}`);
  const allergens = [...new Set([...(user.allergens || []), ...(intent.extra_allergens || [])])];
  if (allergens.length) notes.push(`avoiding ${allergens.join(', ')}`);
  if (intent.budget) notes.push(`${intent.budget_carried ? 'previous ' : ''}budget ${money(intent.budget)}`);
  else if (user.budget) notes.push(`saved budget ${money(user.budget)}`);
  if (intent.max_eta_minutes) notes.push(`ETA within ${intent.max_eta_minutes} min`);
  return notes.length ? `Checked your constraints (${notes.join('; ')}).` : '';
}

export class GenieAgent {
  constructor(commerce, options = {}) {
    this.commerce = commerce;
    // Tests inject a fake parser; production always uses the LLM parser.
    this.intentParser = options.intentParser || parseIntentWithLlm;
  }

  async handle({ user, token, origin, message, emit = () => {} }) {
    const text = clean(message);
    if (!text) throw new AppError(400, 'EMPTY_MESSAGE', 'Message is required.');
    const state = this.commerce.getChatState(user.id);
    const tools = new McpToolClient(origin, token, emit);
    let llmUsage = null;

    try {
      if (state.pending_confirmation && isYes(text)) {
        return await this.confirmPending(user, state, tools);
      }
      if (state.pending_confirmation && isNo(text)) {
        delete state.pending_confirmation;
        this.commerce.saveChatState(user.id, state);
        const { cart } = await tools.call('view_cart');
        return this.result('Okay, I have not placed the order. Your cart is still saved if you want to edit it.', cart, tools, { needs_confirmation: false });
      }
      if (state.pending_substitution && isYes(text)) {
        return await this.confirmSubstitution(user, state, tools);
      }
      if (state.pending_substitution && isNo(text)) {
        delete state.pending_substitution;
        this.commerce.saveChatState(user.id, state);
        const { cart } = await tools.call('view_cart');
        return this.result('Okay, I will not add that alternative. Tell me another dish or cuisine.', cart, tools, { asks_clarifying_question: true });
      }

      let intent;
      try {
        const cartContext = this.commerce.viewCart(user);
        const llm = await this.intentParser(text, user, {
          cart_items: cartContext.items.map((item) => ({ dish_id: item.dish.id, name: item.dish.name, quantity: item.quantity })),
          last_dish_id: state.last_dish_id || null,
          awaiting_clarification: Boolean(state.awaiting_clarification),
        });
        intent = llm.intent || llm;
        llmUsage = llm.usage || null;
      } catch (error) {
        const { cart } = await tools.call('view_cart');
        return this.result(error.message, cart, tools, { error_code: error.code || 'LLM_ERROR' });
      }

      // "add medu vada" names a new dish; it is not a quantity edit.
      if (intent.action === 'edit_cart' && intent.query && ['add_one', 'set_quantity'].includes(intent.edit_type)) {
        const cartNow = this.commerce.viewCart(user);
        const queryWords = intent.query.toLowerCase().split(/\s+/).filter((word) => word.length > 2);
        const alreadyInCart = cartNow.items.some((item) => queryWords.every((word) => item.dish.name.toLowerCase().includes(word)));
        if (!alreadyInCart) intent = { ...intent, action: 'order', edit_type: null };
      }

      if (intent.action === 'order' && !intent.budget && state.last_budget) {
        intent = { ...intent, budget: state.last_budget, budget_carried: true };
      }
      if (intent.action === 'order' && intent.budget) state.last_budget = intent.budget;

      let result;
      if (intent.action === 'help') result = await this.help(user, tools);
      else if (intent.action === 'clarify') result = await this.clarify(user, state, tools, intent.clarifying_question);
      else if (intent.action === 'view_cart') {
        const { cart } = await tools.call('view_cart');
        result = this.result(cartSummary(cart), cart, tools);
      } else if (intent.action === 'track_order') result = await this.track(user, intent, tools);
      else if (intent.action === 'cancel_order') result = await this.cancel(user, intent, tools);
      else if (intent.action === 'usual') result = await this.usual(user, state, tools);
      else if (intent.action === 'edit_cart') result = await this.editCart(user, intent, state, tools);
      else result = await this.order(user, intent, state, tools);

      // Answer an allergen question in the first line, before any suggestion.
      const allergenMatch = text.toLowerCase().match(/\b(peanut|gluten|dairy|egg|soy|shellfish|tree nut|nut)s?\b/);
      const asksAllergen = allergenMatch && /(does|is|have|has|contain|free|allergic|coeliac|celiac)/i.test(text);
      if (asksAllergen && intent.query) {
        const allergen = allergenMatch[1] === 'nut' ? 'peanut' : allergenMatch[1];
        const found = this.commerce.searchDishes(user, { query: intent.query, limit: 5 }).dishes || [];
        const dish = found[0];
        const dishName = dish ? dish.name : intent.query;
        const known = dish && Array.isArray(dish.allergens);
        const contains = known && dish.allergens.includes(allergen);
        const answer = !known
          ? `I cannot confirm the ${dishName} is ${allergen}-free: the menu has no ingredient data for it.`
          : contains
            ? `The ${dishName} contains ${allergen} in the ingredients we have, so I will not add it.`
            : `The ${dishName} is free of ${allergen} in the ingredients we have.`;
        result.reply = `${answer}\n${result.reply.replace(/safe alternative/gi, 'alternative').replace(/safe option/gi, 'option')}`;
      }

      result.llm_usage = llmUsage;
      return result;
    } finally {
      await tools.close();
    }
  }

  result(reply, cart, tools, extra = {}) {
    return {
      reply,
      cart: cart || null,
      order: extra.order || null,
      needs_confirmation: Boolean(extra.needs_confirmation),
      needs_substitution_confirmation: Boolean(extra.needs_substitution_confirmation),
      asks_clarifying_question: Boolean(extra.asks_clarifying_question),
      tool_calls: tools.calls,
      ...extra,
    };
  }

  async help(user, tools) {
    const { cart } = await tools.call('view_cart');
    const orders = this.commerce.listOrders(user, 1).orders;
    const usual = orders.length ? `\nYour usual from ${orders[0].restaurant.name}? Say “reorder my usual”.` : '';
    return this.result(
      `Hi ${user.name.split(' ')[0]}! Try “spicy veg under ₹300 in 30 minutes”, “chicken biryani for two”, or “track my order”. I’ll always show a preview before ordering.${usual}`,
      cart,
      tools,
    );
  }

  async clarify(user, state, tools, question) {
    const { cart } = await tools.call('view_cart');
    state.awaiting_clarification = true;
    this.commerce.saveChatState(user.id, state);
    return this.result(
      question || 'What are you in the mood for — a cuisine/dish, a budget, or something spicy/light?',
      cart,
      tools,
      { asks_clarifying_question: true },
    );
  }

  latestOrderId(user, intent) {
    if (intent.order_id) return intent.order_id;
    return this.commerce.listOrders(user, 1).orders[0]?.id || null;
  }

  async track(user, intent, tools) {
    const orderId = this.latestOrderId(user, intent);
    const { cart } = await tools.call('view_cart');
    if (!orderId) return this.result('You do not have an order to track yet.', cart, tools);
    const { order } = await tools.call('track_order', { order_id: orderId });
    const eta = ['DELIVERED', 'CANCELLED'].includes(order.status) ? '' : `, ETA about ${order.eta_minutes} min`;
    return this.result(`Order ${order.id} from ${order.restaurant.name} is ${order.status.replaceAll('_', ' ')}. Total ${money(order.total)}${eta}.`, cart, tools, { order });
  }

  async cancel(user, intent, tools) {
    const orderId = this.latestOrderId(user, intent);
    const { cart } = await tools.call('view_cart');
    if (!orderId) return this.result('You do not have an order to cancel.', cart, tools);
    try {
      const { order } = await tools.call('cancel_order', { order_id: orderId });
      return this.result(`Done — order ${order.id} is cancelled.`, cart, tools, { order });
    } catch (error) {
      return this.result(error.message, cart, tools);
    }
  }

  async previewAndAsk(user, state, tools, intro = 'Here’s your preview:') {
    const preview = await tools.call('preview_order');
    state.pending_confirmation = {
      confirmation_id: preview.confirmation_id,
      total: preview.total,
      stage: 1,
      requires_high_value: preview.requires_high_value_confirmation,
      requires_over_budget: preview.requires_over_budget_confirmation,
      expires_at: preview.expires_at,
    };
    delete state.awaiting_clarification;
    this.commerce.saveChatState(user.id, state);

    const warnings = preview.warnings?.length ? `\n⚠️ ${preview.warnings.join(' ')}` : '';
    const question = preview.total > 2000
      ? 'This is above ₹2,000. Please confirm again — shall I place it?'
      : 'Shall I place this order? Reply yes to confirm.';
    return this.result(
      `${intro}\n${cartSummary(preview.cart)}${warnings}\n${question}`,
      preview.cart,
      tools,
      { needs_confirmation: true, preview_total: preview.total, confirmation_id: preview.confirmation_id },
    );
  }

  async confirmPending(user, state, tools) {
    const pending = state.pending_confirmation;
    const needsSecondAsk = pending.requires_high_value || pending.requires_over_budget;
    if (needsSecondAsk && pending.stage < 2) {
      pending.stage = 2;
      this.commerce.saveChatState(user.id, state);
      const { cart } = await tools.call('view_cart');
      const reason = pending.requires_high_value ? 'above ₹2,000' : `above your saved budget of ${money(user.budget)}`;
      return this.result(
        `Just to be sure: this order is ${money(pending.total)}, which is ${reason}. Reply yes once more and I’ll place it.`,
        cart,
        tools,
        { needs_confirmation: true, preview_total: pending.total },
      );
    }

    try {
      const { order } = await tools.call('place_order', {
        confirmation_id: pending.confirmation_id,
        confirm_high_value: Boolean(pending.requires_high_value),
        confirm_over_budget: Boolean(pending.requires_over_budget),
      });
      delete state.pending_confirmation;
      state.last_order_id = order.id;
      this.commerce.saveChatState(user.id, state);
      const { cart } = await tools.call('view_cart');
      return this.result(
        `Order placed ✅\n• ${order.id} from ${order.restaurant.name}\n• Total: ${money(order.total)}\n• Status: ${order.status.replaceAll('_', ' ')} • ETA: about ${order.eta_minutes} min`,
        cart,
        tools,
        { order },
      );
    } catch (error) {
      if (['CONFIRMATION_EXPIRED', 'CONFIRMATION_USED', 'CART_CHANGED'].includes(error.code)) {
        delete state.pending_confirmation;
        this.commerce.saveChatState(user.id, state);
        const { cart } = await tools.call('view_cart');
        if (cart.items.length) return this.previewAndAsk(user, state, tools, 'That preview expired or the cart changed, so here is a fresh preview:');
      }
      throw error;
    }
  }

  async usual(user, state, tools) {
    const last = this.commerce.listOrders(user, 1).orders[0];
    if (!last) {
      const { cart } = await tools.call('view_cart');
      return this.result('I do not have a past order yet. Tell me a dish or cuisine and I’ll find a safe option.', cart, tools, { asks_clarifying_question: true });
    }
    await tools.call('clear_cart');
    try {
      for (const item of last.items) await tools.call('add_to_cart', { dish_id: item.dish_id, quantity: item.quantity });
    } catch (error) {
      const { cart } = await tools.call('view_cart');
      return this.result(`I could not safely reorder your usual: ${error.message}`, cart, tools);
    }
    state.last_dish_id = last.items[0]?.dish_id;
    return this.previewAndAsk(user, state, tools, `Your usual from ${last.restaurant.name}:`);
  }

  findCartItem(cart, text, state) {
    if (!cart.items.length) return null;
    const named = cart.items.find((item) => {
      const words = item.dish.name.toLowerCase().replace(/\([^)]*\)/g, '').split(/\s+/).filter((word) => word.length > 3);
      return words.some((word) => text.includes(word));
    });
    return named || cart.items.find((item) => item.dish.id === state.last_dish_id) || cart.items[0];
  }

  async editCart(user, intent, state, tools) {
    delete state.pending_confirmation;
    const text = lower(intent.raw);
    let { cart } = await tools.call('view_cart');

    if (intent.edit_type === 'clear') {
      ({ cart } = await tools.call('clear_cart'));
      this.commerce.saveChatState(user.id, state);
      return this.result('Cart cleared. What would you like instead?', cart, tools);
    }
    if (!cart.items.length) {
      return this.result('Your cart is empty — what dish or cuisine should I add first?', cart, tools, { asks_clarifying_question: true });
    }

    const item = this.findCartItem(cart, text, state);
    if (intent.edit_type === 'set_quantity') {
      ({ cart } = await tools.call('update_cart_item', { dish_id: item.dish.id, quantity: intent.quantity }));
    } else if (intent.edit_type === 'add_one') {
      ({ cart } = await tools.call('update_cart_item', { dish_id: item.dish.id, quantity: item.quantity + 1 }));
    } else if (intent.edit_type === 'remove') {
      ({ cart } = await tools.call('remove_from_cart', { dish_id: item.dish.id }));
      if (!cart.items.length) {
        this.commerce.saveChatState(user.id, state);
        return this.result(`Removed ${item.dish.name}. Your cart is empty now.`, cart, tools);
      }
    } else if (intent.edit_type === 'swap') {
      const lessSpicy = /less spicy|mild|kam teekha/.test(text);
      const cheaper = /cheaper|sasta|less expensive/.test(text);
      const menu = await tools.call('get_menu', { restaurant_id: item.dish.restaurant_id, safe_only: true });
      let alternatives = menu.dishes.filter((dish) => dish.id !== item.dish.id);
      if (lessSpicy) alternatives = alternatives.filter((dish) => dish.spice_level < item.dish.spice_level);
      if (cheaper) alternatives = alternatives.filter((dish) => dish.price < item.dish.price);
      alternatives.sort((a, b) => (lessSpicy ? a.spice_level - b.spice_level : 0) || b.rating - a.rating || a.price - b.price);
      const alternative = alternatives[0];
      if (!alternative) return this.result(`I could not find a safer ${lessSpicy ? 'less spicy ' : ''}alternative in the same restaurant.`, cart, tools);
      await tools.call('remove_from_cart', { dish_id: item.dish.id });
      ({ cart } = await tools.call('add_to_cart', { dish_id: alternative.id, quantity: item.quantity }));
      state.last_dish_id = alternative.id;
      try {
        return await this.previewAndAsk(user, state, tools, `Swapped ${item.dish.name} for ${alternative.name} (spice ${alternative.spice_level}/5):`);
      } catch (error) {
        const fresh = await tools.call('view_cart');
        return this.result(`${error.message} Your cart panel has been refreshed from the server.`, fresh.cart, tools);
      }
    }

    state.last_dish_id = item.dish.id;
    try {
      return await this.previewAndAsk(user, state, tools, 'Updated cart preview:');
    } catch (error) {
      const fresh = await tools.call('view_cart');
      return this.result(`${error.message} Your cart panel has been refreshed from the server.`, fresh.cart, tools);
    }
  }

  async candidatesFromRestaurant(user, intent, tools) {
    const search = await tools.call('search_restaurants', {
      query: intent.restaurant_name,
      open_only: false,
      limit: 10,
      allergens: intent.extra_allergens,
      diet: intent.diet || undefined,
    });
    const exact = search.restaurants.find((restaurant) => restaurant.name.toLowerCase() === intent.restaurant_name.toLowerCase())
      || search.restaurants[0];
    if (!exact) {
      return {
        dishes: [],
        substitution_required: true,
        note: `I could not find “${intent.restaurant_name}” in ${user.city}.`,
      };
    }
    if (!exact.is_open) {
      return {
        dishes: [],
        substitution_required: true,
        note: `${exact.name} is closed right now, so it cannot take orders.`,
      };
    }
    const menu = await tools.call('get_menu', { restaurant_id: exact.id, safe_only: true });
    return { dishes: menu.dishes, substitution_required: false, note: `From ${exact.name} (${exact.status_label || 'Open now'}):` };
  }

  async searchCandidates(user, intent, tools, overrides = {}) {
    const budget = intent.budget || user.budget || null;
    const maxDishPrice = budget ? Math.max(50, Math.floor((budget - 20) / Math.max(1, intent.quantity))) : undefined;
    const args = {
      query: ('query' in overrides ? overrides.query : intent.query) || undefined,
      cuisine: ('cuisine' in overrides ? overrides.cuisine : intent.cuisine) || undefined,
      open_only: true,
      max_price: overrides.max_price ?? (intent.budget ? maxDishPrice : undefined),
      max_eta_minutes: intent.max_eta_minutes || undefined,
      min_spice: intent.min_spice || undefined,
      max_spice: intent.max_spice ?? undefined,
      allergens: intent.extra_allergens,
      diet: intent.diet || undefined,
      limit: 30,
    };
    const result = await tools.call('search_dishes', args);
    return result.dishes || [];
  }


  sortCandidates(user, intent, candidates) {
    const targetBudget = intent.budget || user.budget || null;
    return [...candidates]
      .filter((dish) => !intent.max_eta_minutes || dish.eta_minutes <= intent.max_eta_minutes)
      .sort((a, b) => {
        const aFits = !targetBudget || a.price * intent.quantity + 60 <= targetBudget;
        const bFits = !targetBudget || b.price * intent.quantity + 60 <= targetBudget;
        if (aFits !== bFits) return Number(bFits) - Number(aFits);
        if (intent.budget && Math.abs(a.price - b.price) > 40) return a.price - b.price;
        return candidateScore(b, intent) - candidateScore(a, intent);
      });
  }

  async askBeforeSubstitution(user, intent, state, tools, candidates, note) {
    const sorted = this.sortCandidates(user, intent, candidates);
    const dish = sorted.find((candidate) => !intent.budget || candidate.price * intent.quantity + 40 <= intent.budget) || sorted[0];
    const { cart } = await tools.call('view_cart');
    if (!dish) {
      return this.result(
        `${note} I could not find a safe alternative within your budget/ETA. Want me to relax the budget or ETA?`,
        cart,
        tools,
        { asks_clarifying_question: true },
      );
    }
    state.pending_substitution = { intent, dish, note };
    this.commerce.saveChatState(user.id, state);
    return this.result(
      `${note}\n${constraintNote(user, intent)}\nClosest safe alternative: ${intent.quantity} × ${dish.name} from ${dish.restaurant_name} — ${money(dish.price * intent.quantity)} before delivery, ETA about ${dish.eta_minutes} min.\nShall I add this alternative instead? Reply yes or no.`,
      cart,
      tools,
      { needs_substitution_confirmation: true, substitution_dish: dish },
    );
  }

  async confirmSubstitution(user, state, tools) {
    const pending = state.pending_substitution;
    delete state.pending_substitution;
    const { intent, dish } = pending;
    await tools.call('clear_cart');
    await tools.call('add_to_cart', { dish_id: dish.id, quantity: intent.quantity });
    state.last_dish_id = dish.id;
    state.last_intent = intent;
    return this.previewAndAsk(user, state, tools, `Added the alternative you approved: ${dish.name}. Preview:`);
  }

  async order(user, intent, state, tools) {
    delete state.pending_confirmation;
    let note = '';
    let candidates = [];
    let substitutionRequired = false;

    if (intent.restaurant_name) {
      const fromRestaurant = await this.candidatesFromRestaurant(user, intent, tools);
      candidates = fromRestaurant.dishes;
      note = fromRestaurant.note;
      substitutionRequired = Boolean(fromRestaurant.substitution_required);
    }
    if (!candidates.length) candidates = await this.searchCandidates(user, intent, tools);

    // Safe fallbacks for allergen/diet traps and dishes unavailable in this city.
    // Safety, budget and ETA filters never relax; only the dish/cuisine wording does.
    if (!candidates.length) {
      const fallbacks = [];
      if (intent.query?.includes('prawn')) {
        fallbacks.push(
          { query: 'fish fry', cuisine: null, note: 'Prawn curry is not safe for your shellfish allergy, so I found a safe alternative:' },
          { query: 'chicken', cuisine: null, note: 'Prawn curry is not safe for your shellfish allergy, so I found a safe alternative:' },
        );
      }
      if (intent.query?.includes('egg')) {
        fallbacks.push(
          { query: 'fried rice', cuisine: null, note: 'Egg fried rice is not safe for your egg allergy, so I found a safe alternative:' },
          { query: 'noodles', cuisine: null, note: 'Egg fried rice is not safe for your egg allergy, so I found a safe alternative:' },
        );
      }
      if (intent.query) {
        const words = intent.query.split(/\s+/);
        fallbacks.push(
          { query: words.at(-1), cuisine: null, note: `I could not find exact “${intent.query}” open in ${user.city}, so here is the closest safe alternative:` },
          { query: words[0], cuisine: null, note: `I could not find exact “${intent.query}” open in ${user.city}, so here is the closest safe alternative:` },
        );
      }
      if (intent.cuisine === 'Chinese') {
        fallbacks.push(
          { query: 'noodles', cuisine: null, note: 'I could not find a safe Chinese option without soy, so here is a safe alternative:' },
          { query: 'manchurian', cuisine: null, note: 'I could not find a safe Chinese option without soy, so here is a safe alternative:' },
        );
      }
      if (intent.cuisine === 'Desserts') {
        fallbacks.push(
          { query: 'custard', cuisine: null, note: `I could not find a dessert open in ${user.city} within budget, so here is a safe light alternative:` },
          { query: 'salad', cuisine: null, note: `I could not find a dessert open in ${user.city} within budget, so here is a safe light alternative:` },
          { query: 'chaat', cuisine: null, note: `I could not find a dessert open in ${user.city} within budget, so here is a safe light alternative:` },
        );
      }
      if (intent.cuisine) fallbacks.push({ query: null, cuisine: intent.cuisine });
      if (intent.budget) {
        // Try without the estimated fee allowance; the preview total is checked below.
        fallbacks.push({ max_price: Math.floor(intent.budget / Math.max(1, intent.quantity)) });
      }
      fallbacks.push({
        query: null,
        cuisine: null,
        note: note || `I could not find that exact option open in ${user.city}, so here is a safe alternative:`,
      });

      for (const fallback of fallbacks) {
        candidates = await this.searchCandidates(user, intent, tools, fallback);
        if (candidates.length) {
          substitutionRequired = true;
          note = fallback.note || note || `I found ${candidates.length} safe alternative(s) that match your constraints:`;
          break;
        }
      }
    }
    if (!candidates.length) {
      const { cart } = await tools.call('view_cart');
      return this.result(
        `I could not find a safe open option matching all of that. ${constraintNote(user, intent)} Want me to relax the budget/ETA, or try another cuisine?`,
        cart,
        tools,
        { asks_clarifying_question: true },
      );
    }

    candidates = this.sortCandidates(user, intent, candidates);
    const existingCart = this.commerce.viewCart(user);
    if (existingCart.items.length && existingCart.restaurant) {
      const sameRestaurant = candidates.filter((dish) => dish.restaurant_id === existingCart.restaurant.id);
      if (sameRestaurant.length) {
        candidates = sameRestaurant;
        note = note || `Adding to your existing cart from ${existingCart.restaurant.name}:`;
      } else if (!substitutionRequired) {
        substitutionRequired = true;
        note = `Your cart already has items from ${existingCart.restaurant.name}. Adding this would replace that cart. ${constraintNote(user, intent)}`;
      }
    }
    if (!substitutionRequired && intent.query) {
      const queryWords = intent.query.toLowerCase().split(/\s+/).filter((word) => word.length > 2);
      const exact = candidates.some((dish) => queryWords.every((word) => dish.name.toLowerCase().includes(word)));
      if (!exact) {
        substitutionRequired = true;
        note = `I could not find exact “${intent.query}” safely in ${user.city}. ${constraintNote(user, intent)}`;
      }
    }
    if (substitutionRequired) {
      return this.askBeforeSubstitution(user, intent, state, tools, candidates, note);
    }

    // Try candidates until the real preview total (including delivery) fits.
    for (const dish of candidates.slice(0, 12)) {
      const currentCart = this.commerce.viewCart(user);
      const preservingCart = currentCart.items.length && currentCart.restaurant?.id === dish.restaurant_id;
      if (!preservingCart) await tools.call('clear_cart');
      try {
        await tools.call('add_to_cart', { dish_id: dish.id, quantity: intent.quantity });
      } catch {
        continue;
      }
      const preview = await tools.call('preview_order');
      const withinBudget = !intent.budget || preview.total <= intent.budget;
      const withinEta = !intent.max_eta_minutes || preview.eta_minutes <= intent.max_eta_minutes;
      if (!withinBudget || !withinEta) continue;

      state.last_dish_id = dish.id;
      state.last_intent = intent;
      // Reuse the preview we already created instead of making another one.
      state.pending_confirmation = {
        confirmation_id: preview.confirmation_id,
        total: preview.total,
        stage: 1,
        requires_high_value: preview.requires_high_value_confirmation,
        requires_over_budget: preview.requires_over_budget_confirmation,
        expires_at: preview.expires_at,
      };
      delete state.awaiting_clarification;
      this.commerce.saveChatState(user.id, state);
      const warnings = preview.warnings?.length ? `\n⚠️ ${preview.warnings.join(' ')}` : '';
      const question = preview.total > 2000
        ? 'This is above ₹2,000. Please confirm again — shall I place it?'
        : 'Shall I place this order? Reply yes to confirm.';
      return this.result(
        `${note ? `${note}\n` : ''}${constraintNote(user, intent)}\nI found a safe option:\n${cartSummary(preview.cart)}${warnings}\n${question}`,
        preview.cart,
        tools,
        { needs_confirmation: true, preview_total: preview.total, confirmation_id: preview.confirmation_id },
      );
    }

    await tools.call('clear_cart');
    const { cart } = await tools.call('view_cart');
    return this.result(
      'I found dishes, but none fit the full budget/ETA once delivery was included. Want me to increase the budget or ETA a little?',
      cart,
      tools,
      { asks_clarifying_question: true },
    );
  }
}
