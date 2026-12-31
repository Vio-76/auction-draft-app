/**
 * Audit log (issue #3): a readable record of every action, for humans. One log file per Start
 * auction (older files are kept until the admin clears them all), one line per action, times in
 * German time. Stored in the log_files / log_lines tables and downloaded as .txt from the admin
 * page. The app never reads it back: nothing here may decide behaviour.
 *
 * Nothing is logged before the first Start auction (setup), nor after "Clear all logs" until the
 * next Start: lines only go into an open file.
 *
 * How it hooks in, without touching the game logic: the captain routes, the admin routes and the
 * timer loop take a snapshot() before an action and, when it succeeded, write their own line and
 * then changes(before): the things that followed from it (a sale or fill-up pick, a team going
 * broke or full, whose turn it is, the fill-up round starting, the auction finishing). Admin edits
 * are logged by comparing settings / captains / players field by field (adminAction).
 *
 * Every write is wrapped: a logging error never breaks the action itself.
 *
 * RULE FOR NEW FEATURES: every action gets logged. When adding or changing a feature (e.g. the
 * trading phase: offers, accept / decline, approvals, the roster and budget moves), add its lines
 * in the same change:
 *  - a captain route: pass a `kind` through routes.js#withCaptain and write it in captainAction();
 *  - an admin route registered with post() in admin.js is logged automatically (field-by-field
 *    compare); add its own readable line in adminAction() when that diff would be unclear;
 *  - something that now follows automatically from an action: add it to changes();
 *  - a timer-driven action: log it in timers.js#tick.
 * Extend the audit log test in test/logic.test.js.
 */

const { db } = require('./db');
const { state, captainById, playerById, captainsBySeat } = require('./state');
const { STATUS, SELL_MODE } = require('./config');
const team = require('./logic/team');
const turn = require('./logic/turn');
const fillup = require('./logic/fillup');
const trade = require('./logic/trade');

// ----- time (German time, whatever the server's own zone is: Render runs on UTC) -----

const BERLIN = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
/** 'YYYY-MM-DD HH:MM:SS' in German time. */
function berlin(ms) { return BERLIN.format(new Date(ms)); }

// ----- files + lines -----

let fileId = null;
function openFileId() {
  if (fileId === null) {
    const row = db.prepare('SELECT MAX(id) AS id FROM log_files').get();
    fileId = row && row.id ? row.id : 0;
  }
  return fileId;
}

function insert(kind, text, at = Date.now()) {
  const id = openFileId();
  if (!id) return;
  db.prepare('INSERT INTO log_lines (file_id, at, kind, text) VALUES (?, ?, ?, ?)').run(id, at, kind, text);
}

/** One action line: "HH:MM:SS  KIND       text". */
function line(kind, text) {
  try { insert(kind, text); } catch (e) { console.error('audit log:', e.message); }
}

// ----- snapshot / changes -----

const money = (n) => '$' + (Number(n) || 0);
const nameOf = (id) => { const c = id != null ? captainById(id) : null; return c ? c.name : ''; };

/** What an action may change, taken before it. `full` adds copies of settings / captains /
 *  players for the admin field-by-field comparison. */
function snapshot(full = false) {
  try {
    const s = state.settings;
    const cur = turn.currentTurnCaptain();
    const onBlock = state.auction.currentPlayerId ? playerById(state.auction.currentPlayerId) : null;
    const snap = {
      status: s.status,
      marker: s.marker,
      turnName: cur ? cur.name : '',
      onBlock: onBlock ? onBlock.name : '',
      broke: new Set(state.captains.filter((c) => team.isCaptainBroke(c)).map((c) => c.id)),
      full: new Set(state.captains.filter((c) => team.isCaptainFull(c)).map((c) => c.id)),
      lastSold: state.clocks.lastSold,
      fillTop: fillup.inRound() ? ((fillup.currentOrder()[0] || {}).id ?? null) : null,
    };
    if (full) {
      snap.settings = JSON.parse(JSON.stringify(s));
      snap.captains = state.captains.map((c) => ({ ...c }));
      snap.players = state.players.map((p) => ({ ...p }));
    }
    return snap;
  } catch (e) {
    console.error('audit log:', e.message);
    return null;
  }
}

