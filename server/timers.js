/**
 * The server's heartbeat. Replaces the old "piggyback on getState" auto-skip / auto-sell
 * (which only ran when a captain happened to poll). Once a second it:
 *   - auto-skips the turn-holder if the opening deadline passed,
 *   - auto-sells in AUTO mode if the no-new-bid window elapsed,
 *   - otherwise, while something time-based is live (an opening countdown, an AUTO window,
 *     or a showing sold banner), re-pushes so clients' time-derived UI stays fresh
 *     (e.g. the sold banner disappears on time).
 */

const { state, persistAll } = require('./state');
const { STATUS } = require('./config');
const { markChanged } = require('./bus');
const turn = require('./logic/turn');
const sell = require('./logic/sell');
const trade = require('./logic/trade');
const log = require('./auditLog');

let interval = null;
let wasLive = false;   // something time-based was showing on the last tick

function tick() {
  let changed = false;
  const st = state.settings.status;
  const before = st === STATUS.OPENING || st === STATUS.BIDDING ? log.snapshot() : null;
  if (turn.autoSkipIfDeadlinePassed()) {
    changed = true;
    log.line('TIMEOUT', (before && before.turnName ? before.turnName : 'The turn-holder') + ' let the opening turn run out → skipped');
  }
  if (sell.autoSellIfElapsed()) changed = true;

  if (changed) {
    log.changes(before, { saleHow: 'auto-sell, no new bid for ' + state.settings.autoWindow + 's' });
    persistAll();
    markChanged();
    return;
  }

  const s = state.settings;
  const live = s.status === STATUS.OPENING || s.status === STATUS.BIDDING
    || !!sell.recentSoldMessage() || !!sell.recentOpeningMessage() || !!trade.currentReveal();
  // No state change — just re-push time-derived fields (banners expire on time). One more push on the
  // tick it ends, so a banner / trade reveal that runs out while nothing else is live (e.g. FINISHED)
  // still disappears.
  if (live || wasLive) markChanged();
  wasLive = live;
}

function start() {
  if (interval) return;
  interval = setInterval(tick, 1000);
}

function stop() {
  if (interval) { clearInterval(interval); interval = null; }
}

module.exports = { start, stop, tick };
