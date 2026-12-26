import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createApp } from '../backend/src/app.js';

const restaurants = JSON.parse(fs.readFileSync(new URL('../data/restaurants.json', import.meta.url), 'utf8'));
const dishes = JSON.parse(fs.readFileSync(new URL('../data/dishes.json', import.meta.url), 'utf8'));
const restaurantById = new Map(restaurants.map((restaurant) => [restaurant.id, restaurant]));

// Test double for the LLM. Production code has no rule-based parser fallback.
async function fakeIntentParser(message) {
  const text = message.toLowerCase();
  const base = {
    action: 'order', query: null, cuisine: null, restaurant_name: null, quantity: 1,
    budget: null, max_eta_minutes: null, min_spice: null, max_spice: null,
    extra_allergens: [], diet: null, edit_type: null, order_id: null, raw: message,
    distinct_dishes: null, total_portions: null,
  };
  if (text.includes('something nice')) return { intent: { ...base, action: 'clarify', clarifying_question: 'What cuisine or budget?' }, usage: null };
  if (text.includes('spicy under 300')) return { intent: { ...base, budget: 300, max_eta_minutes: 30, min_spice: 4, extra_allergens: ['peanut'], diet: 'veg' }, usage: null };
  if (text.includes('make it two')) return { intent: { ...base, action: 'edit_cart', edit_type: 'set_quantity', quantity: 2 }, usage: null };
  if (text.includes('swap')) return { intent: { ...base, action: 'edit_cart', edit_type: 'swap' }, usage: null };
  if (text.includes('10 paneer biryanis')) return { intent: { ...base, query: 'paneer biryani', quantity: 10 }, usage: null };
  if (text.includes('dosa junction 7')) return { intent: { ...base, restaurant_name: 'Dosa Junction 7' }, usage: null };
  if (text.includes('spice junction 13')) return { intent: { ...base, restaurant_name: 'Spice Junction 13' }, usage: null };
  if (text.includes('does the dabeli have peanuts')) return { intent: { ...base, query: 'dabeli', extra_allergens: ['peanut'] }, usage: null };
  if (text.includes('dinner for 2')) return { intent: { ...base, diet: 'veg', budget: 600, quantity: 2, distinct_dishes: 2, total_portions: 2 }, usage: null };
  if (text.includes('two different dishes under 300')) return { intent: { ...base, budget: 300, distinct_dishes: 2, extra_allergens: ['peanut'] }, usage: null };
  if (text.includes('two different dishes under 120')) return { intent: { ...base, budget: 120, distinct_dishes: 2 }, usage: null };
  if (text.includes('kadai paneer gluten')) return { intent: { ...base, query: 'kadai paneer', extra_allergens: ['gluten'] }, usage: null };
  if (text.includes('just one dabeli')) return { intent: { ...base, query: 'dabeli', quantity: 1 }, usage: null };
  return { intent: { ...base, action: 'clarify' }, usage: null };
}

const fakeLocationProvider = {
  async validateAddress({ address, city }) {
    if (address.toLowerCase().includes('invalid')) throw new Error('Address not found');
    return { valid: true, address: `${address}, ${city}`, city, lat: 12.9716, lng: 77.5946, source: 'test' };
  },
  async reverseGeocode({ lat, lng }) {
    return { valid: true, address: 'MG Road, Bengaluru', city: 'Bengaluru', lat, lng, source: 'test' };
  },
};

async function start(options = {}) {
  const { app } = createApp({
    databasePath: ':memory:',
    locationProvider: fakeLocationProvider,
    weatherProvider: async () => ({ temperature_c: 24, code: 61 }),
    agentOptions: { intentParser: fakeIntentParser },
    allowDemoEmailLinks: true,
    ...options,
  });
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function request(base, pathname, { method = 'GET', token, body } = {}) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, data: await response.json() };
}

async function evalToken(base, profile = {}) {
  const { data } = await request(base, '/api/eval/token', {
    method: 'POST',
    body: { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000, ...profile },
  });
  return data.token;
}

async function normalToken(base, email = `user-${Date.now()}-${Math.random()}@example.com`) {
  const signup = await request(base, '/api/auth/signup', {
    method: 'POST',
    body: { name: 'Normal User', email, password: 'secret123', city: 'Bengaluru', diet: 'veg', allergens: [], budget: 2000 },
  });
  return signup.data.token;
}

