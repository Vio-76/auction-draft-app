/**
 * The in-memory state object is the runtime source of truth. Every mutation updates it
 * synchronously and then write-throughs to SQLite via persist(). Because this is all
 * synchronous (no await), each mutation is an atomic read-modify-write on the event
 * loop — which is what makes concurrent bids safe without any locking.
 *
 * State is tiny (a handful of captains, a few dozen players), so persist() simply
 * rewrites everything in one transaction with explicit ids. Cheap, and it removes a
 * whole class of "did I forget to save this field" bugs.
 */

const { db, migrate, transaction } = require('./db');
const { DEFAULT_SETTINGS, STATUS } = require('./config');

const state = {
  settings: { ...DEFAULT_SETTINGS },
  captains: [],   // { id, name, code, price, seat } — kept sorted by seat
  players: [],    // { id, name, role, status, captainId, price, discord, soldSeq, image, tierId, coCaptain }
  auction: { currentPlayerId: null, highestBid: 0, byCaptainId: null },
  // Every bid on the most recently opened player (board paddles + bid list), oldest first. Reset by
  // the next opening bid, NOT by the sale, so the sold scene can still show who bid what.
  bidLog: { playerId: null, bids: [] },   // bids: [{ captainId, bid }]
  // Ephemeral clocks (were Apps Script script properties) — never persisted.
  // lastOpening: snapshot of the most recent opening bid (for the timed announcement banner).
  // lastTrades: the trades of the window just closed (the board's trade reveal).
  clocks: { openingDeadline: 0, lastBidTime: 0, lastSold: null, lastOpening: null, lastTrades: null, previousSellMode: null },
};

// ----- load -----

/** Older DBs: the old Pause only set status CLOSED and forgot the phase it paused. CLOSED once the
 *  auction has started (turn marker set) with no pause info is such a pause: a player on the block →
 *  paused from BIDDING, otherwise from OPENING. The seconds left were never kept, so Resume gives the
 *  full time. (Before the start the marker is -1: that CLOSED is not a pause.) Runs after the auction
 *  row is loaded; the next persist stores it. */
function migrateLegacyPause() {
  const s = state.settings;
  if (s.status !== STATUS.CLOSED || s.paused || !(s.marker >= 0)) return;
  s.paused = { from: state.auction.currentPlayerId ? STATUS.BIDDING : STATUS.OPENING, seconds: null };
  persistSettings();
}

/** Older DBs: the fill-up round had its own pause flag (fillPaused). It's now the general
 *  settings.paused ({ from: 'FILLUP' }); drop the old key, including its stored row. */
function migrateFillPaused() {
  if (!('fillPaused' in state.settings)) return;
  if (state.settings.fillPaused && !state.settings.paused) state.settings.paused = { from: 'FILLUP', seconds: null };
  delete state.settings.fillPaused;
  db.prepare("DELETE FROM settings WHERE key = 'fillPaused'").run();
}

/** Tier price ranges used to be free text (`range`, e.g. "25-30$"); they're now two numbers,
 *  `rangeMin` (floor, display only) and `rangeMax` (ceiling, bids above it are flagged). Convert an
 *  old text range once: two numbers → floor + ceiling; one number → floor if it reads like "25+",
 *  otherwise the ceiling; no number → no range. The old `range` text is left in place and ignored
 *  (the next Tiers save writes tiers without it). */
function migrateTierRanges() {
  for (const t of state.settings.tiers || []) {
    if (t.rangeMin !== undefined || t.rangeMax !== undefined) continue;
    const text = String(t.range || '');
    const nums = (text.match(/\d+/g) || []).map(Number);
    let lo = null, hi = null;
    if (nums.length >= 2) { lo = Math.min(nums[0], nums[1]); hi = Math.max(nums[0], nums[1]); }
    else if (nums.length === 1) { if (/[+>]/.test(text)) lo = nums[0]; else hi = nums[0]; }
    t.rangeMin = lo;
    t.rangeMax = hi;
  }
}

