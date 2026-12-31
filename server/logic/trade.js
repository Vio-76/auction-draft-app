/**
 * Trading windows (issues #2 / #12). Two per auction run:
 *   MIDDLE — opens after a sale once the empty team slots left (all teams together) are down to
 *            settings.tradeThreshold or fewer (null = no middle window), at most once per run
 *            (settings.middleTradeDone; the admin can edit the flag and open / close by hand).
 *            Only trades of equal value: a player keeps their price, so the price difference IS the
 *            money one team pays the other (budgets are computed from the prices). No team may end
 *            below $0 (broke is fine).
 *   END    — opens where the auction would finish (every team done). Equal player counts; no money
 *            changes hands and unequal values are fine, but budgets still follow the prices: a team
 *            below $0 is only a warning, to be discussed while the window is open.
 * Both: exactly two teams, at least one player from each, no co-captains, a player in at most one
 * trade per window, no team over its slots.
 *
 * The admin enters the trades (negotiated in VC); they stay pending (shown to captains) until the
 * admin closes the window, which applies them in order. State in settings (persisted):
 *   trading            null | { window } while status is TRADING
 *   trades             [{ id, window, a:{captainId, playerIds}, b:{…}, status:'pending'|'applied',
 *                        appliedAt?, snap? }]   (applied ones keep a snapshot for history + marks)
 *   tradeThreshold     N or null
 *   middleTradeDone    the middle window already happened this run
 * Mutates state only; the caller persists + notifies.
 */

const { state, captainById, playerById, nextSoldSeq } = require('../state');
const { STATUS, PLAYER_STATUS } = require('../config');
const team = require('./team');

const WINDOW = { MIDDLE: 'MIDDLE', END: 'END' };
const WINDOW_LABEL = { MIDDLE: 'middle', END: 'end' };

const err = (error) => ({ ok: false, error });
const money = (n) => (n < 0 ? '−$' + -n : '$' + n);

// ----- reads -----

/** Empty player slots over all teams together (the middle window's trigger). */
function emptySlots() {
  return state.captains.reduce((n, c) => n + Math.max(0, state.settings.teamSlots - team.draftedCount(c)), 0);
}
function inWindow() { return state.settings.status === STATUS.TRADING; }
function currentWindow() { return inWindow() && state.settings.trading ? state.settings.trading.window : null; }
function allTrades() { return Array.isArray(state.settings.trades) ? state.settings.trades : []; }
function pendingTrades() { return allTrades().filter((t) => t.status === 'pending'); }
function appliedTrades() { return allTrades().filter((t) => t.status === 'applied'); }

// ----- checks -----

/** A projection of the rosters: who owns each drafted player and what each team has spent. Starts
 *  from the real rosters; apply() moves a trade's players (prices travel with them). */
function projection() {
  const owner = new Map();
  for (const p of state.players) if (p.status === PLAYER_STATUS.SOLD && p.captainId != null) owner.set(p.id, p.captainId);
  const count = (cid) => { let n = 0; for (const c of owner.values()) if (c === cid) n++; return n; };
  const spent = (cid) => {
    const cap = captainById(cid);
    let s = cap ? cap.price || 0 : 0;
    for (const [pid, c] of owner) if (c === cid) s += (playerById(pid) || {}).price || 0;
    return s;
  };
  const apply = (t) => {
    for (const id of t.a.playerIds) owner.set(id, t.b.captainId);
    for (const id of t.b.playerIds) owner.set(id, t.a.captainId);
  };
  return { owner, count, spent, apply };
}

const sideValue = (ids) => ids.reduce((n, id) => n + ((playerById(id) || {}).price || 0), 0);

/**
 * Checks one trade against the projection (the rosters with the trades before it applied).
 * `others`: the pending trades entered before it (a player may only be in one: the later trade is
 * the one in the wrong). Returns
 * { errors, warnings, aLeft, bLeft, pays } — pays = { from, to, amount } (middle window, amount > 0)
 * or null.
 */
