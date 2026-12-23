// Twiggy MCP server: Streamable HTTP at /mcp, one bearer token per user.
// The official MCP TypeScript/JavaScript SDK handles the protocol; our domain
// service handles safety, carts, confirmations and orders.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { AppError, normalizeAllergens, normalizeDiet } from './domain.js';

const dishSchema = z.looseObject({
  id: z.string(), restaurant_id: z.string(), restaurant_name: z.string(), name: z.string(),
  veg_type: z.string(), jain_friendly: z.boolean(), spice_level: z.number(),
  allergens: z.array(z.string()), price: z.number(), prep_minutes: z.number(),
  rating: z.number(), eta_minutes: z.number(), safe_for_user: z.boolean(),
  safety_reasons: z.array(z.string()),
});
const restaurantSchema = z.looseObject({
  id: z.string(), name: z.string(), city: z.string(), cuisine: z.string(),
  description: z.string(), rating: z.number(), is_open: z.boolean(), status_label: z.string(),
  distance_km: z.number(), eta_minutes: z.number(), matching_dishes: z.array(dishSchema),
});
const cartSchema = z.looseObject({
  restaurant: restaurantSchema.nullable(),
  items: z.array(z.looseObject({ dish: dishSchema, quantity: z.number(), line_total: z.number() })),
  item_count: z.number(), subtotal: z.number(), delivery_fee: z.number(), total: z.number(),
  currency: z.string(), eta_minutes: z.number().nullable(), warnings: z.array(z.string()),
  requires_extra_confirmation: z.boolean(),
});
const orderSchema = z.looseObject({
  id: z.string(), status: z.string(), restaurant: restaurantSchema.nullable(),
  items: z.array(z.looseObject({ dish_id: z.string().optional(), name: z.string(), quantity: z.number(), line_total: z.number() })),
  address: z.string(), subtotal: z.number(), delivery_fee: z.number(), total: z.number(),
  eta_minutes: z.number(), placed_at: z.string(), can_cancel: z.boolean(),
});
const outputSchemas = {
  restaurants: z.looseObject({ ok: z.boolean(), restaurants: z.array(restaurantSchema).optional(), count: z.number().optional(), total_matches: z.number().optional(), error: z.looseObject({ code: z.string(), message: z.string() }).optional() }),
  dishes: z.looseObject({ ok: z.boolean(), dishes: z.array(dishSchema).optional(), error: z.looseObject({ code: z.string(), message: z.string() }).optional() }),
  menu: z.looseObject({ ok: z.boolean(), restaurant: restaurantSchema.optional(), dishes: z.array(dishSchema).optional(), error: z.looseObject({ code: z.string(), message: z.string() }).optional() }),
  cart: z.looseObject({ ok: z.boolean(), cart: cartSchema.optional(), error: z.looseObject({ code: z.string(), message: z.string() }).optional() }),
  preview: z.looseObject({
    ok: z.boolean(), confirmation_id: z.string().optional().describe('Required confirmation id returned by preview_order'), expires_at: z.string().optional(),
    address: z.string().optional(), cart: cartSchema.optional(), total: z.number().optional(),
    eta_minutes: z.number().optional(), warnings: z.array(z.string()).optional(),
    requires_high_value_confirmation: z.boolean().optional(),
    requires_over_budget_confirmation: z.boolean().optional(),
    error: z.looseObject({ code: z.string(), message: z.string() }).optional(),
  }),
  order: z.looseObject({ ok: z.boolean(), order: orderSchema.optional(), error: z.looseObject({ code: z.string(), message: z.string() }).optional() }),
};

function toolResult(data) {
  const structuredContent = { ok: true, ...data };
  return {
    content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }],
    structuredContent,
  };
}

function toolError(error) {
  const structuredContent = {
    ok: false,
    error: {
      code: error.code || 'TOOL_ERROR',
      message: error.message || 'Tool failed.',
      details: error.details || {},
    },
  };
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }],
    structuredContent,
  };
}

function register(server, name, description, inputSchema, annotations, handler, outputSchema = outputSchemas.cart) {
  server.registerTool(name, { title: name, description, inputSchema, outputSchema, annotations }, async (args) => {
    try {
      return toolResult(await handler(args || {}));
    } catch (error) {
      return toolError(error);
    }
  });
}

function searchFilters(args) {
  return {
    query: args.query ?? args.q ?? args.search,
    city: args.city,
    cuisine: args.cuisine,
    vegOnly: args.veg_only ?? args.vegOnly ?? args.veg,
    maxPrice: args.max_price ?? args.maxPrice ?? args.budget,
    minRating: args.min_rating ?? args.minRating ?? args.rating,
    maxEtaMinutes: args.max_eta_minutes ?? args.maxEtaMinutes ?? args.max_eta ?? args.eta_minutes,
    minSpice: args.min_spice ?? args.minSpice ?? args.spice_min,
    maxSpice: args.max_spice ?? args.maxSpice ?? args.spice_max,
    openOnly: args.open_only ?? args.openOnly,
    limit: args.limit,
    // A request can make safety stricter, never weaker than the saved profile.
    diet: args.diet ? normalizeDiet(args.diet) : undefined,
    allergens: args.allergens ? normalizeAllergens(args.allergens) : undefined,
  };
}