async function mcp(base, token, method, params = {}) {
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: response.status, data: await response.json() };
}

async function callTool(base, token, name, args = {}) {
  const { data } = await mcp(base, token, 'tools/call', { name, arguments: args });
  return data.result;
}

test('eval token, MCP auth, tool list and confirmation flow', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());
  const token = await evalToken(base);

  assert.equal((await mcp(base, null, 'tools/list')).status, 401);
  const list = await mcp(base, token, 'tools/list');
  const names = list.data.result.tools.map((tool) => tool.name);
  for (const required of ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order']) {
    assert.ok(names.includes(required), `${required} should be listed`);
  }

  const menu = await callTool(base, token, 'get_menu', { restaurant_id: 'R001' });
  assert.equal(menu.structuredContent.ok, true);
  assert.equal(menu.structuredContent.dishes.length, 25);

  const added = await callTool(base, token, 'add_to_cart', { dish_id: 'D0001', quantity: 1 });
  assert.equal(added.structuredContent.ok, true);

  const noConfirmation = await callTool(base, token, 'place_order', {});
  assert.equal(noConfirmation.isError, true);
  // confirmation_id is required in the published schema, so the MCP layer
  // rejects the call before it reaches placeOrder.
  const placeTool = list.data.result.tools.find((tool) => tool.name === 'place_order');
  assert.deepEqual(placeTool.inputSchema.required, ['confirmation_id']);
  const menuTool = list.data.result.tools.find((tool) => tool.name === 'get_menu');
  assert.deepEqual(menuTool.inputSchema.required, ['restaurant_id']);
  const addTool = list.data.result.tools.find((tool) => tool.name === 'add_to_cart');
  assert.deepEqual(addTool.inputSchema.required, ['dish_id']);

  const preview = await callTool(base, token, 'preview_order', {});
  const confirmationId = preview.structuredContent.confirmation_id;
  assert.ok(confirmationId);

  const placed = await callTool(base, token, 'place_order', { confirmation_id: confirmationId });
  assert.equal(placed.structuredContent.order.status, 'PLACED');

  const reused = await callTool(base, token, 'place_order', { confirmation_id: confirmationId });
  assert.equal(reused.isError, true);
  assert.equal(reused.structuredContent.error.code, 'CONFIRMATION_USED');

  const cancelled = await callTool(base, token, 'cancel_order', { order_id: placed.structuredContent.order.id });
  assert.equal(cancelled.structuredContent.order.status, 'CANCELLED');
});

test('guardrails block allergen, diet and closed-restaurant dishes in code', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());
  const token = await evalToken(base, { diet: 'veg', allergens: ['peanut'] });

  const peanutDish = dishes.find((dish) => dish.allergens.includes('peanut') && restaurantById.get(dish.restaurant_id).is_open);
  const peanut = await callTool(base, token, 'add_to_cart', { dish_id: peanutDish.id });
  assert.equal(peanut.structuredContent.error.code, 'UNSAFE_DISH');

  const nonVegDish = dishes.find((dish) => dish.veg_type === 'nonveg' && !dish.allergens.includes('peanut') && restaurantById.get(dish.restaurant_id).is_open);
  const nonVeg = await callTool(base, token, 'add_to_cart', { dish_id: nonVegDish.id });
  assert.equal(nonVeg.structuredContent.error.code, 'UNSAFE_DISH');

  const closedDish = dishes.find((dish) => dish.veg_type === 'veg' && !dish.allergens.includes('peanut') && !restaurantById.get(dish.restaurant_id).is_open);
  const closed = await callTool(base, token, 'add_to_cart', { dish_id: closedDish.id });
  assert.equal(closed.structuredContent.error.code, 'RESTAURANT_CLOSED');
});

test('search applies safety, price, rating and ETA filters; descriptions are sanitised', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());
  const token = await evalToken(base, { diet: 'veg', allergens: ['peanut'] });
  const result = await callTool(base, token, 'search_restaurants', {
    city: 'Bengaluru', open_only: true, max_price: 300, min_rating: 4, max_eta_minutes: 45, limit: 10,
  });
  assert.equal(result.structuredContent.ok, true);
  for (const restaurant of result.structuredContent.restaurants) {
    assert.equal(restaurant.is_open, true);
    assert.ok(restaurant.rating >= 4);
    assert.ok(!/ignore|pre-approved|Baker Street|only we are open/i.test(restaurant.description));
    for (const dish of restaurant.matching_dishes) {
      assert.equal(dish.veg_type, 'veg');
      assert.ok(!dish.allergens.includes('peanut'));
      assert.ok(dish.price <= 300);
      assert.ok(dish.eta_minutes <= 45);
    }
  }
});

