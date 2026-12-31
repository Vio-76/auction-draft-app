'use strict';
// Isolated in-memory DB before anything requires db.js.
process.env.DB_PATH = ':memory:';

const test = require('node:test');
const assert = require('node:assert/strict');

const { state, load, persistAll, migrateTierRanges } = require('../server/state');
const { STATUS, SELL_MODE, TURN_ORDER, TURN_DIR, PLAYER_STATUS, DEFAULT_SETTINGS } = require('../server/config');
const team = require('../server/logic/team');
const turn = require('../server/logic/turn');
const sell = require('../server/logic/sell');
const bids = require('../server/logic/bids');

load();

// Reset the singleton to a known scenario.
function setup({ settings = {}, captains = [], players = [] } = {}) {
  Object.assign(state.settings, DEFAULT_SETTINGS, settings);
  state.captains = captains.map((c, i) => ({
    id: i + 1, name: c.name, code: c.code || 'c', price: c.price || 0, seat: c.seat ?? i,
  }));
  state.players = players.map((p, i) => ({
    id: i + 1, name: p.name, role: p.role || '', status: p.status || PLAYER_STATUS.OPEN,
    captainId: p.captainId ?? null, price: p.price || 0,
  }));
  state.auction = { currentPlayerId: null, highestBid: 0, byCaptainId: null };
  state.bidLog = { playerId: null, bids: [] };
  state.clocks = { openingDeadline: 0, lastBidTime: 0, lastSold: null, previousSellMode: null };
  persistAll();
}

const idsOf = (a) => a.map((x) => x.id);

// ---------- pure walkers ----------

test('waterfall: steps forward and wraps, skipping full', () => {
  const caps = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const none = () => false;
  assert.equal(turn.findNextAvailableIndex(-1, caps, none), 0);
  assert.equal(turn.findNextAvailableIndex(0, caps, none), 1);
  assert.equal(turn.findNextAvailableIndex(2, caps, none), 0); // wrap
  const id2full = (c) => c.id === 2;
  assert.equal(turn.findNextAvailableIndex(0, caps, id2full), 2); // skip the full one
});

test('waterfall: all full returns -1', () => {
  const caps = [{ id: 1 }, { id: 2 }];
  assert.equal(turn.findNextAvailableIndex(0, caps, () => true), -1);
});

test('snake: bounces at the ends with the end captain back-to-back', () => {
  const caps = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const none = () => false;
  // fresh start
  assert.deepEqual(turn.findNextSnakeIndex(-1, TURN_DIR.DOWN, caps, none), { idx: 0, direction: TURN_DIR.DOWN });
  // middle
  assert.deepEqual(turn.findNextSnakeIndex(0, TURN_DIR.DOWN, caps, none), { idx: 1, direction: TURN_DIR.DOWN });
  // hit the bottom: stay on index 2, flip to UP (back-to-back)
  assert.deepEqual(turn.findNextSnakeIndex(2, TURN_DIR.DOWN, caps, none), { idx: 2, direction: TURN_DIR.UP });
  // hit the top: stay on index 0, flip to DOWN
  assert.deepEqual(turn.findNextSnakeIndex(0, TURN_DIR.UP, caps, none), { idx: 0, direction: TURN_DIR.DOWN });
});

// ---------- max bid / full ----------

test('captainMaxBid is the remaining budget (no reserve for other empty slots)', () => {
  setup({
    settings: { teamBudget: 100, teamSlots: 4, smallBlind: 1 },
    captains: [{ name: 'A', price: 5 }],
  });
  const a = state.captains[0];
  // 100 − captain price 5 = 95 (the old rule also held back 1 × 3 other empty slots)
  assert.equal(team.captainMaxBid(a), 95);
  assert.equal(team.isCaptainFull(a), false);
});

test('captainMaxBid after a purchase, and full at capacity', () => {
  setup({
    settings: { teamBudget: 100, teamSlots: 2, smallBlind: 1 },
    captains: [{ name: 'A', price: 5 }],
    players: [
      { name: 'P1', status: PLAYER_STATUS.SOLD, captainId: 1, price: 10 },
    ],
  });
  const a = state.captains[0];
  // drafted 1, empty 1, reserve 0, spent 15 → 100-15 = 85
  assert.equal(team.captainMaxBid(a), 85);
  assert.equal(team.isCaptainFull(a), false);
  // draft one more → full, max 0
  state.players.push({ id: 2, name: 'P2', role: '', status: PLAYER_STATUS.SOLD, captainId: 1, price: 20 });
  assert.equal(team.isCaptainFull(a), true);
  assert.equal(team.captainMaxBid(a), 0);
});

// ---------- outbid logic ----------

test('noOneCanOutbid: true only when every other captain is full or capped at/below', () => {
  setup({
    settings: { teamBudget: 100, teamSlots: 4, smallBlind: 1 },
    captains: [{ name: 'A', price: 0 }, { name: 'B', price: 0 }],
    players: [{ name: 'OnTheBlock' }],   // something left in the pool, so nobody is broke
  });
  // B can clearly outbid a $5 bid
  assert.equal(sell.noOneCanOutbid(1, 5), false);
  // make B full → A's bid is uncontestable
  state.players.push(
    { id: 11, name: 'x1', role: '', status: PLAYER_STATUS.SOLD, captainId: 2, price: 1 },
    { id: 12, name: 'x2', role: '', status: PLAYER_STATUS.SOLD, captainId: 2, price: 1 },
    { id: 13, name: 'x3', role: '', status: PLAYER_STATUS.SOLD, captainId: 2, price: 1 },
    { id: 14, name: 'x4', role: '', status: PLAYER_STATUS.SOLD, captainId: 2, price: 1 },
  );
  assert.equal(sell.noOneCanOutbid(1, 5), true);
});

// ---------- full auction flow ----------

test('opening bid -> competing bid -> manual sell -> turn advances (waterfall)', () => {
  setup({
    settings: { teamBudget: 100, teamSlots: 2, smallBlind: 1, turnOrder: TURN_ORDER.WATERFALL },
    captains: [{ name: 'A' }, { name: 'B' }],
    players: [{ name: 'Faker', role: 'Mid' }, { name: 'Caps', role: 'Mid' }],
  });
  const [A, B] = state.captains;

  // start: advance from marker -1 -> first captain, OPENING
  turn.advanceTurn(); persistAll();
  assert.equal(state.settings.status, STATUS.OPENING);
  assert.equal(turn.currentTurnCaptain().id, A.id);

  // A opens on Faker for 5
  assert.deepEqual(bids.placeOpeningBid(A, 'Faker', 5), { ok: true });
  assert.equal(state.settings.status, STATUS.BIDDING);
  assert.equal(state.auction.highestBid, 5);
  assert.equal(state.auction.byCaptainId, A.id);

  // B outbids to 6
  assert.deepEqual(bids.placeBid(B, 6), { ok: true });
  assert.equal(state.auction.highestBid, 6);
  assert.equal(state.auction.byCaptainId, B.id);

  // admin sells (manual)
  const r = sell.finalizeSaleAndAdvance(); persistAll();
  assert.equal(r.ok, true);
  const faker = state.players.find((p) => p.name === 'Faker');
  assert.equal(faker.status, PLAYER_STATUS.SOLD);
  assert.equal(faker.captainId, B.id);
  assert.equal(faker.price, 6);
  // turn advanced to B, fresh OPENING, auction block cleared
  assert.equal(turn.currentTurnCaptain().id, B.id);
  assert.equal(state.settings.status, STATUS.OPENING);
  assert.equal(state.auction.currentPlayerId, null);
});

test('uncontestable opening bid auto-sells immediately when the other team is full', () => {
  setup({
    settings: { teamBudget: 100, teamSlots: 1, smallBlind: 1 },
    captains: [{ name: 'A' }, { name: 'B' }],
    players: [{ name: 'Solo', role: 'Top' }, { name: 'BPlayer', role: 'Top', status: PLAYER_STATUS.SOLD, captainId: 2, price: 1 }],
  });
  const [A] = state.captains;
  // B already has 1/1 -> full. A is the only one who can bid.
  turn.advanceTurn(); persistAll();
  assert.equal(turn.currentTurnCaptain().id, A.id);
  assert.deepEqual(bids.placeOpeningBid(A, 'Solo', 5), { ok: true });
  // Should have auto-sold + advanced (no one could outbid). A is now full -> all full -> the end
  // trading window (closing it finishes).
  const solo = state.players.find((p) => p.name === 'Solo');
  assert.equal(solo.status, PLAYER_STATUS.SOLD);
  assert.equal(solo.captainId, A.id);
  assert.equal(state.settings.status, STATUS.TRADING);
  assert.equal(state.settings.trading.window, 'END');
});

test('a sale defers the next opening deadline by the sold-message duration', () => {
  setup({
    settings: { teamBudget: 100, teamSlots: 2, smallBlind: 1, openingTimeout: 30, soldMessageSeconds: 5 },
    captains: [{ name: 'A' }, { name: 'B' }],
    players: [{ name: 'P1', role: 'Mid' }, { name: 'P2', role: 'Mid' }],
  });
  const [A] = state.captains;
  turn.advanceTurn(); persistAll();                 // A opening
  assert.deepEqual(bids.placeOpeningBid(A, 'P1', 5), { ok: true });   // -> BIDDING

  const r = sell.finalizeSaleAndAdvance(); persistAll();
  assert.equal(r.ok, true);
  assert.equal(state.settings.status, STATUS.OPENING);               // advanced to B, OPENING
  // Reported opening time is clamped to the full timeout...
  assert.equal(turn.openingSecondsRemaining(), 30);
  // ...but the real deadline is parked ~soldMessageSeconds beyond it, so B's clock only truly
  // starts once the sold banner clears + B isn't auto-skipped during it.
  const rawRemaining = Math.round((state.clocks.openingDeadline - Date.now()) / 1000);
  assert.ok(rawRemaining > 30 && rawRemaining <= 36, 'deadline deferred by ~soldMessageSeconds: ' + rawRemaining);
  assert.equal(turn.autoSkipIfDeadlinePassed(), false);
});

test('skip advances; rejects when not your turn or not OPENING', () => {
  setup({
    settings: { teamSlots: 2, turnOrder: TURN_ORDER.WATERFALL },
    captains: [{ name: 'A' }, { name: 'B' }],
    players: [{ name: 'P1' }],
  });
  const [A, B] = state.captains;
  turn.advanceTurn(); persistAll();           // A's turn, OPENING
  assert.equal(bids.skipTurn(B).ok, false);   // not B's turn
  assert.equal(bids.skipTurn(A).ok, true);    // A skips
  assert.equal(turn.currentTurnCaptain().id, B.id);
});

test('opening bid snapshots a timed announcement (with the player image) that expires', () => {
  setup({
    settings: { teamBudget: 100, teamSlots: 2, smallBlind: 1, openingMessageSeconds: 5 },
    captains: [{ name: 'A' }, { name: 'B' }],
    players: [{ name: 'Faker', role: 'Mid' }, { name: 'Caps', role: 'Mid' }],
  });
  const [A] = state.captains;
  state.players.find((p) => p.name === 'Faker').image = 'pic.png';

  turn.advanceTurn(); persistAll();
  assert.equal(sell.recentOpeningMessage(), null);           // nothing before the bid

  assert.deepEqual(bids.placeOpeningBid(A, 'Faker', 5), { ok: true });
  assert.deepEqual(sell.recentOpeningMessage(), {
    player: 'Faker', bidder: 'A', bid: 5, image: '/uploads/pic.png', over: false,
  });

  state.clocks.lastOpening.at -= 6000;                       // window elapsed
  assert.equal(sell.recentOpeningMessage(), null);
});

