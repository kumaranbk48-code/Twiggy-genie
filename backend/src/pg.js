// Durable store: when DATABASE_URL is set (free Postgres), accounts and
// chat messages live there and survive redeploys. SQLite remains the
// working store for restaurants/carts/orders and is restored from
// Postgres accounts on startup.
import pg from 'pg';

let pool = null;
export function pgEnabled() { return Boolean(process.env.DATABASE_URL); }

export const pgStatus = { configured: false, connected: false, error: null, accounts: null };
export async function initPg() {
  pgStatus.configured = pgEnabled();
  if (!pgEnabled()) { console.error('DATABASE_URL is not set'); return false; }
  pool = new pg.Pool({
    connectionTimeoutMillis: 5000,
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false },
  });
  pool.on('error', (e) => console.error('pg pool error', e.message));
  await pool.query(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      profile_json TEXT NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS messages (
      id BIGSERIAL PRIMARY KEY,
      account_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS messages_account_idx ON messages (account_id, id);
  `);
  await createMirrorTables().catch((e) => console.error('mirror tables', e.message));
  const check = await pool.query('SELECT 1 AS ok');
  console.log('Postgres SELECT 1 result:', JSON.stringify(check.rows));
  const count = await pool.query('SELECT count(*)::int AS n FROM accounts');
  pgStatus.connected = true;
  pgStatus.accounts = count.rows[0].n;
  console.log(`Postgres connected: accounts + messages tables ready, accounts=${count.rows[0].n}`);
  return true;
}

export async function loadAccounts() {
  if (!pool) return [];
  const { rows } = await pool.query('SELECT id, email, password_hash, profile_json FROM accounts');
  return rows;
}

export function saveAccount(user, passwordHash) {
  if (!pool || !user) return;
  const profile = { ...user };
  delete profile.password_hash;
  delete profile.verification_token_hash;
  delete profile.reset_token_hash;
  pool.query(
    `INSERT INTO accounts (id, email, password_hash, profile_json)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, profile_json = EXCLUDED.profile_json`,
    [user.id, user.email, passwordHash, JSON.stringify(profile)],
  ).catch((e) => console.error('saveAccount failed', e.message));
}

export function saveMessage(accountId, role, content) {
  if (!pool || !accountId || !content) return;
  pool.query('INSERT INTO messages (account_id, role, content) VALUES ($1, $2, $3)',
    [accountId, role, String(content).slice(0, 8000)])
    .catch((e) => console.error('saveMessage failed', e.message));
}

export async function loadMessages(accountId, limit = 100) {
  if (!pool) return [];
  const { rows } = await pool.query(
    'SELECT role, content FROM messages WHERE account_id = $1 ORDER BY id DESC LIMIT $2',
    [accountId, limit],
  );
  return rows.reverse().map((r) => ({ role: r.role, text: r.content, tools: [] }));
}

export const MIRROR_TABLES = {
  carts: ['user_id', 'restaurant_id', 'updated_at'],
  cart_items: ['user_id', 'dish_id', 'quantity'],
  confirmations: ['id', 'user_id', 'cart_hash', 'snapshot_json', 'expires_at', 'used_at', 'created_at'],
  orders: ['id', 'user_id', 'restaurant_id', 'status', 'address', 'subtotal', 'delivery_fee', 'total', 'eta_minutes', 'placed_at', 'updated_at'],
  order_items: ['order_id', 'dish_id', 'name', 'unit_price', 'quantity'],
  chat_state: ['user_id', 'state_json', 'updated_at'],
  group_orders: ['code', 'host_user_id', 'restaurant_id', 'status', 'expires_at', 'created_at'],
  group_items: ['id', 'group_code', 'guest_name', 'dish_id', 'quantity', 'created_at'],
};
const PK = { carts: 'user_id', cart_items: 'user_id,dish_id', confirmations: 'id', orders: 'id', order_items: 'order_id,dish_id', chat_state: 'user_id', group_orders: 'code', group_items: 'id' };

export async function createMirrorTables() {
  if (!pool) return;
  for (const [table, cols] of Object.entries(MIRROR_TABLES)) {
    const defs = cols.map((c) => `${c} TEXT`).join(', ');
    await pool.query(`CREATE TABLE IF NOT EXISTS ${table} (${defs}, PRIMARY KEY (${PK[table]}))`);
  }
}

let snapshotRunning = false;
let lastChangeCount = -1;
export function _setPoolForTest(p) { pool = p; }

export async function mirrorSnapshot(db, force = false) {
  if (!pool || snapshotRunning) return false;
  let changes;
  try { changes = db.prepare('SELECT total_changes() AS n').get().n; } catch { changes = null; }
  if (!force && changes !== null && changes === lastChangeCount) return false;
  snapshotRunning = true;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    for (const [table, cols] of Object.entries(MIRROR_TABLES)) {
      const rows = db.prepare(`SELECT ${cols.join(',')} FROM ${table}`).all();
      await client.query(`DELETE FROM ${table}`);
      for (const row of rows) {
        const vals = cols.map((c) => (row[c] === null || row[c] === undefined ? null : String(row[c])));
        const ph = cols.map((_, i) => `$${i + 1}`).join(',');
        const updates = cols.map((c) => `${c}=EXCLUDED.${c}`).join(',');
        await client.query(
          `INSERT INTO ${table} (${cols.join(',')}) VALUES (${ph}) ON CONFLICT (${PK[table]}) DO UPDATE SET ${updates}`, vals);
      }
    }
    await client.query('COMMIT');
    if (changes !== null) lastChangeCount = changes;
    return true;
  } catch (e) {
    try { await client?.query('ROLLBACK'); } catch { /* ignore */ }
    console.error('mirrorSnapshot failed', e.message);
    if (!client) throw e;
    return false;
  } finally {
    snapshotRunning = false;
    client?.release?.();
  }
}

export async function restoreMirror(db) {
  if (!pool) return 0;
  await createMirrorTables();
  let total = 0;
  for (const [table, cols] of Object.entries(MIRROR_TABLES)) {
    const { rows } = await pool.query(`SELECT ${cols.join(',')} FROM ${table}`);
    const stmt = db.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
    for (const row of rows) { try { stmt.run(...cols.map((c) => row[c])); total += 1; } catch { /* FK order */ } }
  }
  return total;
}


export function deleteAccount(userId) {
  if (!pool || !userId) return;
  pool.query('DELETE FROM messages WHERE account_id = $1', [userId]).catch((e) => console.error('deleteAccount messages', e.message));
  pool.query('DELETE FROM accounts WHERE id = $1', [userId]).catch((e) => console.error('deleteAccount', e.message));
}
