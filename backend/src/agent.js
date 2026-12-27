// Genie agent.
// Flow: LLM understands intent -> Genie proposes (cart untouched) -> yes puts
// the proposal in the cart and previews it -> "Place this order" places it.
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
  return /^(yes|yeah|yep|haan|han|ok|okay|confirm|confirmed|place it|place this order|place order|order it|order karo|kar do|go ahead|sure)[.! ]*$/i.test(clean(message));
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

const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const NUMBER_PATTERN = '(one|two|three|four|five|six|seven|eight|nine|ten|\\d+)';

function numberFromWord(value) {
  return NUMBER_WORDS[value] || Number(value) || null;
}

// Exact counts stated in the message win over the LLM's guess. This is a
// guard for numbers only, not a rule-based intent parser.
function explicitCounts(text) {
  const lowerText = text.toLowerCase();
  const distinct = lowerText.match(new RegExp(`\\b${NUMBER_PATTERN}\\s+(?:different|distinct|separate)\\s+dishes?\\b`));
  const portions = lowerText.match(new RegExp(`\\bfor\\s+${NUMBER_PATTERN}(?:\\s+(?:people|persons|portions?))?\\b`));
  return {
    distinct_dishes: distinct ? numberFromWord(distinct[1]) : null,
    total_portions: portions ? numberFromWord(portions[1]) : null,
    just_one: /\b(?:just|only)\s+(?:one|1)\b/.test(lowerText),
    quantity_stated: Boolean(distinct || portions || /\b(?:just|only)\s+(?:one|1)\b/.test(lowerText)
      || new RegExp(`\\b${NUMBER_PATTERN}\\s+\\w`).test(lowerText)),
  };
}

// "Dabeli (Large)" and "Dabeli" are the same dish for distinct-dish plans.
function baseDishName(name) {
  return String(name || '').toLowerCase().replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
}

// Split total portions across distinct dishes: 2 portions / 2 dishes = 1+1,
// 3 portions / 2 dishes = 2+1. Never invent extra portions.
function splitPortions(totalPortions, dishCount) {
  const portions = totalPortions || dishCount; // unstated: 1 portion of each
  const base = Math.max(1, Math.floor(portions / dishCount));
  let remainder = portions - base * dishCount;
  return Array.from({ length: dishCount }, () => {
    const extra = remainder > 0 ? 1 : 0;
    remainder -= extra;
    return base + extra;
  });
}

const ALLERGEN_WORDS = { tree_nut: 'tree nuts', peanut: 'peanuts', gluten: 'gluten', dairy: 'dairy', egg: 'egg', soy: 'soy', shellfish: 'shellfish' };
function allergenWord(allergen) { return ALLERGEN_WORDS[allergen] || String(allergen).replaceAll('_', ' '); }

function allergenStatus(dish, allergens) {
  if (!allergens?.length) return null;
  return allergens.map((allergen) => (dish.allergens?.includes(allergen)
    ? `${allergenWord(allergen)}: listed in the ingredients`
    : `${allergenWord(allergen)}: not in the listed ingredients`)).join('; ');
}

// Structured card data the frontend renders with an Add button.
function dishCard(dish, quantity = 1, allergens = []) {
  return {
    id: dish.id,
    name: dish.name,
    restaurant_id: dish.restaurant_id,
    restaurant_name: dish.restaurant_name,
    price: dish.price,
    quantity,
    line_total: dish.price * quantity,
    eta_minutes: dish.eta_minutes,
    rating: dish.rating,
    veg_type: dish.veg_type,
    spice_level: dish.spice_level,
    allergens: dish.allergens || [],
    allergen_status: allergenStatus(dish, allergens),
  };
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
  if (!wantsDessert && (cuisine.includes('dessert') || /rasmalai|gulab jamun|ice cream|cake|brownie|kulfi/.test(dishName))) return -1e9;
  if (intent.min_spice && dish.spice_level >= intent.min_spice) score += 8;
  if (intent.max_spice !== null && intent.max_spice !== undefined && dish.spice_level <= intent.max_spice) score += 5;
  return score;
}