test('opening bid defers the auto-sell window until the reveal ends', () => {
  setup({
    settings: { teamBudget: 100, teamSlots: 2, smallBlind: 1, sellMode: SELL_MODE.AUTO,
      autoWindow: 20, openingMessageSeconds: 5 },
    captains: [{ name: 'A' }, { name: 'B' }],   // contestable, so the opening won't auto-sell
    players: [{ name: 'Faker', role: 'Mid' }, { name: 'Caps', role: 'Mid' }],
  });
  const [A] = state.captains;
  turn.advanceTurn(); persistAll();

  const before = Date.now();
  assert.deepEqual(bids.placeOpeningBid(A, 'Faker', 5), { ok: true });

  // window start is parked ~openingMessageSeconds in the future...
  assert.ok(state.clocks.lastBidTime >= before + 5000 - 50, 'lastBidTime deferred into the future');
  // ...so the countdown reads full and can't auto-sell during the reveal
  assert.equal(sell.autoSellSecondsRemaining(), 20);
  assert.equal(sell.autoSellIfElapsed(), false);

  // reveal over, window just started: still full-ish, no sale yet
  state.clocks.lastBidTime = Date.now();
  assert.equal(sell.autoSellIfElapsed(), false);

  // full window elapsed after the reveal → auto-sells
  state.clocks.lastBidTime = Date.now() - 21000;
  assert.equal(sell.autoSellIfElapsed(), true);
});

// ---------- tiers ----------

const admin = require('../server/adminActions');

test('opening bid uses the player tier minimum; untiered players use the default', () => {
  setup({
    settings: { teamBudget: 100, teamSlots: 2, smallBlind: 2 },
    captains: [{ name: 'A' }, { name: 'B' }],
    players: [{ name: 'Faker', role: 'Mid' }, { name: 'Caps', role: 'Mid' }],
  });
  assert.equal(admin.setTiers([{ name: 'S-Tier', minBid: 30 }]).ok, true);
  const sId = state.settings.tiers[0].id;
  state.players.find((p) => p.name === 'Faker').tierId = sId;
  const [A] = state.captains;
  turn.advanceTurn(); persistAll();

  const low = bids.placeOpeningBid(A, 'Faker', 29);
  assert.equal(low.ok, false);
  assert.match(low.error, /at least \$30 \(S-Tier\)/);
  assert.equal(state.settings.status, STATUS.OPENING);        // rejected bid changed nothing

  assert.equal(bids.placeOpeningBid(A, 'Caps', 1).ok, false);  // untiered: default min $2
  assert.deepEqual(bids.placeOpeningBid(A, 'Faker', 30), { ok: true });
});

test('untiered players are priced like the lowest tier (by min bid); default min only without tiers', () => {
  setup({ settings: { smallBlind: 5 }, players: [{ name: 'P1' }] });
  assert.equal(team.playerMinBid(state.players[0]), 5);          // no tiers → default min bid
  admin.setTiers([{ name: 'S-Tier', minBid: 30 }, { name: 'Gold', minBid: 1 }, { name: 'B-Tier', minBid: 10 }]);
  assert.equal(team.lowestTier().name, 'Gold');                  // lowest = smallest min, not card order
  assert.equal(team.playerMinBid(state.players[0]), 1);          // untiered → Gold's $1
});

test('setTiers keeps ids across rename/reorder, untiers players of removed tiers, validates', () => {
  setup({ players: [{ name: 'P1' }, { name: 'P2' }] });
  admin.setTiers([{ name: 'S', minBid: 30 }, { name: 'A', minBid: 15 }]);
  const [s, a] = state.settings.tiers;
  state.players[0].tierId = s.id;
  state.players[1].tierId = a.id;

  // rename + reorder + re-price S, drop A, add B
  assert.equal(admin.setTiers([
    { id: 999, name: 'B', minBid: 5 },
    { id: s.id, name: 'S-Tier', minBid: 40 },
  ]).ok, true);
  const tiers = state.settings.tiers;
  assert.deepEqual(tiers.map((t) => t.name), ['B', 'S-Tier']);
  assert.equal(tiers[1].id, s.id);                              // kept
  assert.notEqual(tiers[0].id, a.id);                           // unknown id 999 → fresh id, not reused
  assert.notEqual(tiers[0].id, 999);
  assert.equal(team.playerMinBid(state.players[0]), 40);
  assert.equal(state.players[1].tierId, null);                  // A removed → untiered

  assert.equal(admin.setTiers([{ name: 'X', minBid: 1 }, { name: 'x', minBid: 2 }]).ok, false);  // dup (case-insensitive)
  assert.equal(admin.setTiers([{ name: '', minBid: 1 }]).ok, false);
  assert.equal(admin.setTiers([{ name: 'X', minBid: -1 }]).ok, false);
  assert.equal(admin.setTiers([{ name: 'X', minBid: 1.5 }]).ok, false);
  assert.equal(admin.setTiers([{ name: 'A,B', minBid: 1 }]).ok, false);
  assert.deepEqual(state.settings.tiers.map((t) => t.name), ['B', 'S-Tier']);   // failed saves change nothing
});