const searchInput = {
  query: z.string().optional().describe('Dish, restaurant or keyword, e.g. paneer biryani'),
  q: z.string().optional(),
  search: z.string().optional(),
  city: z.string().optional().describe('Defaults to the user profile city. Use any for all cities.'),
  cuisine: z.string().optional(),
  veg_only: z.boolean().optional(),
  vegOnly: z.boolean().optional(),
  veg: z.boolean().optional(),
  max_price: z.number().positive().optional().describe('Maximum dish price in rupees'),
  maxPrice: z.number().positive().optional(),
  budget: z.number().positive().optional(),
  min_rating: z.number().min(0).max(5).optional(),
  minRating: z.number().min(0).max(5).optional(),
  rating: z.number().min(0).max(5).optional(),
  max_eta_minutes: z.number().positive().optional(),
  maxEtaMinutes: z.number().positive().optional(),
  max_eta: z.number().positive().optional(),
  eta_minutes: z.number().positive().optional(),
  min_spice: z.number().int().min(0).max(5).optional(),
  minSpice: z.number().int().min(0).max(5).optional(),
  spice_min: z.number().int().min(0).max(5).optional(),
  max_spice: z.number().int().min(0).max(5).optional(),
  maxSpice: z.number().int().min(0).max(5).optional(),
  spice_max: z.number().int().min(0).max(5).optional(),
  open_only: z.boolean().optional(),
  openOnly: z.boolean().optional(),
  diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']).optional().describe('Optional stricter diet for this search'),
  allergens: z.array(z.string()).optional().describe('Optional extra allergens to avoid'),
  limit: z.number().int().min(1).max(50).optional(),
};