function check(t, window, proj, others) {
  const errors = [], warnings = [];
  const A = captainById(t.a.captainId), B = captainById(t.b.captainId);
  if (!A || !B) { errors.push('Choose two teams.'); return { errors, warnings, aLeft: 0, bLeft: 0, pays: null }; }
  if (A.id === B.id) errors.push('A trade needs two different teams.');
  const sides = [[A, t.a.playerIds], [B, t.b.playerIds]];
  const busy = new Set();
  for (const o of others) for (const id of [...o.a.playerIds, ...o.b.playerIds]) busy.add(id);
  for (const [cap, ids] of sides) {
    if (!ids.length) errors.push(`${cap.name} has to give at least one player.`);
    if (new Set(ids).size !== ids.length) errors.push(`A player is listed twice for ${cap.name}.`);
    for (const id of ids) {
      const p = playerById(id);
      if (!p) { errors.push('Unknown player.'); continue; }
      if (proj.owner.get(id) !== cap.id) errors.push(`${p.name} isn't on ${cap.name}'s team.`);
      if (p.coCaptain) errors.push(`${p.name} is a co-captain and can't be traded.`);
      if (busy.has(id)) errors.push(`${p.name} is already in another trade in this window.`);
    }
  }
  const na = t.a.playerIds.length, nb = t.b.playerIds.length;
  if (window === WINDOW.END && na && nb && na !== nb) errors.push('In the end window both teams trade the same number of players.');
  const slots = state.settings.teamSlots;
  if (proj.count(A.id) - na + nb > slots) errors.push(`${A.name}'s team would have more than ${slots} players.`);
  if (proj.count(B.id) - nb + na > slots) errors.push(`${B.name}'s team would have more than ${slots} players.`);

  const va = sideValue(t.a.playerIds), vb = sideValue(t.b.playerIds);
  const budget = state.settings.teamBudget;
  const aLeft = budget - (proj.spent(A.id) - va + vb);
  const bLeft = budget - (proj.spent(B.id) - vb + va);
  for (const [cap, left] of [[A, aLeft], [B, bLeft]]) {
    if (left >= 0) continue;
    const msg = `${cap.name} would end at ${money(left)}.`;
    if (window === WINDOW.MIDDLE) errors.push(msg + ' Not allowed in the middle window.');
    else warnings.push(msg);
  }
  // Middle window: the team receiving more value pays the difference.
  let pays = null;
  if (window === WINDOW.MIDDLE && va !== vb) pays = vb > va ? { from: A.id, to: B.id, amount: vb - va } : { from: B.id, to: A.id, amount: va - vb };
  return { errors, warnings, aLeft, bLeft, pays };
}

/** Checks every trade of `list` in order, each against the rosters with the valid ones before it
 *  applied. Returns [{ trade, errors, warnings, aLeft, bLeft, pays }]. */
function checkAll(list, window) {
  const proj = projection();
  return list.map((t, i) => {
    const r = check(t, window, proj, list.slice(0, i));
    if (!r.errors.length) proj.apply(t);
    return { trade: t, ...r };
  });
}

/** Every team as it would be after the valid pending trades: { captainId: { left, count } }. */
function projectedTeams(window) {
  const proj = projection();
  const list = pendingTrades();
  list.forEach((t, i) => { if (!check(t, window, proj, list.slice(0, i)).errors.length) proj.apply(t); });
  const out = {};
  for (const c of state.captains) out[c.id] = { left: state.settings.teamBudget - proj.spent(c.id), count: proj.count(c.id) };
  return out;
}

/** Clean input from the admin: { a:{captainId, playerIds}, b:{…} } with numbers. */
function normalize(raw) {
  const side = (s) => ({
    captainId: Number(s && s.captainId) || null,
    playerIds: Array.isArray(s && s.playerIds) ? s.playerIds.map(Number).filter(Number.isFinite) : [],
  });
  return { a: side(raw && raw.a), b: side(raw && raw.b) };
}

// ----- text (audit log, admin) -----

/** "KC gives Faker ($25) ⇄ C9 gives Chovy ($20) · C9 pays KC $5" (names as they are now, or from a snapshot). */
function describe(t, pays) {
  const name = (id) => (captainById(id) || {}).name || '?';
  const players = (ids) => ids.map((id) => { const p = playerById(id); return p ? `${p.name} (${money(p.price || 0)})` : '?'; }).join(', ');
  let s = `${name(t.a.captainId)} gives ${players(t.a.playerIds)} ⇄ ${name(t.b.captainId)} gives ${players(t.b.playerIds)}`;
  if (pays) s += ` · ${name(pays.from)} pays ${name(pays.to)} ${money(pays.amount)}`;
  else if (t.window === WINDOW.MIDDLE) s += ' · even';
  return s;
}

// ----- lifecycle -----

/** Opens a window: status TRADING, the opening clock stopped. Only between lots (nothing on the block). */
function openWindow(window) {
  const s = state.settings;
  s.status = STATUS.TRADING;
  s.trading = { window };
  s.paused = null;
  state.clocks.openingDeadline = 0;
}