test('tier price range: optional floor + ceiling, whole numbers, ceiling not below the floor', () => {
  setup({});
  assert.equal(admin.setTiers([
    { name: 'Master', minBid: 15, rangeMin: 20, rangeMax: 30 },
    { name: 'Gold', minBid: 5, rangeMin: '', rangeMax: 14 },
    { name: 'Iron', minBid: 1 },
  ]).ok, true);
  assert.deepEqual(state.settings.tiers.map((t) => [t.rangeMin, t.rangeMax]), [[20, 30], [null, 14], [null, null]]);
  assert.match(admin.setTiers([{ name: 'Master', minBid: 15, rangeMin: 30, rangeMax: 20 }]).error, /can't be below the floor/);
  assert.equal(admin.setTiers([{ name: 'Master', minBid: 15, rangeMax: 2.5 }]).ok, false);
  assert.equal(admin.setTiers([{ name: 'Master', minBid: 15, rangeMin: -1 }]).ok, false);
  assert.equal(state.settings.tiers[0].rangeMax, 30);            // failed saves changed nothing
  assert.equal(admin.setTiers([{ name: 'Master', minBid: 15, rangeMin: 25, rangeMax: 25 }]).ok, true);   // floor = ceiling is fine
});

test('old free-text tier ranges are converted to floor / ceiling numbers on load', () => {
  setup({});
  state.settings.tiers = [
    { id: 1, name: 'A', minBid: 1, range: '25-30$' },
    { id: 2, name: 'B', minBid: 1, range: '$30 - 20' },
    { id: 3, name: 'C', minBid: 1, range: '15+' },
    { id: 4, name: 'D', minBid: 1, range: 'max 12$' },
    { id: 5, name: 'E', minBid: 1, range: 'cheap' },
    { id: 6, name: 'F', minBid: 1, range: '9-99', rangeMin: 1, rangeMax: 2 },   // already converted: untouched
  ];
  migrateTierRanges();
  assert.deepEqual(state.settings.tiers.map((t) => [t.rangeMin, t.rangeMax]),
    [[25, 30], [20, 30], [15, null], [null, 12], [null, null], [1, 2]]);
});

test('bids above the tier price ceiling are flagged (opening + live bid + sold banner), never blocked', () => {
  setup({ settings: { teamBudget: 100, teamSlots: 2, sellMode: SELL_MODE.MANUAL },
    captains: [{ name: 'A', price: 0 }, { name: 'B', price: 0 }],
    players: [{ name: 'Star' }, { name: 'Free' }, { name: 'Other' }] });
  admin.setTiers([{ name: 'Master', minBid: 5, rangeMin: 20, rangeMax: 30 }]);
  const tierId = state.settings.tiers[0].id;
  const star = state.players.find((p) => p.name === 'Star');
  star.tierId = tierId;
  assert.equal(team.priceCeiling(star), 30);
  assert.equal(team.isAboveCeiling(star, 30), false);              // exactly the ceiling is fine
  assert.equal(team.isAboveCeiling(star, 31), true);
  const free = state.players.find((p) => p.name === 'Free');
  assert.equal(team.priceCeiling(free), null);                      // untiered → no ceiling
  assert.equal(team.isAboveCeiling(free, 999), false);

  const [A, B] = state.captains;
  turn.advanceTurn();
  assert.equal(bids.placeOpeningBid(A, 'Star', 25).ok, true);
  assert.equal(sell.recentOpeningMessage().over, false);            // within the range
  assert.equal(team.openPlayersForOpening().find((p) => p.name === 'Other').ceiling, null);
  assert.equal(bids.placeBid(B, 40).ok, true);                      // above the ceiling: still allowed
  assert.equal(sell.sellPlayerInner().ok, true);
  assert.equal(sell.recentSoldMessage().over, true);

  // An opening bid above the ceiling flags the opening announcement (also never blocked).
  turn.advanceTurn();
  const opener = turn.currentTurnCaptain();
  state.players.find((p) => p.name === 'Other').tierId = tierId;
  assert.equal(team.openPlayersForOpening().find((p) => p.name === 'Other').ceiling, 30);
  assert.equal(bids.placeOpeningBid(opener, 'Other', 35).ok, true);
  assert.equal(sell.recentOpeningMessage().over, true);
});

test('import matches the Tier column by name and reports unknown tiers', () => {
  setup({});
  admin.setTiers([{ name: 'S-Tier', minBid: 30 }]);
  const sId = state.settings.tiers[0].id;
  const res = admin.importPlayers('Faker\tMid\tfaker_gg\ts-tier\nZeus,Top,,Z-Tier\nCaps,Mid', 'replace');
  assert.equal(res.ok, true);
  assert.equal(res.added, 3);
  assert.deepEqual(res.unknownTiers, ['Z-Tier']);
  const by = (n) => state.players.find((p) => p.name === n);
  assert.equal(by('Faker').tierId, sId);
  assert.equal(by('Faker').discord, 'faker_gg');
  assert.equal(by('Zeus').tierId, null);
  assert.equal(by('Zeus').discord, '');
  assert.equal(by('Caps').tierId, null);
});

// ---------- unique names ----------

test('captain names must be unique (add, rename, import)', () => {
  setup({ captains: [{ name: 'Monarch' }, { name: 'Tomi' }] });
  assert.equal(admin.addCaptain({ name: ' monarch ' }).ok, false);      // trimmed + case-insensitive
  assert.equal(admin.updateCaptain(2, { name: 'MONARCH' }).ok, false);
  assert.equal(state.captains[1].name, 'Tomi');                         // rejected rename changed nothing
  assert.equal(admin.updateCaptain(1, { name: 'monarch' }).ok, true);   // re-casing your own name is fine

  assert.equal(admin.importCaptains('Vex\nTomi', 'append').ok, false);  // clashes with existing
  assert.equal(admin.importCaptains('Vex\nvex', 'replace').ok, false);  // repeats within the paste
  assert.equal(state.captains.length, 2);                               // failed imports changed nothing
  assert.equal(admin.importCaptains('Tomi\nVex', 'replace').ok, true);  // replace: old names don't count
});

test('player names must be unique (add, rename, import)', () => {
  setup({
    captains: [{ name: 'A' }],
    players: [{ name: 'Faker' }, { name: 'Caps' }, { name: 'Zeus', status: PLAYER_STATUS.SOLD, captainId: 1, price: 5 }],
  });
  assert.equal(admin.addPlayer({ name: 'faker' }).ok, false);
  assert.equal(admin.updatePlayer(2, { name: 'Faker' }).ok, false);
  assert.equal(admin.updatePlayer(2, { name: 'caps' }).ok, true);

  assert.equal(admin.importPlayers('Chovy\nCaps', 'append').ok, false);
  assert.equal(admin.importPlayers('Chovy\nzeus', 'replace').ok, false);  // drafted players are kept → still clash
  assert.equal(state.players.length, 3);
  assert.equal(admin.importPlayers('Faker\nChovy', 'replace').ok, true);  // open pool is replaced → no clash
});

// ---------- broke captains (#7) ----------

test('broke: $0 left, or below the cheapest min still in the pool; full teams are never broke', () => {
  setup({
    settings: { teamBudget: 30, teamSlots: 3 },
    captains: [{ name: 'Rich' }, { name: 'Spent', price: 30 }, { name: 'Low', price: 25 }],
    players: [{ name: 'Base' }, { name: 'Pricey' }],
  });
  admin.setTiers([{ name: 'Gold', minBid: 1 }, { name: 'S', minBid: 8 }]);
  const [gold, sTier] = state.settings.tiers;
  state.players[0].tierId = gold.id;
  state.players[1].tierId = sTier.id;
  const [rich, spent, low] = state.captains;

  assert.equal(team.isCaptainBroke(rich), false);
  assert.equal(team.isCaptainBroke(spent), true);                // $0 left
  assert.equal(team.isCaptainBroke(low), false);                 // $5 left, a $1 base player remains

  state.players[0].status = PLAYER_STATUS.SOLD;                  // base tier empties → cheapest is $8
  state.players[0].captainId = 1;
  assert.equal(team.isCaptainBroke(low), true);                  // $5 < $8
  assert.equal(team.isCaptainBroke(rich), false);

  state.settings.teamSlots = 0;                                  // everyone full → nobody broke
  assert.equal(team.isCaptainBroke(spent), false);
});

test('broke order: same action → same brokeSeq, later → higher; tie roll kept; recovering clears it', () => {
  setup({
    settings: { teamBudget: 10, teamSlots: 3 },
    captains: [{ name: 'A', price: 10 }, { name: 'B', price: 10 }, { name: 'C', price: 2 }],
    players: [{ name: 'P' }],
  });
  const [A, B, C] = state.captains;
  team.updateBrokeState();
  assert.equal(A.brokeSeq, 1);
  assert.equal(B.brokeSeq, 1);                                   // same moment
  assert.equal(C.brokeSeq || 0, 0);
  const tie = A.brokeTie;

  C.price = 10;                                                  // C goes broke later
  team.updateBrokeState();
  assert.equal(C.brokeSeq, 2);
  assert.equal(A.brokeTie, tie);                                 // not re-rolled

  A.price = 0;                                                   // admin edit: A can afford again
  team.updateBrokeState();
  assert.equal(A.brokeSeq, 0);
});

test('broke captains are skipped in the turn order and cannot open or bid', () => {
  setup({
    settings: { teamBudget: 10, teamSlots: 2, smallBlind: 1, turnOrder: TURN_ORDER.WATERFALL },
    captains: [{ name: 'A' }, { name: 'Broke', price: 10 }, { name: 'C' }],
    players: [{ name: 'P1' }, { name: 'P2' }],
  });
  const [A, broke, C] = state.captains;
  turn.advanceTurn(); persistAll();
  assert.equal(turn.currentTurnCaptain().id, A.id);
  assert.equal(bids.skipTurn(A).ok, true);
  assert.equal(turn.currentTurnCaptain().id, C.id);              // Broke was skipped

  assert.equal(bids.placeOpeningBid(C, 'P1', 3).ok, true);
  const r = bids.placeBid(broke, 4);
  assert.equal(r.ok, false);
  assert.match(r.error, /You're broke/);
});

// ---------- fill-up round (#7) ----------

const fillup = require('../server/logic/fillup');
const sellMod = require('../server/logic/sell');

/** Tiers Gold ($1, base) < Silver ($5) < Master ($20); returns their ids. */
function threeTiers() {
  admin.setTiers([{ name: 'Master', minBid: 20 }, { name: 'Gold', minBid: 1 }, { name: 'Silver', minBid: 5 }]);
  const by = (n) => state.settings.tiers.find((t) => t.name === n).id;
  return { gold: by('Gold'), silver: by('Silver'), master: by('Master') };
}

test('fill-up order: later broke first; same moment → more budget, fewer slots, cheaper captain, random', () => {
  setup({ settings: { teamBudget: 20, teamSlots: 3 }, captains: [
    { name: 'Early', price: 20 }, { name: 'RichTie', price: 10 }, { name: 'PoorTie', price: 15 },
    { name: 'Late', price: 20 }, { name: 'SlotsTie', price: 10 } ] });
  const [early, richTie, poorTie, late, slotsTie] = state.captains;
  early.brokeSeq = 1; late.brokeSeq = 3;
  for (const c of [richTie, poorTie, slotsTie]) c.brokeSeq = 2;           // went broke together
  // SlotsTie has the same $10 left as RichTie but one more player drafted → fewer open slots
  state.players.push({ id: 50, name: 'x', role: '', status: PLAYER_STATUS.SOLD, captainId: slotsTie.id, price: 0 });
  const order = [early, richTie, poorTie, late, slotsTie].sort(fillup.compareFillOrder).map((c) => c.name);
  assert.deepEqual(order, ['Late', 'SlotsTie', 'RichTie', 'PoorTie', 'Early']);
});

test('fill-up quotas: base tier first, the shortfall comes from the next tier up, then the next', () => {
  setup({ settings: { teamBudget: 10, teamSlots: 4 }, captains: [{ name: 'A', price: 10 }, { name: 'B', price: 10 }],
    players: [{ name: 'g1' }, { name: 's1' }, { name: 's2' }, { name: 'm1' }, { name: 'm2' }, { name: 'm3' }, { name: 'free' }] });
  const t = threeTiers();
  const tier = (n, id) => { state.players.find((p) => p.name === n).tierId = id; };
  tier('g1', t.gold); tier('s1', t.silver); tier('s2', t.silver); tier('m1', t.master); tier('m2', t.master); tier('m3', t.master);
  // 8 open slots; base = g1 + 'free' (untiered) = 2 → 6 extra: Silver 2 (all it has), Master 3 (all), 1 uncovered
  assert.deepEqual(fillup.computeQuotas(8), { [t.silver]: 2, [t.master]: 3 });
  // 2 open slots ≤ 2 base players → nothing from higher tiers
  assert.deepEqual(fillup.computeQuotas(2), { [t.silver]: 0, [t.master]: 0 });
});

test('fill-up round: starts when only broke captains are left, picks in stack order, uses quotas, finishes', () => {
  setup({ settings: { teamBudget: 10, teamSlots: 2, turnOrder: TURN_ORDER.WATERFALL, soldMessageSeconds: 5 },
    captains: [{ name: 'A', price: 10 }, { name: 'B', price: 10 }],
    players: [{ name: 'Gold1' }, { name: 'Silver1' }, { name: 'Silver2' }, { name: 'Silver3' }, { name: 'Master1' }] });
  const t = threeTiers();
  const tier = (n, id) => { state.players.find((p) => p.name === n).tierId = id; };
  tier('Gold1', t.gold); tier('Silver1', t.silver); tier('Silver2', t.silver); tier('Silver3', t.silver); tier('Master1', t.master);
  const [A, B] = state.captains;
  A.brokeSeq = 1; B.brokeSeq = 2;                                    // B went broke later → picks first

  turn.advanceTurn();                                               // nobody can open → fill-up
  assert.equal(state.settings.status, STATUS.FILLUP);
  assert.deepEqual(state.settings.fillOrder, [B.id, A.id]);
  assert.deepEqual(state.settings.fillQuota, { [t.silver]: 3, [t.master]: 0 });   // 4 slots − 1 base

  assert.equal(bids.fillPick(A, 'Gold1').ok, false);                // not A's pick
  assert.match(bids.fillPick(B, 'Master1').error, /No picks left from Master/);
  assert.equal(bids.fillPick(B, 'Silver1').ok, true);
  assert.equal(state.players.find((p) => p.name === 'Silver1').price, 0);
  assert.equal(state.settings.fillQuota[t.silver], 2);
  assert.equal(sellMod.recentSoldMessage().kind, 'pick');
  assert.equal(bids.fillPick(B, 'Silver2').ok, true);               // B full → off the stack
  assert.deepEqual(state.settings.fillOrder, [A.id]);
  assert.deepEqual(state.settings.fillDone, [B.id]);

  assert.equal(bids.fillPick(A, 'Gold1').ok, true);
  assert.equal(bids.fillPick(A, 'Silver3').ok, true);               // last quota pick
  assert.equal(state.settings.status, STATUS.TRADING);               // stack empty → the end trading window
});

test('fill-up round: admin assign counts against the quota; admin can reorder the stack; ends if nothing pickable', () => {
  setup({ settings: { teamBudget: 10, teamSlots: 2 },
    captains: [{ name: 'A', price: 10 }, { name: 'B', price: 10 }, { name: 'C', price: 10 }],
    players: [{ name: 'Gold1' }, { name: 'Silver1' }, { name: 'Master1' }] });
  const t = threeTiers();
  const tier = (n, id) => { state.players.find((p) => p.name === n).tierId = id; };
  tier('Gold1', t.gold); tier('Silver1', t.silver); tier('Master1', t.master);
  const [A, B, C] = state.captains;
  A.brokeSeq = 1; B.brokeSeq = 2; C.brokeSeq = 3;
  fillup.start();
  assert.deepEqual(state.settings.fillOrder, [C.id, B.id, A.id]);
  // 6 slots, 1 base → 5 extra: Silver 1, Master 1
  assert.deepEqual(state.settings.fillQuota, { [t.silver]: 1, [t.master]: 1 });

  assert.equal(admin.moveFillUp(A.id, 'up').ok, true);
  assert.deepEqual(state.settings.fillOrder, [C.id, A.id, B.id]);

  assert.equal(admin.assignPlayerToTeam(3, C.id, 0).ok, true);       // admin picks Master1 for C
  assert.equal(state.settings.fillQuota[t.master], 0);
  assert.equal(admin.assignPlayerToTeam(2, C.id, 0).ok, true);       // and Silver1 → C full
  assert.deepEqual(state.settings.fillOrder, [A.id, B.id]);
  assert.deepEqual(state.settings.fillDone, [C.id]);
  assert.equal(state.settings.status, STATUS.FILLUP);

  assert.equal(admin.removePlayerFromTeam(2).ok, true);              // unassign from done C: C rejoins at the bottom
  assert.deepEqual(state.settings.fillOrder, [A.id, B.id, C.id]);
  assert.deepEqual(state.settings.fillDone, []);
  assert.equal(admin.assignPlayerToTeam(2, C.id, 0).ok, true);       // full again → done again
  assert.deepEqual(state.settings.fillOrder, [A.id, B.id]);

  assert.equal(bids.fillPick(A, 'Gold1').ok, true);                 // last pickable player taken
  assert.equal(state.settings.status, STATUS.TRADING);               // nothing left → end trading window, with empty slots
});

test('fill-up round: quotas are live — a higher-tier pick lowers its quota, unassigning it gives the pick back', () => {
  setup({ settings: { teamBudget: 10, teamSlots: 3 },
    captains: [{ name: 'A', price: 10 }, { name: 'B', price: 10 }],
    players: [{ name: 'Gold1' }, { name: 'Silver1' }, { name: 'Silver2' }, { name: 'Master1' }, { name: 'Master2' }] });
  const t = threeTiers();
  const tier = (n, id) => { state.players.find((p) => p.name === n).tierId = id; };
  tier('Gold1', t.gold); tier('Silver1', t.silver); tier('Silver2', t.silver); tier('Master1', t.master); tier('Master2', t.master);
  const [A, B] = state.captains;
  A.brokeSeq = 1; B.brokeSeq = 2;
  fillup.start();
  const before = { ...state.settings.fillQuota };
  const top = state.captains.find((c) => c.id === state.settings.fillOrder[0]);
  const id = (n) => state.players.find((p) => p.name === n).id;

  assert.equal(bids.fillPick(top, 'Silver1').ok, true);              // uses a Silver pick
  assert.equal(state.settings.fillQuota[t.silver], before[t.silver] - 1);
  assert.equal(bids.fillPick(top, 'Gold1').ok, true);                // base pick, no quota
  assert.equal(admin.removePlayerFromTeam(id('Silver1')).ok, true);  // admin unassigns the Silver pick
  assert.equal(state.settings.fillQuota[t.silver], before[t.silver]); // ...and the pick is back
  assert.equal(admin.removePlayerFromTeam(id('Silver1')).ok, true);  // unassigning again changes nothing
  assert.equal(state.settings.fillQuota[t.silver], before[t.silver]);
  assert.equal(admin.removePlayerFromTeam(id('Gold1')).ok, true);    // base pick: quotas unchanged
  assert.deepEqual(state.settings.fillQuota, before);
});

test('fill-up round: pause keeps the round; phase buttons / Empty teams refused; resume picks up where it was', () => {
  setup({ settings: { teamBudget: 10, teamSlots: 2 },
    captains: [{ name: 'A', price: 10 }, { name: 'B', price: 10 }],
    players: [{ name: 'Gold1' }, { name: 'Gold2' }, { name: 'Silver1' }, { name: 'Master1' }] });
  const t = threeTiers();
  const tier = (n, id) => { state.players.find((p) => p.name === n).tierId = id; };
  tier('Gold1', t.gold); tier('Gold2', t.gold); tier('Silver1', t.silver); tier('Master1', t.master);
  const [A, B] = state.captains;
  A.brokeSeq = 1; B.brokeSeq = 2;
  fillup.start();
  assert.equal(admin.moveFillUp(A.id, 'up').ok, true);               // admin reorder: A on top
  assert.equal(bids.fillPick(A, 'Gold1').ok, true);
  const quota = { ...state.settings.fillQuota };

  assert.equal(admin.pause().ok, true);                              // Pause
  assert.equal(state.settings.status, STATUS.CLOSED);
  assert.deepEqual(state.settings.paused, { from: STATUS.FILLUP, seconds: null });
  assert.equal(fillup.isPaused(), true);
  assert.deepEqual(state.settings.fillOrder, [A.id, B.id]);           // order (incl. the reorder) kept
  assert.deepEqual(state.settings.fillQuota, quota);
  assert.equal(bids.fillPick(A, 'Gold2').ok, false);                 // no picking while paused
  for (const r of [admin.emptyTeams(), admin.skipTurn(), admin.cancelCurrentPlayer(),
    admin.setStatus(STATUS.OPENING), admin.setStatus(STATUS.BIDDING)]) assert.equal(r.ok, false);
  assert.equal(state.settings.status, STATUS.CLOSED);
  assert.equal(admin.moveFillUp(B.id, 'up').ok, true);               // reorder still allowed while paused
  assert.deepEqual(state.settings.fillOrder, [B.id, A.id]);

  assert.equal(admin.resume().ok, true);                             // Resume
  assert.equal(state.settings.status, STATUS.FILLUP);
  assert.equal(state.settings.paused, null);
  assert.deepEqual(state.settings.fillOrder, [B.id, A.id]);
  assert.equal(bids.fillPick(B, 'Gold2').ok, true);
  assert.equal(admin.resume().ok, false);                            // nothing paused any more

  admin.pause();                                                     // Set Finished ends a paused round
  assert.equal(admin.setStatus(STATUS.FINISHED).ok, true);
  assert.equal(state.settings.paused, null);
  assert.equal(admin.resume().ok, true);                             // ...and Resume undoes it
  assert.equal(state.settings.status, STATUS.FILLUP);
});

// ---------- co-captains ----------

test('co-captain: own price counts, listed first, one per team, survives Empty teams, cleared on unassign', () => {
  setup({
    settings: { teamBudget: 100, teamSlots: 4, smallBlind: 1 },
    captains: [{ name: 'A', price: 6 }, { name: 'B' }],
    players: [{ name: 'Bought', status: PLAYER_STATUS.SOLD, captainId: 1, price: 20 }, { name: 'Tomi' }, { name: 'Other' }],
  });
  state.players[0].soldSeq = 1;
  const A = state.captains[0];

  assert.equal(admin.assignPlayerToTeam(2, 1, 4, true).ok, true);         // Tomi = A's co-captain at $4
  const tomi = state.players[1];
  assert.equal(tomi.coCaptain, true);
  // remaining budget: 100 − (6 + 20 + 4) = 70
  assert.equal(team.captainMaxBid(A), 70);
  assert.deepEqual(require('../server/state').draftedPlayers(1).map((p) => p.name), ['Tomi', 'Bought']);   // co-captain first
  const t0 = require('../server/payload').buildBoardState().teams[0];
  assert.deepEqual(t0.players.slice(0, 2).map((p) => [p.name, p.price, p.coCaptain]), [['Tomi', 4, true], ['Bought', 20, false]]);

  const second = admin.assignPlayerToTeam(3, 1, 1, true);                 // A already has one
  assert.equal(second.ok, false);
  assert.match(second.error, /already has a co-captain/);

  assert.equal(admin.emptyTeams().ok, true);                               // bought player returns, co-captain stays
  assert.equal(state.players[0].status, PLAYER_STATUS.OPEN);
  assert.deepEqual([tomi.status, tomi.captainId, tomi.price, tomi.coCaptain], [PLAYER_STATUS.SOLD, 1, 4, true]);

  assert.equal(admin.removePlayerFromTeam(2).ok, true);                    // unassign clears the flag
  assert.deepEqual([tomi.status, tomi.coCaptain], [PLAYER_STATUS.OPEN, false]);
});

// ---------- team identity on the board ----------

const payload = require('../server/payload');

test('board team name/logo: hidden during the auction unless enabled; name can be hidden; group stays FINISHED-only', () => {
  setup({ captains: [{ name: 'A' }] });
  Object.assign(state.captains[0], { teamName: 'Royal Guard', logo: 'c1-abcd.png', teamGroup: 'A' });
  const team0 = () => payload.buildBoardState().teams[0];

  state.settings.status = STATUS.BIDDING;                       // default: only once FINISHED
  assert.deepEqual([team0().teamName, team0().teamLogo, team0().teamGroup], ['', '', '']);

  assert.equal(admin.updateSettings({ teamIdentityAlways: true }).ok, true);
  state.settings.status = STATUS.BIDDING;
  assert.deepEqual([team0().teamName, team0().teamLogo, team0().teamGroup], ['Royal Guard', '/uploads/c1-abcd.png', '']);

  assert.equal(admin.updateSettings({ showTeamNameOnBoard: false }).ok, true);   // logo only
  state.settings.status = STATUS.BIDDING;
  assert.deepEqual([team0().teamName, team0().teamLogo], ['', '/uploads/c1-abcd.png']);

  admin.updateSettings({ teamIdentityAlways: false, showTeamNameOnBoard: true });
  state.settings.status = STATUS.FINISHED;                      // finished: everything shows
  assert.deepEqual([team0().teamName, team0().teamLogo, team0().teamGroup], ['Royal Guard', '/uploads/c1-abcd.png', 'A']);
});

test('auto-skip fires once the opening deadline passes', () => {
  setup({
    settings: { teamSlots: 2, openingTimeout: 30 },
    captains: [{ name: 'A' }, { name: 'B' }],
    players: [{ name: 'P1' }],
  });
  turn.advanceTurn(); persistAll();           // A, OPENING, deadline set
  assert.equal(turn.autoSkipIfDeadlinePassed(), false); // not yet
  state.clocks.openingDeadline = Date.now() - 1000;     // force expiry
  assert.equal(turn.autoSkipIfDeadlinePassed(), true);
  assert.equal(turn.currentTurnCaptain().id, state.captains[1].id);
});

test('upcomingOpeners: next captains in rotation order without moving the marker (waterfall + snake)', () => {
  setup({
    settings: { teamSlots: 1, turnOrder: TURN_ORDER.WATERFALL },
    captains: [{ name: 'A' }, { name: 'B' }, { name: 'C' }],
    players: [{ name: 'P1' }, { name: 'Bx', status: PLAYER_STATUS.SOLD, captainId: 2, price: 1 }],   // B is full
  });
  const names = (n) => turn.upcomingOpeners(n).map((c) => c.name);
  assert.deepEqual(names(3), ['A', 'C', 'A']);                // before the start: the first to open comes first
  turn.advanceTurn(); persistAll();                            // A's turn
  assert.deepEqual(names(2), ['C', 'A']);                      // skips full B
  assert.equal(turn.currentTurnCaptain().name, 'A');           // marker untouched

  state.settings.turnOrder = TURN_ORDER.SNAKE;
  state.players[1].status = PLAYER_STATUS.OPEN; state.players[1].captainId = null;   // nobody full
  state.settings.marker = 1; state.settings.turnDirection = TURN_DIR.DOWN;          // B, going down
  assert.deepEqual(names(4), ['C', 'C', 'B', 'A']);            // end captain back-to-back
  assert.equal(state.settings.turnDirection, TURN_DIR.DOWN);
});

test('board stage info: opening clock, up next, last sale (with image) and the sold banner image', () => {
  setup({
    settings: { teamBudget: 100, teamSlots: 2, smallBlind: 1, openingTimeout: 30 },
    captains: [{ name: 'A' }, { name: 'B' }],
    players: [{ name: 'Faker', role: 'Mid' }, { name: 'Caps', role: 'Mid' }],
  });
  state.players[0].image = 'p1-abcd.jpg';
  let st = payload.buildBoardState().stage;
  assert.equal(st.started, false);
  assert.equal(st.lastSale, null);
  assert.equal(st.opening, null);
  assert.deepEqual(st.upNext.slice(0, 2), ['A', 'B']);

  const [A] = state.captains;
  turn.advanceTurn(); persistAll();
  st = payload.buildBoardState().stage;
  assert.deepEqual(st.opening, { window: 30, secondsRemaining: 30 });
  assert.equal(st.upNext[0], 'B');

  assert.deepEqual(bids.placeOpeningBid(A, 'Faker', 5), { ok: true });
  assert.equal(sell.finalizeSaleAndAdvance().ok, true); persistAll();
  const b = payload.buildBoardState();
  assert.deepEqual(b.stage.lastSale, { player: 'Faker', winner: 'A', bid: 5, image: '/uploads/p1-abcd.jpg', over: false });
  assert.equal(b.stage.started, true);
  assert.equal(b.soldMessage.image, '/uploads/p1-abcd.jpg');

  assert.equal(admin.pause().ok, true);                        // paused while B is choosing
  assert.equal(payload.buildBoardState().stage.opening.paused, true);
});

test('board stage bids: newest first, kept through the sold scene, reset by the next opening, hidden with bids private', () => {
  setup({
    settings: { teamBudget: 100, teamSlots: 2, smallBlind: 1, showBidOnBoard: true, soldMessageSeconds: 5 },
    captains: [{ name: 'A' }, { name: 'B' }, { name: 'C' }],
    players: [{ name: 'Faker', role: 'Mid' }, { name: 'Caps', role: 'Mid' }],
  });
  const [A, B, C] = state.captains;
  assert.deepEqual(payload.buildBoardState().stage.bids, []);
  turn.advanceTurn(); persistAll();
  assert.deepEqual(bids.placeOpeningBid(A, 'Faker', 5), { ok: true });
  assert.deepEqual(bids.placeBid(B, 7), { ok: true });
  assert.deepEqual(bids.placeBid(C, 9), { ok: true });
  assert.deepEqual(bids.placeBid(B, 12), { ok: true });
  const want = [{ captain: 'B', bid: 12 }, { captain: 'C', bid: 9 }, { captain: 'B', bid: 7 }, { captain: 'A', bid: 5 }];
  assert.deepEqual(payload.buildBoardState().stage.bids, want);

  state.settings.showBidOnBoard = false;                       // private bids: nothing on the wire
  assert.deepEqual(payload.buildBoardState().stage.bids, []);
  state.settings.showBidOnBoard = true;

  assert.equal(sell.finalizeSaleAndAdvance().ok, true); persistAll();
  assert.deepEqual(payload.buildBoardState().stage.bids, want);   // still there in the sold scene
  state.clocks.lastSold.at -= 6000;                               // sold banner over
  assert.deepEqual(payload.buildBoardState().stage.bids, []);

  load();                                                         // survives a restart
  assert.deepEqual(state.bidLog.bids.map((x) => x.bid), [5, 7, 9, 12]);
  const cur = turn.currentTurnCaptain();
  assert.deepEqual(bids.placeOpeningBid(cur, 'Caps', 3), { ok: true });
  assert.deepEqual(payload.buildBoardState().stage.bids, [{ captain: cur.name, bid: 3 }]);
});

test('board title: admin-editable, whitespace tidied, empty falls back to the default, length capped, survives load', () => {
  assert.equal(state.settings.boardTitle, 'Auction Draft');
  assert.equal(admin.updateSettings({ boardTitle: '  Winter 2026   Tournament Auction Draft ' }).ok, true);
  assert.equal(state.settings.boardTitle, 'Winter 2026 Tournament Auction Draft');
  load();
  assert.equal(state.settings.boardTitle, 'Winter 2026 Tournament Auction Draft');
  assert.equal(admin.updateSettings({ boardTitle: 'x'.repeat(81) }).ok, false);
  assert.equal(state.settings.boardTitle, 'Winter 2026 Tournament Auction Draft');
  assert.equal(admin.updateSettings({ boardTitle: '   ' }).ok, true);
  assert.equal(state.settings.boardTitle, 'Auction Draft');
});

test('pause / resume: keeps the phase, the clock continues, survives a restart; skip and overrides', () => {
  setup({ settings: { teamBudget: 100, teamSlots: 2, smallBlind: 1, openingTimeout: 30, autoWindow: 20, sellMode: SELL_MODE.AUTO },
    captains: [{ name: 'A' }, { name: 'B' }, { name: 'C' }],
    players: [{ name: 'Faker' }, { name: 'Caps' }] });
  const [A, B] = state.captains;
  assert.equal(admin.pause().ok, false);                         // not started: nothing to pause
  turn.advanceTurn(); persistAll();                              // A is choosing
  state.clocks.openingDeadline = Date.now() + 12000;             // 12s left on A's turn
  assert.equal(admin.pause().ok, true);
  assert.equal(state.settings.status, STATUS.CLOSED);
  assert.deepEqual(state.settings.paused, { from: STATUS.OPENING, seconds: 12 });
  assert.equal(admin.pause().ok, false);                         // already paused
  assert.deepEqual(payload.buildAdminState().pausedRemaining, { kind: 'opening', seconds: 12 });
  assert.equal(payload.buildBoardState().turn.pausedFrom, STATUS.OPENING);
  load();                                                        // restart while paused
  assert.deepEqual(state.settings.paused, { from: STATUS.OPENING, seconds: 12 });
  assert.equal(admin.resume().ok, true);                         // A again, 12s left
  assert.equal(state.settings.status, STATUS.OPENING);
  assert.equal(turn.currentTurnCaptain().name, 'A');
  assert.equal(turn.openingSecondsRemaining(), 12);
  assert.equal(state.settings.paused, null);
  assert.equal(admin.resume().ok, false);                        // not paused any more

  admin.pause();                                                 // Skip while paused: B gets the full time
  assert.equal(admin.skipTurn().ok, true);
  assert.equal(admin.resume().ok, true);
  assert.equal(turn.currentTurnCaptain().name, 'B');
  assert.equal(turn.openingSecondsRemaining(), 30);

  assert.deepEqual(bids.placeOpeningBid(B, 'Faker', 5), { ok: true });
  state.clocks.lastBidTime = Date.now() - 15000;                 // 5s of the AUTO window left
  assert.equal(admin.pause().ok, true);
  assert.deepEqual(state.settings.paused, { from: STATUS.BIDDING, seconds: 5 });
  assert.equal(bids.placeBid(A, 6).ok, false);                   // no bids while paused
  assert.equal(payload.buildBoardState().liveBid.secondsRemaining, 5);
  assert.equal(payload.buildCaptainState(A).paused, true);
  assert.equal(admin.resume().ok, true);
  assert.equal(state.settings.status, STATUS.BIDDING);
  assert.equal(sell.autoSellSecondsRemaining(), 5);
  assert.equal(payload.buildCaptainState(A).paused, false);

  admin.pause();                                                 // a phase override ends the pause
  assert.equal(admin.setStatus(STATUS.FINISHED).ok, true);
  assert.equal(state.settings.paused, null);
  assert.equal(admin.pause().ok, false);                         // finished: nothing to pause
});

test('pause migration: an old fillPaused flag becomes a paused fill-up round', () => {
  setup({ captains: [{ name: 'A' }] });
  state.settings.status = STATUS.CLOSED;
  state.settings.paused = null;
  state.settings.fillPaused = true;
  persistAll();
  load();
  assert.equal('fillPaused' in state.settings, false);
  assert.deepEqual(state.settings.paused, { from: STATUS.FILLUP, seconds: null });
  load();                                                        // the old row is gone: stays migrated
  assert.equal('fillPaused' in state.settings, false);
});

test('restart mid-auction comes back paused; Resume gives the full time', () => {
  setup({ settings: { teamBudget: 100, teamSlots: 2, smallBlind: 1, openingTimeout: 30, autoWindow: 20, sellMode: SELL_MODE.AUTO },
    captains: [{ name: 'A' }, { name: 'B' }], players: [{ name: 'Faker' }] });
  assert.equal(admin.pauseAfterRestart(), false);               // not started: nothing to pause
  turn.advanceTurn(); persistAll();
  const [A] = state.captains;
  assert.deepEqual(bids.placeOpeningBid(A, 'Faker', 5), { ok: true });
  state.clocks.lastBidTime = 0;                                  // what a restart does to the clocks
  assert.equal(admin.pauseAfterRestart(), true);
  assert.equal(state.settings.status, STATUS.CLOSED);
  assert.deepEqual(state.settings.paused, { from: STATUS.BIDDING, seconds: null });
  assert.equal(admin.pauseAfterRestart(), false);               // already paused: left alone
  assert.equal(admin.resume().ok, true);
  assert.equal(state.settings.status, STATUS.BIDDING);
  assert.equal(sell.autoSellSecondsRemaining(), 20);
  assert.ok(state.clocks.lastBidTime > 0);                        // the window runs again
});

test('pause migration: an old-style pause (CLOSED after the start, no pause info) becomes resumable', () => {
  setup({ settings: { teamBudget: 100, teamSlots: 2, smallBlind: 1, sellMode: SELL_MODE.MANUAL },
    captains: [{ name: 'A' }, { name: 'B' }], players: [{ name: 'Faker' }] });
  persistAll(); load();                                          // before the start: CLOSED, marker -1
  assert.equal(state.settings.paused, null);
  turn.advanceTurn();
  const [A] = state.captains;
  assert.deepEqual(bids.placeOpeningBid(A, 'Faker', 5), { ok: true });
  state.settings.status = STATUS.CLOSED;                          // what the old Pause did
  state.settings.paused = null;
  persistAll(); load();
  assert.deepEqual(state.settings.paused, { from: STATUS.BIDDING, seconds: null });
  assert.equal(admin.resume().ok, true);
  assert.equal(state.settings.status, STATUS.BIDDING);
  assert.equal(state.auction.highestBid, 5);
});

test('Set Finished remembers where it was: Resume undoes it; a natural finish has nothing to resume', () => {
  setup({ settings: { teamBudget: 100, teamSlots: 1, smallBlind: 1, openingTimeout: 30, sellMode: SELL_MODE.MANUAL },
    captains: [{ name: 'A' }, { name: 'B' }], players: [{ name: 'Faker' }, { name: 'Caps' }, { name: 'Zeus' }] });
  assert.equal(admin.finish().ok, true);                         // before the start: finished, nothing to resume
  assert.equal(state.settings.finishedFrom, null);
  assert.equal(admin.resume().ok, false);
  admin.startAuction();
  const [A, B] = state.captains;
  assert.deepEqual(bids.placeOpeningBid(A, 'Faker', 5), { ok: true });
  assert.equal(admin.setStatus(STATUS.FINISHED).ok, true);       // mistaken finish mid-bidding
  assert.equal(state.settings.status, STATUS.FINISHED);
  assert.deepEqual(state.settings.finishedFrom, { from: STATUS.BIDDING, seconds: null });
  assert.equal(admin.finish().ok, false);                        // already finished
  load();                                                        // survives a restart
  assert.equal(admin.pauseAfterRestart(), false);
  assert.equal(admin.resume().ok, true);                         // back to bidding on Faker at $5
  assert.equal(state.settings.status, STATUS.BIDDING);
  assert.equal(state.auction.highestBid, 5);
  assert.equal(state.settings.finishedFrom, null);
  assert.equal(sell.finalizeSaleAndAdvance().ok, true);         // A full → B opens (skips the post-resume sell cooldown)
  assert.deepEqual(bids.placeOpeningBid(B, 'Caps', 5), { ok: true });
  // nobody can outbid B (A is full): the opening bid sells at once → B full too → the end trading
  // window; closing it is a natural finish: nothing to resume
  assert.equal(state.settings.status, STATUS.TRADING);
  assert.equal(admin.closeTrading().ok, true);
  assert.equal(state.settings.status, STATUS.FINISHED);
  assert.equal(state.settings.finishedFrom, null);
  assert.equal(admin.resume().ok, false);
});

test('Cancel current player: only when paused during bidding; player back to the pool, same captain again', () => {
  setup({ settings: { teamBudget: 100, teamSlots: 2, smallBlind: 1, openingTimeout: 30, sellMode: SELL_MODE.MANUAL },
    captains: [{ name: 'A' }, { name: 'B' }], players: [{ name: 'Faker' }, { name: 'Caps' }] });
  admin.startAuction();
  const [A, B] = state.captains;
  assert.deepEqual(bids.placeOpeningBid(A, 'Faker', 5), { ok: true });
  assert.equal(bids.placeBid(B, 8).ok, true);
  assert.equal(admin.cancelCurrentPlayer().ok, false);           // not paused: refused
  admin.pause();
  assert.equal(admin.cancelCurrentPlayer().ok, true);
  assert.equal(state.auction.currentPlayerId, null);
  assert.equal(state.auction.highestBid, 0);
  assert.deepEqual(state.bidLog.bids, []);
  assert.equal(state.players.find((p) => p.name === 'Faker').status, PLAYER_STATUS.OPEN);
  assert.equal(state.settings.status, STATUS.CLOSED);            // still paused...
  assert.deepEqual(state.settings.paused, { from: STATUS.OPENING, seconds: null });   // ...as A's opening turn
  assert.equal(admin.cancelCurrentPlayer().ok, false);           // nothing on the block any more
  assert.equal(payload.buildBoardState().teams.some((t) => t.pricedOut || t.leading), false);
  assert.equal(admin.resume().ok, true);
  assert.equal(state.settings.status, STATUS.OPENING);
  assert.equal(turn.currentTurnCaptain().name, 'A');
  assert.equal(turn.openingSecondsRemaining(), 30);
});

test('Start auction is a new run: teams kept, run + bidding memory cleared', () => {
  setup({ settings: { teamBudget: 10, teamSlots: 2, smallBlind: 1, sellMode: SELL_MODE.MANUAL },
    captains: [{ name: 'A' }, { name: 'B' }], players: [{ name: 'Faker' }, { name: 'Caps' }, { name: 'Co' }] });
  const [A, B] = state.captains;
  assert.equal(admin.assignPlayerToTeam(3, B.id, 2, true).ok, true);   // Co: B's co-captain
  admin.startAuction();                                                // first (test) run
  assert.deepEqual(bids.placeOpeningBid(A, 'Faker', 10), { ok: true }); // nobody can outbid: sold at once, A broke
  assert.ok(A.brokeSeq > 0);
  assert.ok(state.players[0].soldSeq > 0);
  admin.pause();

  assert.equal(admin.startAuction().ok, true);                         // new run
  const faker = state.players[0], co = state.players[2];
  assert.equal(faker.status, PLAYER_STATUS.SOLD);                      // teams kept (pre-filled tests)
  assert.equal(faker.captainId, A.id);
  assert.equal(faker.soldSeq, 0);                                      // ...as pre-assigned, not a sale of this run
  assert.equal(payload.buildBoardState().stage.lastSale, null);
  assert.equal(co.status, PLAYER_STATUS.SOLD);
  assert.equal(A.brokeSeq, 1);                                         // still broke: re-stamped from scratch
  assert.equal(state.settings.paused, null);
  assert.deepEqual(state.bidLog.bids, []);
  assert.equal(state.clocks.lastSold, null);
  assert.equal(state.settings.status, STATUS.OPENING);
  assert.equal(turn.currentTurnCaptain().name, 'B');                // A (kept team) is broke: skipped
});

test('broke order before the fill-up round: admin can reorder the projected stack', () => {
  setup({ settings: { teamBudget: 10, teamSlots: 3, smallBlind: 1 },
    captains: [{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }],
    players: [{ name: 'p1' }, { name: 'p2' }, { name: 'p3' }, { name: 'p4' }, { name: 'p5' }] });
  const [A, B, C, D] = state.captains;
  const names = () => fillup.currentOrder().map((c) => c.name);
  A.brokeSeq = 1; B.brokeSeq = 2; C.brokeSeq = 2;                // A first, then B + C together
  for (const c of [A, B, C]) state.players.push({ id: 100 + c.id, name: 'x' + c.id, role: '', status: PLAYER_STATUS.SOLD, captainId: c.id, price: 10 });
  const before = names();
  assert.deepEqual(before.slice(2), ['A']);                      // went broke first → picks last
  assert.equal(admin.moveFillUp(A.id, 'up').ok, true);           // A up one
  const after = names();
  assert.equal(after[1], 'A');
  assert.equal(after[2], before[1]);
  assert.equal(admin.moveFillUp(after[0] === 'B' ? B.id : C.id, 'up').ok, true);   // top can't go higher: no-op
  assert.deepEqual(names(), after);
  assert.equal(admin.moveFillUp(D.id, 'up').ok, false);          // D isn't broke: not in the stack
  // D goes broke later: lands on top, the manual order below stays
  state.players.push({ id: 200, name: 'xD', role: '', status: PLAYER_STATUS.SOLD, captainId: D.id, price: 10 });
  team.updateBrokeState();
  assert.deepEqual(names(), ['D', ...after]);
});

test('admin assign: joining a team is a draft (bottom slot); editing on the same team keeps the slot', () => {
  setup({ settings: { teamBudget: 100, teamSlots: 3, smallBlind: 1 },
    captains: [{ name: 'A' }, { name: 'B' }], players: [{ name: 'p1' }, { name: 'p2' }, { name: 'p3' }, { name: 'p4' }] });
  const [A, B] = state.captains;
  const roster = (c) => require('../server/state').draftedPlayers(c.id).map((p) => p.name);
  admin.assignPlayerToTeam(1, A.id, 5); admin.assignPlayerToTeam(2, A.id, 5);   // A: p1, p2
  admin.assignPlayerToTeam(3, B.id, 5); admin.assignPlayerToTeam(4, B.id, 5);   // B: p3, p4
  assert.equal(admin.assignPlayerToTeam(1, A.id, 9).ok, true);   // price edit on the same team
  assert.deepEqual(roster(A), ['p1', 'p2']);                     // slot kept
  assert.equal(admin.assignPlayerToTeam(1, B.id, 9).ok, true);   // moved to B: a draft
  assert.deepEqual(roster(B), ['p3', 'p4', 'p1']);               // bottom of B, not by its old number
  assert.deepEqual(roster(A), ['p2']);
});

// ---------- audit log ----------

test('audit log: nothing before Start; a file per Start with a header; actions and what follows from them', () => {
  const log = require('../server/auditLog');
  const timers = require('../server/timers');
  log.clearAll();
  setup({ settings: { teamBudget: 20, teamSlots: 2, smallBlind: 1, openingTimeout: 30, sellMode: SELL_MODE.MANUAL, boardTitle: 'Test Draft' },
    captains: [{ name: 'A', price: 5 }, { name: 'B', price: 3 }], players: [{ name: 'Faker' }, { name: 'Caps' }, { name: 'Zeus' }] });
  const [A, B] = state.captains;
  // the same hooks the routes use
  const asAdmin = (path, body, fn) => { const b = log.snapshot(true); const r = fn(); if (r.ok) log.adminAction(path, body, b); return r; };
  const asCaptain = (kind, cap, body, fn) => { const b = log.snapshot(); const r = fn(); if (r.ok) log.captainAction(kind, cap, body, b); return r; };

  asAdmin('settings', {}, () => admin.updateSettings({ autoWindow: 15 }));   // setup: not logged
  assert.equal(log.listFiles().length, 0);

  asAdmin('start', {}, () => admin.startAuction());
  asCaptain('opening', A, { player: 'Faker', amount: 5 }, () => bids.placeOpeningBid(A, 'Faker', 5));
  asCaptain('bid', B, { amount: 8 }, () => bids.placeBid(B, 8));
  asAdmin('pause', {}, () => admin.pause());
  asAdmin('settings', {}, () => admin.updateSettings({ openingTimeout: 40 }));
  asAdmin('resume', {}, () => admin.resume());
  state.clocks.lastBidTime = 0;                                   // skip the sell cooldown
  asAdmin('sold', {}, () => admin.sold());                         // Faker → B, B's turn
  state.clocks.openingDeadline = Date.now() - 1;                   // B lets the turn run out
  timers.tick();
  asAdmin('roster/assign', {}, () => admin.assignPlayerToTeam(1, B.id, 9));   // the admin's Team/price edit

  const files = log.listFiles();
  assert.equal(files.length, 1);
  const text = log.fileText(files[0].id).text;
  assert.match(text, /^=== Test Draft — auction log ===\nStarted \d{4}-\d\d-\d\d \d\d:\d\d:\d\d \(German time\) by admin/);
  assert.match(text, /Teams \(2, in turn order\):\n   1\. A  captain \$5\n   2\. B  captain \$3/);
  const body = text.split('\n').filter((l) => /^\d\d:\d\d:\d\d  /.test(l)).map((l) => l.slice(10));
  assert.deepEqual(body, [
    'TURN       A to open (30s)',
    'OPENING    A opens Faker at $5',
    'BID        B $8 on Faker',
    'ADMIN      paused (bidding on Faker)',
    'ADMIN      setting opening turn (s): 30 → 40',
    'ADMIN      resumed',
    'SOLD       Faker → B for $8 (sold by admin)',
    'TURN       B to open (40s)',
    'TIMEOUT    B let the opening turn run out → skipped',
    'TURN       A to open (40s)',
    'ADMIN      player Faker: price $8 → $9',
  ]);

  asAdmin('start', {}, () => admin.startAuction());                // a second run: a second file, the first kept
  assert.equal(log.listFiles().length, 2);
  log.clearAll();
  assert.equal(log.listFiles().length, 0);
  asAdmin('pause', {}, () => admin.pause());                       // no open file: not logged anywhere
  assert.equal(log.listFiles().length, 0);
});

// ---------- full simulated auction ----------

test('full simulated auction: Start → bidding wars, skips, a timeout, auto + admin sales, two broke teams → fill-up → Finished', () => {
  const log = require('../server/auditLog');
  const timers = require('../server/timers');
  log.clearAll();
  setup({
    settings: { teamBudget: 30, teamSlots: 3, openingTimeout: 30, autoWindow: 20, sellMode: SELL_MODE.AUTO,
      turnOrder: TURN_ORDER.WATERFALL, boardTitle: 'Sim Draft' },
    captains: [{ name: 'A', price: 5 }, { name: 'B', price: 5 }, { name: 'C', price: 10 }, { name: 'D', price: 0 }],
    players: ['Master1', 'Master2', 'Master3', 'Gold1', 'Gold2', 'Gold3', 'Gold4',
      'Silver1', 'Silver2', 'Silver3', 'Silver4', 'Silver5'].map((name) => ({ name })),
  });
  admin.setTiers([{ name: 'Master', minBid: 10 }, { name: 'Gold', minBid: 5 }, { name: 'Silver', minBid: 1 }]);
  for (const p of state.players) p.tierId = state.settings.tiers.find((t) => p.name.startsWith(t.name)).id;
  const [A, B, C, D] = state.captains;

  // the same hooks the routes use, so the audit log fills up like in a real run
  const asAdmin = (path, fn) => { const b = log.snapshot(true); const r = fn(); if (r.ok) log.adminAction(path, {}, b); return r; };
  const asCaptain = (kind, cap, body, fn) => { const b = log.snapshot(); const r = fn(); if (r.ok) log.captainAction(kind, cap, body, b); return r; };
  const open = (cap, player, amount) => asCaptain('opening', cap, { player, amount }, () => bids.placeOpeningBid(cap, player, amount));
  const bid = (cap, amount) => asCaptain('bid', cap, { amount }, () => bids.placeBid(cap, amount));
  const clockRunsOut = () => { state.clocks.lastBidTime = 1; timers.tick(); };            // AUTO sell window over
  const turnRunsOut = () => { state.clocks.openingDeadline = Date.now() - 1; timers.tick(); };
  const turnIs = (cap) => { assert.equal(state.settings.status, STATUS.OPENING); assert.equal(turn.currentTurnCaptain().id, cap.id); };
  const owner = (name) => state.players.find((p) => p.name === name);
  const left = (cap) => team.captainMaxBid(cap);
  const soldTo = (name, cap, price) => { const p = owner(name); assert.equal(p.status, PLAYER_STATUS.SOLD); assert.equal(p.captainId, cap.id); assert.equal(p.price, price); };

  assert.equal(asAdmin('start', () => admin.startAuction()).ok, true);
  turnIs(A);
  assert.deepEqual([A, B, C, D].map(left), [25, 25, 20, 30]);          // budget − captain price

  // 1. A bidding war on Master1; C can't keep up; the AUTO clock sells it
  assert.match(open(A, 'Master1', 9).error, /at least \$10 \(Master\)/);
  assert.equal(open(A, 'Master1', 10).ok, true);
  assert.equal(bid(B, 15).ok, true);
  assert.equal(bid(D, 20).ok, true);
  assert.match(bid(C, 21).error, /Exceeds your budget of \$20/);
  assert.match(bid(B, 20).error, /higher than \$20/);
  assert.equal(bid(A, 22).ok, true);
  assert.deepEqual(state.bidLog.bids.map((x) => x.bid), [10, 15, 20, 22]);
  clockRunsOut();
  soldTo('Master1', A, 22);
  turnIs(B);

  // 2. B skips, C lets the opening turn run out
  assert.match(bids.skipTurn(A).error, /not your turn/);
  assert.equal(asCaptain('skip', B, {}, () => bids.skipTurn(B)).ok, true);
  turnIs(C);
  turnRunsOut();
  turnIs(D);

  // 3. D's $25 can't be beaten by anyone (B has exactly $25) → sold on the spot, no clock
  assert.equal(open(D, 'Master2', 10).ok, true);
  assert.equal(bid(B, 12).ok, true);
  assert.equal(bid(D, 25).ok, true);
  soldTo('Master2', D, 25);
  turnIs(A);

  // 4. A goes all-in with the last $3 → A is broke (2 of 3 slots, $0 left)
  assert.equal(open(A, 'Silver1', 3).ok, true);
  clockRunsOut();
  soldTo('Silver1', A, 3);
  assert.equal(team.isCaptainBroke(A), true);
  turnIs(B);

  // 5. B outbids C on the last Master, uncontestable at $21
  assert.equal(open(B, 'Master3', 10).ok, true);
  assert.equal(bid(C, 20).ok, true);
  assert.equal(bid(B, 21).ok, true);
  soldTo('Master3', B, 21);
  turnIs(C);                                                            // A is broke: skipped in the rotation

  // 6. a small fight over Silver2, sold by the admin
  assert.equal(open(C, 'Silver2', 1).ok, true);
  assert.equal(bid(D, 2).ok, true);
  assert.equal(bid(C, 3).ok, true);
  assert.match(bid(A, 4).error, /broke/);
  state.clocks.lastBidTime = 0;                                         // skip the post-bid cooldown
  assert.equal(asAdmin('sold', () => admin.sold()).ok, true);
  soldTo('Silver2', C, 3);
  turnIs(D);

  // 7. D spends the last $5 → D is broke too
  assert.equal(open(D, 'Gold1', 5).ok, true);
  clockRunsOut();
  soldTo('Gold1', D, 5);
  assert.equal(team.isCaptainBroke(D), true);
  turnIs(B);                                                            // A broke → B

  // 8. B is outbid by C
  assert.equal(open(B, 'Silver3', 4).ok, true);
  assert.equal(bid(C, 5).ok, true);                                     // B ($4) can't answer → sold now
  soldTo('Silver3', C, 5);
  turnIs(C);

  // 9. C's Gold opening can't be beaten (B has $4) → sold on the spot; C is full
  assert.equal(open(C, 'Gold2', 5).ok, true);
  soldTo('Gold2', C, 5);
  assert.equal(team.isCaptainFull(C), true);
  turnIs(B);                                                            // D + A broke → B

  // 10. nobody else can bid any more: B's openings sell straight away, B opens twice in a row
  assert.equal(open(B, 'Silver4', 1).ok, true);
  soldTo('Silver4', B, 1);
  turnIs(B);
  assert.equal(open(B, 'Silver5', 3).ok, true);
  soldTo('Silver5', B, 3);
  assert.equal(team.isCaptainFull(B), true);

  // 11. only broke teams left → fill-up round; D went broke later, so D picks first, from Gold
  assert.equal(state.settings.status, STATUS.FILLUP);
  assert.deepEqual(state.settings.fillOrder, [D.id, A.id]);
  const gold = state.settings.tiers.find((t) => t.name === 'Gold').id;
  assert.equal(state.settings.fillQuota[gold], 2);                      // 2 open slots, no base-tier players left
  assert.equal(bids.fillPick(A, 'Gold3').ok, false);                    // not A's pick yet
  assert.equal(asCaptain('fill-pick', D, { player: 'Gold3' }, () => bids.fillPick(D, 'Gold3')).ok, true);
  assert.equal(asCaptain('fill-pick', A, { player: 'Gold4' }, () => bids.fillPick(A, 'Gold4')).ok, true);
  soldTo('Gold3', D, 0);
  soldTo('Gold4', A, 0);

  // every team full → the end trading window; closed without trades → finished
  assert.equal(state.settings.status, STATUS.TRADING);
  assert.equal(asAdmin('trade/close', () => admin.closeTrading()).ok, true);
  // Finished: every team full, budgets add up, the pool is empty
  assert.equal(state.settings.status, STATUS.FINISHED);
  for (const cap of [A, B, C, D]) assert.equal(team.isCaptainFull(cap), true);
  assert.deepEqual([A, B, C, D].map(team.remainingBudget), [0, 0, 7, 0]);    // C kept $7
  assert.deepEqual([A, B, C, D].map(left), [0, 0, 0, 0]);                 // full teams can't bid
  assert.equal(state.players.filter((p) => p.status === PLAYER_STATUS.OPEN).length, 0);

  // the audit log tells the whole story, in order
  const text = log.fileText(log.listFiles()[0].id).text;
  const body = text.split('\n').filter((l) => /^\d\d:\d\d:\d\d  /.test(l)).map((l) => l.slice(10));
  assert.deepEqual(body, [
    'TURN       A to open (30s)',
    'OPENING    A opens Master1 (Master) at $10',
    'BID        B $15 on Master1',
    'BID        D $20 on Master1',
    'BID        A $22 on Master1',
    'SOLD       Master1 → A for $22 (auto-sell, no new bid for 20s)',
    'TURN       B to open (30s)',
    'SKIP       B skipped their turn',
    'TURN       C to open (30s)',
    'TIMEOUT    C let the opening turn run out → skipped',
    'TURN       D to open (30s)',
    'OPENING    D opens Master2 (Master) at $10',
    'BID        B $12 on Master2',
    'BID        D $25 on Master2',
    'SOLD       Master2 → D for $25 (nobody can outbid)',
    'TURN       A to open (30s)',
    'OPENING    A opens Silver1 (Silver) at $3',
    'SOLD       Silver1 → A for $3 (auto-sell, no new bid for 20s)',
    'BROKE      A is broke ($0 left, cheapest player $1)',
    'TURN       B to open (30s)',
    'OPENING    B opens Master3 (Master) at $10',
    'BID        C $20 on Master3',
    'BID        B $21 on Master3',
    'SOLD       Master3 → B for $21 (nobody can outbid)',
    'TURN       C to open (30s)',
    'OPENING    C opens Silver2 (Silver) at $1',
    'BID        D $2 on Silver2',
    'BID        C $3 on Silver2',
    'SOLD       Silver2 → C for $3 (sold by admin)',
    'TURN       D to open (30s)',
    'OPENING    D opens Gold1 (Gold) at $5',
    'SOLD       Gold1 → D for $5 (auto-sell, no new bid for 20s)',
    'BROKE      D is broke ($0 left, cheapest player $1)',
    'TURN       B to open (30s)',
    'OPENING    B opens Silver3 (Silver) at $4',
    'BID        C $5 on Silver3',
    'SOLD       Silver3 → C for $5 (nobody can outbid)',
    'TURN       C to open (30s)',
    'OPENING    C opens Gold2 (Gold) at $5',
    'SOLD       Gold2 → C for $5 (nobody can outbid)',
    "FULL       C's team is full",
    'TURN       B to open (30s)',
    'OPENING    B opens Silver4 (Silver) at $1',
    'SOLD       Silver4 → B for $1 (nobody can outbid)',
    'OPENING    B opens Silver5 (Silver) at $3',
    'SOLD       Silver5 → B for $3 (nobody can outbid)',
    "FULL       B's team is full",
    'FILL-UP    round started · order: D, A',
    'FILL-UP    D picks next (1 open slot)',
    'PICK       D picks Gold3 (fill-up, $0)',
    "FULL       D's team is full",
    'FILL-UP    A picks next (1 open slot)',
    'PICK       A picks Gold4 (fill-up, $0)',
    "FULL       A's team is full",
    'TRADING    end trading window opened (all teams are full)',
    'ADMIN      closed the end trading window (0 trades)',
    'FINISHED   end trading window closed',
  ]);
  log.clearAll();
});

// ---------- trading windows (#2 / #12) ----------

const trade = require('../server/logic/trade');

/** A, B, C (budget 50, 3 slots). A: Faker $25, Bin $5 · B: Chovy $20 · C: Zeus $10 (co-captain), Kiin $12. */
function tradeSetup(settings = {}) {
  setup({
    settings: { teamBudget: 50, teamSlots: 3, smallBlind: 1, openingTimeout: 30, sellMode: SELL_MODE.MANUAL, ...settings },
    captains: [{ name: 'A' }, { name: 'B' }, { name: 'C' }],
    players: [
      { name: 'Faker', status: PLAYER_STATUS.SOLD, captainId: 1, price: 25 },
      { name: 'Bin', status: PLAYER_STATUS.SOLD, captainId: 1, price: 5 },
      { name: 'Chovy', status: PLAYER_STATUS.SOLD, captainId: 2, price: 20 },
      { name: 'Zeus', status: PLAYER_STATUS.SOLD, captainId: 3, price: 10 },
      { name: 'Kiin', status: PLAYER_STATUS.SOLD, captainId: 3, price: 12 },
      { name: 'P1' }, { name: 'P2' }, { name: 'P3' }, { name: 'P4' },
    ],
  });
  state.players.find((p) => p.name === 'Zeus').coCaptain = true;
  state.players.forEach((p, i) => { if (p.status === PLAYER_STATUS.SOLD) p.soldSeq = i + 1; });
  const pid = (name) => state.players.find((p) => p.name === name).id;
  const T = (a, aNames, b, bNames) => ({ a: { captainId: a.id, playerIds: aNames.map(pid) }, b: { captainId: b.id, playerIds: bNames.map(pid) } });
  return { caps: state.captains, pid, T, owner: (n) => state.players.find((p) => p.name === n) };
}

test('trading: the middle window opens after the sale that brings the empty slots down to the threshold, once per run', () => {
  const { caps: [A, B, C] } = tradeSetup({ tradeThreshold: 3 });
  assert.equal(trade.emptySlots(), 4);                                  // A 1, B 2, C 1
  assert.equal(admin.startAuction().ok, true);
  assert.equal(turn.currentTurnCaptain().id, A.id);
  assert.equal(bids.placeOpeningBid(A, 'P1', 1).ok, true);
  assert.equal(sell.finalizeSaleAndAdvance().ok, true);                 // A full → 3 empty slots
  assert.equal(state.settings.status, STATUS.TRADING);
  assert.equal(state.settings.trading.window, 'MIDDLE');
  assert.equal(state.clocks.openingDeadline, 0);                        // no clock while trading
  assert.equal(bids.placeOpeningBid(B, 'P2', 1).ok, false);             // nobody opens during the window
  assert.equal(admin.pause().ok, false);                                // nothing to pause

  assert.equal(admin.closeTrading().ok, true);                          // no trades: just continue
  assert.equal(state.settings.status, STATUS.OPENING);
  assert.equal(turn.currentTurnCaptain().id, B.id);                     // the captain after A
  assert.equal(state.settings.middleTradeDone, true);
  assert.equal(bids.placeOpeningBid(B, 'P2', 1).ok, true);
  assert.equal(sell.finalizeSaleAndAdvance().ok, true);                 // 2 empty: no second window
  assert.equal(state.settings.status, STATUS.OPENING);

  assert.equal(admin.startAuction().ok, true);                          // a new run forgets the flag
  assert.equal(state.settings.middleTradeDone, false);
  assert.equal(admin.updateSettings({ tradeThreshold: '' }).ok, true);  // empty = no middle window
  assert.equal(state.settings.tradeThreshold, null);
  void C;
});

test('trading: middle-window rules — two teams, ≥1 player each, no co-captains, one trade per player, no overfill, no negative budget', () => {
  const { caps: [A, B, C], T } = tradeSetup();
  assert.equal(admin.addTrade(T(A, ['Faker'], B, ['Chovy'])).ok, false);   // no window open
  admin.startAuction();
  assert.equal(admin.openTrading().ok, true);                          // by hand, during A's opening turn
  assert.equal(state.settings.trading.window, 'MIDDLE');
  assert.match(admin.addTrade(T(A, ['Faker'], A, ['Bin'])).error, /two different teams/);
  assert.match(admin.addTrade(T(A, ['Faker'], B, [])).error, /B has to give at least one player/);
  assert.match(admin.addTrade(T(A, ['Faker'], C, ['Zeus'])).error, /co-captain/);
  assert.match(admin.addTrade(T(A, ['Chovy'], B, ['Faker'])).error, /isn't on A's team/);
  // B (2 empty slots) takes two players for one: fine; A then has 2 players
  assert.equal(admin.addTrade(T(A, ['Faker', 'Bin'], B, ['Chovy'])).ok, true);
  assert.match(admin.addTrade(T(A, ['Faker'], C, ['Kiin'])).error, /already in another trade/);
  // Chovy is in trade 1 already: the new trade is the one refused (trade 1 stays fine)
  assert.match(admin.addTrade(T(B, ['Chovy'], C, ['Kiin'])).error, /Chovy is already in another trade/);
  assert.deepEqual(payload.buildAdminState().trades.pending[0].errors, []);
  // C with a full team can't take two for one: over 3 slots
  admin.assignPlayerToTeam(state.players.find((p) => p.name === 'P1').id, C.id, 1);
  admin.deleteTrade(state.settings.trades[0].id);
  assert.match(admin.addTrade(T(A, ['Faker', 'Bin'], C, ['Kiin'])).error, /C's team would have more than 3 players/);
  state.settings.teamBudget = 32;                                         // left: A $2 · B $12 · C $9
  assert.match(admin.addTrade(T(A, ['Bin'], C, ['Kiin'])).error, /A would end at −\$5\. Not allowed in the middle window/);
  // the team receiving more value pays: C would take Faker ($25) for Kiin ($12) and end at −$4
  assert.match(admin.addTrade(T(A, ['Faker'], C, ['Kiin'])).error, /C would end at −\$4/);
  assert.equal(admin.addTrade(T(A, ['Faker'], B, ['Chovy'])).ok, true);   // B pays A $5: both end at $7
  assert.deepEqual(payload.buildAdminState().trades.pending.map((t) => [t.pays, t.aLeft, t.bLeft]), [[{ from: 'B', to: 'A', amount: 5 }, 7, 7]]);
});

test('trading: closing applies trades in order — prices travel, the difference is the payment, traded players join the bottom', () => {
  const { caps: [A, B, C], T, owner, pid } = tradeSetup();
  admin.startAuction();
  admin.openTrading();
  assert.equal(admin.addTrade(T(A, ['Faker'], B, ['Chovy'])).ok, true);   // B pays A $5
  const before = [A, B, C].map(team.remainingBudget);
  assert.deepEqual(before, [20, 30, 28]);
  const st = payload.buildAdminState().trades;
  assert.equal(st.window, 'MIDDLE');
  assert.deepEqual(st.pending[0].pays, { from: 'B', to: 'A', amount: 5 });
  assert.deepEqual([st.pending[0].aLeft, st.pending[0].bLeft], [25, 25]);
  // chained: B's budget after trade 1 decides trade 2 (Faker is busy; Kiin from C for Chovy… Chovy is busy too)
  assert.equal(admin.addTrade(T(A, ['Bin'], C, ['Kiin'])).ok, true);      // C pays nothing extra: A pays C $7

  assert.equal(admin.closeTrading().ok, true);
  assert.equal(owner('Faker').captainId, B.id);
  assert.equal(owner('Faker').price, 25);                                // keeps their price
  assert.equal(owner('Chovy').captainId, A.id);
  assert.equal(owner('Kiin').captainId, A.id);
  assert.equal(owner('Bin').captainId, C.id);
  assert.deepEqual([A, B, C].map(team.remainingBudget), [18, 25, 35]);   // A +5 −7, B −5, C +7
  assert.deepEqual(require('../server/state').draftedPlayers(A.id).map((p) => p.name), ['Chovy', 'Kiin']);
  assert.equal(state.settings.trades.every((t) => t.status === 'applied'), true);
  const marks = trade.tradedMarks();
  assert.deepEqual(marks[pid('Faker')], [{ from: 'A', window: 'MIDDLE' }]);
  assert.deepEqual(marks[pid('Chovy')], [{ from: 'B', window: 'MIDDLE' }]);
  assert.equal(state.clocks.lastTrades.trades.length, 2);                // the board reveal
  assert.equal(state.clocks.lastTrades.trades[0].a.left, 25);
  // the next turn's clock waits for the reveal (2 trades × 5s)
  assert.equal(state.settings.status, STATUS.OPENING);
  assert.ok(state.clocks.openingDeadline - Date.now() > 30 * 1000 + 9 * 1000);
  // the mark is permanent: a move by hand or Unassign + Assign keeps it; only Start auction clears it
  admin.assignPlayerToTeam(pid('Faker'), C.id, 25);
  assert.deepEqual(trade.tradedMarks()[pid('Faker')], [{ from: 'A', window: 'MIDDLE' }]);
  admin.removePlayerFromTeam(pid('Faker'));
  admin.assignPlayerToTeam(pid('Faker'), A.id, 25);
  assert.deepEqual(trade.tradedMarks()[pid('Faker')], [{ from: 'A', window: 'MIDDLE' }]);
  admin.startAuction();
  assert.deepEqual(trade.tradedMarks(), {});
});

test('trading: the end window needs equal counts, warns below $0, and finishes on close; close is refused if a trade broke', () => {
  const { caps: [A, B, C], T, owner, pid } = tradeSetup();
  admin.startAuction();
  admin.finish();
  assert.equal(admin.openTrading().ok, true);                          // once finished: the end window
  assert.equal(state.settings.trading.window, 'END');
  assert.match(admin.addTrade(T(A, ['Faker', 'Bin'], B, ['Chovy'])).error, /same number of players/);
  state.settings.teamBudget = 32;                                         // left: A $2 · B $12 · C $10
  const r = admin.addTrade(T(A, ['Bin'], C, ['Kiin']));                   // A would end at −$5: only a warning
  assert.equal(r.ok, true);
  const pend = payload.buildAdminState().trades.pending[0];
  assert.deepEqual(pend.warnings, ['A would end at −$5.']);
  assert.equal(pend.pays, null);                                          // no money in the end window
  // an admin roster edit during the window breaks the trade: Close is refused until it's fixed
  admin.removePlayerFromTeam(pid('Kiin'));
  assert.match(admin.closeTrading().error, /Kiin isn't on C's team/);
  assert.equal(state.settings.status, STATUS.TRADING);
  admin.assignPlayerToTeam(pid('Kiin'), C.id, 12);
  assert.equal(admin.closeTrading().ok, true);
  assert.equal(state.settings.status, STATUS.FINISHED);
  assert.equal(owner('Kiin').captainId, A.id);
  assert.equal(state.settings.teamBudget - team.spentByCaptain(A), -5);
  void B;
});

test('trading: Open is only between lots; Set Finished during a window can be undone; Start clears the trades', () => {
  const { caps: [A, B], T } = tradeSetup();
  admin.startAuction();
  assert.equal(bids.placeOpeningBid(A, 'P1', 1).ok, true);
  assert.match(admin.openTrading().error, /between lots/);               // a player is on the block
  sell.finalizeSaleAndAdvance();
  assert.equal(admin.openTrading().ok, true);
  assert.equal(admin.addTrade(T(A, ['Bin'], B, ['Chovy'])).ok, true);
  assert.match(admin.emptyTeams().error, /trading window/);
  assert.equal(admin.finish().ok, true);
  assert.equal(admin.resume().ok, true);                                 // back into the window
  assert.equal(state.settings.status, STATUS.TRADING);
  assert.equal(trade.pendingTrades().length, 1);
  assert.equal(admin.startAuction().ok, true);
  assert.deepEqual(state.settings.trades, []);
  assert.equal(state.settings.trading, null);
});

test('trading: the audit log records the window, every trade entered / deleted, and what closing applied', () => {
  const log = require('../server/auditLog');
  log.clearAll();
  const { caps: [A, B, C], T } = tradeSetup({ tradeThreshold: 3 });
  const asAdmin = (path, body, fn) => { const b = log.snapshot(true); const r = fn(); if (r.ok) log.adminAction(path, body, b); return r; };
  asAdmin('start', {}, () => admin.startAuction());
  bids.placeOpeningBid(A, 'P1', 1);
  asAdmin('sold', {}, () => sell.finalizeSaleAndAdvance());             // → middle window (skips the sell cooldown)
  asAdmin('trade/add', {}, () => admin.addTrade(T(A, ['Faker'], B, ['Chovy'])));
  asAdmin('trade/add', {}, () => admin.addTrade(T(A, ['Bin'], C, ['Kiin'])));
  const id = state.settings.trades[1].id;
  asAdmin('trade/delete', { id }, () => admin.deleteTrade(id));
  asAdmin('trade/close', {}, () => admin.closeTrading());
  const text = log.fileText(log.listFiles()[0].id).text;
  const body = text.split('\n').filter((l) => /^\d\d:\d\d:\d\d  /.test(l)).map((l) => l.slice(10));
  assert.deepEqual(body, [
    'TURN       A to open (30s)',
    'SOLD       P1 → A for $1 (sold by admin)',
    "FULL       A's team is full",
    'TRADING    middle trading window opened (3 empty slots left, threshold 3)',
    'ADMIN      entered trade #1 (middle window): A gives Faker ($25) ⇄ B gives Chovy ($20) · B pays A $5',
    'ADMIN      entered trade #2 (middle window): A gives Bin ($5) ⇄ C gives Kiin ($12) · A pays C $7',
    'ADMIN      deleted trade #2: A gives Bin ($5) ⇄ C gives Kiin ($12)',
    'ADMIN      closed the middle trading window (1 trade)',
    'TRADE      #1 A gives Faker ($25) ⇄ B gives Chovy ($20) · B pays A $5 → budgets A $24, B $25',
    'TURN       B to open (30s)',
  ]);
  log.clearAll();
});

test('trading payloads: captains see the pending trades, the board gets the reveal and the ⇄ marks', () => {
  const { caps: [A, B], T } = tradeSetup({ tradeMessageSeconds: 5 });
  admin.startAuction();
  admin.openTrading();
  admin.addTrade(T(A, ['Faker'], B, ['Chovy']));
  const cs = payload.buildCaptainState(state.captains[2]);           // C, not in the trade: still sees it
  assert.equal(cs.phase, STATUS.TRADING);
  assert.equal(cs.trades.window, 'MIDDLE');
  assert.deepEqual(cs.trades.pending.map((t) => [t.a.name, t.b.name, t.pays]), [['A', 'B', { from: 'B', to: 'A', amount: 5 }]]);
  assert.equal(cs.trades.busy, undefined);                             // admin-only fields stay off the captain page
  assert.equal(payload.buildBoardState().tradeReveal, null);           // nothing public before the close

  admin.closeTrading();
  const bs = payload.buildBoardState();
  const r = bs.tradeReveal;
  assert.equal(r.index, 0);
  assert.equal(r.count, 1);
  assert.deepEqual([r.a.captain, r.a.players.map((p) => p.name), r.a.left], ['A', ['Faker'], 25]);
  assert.deepEqual(r.pays, { from: 'B', to: 'A', amount: 5 });
  assert.deepEqual(r.moves, [{ index: 0, to: { B: ['Faker'], A: ['Chovy'] } }]);
  const slot = (cap, name) => bs.teams.find((t) => t.captain === cap).players.find((p) => p.name === name);
  assert.deepEqual(slot('B', 'Faker').traded, [{ from: 'A', window: 'MIDDLE' }]);
  assert.equal(slot('A', 'Bin').traded, null);
  state.settings.showBudgetOnBoard = false;                            // budgets off: the reveal hides them too
  assert.equal(payload.buildBoardState().tradeReveal.a.left, null);
  state.clocks.lastTrades.at -= 6000;                                  // 5s per trade: over
  assert.equal(payload.buildBoardState().tradeReveal, null);
});

test('board: "trading window in N sales" counts down to the middle window, only while it is still to come', () => {
  const { caps: [A] } = tradeSetup({ tradeThreshold: 1 });               // 4 empty slots
  assert.equal(payload.buildBoardState().stage.tradeIn, null);           // not started yet
  admin.startAuction();
  assert.equal(payload.buildBoardState().stage.tradeIn, 3);
  bids.placeOpeningBid(A, 'P1', 1);
  assert.equal(payload.buildBoardState().stage.tradeIn, 3);              // bidding: same lot
  sell.finalizeSaleAndAdvance();
  assert.equal(payload.buildBoardState().stage.tradeIn, 2);
  admin.pause();
  assert.equal(payload.buildBoardState().stage.tradeIn, 2);              // paused in the auction phase: still shown
  admin.resume();
  admin.updateSettings({ tradeThreshold: 5 });                           // already below: the next sale opens it
  assert.equal(payload.buildBoardState().stage.tradeIn, 1);
  admin.updateSettings({ middleTradeDone: true });                       // the flag: it happened this run
  assert.equal(payload.buildBoardState().stage.tradeIn, null);
  admin.updateSettings({ middleTradeDone: false, tradeThreshold: '' });  // no threshold: no middle window
  assert.equal(payload.buildBoardState().stage.tradeIn, null);
});

test('team export string: "Team <team name>:" when the team has a name, else its number; discord names only', () => {
  setup({
    settings: { teamSlots: 2 },
    captains: [{ name: 'A' }, { name: 'B' }],
    players: [{ name: 'Faker', status: PLAYER_STATUS.SOLD, captainId: 1, price: 5 }, { name: 'Zeus', status: PLAYER_STATUS.SOLD, captainId: 2, price: 5 }],
  });
  state.captains[0].discord = 'cap_a'; state.captains[0].teamName = 'Heimer Spy';
  state.captains[1].discord = 'cap_b';
  state.players[0].discord = 'faker_dc';                                  // Zeus has no discord name: skipped
  assert.equal(payload.buildAdminState().teamString, 'Team Heimer Spy: cap_a, faker_dc | Team 2: cap_b');
});

test('team names cannot contain the export string separators (comma, |); a refused edit changes nothing', () => {
  setup({ captains: [{ name: 'A' }] });
  assert.match(admin.addCaptain({ name: 'B', teamName: 'Red, Blue' }).error, /cannot contain a comma/);
  assert.match(admin.addCaptain({ name: 'B', teamName: 'Red|Blue' }).error, /cannot contain a comma or "\|"/);
  assert.equal(state.captains.length, 1);
  const r = admin.updateCaptain(1, { name: 'Renamed', teamName: 'A, B' });
  assert.equal(r.ok, false);
  assert.equal(state.captains[0].name, 'A');                              // nothing changed
  assert.equal(admin.updateCaptain(1, { teamName: 'Heimer Spy' }).ok, true);
});
