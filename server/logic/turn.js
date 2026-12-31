/**
 * Turn rotation: the marker (an index into the seat-ordered captains), waterfall/snake
 * order + direction, the opening-bid deadline, and advance/skip. Mutates state only;
 * the caller persists + notifies.
 *
 * Ported from TurnHelpers.js. The marker that was a sheet cell is now state.settings.marker;
 * snake direction is state.settings.turnDirection (+1 DOWN / -1 UP).
 */

const { state, captainsBySeat } = require('../state');
const { STATUS, TURN_ORDER, TURN_DIR } = require('../config');
const team = require('./team');
const fillup = require('./fillup');
const trade = require('./trade');

// ----- pure index walkers (ported verbatim, predicate instead of a name map) -----

/** Next non-full index, wrapping. -1 if all full. */
function findNextAvailableIndex(currentIdx, caps, isFull) {
  const n = caps.length;
  if (n === 0) return -1;
  const startFrom = currentIdx === -1 ? -1 : currentIdx;
  for (let step = 1; step <= n; step++) {
    const idx = (startFrom + step + n) % n;
    if (!isFull(caps[idx])) return idx;
  }
  return -1;
}

/** Next non-full index in SNAKE order + resulting direction. Bounces at the ends with the
 *  end captain repeating (true back-to-back snake); skips full captains. */
function findNextSnakeIndex(currentIdx, direction, caps, isFull) {
  const n = caps.length;
  if (n === 0) return { idx: -1, direction: TURN_DIR.DOWN };
  if (currentIdx === -1) {
    for (let i = 0; i < n; i++) if (!isFull(caps[i])) return { idx: i, direction: TURN_DIR.DOWN };
    return { idx: -1, direction: TURN_DIR.DOWN };
  }
  let dir = direction;
  let idx = currentIdx;
  for (let guard = 0; guard < 4 * n; guard++) {     // guard against an all-full loop
    let nxt = idx + dir;
    if (nxt < 0 || nxt >= n) { dir = -dir; nxt = idx; }   // bounce: same end goes again
    idx = nxt;
    if (!isFull(caps[idx])) return { idx, direction: dir };
  }
  return { idx: -1, direction: dir };
}

// ----- marker -----

function currentTurnCaptain() {
  const caps = captainsBySeat();
  const idx = state.settings.marker;
  if (idx < 0 || idx >= caps.length) return null;
  return caps[idx];
}

// ----- opening-bid deadline (ephemeral) -----

function setOpeningDeadline() {
  state.clocks.openingDeadline = Date.now() + state.settings.openingTimeout * 1000;
}
function clearOpeningDeadline() {
  state.clocks.openingDeadline = 0;
}
function openingSecondsRemaining() {
  if (!state.clocks.openingDeadline) return state.settings.openingTimeout;
  const remaining = Math.round((state.clocks.openingDeadline - Date.now()) / 1000);
  // Clamp to the full timeout so a deferred start (the post-sale sold-banner hold, deadline parked
  // in the future) reads as "full / not started yet" rather than more than the timeout.
  return Math.max(0, Math.min(state.settings.openingTimeout, remaining));
}

/** Push the opening deadline out by `extraSeconds` — used after a sale so the next turn-holder's
 *  clock only starts once the sold banner has finished owning the screen. */
function deferOpeningDeadline(extraSeconds) {
  if (state.clocks.openingDeadline) state.clocks.openingDeadline += Math.max(0, extraSeconds) * 1000;
}

// ----- advance / skip (state only) -----

/**
 * Move the marker to the next eligible captain (waterfall/snake order, skipping full teams),
 * updating the snake direction. Marker ONLY — does not touch status or the opening deadline.
 * Returns the new index (-1 if none eligible).
 */
