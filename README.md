# Twiggy Genie

Order food from any MCP-capable AI assistant, or from Twiggy's own Genie web chat.

- **Live app:** <https://twiggy-genie-43ft.onrender.com>
- **Live MCP endpoint:** <https://twiggy-genie-43ft.onrender.com/mcp>
- **Health check:** <https://twiggy-genie-43ft.onrender.com/api/health>

- **Commerce API:** 120 restaurants, 3,000 dishes, auth/profile, carts, orders and a status simulator.
- **MCP server:** remote Streamable HTTP at `/mcp`, authenticated with a per-user bearer token.
- **Genie web app:** React chat with streaming replies, visible MCP tool calls and a live cart.
- **Safety in code:** diet/allergen checks, closed-restaurant checks, budget/high-value confirmation and prompt-injection sanitisation are enforced by the backend, not only by a prompt.
- **Bonus:** redesigned voice input/output, Hinglish through the LLM, preference memory (“reorder my usual”), live order tracking in chat, group orders, and time/weather suggestions.

## Feature status

| Area | Status | Notes |
|---|---|---|
| MCP server (`/mcp`, Streamable HTTP) | Done | Eight required tools plus four extra cart tools. Bearer auth, per-user isolation. |
| Confirmation flow | Done | Five-minute, single-use `confirmation_id`, bound to one cart snapshot. |
| Guardrails | Done | Diet, allergen, veg and closed-restaurant refusals enforced in code, not in the prompt. Above Rs 2,000 or over budget asks again. |
| Genie chat | Done | LLM intent parsing, one clarifying question for vague requests, substitution confirmation, SSE streaming. |
| Order lifecycle | Done | Simulated PLACED to DELIVERED, about 30 seconds. |
| Accounts | Done | Signup, login, bearer tokens, email verification, password reset. |
| Persistence | Done | Accounts, chats, carts, orders and group orders in Postgres, restored on boot. |
| Evals | Done | 40 intents, 38/40, 0 constraint violations. |
| Email delivery | Partial | Needs `RESEND_API_KEY` and `EMAIL_FROM`. Without them no mail is sent. |
| Payments | Not built | Orders are simulated, there is no payment step. |
| Restaurant data | Seeded | A seeded catalogue, not a live restaurant provider. |

## Quick start

Requirements: Node.js 22.5+ (Node 24 recommended).

```bash
npm ci
cp .env.example .env
# Set LLM_API_KEY, LLM_BASE_URL and LLM_MODEL in .env / deployment secrets.
npm run build
npm start
```

Open <http://localhost:3000>.

For development with hot reload:

```bash
npm run dev
```

- React app: <http://localhost:5173>
- API + MCP: <http://localhost:3000>

## Get a test token

The evaluation endpoint creates a fresh user with the supplied profile and returns a bearer token:

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Response:

```json
{"token":"..."}
```

Use that token for MCP and REST calls:

```http
Authorization: Bearer <token>
```

Normal users sign up in the React app, verify email, then log in. Password reset is supported.
Address can be validated manually or filled with the browser location permission button.
For real email delivery set `RESEND_API_KEY` and `EMAIL_FROM`; demo links are shown only when ALLOW_DEMO_EMAIL_LINKS=true outside production; production never returns account tokens.

## MCP server

Endpoint:

```text
POST /mcp
Authorization: Bearer <token>
```

It uses the official MCP JavaScript SDK with stateless Streamable HTTP transport and JSON responses.

Required tools:

| Tool | Purpose |
|---|---|
| `search_restaurants` | Search by query, city, cuisine, veg, price, rating, spice and ETA. Saved diet/allergen rules always apply. |
| `get_menu` | Get a menu; every dish is marked `safe_for_user` with reasons when unsafe. |
| `add_to_cart` | Add a dish. Unsafe or closed-restaurant dishes are rejected in code. |
| `view_cart` | View items, totals, ETA and warnings. |
| `preview_order` | Return the exact preview plus a short-lived, one-time `confirmation_id`. |
| `place_order` | Place only with a valid, unexpired `confirmation_id`. |
| `track_order` | Track the simulated lifecycle. |
| `cancel_order` | Cancel before out-for-delivery. |

Extra cart tools: `search_dishes`, `update_cart_item`, `remove_from_cart`, `clear_cart`.

