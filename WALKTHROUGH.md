# Simple walkthrough explanation

## One-line summary

Twiggy Genie is a food-ordering backend with an MCP server, plus a React chat agent that uses the same MCP tools as external AI assistants.

## Flow to explain

1. User signs up with city, address, diet, allergens and budget.
2. User asks Genie for food in normal language.
3. Genie understands the intent.
4. Genie calls MCP tools such as `search_dishes`, `add_to_cart` and `preview_order`.
5. Backend checks diet, allergens, closed restaurant, budget and ETA in code.
6. Genie shows cart preview and waits for “yes”.
7. Only then `place_order` runs with the confirmation id.
8. Order status moves through the simulator and can be tracked.

## Why confirmation id is in code

“Because a prompt is only an instruction to the model. The confirmation id is a server rule. The model cannot place an order unless preview happened first, the cart did not change, the confirmation is not expired, and it belongs to the same user.”

## How the agent decides ask versus act

“If the user gives a dish, cuisine, budget, spice or ETA, Genie acts and shows a preview. If the request is vague like ‘something nice’, or ‘make it two’ with an empty cart, Genie asks one clarifying question. It never asks the user to relax allergen or diet safety. If the exact dish or restaurant is unsafe, closed or unavailable, Genie asks before suggesting a substitute.”

## Guardrails

- Allergen and diet checks happen in `domain.js`, before cart/order writes.
- Closed restaurants are blocked.
- Above ₹2,000, Genie asks again; backend also requires `confirm_high_value`.
- Above saved budget, backend requires `confirm_over_budget`.
- Restaurant descriptions are sanitised, so injected instructions are removed before the model sees them.

## Eval result to quote

Do not quote a final number until the eval is rerun with the real LLM API key:
`npm run eval` runs all 40 supplied intents end to end and writes
`eval-results.md` / `eval-results.json` with task success, constraint
violations, average tool calls, latency, token usage and estimated cost.

Earlier, with a temporary rule-based parser (now removed), the same eval
passed 39/40 with 0 constraint violations. That is history, not the final
LLM result.

## One eval failure and what changed

“Initially only 15/40 passed. I found the eval checker needed diet/allergen fields on order items, and some exact dishes were unavailable in some cities. I enriched order responses and added a safe fallback ladder that suggests alternatives without relaxing safety. That took the earlier parser-based run to 39/40 with zero violations. The parser was later removed, so the final number must come from rerunning the eval with the LLM key.”

## Tech stack in simple words

- React + Vite for the web app.
- Node.js + Express for API.
- Official MCP SDK for Streamable HTTP MCP tools.
- SQLite for simple local database.
- Required OpenAI-compatible LLM for intent parsing (set `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` in `.env` or deployment secrets). There is no rule-based fallback: without a key, Genie chat stops with a clear error, while the MCP tools still work.
- Server-Sent Events for streaming chat/tool calls and order tracking.

## Demo script

1. Sign up as veg, peanut allergy, Bengaluru, budget ₹500.
2. Ask: “spicy veg under ₹300 in 30 minutes, no peanuts”.
3. Show tool calls and cart preview.
4. Say: “make it two”.
5. Say: “swap it for something less spicy”.
6. Say: “yes”.
7. Show order status changing.
8. Show MCP Inspector or curl test token and `tools/list`.