function advanceMarker() {
  const caps = captainsBySeat();
  // Full and broke captains both sit out the rotation (#7).
  const isFull = (c) => team.isCaptainFull(c) || team.isCaptainBroke(c);

  let nextIdx;
  if (state.settings.turnOrder === TURN_ORDER.SNAKE) {
    const step = findNextSnakeIndex(state.settings.marker, state.settings.turnDirection, caps, isFull);
    nextIdx = step.idx;
    state.settings.turnDirection = step.direction;
  } else {
    nextIdx = findNextAvailableIndex(state.settings.marker, caps, isFull);
  }
  state.settings.marker = nextIdx;
  return nextIdx;
}

/** Advance the marker AND move the phase into OPENING. When no captain can open any more (all
 *  full or broke) the auction phase is over: the fill-up round starts if anyone is broke (#7),
 *  otherwise the end trading window (closing it finishes). Used by the normal flow (after a sale, on start, on opening-deadline auto-skip). */
function advanceTurn() {
  const nextIdx = advanceMarker();
  if (nextIdx !== -1) {
    state.settings.status = STATUS.OPENING;
    setOpeningDeadline();
    return;
  }
  clearOpeningDeadline();
  if (state.captains.some((c) => team.isCaptainBroke(c))) fillup.start();
  else trade.openEnd();   // every team done: the end trading window, closing it finishes
}

/**
 * Full skip: advance the turn AND the phase. In SNAKE mode the end captain gets two
 * back-to-back turns at a turnaround — skipping the first should skip both, so if the advance
 * lands back on the same captain (the bounce), advance once more. (Captain skip + auto-skip.)
 */
function skipTurnAdvance() {
  const skipped = currentTurnCaptain();
  advanceTurn();
  const now = currentTurnCaptain();
  if (skipped && now && now.id === skipped.id) advanceTurn();
}

/**
 * Marker-only skip for the admin "Skip Turn": moves the marker to the next captain (with the
 * same SNAKE double-turn handling) but does NOT change the auction status, the opening
 * deadline, or the in-flight bid. Usable in any phase.
 */
function skipMarker() {
  const skipped = currentTurnCaptain();
  advanceMarker();
  const now = currentTurnCaptain();
  if (skipped && now && now.id === skipped.id) advanceMarker();
}

/**
 * The next `n` captains to open after the current marker, as the rotation stands right now
 * (waterfall/snake, skipping full and broke teams; a snake turnaround lists the end captain
 * twice). Pure: walks copies of the marker/direction, never mutates state. Before the auction
 * starts (marker -1) the first entry is the first captain to open. For the board's "Up next".
 */
function upcomingOpeners(n) {
  const caps = captainsBySeat();
  const isFull = (c) => team.isCaptainFull(c) || team.isCaptainBroke(c);
  const out = [];
  let idx = state.settings.marker;
  let dir = state.settings.turnDirection;
  for (let k = 0; k < n; k++) {
    if (state.settings.turnOrder === TURN_ORDER.SNAKE) {
      const step = findNextSnakeIndex(idx, dir, caps, isFull);
      idx = step.idx; dir = step.direction;
    } else {
      idx = findNextAvailableIndex(idx, caps, isFull);
    }
    if (idx === -1) break;
    out.push(caps[idx]);
  }
  return out;
}

/** Returns true if it auto-skipped (so the caller can persist + broadcast). */
function autoSkipIfDeadlinePassed() {
  if (state.settings.status !== STATUS.OPENING) return false;
  if (!state.clocks.openingDeadline) return false;
  if (Date.now() < state.clocks.openingDeadline) return false;
  skipTurnAdvance();
  return true;
}

module.exports = {
  findNextAvailableIndex,
  findNextSnakeIndex,
  currentTurnCaptain,
  setOpeningDeadline,
  clearOpeningDeadline,
  openingSecondsRemaining,
  deferOpeningDeadline,
  advanceMarker,
  advanceTurn,
  skipTurnAdvance,
  skipMarker,
  upcomingOpeners,
  autoSkipIfDeadlinePassed,
};