Example MCP client configuration (Cursor-style remote MCP):

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "https://YOUR-DEPLOYMENT.example.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_TOKEN"
      }
    }
  }
}
```

For MCP Inspector, choose **Streamable HTTP**, enter the `/mcp` URL, and add the same `Authorization` header.

### Confirmation flow

1. Call `preview_order`.
2. Show the user the items, address, ETA and total.
3. Only after the user says yes, call `place_order` with `confirmation_id`.
4. If total is above ₹2,000 or above the saved budget, show the warning and ask again. Optional `confirm_high_value` / `confirm_over_budget` flags can record that acknowledgement; the valid confirmation id is the server-side proof of preview.

A confirmation expires after five minutes, is bound to one user and one exact cart snapshot, is invalidated by cart/profile changes, and can be used only once.

## Genie agent

Genie uses a real MCP client to call the same `/mcp` tools as external assistants.

Examples:

- “order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I am vegetarian”
- “chicken biryani for two”
- “make it two”
- “swap it for something less spicy”
- “kuch teekha chahiye, ₹300 ke andar”
- “reorder my usual”
- “track my order”

Behaviour:

- Asks one clarifying question for vague requests such as “something nice”.
- Asks before substituting when the exact dish/restaurant is unsafe, closed, or unavailable.
- Always shows a cart preview and waits for “yes”.
- Asks again above ₹2,000 or above the saved budget.
- Streams tool-call events and reply chunks over SSE.
- LLM-only intent parsing through any OpenAI-compatible API. There is no rule-based parser fallback; without a key Genie clearly says the LLM is not configured.

Required LLM environment variables:

```bash
LLM_API_KEY=...
LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai
LLM_MODEL=gemini-2.5-flash
```

The LLM only extracts intent. It cannot bypass MCP tools or backend guardrails. Exact yes/no for pending previews/substitutions is handled in code.

## Commerce API

Main REST endpoints:

```text
POST   /api/auth/signup
POST   /api/auth/login
POST   /api/eval/token
GET    /api/profile
PATCH  /api/profile
GET    /api/restaurants?query=&city=&cuisine=&veg_only=&max_price=&min_rating=&max_eta_minutes=
GET    /api/restaurants/:id/menu
GET    /api/cart
POST   /api/cart/items
PATCH  /api/cart/items/:dishId
DELETE /api/cart/items/:dishId
DELETE /api/cart
POST   /api/orders/preview
POST   /api/orders
GET    /api/orders
GET    /api/orders/:id
POST   /api/orders/:id/cancel
GET    /api/orders/:id/stream     (SSE live tracking)
POST   /api/chat/stream           (SSE Genie chat)
POST   /api/chat                  (non-streaming chat, useful for tests)
GET    /api/health
```

ETA formula:

```text
ETA = dish prep_minutes + travel_minutes
travel_minutes = ceil(distance_km / 30 * 60) + 3
```

Distance is calculated from the user's saved coordinates, or the city centre when coordinates are not saved.

Order lifecycle:

```text
PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED
```

`ORDER_SIMULATION_SPEED=20` makes the full simulated lifecycle take about 30 seconds.

## Tests

```bash
npm test
```

Tests cover MCP auth/tool listing, eval token, confirmation expiry/reuse, allergen/diet/closed-restaurant guardrails, search filters, description sanitisation, per-user isolation, multi-turn Genie edits, high-value confirmation, injection handling and the order lifecycle.

## Evals

Run all 40 supplied intents end to end:

```bash
npm run eval
```

Latest Gemini run (`gemini-2.5-flash`, 2026-12-23): **39/40 passed (97.5%)**, **0 constraint violations**, average **6.97 tool calls**, average latency **3,293 ms** per intent. The one failure was a dessert under ₹150 in Hyderabad where no safe open option fit the total budget, so Genie asked whether to relax the budget instead of violating the constraint. Estimated cost is recorded as ₹0 because provider per-token prices were not configured; token usage is recorded per intent.

Full machine-readable output is written to `eval-results.json`; a short summary is written to `eval-results.md`.

## Deployment

### Render

This repo includes `render.yaml`. Create a Render Blueprint from the public GitHub repo, or create a Node web service with:

```bash
# Build
npm ci && npm run build

# Start
npm start
```

Set `AUTH_SECRET` to a long random value. Render provides `PORT` automatically.

### Docker

```bash
docker build -t twiggy-genie .
docker run --rm -p 3000:3000 -e AUTH_SECRET=change-me twiggy-genie
```

### Database note

SQLite is used to keep the project simple and easy to explain. The dataset is seeded automatically. On ephemeral hosting, user/cart/order data can reset when the instance is replaced. For a production deployment, attach a persistent volume and set `DATABASE_PATH`, or move the same schema to Postgres.

## Project structure

```text
backend/src/
  app.js       Express routes, SSE chat/tracking, static React hosting
  auth.js      Password hashing and bearer tokens
  db.js        SQLite schema and dataset seeding
  domain.js    Commerce rules, guardrails, carts, confirmations, orders
  mcp.js       MCP server tools and MCP client used by Genie
  agent.js     Genie intent handling and multi-turn flow
  llm.js       Required OpenAI-compatible LLM intent parser
  location.js  Address validation and reverse geocoding
  mailer.js    Email verification/reset delivery
  suggestions.js Time/weather suggestions
  server.js    Start script

frontend/src/
  App.jsx      React auth, chat, tool trace, live cart, profile, voice
  styles.css

data/          Supplied restaurants, dishes and intents
scripts/       Eval runner
tests/         Node test suite
```

See `ARCHITECTURE.md` for design decisions and `WALKTHROUGH.md` for a simple explanation script.

## AI usage log

- **Implementation:** written with an AI coding assistant, under the author's direction. Every change was reviewed before it was merged.
- **Review and testing:** an independent AI agent read the code and tested the deployed site end to end, covering signup, chat, cart, every MCP tool and every guardrail. Its findings became the fix list for each round, and each fix was re-tested on the live build before merge.
- **Evals:** the harness and the 40 intents were written with AI assistance and run locally against the Gemini API. The numbers in this README come from that run.
- **Human:** scope, product decisions, approvals, every merge and this submission.