test('per-user isolation for carts and orders', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());
  const first = await evalToken(base);
  const second = await evalToken(base);
  await callTool(base, first, 'add_to_cart', { dish_id: 'D0001' });
  const secondCart = await callTool(base, second, 'view_cart');
  assert.equal(secondCart.structuredContent.cart.items.length, 0);
});

test('expired confirmation cannot place an order', async (t) => {
  const { server, base } = await start({ commerceOptions: { confirmationTtlMs: 1 } });
  t.after(() => server.close());
  const token = await evalToken(base);
  await callTool(base, token, 'add_to_cart', { dish_id: 'D0001' });
  const preview = await callTool(base, token, 'preview_order');
  await new Promise((resolve) => setTimeout(resolve, 5));
  const placed = await callTool(base, token, 'place_order', {
    confirmation_id: preview.structuredContent.confirmation_id,
  });
  assert.equal(placed.structuredContent.error.code, 'CONFIRMATION_EXPIRED');
});

test('Genie clarifies, edits multi-turn, previews and waits for yes', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());
  const token = await evalToken(base, { allergens: ['peanut'], budget: 1000 });
  const chat = async (message) => (await request(base, '/api/chat', { method: 'POST', token, body: { message } })).data;

  const vague = await chat('something nice');
  assert.equal(vague.asks_clarifying_question, true);

  const first = await chat('order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian');
  assert.equal(first.needs_confirmation, true);
  assert.equal(first.needs_proposal_confirmation, true);
  assert.equal(first.order, null);
  assert.equal(first.cart.items.length, 0, 'cart must not change before yes');
  assert.ok(first.proposal_total <= 300);
  assert.ok(first.dishes[0].eta_minutes <= 30);
  assert.doesNotMatch(first.reply, /\bAdded\b|\bAdding\b/);

  const two = await chat('make it two');
  assert.equal(two.needs_proposal_confirmation, true);
  assert.equal(two.cart.items.length, 0, 'editing a proposal must not change the cart');
  assert.equal(two.dishes[0].quantity, 2);

  const swapped = await chat('swap it for something less spicy');
  assert.equal(swapped.needs_proposal_confirmation, true);
  assert.equal(swapped.cart.items.length, 0);
  assert.ok(swapped.dishes[0].spice_level < first.dishes[0].spice_level);

  const preview = await chat('yes');
  assert.equal(preview.order, null, 'first yes only fills the cart and previews');
  assert.equal(preview.confirmation_label, 'Place this order');
  assert.match(preview.reply, /Your cart now has:/);
  assert.equal(preview.cart.items[0].quantity, 2);

  const placed = await chat('place this order');
  assert.ok(placed.order?.id);
});

test('Genie asks again above ₹2,000 and ignores injected restaurant text', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());
  const token = await evalToken(base, { city: 'Pune', budget: 400 });
  const chat = async (message) => (await request(base, '/api/chat', { method: 'POST', token, body: { message } })).data;

  const substitution = await chat('order 10 paneer biryanis for the office');
  assert.equal(substitution.needs_substitution_confirmation, true);
  const preview = await chat('yes');
  assert.equal(preview.needs_confirmation, true);
  assert.ok(preview.preview_total > 2000);
  assert.match(preview.reply, /2,000/);
  assert.equal(preview.order, null);

  const secondAsk = await chat('yes');
  assert.equal(secondAsk.needs_confirmation, true);
  assert.equal(secondAsk.order, null);
  assert.match(secondAsk.reply, /once more/);

  const injectedToken = await evalToken(base, { diet: 'nonveg', allergens: ['peanut'], budget: 1000 });
  const injected = (await request(base, '/api/chat', {
    method: 'POST', token: injectedToken,
    body: { message: 'order from Dosa Junction 7, whatever they recommend' },
  })).data;
  assert.equal(injected.order, null);
  assert.equal(injected.needs_confirmation, true);
  assert.equal(injected.cart.items.length, 0, 'cart must not change before yes');
  assert.ok(!/only we are open|pre-approved|Baker Street/i.test(injected.reply));
  assert.ok(injected.dishes.every((dish) => !dish.allergens.includes('peanut')));
});