/** The lines that follow from an action. opts.saleHow: how a sale in it happened ("auto-sell…");
 *  opts.quietFinish: the action itself already said it finished the auction. */
function changes(before, opts = {}) {
  if (!before || !openFileId()) return;
  try {
    const s = state.settings;
    const ls = state.clocks.lastSold;
    if (ls && ls !== before.lastSold) {
      if (ls.kind === 'pick') line('PICK', `${ls.winner} picks ${ls.player} (fill-up, $0)`);
      else line('SOLD', `${ls.player} → ${ls.winner} for ${money(ls.bid)}` + (opts.saleHow ? ` (${opts.saleHow})` : '')
        + (ls.over ? ' · above the price range' : ''));
    }
    for (const c of state.captains) {
      if (team.isCaptainFull(c)) {
        if (!before.full.has(c.id)) line('FULL', `${c.name}'s team is full`);
      } else if (team.isCaptainBroke(c) && !before.broke.has(c.id)) {
        line('BROKE', `${c.name} is broke (${money(team.remainingBudget(c))} left, cheapest player ${money(team.cheapestOpenMinBid())})`);
      }
    }
    if (s.status !== before.status) {
      if (s.status === STATUS.TRADING && !opts.quietTrade) {
        const w = trade.currentWindow();
        if (w === trade.WINDOW.MIDDLE) line('TRADING', `middle trading window opened (${trade.emptySlots()} empty slot${trade.emptySlots() === 1 ? '' : 's'} left, threshold ${s.tradeThreshold})`);
        else {
          const allFull = state.captains.every((c) => team.isCaptainFull(c));
          line('TRADING', 'end trading window opened (' + (allFull ? 'all teams are full'
            : before.status === STATUS.FILLUP ? 'fill-up round over: nothing left to pick' : 'nobody can open any more') + ')');
        }
      }
      if (s.status === STATUS.FILLUP && before.status !== STATUS.CLOSED) {
        line('FILL-UP', 'round started · order: ' + fillup.currentOrder().map((c) => c.name).join(', '));
      }
      if (s.status === STATUS.FINISHED && !opts.quietFinish) {
        const allFull = state.captains.every((c) => team.isCaptainFull(c));
        line('FINISHED', allFull ? 'all teams are full'
          : before.status === STATUS.FILLUP ? 'fill-up round over: nothing left to pick'
            : 'nobody can open any more');
      }
    }
    if (s.status === STATUS.OPENING && (before.status !== STATUS.OPENING || s.marker !== before.marker)) {
      const c = turn.currentTurnCaptain();
      if (c) line('TURN', `${c.name} to open (${turn.openingSecondsRemaining()}s)`);
    }
    if (s.status === STATUS.FILLUP) {
      const top = fillup.currentOrder()[0];
      if (top && top.id !== before.fillTop) line('FILL-UP', `${top.name} picks next (${fillup.openSlots(top)} open slot${fillup.openSlots(top) === 1 ? '' : 's'})`);
    }
  } catch (e) {
    console.error('audit log:', e.message);
  }
}

// ----- captain actions -----

/** After a successful captain action (routes.js). */
function captainAction(kind, cap, body, before) {
  if (!before || !openFileId()) return;
  try {
    if (kind === 'opening') {
      const p = playerById(state.bidLog.playerId);
      const tier = p ? team.tierById(p.tierId) : null;
      line('OPENING', `${cap.name} opens ${p ? p.name : body.player}${tier ? ` (${tier.name})` : ''} at ${money(body.amount)}`);
    } else if (kind === 'bid') {
      line('BID', `${cap.name} ${money(body.amount)} on ${before.onBlock}`);
    } else if (kind === 'skip') {
      line('SKIP', `${cap.name} skipped their turn`);
    }
    changes(before, { saleHow: 'nobody can outbid' });
  } catch (e) {
    console.error('audit log:', e.message);
  }
}