/** The board's "Trading window in N sales" (opening scene, under Up next): how many sales until the
 *  middle window opens, or null when none is coming (no threshold, already done this run, or not in
 *  the auction phase). Every sale fills one slot; already at or below the threshold means the next sale
 *  opens it (1). */
function salesUntilMiddle() {
  const s = state.settings;
  if (s.tradeThreshold == null || s.middleTradeDone) return null;
  const phase = s.status === STATUS.CLOSED && s.paused ? s.paused.from : s.status;
  if (phase !== STATUS.OPENING && phase !== STATUS.BIDDING) return null;
  return Math.max(1, emptySlots() - s.tradeThreshold);
}

/** After a sale (sell.finalizeSaleAndAdvance): opens the middle window once the empty slots are down
 *  to the threshold, if it hasn't happened this run and the auction goes on to a new opening turn. */
function maybeOpenMiddle() {
  const s = state.settings;
  if (s.tradeThreshold == null || s.middleTradeDone || s.status !== STATUS.OPENING) return false;
  if (emptySlots() > s.tradeThreshold) return false;
  openWindow(WINDOW.MIDDLE);
  return true;
}

/** Where the auction would finish on its own (no captain can open, fill-up round over): the end
 *  window opens instead; closing it finishes the auction. */
function openEnd() {
  state.settings.marker = -1;
  team.clearAuctionBlock();
  openWindow(WINDOW.END);
}

/** Admin "Open trading window": the middle window between lots (an opening turn, or paused before a
 *  player was opened), the end window once finished. For testing and fixing things by hand. */
function openByAdmin() {
  const s = state.settings;
  if (inWindow()) return err('A trading window is already open.');
  if (s.status === STATUS.FINISHED) { openEnd(); return { ok: true }; }
  const betweenLots = s.status === STATUS.OPENING || (s.status === STATUS.CLOSED && s.paused && s.paused.from === STATUS.OPENING);
  if (!betweenLots || state.auction.currentPlayerId) {
    return err('A trading window opens between lots: during an opening turn, while paused before a player is opened, or once the auction is finished.');
  }
  openWindow(WINDOW.MIDDLE);
  return { ok: true };
}

function nextTradeId() { return allTrades().reduce((m, t) => Math.max(m, t.id || 0), 0) + 1; }

function addTrade(raw) {
  const w = currentWindow();
  if (!w) return err('No trading window is open.');
  const t = { id: nextTradeId(), window: w, ...normalize(raw), status: 'pending' };
  const list = [...pendingTrades(), t];
  const r = checkAll(list, w).find((x) => x.trade === t);
  if (r.errors.length) return err(r.errors.join(' '));
  state.settings.trades = [...allTrades(), t];   // a fresh array: never mutate the DEFAULT_SETTINGS one
  return { ok: true, id: t.id };
}

function updateTrade(id, raw) {
  const w = currentWindow();
  if (!w) return err('No trading window is open.');
  const old = pendingTrades().find((t) => t.id === Number(id));
  if (!old) return err('Unknown trade.');
  const t = { ...old, ...normalize(raw) };
  const list = pendingTrades().map((x) => (x === old ? t : x));
  const bad = checkAll(list, w).filter((x) => x.errors.length);
  if (bad.length) return err(bad.map((x) => (x.trade === t ? '' : `Trade #${x.trade.id}: `) + x.errors.join(' ')).join(' '));
  state.settings.trades = allTrades().map((x) => (x === old ? t : x));
  return { ok: true };
}

function deleteTrade(id) {
  const old = pendingTrades().find((t) => t.id === Number(id));
  if (!old) return err('Unknown trade.');
  state.settings.trades = allTrades().filter((x) => x !== old);
  return { ok: true };
}

/**
 * Close the window: check the pending trades again (an admin roster edit during the window may have
 * broken one) and refuse if any is invalid; otherwise apply them in order. A traded player keeps their
 * price and joins the bottom of the new team (a new join number). Then the middle window goes back
 * to the opening turn (its clock starting after the trade reveal), the end window finishes.
 * Returns { ok, applied: [trade] }.
 */