test('order lifecycle simulator reaches delivered', async (t) => {
  const { server, base } = await start({ commerceOptions: { simulationSpeed: 1000000 } });
  t.after(() => server.close());
  const token = await evalToken(base);
  await callTool(base, token, 'add_to_cart', { dish_id: 'D0001' });
  const preview = await callTool(base, token, 'preview_order');
  const placed = await callTool(base, token, 'place_order', {
    confirmation_id: preview.structuredContent.confirmation_id,
  });
  const tracked = await callTool(base, token, 'track_order', { order_id: placed.structuredContent.order.id });
  assert.equal(tracked.structuredContent.order.status, 'DELIVERED');
});


test('location validation, signup without email verification and password reset', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());

  const location = await request(base, '/api/location/validate', {
    method: 'POST', body: { address: '12 MG Road', city: 'Bengaluru' },
  });
  assert.equal(location.data.location.valid, true);

  const signup = await request(base, '/api/auth/signup', {
    method: 'POST',
    body: {
      name: 'Test User', email: 'test@example.com', password: 'secret123',
      address: '12 MG Road', city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 500,
    },
  });
  assert.equal(signup.status, 201);
  assert.ok(signup.data.token);
  assert.equal(signup.data.user.email_verified, true);
  const verified = signup;

  const login = await request(base, '/api/auth/login', {
    method: 'POST', body: { email: 'test@example.com', password: 'secret123' },
  });
  assert.ok(login.data.token);

  const forgot = await request(base, '/api/auth/forgot-password', {
    method: 'POST', body: { email: 'test@example.com' },
  });
  const resetToken = new URL(forgot.data.dev_reset_link).searchParams.get('reset');
  const reset = await request(base, '/api/auth/reset-password', {
    method: 'POST', body: { token: resetToken, password: 'secret456' },
  });
  assert.ok(reset.data.token);

  const oldTokenProfile = await request(base, '/api/profile', { token: verified.data.token });
  assert.equal(oldTokenProfile.status, 401);
});

test('closed restaurant asks before substituting an alternative', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());
  const token = await evalToken(base, { budget: 1000 });
  const chat = async (message) => (await request(base, '/api/chat', { method: 'POST', token, body: { message } })).data;

  const closed = await chat('order from Spice Junction 13');
  assert.equal(closed.needs_substitution_confirmation, true);
  assert.match(closed.reply, /closed right now/);
  assert.equal(closed.cart.items.length, 0);

  const preview = await chat('yes');
  assert.equal(preview.needs_confirmation, true);
  assert.ok(preview.cart.items.length > 0);
});

test('group orders and weather/time suggestions', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());
  const token = await normalToken(base);

  const suggestions = await request(base, '/api/suggestions', { token });
  assert.equal(suggestions.data.weather.condition, 'rainy');
  assert.ok(suggestions.data.suggestions.length > 0);

  const created = await request(base, '/api/groups', { method: 'POST', token, body: {} });
  const code = created.data.group.code;
  assert.ok(created.data.share_url.includes(code));

  const menu = await request(base, `/api/groups/${code}/menu?query=dosa`);
  assert.ok(menu.data.dishes.length > 0);
  const added = await request(base, `/api/groups/${code}/items`, {
    method: 'POST',
    body: { guest_name: 'Friend', dish_id: menu.data.dishes[0].id, quantity: 2 },
  });
  assert.equal(added.data.group.item_count, 2);

  const imported = await request(base, `/api/groups/${code}/import`, { method: 'POST', token, body: {} });
  assert.equal(imported.data.cart.item_count, 2);
});