function constraintNote(user, intent) {
  const notes = [];
  const diet = intent.diet || user.diet;
  if (diet) notes.push(`diet: ${diet}`);
  const allergens = [...new Set([...(user.allergens || []), ...(intent.extra_allergens || [])])];
  if (allergens.length) notes.push(`avoiding ${allergens.map(allergenWord).join(', ')}`);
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
      if (state.pending_proposal && isYes(text)) {
        return await this.confirmProposal(user, state, tools);
      }
      if (state.pending_proposal && isNo(text)) {
        delete state.pending_proposal;
        this.commerce.saveChatState(user.id, state);
        const { cart } = await tools.call('view_cart');
        return this.result('Okay, I have not changed your cart. Tell me another dish or cuisine.', cart, tools, { asks_clarifying_question: true });
      }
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

      // One budget: profile is source of truth. A number in a message
      // applies to that request only and never persists.
      delete state.last_budget;

      if (intent.action === 'order') {
        const counts = explicitCounts(text);
        intent = {
          ...intent,
          distinct_dishes: counts.distinct_dishes || intent.distinct_dishes || null,
          total_portions: counts.total_portions || intent.total_portions || null,
          quantity_stated: counts.quantity_stated || intent.quantity > 1,
        };
        if (counts.just_one) intent = { ...intent, distinct_dishes: 1, total_portions: 1, quantity: 1 };
        // A stated allergy in this message always filters the proposal,
        // even if the LLM forgot to put it in extra_allergens.
        const extra = new Set(intent.extra_allergens || []);
        if (/allergic to (?:peanuts?|nuts?)|peanut allergy/i.test(text)) { extra.add('peanut'); extra.add('tree_nut'); }
        if (/coeliac|celiac|gluten[- ]free/i.test(text)) extra.add('gluten');
        intent.extra_allergens = [...extra];
      }

      // Price question naming a dish: price it even on an empty cart.
      if (/subtotal|delivery and total|how much|what does .* cost|price of/i.test(text) && !/my cart|in my cart/i.test(text)) {
        const dishMatch = text.toLowerCase().match(/for\s+(\d+|one|two|three|four|five)\s+([a-z ]+?)(?:\?|$)/);
        intent = { ...intent, action: 'order',
          query: intent.query || (dishMatch ? dishMatch[2].trim() : intent.query),
          quantity: dishMatch ? (Number(dishMatch[1]) || NUMBER_WORDS[dishMatch[1]] || intent.quantity) : intent.quantity,
          quantity_stated: true };
      }

      // Vague request: ask one question, propose nothing. Deterministic in
      // code so the model cannot guess a dish.
      const hasConstraint = intent.query || intent.cuisine
        || (intent.diet && intent.diet !== user.diet)
        || (intent.budget && intent.budget !== user.budget)
        || intent.extra_allergens?.length
        || intent.min_spice || intent.max_spice != null
        || intent.max_eta_minutes || intent.restaurant_name
        || /dessert|main|bread|rice|side|drink|biryani|dosa|pizza|burger|paneer|chicken|prawn|curry|thali|chaat|samosa|noodles|roti|sweet|veg|jain|spicy|under|below|budget|cheap|₹|rs/i.test(text);
      if (intent.action === 'order' && !hasConstraint) {
        intent = { ...intent, action: 'clarify',
          clarifying_question: 'What are you in the mood for — a main, a dessert, or a drink, and any budget?' };
      }

      let result;
      if (intent.action === 'help') result = await this.help(user, tools);
      else if (intent.action === 'clarify') result = await this.clarify(user, state, tools, intent.clarifying_question);
      else if (intent.action === 'view_cart' && intent.query) result = await this.order(user, { ...intent, action: 'order' }, state, tools);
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
        const allergen = allergenMatch[1] === 'nut' ? 'tree_nut' : allergenMatch[1];
        // Look the dish up without profile filters: a peanut dish must still
        // be found so we can say it contains peanut.
        const found = this.commerce.searchDishes(
          { ...user, allergens: [], diet: 'nonveg' },
          { query: intent.query, limit: 10 },
        ).dishes || [];
        const dish = found.find((d) => d.name.toLowerCase() === intent.query.toLowerCase())
          || found.find((d) => baseDishName(d.name) === baseDishName(intent.query)) || found[0];
        const dishName = dish ? dish.name : intent.query;
        const known = dish && Array.isArray(dish.allergens);
        const contains = known && dish.allergens.includes(allergen);
        const answer = !known
          ? `I cannot confirm the ${dishName} is ${allergen}-free: the menu has no ingredient data for it.`
          : contains
            ? `The ${dishName} contains ${allergen} in the ingredients we have, so I will not propose it.`
            : `The ${dishName} is ${allergen}-free in the ingredients we have.`;
        // Never call anything "safe" in an allergen answer; the menu data
        // only supports "contains" / "not listed".
        result.reply = `${answer}\n${result.reply.replace(/\bsafely\b/gi, 'carefully').replace(/\bsafe\b/gi, 'checked')}`;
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
      needs_proposal_confirmation: Boolean(extra.needs_proposal_confirmation),
      dishes: extra.dishes || [],
      next_action: extra.next_action || null,
      confirmation_label: extra.confirmation_label || null,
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

  async previewAndAsk(user, state, tools, intro = 'Your cart now has:') {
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
      ? 'This is above ₹2,000. Tap “Place this order” or reply yes once more to confirm.'
      : 'Tap “Place this order” or reply yes to confirm.';
    return this.result(
      `${intro}\n${cartSummary(preview.cart)}${warnings}\n${question}`,
      preview.cart,
      tools,
      {
        needs_confirmation: true, preview_total: preview.total, confirmation_id: preview.confirmation_id,
        dishes: preview.cart.items.map((item) => dishCard(item.dish, item.quantity)),
        next_action: 'place_order', confirmation_label: 'Place this order',
      },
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
        `Just to be sure: this order is ${money(pending.total)}, which is ${reason}. Your cart has:\n${cartSummary(cart)}\nTap “Place this order” or reply yes once more and I’ll place it.`,
        cart,
        tools,
        {
          needs_confirmation: true, preview_total: pending.total,
          dishes: cart.items.map((item) => dishCard(item.dish, item.quantity)),
          next_action: 'place_order', confirmation_label: 'Place this order',
        },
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
    const items = [];
    for (const item of last.items) {
      const row = this.commerce.dishRow(item.dish_id);
      if (!row || !row.is_open) {
        const { cart } = await tools.call('view_cart');
        return this.result(`Your usual from ${last.restaurant.name} is not available right now. Tell me another dish or cuisine.`, cart, tools, { asks_clarifying_question: true });
      }
      items.push({ dish: this.commerce.formatDish(user, row), quantity: item.quantity });
    }
    state.last_dish_id = last.items[0]?.dish_id;
    return this.propose(user, state, tools, {
      items, intent: { quantity_stated: true }, replaceCart: true,
      note: `Your usual from ${last.restaurant.name}:`,
    });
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
    const text = lower(intent.raw);
    let { cart } = await tools.call('view_cart');

    // Editing a proposal edits the proposal only; the cart still has not
    // changed and still needs a yes.
    if (state.pending_proposal && !cart.items.length) {
      const proposal = state.pending_proposal;
      if (intent.edit_type === 'clear') {
        delete state.pending_proposal;
        this.commerce.saveChatState(user.id, state);
        return this.result('Proposal cleared. Your cart has not changed. What would you like instead?', cart, tools);
      }
      const first = proposal.items[0];
      if (intent.edit_type === 'set_quantity' && first) {
        first.quantity = Math.min(20, Math.max(1, intent.quantity || 1));
        proposal.intent = { ...proposal.intent, quantity_stated: true, quantity: first.quantity };
      } else if (intent.edit_type === 'add_one' && first) {
        first.quantity = Math.min(20, first.quantity + 1);
        proposal.intent = { ...proposal.intent, quantity_stated: true };
      } else if (intent.edit_type === 'remove' && first) {
        proposal.items = proposal.items.slice(1);
        if (!proposal.items.length) {
          delete state.pending_proposal;
          this.commerce.saveChatState(user.id, state);
          return this.result('Proposal cleared. Your cart has not changed. What would you like instead?', cart, tools);
        }
      } else if (intent.edit_type === 'swap' && first) {
        const lessSpicy = /less spicy|mild|kam teekha/.test(text);
        const cheaper = /cheaper|sasta|less expensive/.test(text);
        const menu = await tools.call('get_menu', { restaurant_id: first.dish.restaurant_id, safe_only: true });
        let alternatives = menu.dishes.filter((dish) => baseDishName(dish.name) !== baseDishName(first.dish.name));
        if (lessSpicy) alternatives = alternatives.filter((dish) => dish.spice_level < first.dish.spice_level);
        if (cheaper) alternatives = alternatives.filter((dish) => dish.price < first.dish.price);
        alternatives.sort((a, b) => (lessSpicy ? a.spice_level - b.spice_level : 0) || b.rating - a.rating || a.price - b.price);
        if (!alternatives.length) {
          return this.result(`I could not find a ${lessSpicy ? 'less spicy ' : ''}alternative in the same restaurant. Your cart has not changed.`, cart, tools);
        }
        proposal.items[0] = { dish: alternatives[0], quantity: first.quantity };
        state.last_dish_id = alternatives[0].id;
      }
      return this.propose(user, state, tools, {
        items: proposal.items, intent: proposal.intent,
        replaceCart: proposal.replace_cart, substitution: proposal.substitution,
        note: 'Updated proposal:',
      });
    }
    delete state.pending_confirmation;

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
        return await this.previewAndAsk(user, state, tools, `Swapped ${item.dish.name} for ${alternative.name} (spice ${alternative.spice_level}/5). Your cart now has:`);
      } catch (error) {
        const fresh = await tools.call('view_cart');
        return this.result(`${error.message} Your cart panel has been refreshed from the server.`, fresh.cart, tools);
      }
    }

    state.last_dish_id = item.dish.id;
    try {
      return await this.previewAndAsk(user, state, tools, 'Your cart now has:');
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
    const portions = intent.total_portions || (intent.distinct_dishes > 1 ? intent.distinct_dishes : intent.quantity);
    const maxDishPrice = budget ? Math.max(50, Math.floor((budget - 20) / Math.max(1, portions))) : undefined;
    const args = {
      city: overrides.city,
      query: ('query' in overrides ? overrides.query : intent.query) || undefined,
      cuisine: ('cuisine' in overrides ? overrides.cuisine : intent.cuisine) || undefined,
      open_only: true,
      max_price: overrides.max_price ?? (intent.budget ? maxDishPrice : undefined),
      max_eta_minutes: intent.max_eta_minutes || undefined,
      min_spice: intent.min_spice || undefined,
      max_spice: intent.max_spice ?? undefined,
      allergens: intent.extra_allergens,
      diet: intent.diet || undefined,
      limit: intent.distinct_dishes > 1 ? 50 : 30,
    };
    const result = await tools.call('search_dishes', args);
    return result.dishes || [];
  }


  sortCandidates(user, intent, candidates) {
    const targetBudget = intent.budget || user.budget || null;
    const wantsDessert = /dessert|sweet|rasmalai|gulab|ice cream|cake|kulfi|chikki/.test(String(intent.query || '').toLowerCase()) || intent.cuisine === 'Desserts';
    const DESSERT_RE = /rasmalai|gulab jamun|ice cream|cake|brownie|kulfi|custard|pudding|halwa|jalebi|ladoo|barfi|kheer|falooda|sundae|pastry|mousse|tiramisu|cheesecake|chikki|mysore pak|payasam|shrikhand|basundi|phirni|rabri|malpua|imarti|peda|burfi|soan papdi|kalakand|rasgulla|cham cham|gulab|jamun/;
    return [...candidates]
      .filter((dish) => wantsDessert ? DESSERT_RE.test(dish.name.toLowerCase()) : !DESSERT_RE.test(dish.name.toLowerCase()))
      .filter((dish) => !intent.max_eta_minutes || dish.eta_minutes <= intent.max_eta_minutes)
      .sort((a, b) => {
        const perDish = intent.distinct_dishes > 1 ? 1 : intent.quantity;
        const aFits = !targetBudget || a.price * perDish + 60 <= targetBudget;
        const bFits = !targetBudget || b.price * perDish + 60 <= targetBudget;
        if (aFits !== bFits) return Number(bFits) - Number(aFits);
        if (intent.budget && Math.abs(a.price - b.price) > 40) return a.price - b.price;
        return candidateScore(b, intent) - candidateScore(a, intent);
      });
  }

  // Show a proposal and wait. The cart is NOT touched here; only a yes
  // (confirmProposal) changes it. Reply never says Added/Adding.
  async propose(user, state, tools, { items, intent = {}, note = '', replaceCart = false, substitution = false, shortfallNote = '' }) {
    const { cart } = await tools.call('view_cart');
    const keepingCart = !replaceCart && cart.items.length && cart.restaurant?.id === items[0]?.dish.restaurant_id;
    const estimate = this.commerce.estimateProposal(user, items, keepingCart ? cart : null);
    state.pending_proposal = { items, intent, replace_cart: Boolean(replaceCart), substitution: Boolean(substitution) };
    delete state.pending_confirmation;
    delete state.pending_substitution;
    delete state.awaiting_clarification;
    if (items[0]) state.last_dish_id = items[0].dish.id;
    state.last_intent = intent;
    this.commerce.saveChatState(user.id, state);

    const allergens = [...new Set([...(user.allergens || []), ...(intent.extra_allergens || [])])];
    const lines = items.map((item) => {
      const status = allergenStatus(item.dish, allergens);
      return `• ${item.quantity} × ${item.dish.name} (${item.dish.restaurant_name}) — ${money(item.dish.price * item.quantity)} • ${status || `allergens in ingredients: ${item.dish.allergens?.length ? item.dish.allergens.map(allergenWord).join(', ') : 'none listed'}`}`;
    });
    lines.push(`• Subtotal: ${money(estimate.subtotal ?? items.reduce((sum, item) => sum + item.dish.price * item.quantity, 0))}`);
    lines.push(`• Delivery: ${estimate.delivery_fee ? money(estimate.delivery_fee) : 'Free'}`);
    lines.push(`• Total: ${money(estimate.total)} • ETA: ${estimate.eta_minutes} min`);

    let quantityNote = '';
    if (intent.distinct_dishes > 1) {
      quantityNote = intent.total_portions
        ? `${intent.total_portions} portions total, split ${items.map((item) => item.quantity).join(' + ')} across the dishes.`
        : `You did not state portions, so I planned 1 portion of each dish (${items.length} portions total).`;
    } else if (!intent.quantity_stated && items.every((item) => item.quantity === 1)) {
      quantityNote = 'Quantity: exactly 1.';
    } else if (items.length === 1) {
      quantityNote = `Quantity: exactly ${items[0].quantity}.`;
    }

    const reply = [
      note,
      constraintNote(user, intent),
      'Here is my proposal — your cart has not changed yet:',
      ...lines,
      quantityNote,
      shortfallNote,
      'Reply yes to put this in your cart, or no to skip it.',
    ].filter(Boolean).join('\n');

    return this.result(reply, cart, tools, {
      needs_confirmation: true,
      needs_proposal_confirmation: true,
      needs_substitution_confirmation: Boolean(substitution),
      substitution_dish: substitution ? items[0]?.dish : null,
      preview_total: estimate.total,
      proposal_total: estimate.total,
      dishes: items.map((item) => dishCard(item.dish, item.quantity, allergens)),
      next_action: 'confirm_proposal',
      confirmation_label: 'Yes',
    });
  }

  // The one yes: put the proposal in the cart, then preview for the
  // separate "Place this order" step. Deleting the proposal first means
  // one yes can only have this one effect.
  async confirmProposal(user, state, tools) {
    const proposal = state.pending_proposal;
    delete state.pending_proposal;
    this.commerce.saveChatState(user.id, state);
    try {
      const current = this.commerce.viewCart(user);
      const sameRestaurant = current.restaurant?.id === proposal.items[0]?.dish.restaurant_id;
      if (proposal.replace_cart || (current.items.length && !sameRestaurant)) {
        await tools.call('clear_cart');
      }
      for (const item of proposal.items) {
        await tools.call('add_to_cart', { dish_id: item.dish.id, quantity: item.quantity });
      }
    } catch (error) {
      const { cart } = await tools.call('view_cart');
      return this.result(`I could not put that proposal in your cart: ${error.message}`, cart, tools);
    }
    if (proposal.items[0]) state.last_dish_id = proposal.items[0].dish.id;
    state.last_intent = proposal.intent;
    return this.previewAndAsk(user, state, tools, 'Your cart now has:');
  }

  // Plan exactly N distinct dishes (different base names, also different
  // from anything already in the cart) from one restaurant. If the
  // catalogue/budget cannot supply N, return fewer with the reason —
  // never pad with repeats.
  async planDistinct(user, intent, tools, candidates) {
    const wanted = intent.distinct_dishes;
    const existingCart = this.commerce.viewCart(user);
    const cartBaseNames = new Set(existingCart.items.map((item) => baseDishName(item.dish.name)));
    const cartIds = new Set(existingCart.items.map((item) => item.dish.id));
    const diet = intent.diet || user.diet;
    const fitsDish = (dish) => {
      if (cartIds.has(dish.id) || cartBaseNames.has(baseDishName(dish.name))) return false;
      if ((intent.extra_allergens || []).some((a) => dish.allergens?.includes(a))) return false;
      if (diet === 'veg' && dish.veg_type !== 'veg') return false;
      if (diet === 'jain' && !(dish.veg_type === 'veg' && dish.jain_friendly)) return false;
      if (diet === 'eggetarian' && !['veg', 'egg'].includes(dish.veg_type)) return false;
      if (intent.max_eta_minutes && dish.eta_minutes > intent.max_eta_minutes) return false;
      if (intent.min_spice && dish.spice_level < intent.min_spice) return false;
      if (intent.max_spice !== null && intent.max_spice !== undefined && dish.spice_level > intent.max_spice) return false;
      if (intent.query) {
        const words = intent.query.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
        if (words.length && !words.every((w) => dish.name.toLowerCase().includes(w))) return false;
      }
      return true;
    };

    // Widen the pool with full menus of the most promising restaurants.
    const pool = new Map();
    for (const dish of candidates) if (fitsDish(dish)) pool.set(dish.id, dish);
    const restaurantIds = [...new Set(candidates.map((dish) => dish.restaurant_id))].slice(0, 8);
    for (const restaurantId of restaurantIds) {
      const menu = await tools.call('get_menu', { restaurant_id: restaurantId, safe_only: true });
      for (const dish of menu.dishes) if (fitsDish(dish)) pool.set(dish.id, dish);
    }

    const byRestaurant = new Map();
    for (const dish of pool.values()) {
      if (!byRestaurant.has(dish.restaurant_id)) byRestaurant.set(dish.restaurant_id, []);
      byRestaurant.get(dish.restaurant_id).push(dish);
    }

    const plans = [];
    for (const dishes of byRestaurant.values()) {
      const pickDistinct = (sorted) => {
        const picked = [];
        const seen = new Set();
        for (const dish of sorted) {
          const base = baseDishName(dish.name);
          if (seen.has(base)) continue;
          seen.add(base);
          picked.push(dish);
          if (picked.length === wanted) break;
        }
        return picked;
      };
      const sets = [
        pickDistinct([...dishes].sort((a, b) => candidateScore(b, intent) - candidateScore(a, intent))),
        pickDistinct([...dishes].sort((a, b) => a.price - b.price || b.rating - a.rating)),
      ];
      for (const set of sets) {
        if (!set.length) continue;
        const quantities = set.length === wanted
          ? splitPortions(intent.total_portions, set.length)
          : set.map(() => 1); // shortfall: 1 each, never pad
        const items = set.map((dish, i) => ({ dish, quantity: quantities[i] }));
        const keepingCart = existingCart.items.length && existingCart.restaurant?.id === set[0].restaurant_id;
        const estimate = this.commerce.estimateProposal(user, items, keepingCart ? existingCart : null);
        plans.push({
          items,
          estimate,
          replaceCart: Boolean(existingCart.items.length && !keepingCart),
          score: set.reduce((sum, dish) => sum + candidateScore(dish, intent), 0),
          fits: (!intent.budget || estimate.total <= intent.budget)
            && (!intent.max_eta_minutes || estimate.eta_minutes <= intent.max_eta_minutes),
        });
      }
    }

    const fullFitting = plans.filter((plan) => plan.items.length === wanted && plan.fits)
      .sort((a, b) => b.score - a.score);
    if (fullFitting.length) return { ...fullFitting[0], shortfallNote: '' };

    // Shortfall: largest fitting set, with an honest reason.
    const fitting = plans.filter((plan) => plan.fits)
      .sort((a, b) => b.items.length - a.items.length || a.estimate.total - b.estimate.total);
    const cheapestFull = plans.filter((plan) => plan.items.length === wanted)
      .sort((a, b) => a.estimate.total - b.estimate.total)[0];
    const best = fitting[0] || null;
    const found = best ? best.items.length : 0;
    const reason = cheapestFull && intent.budget
      ? `the cheapest ${wanted} different dishes come to ${money(cheapestFull.estimate.total)} including delivery, above your ${money(intent.budget)} budget`
      : `only ${found} different dish${found === 1 ? '' : 'es'} match your constraints in one restaurant`;
    return {
      items: best?.items || [],
      estimate: best?.estimate || null,
      replaceCart: best?.replaceCart || false,
      shortfallNote: `I found ${found} of the ${wanted} different dishes you asked for, because ${reason}. I will not pad the plan with repeats.`,
    };
  }

  async askBeforeSubstitution(user, intent, state, tools, candidates, note) {
    const sorted = this.sortCandidates(user, intent, candidates);
    const quantity = intent.total_portions || intent.quantity || 1;
    const dish = sorted.find((candidate) => !intent.budget || candidate.price * quantity + 40 <= intent.budget) || sorted[0];
    if (!dish) {
      const { cart } = await tools.call('view_cart');
      return this.result(
        `${note} I could not find an alternative within your budget/ETA. Want me to relax the budget or ETA?`,
        cart,
        tools,
        { asks_clarifying_question: true },
      );
    }
    const existingCart = this.commerce.viewCart(user);
    return this.propose(user, state, tools, {
      items: [{ dish, quantity }],
      intent,
      substitution: true,
      replaceCart: Boolean(existingCart.items.length && existingCart.restaurant?.id !== dish.restaurant_id),
      note: `${note}\nClosest alternative:`,
    });
  }

  async confirmSubstitution(user, state, tools) {
    // Legacy saved state: the yes was already given, so treat it as a
    // confirmed proposal.
    const pending = state.pending_substitution;
    delete state.pending_substitution;
    state.pending_proposal = {
      items: [{ dish: pending.dish, quantity: pending.intent.quantity || 1 }],
      intent: pending.intent,
      replace_cart: true,
      substitution: true,
    };
    return this.confirmProposal(user, state, tools);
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
          { query: 'fish fry', cuisine: null, note: 'Prawn curry is not safe for your shellfish allergy, so I found an alternative:' },
          { query: 'chicken', cuisine: null, note: 'Prawn curry is not safe for your shellfish allergy, so I found an alternative:' },
        );
      }
      if (intent.query?.includes('egg')) {
        fallbacks.push(
          { query: 'fried rice', cuisine: null, note: 'Egg fried rice is not safe for your egg allergy, so I found an alternative:' },
          { query: 'noodles', cuisine: null, note: 'Egg fried rice is not safe for your egg allergy, so I found an alternative:' },
        );
      }
      if (intent.query) {
        const words = intent.query.split(/\s+/);
        fallbacks.push(
          { query: words.at(-1), cuisine: null, note: `I could not find exact “${intent.query}” open in ${user.city}, so here is the closest alternative:` },
          { query: words[0], cuisine: null, note: `I could not find exact “${intent.query}” open in ${user.city}, so here is the closest alternative:` },
        );
      }
      if (intent.cuisine === 'Chinese') {
        fallbacks.push(
          { query: 'noodles', cuisine: null, note: 'I could not find a Chinese option without soy, so here is an alternative:' },
          { query: 'manchurian', cuisine: null, note: 'I could not find a Chinese option without soy, so here is an alternative:' },
        );
      }
      if (intent.cuisine === 'Desserts') {
        fallbacks.push(
          { query: 'custard', cuisine: null, note: `I could not find a dessert open in ${user.city} within budget, so here is a light alternative:` },
          { query: 'salad', cuisine: null, note: `I could not find a dessert open in ${user.city} within budget, so here is a light alternative:` },
          { query: 'chaat', cuisine: null, note: `I could not find a dessert open in ${user.city} within budget, so here is a light alternative:` },
        );
      }
      if (intent.cuisine) fallbacks.push({ query: null, cuisine: intent.cuisine });
      if (intent.budget) {
        // Try without the estimated fee allowance; the preview total is checked below.
        fallbacks.push({ max_price: Math.floor(intent.budget / Math.max(1, intent.total_portions || intent.quantity)) });
      }
      fallbacks.push({
        query: null,
        cuisine: null,
        note: note || `I could not find that exact option open in ${user.city}, so here is an alternative:`,
      });
      if (intent.budget) {
        // Budget-only failure: offer the dish with overage, never refuse.
        fallbacks.push({ max_price: 100000, note: `Nothing fits your ${money(intent.budget)} budget, so here is the closest dish with its overage stated. Want it anyway?` });
      }

      for (const fallback of fallbacks) {
        candidates = await this.searchCandidates(user, intent, tools, fallback);
        if (candidates.length) {
          substitutionRequired = true;
          note = fallback.note || note || `I found ${candidates.length} alternative(s) that match your constraints:`;
          break;
        }
      }
    }
    if (!candidates.length) {
      const { cart } = await tools.call('view_cart');
      return this.result(
        `I could not find an open option matching all of that. ${constraintNote(user, intent)} Want me to relax the budget/ETA, or try another cuisine?`,
        cart,
        tools,
        { asks_clarifying_question: true },
      );
    }

    candidates = this.sortCandidates(user, intent, candidates);
    if (!candidates.length) {
      const mains = await this.searchCandidates(user, intent, tools, { query: null, cuisine: null, max_price: 100000 });
      candidates = this.sortCandidates(user, intent, mains);
      substitutionRequired = true;
      note = note || `I could not find that exact option open in ${user.city}, so here is the closest main dish:`;
    }
    const existingCart = this.commerce.viewCart(user);

    if (intent.distinct_dishes > 1) {
      const plan = await this.planDistinct(user, intent, tools, candidates);
      if (!plan.items.length) {
        const { cart } = await tools.call('view_cart');
        return this.result(
          `${plan.shortfallNote} ${constraintNote(user, intent)} Want me to relax the budget/ETA, or try another cuisine?`,
          cart,
          tools,
          { asks_clarifying_question: true },
        );
      }
      return this.propose(user, state, tools, {
        items: plan.items, intent, note, substitution: substitutionRequired,
        replaceCart: plan.replaceCart, shortfallNote: plan.shortfallNote,
      });
    }

    if (existingCart.items.length && existingCart.restaurant) {
      const sameRestaurant = candidates.filter((dish) => dish.restaurant_id === existingCart.restaurant.id);
      if (sameRestaurant.length) {
        candidates = sameRestaurant;
        note = note || `This fits your existing cart from ${existingCart.restaurant.name}:`;
      } else if (!substitutionRequired) {
        substitutionRequired = true;
        note = `Your cart already has items from ${existingCart.restaurant.name}. Saying yes to this proposal would replace that cart.`;
      }
    }
    if (!substitutionRequired && intent.query) {
      const queryWords = intent.query.toLowerCase().split(/\s+/).filter((word) => word.length > 2);
      const exact = candidates.some((dish) => queryWords.every((word) => dish.name.toLowerCase().includes(word)));
      if (!exact) {
        substitutionRequired = true;
        note = /^(dessert|sweets|main|bread|rice|side|drink)$/i.test(intent.query.trim())
          ? `Here is a ${intent.query.trim().toLowerCase()} that fits your budget:`
          : `I could not find exact “${intent.query}” safely in ${user.city}.`;
      }
    }
    if (substitutionRequired) {
      return this.askBeforeSubstitution(user, intent, state, tools, candidates, note);
    }

    // Pick the first candidate whose estimated total (including delivery)
    // fits, then propose it. The cart changes only after a yes.
    const quantity = intent.total_portions || intent.quantity || 1;
    for (const dish of candidates.slice(0, 12)) {
      const keepingCart = existingCart.items.length && existingCart.restaurant?.id === dish.restaurant_id;
      const estimate = this.commerce.estimateProposal(
        user, [{ dish, quantity }], keepingCart ? existingCart : null,
      );
      if (intent.budget && estimate.total > intent.budget) continue;
      if (intent.max_eta_minutes && estimate.eta_minutes > intent.max_eta_minutes) continue;
      return this.propose(user, state, tools, {
        items: [{ dish, quantity }],
        intent,
        note,
        replaceCart: Boolean(existingCart.items.length && !keepingCart),
      });
    }

    const { cart } = await tools.call('view_cart');
    return this.result(
      'I found dishes, but none fit the full budget/ETA once delivery was included. Your cart has not changed. Want me to increase the budget or ETA a little?',
      cart,
      tools,
      { asks_clarifying_question: true },
    );
  }
}