function load() {
  migrate();

  const settingsRows = db.prepare('SELECT key, value FROM settings').all();
  if (settingsRows.length === 0) {
    // Fresh database: seed defaults.
    persistSettings();
  } else {
    for (const row of settingsRows) {
      try { state.settings[row.key] = JSON.parse(row.value); } catch { /* skip bad row */ }
    }
    // Backfill any settings keys added since this DB was created.
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (!(key in state.settings)) state.settings[key] = DEFAULT_SETTINGS[key];
    }
    migrateTierRanges();
    migrateFillPaused();
  }

  state.captains = db.prepare('SELECT id, name, code, price, role, seat, discord, team_group AS teamGroup, team_name AS teamName, logo, broke_seq AS brokeSeq, broke_tie AS brokeTie FROM captains ORDER BY seat, id').all();

  state.players = db.prepare('SELECT id, name, role, status, captain_id AS captainId, price, discord, sold_seq AS soldSeq, image, tier_id AS tierId, co_captain AS coCaptain FROM players ORDER BY id').all()
    .map((p) => ({ ...p, coCaptain: !!p.coCaptain }));

  const a = db.prepare('SELECT current_player_id AS currentPlayerId, highest_bid AS highestBid, by_captain_id AS byCaptainId, bid_log AS bidLog FROM auction WHERE id = 1').get();
  state.auction = a ? { currentPlayerId: a.currentPlayerId, highestBid: a.highestBid, byCaptainId: a.byCaptainId } : { currentPlayerId: null, highestBid: 0, byCaptainId: null };
  state.bidLog = { playerId: null, bids: [] };
  try {
    const log = a && a.bidLog ? JSON.parse(a.bidLog) : null;
    if (log && Array.isArray(log.bids)) state.bidLog = { playerId: log.playerId ?? null, bids: log.bids };
  } catch { /* bad row: start empty */ }
  migrateLegacyPause();

  return state;
}

// ----- persist (write-through) -----

function persistSettings() {
  const stmt = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  transaction(() => {
    for (const [key, value] of Object.entries(state.settings)) {
      stmt.run(key, JSON.stringify(value));
    }
  });
}

function persistCaptains() {
  transaction(() => {
    db.prepare('DELETE FROM captains').run();
    const stmt = db.prepare('INSERT INTO captains (id, name, code, price, role, seat, discord, team_group, team_name, logo, broke_seq, broke_tie) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const c of state.captains) stmt.run(c.id, c.name, c.code, c.price, c.role || '', c.seat, c.discord || '', c.teamGroup || '', c.teamName || '', c.logo || '', c.brokeSeq || 0, c.brokeTie || 0);
  });
}

function persistPlayers() {
  transaction(() => {
    db.prepare('DELETE FROM players').run();
    const stmt = db.prepare('INSERT INTO players (id, name, role, status, captain_id, price, discord, sold_seq, image, tier_id, co_captain) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const p of state.players) stmt.run(p.id, p.name, p.role, p.status, p.captainId ?? null, p.price, p.discord || '', p.soldSeq || 0, p.image || '', p.tierId ?? null, p.coCaptain ? 1 : 0);
  });
}

function persistAuction() {
  db.prepare('UPDATE auction SET current_player_id = ?, highest_bid = ?, by_captain_id = ?, bid_log = ? WHERE id = 1')
    .run(state.auction.currentPlayerId ?? null, state.auction.highestBid, state.auction.byCaptainId ?? null, JSON.stringify(state.bidLog));
}

/** Persist everything (used after multi-table mutations like reset/import). */
function persistAll() {
  persistSettings();
  persistCaptains();
  persistPlayers();
  persistAuction();
}

// ----- id allocation (in-memory; ids preserved across persist) -----

function nextId(rows) {
  let max = 0;
  for (const r of rows) if (r.id > max) max = r.id;
  return max + 1;
}
const nextCaptainId = () => nextId(state.captains);
const nextPlayerId = () => nextId(state.players);

/** Next acquisition sequence: one past the highest soldSeq currently on any player.
 *  Monotonic, so a freshly-sold player always sorts after every earlier purchase. */
const nextSoldSeq = () => {
  let max = 0;
  for (const p of state.players) if ((p.soldSeq || 0) > max) max = p.soldSeq;
  return max + 1;
};

// ----- selectors -----

const captainById = (id) => state.captains.find((c) => c.id === id) || null;
const captainByName = (name) => state.captains.find((c) => c.name === String(name).trim()) || null;
const playerById = (id) => state.players.find((p) => p.id === id) || null;
const playerByName = (name) => state.players.find((p) => p.name === String(name).trim()) || null;

const captainsBySeat = () => [...state.captains].sort((a, b) => a.seat - b.seat || a.id - b.id);
const openPlayers = () => state.players.filter((p) => p.status === 'open');
const draftedPlayers = (captainId) => state.players
  .filter((p) => p.captainId === captainId && p.status === 'sold')
  // Co-captain first (right under the captain), then acquisition order, so new buys append.
  .sort((a, b) => (b.coCaptain ? 1 : 0) - (a.coCaptain ? 1 : 0) || (a.soldSeq || 0) - (b.soldSeq || 0) || a.id - b.id);

module.exports = {
  state,
  load,
  migrateTierRanges,
  persistSettings,
  persistCaptains,
  persistPlayers,
  persistAuction,
  persistAll,
  nextCaptainId,
  nextPlayerId,
  nextSoldSeq,
  captainById,
  captainByName,
  playerById,
  playerByName,
  captainsBySeat,
  openPlayers,
  draftedPlayers,
};