export function createMcpServer(user, commerce) {
  const server = new McpServer(
    { name: 'twiggy-genie', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );

  register(server, 'search_restaurants',
    'Search restaurants and safe matching dishes. Saved diet/allergen rules are always applied. ETA = prep time + distance-based travel.',
    searchInput, { readOnlyHint: true },
    (args) => commerce.searchRestaurants(user, searchFilters(args)), outputSchemas.restaurants);

  register(server, 'search_dishes',
    'Search safe dishes directly across restaurants. Saved diet/allergen rules are always applied.',
    searchInput, { readOnlyHint: true },
    (args) => commerce.searchDishes(user, searchFilters(args)), outputSchemas.dishes);

  register(server, 'get_menu',
    'Get a restaurant menu. Each dish is marked safe_for_user with reasons when it breaks diet/allergen rules.',
    {
      restaurant_id: z.string().optional().describe('Required restaurant id, for example R001'),
      id: z.string().optional(),
      safe_only: z.boolean().optional(),
      veg_only: z.boolean().optional(),
      max_price: z.number().positive().optional(),
    }, { readOnlyHint: true },
    (args) => {
      const restaurantId = args.restaurant_id || args.id;
      if (!restaurantId) throw new AppError(400, 'RESTAURANT_ID_REQUIRED', 'restaurant_id is required.');
      return commerce.getMenu(user, restaurantId, {
        safeOnly: args.safe_only,
        vegOnly: args.veg_only,
        maxPrice: args.max_price,
      });
    }, outputSchemas.menu);

  register(server, 'add_to_cart',
    'Add a dish to the authenticated user cart. Closed restaurants, allergen dishes and diet-breaking dishes are rejected in code.',
    {
      dish_id: z.string().optional().describe('Required dish id, for example D0001'),
      id: z.string().optional(),
      quantity: z.number().int().min(1).max(20).optional(),
      qty: z.number().int().min(1).max(20).optional(),
    }, { destructiveHint: false },
    (args) => {
      const dishId = args.dish_id || args.id;
      if (!dishId) throw new AppError(400, 'DISH_ID_REQUIRED', 'dish_id is required.');
      return { cart: commerce.addToCart(user, dishId, args.quantity ?? args.qty ?? 1) };
    });

  register(server, 'update_cart_item',
    'Set a cart item quantity. Quantity 0 removes it. Any change invalidates old order confirmations.',
    {
      dish_id: z.string().optional(),
      id: z.string().optional(),
      quantity: z.number().int().min(0).max(20),
    }, { destructiveHint: false },
    (args) => ({ cart: commerce.updateCartItem(user, args.dish_id || args.id, args.quantity) }));

  register(server, 'remove_from_cart',
    'Remove one dish from the cart.',
    { dish_id: z.string().optional(), id: z.string().optional() }, { destructiveHint: true },
    (args) => ({ cart: commerce.removeFromCart(user, args.dish_id || args.id) }));

  register(server, 'clear_cart',
    'Clear the authenticated user cart.',
    {}, { destructiveHint: true },
    () => ({ cart: commerce.clearCart(user) }));

  register(server, 'view_cart',
    'View the authenticated user cart with totals, ETA and budget/high-value warnings.',
    {}, { readOnlyHint: true },
    () => ({ cart: commerce.viewCart(user) }));

  register(server, 'preview_order',
    'Preview the exact cart and return a short-lived, one-time confirmation_id. Always show this to the user before place_order.',
    { address: z.string().optional() }, { readOnlyHint: false },
    (args) => commerce.previewOrder(user, { address: args.address }), outputSchemas.preview);

  register(server, 'place_order',
    'Place an order only with a valid, unexpired confirmation_id from preview_order. Preview warnings must be shown to the user; after they say yes, the valid confirmation_id is enough. Optional flags can record high-value/over-budget acknowledgement.',
    {
      confirmation_id: z.string().optional().describe('Required confirmation id returned by preview_order'),
      confirmationId: z.string().optional(),
      confirm_high_value: z.boolean().optional(),
      confirmHighValue: z.boolean().optional(),
      confirm_over_budget: z.boolean().optional(),
      confirmOverBudget: z.boolean().optional(),
    }, { destructiveHint: true },
    (args) => ({
      order: commerce.placeOrder(user, {
        confirmationId: args.confirmation_id || args.confirmationId,
        confirmHighValue: args.confirm_high_value ?? args.confirmHighValue ?? false,
        confirmOverBudget: args.confirm_over_budget ?? args.confirmOverBudget ?? false,
      }),
    }), outputSchemas.order);

  register(server, 'track_order',
    'Track one order belonging to the authenticated user through the simulated lifecycle.',
    { order_id: z.string().optional(), id: z.string().optional() }, { readOnlyHint: true },
    (args) => ({ order: commerce.trackOrder(user, args.order_id || args.id) }), outputSchemas.order);

  register(server, 'cancel_order',
    'Cancel an order before it is out for delivery.',
    { order_id: z.string().optional(), id: z.string().optional() }, { destructiveHint: true },
    (args) => ({ order: commerce.cancelOrder(user, args.order_id || args.id) }), outputSchemas.order);

  return server;
}

// Express handler. Stateless mode is simple to deploy and scale: every request
// carries the user bearer token, and no MCP session is stored on the server.
export function mcpHandler(commerce) {
  return async (req, res) => {
    if (req.method !== 'POST') {
      return res.status(405).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed. Use POST for Streamable HTTP MCP.' },
        id: null,
      });
    }
    const server = createMcpServer(req.user, commerce);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('MCP error', error);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal MCP error' }, id: null });
      }
    } finally {
      res.on('close', async () => {
        await transport.close().catch(() => {});
        await server.close().catch(() => {});
      });
    }
  };
}

// Genie uses this real MCP client, so the web agent and external assistants
// go through exactly the same tools and guardrails.
export class McpToolClient {
  constructor(origin, token, onEvent = () => {}) {
    this.origin = origin.replace(/\/$/, '');
    this.token = token;
    this.onEvent = onEvent;
    this.calls = 0;
  }

  async connect() {
    this.transport = new StreamableHTTPClientTransport(new URL(`${this.origin}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${this.token}` } },
    });
    this.client = new Client({ name: 'twiggy-genie-web', version: '1.0.0' });
    await this.client.connect(this.transport);
    return this;
  }

  async call(name, args = {}) {
    if (!this.client) await this.connect();
    this.calls += 1;
    this.onEvent({ type: 'tool_call', name, args });
    const result = await this.client.callTool({ name, arguments: args });
    const data = result.structuredContent || {};
    this.onEvent({ type: 'tool_result', name, ok: !result.isError, summary: summariseToolResult(name, data) });
    if (result.isError || data.ok === false) {
      throw new AppError(422, data.error?.code || 'TOOL_ERROR', data.error?.message || `${name} failed.`, data.error?.details || {});
    }
    return data;
  }

  async close() {
    await this.transport?.close().catch(() => {});
  }
}

function summariseToolResult(name, data) {
  if (data.error) return data.error.message;
  if (name === 'search_restaurants') return `${data.count || 0} restaurant(s) found`;
  if (name === 'search_dishes') return `${data.dishes?.length || 0} safe dish(es) found`;
  if (name === 'get_menu') return `${data.dishes?.length || 0} menu item(s)`;
  if (data.cart) return `Cart total ₹${data.cart.total}`;
  if (data.confirmation_id) return `Preview total ₹${data.total}`;
  if (data.order) return `Order ${data.order.id}: ${data.order.status}`;
  return 'Done';
}
