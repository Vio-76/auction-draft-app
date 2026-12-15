/**
 * SQLite layer (Node's built-in, synchronous `node:sqlite`). Synchronous is deliberate:
 * it lets every state mutation be a single uninterruptible read-modify-write on the
 * event loop, which is what replaces the old Apps Script LockService (see the plan's
 * "Concurrency model"). Do not introduce an async DB driver here.
 */

const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'auction.db');

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL              -- JSON-encoded scalar
);

CREATE TABLE IF NOT EXISTS captains (
  id      INTEGER PRIMARY KEY,
  name    TEXT NOT NULL,
  code    TEXT NOT NULL DEFAULT '',
  price   INTEGER NOT NULL DEFAULT 0,
  role    TEXT NOT NULL DEFAULT '',
  seat    INTEGER NOT NULL DEFAULT 0,
  discord TEXT NOT NULL DEFAULT '',
  team_group TEXT NOT NULL DEFAULT '',   -- 'A' | 'B' | '' (shown on the board once FINISHED)
  team_name  TEXT NOT NULL DEFAULT '',   -- team name (board: once FINISHED, or always if teamIdentityAlways)
  logo       TEXT NOT NULL DEFAULT '',   -- uploaded team logo filename (bare basename) or ''
  broke_seq  INTEGER NOT NULL DEFAULT 0, -- when the captain went broke (#7); 0 = not broke. Same value = same moment
  broke_tie  INTEGER NOT NULL DEFAULT 0  -- random tie-breaker, rolled once when they went broke
);

CREATE TABLE IF NOT EXISTS players (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  role       TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'open',   -- 'open' | 'sold'
  captain_id INTEGER,                        -- NULL while open
  price      INTEGER NOT NULL DEFAULT 0,
  discord    TEXT NOT NULL DEFAULT '',
  sold_seq   INTEGER NOT NULL DEFAULT 0,     -- acquisition order within a team (0 = unsold)
  image      TEXT NOT NULL DEFAULT '',       -- uploaded image filename (bare basename) or ''
  tier_id    INTEGER,                        -- id into settings.tiers, NULL = no tier
  co_captain INTEGER NOT NULL DEFAULT 0      -- 1 = this drafted player is their team's co-captain
);

CREATE TABLE IF NOT EXISTS auction (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  current_player_id INTEGER,
  highest_bid       INTEGER NOT NULL DEFAULT 0,
  by_captain_id     INTEGER
);

-- Audit log (server/auditLog.js): one log file per Start auction, one row per action. Written
-- for humans (downloaded as .txt from the admin page); the app never reads it back for state.
CREATE TABLE IF NOT EXISTS log_files (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at INTEGER NOT NULL,          -- ms since epoch
  title      TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS log_lines (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL,
  at      INTEGER NOT NULL,             -- ms since epoch
  kind    TEXT NOT NULL DEFAULT '',     -- '' = a header line (printed as is)
  text    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS log_lines_file ON log_lines (file_id, id);
`;

/** Adds a column to an existing table if it isn't there yet (for DBs created before it). */
function ensureColumn(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function migrate() {
  db.exec(SCHEMA);
  ensureColumn('captains', 'role', "TEXT NOT NULL DEFAULT ''"); // added after first release
  ensureColumn('captains', 'discord', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('captains', 'team_group', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('captains', 'team_name', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('captains', 'logo', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('captains', 'broke_seq', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('captains', 'broke_tie', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('players',  'discord', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('players',  'sold_seq', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('players',  'image', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('players',  'tier_id', 'INTEGER');
  ensureColumn('players',  'co_captain', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('auction',  'bid_log', "TEXT NOT NULL DEFAULT ''");   // JSON {playerId, bids:[{captainId, bid}]}
  // Ensure the single auction row exists.
  db.prepare('INSERT OR IGNORE INTO auction (id, current_player_id, highest_bid, by_captain_id) VALUES (1, NULL, 0, NULL)').run();
}

/** Runs `fn` inside a transaction, rolling back on any throw. */
function transaction(fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

module.exports = { db, migrate, transaction, DB_PATH };
