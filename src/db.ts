import Database from "better-sqlite3";

export const db = new Database(process.env.DATABASE_PATH || "tomato.db");
db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");
db.pragma("busy_timeout = 5000");

db.exec(`
  CREATE TABLE IF NOT EXISTS actors (
    id TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    token TEXT,
    capacity INTEGER NOT NULL DEFAULT 2,
    active_orders INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL,
    restaurant_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PLACED',
    payment_status TEXT NOT NULL DEFAULT 'PENDING',
    total REAL NOT NULL,
    pickup_lat REAL,
    pickup_lng REAL,
    dropoff_lat REAL,
    dropoff_lng REAL,
    assigned_rider_id TEXT,
    idempotency_key TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS rider_locations (
    rider_id TEXT PRIMARY KEY,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    lat_cell INTEGER NOT NULL,
    lng_cell INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS offers (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    rider_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(order_id, rider_id)
  );
  CREATE INDEX IF NOT EXISTS idx_offers_order_status ON offers(order_id, status);
  CREATE TABLE IF NOT EXISTS payment_events (
    event_id TEXT PRIMARY KEY,
    processed_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS dispatch_jobs (
    order_id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'PENDING',
    available_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
`);

const locationColumns = db.prepare("PRAGMA table_info(rider_locations)").all() as Array<{ name: string }>;
if (!locationColumns.some((column) => column.name === "lat_cell")) {
  db.exec("ALTER TABLE rider_locations ADD COLUMN lat_cell INTEGER NOT NULL DEFAULT 0");
  db.exec("ALTER TABLE rider_locations ADD COLUMN lng_cell INTEGER NOT NULL DEFAULT 0");
  const locations = db.prepare("SELECT rider_id, lat, lng FROM rider_locations").all() as Array<{
    rider_id: string;
    lat: number;
    lng: number;
  }>;
  const updateCell = db.prepare("UPDATE rider_locations SET lat_cell = ?, lng_cell = ? WHERE rider_id = ?");
  const migrateCells = db.transaction(() => {
    for (const location of locations) {
      updateCell.run(Math.floor(location.lat / 0.05), Math.floor(location.lng / 0.05), location.rider_id);
    }
  });
  migrateCells.immediate();
}
db.exec("CREATE INDEX IF NOT EXISTS idx_rider_locations_grid ON rider_locations(lat_cell, lng_cell, updated_at)");

db.exec(`
  DROP INDEX IF EXISTS idx_orders_idempotency;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_customer_idempotency
    ON orders(customer_id, idempotency_key);
  CREATE INDEX IF NOT EXISTS idx_orders_assigned_status
    ON orders(assigned_rider_id, status);
  CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_due
    ON dispatch_jobs(status, available_at);
`);
