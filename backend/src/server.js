import './env.js'; // must run first: loads .env before other modules read it
import { createApp } from './app.js';

const port = Number(process.env.PORT || 3000);
const { app } = createApp();

app.listen(port, () => {
  console.log(`Twiggy Genie running at http://localhost:${port}`);
  console.log(`MCP endpoint: http://localhost:${port}/mcp`);
});
