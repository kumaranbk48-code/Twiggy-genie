// SQLite is built into modern Node.js, so this project needs no database server.
// The dataset is seeded into tables; users, carts and orders are stored separately.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function readJson(fileName) {
  return JSON.parse(fs.readFileSync(path.join(rootDir, 'data', fileName), 'utf8'));
}

export function createDb(databasePath = process.env.DATABASE_PATH || path.join(rootDir, 'data', 'twiggy.sqlite')) {
  if (databasePath !== ':memory:') fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT 'Bengaluru',
      lat REAL,
      lng REAL,
      diet TEXT NOT NULL DEFAULT 'veg',
      allergens_json TEXT NOT NULL DEFAULT '[]',
      budget INTEGER NOT NULL DEFAULT 500,
      email_verified INTEGER NOT NULL DEFAULT 0,
      verification_token_hash TEXT,
      verification_expires_at TEXT,
      reset_token_hash TEXT,
      reset_expires_at TEXT,
      token_version INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS restaurants (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      city TEXT NOT NULL,
      cuisine TEXT NOT NULL,
      description TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      rating REAL NOT NULL,
      open_hours TEXT NOT NULL,
      is_open INTEGER NOT NULL,
      price_band INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS dishes (
      id TEXT PRIMARY KEY,
      restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
      name TEXT NOT NULL,
      veg_type TEXT NOT NULL,
      jain_friendly INTEGER NOT NULL,
      spice_level INTEGER NOT NULL,
      allergens_json TEXT NOT NULL,
      price INTEGER NOT NULL,
      prep_minutes INTEGER NOT NULL,
      rating REAL NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_dishes_restaurant ON dishes(restaurant_id);
    CREATE INDEX IF NOT EXISTS idx_restaurants_city ON restaurants(city);

    CREATE TABLE IF NOT EXISTS carts (
      user_id TEXT PRIMARY KEY REFERENCES users(id),
      restaurant_id TEXT REFERENCES restaurants(id),
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cart_items (
      user_id TEXT NOT NULL REFERENCES users(id),
      dish_id TEXT NOT NULL REFERENCES dishes(id),
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      PRIMARY KEY (user_id, dish_id)
    );

    CREATE TABLE IF NOT EXISTS confirmations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      cart_hash TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
      status TEXT NOT NULL,
      address TEXT NOT NULL,
      subtotal INTEGER NOT NULL,
      delivery_fee INTEGER NOT NULL,
      total INTEGER NOT NULL,
      eta_minutes INTEGER NOT NULL,
      placed_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, placed_at DESC);

    CREATE TABLE IF NOT EXISTS order_items (
      order_id TEXT NOT NULL REFERENCES orders(id),
      dish_id TEXT NOT NULL,
      name TEXT NOT NULL,
      unit_price INTEGER NOT NULL,
      quantity INTEGER NOT NULL,
      PRIMARY KEY (order_id, dish_id)
    );

    CREATE TABLE IF NOT EXISTS chat_state (
      user_id TEXT PRIMARY KEY REFERENCES users(id),
      state_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS group_orders (
      code TEXT PRIMARY KEY,
      host_user_id TEXT NOT NULL REFERENCES users(id),
      restaurant_id TEXT REFERENCES restaurants(id),
      status TEXT NOT NULL DEFAULT 'OPEN',
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS group_items (
      id TEXT PRIMARY KEY,
      group_code TEXT NOT NULL REFERENCES group_orders(code),
      guest_name TEXT NOT NULL,
      dish_id TEXT NOT NULL REFERENCES dishes(id),
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_group_items_code ON group_items(group_code);
  `);

  migrateUsers(db);
  seedDataset(db);
  return db;
}

function migrateUsers(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(users)').all().map((column) => column.name));
  const additions = {
    email_verified: 'INTEGER NOT NULL DEFAULT 1',
    verification_token_hash: 'TEXT',
    verification_expires_at: 'TEXT',
    reset_token_hash: 'TEXT',
    reset_expires_at: 'TEXT',
    token_version: 'INTEGER NOT NULL DEFAULT 0',
    phone: "TEXT NOT NULL DEFAULT ''",
  };
  for (const [name, type] of Object.entries(additions)) {
    if (!columns.has(name)) db.exec(`ALTER TABLE users ADD COLUMN ${name} ${type}`);
  }
}

function seedDataset(db) {
  const restaurants = readJson('restaurants.json');
  const dishes = readJson('dishes.json');
  const insertRestaurant = db.prepare(`
    INSERT INTO restaurants (id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name, city=excluded.city, cuisine=excluded.cuisine,
      description=excluded.description, lat=excluded.lat, lng=excluded.lng,
      rating=excluded.rating, open_hours=excluded.open_hours,
      is_open=excluded.is_open, price_band=excluded.price_band
  `);
  const insertDish = db.prepare(`
    INSERT INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens_json, price, prep_minutes, rating)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      restaurant_id=excluded.restaurant_id, name=excluded.name, veg_type=excluded.veg_type,
      jain_friendly=excluded.jain_friendly, spice_level=excluded.spice_level,
      allergens_json=excluded.allergens_json, price=excluded.price,
      prep_minutes=excluded.prep_minutes, rating=excluded.rating
  `);

  db.exec('BEGIN');
  try {
    for (const r of restaurants) {
      insertRestaurant.run(r.id, r.name, r.city, r.cuisine, r.description, r.lat, r.lng, r.rating, r.open_hours, r.is_open ? 1 : 0, r.price_band);
    }
    for (const d of dishes) {
      insertDish.run(d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly ? 1 : 0, d.spice_level, JSON.stringify(d.allergens || []), d.price, d.prep_minutes, d.rating);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