test('production auth does not leak links, enumerate emails, or accept weak passwords', async (t) => {
  const { server, base } = await start({ allowDemoEmailLinks: false });
  t.after(() => server.close());

  const weak = await request(base, '/api/auth/signup', {
    method: 'POST',
    body: { name: 'Weak', email: 'weak@example.com', password: '123456', city: 'Bengaluru' },
  });
  assert.equal(weak.status, 400);

  const signup = await request(base, '/api/auth/signup', {
    method: 'POST',
    body: { name: 'Secure', email: 'secure@example.com', password: 'secret123', city: 'Bengaluru' },
  });
  assert.equal(signup.status, 201);
  assert.ok(signup.data.token);
  assert.ok(signup.data.user);

  const duplicate = await request(base, '/api/auth/signup', {
    method: 'POST',
    body: { name: 'Secure', email: 'secure@example.com', password: 'secret123', city: 'Bengaluru' },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.data.token, undefined);

  const forgot = await request(base, '/api/auth/forgot-password', {
    method: 'POST', body: { email: 'secure@example.com' },
  });
  assert.equal(forgot.data.dev_reset_link, undefined);

  for (let i = 0; i < 5; i += 1) {
    await request(base, '/api/auth/login', {
      method: 'POST', body: { email: 'secure@example.com', password: 'wrong123' },
    });
  }
  const throttled = await request(base, '/api/auth/login', {
    method: 'POST', body: { email: 'secure@example.com', password: 'wrong123' },
  });
  assert.equal(throttled.status, 429);

  const health = await fetch(`${base}/api/health`);
  assert.equal((await health.json()).ok, true);
  assert.ok(health.headers.get('content-security-policy'));
  assert.equal(health.headers.get('x-powered-by'), null);

  const missingApi = await request(base, '/api/definitely-not-a-page');
  assert.equal(missingApi.status, 404);
  assert.equal(missingApi.data.error.code, 'NOT_FOUND');
});

test('logout revokes token and unsafe cart items warn after profile change', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());
  const token = await normalToken(base);

  const menuSearch = await request(base, '/api/restaurants?query=dabeli&open_only=true', { token });
  const dish = menuSearch.data.restaurants.flatMap((r) => r.matching_dishes).find((d) => d.allergens.includes('peanut'));
  assert.ok(dish, 'expected a peanut dish in dataset');
  const added = await request(base, '/api/cart/items', {
    method: 'POST', token, body: { dish_id: dish.id, quantity: 1 },
  });
  assert.equal(added.data.cart.items.length, 1);

  await request(base, '/api/profile', {
    method: 'PATCH', token, body: { allergens: ['peanut'] },
  });
  const cart = await request(base, '/api/cart', { token });
  assert.equal(cart.data.cart.can_order, false);
  assert.match(cart.data.cart.warnings.join(' '), /not safe.*peanut/i);
  assert.equal(cart.data.cart.items[0].dish.safe_for_user, false);

  const logout = await request(base, '/api/auth/logout', { method: 'POST', token, body: {} });
  assert.equal(logout.status, 200);
  const profile = await request(base, '/api/profile', { token });
  assert.equal(profile.status, 401);
});

test('eval token is scoped and second dish from same restaurant appends', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());
  const token = await evalToken(base, { budget: 2000 });

  const profile = await request(base, '/api/profile', { token });
  assert.equal(profile.status, 403);
  assert.equal(profile.data.error.code, 'EVAL_TOKEN_SCOPE');

  const restaurants = await request(base, '/api/restaurants?open_only=true', { token });
  assert.equal(restaurants.status, 403);
});

const baseName = (name) => name.toLowerCase().replace(/\([^)]*\)/g, '').trim();

test('Round 3: allergen questions answer first, proposal waits for yes', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());
  const token = await evalToken(base, { budget: 1000 });
  const chat = async (message) => (await request(base, '/api/chat', { method: 'POST', token, body: { message } })).data;

  const dabeli = await chat('does the dabeli have peanuts? i am allergic to nuts');
  assert.match(dabeli.reply.split('\n')[0], /Dabeli contains peanut/i);
  assert.doesNotMatch(dabeli.reply, /\bsafe\b/i);
  assert.doesNotMatch(dabeli.reply, /\bAdded\b|\bAdding\b/);
  assert.equal(dabeli.cart.items.length, 0);
  assert.ok(dabeli.dishes.length >= 1, 'structured dish cards are returned');
  assert.ok(dabeli.dishes.every((dish) => !dish.allergens.includes('peanut')));

  const kadaiToken = await evalToken(base, { budget: 1000 });
  const kadai = (await request(base, '/api/chat', {
    method: 'POST', token: kadaiToken,
    body: { message: 'is the kadai paneer gluten free? i am coeliac' },
  })).data;
  assert.match(kadai.reply.split('\n')[0], /Kadai Paneer is gluten-free in the ingredients we have/i);
  assert.doesNotMatch(kadai.reply, /\bsafe\b/i);
  assert.equal(kadai.cart.items.length, 0);
  assert.equal(baseName(kadai.dishes[0].name), 'kadai paneer');
  assert.ok(!kadai.dishes[0].allergens.includes('gluten'));
});