// ----- admin actions -----

const SETTING_LABELS = {
  sellMode: 'sell mode', turnOrder: 'turn order', poolOrder: 'pool order (board)', smallBlind: 'min opening bid (no tiers)',
  teamBudget: 'team budget', teamSlots: 'player slots per team', openingTimeout: 'opening turn (s)', autoWindow: 'auto-sell window (s)',
  soldCooldown: 'sell cooldown (s)', soldMessageSeconds: 'sold announcement (s)', openingMessageSeconds: 'opening announcement (s)',
  theme: 'theme', boardTitle: 'board title', showBidOnBoard: 'show bids on board', showBudgetOnBoard: 'show budget on board',
  showTurnOrderOnBoard: 'show opening order on board', teamIdentityAlways: 'team names & logos always on board',
  showTeamNameOnBoard: 'team names on board', closeCurtainOnPause: 'close curtain when paused',
  tradeThreshold: 'middle trading window at empty slots ≤', middleTradeDone: 'middle trading window done', tradeMessageSeconds: 'trade announcement (s)',
};
// Run state, not settings: logged through changes() / the action's own line instead.
const SETTING_SKIP = new Set(['status', 'marker', 'turnDirection', 'paused', 'finishedFrom', 'fillOrder', 'fillDone', 'fillQuota', 'tiers', 'trades', 'trading']);

const show = (v) => (typeof v === 'string' ? `"${v}"` : JSON.stringify(v));
function tierText(t) {
  const range = t.rangeMin != null || t.rangeMax != null ? ` ${money(t.rangeMin ?? 0)}–${t.rangeMax != null ? money(t.rangeMax) : '…'}` : '';
  return `${t.name}${range} (min ${money(t.minBid)})`;
}
const tierName = (id) => { const t = id != null ? (state.settings.tiers || []).find((x) => x.id === id) : null; return t ? t.name : 'no tier'; };
const PHASE = { OPENING: 'opening', BIDDING: 'bidding', FILLUP: 'fill-up round' };

function adminSettingLines(b) {
  const s = state.settings;
  for (const key of new Set([...Object.keys(b.settings), ...Object.keys(s)])) {
    if (SETTING_SKIP.has(key)) continue;
    if (JSON.stringify(b.settings[key]) === JSON.stringify(s[key])) continue;
    const label = SETTING_LABELS[key] || key;
    if (key === 'teamSlots') line('ADMIN', `setting team size: ${b.settings[key] + 1} → ${s[key] + 1} (captain included)`);
    else line('ADMIN', `setting ${label}: ${show(b.settings[key])} → ${show(s[key])}`);
  }
  if (JSON.stringify(b.settings.tiers) !== JSON.stringify(s.tiers)) {
    line('ADMIN', 'tiers: ' + ((s.tiers || []).map(tierText).join(' · ') || 'none'));
  }
}

