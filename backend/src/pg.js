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
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false },
  });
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