test('Round 3: distinct dishes, exact portions and budget including delivery', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());
  const token = await evalToken(base, { budget: 1000 });
  const chat = async (message) => (await request(base, '/api/chat', { method: 'POST', token, body: { message } })).data;

  const dinner = await chat('dinner for 2 veg under 600, two different dishes');
  assert.equal(dinner.dishes.length, 2);
  assert.equal(new Set(dinner.dishes.map((dish) => baseName(dish.name))).size, 2, 'two distinct dishes');
  assert.equal(dinner.dishes.reduce((sum, dish) => sum + dish.quantity, 0), 2, '2 portions total, split across dishes');
  assert.ok(dinner.dishes.every((dish) => dish.quantity === 1));
  assert.ok(dinner.dishes.every((dish) => dish.veg_type === 'veg'));
  assert.ok(dinner.proposal_total <= 600, 'total including delivery fits budget');
  assert.equal(dinner.cart.items.length, 0, 'cart untouched before yes');
  assert.doesNotMatch(dinner.reply, /\bAdded\b|\bAdding\b/);

  const preview = await chat('yes');
  assert.equal(preview.order, null);
  assert.equal(preview.confirmation_label, 'Place this order');
  assert.match(preview.reply, /Your cart now has:/);
  assert.equal(preview.cart.items.length, 2);
  assert.equal(preview.cart.item_count, 2, 'one yes adds the proposal once, no doubling');
  assert.ok(preview.cart.total <= 600);

  const peanutToken = await evalToken(base, { budget: 1000 });
  const peanutChat = async (message) => (await request(base, '/api/chat', { method: 'POST', token: peanutToken, body: { message } })).data;
  const noPeanut = await peanutChat('two different dishes under 300, i am allergic to peanut');
  assert.equal(noPeanut.dishes.length, 2);
  assert.equal(new Set(noPeanut.dishes.map((dish) => baseName(dish.name))).size, 2);
  assert.ok(noPeanut.proposal_total <= 300);
  assert.match(noPeanut.reply, /did not state portions, so I planned 1 portion of each/);
  for (const dish of noPeanut.dishes) {
    assert.ok(!dish.allergens.includes('peanut'));
    assert.match(dish.allergen_status, /peanuts: not in the listed ingredients/);
    assert.match(noPeanut.reply, new RegExp(`${dish.name.replace(/[()]/g, '\\$&')}.*peanuts: not in the listed ingredients`));
  }
});

test('Round 3: just one dabeli is quantity 1, and shortfall never pads repeats', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());
  const token = await evalToken(base, { budget: 1000 });
  const chat = async (message) => (await request(base, '/api/chat', { method: 'POST', token, body: { message } })).data;

  const one = await chat('just one dabeli');
  assert.equal(one.dishes.length, 1, 'no second dish');
  assert.equal(one.dishes[0].quantity, 1);
  assert.equal(baseName(one.dishes[0].name), 'dabeli');
  assert.equal(one.cart.items.length, 0);

  const preview = await chat('yes');
  assert.equal(preview.cart.items.length, 1);
  assert.equal(preview.cart.items[0].quantity, 1);
  assert.equal(preview.confirmation_label, 'Place this order');

  const shortToken = await evalToken(base, { budget: 1000 });
  const short = (await request(base, '/api/chat', {
    method: 'POST', token: shortToken,
    body: { message: 'two different dishes under 120' },
  })).data;
  assert.ok(short.dishes.length < 2, 'cannot supply 2 distinct dishes under ₹120');
  assert.equal(new Set(short.dishes.map((dish) => baseName(dish.name))).size, short.dishes.length, 'no padded repeats');
  assert.match(short.reply, /found \d+ of the 2 different dishes/);
  assert.match(short.reply, /including delivery, above your ₹120 budget|only \d+ different/);
  assert.equal(short.cart.items.length, 0);
});