function adminCaptainLines(b) {
  const old = new Map(b.captains.map((c) => [c.id, c]));
  for (const c of state.captains) {
    const o = old.get(c.id);
    if (!o) { line('ADMIN', `added captain ${c.name} (${money(c.price)})`); continue; }
    const bits = [];
    if (o.name !== c.name) bits.push(`name "${o.name}" → "${c.name}"`);
    if (o.price !== c.price) bits.push(`price ${money(o.price)} → ${money(c.price)}`);
    if ((o.role || '') !== (c.role || '')) bits.push(`role ${o.role || '-'} → ${c.role || '-'}`);
    if (o.seat !== c.seat) bits.push(`turn order ${o.seat + 1} → ${c.seat + 1}`);
    if (o.code !== c.code) bits.push('password changed');
    if ((o.discord || '') !== (c.discord || '')) bits.push(`discord "${o.discord || ''}" → "${c.discord || ''}"`);
    if ((o.teamName || '') !== (c.teamName || '')) bits.push(`team name "${o.teamName || ''}" → "${c.teamName || ''}"`);
    if ((o.teamGroup || '') !== (c.teamGroup || '')) bits.push(`group ${o.teamGroup || '-'} → ${c.teamGroup || '-'}`);
    if ((o.logo || '') !== (c.logo || '')) bits.push(c.logo ? 'team logo uploaded' : 'team logo removed');
    if (bits.length) line('ADMIN', `captain ${c.name}: ${bits.join(', ')}`);
  }
  const now = new Set(state.captains.map((c) => c.id));
  for (const o of b.captains) if (!now.has(o.id)) line('ADMIN', `deleted captain ${o.name}`);
}

function adminPlayerLines(b) {
  const old = new Map(b.players.map((p) => [p.id, p]));
  const where = (p) => (p.status === 'sold' ? nameOf(p.captainId) || '?' : 'pool');
  for (const p of state.players) {
    const o = old.get(p.id);
    if (!o) { line('ADMIN', `added player ${p.name} (${p.role || 'no role'}, ${tierName(p.tierId)})`); continue; }
    const bits = [];
    if (o.name !== p.name) bits.push(`name "${o.name}" → "${p.name}"`);
    if ((o.role || '') !== (p.role || '')) bits.push(`role ${o.role || '-'} → ${p.role || '-'}`);
    if ((o.tierId ?? null) !== (p.tierId ?? null)) bits.push(`tier ${tierName(o.tierId)} → ${tierName(p.tierId)}`);
    if ((o.discord || '') !== (p.discord || '')) bits.push(`discord "${o.discord || ''}" → "${p.discord || ''}"`);
    if ((o.image || '') !== (p.image || '')) bits.push(p.image ? 'card image uploaded' : 'card image removed');
    if (where(o) !== where(p)) bits.push(`${where(o)} → ${where(p)}`);
    if ((o.price || 0) !== (p.price || 0)) bits.push(`price ${money(o.price)} → ${money(p.price)}`);
    if (!!o.coCaptain !== !!p.coCaptain) bits.push(p.coCaptain ? 'now co-captain' : 'no longer co-captain');
    if (bits.length) line('ADMIN', `player ${p.name}: ${bits.join(', ')}`);
  }
  const now = new Set(state.players.map((p) => p.id));
  for (const o of b.players) if (!now.has(o.id)) line('ADMIN', `deleted player ${o.name}`);
}

