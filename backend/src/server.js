import './env.js'; // must run first: loads .env before other modules read it
import { createApp } from './app.js';

const port = Number(process.env.PORT || 3000);
const { app, commerce } = createApp();
try {
  const { initPg, loadAccounts } = await import('./pg.js');
  if (await initPg()) {
    const accounts = await loadAccounts();
    for (const row of accounts) commerce.restoreAccount(row);
    console.log(`Restored ${accounts.length} account(s) from Postgres`);
    const { restoreMirror, mirrorSnapshot } = await import('./pg.js');
    const restored = await restoreMirror(commerce.db);
    console.log(`Restored ${restored} mirrored row(s) from Postgres`);
    setInterval(() => { mirrorSnapshot(commerce.db).catch(() => {}); }, 5000).unref?.();
    process.on('SIGTERM', async () => {
      try { await mirrorSnapshot(commerce.db, true); } catch { /* logged in mirror */ }
      process.exit(0);
    });
  }
} catch (error) {
  const { pgStatus } = await import('./pg.js');
  pgStatus.error = error.message;
  console.error('Postgres init failed:', error);
}

app.listen(port, () => {
  console.log(`Twiggy Genie running at http://localhost:${port}`);
  console.log(`MCP endpoint: http://localhost:${port}/mcp`);
});
