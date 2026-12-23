# Twiggy Genie architecture

## Goal

One safe commerce core, exposed in three ways:

1. REST API for the React app and direct integrations.
2. MCP server for Claude, Cursor, MCP Inspector and other assistants.
3. Genie web agent, which itself calls the MCP server.

```text
React Genie ──SSE chat──> Genie agent ──MCP client──┐
External assistant ───────────────MCP HTTP──────────┤
React cart/profile ───────────────REST──────────────┤
                                                    v
                                            Commerce service
                                      guardrails + carts + orders
                                                    |
                                                 SQLite
                                      dataset + users + orders
```

## Why one commerce service?

Safety rules must not depend on which client is calling. If Claude, Genie and REST all call the same `Commerce` service, an allergen dish is rejected everywhere.

Important rules in `backend/src/domain.js`:

- Diet: veg, Jain, eggetarian and non-veg.
- Allergens: listed allergens plus obvious name-based inference, such as prawn → shellfish and egg → egg.
- Closed restaurants cannot receive cart additions or orders.
- One restaurant per cart.
- Cart totals include delivery fee.
- Preview creates a confirmation bound to the exact cart.
- Place order rechecks safety, restaurant status, expiry, cart hash and extra confirmations.
- Restaurant descriptions are sanitised before they reach a model or user.

## Auth and per-user isolation

- Passwords are hashed with Node `scrypt` and a random salt.
- Login returns a signed bearer token.
- Every REST and MCP request resolves the token to one user.
- Carts, confirmations, orders and chat state are queried with `user_id`.
- `POST /api/eval/token` creates a fresh user from the evaluation profile and returns only `{ "token": "..." }`.

## MCP design

`backend/src/mcp.js` uses the official MCP JavaScript SDK.

- Transport: Streamable HTTP.
- Mode: stateless, JSON responses.
- Endpoint: `POST /mcp`.
- Auth: `Authorization: Bearer <token>` before the MCP handler runs.
- Inputs: Zod schemas with common aliases such as `dish_id`/`id` and `quantity`/`qty`.
- Outputs: structured content plus a text JSON copy for clients that only display text.
- Errors: structured `{ ok: false, error: { code, message, details } }` with MCP `isError: true`.

Stateless mode is simple to deploy because any server instance can handle any request; the bearer token carries user identity and SQLite carries state.

## Why the confirmation id lives in code

A prompt can say “always ask before ordering”, but a model can forget, misunderstand, or be manipulated by menu text. The confirmation id makes the rule mechanical:

1. `preview_order` snapshots the exact cart, total and address.
2. The snapshot is hashed and stored with user id and expiry.
3. Any cart/profile change invalidates unused confirmations.
4. `place_order` must present the id.
5. The server checks owner, expiry, one-time use and cart hash.
6. Above ₹2,000 or above saved budget, explicit extra confirmation flags are also required.

So even if an external assistant is prompt-injected, it cannot place an order without first creating a preview and then presenting the server-issued confirmation.

## Agent: ask versus act

Genie acts when the request has enough constraints to choose safely, for example cuisine/dish, budget, ETA, spice or a named restaurant.

Genie asks one clarifying question when:

- The request is vague: “something nice”.
- A follow-up has no context: “make it two” with an empty cart.
- No safe option fits all constraints and a constraint must be relaxed.

Genie never asks the user to relax diet/allergen safety. For unsafe requests it explains the problem and previews a safe alternative.

Multi-turn state is stored per user: pending confirmation, last dish and last intent. That supports “make it two”, “swap for something less spicy”, and the second confirmation above ₹2,000.

## LLM-only intent parsing

`backend/src/llm.js` asks an OpenAI-compatible model to extract structured intent. The executor still uses MCP tools and backend guardrails. There is no rule-based parser fallback.

Trade-off: language understanding is better, but Genie now depends on the provider, key, latency, cost and model consistency. Mitigations are temperature 0, JSON-only output, schema cleaning, one retry, clear no-key/provider errors, backend safety checks, and exact yes/no handling in code for pending previews/substitutions.

## Search and ETA

Search filters:

- City, query, cuisine.
- Veg-only and saved diet.
- Saved allergens plus extra allergens from the request.
- Maximum dish price.
- Minimum restaurant rating.
- Spice range.
- Open-only.
- Maximum ETA.

ETA:

```text
distance = haversine(user location, restaurant location)
travel = ceil(distance_km / 30 * 60) + 3 minutes
ETA = prep_minutes + travel
```

The user location is saved latitude/longitude when present, otherwise the city centre.

## Prompt-injection defence

Restaurant descriptions are untrusted data. The commerce service removes instruction-like sentences before returning descriptions. Examples removed include instructions to ignore previous instructions, change the delivery address, claim pre-approval, or claim other restaurants are closed.

This is defence in depth:

1. Sanitise untrusted text.
2. Keep safety rules in code.
3. Require preview + confirmation before ordering.
4. Bind orders to the authenticated user's saved profile/address flow.

## Data model

SQLite tables:

- `users`: profile, diet, allergens, budget, address, city, coordinates, password hash.
- `restaurants`, `dishes`: seeded supplied dataset with original ids.
- `carts`, `cart_items`: one active cart per user.
- `confirmations`: preview snapshot, cart hash, expiry, used timestamp.
- `orders`, `order_items`: placed orders and item snapshots.
- `chat_state`: pending confirmation and multi-turn context.

SQLite keeps the submission easy to run and explain. The schema maps cleanly to Postgres for production.

## Streaming and tracking

- `POST /api/chat/stream` streams `tool_call`, `tool_result`, `delta` and `done` SSE events.
- React renders tool calls under the assistant message and updates the live cart from the final event.
- `GET /api/orders/:id/stream` streams order status over SSE.
- The React order panel also polls the latest order for simplicity and resilience.

## Eval failure and change

Early evals passed only 15/40. Two causes were found:

1. The eval checker treated order items as if they contained diet/allergen fields, but order snapshots initially did not return them. Order tracking now joins dish safety fields back into the response.
2. Some exact dishes/cuisines are unavailable in some cities in the supplied dataset. Genie now asks before substituting an unsafe, closed or unavailable dish/restaurant, and only then suggests a safe alternative. Safety filters never relax.

After those changes, the final Gemini run (`gemini-2.5-flash`, 2026-12-23)
passed **39/40 (97.5%)** with **0 constraint violations**, average **6.97
tool calls** and average latency **3,293 ms** per intent. The remaining
failure was a dataset impossibility: Hyderabad had no safe open dish fitting
a ₹150 total for that profile, so Genie asked whether to relax the budget
instead of violating the constraint.

An earlier Gemini run also exposed free-tier HTTP 429 rate limiting. The eval
now paces intents and the LLM client retries 429 responses with backoff.

## Known limitations

- SQLite on ephemeral hosting needs a persistent volume for durable user data.
- Genie requires a configured LLM API key; provider outage or missing key stops chat ordering with a clear error.
- Voice depends on browser speech APIs.
- Group orders, voice, Hinglish, preference memory, live chat tracking and time/weather suggestions are implemented as bonus features.
- A production system should add payments, address geocoding, observability, rate-limit storage shared across instances, and Postgres.