function closeWindow() {
  const w = currentWindow();
  if (!w) return err('No trading window is open.');
  const pending = pendingTrades();
  const checks = checkAll(pending, w);
  const bad = checks.filter((x) => x.errors.length);
  if (bad.length) return err('Fix or delete these trades first: ' + bad.map((x) => `#${x.trade.id}: ${x.errors.join(' ')}`).join(' '));

  const now = Date.now();
  const applied = [];
  for (const c of checks) {
    const t = c.trade;
    const A = captainById(t.a.captainId), B = captainById(t.b.captainId);
    const snapSide = (cap, ids) => ({
      captainId: cap.id, name: cap.name,
      players: ids.map((id) => { const p = playerById(id); return { id: p.id, name: p.name, price: p.price || 0, image: team.playerImageUrl(p) }; }),
    });
    const snap = { a: snapSide(A, t.a.playerIds), b: snapSide(B, t.b.playerIds), pays: c.pays };
    for (const id of t.a.playerIds) { const p = playerById(id); p.captainId = B.id; p.soldSeq = nextSoldSeq(); }
    for (const id of t.b.playerIds) { const p = playerById(id); p.captainId = A.id; p.soldSeq = nextSoldSeq(); }
    // The new budgets (may be below $0 after an end-window trade): the reveal shows them.
    snap.a.left = state.settings.teamBudget - team.spentByCaptain(A);
    snap.b.left = state.settings.teamBudget - team.spentByCaptain(B);
    const done = { ...t, status: 'applied', appliedAt: now, snap };
    applied.push(done);
  }
  const byId = new Map(applied.map((t) => [t.id, t]));
  state.settings.trades = allTrades().map((t) => byId.get(t.id) || t);
  state.clocks.lastTrades = applied.length ? { window: w, trades: applied.map((t) => t.snap), at: now } : null;
  state.settings.trading = null;
  team.updateBrokeState();   // a trade can leave a team broke

  if (w === WINDOW.MIDDLE) {
    state.settings.middleTradeDone = true;
    const turn = require('./turn');   // lazy: turn.js requires this module
    const cur = turn.currentTurnCaptain();
    if (!cur || team.isCaptainFull(cur) || team.isCaptainBroke(cur)) {
      turn.advanceTurn();
    } else {
      state.settings.status = STATUS.OPENING;
      turn.setOpeningDeadline();
    }
    // The reveal owns the stage first: the next turn's clock starts once it has played.
    if (state.settings.status === STATUS.OPENING) turn.deferOpeningDeadline(revealSeconds());
  } else {
    state.settings.status = STATUS.FINISHED;
  }
  return { ok: true, applied };
}

/** How long the trade reveal on the board runs: tradeMessageSeconds per applied trade. */
function revealSeconds() {
  const r = state.clocks.lastTrades;
  return r ? r.trades.length * (state.settings.tradeMessageSeconds || 0) : 0;
}
/** The reveal while it plays: { window, trades, at, index, seconds } (index = the trade showing). */
function currentReveal() {
  const r = state.clocks.lastTrades;
  if (!r) return null;
  const per = (state.settings.tradeMessageSeconds || 0) * 1000;
  const elapsed = Date.now() - r.at;
  if (!per || elapsed >= per * r.trades.length) return null;
  return { ...r, index: Math.floor(elapsed / per), seconds: state.settings.tradeMessageSeconds };
}

/** Start auction / Empty teams: forget every trade and the window flags. */
function reset() {
  state.settings.trades = [];
  state.settings.trading = null;
  state.settings.middleTradeDone = false;
  state.clocks.lastTrades = null;
}

// ----- the traded mark -----

/** { playerId: [{ from, window }, …] } (oldest first) for every player a trade moved this run. The
 *  mark is permanent (user decision): it stays on whatever team the player is on, also after a move
 *  by hand or Unassign + Assign; only Start auction (which clears the trades) removes it. */
function tradedMarks() {
  const out = {};
  for (const t of appliedTrades().sort((x, y) => (x.appliedAt || 0) - (y.appliedAt || 0) || x.id - y.id)) {
    const s = t.snap;
    if (!s) continue;
    const add = (p, from) => { if (playerById(p.id)) (out[p.id] = out[p.id] || []).push({ from, window: t.window }); };
    for (const p of s.a.players) add(p, s.a.name);
    for (const p of s.b.players) add(p, s.b.name);
  }
  return out;
}

module.exports = {
  WINDOW, WINDOW_LABEL,
  emptySlots, inWindow, currentWindow, allTrades, pendingTrades, appliedTrades,
  check, checkAll, projectedTeams, normalize, describe, money,
  openWindow, maybeOpenMiddle, openEnd, openByAdmin, salesUntilMiddle,
  addTrade, updateTrade, deleteTrade, closeWindow,
  revealSeconds, currentReveal, reset, tradedMarks,
};
