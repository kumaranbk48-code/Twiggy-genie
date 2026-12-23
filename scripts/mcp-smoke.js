// Real MCP client smoke test.
// Usage:
//   MCP_URL=https://your-app.example.com/mcp MCP_TOKEN=... npm run mcp:smoke
// If MCP_TOKEN is empty, the script asks the app for an eval token.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const mcpUrl = process.env.MCP_URL || 'http://localhost:3000/mcp';
let token = process.env.MCP_TOKEN;

if (!token) {
  const origin = new URL(mcpUrl).origin;
  const response = await fetch(`${origin}/api/eval/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 }),
  });
  if (!response.ok) throw new Error(`Eval token failed: HTTP ${response.status}`);
  token = (await response.json()).token;
}

const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
  requestInit: { headers: { Authorization: `Bearer ${token}` } },
});
const client = new Client({ name: 'twiggy-mcp-smoke', version: '1.0.0' });
await client.connect(transport);

const tools = await client.listTools();
console.log('Tools:', tools.tools.map((tool) => tool.name).join(', '));

const search = await client.callTool({
  name: 'search_restaurants',
  arguments: { query: 'dosa', open_only: true, limit: 3 },
});
console.log('Search ok:', search.structuredContent?.ok, 'restaurants:', search.structuredContent?.count);

const cart = await client.callTool({ name: 'view_cart', arguments: {} });
console.log('Cart ok:', cart.structuredContent?.ok, 'total:', cart.structuredContent?.cart?.total);

await transport.close();
console.log('MCP smoke test passed.');