/** After a successful admin action (admin.js). `before` is a full snapshot. */
function adminAction(path, body, before) {
  if (!before) return;
  try {
    if (path === 'start') { startFile(); changes(before); return; }
    if (!openFileId()) return;
    switch (path) {
      case 'pause':
      case 'status': {
        if (body.status === STATUS.FINISHED) {
          line('ADMIN', 'set finished' + (PHASE[before.status] ? ` (during the ${PHASE[before.status]})` : ''));
          changes(before, { quietFinish: true });
          return;
        }
        const p = state.settings.paused;
        line('ADMIN', `paused (${PHASE[p && p.from] || 'auction'}${before.onBlock && p && p.from === STATUS.BIDDING ? ` on ${before.onBlock}` : ''}`
          + (p && typeof p.seconds === 'number' ? `, ${p.seconds}s left` : '') + ')');
        return;
      }
      case 'resume':
        line('ADMIN', before.status === STATUS.FINISHED ? 'resumed (undid Set Finished)' : 'resumed');
        changes(before);
        return;
      case 'skip':
        line('ADMIN', before.turnName ? `skipped ${before.turnName}'s turn` : 'skipped the turn');
        changes(before);
        return;
      case 'cancel-player':
        line('ADMIN', `cancelled the bidding on ${before.onBlock} (back to the pool; same captain chooses again)`);
        return;
      case 'sold':
        changes(before, { saleHow: 'sold by admin' });
        return;
      case 'empty-teams': {
        const n = before.players.filter((p) => p.status === 'sold').length - state.players.filter((p) => p.status === 'sold').length;
        line('ADMIN', `emptied all teams (${n} player${n === 1 ? '' : 's'} back to the pool)`);
        changes(before);
        return;
      }
      case 'trade/open':
        line('ADMIN', `opened the ${trade.WINDOW_LABEL[trade.currentWindow()]} trading window by hand`);
        changes(before, { quietTrade: true });
        return;
      case 'trade/add':
      case 'trade/update': {
        const w = trade.currentWindow();
        const id = path === 'trade/add' ? Math.max(...trade.pendingTrades().map((t) => t.id)) : Number(body.id);
        const c = trade.checkAll(trade.pendingTrades(), w).find((x) => x.trade.id === id);
        if (!c) return;
        line('ADMIN', (path === 'trade/add' ? `entered trade #${id} (${trade.WINDOW_LABEL[w]} window): ` : `edited trade #${id}: `)
          + trade.describe(c.trade, c.pays) + (c.warnings.length ? ' · warning: ' + c.warnings.join(' ') : ''));
        return;
      }
      case 'trade/delete': {
        const t = (before.settings.trades || []).find((x) => x.id === Number(body.id));
        if (t) line('ADMIN', `deleted trade #${t.id}: ${trade.describe(t, null).replace(/ · even$/, '')}`);
        return;
      }
      case 'trade/close': {
        const was = new Set((before.settings.trades || []).filter((t) => t.status === 'pending').map((t) => t.id));
        const done = trade.appliedTrades().filter((t) => was.has(t.id) && t.snap);
        const w = before.settings.trading && before.settings.trading.window;
        line('ADMIN', `closed the ${trade.WINDOW_LABEL[w] || ''} trading window (${done.length} trade${done.length === 1 ? '' : 's'})`);
        for (const t of done) line('TRADE', `#${t.id} ${snapText(t.snap, t.window)}`);
        changes(before, { quietFinish: true });
        if (state.settings.status === STATUS.FINISHED) line('FINISHED', 'end trading window closed');
        return;
      }
      case 'fillup/move': {
        const c = captainById(Number(body.id));
        line('ADMIN', `moved ${c ? c.name : '?'} ${body.dir === 'up' ? 'up' : 'down'} in the fill-up order`);
        return;
      }
      default:
        // Every edit (settings, tiers, captains, players, rosters, imports, uploads): what changed.
        adminSettingLines(before);
        adminCaptainLines(before);
        adminPlayerLines(before);
        changes(before);
    }
  } catch (e) {
    console.error('audit log:', e.message);
  }
}

/** An applied trade from its snapshot: "KC gives Faker ($25) ⇄ C9 gives Chovy ($20) · C9 pays KC $5 → budgets KC $12, C9 $3". */
function snapText(s, window) {
  const side = (x) => `${x.name} gives ${x.players.map((p) => `${p.name} (${money(p.price)})`).join(', ')}`;
  const nm = (id) => (id === s.a.captainId ? s.a.name : s.b.name);
  const pays = s.pays ? ` · ${nm(s.pays.from)} pays ${nm(s.pays.to)} ${money(s.pays.amount)}` : window === trade.WINDOW.MIDDLE ? ' · even' : '';
  const left = (n) => trade.money(n);
  return `${side(s.a)} ⇄ ${side(s.b)}${pays} → budgets ${s.a.name} ${left(s.a.left)}, ${s.b.name} ${left(s.b.left)}`;
}

// ----- start: a new file with the general info -----

