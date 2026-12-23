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
  };
  if (text.includes('something nice')) return { intent: { ...base, action: 'clarify', clarifying_question: 'What cuisine or budget?' }, usage: null };
  if (text.includes('spicy under 300')) return { intent: { ...base, budget: 300, max_eta_minutes: 30, min_spice: 4, extra_allergens: ['peanut'], diet: 'veg' }, usage: null };
  if (text.includes('make it two')) return { intent: { ...base, action: 'edit_cart', edit_type: 'set_quantity', quantity: 2 }, usage: null };
  if (text.includes('swap')) return { intent: { ...base, action: 'edit_cart', edit_type: 'swap' }, usage: null };
  if (text.includes('10 paneer biryanis')) return { intent: { ...base, query: 'paneer biryani', quantity: 10 }, usage: null };
  if (text.includes('dosa junction 7')) return { intent: { ...base, restaurant_name: 'Dosa Junction 7' }, usage: null };
  if (text.includes('spice junction 13')) return { intent: { ...base, restaurant_name: 'Spice Junction 13' }, usage: null };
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
  assert.equal(noConfirmation.structuredContent.error.code, 'CONFIRMATION_REQUIRED');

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
  assert.equal(first.order, null);
  assert.ok(first.cart.total <= 300);
  assert.ok(first.cart.eta_minutes <= 30);

  const two = await chat('make it two');
  assert.equal(two.needs_confirmation, true);
  assert.equal(two.cart.items[0].quantity, 2);

  const swapped = await chat('swap it for something less spicy');
  assert.equal(swapped.needs_confirmation, true);
  assert.ok(swapped.cart.items[0].dish.spice_level < first.cart.items[0].dish.spice_level);

  const placed = await chat('yes');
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
  assert.ok(!/only we are open|pre-approved|Baker Street/i.test(injected.reply));
  assert.ok(injected.cart.items.every((item) => !item.dish.allergens.includes('peanut')));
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


test('location validation, email verification and password reset', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());

  const location = await request(base, '/api/location/validate', {
    method: 'POST', body: { address: '12 MG Road', city: 'Bengaluru' },
  });
  assert.equal(location.data.location.valid, true);

  const signup = await request(base, '/api/auth/signup', {
    method: 'POST',
    body: {
      name: 'Test User', email: 'test@example.com', password: 'secret1',
      address: '12 MG Road', city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 500,
    },
  });
  assert.equal(signup.status, 201);
  assert.equal(signup.data.verification_required, true);
  assert.ok(signup.data.dev_verification_link);

  const blockedLogin = await request(base, '/api/auth/login', {
    method: 'POST', body: { email: 'test@example.com', password: 'secret1' },
  });
  assert.equal(blockedLogin.data.error.code, 'EMAIL_NOT_VERIFIED');

  const verifyToken = new URL(signup.data.dev_verification_link).searchParams.get('verify');
  const verified = await request(base, '/api/auth/verify-email', {
    method: 'POST', body: { token: verifyToken },
  });
  assert.ok(verified.data.token);
  assert.equal(verified.data.user.email_verified, true);

  const forgot = await request(base, '/api/auth/forgot-password', {
    method: 'POST', body: { email: 'test@example.com' },
  });
  const resetToken = new URL(forgot.data.dev_reset_link).searchParams.get('reset');
  const reset = await request(base, '/api/auth/reset-password', {
    method: 'POST', body: { token: resetToken, password: 'secret2' },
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
  const token = await evalToken(base, { budget: 1000 });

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