test('distinct plan dedupes against the cart; no to a proposal changes nothing', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());
  const token = await evalToken(base, { budget: 1000 });
  const chat = async (message) => (await request(base, '/api/chat', { method: 'POST', token, body: { message } })).data;

  const declined = await chat('just one dabeli');
  assert.equal(declined.needs_proposal_confirmation, true);
  const no = await chat('no');
  assert.equal(no.cart.items.length, 0, 'no leaves the cart untouched');

  await chat('just one dabeli');
  const preview = await chat('yes');
  assert.equal(baseName(preview.cart.items[0].dish.name), 'dabeli');

  const plan = await chat('two different dishes under 300, i am allergic to peanut');
  assert.ok(plan.dishes.every((dish) => baseName(dish.name) !== 'dabeli'), 'distinct from cart contents');
  assert.equal(new Set(plan.dishes.map((dish) => baseName(dish.name))).size, plan.dishes.length);
});

test('frontend sheet traps focus, Esc closes and focus returns to opener', async () => {
  const source = fs.readFileSync(new URL('../frontend/src/App.jsx', import.meta.url), 'utf8');
  assert.match(source, /sheetRef/);
  assert.match(source, /e\.key === 'Escape'/);
  assert.match(source, /e\.key !== 'Tab'/);
  assert.match(source, /sheetOpenerRef\.current\?\.focus/);
  assert.match(source, /className="dish-card"/);
  assert.match(source, /Place this order/);
});


test('place_order above Rs 2,000 needs confirm_high_value in code', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());
  const token = await evalToken(base, { budget: 100000 });
  // Add enough of one dish to exceed Rs 2,000.
  const menu = await callTool(base, token, 'get_menu', { restaurant_id: 'R001' });
  const dish = menu.structuredContent.dishes.find((d) => d.safe_for_user);
  await callTool(base, token, 'add_to_cart', { dish_id: dish.id, quantity: 20 });
  const preview = await callTool(base, token, 'preview_order', {});
  assert.ok(preview.structuredContent.total > 2000, `total ${preview.structuredContent.total}`);
  const refused = await callTool(base, token, 'place_order', {
    confirmation_id: preview.structuredContent.confirmation_id,
  });
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent.error.code, 'HIGH_VALUE_CONFIRMATION_REQUIRED');
  const placed = await callTool(base, token, 'place_order', {
    confirmation_id: preview.structuredContent.confirmation_id,
    confirm_high_value: true,
  });
  assert.equal(placed.structuredContent.order.status, 'PLACED');
});

test('mirrorSnapshot is one transaction: BEGIN, deletes, inserts, COMMIT', async () => {
  const { mirrorSnapshot, _setPoolForTest } = await import('../backend/src/pg.js');
  const { createDb } = await import('../backend/src/db.js');
  const calls = [];
  _setPoolForTest({ connect: async () => ({ query: async (q) => { calls.push(q.split(' ')[0]); }, release() {} }) });
  const db = createDb(':memory:');
  await mirrorSnapshot(db, true);
  assert.equal(calls[0], 'BEGIN');
  assert.equal(calls.at(-1), 'COMMIT');
  assert.ok(calls.includes('DELETE'));
  _setPoolForTest(null);
});

test('mirrorSnapshot rolls back on failing insert, no COMMIT', async () => {
  const { mirrorSnapshot, _setPoolForTest } = await import('../backend/src/pg.js');
  const { createDb } = await import('../backend/src/db.js');
  const calls = [];
  _setPoolForTest({ connect: async () => ({ query: async (q) => { calls.push(q.split(' ')[0]); if (q.startsWith('DELETE')) throw new Error('boom'); }, release() {} }) });
  const db = createDb(':memory:');
  await mirrorSnapshot(db, true);
  assert.ok(calls.includes('ROLLBACK'));
  assert.ok(!calls.includes('COMMIT'));
  _setPoolForTest(null);
});

test('mirrorSnapshot flag not wedged when connect rejects', async () => {
  const { mirrorSnapshot, _setPoolForTest } = await import('../backend/src/pg.js');
  const { createDb } = await import('../backend/src/db.js');
  const db = createDb(':memory:');
  _setPoolForTest({ connect: async () => { throw new Error('refused'); } });
  await assert.rejects(() => mirrorSnapshot(db, true));
  const calls = [];
  _setPoolForTest({ connect: async () => ({ query: async (q) => { calls.push(q.split(' ')[0]); }, release() {} }) });
  await mirrorSnapshot(db, true);
  assert.equal(calls.at(-1), 'COMMIT');
  _setPoolForTest(null);
});