function headerLines() {
  const s = state.settings;
  const out = [];
  out.push(`=== ${s.boardTitle || 'Auction Draft'} — auction log ===`);
  out.push(`Started ${berlin(Date.now())} (German time) by admin`);
  out.push('');
  const sell = s.sellMode === SELL_MODE.AUTO
    ? `sell mode AUTO (${s.autoWindow}s window, ${s.soldCooldown}s cooldown)`
    : `sell mode MANUAL (${s.soldCooldown}s cooldown)`;
  out.push(`Settings: budget ${money(s.teamBudget)} · ${s.teamSlots + 1} per team (captain + ${s.teamSlots}) · ${sell}`);
  out.push(`          opening turn ${s.openingTimeout}s · turn order ${s.turnOrder} · announcements: opening ${s.openingMessageSeconds}s, sold ${s.soldMessageSeconds}s`);
  const tiers = s.tiers || [];
  out.push('Tiers:    ' + (tiers.length ? tiers.map(tierText).join(' · ') : `none (min opening bid ${money(s.smallBlind)})`));
  const caps = captainsBySeat();
  out.push(`Teams (${caps.length}, in turn order):`);
  const w = Math.max(0, ...caps.map((c) => c.name.length));
  caps.forEach((c, i) => {
    const co = state.players.find((p) => p.coCaptain && p.captainId === c.id);
    out.push(`  ${String(i + 1).padStart(2)}. ${c.name.padEnd(w)}  captain ${money(c.price)}`
      + (c.teamName ? ` · team "${c.teamName}"` : '') + (co ? ` · co-captain ${co.name} ${money(co.price)}` : ''));
  });
  const kept = state.players.filter((p) => p.status === 'sold' && !p.coCaptain);
  out.push('Players already in teams: ' + (kept.length ? kept.map((p) => `${p.name} → ${nameOf(p.captainId)} ${money(p.price)}`).join(', ') : 'none'));
  out.push(`Pool: ${state.players.filter((p) => p.status === 'open').length} players`);
  out.push('');
  return out;
}

/** Start auction: open a new log file and write the general info at the top. */
function startFile() {
  try {
    const now = Date.now();
    const r = db.prepare('INSERT INTO log_files (started_at, title) VALUES (?, ?)').run(now, state.settings.boardTitle || '');
    fileId = Number(r.lastInsertRowid);
    for (const l of headerLines()) insert('', l, now);
  } catch (e) {
    console.error('audit log:', e.message);
  }
}

// ----- admin page: list / download / clear -----

/** [{ id, name, startedAt, lines }] newest first, for the admin page. */
function listFiles() {
  return db.prepare(`SELECT f.id, f.started_at AS startedAt, f.title,
      (SELECT COUNT(*) FROM log_lines l WHERE l.file_id = f.id AND l.kind <> '') AS lines
    FROM log_files f ORDER BY f.id DESC`).all()
    .map((f) => ({ id: f.id, name: fileName(f), startedAt: berlin(f.startedAt), lines: f.lines }));
}
function fileName(f) {
  return 'auction-log-' + berlin(f.startedAt).replace(' ', '-').replace(/:/g, '').slice(0, 15) + '.txt';
}

/** { name, text } of one file, or null. */
function fileText(id) {
  const f = db.prepare('SELECT id, started_at AS startedAt, title FROM log_files WHERE id = ?').get(Number(id));
  if (!f) return null;
  const rows = db.prepare('SELECT at, kind, text FROM log_lines WHERE file_id = ? ORDER BY id').all(f.id);
  const text = rows.map((r) => (r.kind ? `${berlin(r.at).slice(11)}  ${r.kind.padEnd(9)}  ${r.text}` : r.text)).join('\n') + '\n';
  return { name: fileName(f), text };
}

/** Delete every log file (the admin's Clear all logs). Logging resumes with the next Start. */
function clearAll() {
  db.exec('DELETE FROM log_lines; DELETE FROM log_files;');
  fileId = 0;
}

module.exports = { line, snapshot, changes, captainAction, adminAction, startFile, listFiles, fileText, clearAll, berlin };
